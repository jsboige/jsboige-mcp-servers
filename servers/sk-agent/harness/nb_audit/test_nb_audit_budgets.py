# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# NEW in this tree (10/12): the three budgets of the pre-audit producer, pinned.
# The ms#2112 review (09/12) noted they were "pinned by no test": with the base
# nb_audit_driver.py, register_hourly.ps1 or agent_entry.example.json, the suite still
# passed. These three numbers are a CHAIN -- each one bounds the next -- so a change to
# any of them silently breaks the others. The chain is asserted here.
# The vllm copy of the sibling scripts stays frozen at 7a09e1caec22441d9402ab25a222206c8905bfe1
# -----------------------------------------------------------------------------
"""The producer's budget chain: the task limit > the driver's stages > the turn budget.

    task limit (PT4H)  >  2 stages x --timeout 3600 s  >  one turn (model request_timeout_s)

Each link is a fact about a FILE, read from the tree, so the test fails when a budget is
changed without the ones that depend on it. The measured worst case behind the numbers
(07/12): a full ICT-02 audit took 4,431 s = 74 min, its slowest turn 1,917 s.
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import nb_audit_runner as runner  # noqa: E402

DRIVER_TIMEOUT = 3600      # nb_audit_driver.py --timeout, per stage
DRIVER_MAX_TOKENS = 16384  # nb_audit_driver.py --max-tokens, per LLM turn
MODEL_REQUEST_TIMEOUT = 2400  # agent_entry.example.json request_timeout_s, per turn
TASK_LIMIT = "PT4H"       # register_hourly.ps1 <ExecutionTimeLimit>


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


def task_execution_limit() -> str:
    """The <ExecutionTimeLimit> the registration writes."""
    src = (HERE / "register_hourly.ps1").read_text(encoding="utf-8")
    m = re.search(r"<ExecutionTimeLimit>([^<]+)</ExecutionTimeLimit>", src)
    assert m, "register_hourly.ps1 declares no ExecutionTimeLimit"
    return m.group(1)


def test_the_driver_budgets_are_the_measured_ones():
    d = driver_defaults()
    assert d["timeout"] == DRIVER_TIMEOUT
    assert d["max-tokens"] == DRIVER_MAX_TOKENS


def test_the_turn_budget_is_declared_in_the_agent_entry():
    entry = agent_model_entry()
    assert entry["request_timeout_s"] == MODEL_REQUEST_TIMEOUT
    assert entry["id"] == "qwen3.6-35b-a3b-audit"


def test_the_task_limit_outlasts_the_two_stages_it_bounds():
    """A stage carries 2-5 turns, and the driver runs 2 stages (A: read+write, C: judge).
    The scheduler kills the task tree at the limit, and the runner writes the landing index
    only after the driver returns: killed mid-pass, NOTHING is published. The limit must
    exceed the driver's own budget with a margin."""
    limit_s = 4 * 3600  # PT4H
    worst = 2 * DRIVER_TIMEOUT
    assert limit_s > worst, (
        f"the task limit ({limit_s} s) does not outlast the two driver stages ({worst} s): "
        "a pass killed at the limit publishes nothing")


def test_a_stage_outlasts_the_turn_it_bounds():
    """sk-agent raises the ceiling to max(--timeout, the model's request_timeout_s + 30 s).
    --timeout bounds the STAGE (2-5 turns), request_timeout_s bounds ONE turn: the stage
    budget must be the larger, or a turn is cut at the model's own timeout."""
    assert DRIVER_TIMEOUT > MODEL_REQUEST_TIMEOUT + 30


def test_the_task_limit_in_the_tree_is_the_one_the_chain_assumes():
    assert task_execution_limit() == TASK_LIMIT


# --- ms#2112 review (11-12/12) ---------------------------------------------------------
# (b) the wave count is pinned by no test, and the stale-lock threshold was 3 h while the
# task limit is PT4H. Both are chains the same way as the budgets above: a change to one
# file must break the other's test.

