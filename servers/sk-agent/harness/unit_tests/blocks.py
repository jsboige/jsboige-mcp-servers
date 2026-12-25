"""Reads the Python block a model answers: imports, helpers, tests, refusals.

A test may lean on helpers and fixtures defined next to it. They are checked like
the tests, and they travel with the tests that need them.

The gate lowers a risk, it is not a wall: a delivered test runs outside the sandbox,
on a workstation or in CI. It refuses the direct ways to a process, the network or a
file of the caller, and the reflection that would hide them. What stops a hostile
text is the sandbox before delivery, and the reader of the pull request after it.
"""

import ast
import io
import keyword
import re
import symtable
import tokenize

ALLOWED_IMPORTS = {
    "pytest", "re", "json", "math", "datetime", "pathlib", "collections", "types", "itertools",
    "decimal", "fractions", "textwrap", "string", "ast", "argparse", "copy", "functools", "io",
    "typing", "dataclasses", "contextlib", "enum", "csv", "base64", "hashlib", "struct", "operator",
    "email", "http", "zipfile", "unittest", "os", "__future__",
}
# Available to every test: a forgotten import is not worth a round trip.
DEFAULT_IMPORTS = ["import json", "import re", "import pytest", "from pathlib import Path"]
FORBIDDEN_NAMES = {
    "eval", "exec", "compile", "__import__", "globals", "locals", "input", "breakpoint",
    "getsource", "subprocess", "socket", "urlopen", "system", "popen", "skip", "xfail",
    "importorskip", "environ", "sleep", "rmtree", "kill", "killpg", "fork", "chdir", "removedirs", "startfile",
    "TestCase", "HTTPServer", "ThreadingHTTPServer", "HTTPConnection", "HTTPSConnection",
    # What reaches a name without writing it, or runs a text.
    "getattr", "vars", "importlib", "import_module", "pkgutil", "runpy", "resolve_name", "attrgetter",
    "methodcaller", "get_type_hints", "ForwardRef", "FunctionType", "CodeType", "Formatter", "get_original",
    "temp_original", "ctypes", "pickle", "marshal", "multiprocessing",
}
# Modules of which a test may use a few harmless names only, under their own name.
# Without any attribute, they may only be the target of setattr or patch.object.
GUARDED = {
    "os": {
        "path", "sep", "altsep", "linesep", "pardir", "curdir", "name", "devnull", "fspath", "fsencode",
        "fsdecode", "PathLike", "getcwd", "listdir", "scandir", "walk", "stat", "stat_result", "utime",
        "mkdir", "makedirs", "access", "R_OK", "W_OK", "X_OK", "F_OK", "cpu_count", "getpid", "urandom",
    },
    "sys": {
        "argv", "platform", "version_info", "maxsize", "float_info", "byteorder", "stdin", "stdout",
        "stderr", "getsizeof",
    },
    "shutil": set(),
    "unittest": {"mock"},
}
HARMLESS_DUNDERS = {
    "__name__", "__qualname__", "__doc__", "__file__", "__class__", "__init__", "__len__", "__str__", "__repr__",
    "__eq__", "__hash__", "__iter__", "__next__", "__enter__", "__exit__", "__call__", "__contains__",
    "__getitem__", "__cause__", "__context__", "__version__",
}
WRITERS = {
    "write_text", "write_bytes", "mkdir", "touch", "unlink", "rename", "replace", "rmdir", "open",
    "symlink_to", "hardlink_to", "chmod",
}
SAME_PLACE = {"resolve", "absolute", "joinpath", "with_name", "with_suffix"}
BUILTIN_FIXTURES = {"tmp_path", "monkeypatch", "capsys"}
REPLACERS = {"setattr", "patch", "object"}  # monkeypatch.setattr, mock.patch, mock.patch.object
FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)


def parameters(node):
    return {n.arg for n in ast.walk(node) if isinstance(n, ast.arg)}


def names_in(node):
    names = {n.id for n in ast.walk(node) if isinstance(n, ast.Name)}
    names |= {n.attr for n in ast.walk(node) if isinstance(n, ast.Attribute)}
    return names | parameters(node)  # a fixture is used by the name of a parameter


