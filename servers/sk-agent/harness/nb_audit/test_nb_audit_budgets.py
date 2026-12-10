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
from pathlib import Path

HERE = Path(__file__).resolve().parent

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
