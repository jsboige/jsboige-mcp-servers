"""Mutants of one top-level function, produced from its AST.

A mutant is the whole module source with one small change inside the target
function. A test suite "kills" a mutant when at least one of its tests fails on
it: this is the mechanical judge of the conveyor, no model reads anything here.
"""

import ast
import copy
import random

COMPARE = {
    ast.Lt: ast.LtE,
    ast.LtE: ast.Lt,
    ast.Gt: ast.GtE,
    ast.GtE: ast.Gt,
    ast.Eq: ast.NotEq,
    ast.NotEq: ast.Eq,
    ast.In: ast.NotIn,
    ast.NotIn: ast.In,
    ast.Is: ast.IsNot,
    ast.IsNot: ast.Is,
}
BINOP = {
    ast.Add: ast.Sub,
    ast.Sub: ast.Add,
    ast.Mult: ast.FloorDiv,
    ast.Div: ast.Mult,
    ast.FloorDiv: ast.Mult,
    ast.Mod: ast.FloorDiv,
}


def find_function(tree, name):
    """The top-level function `name`, or None. A name defined twice: the last one is the one in use."""
    found = None
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == name:
            found = node
    return found


def _docstring_node(func):
    first = func.body[0] if func.body else None
    if isinstance(first, ast.Expr) and isinstance(first.value, ast.Constant):
        if isinstance(first.value.value, str):
            return first.value
    return None


def _is_text(node):
    if isinstance(node, ast.JoinedStr):
        return True
    return isinstance(node, ast.Constant) and isinstance(node.value, (str, bytes))


def _sites(func):
    """Ordered (kind, position in ast.walk, detail) of every possible mutation."""
    doc = _docstring_node(func)
    in_fstring = set()
    for node in ast.walk(func):
        if isinstance(node, ast.JoinedStr):
            in_fstring.update(id(v) for v in node.values if isinstance(v, ast.Constant))
    # Annotations and defaults of the signature are not behaviour we test here.
    skip = set()
    for node in ast.walk(func.args):
        skip.add(id(node))
    if func.returns is not None:
        skip.update(id(n) for n in ast.walk(func.returns))
    sites = []
    for pos, node in enumerate(ast.walk(func)):
        if id(node) in skip or node is doc or node is func:
            continue
        if isinstance(node, ast.Compare):
            for i, op in enumerate(node.ops):
                if type(op) in COMPARE:
                    sites.append(("compare", pos, i))
        elif isinstance(node, ast.BoolOp):
            sites.append(("boolop", pos, None))
        elif isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.Not):
            sites.append(("not", pos, None))
        elif isinstance(node, ast.BinOp) and type(node.op) in BINOP:
            if not (_is_text(node.left) or _is_text(node.right)):
                sites.append(("binop", pos, None))
        elif isinstance(node, ast.Constant) and id(node) not in in_fstring:
            if isinstance(node.value, bool):
                sites.append(("bool", pos, None))
            elif isinstance(node.value, int):
                sites.append(("int", pos, None))
            elif isinstance(node.value, str) and node.value:
                sites.append(("str", pos, None))
        elif isinstance(node, ast.Return) and node.value is not None:
            if not (isinstance(node.value, ast.Constant) and node.value.value is None):
                sites.append(("return", pos, None))
        elif isinstance(node, (ast.If, ast.IfExp, ast.While)):
            if isinstance(node.test, (ast.Name, ast.Call, ast.Attribute, ast.Subscript)):
                sites.append(("negate", pos, None))
        elif isinstance(node, ast.Break):
            sites.append(("break", pos, None))
        elif isinstance(node, ast.Continue):
            sites.append(("continue", pos, None))
        elif isinstance(node, ast.AugAssign):
            sites.append(("drop", pos, None))
        elif isinstance(node, ast.Expr) and isinstance(node.value, ast.Call):
            sites.append(("drop", pos, None))
    return sites


def _replace(func, target, new):
    for parent in ast.walk(func):
        for field, value in ast.iter_fields(parent):
            if value is target:
                setattr(parent, field, new)
                return True
            if isinstance(value, list):
                for i, item in enumerate(value):
                    if item is target:
                        value[i] = new
                        return True
    return False


def _apply(func, kind, pos, detail):
    """Mutate a private copy of the function; return (function, line)."""
    func = copy.deepcopy(func)
    node = next(n for i, n in enumerate(ast.walk(func)) if i == pos)
    line = getattr(node, "lineno", func.lineno)
    if kind == "compare":
        node.ops[detail] = COMPARE[type(node.ops[detail])]()
    elif kind == "boolop":
        node.op = ast.Or() if isinstance(node.op, ast.And) else ast.And()
    elif kind == "not":
        _replace(func, node, node.operand)
    elif kind == "binop":
        node.op = BINOP[type(node.op)]()
    elif kind == "bool":
        node.value = not node.value
    elif kind == "int":
        node.value = node.value + 1
    elif kind == "str":
        node.value = "XX" + node.value
    elif kind == "return":
        node.value = ast.Constant(value=None)
    elif kind == "negate":
        node.test = ast.UnaryOp(op=ast.Not(), operand=node.test)
    elif kind == "break":
        _replace(func, node, ast.Continue())
    elif kind == "continue":
        _replace(func, node, ast.Break())
    elif kind == "drop":
        _replace(func, node, ast.Pass())
    else:
        raise ValueError(kind)
    return ast.fix_missing_locations(func), line


def _first_line(func):
    decorators = [d.lineno for d in func.decorator_list]
    return min([func.lineno] + decorators)


def splice(source, func, text):
    """The module source with the lines of `func` replaced by `text`."""
    lines = source.split("\n")
    head = lines[: _first_line(func) - 1]
    tail = lines[func.end_lineno :]
    return "\n".join(head + text.split("\n") + tail)


def _diff(before, after):
    """The first statement line that differs between two unparsed functions."""
    a, b = before.split("\n"), after.split("\n")
    for x, y in zip(a, b):
        if x != y:
            return x.strip(), y.strip()
    extra = a[len(b) :] or b[len(a) :]
    return (extra[0].strip() if extra else ""), "<removed>"


def make_mutants(source, name, cap=40, seed=20261222):
    """Up to `cap` mutants of `name`: dicts id, kind, line (from the first of the
    function), before, after, source."""
    tree = ast.parse(source)
    func = find_function(tree, name)
    if func is None:
        raise KeyError(name)
    reference = ast.unparse(func)
    mutants, seen = [], {reference}
    for kind, pos, detail in _sites(func):
        mutated, line = _apply(func, kind, pos, detail)
        text = ast.unparse(mutated)
        if text in seen:
            continue
        seen.add(text)
        before, after = _diff(reference, text)
        mutants.append(
            {
                "kind": kind,
                "line": line - _first_line(func) + 1,
                "before": before,
                "after": after,
                "source": splice(source, func, text),
            }
        )
    if len(mutants) > cap:
        keep = set(random.Random(seed).sample(range(len(mutants)), cap))
        mutants = [m for i, m in enumerate(mutants) if i in keep]
    for i, mutant in enumerate(mutants):
        mutant["id"] = i
    return mutants