def last_name(node):
    """`c` for `a.b.c` or `c`; empty for anything else."""
    return getattr(node, "attr", getattr(node, "id", "")) if isinstance(node, (ast.Attribute, ast.Name)) else ""


def fixed_path(node):
    """Path("x"), Path(__file__).parent / name...: a place next to the caller, not in tmp_path."""
    if isinstance(node, ast.BinOp):
        return fixed_path(node.left)
    if isinstance(node, ast.Attribute):
        return node.attr == "parent" and fixed_path(node.value)
    if not isinstance(node, ast.Call):
        return False
    if isinstance(node.func, ast.Attribute) and node.func.attr in SAME_PLACE:
        return fixed_path(node.func.value)
    return last_name(node.func) == "Path" and all(
        isinstance(a, ast.Constant) or last_name(a) == "__file__" for a in node.args)


def constant_path(node):
    """open("x") or Path("x").write_text(...): a file next to the caller, not in tmp_path."""
    if not isinstance(node, ast.Call):
        return False
    if isinstance(node.func, ast.Name) and node.func.id == "open" or (
            isinstance(node.func, ast.Attribute) and node.func.attr == "open" and last_name(node.func.value) == "io"):
        return bool(node.args) and (isinstance(node.args[0], ast.Constant) or fixed_path(node.args[0]))
    return isinstance(node.func, ast.Attribute) and node.func.attr in WRITERS and fixed_path(node.func.value)


def guarded_use(node):
    """The use of a guarded module that is not allowed, or None. `mod.os` is `os`."""
    allowed = set()
    for part in ast.walk(node):
        if isinstance(part, ast.Attribute) and last_name(part.value) in GUARDED:
            if part.attr not in GUARDED[last_name(part.value)]:
                return "%s.%s" % (last_name(part.value), part.attr)
            allowed.add(id(part.value))
        elif isinstance(part, ast.Call) and last_name(part.func) in REPLACERS | {"dict"} and part.args:
            allowed.add(id(part.args[0]))  # patch.dict(mod.__dict__, ...)
        elif isinstance(part, ast.Call) and last_name(part.func) == "update":
            allowed.add(id(part.func.value) if isinstance(part.func, ast.Attribute) else 0)
    for part in ast.walk(node):
        if id(part) in allowed and last_name(part) in {"__dict__", *GUARDED}:
            continue
        if last_name(part) in GUARDED:
            return "%s as a value" % last_name(part)
        if last_name(part).startswith("__") and last_name(part) not in HARMLESS_DUNDERS:
            return last_name(part)
    return None


def import_refusal(node):
    """Why this import statement is refused, or None."""
    if isinstance(node, ast.Import):
        roots = {a.name.split(".")[0] for a in node.names}
        for alias in node.names:
            if alias.name in GUARDED and alias.asname:
                return "import of %s under another name" % alias.name
    else:
        roots = {(node.module or "").split(".")[0]}
        others = {a.name for a in node.names} - GUARDED.get(node.module, {a.name for a in node.names})
        if others and roots <= ALLOWED_IMPORTS:
            return "import of %s, %s" % (node.module, ", ".join(sorted(others)))
    last = {a.name.split(".")[-1] for a in node.names}
    if roots - ALLOWED_IMPORTS or (names_in(node) | last) & FORBIDDEN_NAMES:
        return "import of %s" % ", ".join(sorted(roots | last & FORBIDDEN_NAMES))
    return None


def refusal(node, name):
    """Why this definition (test or helper) is refused before execution, or None."""
    bad = names_in(node) & FORBIDDEN_NAMES - parameters(node)
    bad |= {n for n in names_in(node) if re.match(r"(exec|spawn)[lv]|posix_spawn", n)}
    if bad:
        return "uses %s" % ", ".join(sorted(bad))
    if guarded_use(node):
        return "uses %s" % guarded_use(node)
    for part in ast.walk(node):
        if isinstance(part, ast.Call) and last_name(part.func) in REPLACERS:
            if any(isinstance(a, ast.Constant) and str(a.value).split(".")[-1] == name for a in part.args):
                return "replaces the function under test"
        if isinstance(part, (ast.Import, ast.ImportFrom)) and import_refusal(part):
            return import_refusal(part)
        if constant_path(part):
            return "writes outside tmp_path"
    return None


