"""Turns the ledger into test files, one per module, ready for a pull request.

Only `ok` records of functions that are unchanged in the frozen copy are used, and only if the gate of today
still accepts them; when a function was treated several times, the best kill rate wins. Every file is then
run again as a whole, in the sandbox, on the frozen copy: a test that only passed alone is removed.
A file that exists is never written over: the functions it covers are left out, the others go next to it.

    python assemble.py --ledger L.jsonl --copy COPY --repo . [--out-dir DIR]
"""

import argparse
import collections
import contextlib
import os
import re
import shlex
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import blocks  # noqa: E402
import targets as target_list  # noqa: E402

IMAGE = "mini-tests-sandbox:v1"
REPLAY_SECONDS = 300  # the container ends itself after this, whether or not this process is still alive
REPLAY_GRACE = 60  # then the host stops waiting and kills the container by name

HEADER_IMPORTS = {"import importlib.util", "import sys", "import pytest", "from pathlib import Path"}
HEADER = '''"""Unit tests of `{path}`, written by a local model, kept by execution.

A test is here because it passes on the code of commit {sha} and fails on at
least one modified version of the function it covers. The figure next to each
function is the share of its modified versions that these tests detect.
A failure means the behaviour changed: if that is what you wanted, update or
delete the test. Generator: jsboige/jsboige-mcp-servers, servers/sk-agent/harness/unit_tests.
"""

{imports}

SOURCE = (Path(__file__).resolve().parent / "{relative}").resolve()


def _load():
    if str(SOURCE.parent) not in sys.path:
        sys.path.insert(0, str(SOURCE.parent))
    spec = importlib.util.spec_from_file_location("{module}", SOURCE)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


mod = _load()


@pytest.fixture(autouse=True)
def _module_as_loaded():
    """What a test replaces in the module does not outlive the test."""
    before = dict(vars(mod))
    yield
    vars(mod).clear()
    vars(mod).update(before)
'''


# Added to a file only when one of its tests creates a symbolic link: Windows asks for a privilege.
SYMLINKS = '''

def _can_symlink():
    with tempfile.TemporaryDirectory() as folder:
        try:
            (Path(folder) / "link").symlink_to(folder)
        except OSError:
            return False
    return True


needs_symlinks = pytest.mark.skipif(not _can_symlink(), reason="symbolic links are refused here")
'''


def unchanged(copy):
    """Tells whether the function of a record still reads the same in the frozen copy."""
    def check(row):
        try:
            source = target_list.read_source(copy, row["path"])
            return row.get("fingerprint") == target_list.fingerprint(source, row["function"])
        except (OSError, SyntaxError, IndexError):
            return False
    return check


def best_records(rows, keep=lambda row: True):
    """(path, function) -> the `ok` record with the best kill rate."""
    best = {}
    for row in rows:
        if row.get("status") != "ok" or not keep(row) or blocks.refused_now(row):
            continue
        key = row["path"], row["function"]
        if key not in best or row["kill_rate"] > best[key]["kill_rate"]:
            best[key] = row
    return best


def free_name(target, *roots):
    """`target`, or the first numbered name that no root holds."""
    stem, number = target[:-3], 2
    while any((Path(root) / target).exists() for root in roots):
        target = "%s_%d.py" % (stem, number)
        number += 1
    return target


def covered(repo, target, path):
    """Functions of the module `path` that its generated files already test in the checkout."""
    folder = Path(repo) / os.path.dirname(target)
    files = folder.glob(os.path.basename(target)[:-3] + "*.py") if folder.is_dir() else []
    texts = [file.read_text("utf-8", "replace") for file in files]
    return {name for text in texts if "`%s`" % path in text for name in re.findall(
        r"^# (\w+): \d+ of \d+ modified versions detected", text, flags=re.M)}


def tidy_imports(imports, code):
    """The import lines that `code` uses, one per module: the rest would only be noise in the review."""
    used = {n.id for n in blocks.ast.walk(blocks.ast.parse(code)) if isinstance(n, blocks.ast.Name)}
    plain, parts = {}, collections.defaultdict(set)
    for node in blocks.ast.parse("\n".join(sorted(imports))).body:
        for alias in node.names:
            bound = alias.asname or alias.name.split(".")[0]
            written = alias.name + (" as " + alias.asname if alias.asname else "")
            needed = bound in used or blocks.ast.unparse(node) in HEADER_IMPORTS
            if needed and isinstance(node, blocks.ast.ImportFrom):
                parts[node.module].add((bound, written))
            elif needed:
                plain[written] = bound
    hidden = {bound for names in parts.values() for bound, _ in names}
    return ["import " + w for w, bound in sorted(plain.items()) if bound not in hidden] + [
        "from %s import %s" % (module, ", ".join(sorted(w for _, w in names))) for module, names in sorted(parts.items())]