def task_limit_seconds() -> int:
    """PT4H as seconds (the only form the registration writes)."""
    assert task_execution_limit().startswith("PT")
    h = int(re.search(r"PT(\d+)H", task_execution_limit()).group(1))
    return h * 3600


def test_the_stale_lock_outlasts_the_task_limit():
    """A live pass may run up to the task limit before the scheduler kills its tree, and
    runner.lock is written once at the start and never refreshed: a lock younger than the
    limit may still be a LIVE pass, so treating it as stale at 3 h (the old value, below
    the PT4H bump of 07/12) let a manual launch double-run a pass aged 3-4 h."""
    assert runner.STALE_LOCK_S > task_limit_seconds()


def test_the_pass_is_one_wave_of_the_driver():
    """main() truncates the plan to --concurrency (one_wave), so the worst case is
    2 x --timeout, half the task limit -- a pass that overruns is killed and publishes
    NOTHING (the landing index is written only after the driver returns)."""
    assert runner.one_wave([("a", "s1", 0), ("b", "s1", 1)], 6) == [
        ("a", "s1", 0), ("b", "s1", 1)]
    plan = [(i, f"s{i % 5}", i) for i in range(15)]          # 5 sources, 3 picks each
    kept = runner.one_wave(plan, 6)
    assert len(kept) == 6
    assert len({s for _, s, _ in kept}) == 5                  # every source is fed
    assert 2 * DRIVER_TIMEOUT < task_limit_seconds()          # ONE wave fits, with margin


def test_the_runner_caps_its_own_plan_to_one_wave(tmp_path, monkeypatch, capsys):
    """The cap must hold in the RUNNER, not only in one_wave: the driver is launched with
    the plan, and a plan of 15 notebooks under a semaphore of 6 is three waves of 2 stages
    x --timeout = 21 600 s, above the PT4H limit the scheduler enforces -- a pass killed at
    the limit publishes NOTHING (the landing index is written only after the driver returns).
    Driven through main(), the way the hourly task drives it."""
    import sys

    nb = HERE / "nb_audit_runner.py"
    sys.path.insert(0, str(HERE))
    import nb_audit_runner as r

    rels = [f"MyIA.AI.Notebooks/A/N{i}-CSharp.ipynb" for i in range(15)]
    repo = tmp_path / "repo"
    for rel in rels:
        f = repo / rel
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_text('{"cells": []}', encoding="utf-8")
        # rule (b): the twin is kept only when its -Python sibling is already audited
        sib = repo / (rel[: -len("-CSharp.ipynb")] + "-Python.ipynb")
        sib.write_text('{"cells": []}', encoding="utf-8")
    import subprocess
    subprocess.run(["git", "init", "-q", str(repo)], check=True)
    subprocess.run(["git", "-C", str(repo), "add", "-A"], check=True)
    subprocess.run(["git", "-C", str(repo), "-c", "user.name=t", "-c", "user.email=t@t",
                    "commit", "-qm", "init"], check=True)
    ledger = tmp_path / "ledger.json"
    entries = {rel: {"status": "non-audité"} for rel in rels}
    for rel in rels:
        entries[rel[: -len("-CSharp.ipynb")] + "-Python.ipynb"] = {"status": "audité"}
    ledger.write_text(json.dumps(entries, ensure_ascii=False), encoding="utf-8")

    monkeypatch.setattr(r, "gh_api", lambda *a: "[]")
    monkeypatch.setattr(sys, "argv", ["nb_audit_runner.py", "--ledger", f"Hermes={ledger}",
                                      "--repo", str(repo), "--landing", str(tmp_path / "landing"),
                                      "--work-dir", str(tmp_path / "work"),
                                      "--per-series", "15", "--lookahead", "15",
                                      "--concurrency", "6", "--dry-run"])
    assert r.main() == 0
    out = capsys.readouterr().out
    assert "capped at --concurrency (6)" in out
    assert "DRY-RUN: 6 notebooks would be audited" in out