def refused_now(record):
    """Why the gate of today refuses what an earlier one let through, or None.

    A ledger outlives the gate that filled it: this runs again before any delivery."""
    codes = [*(record.get("imports") or []), *(record.get("helpers") or {}).values(),
             *(record.get("tests") or {}).values()]
    for code in codes:
        for node in ast.parse(code).body:
            imported = isinstance(node, (ast.Import, ast.ImportFrom))
            why = import_refusal(node) if imported else refusal(node, record["function"])
            if why:
                return why
    return None


def calls(node, name):
    return any(isinstance(n, ast.Attribute) and n.attr == name and isinstance(n.value, ast.Name)
               and n.value.id == "mod" for n in ast.walk(node))


def checks(node):
    return any(isinstance(n, ast.Assert) for n in ast.walk(node)) or "raises" in names_in(node)


def free_names(node):
    """Names a definition takes from its file: not its own variables, but its parameters, that may be fixtures."""
    found, scopes = set(), [symtable.symtable(ast.unparse(node), "tests", "exec")]
    if isinstance(node, FUNCTIONS):
        found = {a.arg for a in [*node.args.posonlyargs, *node.args.args, *node.args.kwonlyargs]}
    while scopes:
        scope = scopes.pop()
        scopes += scope.get_children()
        top = scope.get_type() == "module"
        found |= {s.get_name() for s in scope.get_symbols() if (s.is_referenced() if top else s.is_global())}
    return found


def closure(node, helpers):
    """Names of the helpers a definition needs, directly or not."""
    needed, queue = set(), [node]
    while queue:
        for used in free_names(queue.pop()) & set(helpers) - needed:
            needed.add(used)
            queue.append(helpers[used])
    return needed


def rename(code, mapping):
    """Rename identifiers, never an attribute nor the inside of a string."""
    if not mapping:
        return code
    lines = code.split("\n")
    edits, previous = [], ""
    for token in tokenize.generate_tokens(io.StringIO(code + "\n").readline):
        if token.type == tokenize.NAME and token.string in mapping and previous != ".":
            edits.append((token.start[0] - 1, token.start[1], token.end[1], mapping[token.string]))
        elif token.type == tokenize.STRING and token.start[0] == token.end[0] and re.match("(?i)r?f", token.string):
            # Before Python 3.12 an f-string is one token.
            names = r"(?<![.\w])(%s)\b" % "|".join(map(re.escape, mapping))
            new = re.sub(r"\{[^{}]*\}", lambda part: re.sub(names, lambda m: mapping[m[1]], part[0]), token.string)
            edits.append((token.start[0] - 1, token.start[1], token.end[1], new))
        if token.type not in (tokenize.NL, tokenize.COMMENT):
            previous = token.string
    for row, start, end, new in reversed(edits):
        lines[row] = lines[row][:start] + new + lines[row][end:]
    return "\n".join(lines)


def bound_names(node):
    if isinstance(node, FUNCTIONS + (ast.ClassDef,)):
        return [node.name]
    if isinstance(node, (ast.Assign, ast.AnnAssign)):
        parts = node.targets if isinstance(node, ast.Assign) else [node.target]
        return [n.id for p in parts for n in ast.walk(p) if isinstance(n, ast.Name)]
    return []


