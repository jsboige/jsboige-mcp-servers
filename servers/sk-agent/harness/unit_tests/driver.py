"""Conveyor: a small model writes unit tests, execution decides what is kept.

For each untested function:
  1. the model writes tests, knowing only the source;
  2. a static gate refuses tests that import, mock or reach what they must not;
  3. the sandbox runs them: a test that fails on the real code is dropped or
     handed back to the model once with the failure, never kept as is;
  4. the kept tests run against mutants of the function; the mutants that
     survive go back to the model, which writes tests aimed at them;
  5. only the smallest set of tests that keeps every kill is delivered.

The model never judges its own work: kept / dropped / delivered are computed.
Nothing here depends on the model served: `--model` and `--base-url` select it,
and the ledger gives the same figures for any of them.
"""

import argparse
import ast
import collections
import concurrent.futures
import datetime
import hashlib
import json
import os
import queue
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import blocks  # noqa: E402
import mutate  # noqa: E402
import targets as target_list  # noqa: E402

IMAGE = "mini-tests-sandbox:v1"
MIN_KILL_RATE = 0.6
MIN_TESTS = 2

SYSTEM = """You are a senior Python engineer who writes unit tests with pytest.
The module under test is already loaded and available as `mod`: call `mod.name(...)`,
never import the module and never copy its code.

Rules, all of them checked by a program:
- Each test is a function `test_<function>_<behaviour>()`, independent of the others, 3 to 15 lines.
- Every expected value is a literal you worked out by reading the code step by step.
  Never compute the expected value with the function itself or with a copy of its logic.
- Assert exact results (`==`), not just types or truthiness.
- Cover each branch, the boundary values of each comparison, and the empty input.
- Allowed imports: pytest, re, json, math, datetime, pathlib, collections, types, io, os,
  unittest.mock.
- Small helpers and fixtures are welcome, defined in the same block. Files only under tmp_path.
  A test takes no parameter except tmp_path, monkeypatch, capsys and the fixtures you define.
  Replace a helper of `mod` if you need to, never the function under test.
- No network, no subprocess, no clock, no skip, no print.
Answer with one ```python block that contains only the tests (and their imports)."""


def now():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def first_prompt(path, name, imports, helpers, function):
    parts = ["Module: `%s`\n" % path]
    if imports:
        parts.append("Its imports:\n```python\n%s\n```\n" % imports)
    if helpers:
        parts.append("Module-level names the function uses:\n```python\n%s\n```\n" % helpers)
    parts.append("Function under test:\n```python\n%s\n```\n" % function)
    parts.append("Write 5 to 9 tests for `mod.%s`." % name)
    return "\n".join(parts)


def feedback_prompt(base, name, kept, failures, survivors, refused, helpers=None):
    parts = [base, "\n---\nA first version of the tests was executed. Result:\n"]
    if kept:
        parts.append("Tests already accepted (do not write them again): %s\n" % ", ".join(sorted(kept)))
    if refused:
        parts.append("Refused before execution:\n%s\n" % "\n".join("- " + r for r in refused[:5]))
    if failures:
        parts.append("Tests that FAIL on the real code (the assertion is what you wrote, the error is the real run):")
        for code in blocks.ordered(helpers or {}):
            parts.append("Your helper, still defined:\n```python\n%s\n```" % code)
        for test, code, detail in failures[:4]:
            parts.append("```python\n%s\n```\nError of %s:\n```\n%s\n```" % (code, test, detail[-600:]))
        parts.append(
            "For each of them, trace the code again. If your expected value was wrong, rewrite the test "
            "with the right one. If the code contradicts its own docstring or comments, do not rewrite the "
            "test: add a line `# SUSPECT <test name>: <reason in one sentence>` in the block.\n"
        )
    if survivors:
        parts.append("Changes to the function that no accepted test detects:")
        for mutant in survivors[:8]:
            parts.append("- line %d of the function, `%s` changed into `%s`" % (
                mutant["line"], mutant["before"], mutant["after"]))
        parts.append(
            "For each change, find an input for which the original and the changed code return different "
            "results, and write a test that asserts the result of the ORIGINAL code on that input. "
            "Skip a change that cannot alter any result.\n"
        )
    parts.append("Write only the new or corrected tests for `mod.%s`, in one ```python block." % name)
    return "\n".join(parts)


