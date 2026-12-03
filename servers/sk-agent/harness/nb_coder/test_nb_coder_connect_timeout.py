#!/usr/bin/env python3
# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# NEW in this tree (30/11): no jsboige/vllm original. The failure class it pins (a verifier
# whose hub was unreachable, read as a crash and [RELEASED]) was measured on CoursIA#29114
# and #29141, ai-01:vllm, 30/11 11:04Z-11:17Z, after the 22/11 cutover. This tree is the
# source of truth; the vllm copy of the sibling tests stays frozen at
# 7a09e1caec22441d9402ab25a222206c8905bfe1 — never re-copy it over this tree.
# -----------------------------------------------------------------------------
"""Offline tests: a verifier timeout too fast to be a spent budget waits on its trace.

30/11, ai-01:vllm, batch conveyor-20261130b. The claudish hub behind the `critic` agent
(`glm-5.3-critic`, on po-2025) was unreachable from about 10:46Z to 11:51Z, its host
asleep. Both verifier calls came back `APITimeoutError('Request timed out.')` within
seconds (14.9 s and 16.3 s), for a model with an 800 s request budget and max_retries 0.
The scheduler spent the recovery on the same dead hub and posted [RELEASED], so RELACHEE
held both issues for three days, for every lane, on builds whose gates were green.

Now the driver names that timeout `deferred-by-endpoint-unreachable` in `verify.deferral`
when the call came back before CONNECT_TIMEOUT_MAX_S. The scheduler then waits on the
trace and keeps the claim, as it already did for the router refusal of CoursIA#29108."""
import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace

import pytest

HERE = Path(__file__).resolve().parent


