#!/usr/bin/env python3
"""Offline tests: an unreachable model engine defers the grain with a bounded refund.

Measured 23/12 on ai-01:vllm, CoursIA#33987: the model server on 127.0.0.1:5002 was
restarted on an announced window (~2 min); the build call died on HTTP 500
InternalServerError and the scheduler counted the grain a terminal failure (claim and
worktree released). A timeout, or a 4xx/500 on a healthy engine, keeps today's verdict.
"""
import asyncio
import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace

HERE = Path(__file__).resolve().parent


def _load(name):
    spec = importlib.util.spec_from_file_location(name, HERE / f"{name}.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


d = _load("nb_coder_driver")
S = _load("nb_coder_scheduler")

# Verbatim: the `error` of call "2-build+0" in the 23/12 run record of CoursIA#33987
# (run issue-33987-e8093eb1), read back from the record.
ENGINE_500 = ('("<class \'semantic_kernel.connectors.ai.open_ai.services.open_ai_chat_completion.'
              'OpenAIChatCompletion\'> service failed to complete the prompt", '
              'InternalServerError("Error code: 500 - {\'error\': {\'message\': \'The server had an '
              'error while processing your request.\', \'type\': \'InternalServerError\', \'param\': '
              'None, \'code\': 500}}"))')
TIMEOUT = ('("<class \'semantic_kernel.connectors.ai.open_ai.services.open_ai_chat_completion.'
           'OpenAIChatCompletion\'> service failed to complete the prompt", '
           'APITimeoutError(\'Request timed out.\'))')
CUT = ('("<class \'semantic_kernel.connectors.ai.open_ai.services.open_ai_chat_completion.'
       'OpenAIChatCompletion\'> service failed to complete the prompt", '
       'APIConnectionError(\'Connection error.\'))')
ERR_502 = "Error code: 502 - {'error': {'message': 'Bad gateway'}}"
ERR_503 = "Error code: 503 - {'error': {'message': 'Service Unavailable'}}"
ERR_400 = ("Error code: 400 - {'error': {'message': \"This model's maximum context length "
           "is 131072 tokens\"}}")


# ---- the predicate --------------------------------------------------------------------
def test_the_measured_500_while_the_engine_is_down_defers():
    v = d.engine_unreachable({"error": ENGINE_500}, probe=lambda: False)
    assert v.startswith(d.ENGINE_UNREACHABLE_VERDICT + ": ")
    assert "error code: 500" in v.lower()
    assert d.defer_refusal({"error": ENGINE_500}, probe=lambda: False) == v
    # the diagnostic name of the cause is unchanged
    assert d.call_failure({"error": ENGINE_500}).startswith("call-failed: ")


def test_a_500_on_a_healthy_engine_keeps_todays_behaviour():
    assert d.engine_unreachable({"error": ENGINE_500}, probe=lambda: True) == ""
    assert d.defer_refusal({"error": ENGINE_500}, probe=lambda: True) == ""
    assert (d.defer_refusal({"error": ENGINE_500}, probe=lambda: True)
            or f"build-{d.call_failure({'error': ENGINE_500}) or 'no-change'}").startswith(
        "build-call-failed: ")


def test_a_timeout_or_a_4xx_keeps_todays_behaviour():
    for err in (TIMEOUT, ERR_400, "Error code: 401 - unauthorized",
                "Error code: 403 - {'error': {'message': 'unknown model'}}"):
        assert d.engine_unreachable({"error": err}, probe=lambda: False) == "", err
        assert d.defer_refusal({"error": err}, probe=lambda: False) == "", err
    # the cut transport pinned by the endpoint tests stays theirs
    assert d.engine_unreachable({"error": CUT}, probe=lambda: False) == ""
    assert d.defer_refusal({"error": CUT}, probe=lambda: False).startswith(
        d.ENDPOINT_UNREACHABLE_VERDICT + ": ")


def test_connection_refused_and_reset_defer_without_a_probe():
    for err in ("httpcore2.ConnectError: [Errno 111] Connection refused",
                "ConnectionResetError: [Errno 104] Connection reset by peer",
                "APIConnectionError: Connection error."):
        v = d.defer_refusal({"error": err}, probe=lambda: True)
        if "APIConnectionError" in err:
            assert v.startswith(d.ENDPOINT_UNREACHABLE_VERDICT + ": "), err
        else:
            assert v.startswith(d.ENGINE_UNREACHABLE_VERDICT + ": "), err
    v = d.defer_refusal({"error": "Connection error."}, probe=lambda: True)
    assert v.startswith(d.ENGINE_UNREACHABLE_VERDICT + ": ")


def test_a_gateway_status_with_a_down_engine_defers_as_engine_unreachable():
    for err in (ERR_502, ERR_503, "Error code: 504 - {'error': {'message': 'Gateway timeout'}}"):
        assert d.defer_refusal({"error": err}, probe=lambda: False).startswith(
            d.ENGINE_UNREACHABLE_VERDICT + ": "), err
        # the engine is back: the existing endpoint-unreachable deferral keeps its verdict
        assert d.defer_refusal({"error": err}, probe=lambda: True).startswith(
            d.ENDPOINT_UNREACHABLE_VERDICT + ": "), err


def test_the_driver_verdict_is_one_the_scheduler_knows():
    assert S.ENGINE_UNREACHABLE_VERDICT == d.ENGINE_UNREACHABLE_VERDICT
    assert S.ENGINE_UNREACHABLE_VERDICT in S.DEFERRED_VERDICT_PREFIXES


# ---- the measured stage-2 path --------------------------------------------------------
def _plan():
    return [{"idx": i, "cell_type": "code", "titre": f"c{i}"} for i in range(8)]


def test_an_engine_500_at_the_build_stage_defers_the_grain(monkeypatch):
    async def fake(session, args, rec, stage, prompt, conv, max_tokens=None):
        return {"response": "", "error": ENGINE_500, "conversation_id": "cx"}

    monkeypatch.setattr(d, "sk_call_retry", fake)
    monkeypatch.setattr(d, "engine_health_ok",
                        lambda url=None, timeout=d.ENGINE_HEALTH_TIMEOUT_S: False)
    rec: dict = {}
    assert asyncio.run(d.create_segments(None, None, rec, None, _plan(), 8, "")) == {}
    assert rec["verdict"].startswith(d.ENGINE_UNREACHABLE_VERDICT + ": ")
    assert "bisected" not in rec and "format_repairs" not in rec


def test_a_healthy_engine_500_at_the_build_stage_still_fails(monkeypatch):
    async def fake(session, args, rec, stage, prompt, conv, max_tokens=None):
        return {"response": "", "error": ENGINE_500, "conversation_id": "cx"}

    monkeypatch.setattr(d, "sk_call_retry", fake)
    monkeypatch.setattr(d, "engine_health_ok",
                        lambda url=None, timeout=d.ENGINE_HEALTH_TIMEOUT_S: True)
    rec: dict = {}
    assert asyncio.run(d.create_segments(None, None, rec, None, _plan(), 8, "")) == {}
    assert rec["verdict"].startswith("stage2-call-failed: "), rec["verdict"]


def test_a_repair_call_meeting_the_engine_cut_defers_and_is_not_overwritten(tmp_path,
                                                                             monkeypatch):
    nb = tmp_path / "nb.ipynb"
    nb.write_text(json.dumps({
        "cells": [{"cell_type": "code", "source": "x = 1", "execution_count": None,
                   "outputs": [{"output_type": "error", "ename": "Error",
                                "evalue": "boom", "traceback": []}]}],
        "metadata": {}, "nbformat": 4, "nbformat_minor": 5}), encoding="utf-8")
    calls = []

    async def fake_retry(sk, args, rec, stage, prompt, conv, max_tokens=None):
        calls.append(stage)
        return {"response": "", "error": ENGINE_500, "conversation_id": "c1"}

    async def fake_parse(sk, args, rec, stage, env, conv, max_tokens=None):
        return None, env

    monkeypatch.setattr(d, "sk_call_retry", fake_retry)
    monkeypatch.setattr(d, "parse_or_repair", fake_parse)
    monkeypatch.setattr(d, "engine_health_ok",
                        lambda url=None, timeout=d.ENGINE_HEALTH_TIMEOUT_S: False)
    args = SimpleNamespace(repair_rounds=1)
    rec: dict = {"execution": [{"cell": 0, "ok": False}]}
    asyncio.run(d.repair_kernel_errors(None, None, args, rec, nb, "python", tmp_path,
                                       "k1", [0], None, ""))
    assert calls == ["2.5-repair+0"]
    assert rec["verdict"].startswith(d.ENGINE_UNREACHABLE_VERDICT + ": ")
    assert rec["repairs"][0]["deferred"] == rec["verdict"]
    assert rec["repairs"][0]["verdict"].startswith("call-failed: ")
    # the execution verdict computed after the loop never masks the deferral
    d.execution_verdict(rec, nb)
    assert rec["verdict"].startswith(d.ENGINE_UNREACHABLE_VERDICT + ": ")


# ---- scheduler: defer with a bounded refund -------------------------------------------
KEY = "#1:Dir/N1.ipynb"
ENGINE_VERDICT = d.ENGINE_UNREACHABLE_VERDICT + ": Error code: 500 - InternalServerError"


def _sched(tmp_path, verdict, clock, item=None):
    q = tmp_path / "queue.jsonl"
    q.write_text(json.dumps(item or {"issue": 1, "notebook": "Dir/N1.ipynb"}) + "\n",
                 encoding="utf-8")
    args = S.parse_args(["--queue", str(q), "--state-dir", str(tmp_path / "state"),
                         "--repo", "D:/CoursIA", "--max-active", "2"])
    sched = S.Scheduler(args, spawn=lambda cmd: S.FakeProc(verdict, 1, 0),
                        gate=lambda: {"verdict": "green", "running": 0, "waiting": 0,
                                      "preemptions": 0},
                        sleep=lambda s=0: None, clock=lambda: clock["t"])
    loaded, digest = S.load_queue(q)
    sched.merge_queue(loaded, digest)
    sched._save_state()
    return sched


def _journal(sched, kind):
    rows = [json.loads(l) for l in sched.journal_path.read_text(encoding="utf-8").splitlines()
            if l.strip()]
    return [r for r in rows if r["kind"] == kind]


def _cycle(sched, clock, key=KEY):
    g = sched.state["grains"][key]
    clock["t"] = max(clock["t"] + 1, (g.get("not_before") or 0) + 1)
    sched.tick()                     # launch (attempts += 1)
    clock["t"] += 10
    sched.tick()                     # reap: engine cut -> deferred + refund


def test_an_unreachable_engine_defers_and_is_refunded(tmp_path):
    clock = {"t": 1000.0}
    sched = _sched(tmp_path, ENGINE_VERDICT, clock)
    released = []
    sched._release_claim = lambda *a, **k: released.append(a)
    sched.tick()                                     # launch at 1000
    clock["t"] += 10
    sched.tick()                                     # reap: engine cut -> deferred + refund
    g = sched.state["grains"][KEY]
    assert g["status"] == "deferred" and g["attempts"] == 0
    assert g["engine_refunds"] == 1
    assert g["not_before"] == 1010.0 + sched.args.backoff_s
    assert sched.state["ramp"]["deferred"] == 1
    assert sched.state["ramp"]["failed"] == 0
    assert released == [] and not _journal(sched, "claim-released")
    assert not _journal(sched, "failed")
    ev = _journal(sched, "deferred-engine-unreachable")
    assert len(ev) == 1 and ev[0]["refunds"] == 1
    clock["t"] = g["not_before"] + 1
    assert sched.tick()["launched"] == 1              # retried, not waited out


def test_refunds_are_bounded_then_launches_are_spent(tmp_path):
    clock = {"t": 1000.0}
    sched = _sched(tmp_path, ENGINE_VERDICT, clock)
    sched.args.max_attempts = 20
    released = []
    sched._release_claim = lambda *a, **k: released.append(a)
    for _ in range(S.ENGINE_REFUND_MAX):
        _cycle(sched, clock)
    g = sched.state["grains"][KEY]
    assert g["engine_refunds"] == S.ENGINE_REFUND_MAX and g["attempts"] == 0
    assert len(_journal(sched, "deferred-engine-unreachable")) == S.ENGINE_REFUND_MAX
    _cycle(sched, clock)                              # past the bound: not refunded
    g = sched.state["grains"][KEY]
    assert g["engine_refunds"] == S.ENGINE_REFUND_MAX
    assert g["attempts"] == 1 and g["status"] == "deferred"
    assert released == [] and not _journal(sched, "failed")


def test_an_outlasting_engine_cut_ends_attempts_exhausted_never_released(tmp_path):
    clock = {"t": 1000.0}
    sched = _sched(tmp_path, ENGINE_VERDICT, clock)
    sched.args.max_attempts = 2
    released = []
    sched._release_claim = lambda *a, **k: released.append(a)
    for _ in range(S.ENGINE_REFUND_MAX + 4):
        if sched.state["grains"][KEY].get("status") == "failed":
            break
        _cycle(sched, clock)
    g = sched.state["grains"][KEY]
    assert g["status"] == "failed" and g["attempts"] == 2
    assert g["engine_refunds"] == S.ENGINE_REFUND_MAX
    assert released == [] and not _journal(sched, "failed")
    assert not _journal(sched, "claim-released")
    assert _journal(sched, "attempts-exhausted")


def test_a_verifier_engine_cut_waits_on_its_trace_with_a_refund(tmp_path):
    """The stage-4 sibling: the verifier call died on the engine cut, the driver recorded
    `verify.deferral`, and the scheduler waits on the trace with the launch refunded."""
    clock = {"t": 1000.0}
    item = {"issue": 1, "notebook": "Dir/N1.ipynb"}
    sched = _sched(tmp_path, "verify-error", clock, item=item)
    key = S.grain_key(item)
    trace = Path(sched.args.out_root) / f"issue-{S.grain_slug(item)}" / "issue-1.json"
    trace.parent.mkdir(parents=True, exist_ok=True)
    trace.write_text(json.dumps({
        "issue": 1, "verdict": "verify-error",
        "built_notebook": {"path": "nb_1_built.ipynb"},
        "verify": {"rc": 2, "deferral": ENGINE_VERDICT}}), encoding="utf-8")
    released = []
    sched._release_claim = lambda *a, **k: released.append(a)
    sched.tick()
    clock["t"] += 10
    sched.tick()
    g = sched.state["grains"][key]
    assert g["status"] == "deferred" and g["attempts"] == 0
    assert g["engine_refunds"] == 1 and g["resume_from"] == str(trace)
    ev = _journal(sched, "verify-deferred")
    assert ev and ev[-1].get("refunded") is True
    assert released == [] and not _journal(sched, "failed")


def test_the_control_an_ordinary_500_on_a_healthy_engine_does_release(tmp_path):
    clock = {"t": 1000.0}
    sched = _sched(tmp_path, "stage2-call-failed: " + ENGINE_500, clock)
    released = []
    sched._release_claim = lambda *a, **k: released.append(a)
    _cycle(sched, clock)
    assert sched.state["grains"][KEY]["status"] == "failed"
    assert "engine_refunds" not in sched.state["grains"][KEY]
    assert released and _journal(sched, "failed")
