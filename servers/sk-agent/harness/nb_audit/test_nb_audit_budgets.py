# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# NEW in this tree (10/12): the three budgets of the pre-audit producer, pinned.
# The ms#2112 review (09/12) noted they were "pinned by no test": with the base
# nb_audit_driver.py, register_hourly.ps1 or agent_entry.example.json, the suite still
# passed. These three numbers are a CHAIN -- each one bounds the next -- so a change to
# any of them silently breaks the others. The chain is asserted here.
# The vllm copy of the sibling scripts stays frozen at 7a09e1caec22441d9402ab25a222206c8905bfe1
# -----------------------------------------------------------------------------
"""The producer's budget chain: the runner's pass budget > the driver's stages > one turn.

    PASS_BUDGET_S (runner)  >  2 stages x <= 2 attempts x (--timeout 3600 s + 120 s)  >  one turn

Each link is a fact about a FILE, read from the tree, so the test fails when a budget is
changed without the ones that depend on it. The measured worst case behind the numbers
(07/12): a full ICT-02 audit took 4,431 s = 74 min, its slowest turn 1,917 s.

The task's own limit (register_hourly.ps1, PT4H) is NOT a link: its launcher does not wait,
so the limit never reaches the pass. The runner is what bounds and excludes a pass, and the
ms#2112 review of 12/12 found the lock that did it was an age rule -- pinned at the end.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import nb_audit_runner as runner  # noqa: E402

DRIVER_TIMEOUT = 3600      # nb_audit_driver.py --timeout, per stage
DRIVER_MAX_TOKENS = 16384  # nb_audit_driver.py --max-tokens, per LLM turn
MODEL_REQUEST_TIMEOUT = 2400  # agent_entry.example.json request_timeout_s, per turn


def driver_defaults() -> dict:
    """The driver's argparse defaults, read from its source (never a copy)."""
    src = (HERE / "nb_audit_driver.py").read_text(encoding="utf-8")
    out = {}
    for name in ("timeout", "max-tokens", "concurrency"):
        m = re.search(rf'add_argument\("--{re.escape(name)}",[^)]*?default=(\d+)', src, re.S)
        assert m, f"--{name} has no literal default in nb_audit_driver.py"
        out[name] = int(m.group(1))
    return out


def agent_model_entry() -> dict:
    """The audit model entry of the example config: the turn budget lives there."""
    data = json.loads((HERE / "agent_entry.example.json").read_text(encoding="utf-8"))
    models = data.get("models") or []
    assert models, "agent_entry.example.json declares no model"
    return models[0]


def driver_worst_case() -> int:
    """One wave, in seconds, as the driver's own source bounds it: its stages, each with the
    attempts an empty answer may cost it, each attempt --timeout plus the grace its client adds."""
    src = (HERE / "nb_audit_driver.py").read_text(encoding="utf-8")
    stages = len(re.findall(r"await _call_retry\(", src))
    attempts = int(re.search(r"for attempt in range\((\d+)\)", src).group(1))
    grace = int(re.search(r"read_timeout_seconds=timedelta\(seconds=args\.timeout \+ (\d+)\)",
                          src).group(1))
    return stages * attempts * (driver_defaults()["timeout"] + grace)


def test_the_driver_budgets_are_the_measured_ones():
    d = driver_defaults()
    assert d["timeout"] == DRIVER_TIMEOUT
    assert d["max-tokens"] == DRIVER_MAX_TOKENS


def test_the_turn_budget_is_declared_in_the_agent_entry():
    entry = agent_model_entry()
    assert entry["request_timeout_s"] == MODEL_REQUEST_TIMEOUT
    assert entry["id"] == "qwen3.6-35b-a3b-audit"