def render(path, records, relative, dropped=(), sha=""):
    """The text of one test file; `dropped`: test names left out; `sha`: commit of the replay."""
    imports = set(HEADER_IMPORTS)
    sections, used = [], {}

    def free(name, code):
        """`name`, or a variant when the file already uses it for something else."""
        fresh = name
        while used.get(fresh, code) != code or (fresh in used and name.startswith("test")):
            fresh += "_bis"
        used[fresh] = code
        return fresh

    for record in sorted(records, key=lambda r: r["function"]):
        final = {n: free(n.lower(), c) for n, c in record["tests"].items()}
        kept = {n: c for n, c in record["tests"].items() if final[n] not in dropped}
        helpers = record.get("helpers") or {}
        nodes = {n: blocks.ast.parse(c).body[0] for n, c in helpers.items()}
        wanted = set()
        for code in kept.values():
            wanted |= blocks.closure(blocks.ast.parse(code).body[0], nodes)
        wanted |= {n for n, c in helpers.items() if "autouse" in c}
        known = set(used)
        mapping = {n: free(n, helpers[n]) for n in helpers if n in wanted}
        fresh_helpers = {mapping[n]: blocks.rename(helpers[n], mapping) for n in mapping if mapping[n] not in known}
        parts = blocks.ordered(fresh_helpers) if kept else []
        for name, code in kept.items():
            names = {**mapping, name: final[name]}
            text = blocks.rename(code, names).strip("\n")
            reached = blocks.closure(blocks.ast.parse(code).body[0], nodes) | {n for n in mapping if "autouse" in helpers[n]}
            if any("symlink_to" in c for c in [code] + [helpers[n] for n in reached]):
                text = "@needs_symlinks\n" + text
            parts.append(text)
        if parts:
            imports.update(record["imports"])
            title = "# %s: %d of %d modified versions detected" % (
                record["function"], record["killed"], record["mutants"])
            sections.append(title + "\n" + "\n\n\n".join(parts))
    body = "\n\n\n".join(sections)
    symlinks = SYMLINKS if "@needs_symlinks\n" in body else ""
    header = HEADER.format(
        path=path, sha=(sha or records[0]["sha"])[:10], relative=relative,
        imports="\n".join(tidy_imports(imports | {"import tempfile"}, symlinks + "\n" + body)),
        module="gen_" + re.sub(r"\W", "_", Path(path).stem),
    ) + symlinks
    return header + "\n\n" + body + "\n" if sections else ""


def destination(path, out_dir):
    """Path of the test file, relative to the repository."""
    name = "test_gen_%s.py" % re.sub(r"\W", "_", Path(path).stem)
    if out_dir:
        return "%s/%s" % (out_dir.strip("/"), "test_gen_%s.py" % re.sub(r"\W+", "_", path[:-3]))
    return (Path(path).parent / name).as_posix()


def replay(copy, files):
    """Run the files over the frozen copy in the sandbox: (file, test) that fail, errors, last line.

    A run that did not reach its end, or that left a file in the tree, is an error. The repository's own
    code runs here, so the container has its own deadline: the caller of this process may kill it first."""
    with tempfile.TemporaryDirectory() as staging:
        mounts = []
        for i, (name, text) in enumerate(files.items()):
            local = Path(staging) / ("%d.py" % i)
            local.write_text(text, encoding="utf-8", newline="\n")
            mounts += ["%s:/overlay/%d.py:ro" % (local, i)]
        script = "{ cp -r /repo /tmp/w && cd /tmp/w && %s && touch /tmp/mark; } || exit 90\n" % " && ".join(
            "mkdir -p %s && cp /overlay/%d.py %s" % (shlex.quote(os.path.dirname(n) or "."), i, shlex.quote(n))
            for i, n in enumerate(files)
        ) + "python -m pytest -q -p no:cacheprovider --import-mode=importlib --rootdir=. -c /dev/null -rfE --tb=line " + " ".join(
            map(shlex.quote, files)) + "\ncode=$?\nfind . -newer /tmp/mark -type f | sed 's/^/LEFT /'\nexit $code\n"
        name = "mini-tests-replay-%s" % uuid.uuid4().hex[:12]
        command = ["docker", "run", "--rm", "--name", name, "--label", "myia=mini-tests",
                   "--pull", "never", "--network", "none", "--read-only", "--pids-limit", "128",
                   "--tmpfs", "/tmp:rw,exec,size=1g",
                   "--memory", "2g", "--cpus", "2", "--cpu-shares", "128", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
                   "-e", "HOME=/tmp", "-e", "TZ=IST-5:30", "-v", "%s:/repo:ro" % Path(copy).resolve()]
        for mount in mounts:
            command += ["-v", mount]
        try:
            done = subprocess.run(command + [IMAGE, "timeout", "-k", "10", str(REPLAY_SECONDS), "sh", "-c", script],
                                  capture_output=True, text=True, encoding="utf-8", errors="replace",
                                  check=False, timeout=REPLAY_SECONDS + REPLAY_GRACE)
        except subprocess.TimeoutExpired:
            with contextlib.suppress(OSError, subprocess.SubprocessError):
                subprocess.run(["docker", "kill", name], capture_output=True, check=False, timeout=60)
            error = "the replay did not finish within %d s: its container was killed" % (REPLAY_SECONDS + REPLAY_GRACE)
            return set(), [error], "replay timed out"
    return verdict(done.returncode, done.stdout, done.stderr)