def repair(code):
    """Slips that a program fixes for sure: they cost whole functions, and they say nothing."""
    found = []

    def imported(match):
        found.append("import " + match[2])
        return match[2]

    code = re.sub(r"\b__import__\(\s*(['\"])(\w+)\1\s*\)", imported, code)
    code = re.sub(r"\.mkdir\(\s*\)", ".mkdir(parents=True, exist_ok=True)", code)
    # setattr("mod.a.b", x) names a module that cannot be imported: setattr(mod.a, "b", x)
    for old, new in (("setattr", "setattr"), ("patch", "patch.object")):
        code = re.sub(r"\b%s\(\s*(['\"])mod((?:\.\w+)*)\.(\w+)\1" % old, r'%s(mod\2, "\3"' % new, code)
    if found:
        future = re.match(r"(?:from __future__ import [^\n]*\n)?", code).end()
        code = code[:future] + "\n".join(sorted(set(found))) + "\n" + code[future:]
    try:
        tree = ast.parse(code)
    except SyntaxError:
        return code
    lines = code.split("\n")
    fixtures = {n.name: n for n in tree.body if isinstance(n, ast.FunctionDef)
                and any("fixture" in names_in(d) for d in n.decorator_list)}
    asked = {a for n in tree.body if isinstance(n, ast.FunctionDef) for a in parameters(n)}
    called = {n.func.id for n in ast.walk(tree) if isinstance(n, ast.Call) and isinstance(n.func, ast.Name)}
    for name in set(fixtures) & called - asked:  # a plain function that wears a decorator
        for decorator in fixtures.pop(name).decorator_list:
            for row in range(decorator.lineno - 1, decorator.end_lineno):
                lines[row] = ""
    known = BUILTIN_FIXTURES | set(fixtures)
    for node in tree.body:
        if isinstance(node, ast.FunctionDef) and node.name.startswith("test"):
            loaded = {n.id for n in ast.walk(node) if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Load)}
            stored = {n.id for n in ast.walk(node) if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store)}
            missing = sorted(loaded & known - stored - parameters(node))
            if missing:
                opening = "def %s(" % node.name
                comma = ", " if node.args.args else ""
                lines[node.lineno - 1] = lines[node.lineno - 1].replace(opening, opening + ", ".join(missing) + comma, 1)
    return "\n".join(lines)


def qualify(code, name, others=()):
    """Small models often import the function or call it bare: write `mod.<name>` instead.

    `others`: the other names the module defines, treated the same way."""
    own = {name, *others}
    try:
        tree = ast.parse(code)
    except SyntaxError:
        return code
    nodes = list(ast.walk(tree))
    bases = {n.value.id for n in nodes if isinstance(n, ast.Attribute) and n.attr == name and isinstance(n.value, ast.Name)}
    used = {n.id for n in nodes if isinstance(n, ast.Name)}
    lines, mapping = code.split("\n"), {}
    for node in nodes:
        if not isinstance(node, (ast.Import, ast.ImportFrom)):
            continue
        gone = []
        for alias in node.names:
            bound = alias.asname or alias.name
            if isinstance(node, ast.ImportFrom):
                if node.module == "mod" or alias.name in own:
                    mapping[bound] = "mod." + alias.name
                    gone.append(alias)
                elif bound in bases:
                    mapping[bound] = "mod"
                    gone.append(alias)
            elif bound in bases and bound != "mod":
                mapping[bound] = "mod"
                gone.append(alias)
        if gone:
            left = [x for x in node.names if x not in gone]
            node.names = left
            text = lines[node.lineno - 1][: node.col_offset] + (ast.unparse(node) if left else "pass")
            lines[node.lineno - 1 : node.end_lineno] = [text] + [""] * (node.end_lineno - node.lineno)
    bound = {b for n in nodes for b in bound_names(n)} | {n.arg for n in nodes if isinstance(n, ast.arg)}
    bound |= {a.asname or a.name for n in ast.walk(ast.parse("\n".join(lines)))
              if isinstance(n, (ast.Import, ast.ImportFrom)) for a in n.names}
    for free in own & used - bound - {"mod"}:
        mapping.setdefault(free, "mod." + free)
    fixed = rename("\n".join(lines), {k: v for k, v in mapping.items() if k not in bound})
    try:
        ast.parse(fixed)
    except SyntaxError:
        return code
    return fixed