def minimal(kills):
    """Greedy smallest set of tests that keeps every killed mutant."""
    by_test = collections.defaultdict(set)
    for mutant, killers in kills.items():
        for test in killers:
            if not test.startswith("<"):
                by_test[test].add(mutant)
    chosen, covered = [], set()
    while by_test:
        test = max(sorted(by_test), key=lambda t: len(by_test[t] - covered))
        gain = by_test.pop(test) - covered
        if not gain:
            break
        chosen.append(test)
        covered |= gain
    return chosen


def ensure_image():
    """Build the sandbox image when the host does not have it."""
    found = subprocess.run(["docker", "image", "inspect", IMAGE], capture_output=True, check=False)
    if found.returncode == 0:
        return
    print("%s building %s" % (now(), IMAGE), flush=True)
    done = subprocess.run(["docker", "build", "-t", IMAGE, "-"], input=(HERE / "Dockerfile.sandbox").read_bytes(),
                          capture_output=True, check=False)
    if done.returncode:
        raise SystemExit("no sandbox image, and it cannot be built: %s" % done.stderr.decode("utf-8", "replace")[-300:])


LOW_SHARES = "128"  # of 1024: an engine or a proxy on the same Docker is served first


class Sandbox:
    """One long-lived container that runs jobs in sequence."""

    def __init__(self, repo_copy):
        self.repo = Path(repo_copy).resolve()
        self.process = None

    def _start(self):
        self.process = subprocess.Popen(
            [
                "docker", "run", "-i", "--rm", "--pull", "never", "--network", "none", "--read-only",
                "--tmpfs", "/tmp:rw,size=256m", "--memory", "1g", "--cpus", "2", "--cpu-shares", LOW_SHARES,
                "--pids-limit", "128", "--cap-drop", "ALL",
                "--security-opt", "no-new-privileges", "--label", "myia=mini-tests",
                "-v", "%s:/repo:ro" % self.repo, "-v", "%s:/tool:ro" % HERE,
                IMAGE, "python", "/tool/sandbox_runner.py",
            ],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            text=True, encoding="utf-8",
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )

    def run(self, job):
        if self.process is None or self.process.poll() is not None:
            self._start()
        self.process.stdin.write(json.dumps(job) + "\n")
        self.process.stdin.flush()
        line = self.process.stdout.readline()
        if not line:
            self.process = None
            return {"fatal": "sandbox died"}
        return json.loads(line)

    def close(self):
        if self.process and self.process.poll() is None:
            self.process.stdin.close()
            try:
                self.process.wait(timeout=20)
            except subprocess.TimeoutExpired:
                self.process.kill()


class Model:
    def __init__(self, args, key):
        self.args, self.key = args, key
        self.lock, self.flying = threading.Lock(), 0

    def running(self):
        """Requests the engine is serving, ours included; None when unreadable."""
        try:
            url = self.args.base_url.rstrip("/").removesuffix("/v1") + "/metrics"
            with urllib.request.urlopen(url, timeout=10) as response:
                text = response.read().decode("utf-8", "replace")
            return sum(int(float(v)) for v in re.findall(
                r"^vllm:num_requests_(?:running|waiting)\{[^}]*\} ([0-9.e+]+)$", text, flags=re.M))
        except (OSError, ValueError):
            return None

    def give_way(self):
        """Outside traffic comes first: with a foreign request in flight, at most two of ours."""
        while True:
            busy = self.running()
            with self.lock:
                if busy is None or busy <= self.flying or self.flying < 2:
                    self.flying += 1
                    return
            time.sleep(5)

    def ask(self, prompt, thinking="default"):
        """`thinking`: default, on, off, or the maximum number of reasoning tokens."""
        body = {
            "model": self.args.model,
            "messages": [{"role": "system", "content": SYSTEM}, {"role": "user", "content": prompt}],
            # Without reasoning the longest useful answer took 1,734 tokens: beyond, the model is looping.
            "max_tokens": min(self.args.max_tokens, 2560) if thinking == "off" else self.args.max_tokens,
            "temperature": self.args.temperature,
            "top_p": 0.95,
        }
        if thinking != "default":
            body["chat_template_kwargs"] = {"enable_thinking": thinking != "off"}
        if thinking.isdigit():
            body["thinking_token_budget"] = int(thinking)
        headers = {"Content-Type": "application/json"}
        if self.key:
            headers["Authorization"] = "Bearer " + self.key
        request = urllib.request.Request(
            self.args.base_url.rstrip("/") + "/chat/completions",
            data=json.dumps(body).encode("utf-8"), headers=headers,
        )
        self.give_way()
        started = time.monotonic()
        try:
            with urllib.request.urlopen(request, timeout=self.args.call_timeout) as response:
                answer = json.load(response)
        except (urllib.error.URLError, TimeoutError, ValueError, OSError) as exc:
            detail = exc.read(300).decode("utf-8", "replace") if isinstance(exc, urllib.error.HTTPError) else ""
            return {"text": "", "finish": "error:%s %s" % (type(exc).__name__, detail), "in": 0, "out": 0,
                    "seconds": time.monotonic() - started}
        finally:
            with self.lock:
                self.flying -= 1
        choice, usage = answer["choices"][0], answer.get("usage") or {}
        return {
            "text": choice["message"].get("content") or "",
            "finish": choice.get("finish_reason"),
            "in": usage.get("prompt_tokens", 0),
            "out": usage.get("completion_tokens", 0),
            "seconds": time.monotonic() - started,
        }


