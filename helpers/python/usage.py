"""Finds how a project's own code uses packages.

Every use is written as a path, such as ("attr", ("module", "yaml"), "load"), so that it can be followed in
the old and in the new version. A name that is bound more than once, or in a way that cannot be followed,
has no path and is left out: a path is never a guess.
"""

import ast
import re

FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)
SCOPES = (*FUNCTIONS, ast.ClassDef, ast.Lambda, ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)
IMPORT_ERRORS = {"ImportError", "ModuleNotFoundError"}
CATCH_ALL = {"Exception", "BaseException"}
OTHER_WAY = {"version", "second"}
VERSION_TEST = re.compile(r"version|TYPE_CHECKING|hasattr|find_spec|HAS_|has_", re.IGNORECASE)
DOTTED = re.compile(r"[A-Za-z_]\w*(\.[A-Za-z_]\w*)+")


class Scope:
    def __init__(self, node, parent):
        self.node = node
        self.parent = parent
        self.bound = {}
        self.outer = set()

    def bind(self, name, path):
        if name in self.outer:
            top = self
            while top.parent:
                top = top.parent
            top.bound.setdefault(name, []).append(None)
        else:
            self.bound.setdefault(name, []).append(path)

    def look_up(self, name):
        """The one meaning of a name here, or None."""
        scope = self
        while scope:
            # The names of a class body are not seen by the functions in it.
            if name in scope.bound and (scope is self or not isinstance(scope.node, ast.ClassDef)):
                paths = scope.bound[name]
                return paths[0] if all(path == paths[0] for path in paths) else None
            scope = scope.parent
        return None


class Use:
    """
    One place in the project. `call` is the syntax of a call. `guarded` says that the code expects a failure
    here, and `perhaps` that this code is the second way of doing something, which may never run.
    """

    def __init__(self, path, node, call=None, guards=frozenset(), text=False):
        self.path, self.line, self.call, self.text = path, node.lineno, call, text
        self.guarded = bool(guards - {"second"})
        self.perhaps = "second" in guards


def origin(path):
    """The module that a path starts from."""
    while path and path[0] != "module":
        path = path[1]
    return path[1] if path else None


def written(path):
    """A path as a reader would write it."""
    kind = path[0]
    if kind == "module":
        return path[1]
    if kind == "attr":
        return f"{written(path[1])}.{path[2]}"
    return f"{written(path[1])}()" if kind == "call" else written(path[1])


