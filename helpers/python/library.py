"""Reads what a Python package offers, from its source.

Nothing is imported. A name counts as absent only when everything that could define it was read. Whatever
is made while the package runs, or sits in a compiled file, is `Unknown`.
"""

import ast
import builtins
import functools
import importlib
import inspect
import os
import sys
from dataclasses import dataclass

DEEPEST = 40
FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)
COMPILED = (".so", ".pyd")
# Decorators after which a function takes the same arguments as before.
SAME_ARGUMENTS = {
    "staticmethod", "classmethod", "overload", "override", "final", "abstractmethod", "lru_cache", "cache",
    "contextmanager", "asynccontextmanager", "deprecated", "no_type_check", "wraps", "coroutine",
}
PROPERTIES = {"property", "cached_property", "abstractproperty", "getter", "setter", "deleter"}
# These say something about types and add no member.
WITHOUT_MEMBERS = {("typing", "Generic"), ("typing", "Protocol"), ("typing_extensions", "Protocol"), ("abc", "ABC")}
# Importing these standard modules does something visible.
NOT_IMPORTED = {"this", "antigravity", "idlelib", "turtle", "tkinter", "__main__"}


@dataclass(frozen=True)
class Module:
    name: str


@dataclass(frozen=True, eq=False)
class Class:
    module: str
    node: ast.ClassDef


@dataclass(frozen=True)
class Instance:
    of: object


@dataclass(frozen=True, eq=False)
class Function:
    module: str
    nodes: tuple
    bound: bool = False
    owner: object = None


@dataclass(frozen=True)
class Outside:
    """Something of the standard library or of another package."""

    module: str
    name: str = ""


@dataclass(frozen=True)
class Present:
    """It is there, and what it is cannot be told."""


@dataclass(frozen=True)
class Unknown:
    reason: str


ABSENT = None
PRESENT = Present()


class Names:
    """What the body of a module or class defines."""

    def __init__(self):
        self.found = {}
        self.stars = []
        self.dynamic = ""

    def add(self, name, node, sometimes):
        earlier = self.found.get(name, [])
        keep = sometimes or (earlier and all(isinstance(one, FUNCTIONS) and "overload" in decorators(one) for one in earlier))
        self.found[name] = [*earlier, node] if keep else [node]


def last_part(node):
    if isinstance(node, ast.Call):
        node = node.func
    if isinstance(node, ast.Subscript):
        node = node.value
    return node.attr if isinstance(node, ast.Attribute) else node.id if isinstance(node, ast.Name) else ""


def decorators(node):
    return {last_part(one) for one in node.decorator_list}


