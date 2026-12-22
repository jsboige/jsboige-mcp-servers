"""Runs generated tests inside the sandbox container (no network, read-only).

Protocol: one JSON job per stdin line, one JSON answer per stdout line.

    {"path": "/repo/a/b.py", "name": "b", "source": "...", "tests": "...",
     "mutants": [{"id": 0, "source": "..."}], "timeout": 10}

Every run happens in a forked child with CPU and memory limits, so that an
endless loop or a memory blow-up in a mutant costs that run only. The child writes
a journal: when it is killed, the test it was running is the one that found the loop.
"""

import json
import os
import resource
import select
import shutil
import signal
import subprocess
import sys
import tempfile
import time

import pytest

# The module under test is executed from the given text with the real `__file__`,
# so that relative imports of sibling scripts keep working on a mutated source.
PREAMBLE = '''\
import os as _os, sys as _sys, types as _types
import pytest as _pytest

def _load():
    path, name = _os.environ["MT_PATH"], _os.environ["MT_NAME"]
    with open(_os.environ["MT_SRC"], encoding="utf-8") as handle:
        text = handle.read()
    module = _types.ModuleType(name)
    module.__file__ = path
    _sys.modules[name] = module
    if _os.path.dirname(path) not in _sys.path:
        _sys.path.insert(0, _os.path.dirname(path))
    exec(compile(text, path, "exec"), module.__dict__)
    return module

mod = _load()

@_pytest.fixture(autouse=True)
def _module_as_loaded():
    before = dict(vars(mod))
    yield
    vars(mod).clear()
    vars(mod).update(before)
'''