class Reader:
    def __init__(self, tree, tops):
        self.tops = tops
        self.uses = []
        self.stars = []
        self.scopes = {}
        self.classes = {}
        self.guards = [frozenset()]
        top = Scope(tree, None)
        self._bind_all(tree, top)
        self._visit(tree, top)

    # What each name is bound to. Paths that need other names are made when they are asked for.

    def _bind_all(self, node, scope):
        self.scopes[node] = scope
        for child in ast.iter_child_nodes(node):
            self._bind(child, scope)

    def _bind(self, node, scope):
        if isinstance(node, (ast.Global, ast.Nonlocal)):
            scope.outer.update(node.names)
        elif isinstance(node, ast.Import):
            for alias in node.names:
                module = alias.name if alias.asname else alias.name.split(".")[0]
                scope.bind(alias.asname or module, ("module", module))
        elif isinstance(node, ast.ImportFrom):
            for alias in node.names:
                if alias.name != "*":
                    source = ("attr", ("module", node.module), alias.name) if node.module and not node.level else None
                    scope.bind(alias.asname or alias.name, source)
        elif isinstance(node, (*FUNCTIONS, ast.ClassDef)):
            scope.bind(node.name, ("class", node) if isinstance(node, ast.ClassDef) else None)
        elif isinstance(node, (ast.Assign, ast.AnnAssign)) and node.value is not None:
            targets = node.targets if isinstance(node, ast.Assign) else [node.target]
            for target in targets:
                if isinstance(target, ast.Name):
                    scope.bind(target.id, ("later", node.value, scope))
        elif isinstance(node, (ast.With, ast.AsyncWith)):
            for item in node.items:
                if isinstance(item.optional_vars, ast.Name) and isinstance(node, ast.With):
                    scope.bind(item.optional_vars.id, ("entered", item.context_expr, scope))
        elif isinstance(node, ast.ExceptHandler) and node.name:
            scope.bind(node.name, None)
        elif isinstance(node, (ast.MatchAs, ast.MatchStar)) and node.name:
            scope.bind(node.name, None)
        elif isinstance(node, ast.Name) and not isinstance(node.ctx, ast.Load):
            scope.bind(node.id, None)
        if isinstance(node, SCOPES):
            inner = Scope(node, scope)
            if hasattr(node, "args"):
                self._bind_arguments(node, inner)
            outside = [*getattr(node, "decorator_list", []), *getattr(node, "bases", [])]
            if hasattr(node, "args"):
                outside.append(node.args)  # Defaults and annotations are read outside of the function.
            for child in outside:
                self._bind(child, scope)
            self.scopes[node] = inner
            for child in ast.iter_child_nodes(node):
                if child not in outside:
                    self._bind(child, inner)
            return
        known = self._known_targets(node)
        for child in ast.iter_child_nodes(node):
            if child not in known:
                self._bind(child, scope)

    def _known_targets(self, node):
        """Names that were bound above with what is assigned to them."""
        if isinstance(node, ast.Assign):
            return [one for one in node.targets if isinstance(one, ast.Name)]
        if isinstance(node, ast.AnnAssign) and node.value is not None and isinstance(node.target, ast.Name):
            return [node.target]
        if isinstance(node, ast.withitem) and isinstance(node.optional_vars, ast.Name):
            return [node.optional_vars]
        return []

    def _bind_arguments(self, node, inner):
        given = node.args
        every = [*given.posonlyargs, *given.args, *given.kwonlyargs]
        owner = inner.parent.node if isinstance(inner.parent.node, ast.ClassDef) else None
        marks = {one.id for one in getattr(node, "decorator_list", []) if isinstance(one, ast.Name)}
        for index, one in enumerate(every):
            if index == 0 and owner is not None and isinstance(node, FUNCTIONS) and not marks & {"staticmethod", "classmethod"}:
                inner.bind(one.arg, ("self", owner))
            else:
                inner.bind(one.arg, ("typed", one.annotation, inner.parent) if one.annotation is not None else None)
        for one in (given.vararg, given.kwarg):
            if one is not None:
                inner.bind(one.arg, None)

    # The path of an expression.

    def path(self, node, scope, depth=0):
        if depth > 30:
            return None
        if isinstance(node, ast.Name):
            return self._followed(scope.look_up(node.id), depth)
        if isinstance(node, ast.Attribute):
            if isinstance(node.value, ast.Name):
                bound = scope.look_up(node.value.id)
                if bound and bound[0] == "self":
                    return self._of_self(bound[1], node.attr, depth)
            base = self.path(node.value, scope, depth + 1)
            return ("attr", base, node.attr) if base else None
        if isinstance(node, ast.Call):
            base = self.path(node.func, scope, depth + 1)
            return ("call", base) if base else None
        return None

    def _followed(self, bound, depth):
        if bound is None or bound[0] in ("module", "attr"):
            return bound
        if bound[0] == "later":
            return self.path(bound[1], bound[2], depth + 1)
        if bound[0] == "entered":
            base = self.path(bound[1], bound[2], depth + 1)
            return ("enter", base) if base else None
        if bound[0] == "typed":
            annotation = bound[1]
            if isinstance(annotation, ast.Constant) and isinstance(annotation.value, str):
                try:
                    annotation = ast.parse(annotation.value, mode="eval").body
                except SyntaxError:
                    return None
            if not isinstance(annotation, (ast.Name, ast.Attribute)):
                return None
            base = self.path(annotation, bound[2], depth + 1)
            return ("instance", base) if base else None
        return None

    def _of_self(self, cls, name, depth):
        """`self.name` in a class of the project."""
        if cls not in self.classes:
            self.classes[cls] = own_names(cls)
        own, made = self.classes[cls]
        if name in made:
            value, method = made[name]
            return self.path(value, self.scopes[method], depth + 1)
        if name in own or len(cls.bases) != 1 or cls.keywords or cls.decorator_list:
            return None
        base = self.path(cls.bases[0], self.scopes[cls].parent, depth + 1)
        return ("attr", ("instance", base), name) if base else None

    # Every use, with what the code around it expects.

    def _visit(self, node, scope):
        if isinstance(node, SCOPES):
            inner = self.scopes[node]
            outside = [*getattr(node, "decorator_list", []), *getattr(node, "bases", [])]
            if hasattr(node, "args"):
                outside.append(node.args)
            for child in outside:
                self._visit(child, scope)
            for child in ast.iter_child_nodes(node):
                if child not in outside:
                    self._visit(child, inner)
            return
        self._note(node, scope)
        if isinstance(node, (ast.Try, getattr(ast, "TryStar", ast.Try))):
            caught = set()
            for handler in node.handlers:
                caught |= caught_by(handler)
            self._within(caught, node.body, scope)
            # What runs after an ImportError is the other way of doing it. When the first way uses the same
            # package, one of the two is meant for each version.
            same = any(one.split(".")[0] in self.tops for one in imported(node.body))
            for handler in node.handlers:
                other_way = caught_by(handler) & (IMPORT_ERRORS | {"AttributeError", "TypeError"})
                self._within({"version"} if other_way and same else {"second"} if other_way else set(), handler.body, scope)
            for child in [*node.orelse, *node.finalbody]:
                self._visit(child, scope)
        elif isinstance(node, (ast.If, ast.IfExp)) and VERSION_TEST.search(ast.unparse(node.test)):
            self._visit(node.test, scope)
            body, other = (node.body, node.orelse) if isinstance(node, ast.If) else ([node.body], [node.orelse])
            self._within({"version"}, [*body, *other], scope)
        elif isinstance(node, ast.With) and any("suppress" in ast.unparse(one.context_expr) for one in node.items):
            self._within({"version"}, [*node.items, *node.body], scope)
        else:
            for child in ast.iter_child_nodes(node):
                self._visit(child, scope)

    def _within(self, caught, nodes, scope):
        self.guards.append(self.guards[-1] | frozenset(caught))
        for node in nodes:
            self._visit(node, scope)
        self.guards.pop()

    def _note(self, node, scope):
        guards = self.guards[-1]
        if isinstance(node, ast.Import):
            for alias in node.names:
                self._add(("module", alias.name), node, guards & (IMPORT_ERRORS | CATCH_ALL | OTHER_WAY))
        elif isinstance(node, ast.ImportFrom) and node.module and not node.level:
            for alias in node.names:
                guarded = guards & (IMPORT_ERRORS | CATCH_ALL | OTHER_WAY)
                self._add(("module", node.module), node, guarded)
                if alias.name != "*":
                    # A module that is there without the name is an ImportError, not a ModuleNotFoundError.
                    self._add(("attr", ("module", node.module), alias.name), node, guarded - {"ModuleNotFoundError"})
                elif node.module.split(".")[0] in self.tops:
                    self.stars.append((node.lineno, node.module))
        elif isinstance(node, ast.Attribute) and isinstance(node.ctx, ast.Load):
            self._add(self.path(node, scope), node, guards & ({"AttributeError"} | OTHER_WAY))
        elif isinstance(node, ast.Call):
            self._add(self.path(node.func, scope), node, guards & ({"TypeError"} | OTHER_WAY), node)
        elif isinstance(node, ast.Constant) and isinstance(node.value, str) and DOTTED.fullmatch(node.value):
            module, _, name = node.value.rpartition(".")
            if module.split(".")[0] in self.tops:
                self.uses.append(Use(("attr", ("module", module), name), node, guards=guards, text=True))

    def _add(self, path, node, guards, call=None):
        if path and (origin(path) or "").split(".")[0] in self.tops:
            self.uses.append(Use(path, node, call, guards))