class Block:
    """imports, helpers {name: code}, tests {name: code}, needs {test: helpers}, refused."""

    def __init__(self, code, name, known=None, others=()):
        """`known`: helpers of the earlier rounds, still usable. `others`: names the module defines."""
        self.imports, self.helpers, self.tests, self.needs, self.refused = [], {}, {}, {}, []
        code, broken = without_broken(code)
        self.refused.extend(broken)
        code = qualify(repair(code), name, set(others) - set(known or {}))
        try:
            tree = ast.parse(code)
        except SyntaxError as exc:  # a repair that broke the block
            self.refused.append("syntax error line %s: %s" % (exc.lineno, exc.msg))
            return
        lines = code.split("\n")

        def text(node):
            start = min([node.lineno] + [d.lineno for d in getattr(node, "decorator_list", [])])
            return "\n".join(lines[start - 1 : node.end_lineno])

        nodes = {n: ast.parse(c).body[0] for n, c in (known or {}).items()}
        own, tests = {}, []
        for node in tree.body:
            if isinstance(node, (ast.Import, ast.ImportFrom)):
                self._import(node)
            elif isinstance(node, FUNCTIONS) and node.name.startswith("test"):
                tests.append(node)
            else:
                bound = bound_names(node)
                if not bound or "mod" in bound or any(keyword.iskeyword(b) for b in bound):
                    continue
                why = refusal(node, name)
                if why:
                    self.refused.append("%s: %s" % (bound[0], why))
                    continue
                for b in bound:
                    own[b] = text(node)
                    nodes[b] = node
        # A helper redefined with another content lives next to the first one.
        mapping = {b: self._free(b, known or {}) for b, c in own.items() if (known or {}).get(b, c) != c}
        for b, c in own.items():
            self.helpers[mapping.get(b, b)] = rename(c, mapping)
        always = {b for b, c in own.items() if "autouse" in c}
        for node in tests:
            why = refusal(node, name)
            needed = closure(node, nodes) | always
            family = [node] + [nodes[n] for n in needed]
            if not why and not any(calls(n, name) for n in family):
                why = "never calls mod.%s" % name
            if not why and not any(checks(n) for n in family):
                why = "asserts nothing"
            if why:
                self.refused.append("%s: %s" % (node.name, why))
            else:
                self.tests[node.name] = rename(text(node), mapping)
                self.needs[node.name] = sorted(mapping.get(n, n) for n in needed)

    def _import(self, node):
        if getattr(node, "module", None) == "__future__" or [a.name for a in node.names] == ["mod"]:
            return
        why = import_refusal(node)
        if why:
            self.refused.append(why)
        else:
            self.imports.append(ast.unparse(node))

    @staticmethod
    def _free(base, taken):
        number = 2
        while "%s_%d" % (base, number) in taken:
            number += 1
        return "%s_%d" % (base, number)


def extract_code(text):
    """The longest block; an answer cut before its closing fence keeps all but its last definition."""
    blocks = re.findall(r"```(?:python|py)?[ \t]*\n(.*?)```", text, flags=re.S)
    if blocks:
        return max(blocks, key=len)
    cut = re.search(r"```(?:python|py)?[ \t]*\n(.*)", text, flags=re.S)
    return "\n".join(pieces(cut[1])[:-1]) if cut else ""


def pieces(code):
    """The code cut at each top-level statement; a decorator stays with its function."""
    found, decorated = [[]], False
    for line in code.split("\n"):
        starts = re.match(r"(?:@|def |async def |class |import |from |\w+\s*(?::[^=]+)?=[^=])", line)
        if starts and not decorated:
            found.append([])
        if starts:
            decorated = line.startswith("@")
        found[-1].append(line)
    return ["\n".join(lines) for lines in found]


def parses(code):
    try:
        ast.parse(code)
    except (SyntaxError, ValueError):
        return False
    return True


def without_broken(code):
    """(code, errors): one test with a syntax error must not take the others with it."""
    if parses(code):
        return code, []
    kept, errors = [], []
    for piece in pieces(code):
        try:
            ast.parse(piece)
            kept.append(piece)
        except (SyntaxError, ValueError) as exc:
            title = re.search(r"def (\w+)", piece)
            errors.append("%s: syntax error: %s" % (title[1] if title else "block", getattr(exc, "msg", exc)))
    return "\n".join(kept), errors


def suspects(code):
    return re.findall(r"#\s*SUSPECT\s+(\w+)\s*:\s*(.+)", code)


def ordered(helpers):
    """Helper codes in definition order: a constant built by a function comes after it."""
    nodes = {n: ast.parse(c).body[0] for n, c in helpers.items()}
    done, out = set(), []

    def visit(name, path=()):
        if name in done or name in path:
            return
        for other in sorted(names_in(nodes[name]) & set(nodes) - {name}):
            visit(other, path + (name,))
        if name not in done:
            done.add(name)
            if helpers[name] not in out:
                out.append(helpers[name])

    for name in helpers:
        visit(name)
    return out
