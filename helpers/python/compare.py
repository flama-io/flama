"""Answers what an upgrade changes for the code that uses a package."""

import ast
import inspect
import os

from library import ABSENT, FUNCTIONS, PRESENT, Class, Function, Instance, Library, Module, Outside, Unknown
from unchanged import Descriptions, same_call, same_decorators, text
from usage import Reader, written

Parameter = inspect.Parameter


def libraries(job):
    before, after = (Library(job[side]) for side in ("before", "after"))
    if not before.tops() or not after.tops():
        raise ValueError("one of the two versions has no Python module to compare")
    return before, after


def follow(path, library):
    """What a path from the project leads to in one version."""
    kind = path[0]
    if kind == "module":
        return library.module(path[1])
    base = follow(path[1], library)
    if base is ABSENT or isinstance(base, Unknown):
        return base
    if kind == "attr":
        return library.attribute(base, path[2])
    if kind == "call":
        return library.call(base)
    if kind == "enter":
        return library.entered(base)
    return Instance(base) if isinstance(base, Class) else Unknown("the type of the object is not known")


def signature(node, bound):
    """The arguments that a function takes, with its defaults as they are written."""
    given = node.args
    positional = given.posonlyargs + given.args
    first_default = len(positional) - len(given.defaults)
    parameters = [
        Parameter(
            one.arg,
            Parameter.POSITIONAL_ONLY if index < len(given.posonlyargs) else Parameter.POSITIONAL_OR_KEYWORD,
            default=ast.unparse(given.defaults[index - first_default]) if index >= first_default else Parameter.empty,
        )
        for index, one in enumerate(positional)
    ]
    if bound:
        if parameters:
            parameters = parameters[1:]
        elif not given.vararg:
            return None
    if given.vararg:
        parameters.append(Parameter(given.vararg.arg, Parameter.VAR_POSITIONAL))
    parameters += [
        Parameter(one.arg, Parameter.KEYWORD_ONLY, default=Parameter.empty if default is None else ast.unparse(default))
        for one, default in zip(given.kwonlyargs, given.kw_defaults)
    ]
    if given.kwarg:
        parameters.append(Parameter(given.kwarg.arg, Parameter.VAR_KEYWORD))
    try:
        return inspect.Signature(parameters)
    except ValueError:
        return None


def bind(call, function):
    """How a call fits a function: (the binding, the signature), or the reason why it does not fit."""
    reason = "its arguments cannot be read"
    for node in function.nodes:
        shape = signature(node, function.bound)
        if shape is None:
            return None, None, reason
        try:
            # The value stands for the position, so that a binding tells which argument went where.
            bound = shape.bind(*range(len(call.args)), **{one.arg: one.arg for one in call.keywords})
            return bound, shape, ""
        except TypeError as error:
            reason = str(error)
    return None, None, reason


class Comparison:
    def __init__(self, before, after):
        self.before, self.after = before, after
        self.breaks, self.changed, self.obsolete, self.not_known = [], [], [], []
        self.uses = {}
        self.described = (Descriptions(before), Descriptions(after))

    def file(self, name, tree):
        reader = Reader(tree, self.before.tops() | self.after.tops())
        for line, module in reader.stars:
            self.not_known.append({"file": name, "line": line, "name": module, "about": "name",
                                   "reason": "everything is imported from it (*)"})
        for use in reader.uses:
            self.use(name, use)

    def use(self, file, use):
        path, line = use.path, use.line
        name = written(path)
        place = {"file": file, "line": line, "name": name}
        if path[0] == "attr" and any(self._lost(path[1], library) for library in (self.before, self.after)):
            return  # The part before the dot has its own answer.
        old, new = follow(path, self.before), follow(path, self.after)
        if old is ABSENT or isinstance(old, Outside):
            return
        if isinstance(old, Unknown) or isinstance(new, Unknown):
            if not use.text and use.call is None:
                self.not_known.append({**place, "about": "name", "reason": (old if isinstance(old, Unknown) else new).reason})
            return
        if use.call is None:
            if not use.text:  # A text that looks like a name may be something else.
                first = {"file": file, "line": line}
                self.uses.setdefault(name, {"name": name, "count": 0, "first": first})["count"] += 1
            if new is ABSENT:
                self._break(place, "gone", f"{name} is gone", use)
            return
        if new is not ABSENT and not isinstance(new, Outside):
            self._call(place, use, old, new)

    def _lost(self, path, library):
        value = follow(path, library)
        return value is ABSENT or isinstance(value, Unknown)

    def _break(self, place, kind, message, use, sure=True):
        self.breaks.append({**place, "kind": kind, "message": message,
                            "sure": sure and not use.text and not use.perhaps, "expected": use.guarded})

    def _call(self, place, use, old, new):
        call = use.call
        old, new = self.before.callable_as(old), self.after.callable_as(new)
        if old == new == PRESENT:
            return  # Python itself makes the object in both versions.
        place = {**place, "about": "call"}
        for side in (old, new):
            if not isinstance(side, Function):
                if same_call(*self.described, use.path, follow):
                    return
                reason = side.reason if isinstance(side, Unknown) else "Python itself makes the object in one version only"
                self.not_known.append({**place, "reason": reason})
                return
        handed_on = any(isinstance(one, ast.Starred) for one in call.args) or any(one.arg is None for one in call.keywords)
        if handed_on and takes(old) != takes(new):
            self.not_known.append({**place, "reason": "the call hands on arguments with * or **"})
            return
        del place["about"]
        was_async, is_async = (all(isinstance(one, ast.AsyncFunctionDef) for one in side.nodes) for side in (old, new))
        if is_async and not was_async:
            self._break(place, "async", f"{place['name']} has to be awaited now", use)
        if not warns(old) and warns(new):
            self.obsolete.append(place)
        certain = self.before.certain(old) and self.after.certain(new)
        clear = certain or same_decorators(*self.described, old, new)
        unclear = {**place, "about": "call", "reason": "a decorator of it changed, and decides which arguments it takes"}
        if handed_on:
            # Whatever it hands on, the function takes the same as before.
            self.not_known += [] if clear else [unclear]
            return
        bound, shape, _ = bind(call, old)
        if bound is None:
            return  # It did not fit before either, so the source does not say how it is called.
        now, new_shape, reason = bind(call, new)
        if now is None:
            self._break(place, "call", f"{place['name']}: {reason}", use, certain)
            return
        if not clear:
            self.not_known.append(unclear)
            return
        self._meaning(place, bound, shape, now, new_shape)

    def _meaning(self, place, bound, shape, now, new_shape):
        """A call that fits both versions and may do something else."""
        for name, parameter in shape.parameters.items():
            other = new_shape.parameters.get(name)
            if other is None:
                continue
            given = bound.arguments.get(name)
            if isinstance(given, int) and now.arguments.get(name) != given:
                goes_to = next((one for one, value in now.arguments.items() if value == given), "another argument")
                self.changed.append({**place, "kind": "position", "before": name, "after": goes_to})
            left_out = name not in bound.arguments and name not in now.arguments
            both = Parameter.empty not in (parameter.default, other.default)
            if left_out and both and parameter.default != other.default:
                self.changed.append({**place, "kind": "default", "before": f"{name}={parameter.default}",
                                     "after": f"{name}={other.default}"})