class EngineDown(RuntimeError):
    """The engine does not answer: the run stops, and nothing is written about the function."""


def next_round(modes, index, stuck):
    """Index of the next round, or None. Stuck: go straight to the next different mode."""
    for i in range(index + 1, len(modes)):
        if not stuck or modes[i] != modes[index]:
            return i
    return None


def card_temperature():
    """Degrees of the hottest card, or None when no card can be read."""
    try:
        done = subprocess.run(
            ["nvidia-smi", "--query-gpu=temperature.gpu", "--format=csv,noheader"],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=20, check=True,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        return max(float(line) for line in done.stdout.split())  # some drivers give decimals
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


def windows_memory():
    """The MEMORYSTATUSEX of a Windows host, or None when the call fails."""
    import ctypes

    class Status(ctypes.Structure):
        _fields_ = [("length", ctypes.c_ulong), ("load", ctypes.c_ulong)] + [
            (n, ctypes.c_ulonglong) for n in ("tp", "ap", "tc", "ac", "tv", "av", "ax")]

    status = Status()
    status.length = ctypes.sizeof(Status)
    if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
        return None
    return status


def free_commit():
    """GiB that Windows can still commit, or None: other systems overcommit and are not asked.

    Windows can run out of commit charge while physical memory is still free.
    """
    if sys.platform != "win32":
        return None
    status = windows_memory()
    return status.ac / 2**30 if status else None


def free_memory():
    """GiB of physical memory that a new process can use, or None when the host does not say."""
    if sys.platform == "win32":
        status = windows_memory()
        return status.ap / 2**30 if status else None
    try:
        found = re.search(r"^MemAvailable:\s+(\d+) kB", Path("/proc/meminfo").read_text("ascii"), re.M)
    except OSError:
        return None
    return int(found.group(1)) / 2**20 if found else None


def processor_ticks():
    """(idle, total) since the host started, or None when it does not say."""
    if sys.platform == "win32":
        import ctypes

        idle, kernel, user = (ctypes.c_ulonglong() for _ in range(3))
        if not ctypes.windll.kernel32.GetSystemTimes(*map(ctypes.byref, (idle, kernel, user))):
            return None
        return idle.value, kernel.value + user.value  # the kernel time includes the idle time
    try:
        ticks = [int(n) for n in Path("/proc/stat").read_text("ascii").split("\n", 1)[0].split()[1:9]]
    except (OSError, ValueError):
        return None
    return ticks[3] + ticks[4], sum(ticks)


def processor_load(seconds=2.0):
    """Percent of the processors in use now, or None when the host does not say."""
    before = processor_ticks()
    time.sleep(seconds)
    after = processor_ticks()
    if not before or not after or after[1] <= before[1]:
        return None
    return 100 * (1 - (after[0] - before[0]) / (after[1] - before[1]))


def host_ready(args):
    """The conveyor gives way: hot card, memory close to the end, or busy processors.

    A value that cannot be read stops nothing, and hides none of the others.
    """
    if not args.guard:
        return True, ""
    temperature = card_temperature()
    if temperature is not None and temperature >= args.max_temp:
        return False, "card at %.0f C" % temperature
    free = free_memory()
    if free is not None and free < args.min_free_gb:
        return False, "free RAM %.1f GiB" % free
    commit = free_commit()
    if commit is not None and commit < args.min_free_commit_gb:
        return False, "free commit %.1f GiB" % commit
    load = processor_load()
    if load is not None and load > args.max_load:
        return False, "processors at %.0f %%" % load
    return True, ""


def work(target, args, model, sandboxes):
    """The whole loop for one function; returns its ledger record."""
    record = {
        "at": now(), "repo": args.repo_name, "sha": args.sha, "path": target["path"],
        "function": target["function"], "model": args.model, "arm": args.arm,
        "fingerprint": target["fingerprint"],
        "rounds": [], "suspects": [], "tokens_in": 0, "tokens_out": 0,
    }
    started = time.monotonic()
    path, name = target["path"], target["function"]
    source = target_list.read_source(args.copy, path)
    job = {"path": "/repo/" + path, "name": "mt_" + re.sub(r"\W", "_", Path(path).stem),
           "source": source, "timeout": 12}

    def sandbox(extra):
        box = sandboxes.get()
        try:
            return box.run({**job, **extra})
        finally:
            sandboxes.put(box)

    probe = sandbox({"import_only": True})
    if probe.get("fatal"):  # says nothing about the function: it will be tried again
        raise RuntimeError("sandbox: %s" % probe["fatal"])
    if probe.get("outcomes", {}).get("test_import") != "passed":
        record.update(status="unloadable", reason=str(probe.get("errors") or probe)[-300:])
        return record
    mutants = mutate.make_mutants(source, name, cap=args.mutants)
    record["mutants"] = len(mutants)
    if len(mutants) < 4:
        record["status"] = "too-few-mutants"
        return record

    base = first_prompt(path, name, *target_list.context(source, name))
    prompt, imports, accepted, kills, invalid = base, set(blocks.DEFAULT_IMPORTS), {}, {}, set()
    helpers, needs, others = {}, {}, set(target_list.definitions(ast.parse(source)))
    stale, number = 0, 0
    while number is not None:
        mode = args.modes[number]
        answer = model.ask(prompt, mode)
        if str(answer["finish"]).startswith("error:"):
            raise EngineDown(answer["finish"])
        record["tokens_in"] += answer["in"]
        record["tokens_out"] += answer["out"]
        code = blocks.extract_code(answer["text"])
        block = blocks.Block(code, name, helpers, others)
        refused = block.refused
        for test, why in blocks.suspects(code):
            record["suspects"].append({"test": test, "why": why[:300]})
        # A new test must not overwrite an accepted one of the same name.
        fresh = {t: t if t not in accepted else "%s_r%d" % (t, number) for t in block.tests}
        tests = {fresh[t]: blocks.rename(c, {t: fresh[t]}) for t, c in block.tests.items()}
        helpers.update(block.helpers)
        needs.update({fresh[t]: n for t, n in block.needs.items()})
        info = {"mode": mode, "finish": answer["finish"], "out": answer["out"], "s": round(answer["seconds"], 1),
                "written": len(tests), "refused": len(refused), "passed": 0, "failed": 0}
        if refused:
            info["refusals"] = [r[:120] for r in refused[:5]]
        if answer["finish"] == "length":
            refused.insert(0, "your answer was cut because it was too long: write at most 5 short tests")
        failures = []
        if tests:
            merged = imports | set(block.imports)

            def execute(names, against):
                wanted = {n: helpers[n] for t in names for n in needs[t]}
                text = "\n\n\n".join(["\n".join(sorted(merged))] + blocks.ordered(wanted) + [tests[t] for t in names])
                return sandbox({"tests": text, "mutants": [{"id": m["id"], "source": m["source"]} for m in against]})

            result = execute(list(tests), mutants)
            if result.get("base", {}).get("errors") and len(tests) > 1:
                # One test that cannot be collected hides the others: find it, run without it.
                single = {t: execute([t], []).get("base", {}).get("errors") for t in tests}
                refused += ["%s: does not load: %s" % (t, str(e)[-200:]) for t, e in single.items() if e]
                info["not_loaded"] = sum(1 for e in single.values() if e)
                tests = {t: c for t, c in tests.items() if not single[t]}
                if tests:
                    result = execute(list(tests), mutants)
            base_run = result.get("base", {})
            outcomes = base_run.get("outcomes", {})
            good = [t for t in tests if outcomes.get(t) == "passed" and t not in result.get("unstable", [])]
            failures = [(t, tests[t], base_run.get("details", {}).get(t, "")) for t in tests if outcomes.get(t) == "failed"]
            broken = no_run(result)
            if not broken:
                imports = merged
            else:
                refused.append(broken)
                info["load_error"] = broken[-200:]
            info.update(passed=len(good), failed=len(failures), unstable=len(result.get("unstable", [])))
            before = sum(1 for k in kills.values() if k)
            for test in good:
                accepted[test] = tests[test]
            for mutant, killers in result.get("kills", {}).items():
                if killers == ["<import>"]:
                    invalid.add(mutant)  # the module no longer loads: no test deserves credit
                    continue
                known = kills.setdefault(mutant, [])
                known.extend(k for k in killers if k.startswith("<") or k in good)
            gained = sum(1 for k in kills.values() if k) - before
        else:
            gained = 0
        # A mutant that a later round cannot load leaves the count, with what an earlier round credited.
        for mutant in invalid:
            kills.pop(mutant, None)
        info["killed"] = sum(1 for k in kills.values() if k)
        record["rounds"].append(info)
        for test, body, detail in failures:
            record.setdefault("divergences", []).append(
                {"round": number, "test": test, "code": body[:1500], "error": detail[-400:]})
        mutants = [m for m in mutants if str(m["id"]) not in invalid]
        survivors = [m for m in mutants if not kills.get(str(m["id"]))]
        if len(survivors) <= (1 - args.enough) * len(mutants):
            break
        stale = 0 if gained else stale + 1
        following = next_round(args.modes, number, stale >= 2)
        if following is not None and args.modes[following] != mode:
            stale = 0
        number = following
        shown = {n: helpers[n] for t, _, _ in failures[:4] for n in needs[t]}
        prompt = feedback_prompt(base, name, accepted, failures, survivors, refused, shown)

    chosen = minimal(kills)
    # Fill up to MIN_TESTS with tests that detect something: every delivered test fails on a modified version.
    detecting = {test for killers in kills.values() for test in killers if not test.startswith("<")}
    spare = [t for t in accepted if t in detecting and t not in chosen]
    chosen += spare[: max(0, MIN_TESTS - len(chosen))]
    killed = sum(1 for k in kills.values() if k)
    record["mutants"] = len(mutants)
    record["killed"] = killed
    record["kill_rate"] = round(killed / max(1, len(mutants)), 3)
    record["survivors"] = [
        {"line": m["line"], "before": m["before"], "after": m["after"]} for m in mutants if not kills.get(str(m["id"]))]
    record["accepted"] = len(accepted)
    record["delivered"] = len(chosen)
    record["imports"] = sorted(imports)
    record["tests"] = {t: accepted[t] for t in accepted if t in chosen}
    record["helpers"] = {n: helpers[n] for t in record["tests"] for n in needs[t]}
    record["status"] = "ok" if deliverable(killed, len(mutants), len(chosen)) else "weak"
    if not any(r["passed"] + r["failed"] + r.get("unstable", 0) for r in record["rounds"]):
        # Nothing was executed: this says nothing about the function, nor about tests that found nothing.
        record.update(status="no-run", reason=("; ".join(refused) or "the answer holds no test")[-300:])
    record["seconds"] = round(time.monotonic() - started, 1)
    return record


def no_run(result):
    """Why a block of tests gave no result; "" when it ran."""
    base = result.get("base", {})
    if result.get("fatal") or base.get("errors"):
        return "the block does not load: %s" % str(base.get("errors") or result.get("fatal"))[-300:]
    if base.get("timeout"):
        return "the block never ends: one of its tests waits, or loops, on the real code"
    return ""


def freeze(args):
    """Tracked files only, at one commit: no secret of the clone reaches the sandbox."""
    sha = subprocess.run(["git", "-C", args.repo, "rev-parse", args.ref], capture_output=True,
                         text=True, encoding="utf-8", errors="replace", check=True).stdout.strip()
    # Another set of directories is another copy; two runs may ask for the same one at the same time.
    scope = hashlib.sha1("\0".join(sorted(set(args.subdirs))).encode("utf-8")).hexdigest()[:6]
    copy = Path(args.work) / ("%s-%s-%s" % (args.repo_name, sha[:12], scope))
    if (copy / ".frozen").exists():
        return sha, copy
    with tempfile.TemporaryDirectory(dir=args.work, prefix="freeze-") as building:
        archive, tree = Path(building) / "a.tar", Path(building) / "tree"
        with open(archive, "wb") as handle:
            subprocess.run(["git", "-C", args.repo, "-c", "core.autocrlf=false", "archive", sha, "--",
                            *args.subdirs], stdout=handle, check=True)
        with tarfile.open(archive) as tar:
            tar.extractall(tree, filter="data")
        (tree / ".frozen").write_text(sha, encoding="utf-8")
        for attempt in range(5):
            try:
                os.replace(tree, copy)
                break
            except OSError:  # the other run came first, or Windows still scans the new files
                if (copy / ".frozen").exists():
                    break
                if attempt == 4:
                    raise
                time.sleep(1)
    return sha, copy


def by_activity(items, changes):
    """The files that change most come first: that is where a regression is likely."""
    return sorted(items, key=lambda t: (-changes[t["path"]], t["path"]))


def recent_changes(args, days=60):
    """path -> number of recent commits that touched it."""
    done = subprocess.run(["git", "-C", args.repo, "log", "--since=%d.days" % days, "--name-only", "--format=",
                           args.sha, "--", *args.subdirs], capture_output=True, text=True, encoding="utf-8",
                          errors="replace", check=False)
    return collections.Counter(line for line in done.stdout.splitlines() if line)


def container_key(spec):
    """NAME:VARIABLE -> value in the container's environment; never printed."""
    container, variable = spec.split(":", 1)
    text = subprocess.run(["docker", "inspect", container, "--format", "{{json .Config.Env}}"],
                          capture_output=True, text=True, encoding="utf-8", errors="replace", check=True).stdout
    for item in json.loads(text):
        if item.startswith(variable + "="):
            return item.split("=", 1)[1]
    raise SystemExit("variable %s absent from %s" % (variable, container))


def done_already(ledger, repo, model, arm):
    """Functions already treated, by content: a new commit elsewhere does not bring them back.

    Two things do: tests that the gate now refuses, and a crash (up to three times)."""
    seen, crashes = set(), collections.Counter()
    for row in target_list.read_rows(ledger) if ledger.exists() else []:
        if (row.get("repo"), row.get("model"), row.get("arm")) != (repo, model, arm):
            continue
        key = row["path"], row["function"], row.get("fingerprint")
        crashes[key] += row.get("status") == "crash"
        if row.get("status") == "crash" and crashes[key] < 3:
            continue
        if row.get("status") == "ok" and blocks.refused_now(row):
            seen.discard(key)
        else:
            seen.add(key)
    return seen


def deliverable(killed, mutants, tests):
    """Enough versions detected, by two tests at least, or all of them by a single one."""
    return tests > 0 and killed >= MIN_KILL_RATE * mutants and (tests >= MIN_TESTS or killed == mutants)


def end_last_line(ledger):
    """A stop may have cut the last line: the next one must not be glued to it."""
    if ledger.exists() and ledger.stat().st_size:
        with open(ledger, "rb+") as handle:
            handle.seek(-1, os.SEEK_END)
            if handle.read(1) != b"\n":
                handle.write(b"\n")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--repo", required=True)
    parser.add_argument("--ref", default="origin/main")
    parser.add_argument("--subdirs", nargs="+", default=["scripts"])
    parser.add_argument("--work", default=".tmp/mini_tests")
    parser.add_argument("--only", help="regular expression on path::function")
    parser.add_argument("--targets", help="JSON lines file of targets, instead of the inventory")
    parser.add_argument("--limit", type=int, default=0)
    parser.add_argument("--base-url", default="http://127.0.0.1:5003/v1")
    parser.add_argument("--model", default="sensenova-9b")
    parser.add_argument("--key-env", default="MT_API_KEY")
    parser.add_argument("--key-container", help="CONTAINER:VARIABLE that holds the engine key")
    parser.add_argument("--modes", default="off,off,off,off",
                        help="thinking of each round: default, on, off or a budget; two rounds without "
                             "progress jump to the next different mode")
    parser.add_argument("--enough", type=float, default=0.95, help="stop when this share is detected")
    parser.add_argument("--hours", type=float, default=0, help="start no new function after this time")
    parser.add_argument("--arm", default="", help="label of the settings, for comparisons")
    parser.add_argument("--temperature", type=float, default=0.7)
    parser.add_argument("--max-tokens", type=int, default=8192)
    parser.add_argument("--call-timeout", type=int, default=600)
    parser.add_argument("--mutants", type=int, default=40)
    parser.add_argument("--workers", type=int, default=6)
    parser.add_argument("--sandboxes", type=int, default=2)
    parser.add_argument("--ledger", help="default: <work>/ledger.jsonl")
    parser.add_argument("--max-temp", type=int, default=80)
    parser.add_argument("--min-free-gb", type=float, default=4.0)
    parser.add_argument("--min-free-commit-gb", type=float, default=12.0,
                        help="commit charge left on Windows; physical memory can look fine while it runs out")
    parser.add_argument("--max-load", type=float, default=85, help="percent of the processors in use")
    parser.add_argument("--no-guard", dest="guard", action="store_false")
    args = parser.parse_args(argv)
    args.modes = [m.strip() for m in args.modes.split(",")]

    Path(args.work).mkdir(parents=True, exist_ok=True)
    args.repo_name = Path(args.repo).resolve().name
    args.sha, args.copy = freeze(args)
    ledger = Path(args.ledger or Path(args.work) / "ledger.jsonl")
    if args.targets:
        items = list({(t["path"], t["function"]): t for t in target_list.read_rows(args.targets)}.values())
    else:
        items = by_activity(target_list.list_targets(args.copy, args.subdirs), recent_changes(args))
    if args.only:
        items = [t for t in items if re.search(args.only, "%s::%s" % (t["path"], t["function"]))]
    for item in items:
        item["fingerprint"] = target_list.fingerprint(
            target_list.read_source(args.copy, item["path"]), item["function"])
    end_last_line(ledger)
    seen = done_already(ledger, args.repo_name, args.model, args.arm)
    items = [t for t in items if (t["path"], t["function"], t["fingerprint"]) not in seen]
    if args.limit:
        items = items[: args.limit]
    print("%s %s@%s: %d functions, model %s, copy %s" % (
        now(), args.repo_name, args.sha[:10], len(items), args.model, args.copy.as_posix()), flush=True)
    if not items:
        return 0

    ensure_image()
    key = container_key(args.key_container) if args.key_container else os.environ.get(args.key_env, "")
    model = Model(args, key)
    boxes = queue.Queue()
    pool = [Sandbox(args.copy) for _ in range(args.sandboxes)]
    for box in pool:
        boxes.put(box)
    lock = threading.Lock()
    started = time.monotonic()
    totals = collections.Counter()

    stop = threading.Event()

    def one(target):
        while not stop.is_set():
            if args.hours and time.monotonic() - started > args.hours * 3600:
                return
            ready, why = host_ready(args)
            if ready:
                break
            print("%s waiting: %s" % (now(), why), flush=True)
            time.sleep(60)
        if stop.is_set():
            return
        try:
            record = work(target, args, model, boxes)
        except EngineDown as exc:
            print("%s engine down, stopping: %s" % (now(), exc), flush=True)
            stop.set()
            return
        except Exception as exc:  # noqa: BLE001 - one function must not stop the others
            record = {"at": now(), "repo": args.repo_name, "sha": args.sha, "path": target["path"],
                      "function": target["function"], "model": args.model, "arm": args.arm,
                      "fingerprint": target["fingerprint"], "status": "crash",
                      "reason": "%s: %s" % (type(exc).__name__, exc)}
        with lock:
            with open(ledger, "a", encoding="utf-8", newline="\n") as handle:
                handle.write(json.dumps(record, ensure_ascii=False) + "\n")
            totals[record["status"]] += 1
            totals["out"] += record.get("tokens_out", 0)
            print("%s %-10s %3d/%-3d killed, %d tests, %5d tok, %5.0f s  %s::%s" % (
                now(), record["status"], record.get("killed", 0), record.get("mutants", 0),
                record.get("delivered", 0), record.get("tokens_out", 0), record.get("seconds", 0),
                record["path"], record["function"]), flush=True)

    try:
        with concurrent.futures.ThreadPoolExecutor(args.workers) as executor:
            list(executor.map(one, items))
    finally:
        for box in pool:
            box.close()
    elapsed = time.monotonic() - started
    print("%s end: %s, %.0f s, %.0f tok/s" % (now(), dict(totals), elapsed, totals["out"] / max(elapsed, 1)), flush=True)
    return 3 if stop.is_set() else 0


if __name__ == "__main__":
    sys.exit(main())
