"""Tells whether what a call reaches is defined in the same way in both versions.

Some functions cannot be followed: a class with a metaclass, a function that a decorator makes, a compiled
function. When everything that decides which arguments it takes is written the same in both versions, a call
that fitted before still fits.

This answers for calls only. Whether a name exists on an object can depend on data that is somewhere else.
"""

import ast
import functools
import hashlib
import os

from library import ABSENT, FUNCTIONS, Class, Module, Names, Outside, Unknown, collect

DEEPEST = 12


def locate(library, module, name, seen=()):
    """Where a name of a module is really defined: (the module, its nodes), or None when that is not clear."""
    if (module, name) in seen or len(seen) > DEEPEST:
        return None
    seen = (*seen, (module, name))
    content = library.read(module)
    if isinstance(content, tuple):
        names = library.names(module)
        nodes = names.found.get(name)
        if nodes and all(isinstance(one, tuple) for one in nodes):
            places = [imported(library, module, one, seen) for one in nodes]
            return places[0] if len(places) == 1 else None
        if nodes:
            return None if any(isinstance(one, tuple) for one in nodes) else (module, nodes)
        for star in names.stars:
            source = library._source(module, star)
            if library._inside(source):
                there = library.find(source, name)
                if there is not ABSENT and not isinstance(there, Unknown):
                    return locate(library, source, name, seen)
    nodes = stub(library, module).get(name)
    if not nodes:
        return None
    if all(isinstance(one, tuple) for one in nodes):
        return imported(library, module, nodes[0], seen) if len(nodes) == 1 else None
    return None if any(isinstance(one, tuple) for one in nodes) else (module + " (stub)", nodes)


def imported(library, module, node, seen):
    node, alias = node
    if isinstance(node, ast.Import):
        return None
    source = library._source(module, node)
    return locate(library, source, alias.name, seen) if library._inside(source) else None


@functools.lru_cache(maxsize=None)
def stub(library, module):
    """What the type stub next to a module declares."""
    for folder in library.folders:
        base = os.path.join(folder, *module.split("."))
        for file in (os.path.join(base, "__init__.pyi"), base + ".pyi"):
            if os.path.isfile(file):
                try:
                    with open(file, "rb") as source:
                        return collect(ast.parse(source.read()).body, Names()).found
                except (SyntaxError, ValueError, RecursionError):
                    return {}
    return {}


def takes_anything(node):
    return bool(node.args.vararg or node.args.kwarg)


def text(node):
    """A piece of source as text, without the types of arguments and results: Python does not check these."""
    if isinstance(node, list):
        return "[" + ",".join(map(text, node)) + "]"
    if not isinstance(node, ast.AST):
        return repr(node)
    left_out = ("annotation",) if isinstance(node, ast.arg) else ("returns",) if isinstance(node, FUNCTIONS) else ()
    fields = [f"{name}={text(value)}" for name, value in ast.iter_fields(node) if name not in (*left_out, "type_comment")]
    return f"{type(node).__name__}({','.join(fields)})"


def form(node, whole):
    """What decides how a definition can be called. `whole` adds the body of a function."""
    if isinstance(node, FUNCTIONS):
        # A function that takes anything checks its arguments in the body.
        parts = [type(node).__name__, text(node.args), text(node.decorator_list)]
        return [*parts, text(node.body)] if whole or takes_anything(node) else parts
    if isinstance(node, ast.ClassDef):
        parts = [text(node.decorator_list), text(node.bases), text(node.keywords)]
        for one in node.body:
            if isinstance(one, FUNCTIONS):
                if whole or one.name in ("__init__", "__new__", "__call__"):
                    parts += [one.name, *form(one, whole)]
            elif not isinstance(one, ast.Expr):
                parts.append(text(one))
        return parts
    return [text(node)]


def leans_on(node, whole):
    """The names that also decide it, and whether their bodies count."""
    if isinstance(node, FUNCTIONS):
        found = [(one, True) for one in node.decorator_list]
        # What it hands its arguments to decides as well.
        return found + called_in(node) if whole or takes_anything(node) else found
    if isinstance(node, ast.ClassDef):
        found = [(one, True) for one in node.decorator_list] + [(one, False) for one in node.bases]
        found += [(one.value, True) for one in node.keywords]
        for one in node.body:
            if isinstance(one, FUNCTIONS) and (whole or one.name in ("__init__", "__new__", "__call__")):
                found += leans_on(one, whole)
        return found
    value = getattr(node, "value", None)
    return [(one, True) for one in ast.walk(value) if isinstance(one, (ast.Name, ast.Attribute))] if value else []