def verdict(code, stdout, stderr):
    """What a replay says. Silence is not success: exit 1 without a named failure is an error too."""
    lines = stdout.strip().splitlines()
    left = [line[5:] for line in lines if line.startswith("LEFT ")]
    lines = [line for line in lines if not line.startswith("LEFT ")]
    named = re.findall(r"^(?:FAILED|ERROR) (\S+?)::(\S+)", stdout, flags=re.M)
    failed = {(file, test.split("[")[0]) for file, test in named}
    errors = [name for name in re.findall(r"^ERROR (\S+)", stdout, flags=re.M) if "::" not in name]
    errors += ["the tests write in the repository: %s" % name for name in left]
    if code not in (0, 1) or (code == 1 and not failed and not errors):
        errors.append("the replay did not finish (exit %d): %s" % (code, stderr.strip()[-300:]))
    return failed, errors, lines[-1] if lines else stderr[-400:]


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--ledger", required=True, nargs="+")
    parser.add_argument("--copy", required=True, help="frozen copy made by driver.py")
    parser.add_argument("--repo", required=True, help="checkout that receives the files")
    parser.add_argument("--out-dir", help="one directory for all the files (default: next to each module)")
    parser.add_argument("--only", help="regular expression on the module path")
    args = parser.parse_args(argv)

    sha = (Path(args.copy) / ".frozen").read_text("utf-8").strip()
    rows = [row for ledger in args.ledger for row in target_list.read_rows(ledger)]
    modules, names = collections.defaultdict(list), {}
    for (path, name), record in best_records(rows, unchanged(args.copy)).items():
        if args.only and not re.search(args.only, path):
            continue
        target = destination(path, args.out_dir)
        if name in covered(args.repo, target, path):
            print("already covered in the checkout, left out: %s::%s" % (path, name))
            continue
        names[path] = free_name(target, args.repo)
        modules[path].append(record)

    def build(dropped):
        files = {}
        for path, records in sorted(modules.items()):
            target = names[path]
            relative = os.path.relpath(path, os.path.dirname(target) or ".").replace("\\", "/")
            text = render(path, records, relative, {t for f, t in dropped if f == target}, sha)
            if text:
                files[target] = text
        return files

    files = build(set())
    if not files:
        print("nothing to deliver")
        return 1
    failed, errors, summary = replay(args.copy, files)
    print("replay 1: %s" % summary)
    if failed:
        files = build(failed)
        again, errors, summary = replay(args.copy, files)
        print("dropped %d test(s) that fail in the assembled file: %s" % (len(failed), sorted(failed)))
        print("replay 2: %s" % summary)
        if again:
            print("still failing: %s" % sorted(again))
            return 1
    if errors:
        print("nothing written (a package whose __init__ needs a library? use --out-dir): %s" % errors)
        return 1
    for target, text in files.items():
        out = Path(args.repo) / target
        out.parent.mkdir(parents=True, exist_ok=True)
        with open(out, "x", encoding="utf-8", newline="\n") as handle:
            handle.write(text)
    mutants = sum(r["mutants"] for rs in modules.values() for r in rs)
    killed = sum(r["killed"] for rs in modules.values() for r in rs)
    print("%d files, %d functions, %d tests, %d of %d modified versions detected" % (
        len(files), sum(map(len, modules.values())),
        sum(len(re.findall(r"^def test_", t, flags=re.M)) for t in files.values()), killed, mutants))
    return 0


if __name__ == "__main__":
    sys.exit(main())