def summary(text, size=900):
    """The lines that say what went wrong, then the end of the traceback."""
    if len(text) <= size:
        return text
    said = [line for line in text.splitlines() if line.startswith("E ")] or text.splitlines()[:1]
    head = "\n".join(line[:300] for line in said[:4])[: size // 2]
    return head + "\n...\n" + text[-(size - len(head) - 5):]


class Collector:
    """Outcome of every test, parametrised cases folded into their function."""

    def __init__(self, directory):
        self.outcomes = {}
        self.details = {}
        self.errors = []
        self.litter = {}
        self.directory = directory
        self.journal = open(os.path.join(directory, "journal"), "w", encoding="utf-8")
        self.known = {"bt", "__pycache__", *os.listdir(directory)}

    def _name(self, nodeid):
        return nodeid.split("::")[-1].split("[")[0]

    def _note(self, what, name):
        self.journal.write("%s %s\n" % (what, name))
        self.journal.flush()

    def pytest_runtest_logstart(self, nodeid):
        self._note("start", self._name(nodeid))

    def pytest_runtest_logfinish(self, nodeid):
        """A test that leaves a file in the current directory would leave it in the clone of its reader."""
        for left in set(os.listdir(self.directory)) - self.known:
            self.litter.setdefault(self._name(nodeid), []).append(left)
            path = os.path.join(self.directory, left)
            shutil.rmtree(path, ignore_errors=True) if os.path.isdir(path) else os.unlink(path)

    def pytest_runtest_logreport(self, report):
        name = self._name(report.nodeid)
        if report.when == "call" or report.failed:
            if report.failed:
                self._note("failed", name)
                self.outcomes[name] = "failed"
                if name not in self.details:
                    self.details[name] = summary(str(report.longrepr))
            elif report.passed:
                self.outcomes.setdefault(name, "passed")
        if report.skipped:
            self.outcomes[name] = "skipped"

    def pytest_collectreport(self, report):
        if report.failed:
            self.errors.append(summary(str(report.longrepr), 1500))


def _limits(seconds):
    resource.setrlimit(resource.RLIMIT_CPU, (seconds, seconds + 1))
    resource.setrlimit(resource.RLIMIT_AS, (768 << 20, 768 << 20))
    resource.setrlimit(resource.RLIMIT_FSIZE, (16 << 20, 16 << 20))


def run_tests(directory, only=()):
    """Run test_generated.py of `directory` in this process; `only`: names of tests."""
    collector = Collector(directory)
    os.chdir(directory)
    file = os.path.join(directory, "test_generated.py")
    devnull = os.open(os.devnull, os.O_WRONLY)
    os.dup2(devnull, 1)
    os.dup2(devnull, 2)
    pytest.main(
        ["-q", "-p", "no:cacheprovider", "--tb=short", "--basetemp", os.path.join(directory, "bt"),
         *(["%s::%s" % (file, name) for name in only] or [file])],
        plugins=[collector],
    )
    return {"outcomes": collector.outcomes, "details": collector.details, "errors": collector.errors,
            "litter": collector.litter}


def interrupted(directory):
    """Tests that a killed run had already failed, and the one it was running, from its journal."""
    try:
        with open(os.path.join(directory, "journal"), encoding="utf-8") as handle:
            events = [line.split() for line in handle if line.endswith("\n")]
    except OSError:
        return []
    running = [name for what, name in events if what == "start"][-1:]
    return sorted({name for what, name in events if what == "failed"} | set(running))


def forked(directory, env, timeout, only=()):
    """run_tests in a child; {"timeout": True} when it does not come back."""
    write(os.path.join(directory, "journal"), "")
    reader, writer = os.pipe()
    pid = os.fork()
    if pid == 0:
        os.close(reader)
        os.setsid()
        out = os.fdopen(writer, "w", encoding="utf-8")
        try:
            os.environ.update(env)
            _limits(int(timeout) + 1)
            result = run_tests(directory, only)
        except BaseException as exc:  # noqa: BLE001 - reported to the parent
            result = {"outcomes": {}, "details": {}, "errors": ["%s: %s" % (type(exc).__name__, exc)]}
        out.write(json.dumps(result))
        out.close()
        os._exit(0)
    os.close(writer)
    chunks, deadline = [], time.monotonic() + timeout
    timed_out = False
    while True:
        left = deadline - time.monotonic()
        if left <= 0 or not select.select([reader], [], [], left)[0]:
            timed_out = True
            break
        chunk = os.read(reader, 65536)
        if not chunk:
            break
        chunks.append(chunk)
    os.close(reader)
    try:
        os.killpg(pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass
    os.waitpid(pid, 0)
    if timed_out:
        return {"timeout": True, "outcomes": {}, "details": {}, "errors": []}
    try:
        return json.loads(b"".join(chunks).decode("utf-8"))
    except ValueError:
        return {"timeout": True, "outcomes": {}, "details": {}, "errors": ["child died"]}


def write(path, text):
    with open(path, "w", encoding="utf-8", newline="\n") as handle:
        handle.write(text)


def import_check(job):
    """Does the module load, alone, within the sandbox?"""
    with tempfile.TemporaryDirectory() as directory:
        write(os.path.join(directory, "src.py"), job["source"])
        write(os.path.join(directory, "test_generated.py"), PREAMBLE + "\ndef test_import():\n    assert mod\n")
        return forked(directory, _env(job, directory), job.get("timeout", 10))


def _env(job, directory):
    return {
        "MT_PATH": job["path"],
        "MT_NAME": job["name"],
        "MT_SRC": os.path.join(directory, "src.py"),
    }


def handle(job):
    if job.get("import_only"):
        return import_check(job)
    timeout = job.get("timeout", 10)
    with tempfile.TemporaryDirectory() as directory:
        env = _env(job, directory)
        write(env["MT_SRC"], job["source"])
        write(os.path.join(directory, "test_generated.py"), PREAMBLE + "\n" + job["tests"])
        started = time.monotonic()
        base = forked(directory, env, timeout)
        # A slow run must not pass for an endless loop: at least twice the time of the real code.
        limit = min(max(5, 3 * (time.monotonic() - started) + 2), 2 * timeout)
        for name, left in base.pop("litter", {}).items():
            base["outcomes"][name] = "failed"
            base["details"][name] = "E   the test leaves %s in the current directory: write under tmp_path" % (
                ", ".join(sorted(left))[:200])
        answer = {"base": base, "unstable": [], "kills": {}}
        passing = sorted(n for n, o in base["outcomes"].items() if o == "passed")
        if not passing:
            return answer
        # Same tests, another hash seed, another time zone, a fresh interpreter: a test
        # that depends on the order, the time or the zone of the machine must not survive.
        again = subprocess.run(
            [sys.executable, os.path.abspath(__file__), "--once", directory],
            env={**os.environ, **env, "PYTHONHASHSEED": "4242", "TZ": "IST-5:30"},
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout * 3, check=False,
        )
        try:
            second = json.loads(again.stdout.strip().splitlines()[-1])["outcomes"]
        except (ValueError, IndexError, KeyError):
            second = {}
        answer["unstable"] = [n for n in passing if second.get(n) != "passed"]
        for mutant in job.get("mutants", []):
            write(env["MT_SRC"], mutant["source"])
            result = forked(directory, env, limit, passing)
            if result.get("timeout"):
                # No test had started: the module itself no longer loads.
                killers = [n for n in interrupted(directory) if n in passing] or ["<import>"]
            elif result["errors"]:
                killers = ["<import>"]
            else:
                killers = [n for n in passing if result["outcomes"].get(n) == "failed"]
            answer["kills"][str(mutant["id"])] = killers
        return answer


def once(directory):
    out = os.dup(1)
    result = run_tests(directory)
    os.write(out, (json.dumps(result) + "\n").encode("utf-8"))


def main():
    if len(sys.argv) == 3 and sys.argv[1] == "--once":
        once(sys.argv[2])
        return
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            answer = handle(json.loads(line))
        except Exception as exc:  # noqa: BLE001 - the driver must get a line back
            answer = {"fatal": "%s: %s" % (type(exc).__name__, exc)}
        sys.stdout.write(json.dumps(answer) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