def test_the_pass_budget_outlasts_the_drivers_worst_case():
    """A stage carries 2-5 turns, a stage may be called twice, and the driver runs its stages
    for one wave. A driver still running at PASS_BUDGET_S is killed: the budget must exceed
    what a pass may legitimately spend, or it cuts a pass that stayed within its own budgets.
    It is a backstop, so it is not tight either: the measured pass runs 20-75 min."""
    assert 2 * DRIVER_TIMEOUT < driver_worst_case() < runner.PASS_BUDGET_S < 5 * 3600


def test_a_stage_outlasts_the_turn_it_bounds():
    """sk-agent raises the ceiling to max(--timeout, the model's request_timeout_s + 30 s).
    --timeout bounds the STAGE (2-5 turns), request_timeout_s bounds ONE turn: the stage
    budget must be the larger, or a turn is cut at the model's own timeout."""
    assert DRIVER_TIMEOUT > MODEL_REQUEST_TIMEOUT + 30


def test_the_launcher_does_not_wait_so_no_task_limit_reaches_the_pass():
    """The root finding of the 12/12 review: the task's action is wscript.exe on a launcher
    whose Run(..., 0, False) returns at once, so the instance ends within seconds --
    ExecutionTimeLimit never reaches the detached tree, and IgnoreNew never finds one running.
    The runner bounds and excludes the pass instead. The day the launcher waits this fails:
    the limit is then real, and PT4H is below the driver's own worst case."""
    src = (HERE / "register_hourly.ps1").read_text(encoding="utf-8")
    assert re.search(r'\.Run ".*", 0, False\b', src), (
        "the launcher now waits: the task limit is real again -- raise it above "
        f"PASS_BUDGET_S ({runner.PASS_BUDGET_S} s) and drop this test")


# --- ms#2112 review (11-13/12) --------------------------------------------------------
# The wave count was pinned by no test, and the lock was an AGE rule (4 h 15 = the task limit
# plus a grace, written once and never refreshed) for a limit that never reaches the pass.

def test_the_pass_is_one_wave_of_the_driver():
    """main() truncates the plan to --concurrency (one_wave), so the worst case is one wave,
    inside PASS_BUDGET_S: a wider plan would be waves of it, and a pass that overruns is cut."""
    assert runner.one_wave([("a", "s1", 0), ("b", "s1", 1)], 6) == [
        ("a", "s1", 0), ("b", "s1", 1)]
    plan = [(i, f"s{i % 5}", i) for i in range(15)]          # 5 sources, 3 picks each
    kept = runner.one_wave(plan, 6)
    assert len(kept) == 6
    assert len({s for _, s, _ in kept}) == 5                  # every source is fed
    assert driver_worst_case() < runner.PASS_BUDGET_S          # ONE wave fits, with margin