def takes(function):
    """The arguments of a function, to tell whether two versions take the same."""
    return function.bound, [text(node.args) for node in function.nodes]


def warns(function):
    """Whether a function says that it will go away."""
    return any(
        isinstance(inner, ast.Name) and "DeprecationWarning" in inner.id
        for node in function.nodes for inner in ast.walk(node)
    ) or any("deprecated" in one for node in function.nodes for one in map(ast.unparse, node.decorator_list))


def compare(job):
    """What the upgrade does to each place where the project uses the package."""
    if not job["sources"]:
        raise ValueError("the project has no Python files to read")
    before, after = libraries(job)
    result, not_read = Comparison(before, after), []
    for file in job["sources"]:
        try:
            with open(file, "rb") as source:
                tree = ast.parse(source.read())
        except (OSError, SyntaxError, ValueError, RecursionError):
            not_read.append(file)
            continue
        result.file(file, tree)
    return {
        "files": len(job["sources"]) - len(not_read), "notRead": not_read,
        "uses": sorted(result.uses.values(), key=lambda one: one["name"]),
        "breaks": result.breaks, "changed": result.changed, "obsolete": result.obsolete, "notKnown": result.not_known,
    }


# What a package offers to everybody.


def is_public(name):
    return all(not part.startswith("_") or part.startswith("__") and part.endswith("__") for part in name.split("."))


def modules(library):
    for folder in library.folders:
        for home, inside, files in os.walk(folder):
            inside[:] = sorted(one for one in inside if one.isidentifier() and one not in ("tests", "test", "testing"))
            parts = [] if home == folder else os.path.relpath(home, folder).split(os.sep)
            for file in sorted(files):
                stem, kind = os.path.splitext(file)
                name = ".".join(parts if stem == "__init__" else [*parts, stem])
                if kind == ".py" and name and stem.isidentifier() and is_public(name):
                    yield name


def offered(library, module):
    """The public names of a module: what it defines, and what it takes from the rest of the package to offer it."""
    if not isinstance(library.read(module), tuple):
        return {}
    package = library.read(module)[1]
    found = {}
    for name, nodes in library.names(module).found.items():
        imported = isinstance(nodes[-1], tuple)
        if is_public(name) and name != "__all__" and (package or not imported):
            value = library.find(module, name)
            if not isinstance(value, (Outside, Unknown, Module)) or not imported:
                found[f"{module}.{name}"] = value
    return found


def shown(function):
    return " | ".join(str(signature(node, function.bound) or "(...)").replace("'", "") for node in function.nodes)


def surface(job):
    """What the new version of a package no longer offers, or offers in another form."""
    before, after = libraries(job)
    changes, count, not_known = [], 0, 0

    def check(name, old, new):
        nonlocal count, not_known
        count += 1
        if isinstance(new, Unknown) or isinstance(old, Unknown):
            not_known += 1
        elif new is ABSENT:
            changes.append({"kind": "removed", "name": name, "before": shown(old) if isinstance(old, Function) else "", "after": ""})
        elif isinstance(old, Function) and isinstance(new, Function):
            if shown(old) != shown(new):
                changes.append({"kind": "changed", "name": name, "before": shown(old), "after": shown(new)})
        elif isinstance(old, Class) and isinstance(new, Class):
            for member, nodes in before.class_names(old).found.items():
                if is_public(member) and isinstance(nodes[-1], FUNCTIONS):
                    check(f"{name}.{member}", before.attribute(old, member), after.attribute(new, member))

    for module in modules(before):
        there = after.module(module)
        if there is ABSENT:
            count += 1
            changes.append({"kind": "removed", "name": module, "before": "", "after": ""})
            continue
        for name, old in offered(before, module).items():
            check(name, old, after.find(module, name.rpartition(".")[2]))
    return {"before": count, "notKnown": not_known, "changes": changes}