def called_in(function):
    """What the body of a function calls, without what is only known inside of it."""
    own = {one.arg for one in ast.walk(function) if isinstance(one, ast.arg)}
    own |= {one.id for one in ast.walk(function) if isinstance(one, ast.Name) and isinstance(one.ctx, ast.Store)}
    own |= {one.name for one in ast.walk(function) if isinstance(one, (*FUNCTIONS, ast.ClassDef))}
    found = []
    for one in ast.walk(function):
        if isinstance(one, ast.Call):
            root = one.func
            while isinstance(root, ast.Attribute):
                root = root.value
            if isinstance(root, ast.Name) and root.id not in own and root.id != "super":
                found.append((one.func, True))
    return found


class Descriptions:
    """Describes the definitions of one version, each one once."""

    def __init__(self, library):
        self.library = library
        self.known = {}

    def of(self, place, whole=False):
        """What decides how a definition can be called, as a short text, or None when a part of it is not clear."""
        if place is None:
            return None
        module, nodes = place
        if module.endswith(" (stub)"):
            # Variants that only differ in their types are one.
            return repr(sorted({repr(form(node, whole)) for node in nodes}))
        key = (module, tuple(map(id, nodes)), whole)
        if key not in self.known:
            self.known[key] = None  # A definition that leads back to itself is not clear.
            self.known[key] = self._describe(module, nodes, whole)
        return self.known[key]

    def _describe(self, module, nodes, whole):
        found = []
        for node in nodes:
            found += form(node, whole)
            for one, whole_too in leans_on(node, whole):
                one = one.func if isinstance(one, ast.Call) else one
                one = one.value if isinstance(one, ast.Subscript) else one
                if isinstance(self.library.expression(module, one), Outside):
                    continue  # An upgrade of this package does not change it.
                inner = self.of(self.named(module, one), whole_too)
                if inner is None:
                    return None
                found.append(inner)
        return hashlib.sha256(repr(found).encode()).hexdigest()

    def named(self, module, node):
        if isinstance(node, ast.Name):
            return locate(self.library, module, node.id)
        if isinstance(node, ast.Attribute):
            home = self.library.expression(module, node.value)
            if isinstance(home, Module):
                return locate(self.library, home.name, node.attr)
            # An object with a declared type, such as `_rand: RandomState`.
            made = self.named(module, node.value)
            if made and len(made[1]) == 1 and isinstance(made[1][0], ast.AnnAssign):
                cls = self.library.expression(made[0], made[1][0].annotation)
                nodes = self.library.class_names(cls).found.get(node.attr) if isinstance(cls, Class) else None
                return (cls.module, nodes) if nodes else None
        return None


def definition(library, path, value_of):
    """The definition that a path of the project leads to."""
    if path[0] == "call":
        return definition(library, path[1], value_of)
    if path[0] != "attr":
        return None
    home = value_of(path[1], library)
    if isinstance(home, Module):
        return locate(library, home.name, path[2])
    if isinstance(home, Class):
        nodes = library.class_names(home).found.get(path[2])
        return (home.module, nodes) if nodes else None
    return None


def same_call(before, after, path, value_of):
    """Whether what a call reaches is defined the same. `before` and `after` are `Descriptions`."""
    old, new = (one.of(definition(one.library, path, value_of)) for one in (before, after))
    return old is not None and old == new


def same_decorators(before, after, old, new):
    """Whether what changes the arguments of a function is the same in both versions."""
    told = []
    for described, function in ((before, old), (after, new)):
        parts = []
        for node in function.nodes:
            for one in node.decorator_list:
                if described.library.keeps_arguments(function.module, one):
                    continue
                maker = one.func if isinstance(one, ast.Call) else one
                if isinstance(described.library.expression(function.module, maker), Outside):
                    parts.append(text(one))
                    continue
                inner = described.of(described.named(function.module, maker), True)
                if inner is None:
                    return False
                parts += [text(one), inner]
        told.append(parts)
    return told[0] == told[1]