def collect(body, names, sometimes=False):
    for node in body:
        if isinstance(node, (*FUNCTIONS, ast.ClassDef)):
            names.add(node.name, node, sometimes)
            if node.name == "__getattr__":
                names.dynamic = "it answers to names while it runs (__getattr__)"
            if isinstance(node, FUNCTIONS):
                for inner in ast.walk(node):
                    if isinstance(inner, ast.Global):
                        for name in inner.names:
                            names.add(name, inner, True)
        elif isinstance(node, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
            targets = node.targets if isinstance(node, ast.Assign) else [node.target]
            for target in targets:
                simple = isinstance(target, ast.Name)
                for one in ast.walk(target):
                    if isinstance(one, ast.Name) and isinstance(one.ctx, ast.Store):
                        names.add(one.id, node if simple else target, sometimes or isinstance(node, ast.AugAssign))
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            for alias in node.names:
                if alias.name == "*":
                    names.stars.append(node)
                else:
                    names.add(alias.asname or alias.name.split(".")[0], (node, alias), sometimes)
        elif isinstance(node, ast.Delete):
            for target in node.targets:
                if isinstance(target, ast.Name):
                    names.found.pop(target.id, None)
        elif isinstance(node, (ast.For, ast.AsyncFor)):
            for one in ast.walk(node.target):
                if isinstance(one, ast.Name):
                    names.add(one.id, node.target, True)
        elif isinstance(node, ast.Match):
            for case in node.cases:
                collect(case.body, names, True)
        for inner in ast.walk(node) if isinstance(node, (ast.Expr, ast.Assign, ast.If, ast.While)) else ():
            if isinstance(inner, ast.NamedExpr):
                names.add(inner.target.id, inner.target, True)
        if not isinstance(node, (*FUNCTIONS, ast.ClassDef)):
            always = isinstance(node, (ast.With, ast.AsyncWith))
            for part in ("body", "orelse", "finalbody"):
                collect(getattr(node, part, None) or [], names, sometimes or not always)
            for handler in getattr(node, "handlers", None) or []:
                collect(handler.body, names, True)
    return names


def makes_names(tree):
    """Why the names of a module are not all in its source, or an empty string."""
    for node in ast.walk(tree):
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id in ("globals", "exec"):
            return f"it makes names while it runs ({node.func.id})"
        if isinstance(node, ast.Attribute) and node.attr == "modules" and isinstance(node.value, ast.Name) and node.value.id == "sys":
            return "it changes modules while it runs (sys.modules)"
    return ""


class Library:
    """One version of a package: folders as they are after unpacking its wheel."""

    def __init__(self, folders):
        self.folders = folders
        self._names = {}
        self._classes = {}

    def tops(self):
        found = set()
        for folder in self.folders:
            for entry in os.scandir(folder):
                name = entry.name.split(".")[0]
                if not name.isidentifier():
                    continue
                if entry.is_dir() and "." not in entry.name or entry.name.endswith((".py", *COMPILED)):
                    found.add(name)
        return found

    @functools.cached_property
    def _top(self):
        return self.tops()

    @functools.lru_cache(maxsize=None)
    def read(self, name):
        """(syntax tree, is a package), a reason why it cannot be read, or None when there is no such module."""
        parts = name.split(".")
        reason = None
        for folder in self.folders:
            base = os.path.join(folder, *parts)
            for file, package in ((os.path.join(base, "__init__.py"), True), (base + ".py", False),
                                  (os.path.join(base, "__init__.pyi"), True), (base + ".pyi", False)):
                if os.path.isfile(file):
                    try:
                        with open(file, "rb") as source:
                            return ast.parse(source.read()), package
                    except (SyntaxError, ValueError, RecursionError):
                        return f"{name} is not valid for this version of Python"
            if os.path.isdir(base):
                files = [one for _, _, inside in os.walk(base) for one in inside]
                if any(one.endswith((".py", ".pyi", *COMPILED)) for one in files):
                    return ast.parse(""), True
            home = os.path.dirname(base)
            if os.path.isdir(home) and any(
                one.startswith(parts[-1] + ".") and one.endswith(COMPILED) for one in os.listdir(home)
            ):
                reason = f"{name} is compiled"
        return reason

    def names(self, name):
        if name not in self._names:
            tree, _ = self.read(name)
            names = collect(tree.body, Names())
            names.dynamic = names.dynamic or makes_names(tree)
            self._names[name] = names
        return self._names[name]

    def module(self, name):
        """A module by its full name."""
        if name.split(".")[0] not in self._top:
            return Outside(name)
        if self.read(name) is not None:
            return Module(name)
        parent, _, last = name.rpartition(".")
        if not parent:
            return ABSENT
        above = self.module(parent)
        return self.find(parent, last) if isinstance(above, Module) else above

    def find(self, module, name, seen=()):
        """What `name` is in a module."""
        if (module, name) in seen or len(seen) > DEEPEST:
            return Unknown(f"{module}.{name} is defined through itself")
        seen = (*seen, (module, name))
        content = self.read(module)
        if content is None:
            return ABSENT
        if isinstance(content, str):
            return PRESENT if name in self.declared(module) else Unknown(content)
        names = self.names(module)
        if name in names.found:
            return self._merge([self._defined(module, one, name, seen) for one in names.found[name]], module)
        open_question = f"{module}: {names.dynamic}" if names.dynamic else ""
        for star in names.stars:
            source = self._source(module, star)
            if not self._inside(source):
                open_question = open_question or f"{module} takes everything from {source}"
                continue
            exported = self.exported(source)
            if name.startswith("_") if exported is None else name not in exported:
                continue
            answer = self.find(source, name, seen)
            if exported is None and isinstance(answer, Outside):
                # Something that module only uses itself, as far as can be told.
                answer = Unknown(f"what {source} hands on is decided while it runs")
            if isinstance(answer, Unknown):
                open_question = open_question or answer.reason
            elif answer is not ABSENT:
                return answer
        if self.read(f"{module}.{name}") is not None:
            return Module(f"{module}.{name}")
        if name in ("__name__", "__file__", "__doc__", "__path__", "__package__", "__spec__", "__dict__"):
            return PRESENT
        if open_question:
            return PRESENT if name in self.declared(module) else Unknown(open_question)
        return ABSENT

    @functools.lru_cache(maxsize=None)
    def declared(self, module):
        """
        Names in the type stub next to a module. One that is there exists. One that is missing says nothing,
        because stubs leave things out.
        """
        for folder in self.folders:
            base = os.path.join(folder, *module.split("."))
            for file in (os.path.join(base, "__init__.pyi"), base + ".pyi"):
                if os.path.isfile(file):
                    try:
                        with open(file, "rb") as source:
                            return set(collect(ast.parse(source.read()).body, Names()).found)
                    except (SyntaxError, ValueError, RecursionError):
                        return set()
        return set()

    @functools.lru_cache(maxsize=None)
    def exported(self, module):
        """The names in `__all__`, or None when there is no such list or it is not written out."""
        content = self.read(module)
        if not isinstance(content, tuple):
            return None
        listed = None
        for node in ast.walk(content[0]):
            if isinstance(node, ast.Name) and node.id == "__all__" and isinstance(node.ctx, ast.Load):
                return None
            if isinstance(node, (ast.Assign, ast.AugAssign, ast.AnnAssign)):
                targets = node.targets if isinstance(node, ast.Assign) else [node.target]
                if any(isinstance(one, ast.Name) and one.id == "__all__" for one in targets):
                    try:
                        listed = (listed or set()) | set(ast.literal_eval(node.value))
                    except (ValueError, TypeError):
                        return None
        return listed

    def _inside(self, module):
        return module.split(".")[0] in self._top

    def _source(self, module, node):
        """The module that a `from ... import` names."""
        if not node.level:
            return node.module or ""
        content = self.read(module)
        parts = module.split(".")
        parts = parts if content[1] else parts[:-1]
        parts = parts[: len(parts) - node.level + 1]
        return ".".join([*parts, *([node.module] if node.module else [])])

    def _merge(self, values, module):
        """One answer for a name that is defined in several places, such as both sides of an `if`."""
        if len(values) == 1:
            # A name that leads nowhere is still a name.
            return Unknown("it leads to something that is not there") if values[0] is ABSENT else values[0]
        if all(isinstance(one, Function) for one in values):
            nodes = [node for one in values for node in one.nodes]
            real = [node for node in nodes if "overload" not in decorators(node)]
            return Function(values[0].module, tuple(real or nodes))
        return PRESENT

    def _defined(self, module, node, name, seen):
        if isinstance(node, tuple):
            node, alias = node
            if isinstance(node, ast.Import):
                return self.module(alias.name if alias.asname else alias.name.split(".")[0])
            source = self._source(module, node)
            if (source, alias.name) in seen and self.read(f"{source}.{alias.name}") is not None:
                return Module(f"{source}.{alias.name}")  # `from . import errors` in the package itself.
            return self.find(source, alias.name, seen) if self._inside(source) else Outside(source, alias.name)
        if isinstance(node, FUNCTIONS):
            return Function(module, (node,))
        if isinstance(node, ast.ClassDef):
            return self._classes.setdefault(id(node), Class(module, node))
        if isinstance(node, (ast.Assign, ast.AnnAssign)) and isinstance(node.value, (ast.Name, ast.Attribute)):
            value = self.expression(module, node.value, seen)
            return PRESENT if value is ABSENT or isinstance(value, Unknown) else value
        return PRESENT

    def expression(self, module, node, seen=()):
        """What a name such as `Session` or `sessions.Session` means inside of a module of the package."""
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            try:
                node = ast.parse(node.value, mode="eval").body
            except SyntaxError:
                return Unknown("a type that cannot be read")
        if isinstance(node, ast.Subscript):
            return self.expression(module, node.value, seen)
        if isinstance(node, ast.Name):
            value = self.find(module, node.id, seen)
            made = isinstance(self.read(module), tuple) and node.id in self.names(module).found
            return Outside("builtins", node.id) if hasattr(builtins, node.id) and not made else value
        if isinstance(node, ast.Attribute):
            return self.attribute(self.expression(module, node.value, seen), node.attr, seen)
        return Unknown("it is made while the package runs")

    def attribute(self, value, name, seen=()):
        """What `value.name` is."""
        if len(seen) > DEEPEST:
            return Unknown("it is defined through itself")
        if isinstance(value, Module):
            return self.find(value.name, name, seen)
        if isinstance(value, Class):
            return self._member(value, name, False)
        if isinstance(value, Instance) and isinstance(value.of, Class):
            return self._member(value.of, name, True)
        if isinstance(value, Outside):
            return Outside(f"{value.module}.{value.name}".rstrip("."), name)
        if value is ABSENT or isinstance(value, Unknown):
            return value
        return Unknown("the type of the object is not known")

    @functools.lru_cache(maxsize=None)
    def class_names(self, cls):
        return collect(cls.node.body, Names())

    @functools.lru_cache(maxsize=None)
    def instance_names(self, cls):
        """What the methods of a class set on `self`; None when they set names that are not in the source."""
        found = set()
        for method in ast.walk(cls.node):
            if not isinstance(method, FUNCTIONS) or not (method.args.posonlyargs + method.args.args):
                continue
            me = (method.args.posonlyargs + method.args.args)[0].arg
            for node in ast.walk(method):
                if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name) and node.value.id == me:
                    if node.attr == "__dict__":
                        return None
                    if isinstance(node.ctx, ast.Store):
                        found.add(node.attr)
                if isinstance(node, ast.Call) and last_part(node) in ("setattr", "__setattr__", "vars"):
                    return None
        return found

    def _member(self, cls, name, of_instance, depth=0):
        """A member of a class or of an object of it, through the base classes."""
        if depth > DEEPEST:
            return Unknown("its base classes lead in a circle")
        names = self.class_names(cls)
        if name in names.found:
            value = self._merge([self._defined(cls.module, one, name, ()) if not isinstance(one, ast.Assign)
                                 else PRESENT for one in names.found[name]], cls.module)
            return self._as_member(cls, value, of_instance)
        where = cls.node.name
        open_question = ""
        if of_instance or name in ("__class__", "__dict__"):
            set_by_methods = self.instance_names(cls)
            if set_by_methods is None:
                open_question = f"{where} sets names while it runs"
            elif name in set_by_methods:
                return PRESENT
        if names.dynamic and of_instance or "__getattribute__" in names.found:
            open_question = f"{where} answers to names while it runs (__getattr__)"
        for keyword in cls.node.keywords:
            if keyword.arg == "metaclass" and last_part(keyword.value) != "ABCMeta":
                open_question = open_question or f"{where} is built by a metaclass"
        if decorators(cls.node) - {"dataclass", "final", "runtime_checkable", "deprecated", "total_ordering"}:
            open_question = open_question or f"{where} is changed by a decorator"
        for base in cls.node.bases:
            above = self.expression(cls.module, base)
            if isinstance(above, Class):
                answer = self._member(above, name, of_instance, depth + 1)
            elif isinstance(above, Outside):
                answer = outside_member(above, name)
            else:
                answer = Unknown(f"a base class of {where} is not known")
            if isinstance(answer, Unknown):
                open_question = open_question or answer.reason
            elif answer is not ABSENT:
                return answer
        if not open_question and hasattr(object, name):
            return PRESENT
        return Unknown(open_question) if open_question else ABSENT

    def _as_member(self, cls, value, of_instance):
        if not isinstance(value, Function):
            return value
        marks = {mark for node in value.nodes for mark in decorators(node)}
        if marks & PROPERTIES:
            return self.result(Function(value.module, value.nodes, False, cls), False) if of_instance else PRESENT
        static = "staticmethod" in marks
        return Function(value.module, value.nodes, not static and (of_instance or "classmethod" in marks), cls)

    def call(self, value):
        """What a call gives back."""
        if isinstance(value, Class):
            made = self._member(value, "__new__", False)
            return Unknown(f"{value.node.name} decides itself what it makes") if isinstance(made, Function) else Instance(value)
        return self.result(value, True) if isinstance(value, Function) else Unknown("what the call returns is not known")

    def result(self, function, called):
        """The declared result of a function, when it is a class of the package."""
        nodes = function.nodes
        unclear = Unknown("what it returns is not declared")
        if len(nodes) != 1 or nodes[0].returns is None or (called and isinstance(nodes[0], ast.AsyncFunctionDef)):
            return unclear if called else PRESENT
        if "contextmanager" in decorators(nodes[0]):
            return unclear
        returns = nodes[0].returns
        if last_part(returns) == "Self" and function.owner is not None:
            return Instance(function.owner)
        if isinstance(returns, ast.Subscript):
            return unclear if called else PRESENT
        value = self.expression(function.module, returns)
        return Instance(value) if isinstance(value, Class) else unclear if called else PRESENT

    def entered(self, value):
        """What `with value as name` puts in the name."""
        enter = self.attribute(value, "__enter__")
        if isinstance(enter, Function) and isinstance(value, Instance) and len(enter.nodes) == 1:
            returned = [node.value for node in ast.walk(enter.nodes[0]) if isinstance(node, ast.Return)]
            first = (enter.nodes[0].args.posonlyargs + enter.nodes[0].args.args)[:1]
            if returned and first and all(isinstance(one, ast.Name) and one.id == first[0].arg for one in returned):
                return value
            return self.result(enter, True)
        return Unknown("what the `with` statement gives is not known")

    def callable_as(self, value):
        """The function that a call reaches, for classes their `__init__`."""
        if isinstance(value, Function):
            return value
        if not isinstance(value, Class):
            return Unknown("what is called is not known")
        if decorators(value.node):
            return Unknown(f"{value.node.name} is changed by a decorator")
        made, init = self._member(value, "__new__", True), self._member(value, "__init__", True)
        if isinstance(made, Function) and init is PRESENT:
            return made
        if isinstance(made, Function):
            return Unknown(f"{value.node.name} decides itself how it is made")
        # `__init__` of Python's own classes.
        return made if isinstance(made, Unknown) else init

    def keeps_arguments(self, module, decorator):
        """Whether the decorated function takes the same arguments as the one in the source."""
        if last_part(decorator) in SAME_ARGUMENTS:
            return True
        maker = self.expression(module, decorator.func if isinstance(decorator, ast.Call) else decorator)
        if not isinstance(maker, Function) or len(maker.nodes) != 1:
            return False
        inner = [one for one in ast.walk(maker.nodes[0]) if isinstance(one, FUNCTIONS) and "wraps" in decorators(one)]
        return bool(inner) and all(passes_on(one) for one in inner)

    def certain(self, function):
        """Whether the arguments in the source are those that callers can give."""
        return all(self.keeps_arguments(function.module, one) for node in function.nodes for one in node.decorator_list)