def test_the_wave_starts_at_another_source_every_hour(tmp_path, monkeypatch, capsys):
    """The plan is walked source by source: taken from the first source at every pass, a list
    of sources wider than --concurrency gave the tail of it nothing at all, ever."""
    wide = [(i, f"s{i % 8}", i) for i in range(24)]           # 8 sources, 3 picks each
    fed_from_the_first = {s for _, s, _ in runner.one_wave(wide, 6)}
    assert len(fed_from_the_first) == 6                       # the last two never came up
    fed_over_a_day = set()
    for hour in range(8):
        fed_over_a_day |= {s for _, s, _ in runner.one_wave(wide, 6, start=hour)}
    assert fed_over_a_day == {f"s{i}" for i in range(8)}

    # and main() hands it the hour of the pass: one start per hourly pass
    repo, ledger, _ = ledger_repo(tmp_path, 15)
    real, starts = runner.one_wave, []
    monkeypatch.setattr(runner, "one_wave", lambda plan, concurrency, start=0: (
        starts.append(start), real(plan, concurrency, start))[1])
    monkeypatch.setattr(runner.time, "time", lambda: 1_700_000_000 + 1800)  # half past an hour
    monkeypatch.setattr(runner, "gh_api", lambda *a: "[]")
    monkeypatch.setattr(sys, "argv", ledger_argv(
        tmp_path, repo, ledger, "--per-series", "15", "--lookahead", "15",
        "--concurrency", "6", "--dry-run"))
    assert runner.main() == 0
    assert starts == [1_700_000_000 // 3600]


def ledger_repo(tmp_path: Path, twins: int) -> tuple[Path, Path, list[str]]:
    """(repo, Hermes ledger, the C# twins it leaves to audit): rule (b) keeps a twin only when
    its -Python sibling is already audited."""
    repo, rels = tmp_path / "repo", []
    for i in range(twins):
        rel = f"MyIA.AI.Notebooks/A/N{i}-CSharp.ipynb"
        sib = rel[: -len("-CSharp.ipynb")] + "-Python.ipynb"
        for r in (rel, sib):
            (repo / r).parent.mkdir(parents=True, exist_ok=True)
            (repo / r).write_text('{"cells": []}', encoding="utf-8")
        rels.append(rel)
    for a in (["init", "-q", str(repo)], ["-C", str(repo), "add", "-A"],
              ["-C", str(repo), "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]):
        subprocess.run(["git", *a], check=True)
    ledger = tmp_path / "ledger.json"
    entries = {r: {"status": "non-audité"} for r in rels}
    entries.update({r[: -len("-CSharp.ipynb")] + "-Python.ipynb": {"status": "audité"}
                    for r in rels})
    ledger.write_text(json.dumps(entries, ensure_ascii=False), encoding="utf-8")
    return repo, ledger, rels


def ledger_argv(tmp_path: Path, repo: Path, ledger: Path, *more: str) -> list[str]:
    # --pass-state is pinned into tmp_path: the runner's default is the LIVE
    # %LOCALAPPDATA%\nbaudit\last-pass.json (a test that writes there pollutes the seat).
    return ["nb_audit_runner.py", "--ledger", f"Hermes={ledger}", "--repo", str(repo),
            "--landing", str(tmp_path / "landing"), "--work-dir", str(tmp_path / "work"),
            "--pass-state", str(tmp_path / "last-pass.json"), *more]


def test_the_runner_caps_its_own_plan_to_one_wave(tmp_path, monkeypatch, capsys):
    """The cap must hold in the RUNNER, not only in one_wave: the driver is launched with
    the plan, and a plan of 15 notebooks under a semaphore of 6 is three waves of the
    driver's worst case. Driven through main(), the way the hourly task drives it."""
    repo, ledger, _ = ledger_repo(tmp_path, 15)
    monkeypatch.setattr(runner, "gh_api", lambda *a: "[]")
    monkeypatch.setattr(sys, "argv", ledger_argv(
        tmp_path, repo, ledger, "--per-series", "15", "--lookahead", "15",
        "--concurrency", "6", "--dry-run"))
    assert runner.main() == 0
    out = capsys.readouterr().out
    assert "capped at --concurrency (6)" in out
    assert "DRY-RUN: 6 notebooks would be audited" in out


def test_the_lock_holds_while_its_holder_lives_whatever_its_age(tmp_path):
    """runner.lock is the OS's, held for exactly as long as the holder runs. The age rule it
    replaces took a live pass older than 4 h 15 for an abandoned one, and the next hourly
    launch double-ran it."""
    lock = tmp_path / "runner.lock"
    holder = runner.take_lock(lock)
    assert holder is not None
    assert lock.read_text(encoding="utf-8").strip() == str(os.getpid())  # the loser names it
    for age in (0, 3 * 3600, 5 * 3600, 48 * 3600):
        os.utime(lock, (time.time() - age,) * 2)
        assert runner.take_lock(lock) is None, f"a live pass aged {age} s was double-runnable"
    holder.close()
    again = runner.take_lock(lock)          # released with the holder, not 4 h 15 after it
    assert again is not None
    again.close()


def test_a_pass_that_dies_releases_its_lock_at_once(tmp_path):
    """The same rule from another PROCESS, and at the death of the holder: an age rule also
    made a dead pass lock the producer out until its lock was 4 h 15 old."""
    lock = tmp_path / "runner.lock"
    child = subprocess.Popen(
        [sys.executable, "-c",
         "import sys; from pathlib import Path; sys.path.insert(0, sys.argv[1]); "
         "import nb_audit_runner as r; h = r.take_lock(Path(sys.argv[2])); "
         "print('held' if h else None, flush=True); sys.stdin.readline()",
         str(HERE), str(lock)],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
        encoding="utf-8", errors="replace")
    try:
        assert child.stdout.readline().strip() == "held"
        assert runner.take_lock(lock) is None       # a live pass of ANOTHER process
    finally:
        child.kill()   # the seat's venv python is a launcher: the holder goes with it, a moment later
        child.wait()
    after, deadline = None, time.time() + 30
    while after is None and time.time() < deadline:
        after = runner.take_lock(lock)
        time.sleep(0.05)
    assert after is not None                        # its lock died with it
    after.close()


def test_a_launch_on_a_live_pass_exits_and_leaves_it_the_lock(tmp_path, monkeypatch, capsys):
    """Driven through main(): the launch the lock turns away plans nothing, writes nothing,
    and does not take the lock off the pass that holds it."""
    work = tmp_path / "work"
    holder = runner.take_lock(work / "runner.lock")     # the pass that runs
    monkeypatch.setattr(sys, "argv", [
        "nb_audit_runner.py", "--series", "1", "--repo", "x", "--work-dir", str(work),
        "--landing", str(tmp_path / "landing"), "--pass-state", str(tmp_path / "last-pass.json")])
    assert runner.main() == 0
    out = capsys.readouterr().out
    assert "another run holds" in out and f"pid {os.getpid()}" in out
    assert not (tmp_path / "landing").exists() and not (tmp_path / "last-pass.json").exists()
    assert runner.take_lock(work / "runner.lock") is None  # still the holder's
    holder.close()


def test_a_driver_that_overruns_the_pass_budget_is_cut(tmp_path, monkeypatch, capsys):
    """The bound the task limit was believed to put on the pass is the runner's own: a driver
    still running at PASS_BUDGET_S is killed, the pass is a FAILURE unless it published
    something, the notebooks it never finished are retried at the next pass, and the lock is
    released -- a hung pass must not lock the producer out for good."""
    repo, ledger, rels = ledger_repo(tmp_path, 2)
    real_run = subprocess.run
    under = []

    def hung_driver(cmd, cwd=None, timeout=None, **_):
        if cmd[0] == "git":  # the runner's own git calls go through the same function
            return real_run(cmd, cwd=cwd, **_)
        under.append(timeout)
        raise subprocess.TimeoutExpired(cmd, timeout)

    def no_github(*a):  # the open-PR scan fails open; a ledger means no checklist call
        raise RuntimeError("offline")

    monkeypatch.setattr(runner, "PASS_BUDGET_S", 7)
    monkeypatch.setattr(runner.subprocess, "run", hung_driver)
    monkeypatch.setattr(runner, "gh_api", no_github)
    monkeypatch.setattr(runner, "refresh_clone",
                        lambda r: runner.git(r, "rev-parse", "HEAD").strip())
    monkeypatch.setattr(sys, "argv", ledger_argv(tmp_path, repo, ledger))
    assert runner.main() == 1
    out = capsys.readouterr().out
    assert under == [7]                              # the driver runs under the runner's budget
    assert "driver killed at the pass budget (7 s)" in out
    assert "published 0/2 records" in out
    idx = runner.load_index(tmp_path / "landing" / "ledger-Hermes")
    assert not idx["records"]
    assert {idx["failed"][r]["reason"] for r in rels} == {"no record"}   # no day of rest
    state = json.loads((tmp_path / "last-pass.json").read_text(encoding="utf-8"))
    assert (state["planned"], state["published"], state["rc"]) == (2, 0, 1)
    released = runner.take_lock(tmp_path / "work" / "runner.lock")
    assert released is not None
    released.close()