def own_names(cls):
    """
    The names that a class of the project defines or sets itself, and for those that are set exactly once,
    in one of its methods, the value and the method.
    """
    own, values = set(), {}
    for part in cls.body:
        method = isinstance(part, FUNCTIONS)
        if method or isinstance(part, ast.ClassDef):
            own.add(part.name)
        for node in ast.walk(part):
            if isinstance(node, ast.Name) and not method and isinstance(node.ctx, ast.Store):
                own.add(node.id)
            elif isinstance(node, ast.Attribute) and not isinstance(node.ctx, ast.Load):
                own.add(node.attr)
                values.setdefault(node.attr, []).append(None)
            elif isinstance(node, ast.Assign) and method and len(node.targets) == 1:
                target = node.targets[0]
                if isinstance(target, ast.Attribute) and isinstance(target.value, ast.Name) and target.value.id == "self":
                    values.setdefault(target.attr, []).append((node.value, part))
    # Each value is noted twice: once for the assignment and once for the name it goes to.
    made = {name: next(filter(None, noted)) for name, noted in values.items() if len(noted) == 2 and any(noted)}
    return own, made


def imported(body):
    """The modules that a few lines import."""
    for statement in body:
        for node in ast.walk(statement):
            if isinstance(node, ast.Import):
                yield from (alias.name for alias in node.names)
            elif isinstance(node, ast.ImportFrom) and node.module and not node.level:
                yield node.module


def caught_by(handler):
    if handler.type is None:
        return set(IMPORT_ERRORS | CATCH_ALL)
    types = handler.type.elts if isinstance(handler.type, ast.Tuple) else [handler.type]
    return {one.attr if isinstance(one, ast.Attribute) else getattr(one, "id", "") for one in types}