def passes_on(wrapper):
    """Whether a wrapper takes anything and hands on exactly that."""
    given = wrapper.args
    if given.args or given.posonlyargs or given.kwonlyargs or not given.vararg or not given.kwarg:
        return False
    stars = (given.vararg.arg, given.kwarg.arg)
    handed_on = False
    for node in ast.walk(wrapper):
        if isinstance(node, ast.Call):
            names = [one.value.id for one in node.args if isinstance(one, ast.Starred) and isinstance(one.value, ast.Name)]
            names += [one.value.id for one in node.keywords if one.arg is None and isinstance(one.value, ast.Name)]
            if names and (tuple(names) != stars or len(node.args) + len(node.keywords) != 2):
                return False
            handed_on = handed_on or bool(names)
        elif isinstance(node, ast.Name) and node.id in stars and not isinstance(node.ctx, ast.Load):
            return False
        elif isinstance(node, ast.Subscript) and isinstance(node.value, ast.Name) and node.value.id in stars:
            return False
        elif isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name) and node.value.id in stars:
            return False
    return handed_on


@functools.lru_cache(maxsize=None)
def outside_member(cls, name):
    """A member of a class of the standard library. Only the standard library is imported for this."""
    if (cls.module, cls.name) in WITHOUT_MEMBERS:
        return ABSENT
    top = cls.module.split(".")[0]
    unclear = Unknown(f"a base class comes from {cls.module or 'another package'}")
    if top not in sys.stdlib_module_names or top in NOT_IMPORTED:
        return unclear
    try:
        real = getattr(importlib.import_module(cls.module), cls.name)
    except (ImportError, AttributeError):
        return unclear
    if not inspect.isclass(real):
        return unclear
    if hasattr(real, name):
        return PRESENT
    # What `__init__` sets on the object cannot be seen on the class.
    plain = real.__module__ == "builtins" or real is object
    return ABSENT if plain and type(real) is type else unclear
