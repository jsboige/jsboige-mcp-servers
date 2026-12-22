"""Lists the functions worth a generated test in a frozen copy of a repository.

A target is a top-level function of a standard-library-only module, that no test
file of the repository names, that returns a value, has at least two decision
points, and touches neither the network, nor a process, nor the clock.
"""

import ast
import hashlib
import json
import re
import sys
from pathlib import Path

SKIP_DIRS = {
    "node_modules", ".git", ".venv", "venv", "__pycache__", "_archives", "archive",
    "archives", "site-packages", ".tmp", "worktrees", "_iteration_log",
}
FORBIDDEN = {
    "subprocess", "requests", "urlopen", "urllib", "socket", "input", "argv", "system",
    "Popen", "ArgumentParser", "now", "utcnow", "today", "time", "perf_counter", "environ",
    "getenv", "unlink", "rmtree", "exit", "_exit", "random", "sleep", "kill",
}
BRANCHES = (
    ast.If, ast.For, ast.While, ast.BoolOp, ast.Compare, ast.IfExp, ast.comprehension, ast.Try,
)
# Control tokens of the chat models: the engine swallows them, the model reads another function.
CONTROL_TOKENS = re.compile(r"</?think>|<\|\w+\|>")
MAX_LINES = 90
MAX_CONTEXT = 14000


def is_test_file(path):
    return (
        path.name.startswith("test_")
        or path.name.endswith("_test.py")
        or path.name == "conftest.py"
        or "tests" in path.parts
    )


def python_files(root, subdirs):
    for sub in subdirs:
        for path in sorted((root / sub).rglob("*.py")):
            parts = path.relative_to(root).parts
            if not SKIP_DIRS & set(parts) and not any(p.startswith("overlay") for p in parts):
                yield path


def imported_modules(tree):
    names = set()
    for node in tree.body:
        if isinstance(node, ast.Import):
            names.update(a.name.split(".")[0] for a in node.names)
        elif isinstance(node, ast.ImportFrom):
            names.add("." if node.level else (node.module or "").split(".")[0])
    return names


def used_names(node):
    names = {n.id for n in ast.walk(node) if isinstance(n, ast.Name)}
    return names | {n.attr for n in ast.walk(node) if isinstance(n, ast.Attribute)}


def is_target(func, tested_words):
    """Is this top-level function a target? `tested_words`: every word of the test files."""
    if not isinstance(func, ast.FunctionDef) or func.name in tested_words:
        return False
    if func.end_lineno - func.lineno + 1 > MAX_LINES:
        return False
    if not (func.args.args or func.args.kwonlyargs or func.args.posonlyargs):
        return False
    if sum(isinstance(n, BRANCHES) for n in ast.walk(func)) < 2:
        return False
    if not any(isinstance(n, ast.Return) and n.value is not None for n in ast.walk(func)):
        return False
    return not used_names(func) & FORBIDDEN


def definitions(tree):
    """name -> top-level node that defines it (function, class, assignment)."""
    found = {}
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            found[node.name] = node
        elif isinstance(node, (ast.Assign, ast.AnnAssign)):
            for target in node.targets if isinstance(node, ast.Assign) else [node.target]:
                for name in ast.walk(target):
                    if isinstance(name, ast.Name):
                        found[name.id] = node
    return found


def context(source, name, limit=MAX_CONTEXT):
    """What the model reads: imports, then the module-level names the function needs."""
    tree = ast.parse(source)
    found = definitions(tree)
    order, queue = [], [name]
    while queue:
        current = queue.pop(0)
        node = found.get(current)
        if node is None or node in order:
            continue
        order.append(node)
        queue.extend(sorted(used_names(node)))
    imports = [n for n in tree.body if isinstance(n, (ast.Import, ast.ImportFrom))]
    lines = source.split("\n")

    def text(node):
        start = min([node.lineno] + [d.lineno for d in getattr(node, "decorator_list", [])])
        while start > 1 and lines[start - 2].startswith("#"):
            start -= 1
        return "\n".join(lines[start - 1 : node.end_lineno])

    parts, size = [], len(text(order[0]))
    for node in order[1:]:
        piece = text(node)
        if size + len(piece) > limit:
            piece = "# (definition too long, not shown: line %d)" % node.lineno
        size += len(piece)
        parts.append((node.lineno, piece))
    helpers = [p for _, p in sorted(parts)]
    return "\n".join(text(n) for n in imports), "\n\n".join(helpers), text(order[0])


def fingerprint(source, name):
    """Identifies what the model reads and what the tests cover: function, helpers, imports."""
    return hashlib.sha1("\0".join(context(source, name)).encode("utf-8")).hexdigest()[:16]


def read_source(copy, path):
    return (Path(copy) / path).read_text("utf-8-sig", "replace").replace("\r\n", "\n")


def read_rows(path):
    """Rows of a JSON lines file; the line that a stop has cut is left out.

    Split on the newline alone: str.splitlines() also cuts at U+2028, that a test may hold."""
    rows = []
    for line in Path(path).read_text("utf-8", "replace").split("\n"):
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if isinstance(row, dict):
            rows.append(row)
    return rows


def list_targets(root, subdirs):
    root = Path(root)
    files = list(python_files(root, subdirs))
    tests = [p for p in files if is_test_file(p.relative_to(root))]
    words = set()
    for path in tests:
        words.update(re.findall(r"\w+", path.read_text("utf-8", "replace")))
    targets = []
    for path in files:
        if is_test_file(path.relative_to(root)):
            continue
        source = path.read_text("utf-8-sig", "replace")
        try:
            tree = ast.parse(source)
        except (SyntaxError, ValueError):
            continue
        siblings = {p.stem for p in path.parent.glob("*.py")}
        if imported_modules(tree) - set(sys.stdlib_module_names) - siblings - {"__future__"}:
            continue
        found = definitions(tree)
        for node in tree.body:
            # A name defined twice: the first definition is dead code.
            if (is_target(node, words) and found[node.name] is node
                    and not CONTROL_TOKENS.search("\n".join(context(source, node.name)))):
                targets.append(
                    {
                        "path": path.relative_to(root).as_posix(),
                        "function": node.name,
                        "lines": node.end_lineno - node.lineno + 1,
                    }
                )
    return targets


if __name__ == "__main__":
    for item in list_targets(sys.argv[1], sys.argv[2:] or ["."]):
        print(json.dumps(item))