def _load(name):
    spec = importlib.util.spec_from_file_location(name, HERE / f"{name}.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


d = _load("nb_coder_driver")
S = _load("nb_coder_scheduler")

# Verbatim: `call_error` of verify-29114.json and verify-29141.json (runs issue-29114-9d2ade45
# and issue-29141-629459d2), identical in both. The length is pinned so a retyped constant
# cannot pass for the measured one.
CONNECT = ('("<class \'semantic_kernel.connectors.ai.open_ai.services.open_ai_chat_completion.'
           'OpenAIChatCompletion\'> service failed to complete the prompt", '
           'APITimeoutError(\'Request timed out.\'))')
MEASURED_ELAPSED = (14.9, 16.3)


def test_the_measured_constant_is_the_record_s():
    assert len(CONNECT) == 182
    assert "APITimeoutError('Request timed out.')" in CONNECT


# ---- driver: the classifier ------------------------------------------------------------
@pytest.mark.parametrize("elapsed", MEASURED_ELAPSED)
def test_the_measured_timeout_is_a_cut_transport(elapsed):
    v = d.connect_timeout_refusal(CONNECT, elapsed)
    assert v.startswith(d.ENDPOINT_UNREACHABLE_VERDICT + ": connect timeout after ")
    assert f"{elapsed:.1f} s" in v
    assert "APITimeoutError" in v           # the word that justifies the verdict travels
    # the scheduler waits on it: the deferral is one of its known prefixes
    assert v.startswith(S.DEFERRED_VERDICT_PREFIXES)


def test_a_timeout_that_names_no_model_client_stays_a_crash():
    """The deferral belongs to the MODEL call (#2031 review, option (a)). An MCP read
    timeout shares the word "timeout" and nothing else: it carries no model client, so it
    keeps its own cure instead of keeping the claim and waiting on a trace."""
    err = "TimeoutError('timed out') in unhandled errors in a TaskGroup (MCP read)"
    assert d._TIMEOUT_RE.search(err)                    # it IS a timeout by the bare reading
    assert d.connect_timeout_refusal(err, 14.9) == ""    # ... and still not a cut transport


def test_the_bare_classifiers_still_keep_every_timeout_out():
    """Without a duration nothing changes: a timeout is not a cut transport for the build
    stages, whose timeout cure stays theirs."""
    assert d.endpoint_unreachable({"error": CONNECT}) == ""
    assert d.defer_refusal({"error": CONNECT}) == ""


@pytest.mark.parametrize("elapsed", [d.CONNECT_TIMEOUT_MAX_S, 300.0, 805.2])
def test_a_spent_request_budget_stays_a_crash(elapsed):
    assert d.connect_timeout_refusal(CONNECT, elapsed) == ""


@pytest.mark.parametrize("elapsed", [None, "14.9", True, 0, -3.0])
def test_a_duration_that_proves_nothing_stays_a_crash(elapsed):
    assert d.connect_timeout_refusal(CONNECT, elapsed) == ""


@pytest.mark.parametrize("err", [
    "",
    "empty response from the model (0 chars)",
    # an endpoint that ANSWERED: a wiring failure, never a deferral
    "Error code: 401 - {'error': 'invalid proxy authentication'} (request timed out)",
])
def test_only_a_timeout_that_no_one_answered_is_read(err):
    assert d.connect_timeout_refusal(err, 14.9) == ""


# ---- driver: stage 4 records the deferral ------------------------------------------------
def _stage4(tmp_path, monkeypatch, call_error, elapsed_s, rc=2, verdict=None):
    built = tmp_path / "nb_1_built.ipynb"
    built.write_text("{}", encoding="utf-8")

    def fake_run(cmd, **kw):
        trace = {"verdict": verdict or f"error:call-failed: {call_error[:200]}",
                 "model_used": None, "answer": None, "conversation_id": "c-v",
                 "elapsed_s": elapsed_s}
        if call_error:
            trace["call_error"] = call_error
        (tmp_path / "verify-1.json").write_text(json.dumps(trace), encoding="utf-8")
        return SimpleNamespace(returncode=rc, stdout="{}", stderr="")

    monkeypatch.setattr(d.subprocess, "run", fake_run)
    args = SimpleNamespace(issue=1, verifier_agent="critic", verify_timeout=900,
                           verifier_model=None, notebook="Dir/N1-CSharp.ipynb",
                           from_spec=False)
    rec = {"calls": []}
    d.stage4_verify(args, rec, tmp_path / "src.ipynb", built, tmp_path)
    return rec


def test_a_verifier_whose_hub_is_unreachable_records_its_deferral(tmp_path, monkeypatch):
    rec = _stage4(tmp_path, monkeypatch, CONNECT, 14.9)
    assert rec["verdict"] == "verify-error"                 # every reader keeps its verdict
    assert rec["verify"]["deferral"].startswith(d.ENDPOINT_UNREACHABLE_VERDICT + ": ")


def test_a_verifier_that_spent_its_budget_records_no_deferral(tmp_path, monkeypatch):
    rec = _stage4(tmp_path, monkeypatch, CONNECT, 805.2)
    assert rec["verdict"] == "verify-error" and "deferral" not in rec["verify"]


def test_a_trace_without_duration_records_no_deferral(tmp_path, monkeypatch):
    rec = _stage4(tmp_path, monkeypatch, CONNECT, None)
    assert rec["verdict"] == "verify-error" and "deferral" not in rec["verify"]


def test_a_judgement_never_carries_a_deferral(tmp_path, monkeypatch):
    rec = _stage4(tmp_path, monkeypatch, CONNECT, 14.9, rc=1, verdict="reject")
    assert rec["verdict"] == "verify-reject" and "deferral" not in rec["verify"]


# ---- scheduler ---------------------------------------------------------------------------
def test_the_scheduler_reads_the_deferral_from_the_record(tmp_path):
    deferral = d.connect_timeout_refusal(CONNECT, 14.9)
    record = tmp_path / "issue-1.json"
    record.write_text(json.dumps({"verdict": "verify-error",
                                  "verify": {"deferral": deferral}}), encoding="utf-8")
    assert S.verify_deferral(record, "verify-error") == deferral
