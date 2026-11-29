#!/usr/bin/env python3
# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# NEW in this tree (29/11): no jsboige/vllm original. The failure class it pins (a call
# served by a substitute model that reasoned to the cap and wrote nothing, minted as a
# content failure) was measured on po-2028:claudish run records of 28/11, batches o74b,
# o76b, o81b, o88b and o94b. This tree is the source of truth; the vllm copy of the sibling
# tests stays frozen at 7a09e1caec22441d9402ab25a222206c8905bfe1 — never re-copy it over
# this tree.
# -----------------------------------------------------------------------------
"""Offline tests for deferring an EMPTY CUT — a call that spent its whole max_tokens and
left nothing readable (28/11, po-2028:claudish).

Eight calls requested from `nb-minimax` were served by glm-5.3 (`served_model`), each at
completion_tokens 32768 = max_tokens, with 2-3 visible chars ('Ré', 'Je', '```'). The proxy
side is claudish#1259 (a relay fall-through rerouted a hub-only alias to the sidecar's
budget model). The harness read them as answers: `stage2-unparsed:0` on #29108 (twice) and
an `unparsed` revision round on #29114, #29175 and #29188 — content failures for calls that
judged nothing. The driver now names it a deferral, read through `defer_refusal` like the
other three; the scheduler probes it hourly and never releases the claim for it.

Same contract for the other deferrals: test_nb_coder_endpoint_unreachable.py."""
import ast
import asyncio
import contextlib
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

CAP = 32768


def _glm(response="Je", steps=None, comp=CAP, **extra):
    """The measured envelope of #29114's 6-revise+0 (o76b): what sk-agent returned."""
    env = {"response": response, "conversation_id": "cx",
           "usage": {"prompt_tokens": 50939, "completion_tokens": comp},
           "model_used": "nb-minimax", "agent_used": "notebook-coder-minimax",
           "served_model": "glm-5.3"}
    if steps is not None:
        env["steps"] = steps
    env.update(extra)
    return env


# ---- the predicate --------------------------------------------------------------------
@pytest.mark.parametrize("tail", ["Ré", "Je", "```"])
def test_the_measured_tails_are_empty_cuts(tail):
    err = d.empty_cut(_glm(tail), CAP, tools=False)
    assert err.startswith(d.EMPTY_CUT_MARKER + ": ")
    assert f"completion_tokens={CAP}/{CAP}" in err and "served=glm-5.3" in err
    assert f"visible={len(tail)} chars" in err


def test_a_minimax_cut_with_content_is_an_answer():
    """The control, same records: MiniMax reached 32768 seven times, the shortest with
    10 070 visible chars. The cap alone never defers."""
    env = _glm("x" * 10070, steps=[], served_model="MiniMax-M3.1-Flash")
    assert d.empty_cut(env, CAP, tools=True) == ""
    assert d.empty_cut(_glm("x" * d.EMPTY_CUT_VISIBLE_MAX), CAP, tools=False) == ""


def test_under_the_cap_is_an_answer_however_short():
    assert d.empty_cut(_glm("{}", comp=CAP - 1), CAP, tools=False) == ""
    assert d.empty_cut({"response": "", "conversation_id": "cx"}, CAP, tools=False) == ""


def test_a_tool_turn_reads_the_cap_only_on_a_single_completion():
    """UsageMeter sums every tool round of one call_agent: 32768 over several rounds is
    not a cut. A tool turn counts only with `steps` present AND empty (sk-agent returns it
    whenever include_steps is set, which the driver always sends)."""
    rounds = [{"role": "assistant", "type": "tool_call", "name": "read_cells"}]
    assert d.empty_cut(_glm("Je", steps=rounds), CAP, tools=True) == ""
    assert d.empty_cut(_glm("Je"), CAP, tools=True) == ""            # steps not known
    assert d.empty_cut(_glm("```", steps=[]), CAP, tools=True).startswith(d.EMPTY_CUT_MARKER)


def test_an_error_envelope_or_no_budget_is_not_read():
    for err in ("call timed out after 900 s", "HTTP 500", "capacity gate refused: red"):
        assert d.empty_cut(_glm(error=err), CAP, tools=False) == "", err
    assert d.empty_cut(_glm(), None, tools=False) == ""
    assert d.empty_cut(_glm(), 0, tools=False) == ""


SK_EMPTY = "empty model response — agent.invoke produced no output"


def _sk_empty(steps=None, comp=CAP):
    """The measured envelope of #29152's `2-build+16` (o115sb, 29/11): nothing written, so
    sk-agent raised its own error; no `response` key, the usage kept, nothing served named."""
    env = {"error": SK_EMPTY, "status": "error", "conversation_id": "cx",
           "usage": {"prompt_tokens": 22243, "completion_tokens": comp},
           "model_used": "nb-minimax", "agent_used": "notebook-coder-minimax"}
    if steps is not None:
        env["steps"] = steps
    return env


def test_sk_agents_own_empty_error_at_the_cap_is_an_empty_cut():
    """The purest cut writes nothing at all; sk-agent then answers with its error, which
    the first version skipped like any other error (CoursIA#29152)."""
    err = d.empty_cut(_sk_empty(steps=[]), CAP, tools=True)
    assert err.startswith(d.EMPTY_CUT_MARKER + ": ")
    assert "visible=0 chars" in err and "served=unknown" in err
    assert d.empty_cut(_sk_empty(), CAP, tools=False).startswith(d.EMPTY_CUT_MARKER)


def test_sk_agents_empty_error_keeps_the_other_bounds():
    """Under the cap it is an ordinary empty answer, and on a tool turn the cap is read
    only on a single completion: `steps` present and empty."""
    assert d.empty_cut(_sk_empty(comp=CAP - 1), CAP, tools=False) == ""
    assert d.empty_cut(_sk_empty(), CAP, tools=True) == ""          # steps not known
    rounds = [{"role": "assistant", "type": "tool_call", "name": "read_cells"}]
    assert d.empty_cut(_sk_empty(steps=rounds), CAP, tools=True) == ""


def test_an_unknown_server_is_said_unknown():
    env = _glm()
    del env["served_model"]
    assert "served=unknown" in d.empty_cut(env, CAP, tools=False)


def test_the_marker_is_read_by_no_other_class():
    """The error text must not be taken for a gate, a 429, a cut transport, a timeout or a
    wiring failure: each has its own cure."""
    env = {"error": d.empty_cut(_glm(), CAP, tools=False)}
    assert d.gate_refusal(env) == ""
    assert d.provider_rate_refusal(env) == ""
    assert d.endpoint_unreachable(env) == ""
    assert not d.call_timed_out(env)
    assert d.call_failure(env).startswith("call-failed: ")
    assert d.empty_cut_refusal(env).startswith("deferred-by-empty-cut: completion_tokens=")


def test_the_four_refusals_are_read_through_one_helper():
    env = {"error": d.empty_cut(_glm(), CAP, tools=False)}
    assert d.defer_refusal(env).startswith("deferred-by-empty-cut: ")
    assert d.empty_cut_refusal({"error": "some other error"}) == ""
    assert d.empty_cut_refusal({}) == ""


def test_the_driver_verdict_is_one_the_scheduler_defers_on():
    assert S.EMPTY_CUT_VERDICT == d.EMPTY_CUT_VERDICT
    assert S.EMPTY_CUT_VERDICT in S.DEFERRED_VERDICT_PREFIXES
    env = {"error": d.empty_cut(_glm(), CAP, tools=False)}
    assert d.defer_refusal(env).startswith(S.DEFERRED_VERDICT_PREFIXES)


# ---- sk_call_retry ---------------------------------------------------------------------
def _retry(monkeypatch, envs, stage, max_tokens=CAP):
    seen = []

    async def fake_sk(session, args, prompt, conv, max_tokens=None, model=None, **kw):
        seen.append(kw.get("tools"))
        return envs.pop(0), 1.0

    monkeypatch.setattr(d, "sk_call", fake_sk)
    monkeypatch.setattr(d, "engine_tokens", lambda: {})
    rec = {"calls": []}
    args = SimpleNamespace(max_tokens=4096)
    out = asyncio.run(d.sk_call_retry(None, args, rec, stage, "p", None, max_tokens=max_tokens))
    return out, rec, seen


def test_the_measured_revision_cut_comes_back_as_a_refusal_with_one_call(monkeypatch):
    out, rec, seen = _retry(monkeypatch, [_glm("Je")], "6-revise+0")
    assert seen == [False] and len(rec["calls"]) == 1      # not retried in place
    assert out["response"] == ""                           # nothing for a caller to parse
    assert out["error"].startswith(d.EMPTY_CUT_MARKER)
    assert rec["calls"][0]["error"] == out["error"]        # the record names it
    assert rec["calls"][0]["response_chars"] == 2          # and keeps what was measured
    assert rec["calls"][0]["served_model"] == "glm-5.3"


def test_a_tool_build_cut_is_named_on_its_single_completion(monkeypatch):
    out, _, seen = _retry(monkeypatch, [_glm("```", steps=[])], "2-build+0")
    assert seen == [True] and out["error"].startswith(d.EMPTY_CUT_MARKER)


def test_the_call_budget_defaults_to_the_args_one(monkeypatch):
    out, _, _ = _retry(monkeypatch, [_glm("Je", comp=4096)], "6-revise+0", max_tokens=None)
    assert out["error"].startswith(d.EMPTY_CUT_MARKER) and "4096/4096" in out["error"]


def test_an_answer_with_content_is_returned_untouched(monkeypatch):
    env = _glm("x" * 10070, steps=[], served_model="MiniMax-M3.1-Flash")
    out, rec, _ = _retry(monkeypatch, [env], "2-build+0")
    assert out is env and rec["calls"][0]["error"] is None


def test_the_served_identity_does_not_count_an_empty_cut_as_answered(monkeypatch):
    _, rec, _ = _retry(monkeypatch, [_glm("Je")], "6-revise+0")
    answered = [c for c in rec["calls"] if c.get("response_chars") and not c.get("error")]
    assert answered == []


def test_the_measured_zero_visible_build_is_retried_once_then_deferred(monkeypatch):
    """#29152: `2-build+16` and `2-build+16-retry`, both 32768 and 0 chars. The in-place
    retry is kept (one call, where a deferral re-runs the grain from stage 0); the second
    cut is named and becomes the deferral instead of `stage2-call-failed`."""
    out, rec, seen = _retry(monkeypatch, [_sk_empty(steps=[]), _sk_empty(steps=[])],
                            "2-build+16")
    assert seen == [True, True] and len(rec["calls"]) == 2
    assert rec["calls"][0]["error"] == SK_EMPTY             # the first is retried as before
    assert rec["calls"][1]["stage"] == "2-build+16-retry"
    assert rec["calls"][1]["error"] == out["error"]
    assert out["error"].startswith(d.EMPTY_CUT_MARKER) and "visible=0 chars" in out["error"]
    assert d.defer_refusal(out).startswith("deferred-by-empty-cut: ")


def test_a_zero_visible_retry_that_answers_is_the_answer(monkeypatch):
    good = _glm("x" * 10070, steps=[], served_model="MiniMax-M3.1-Flash")
    out, rec, _ = _retry(monkeypatch, [_sk_empty(steps=[]), good], "2-build+16")
    assert out is good and rec["calls"][1]["error"] is None


def test_an_empty_answer_under_the_cap_stays_a_call_failure(monkeypatch):
    """Not every empty answer is a cut: under the budget it keeps its old verdict."""
    out, _, _ = _retry(monkeypatch, [_sk_empty(steps=[], comp=900),
                                     _sk_empty(steps=[], comp=900)], "2-build+16")
    assert out["error"] == SK_EMPTY and d.defer_refusal(out) == ""


# ---- every verdict site ----------------------------------------------------------------
def test_every_verdict_that_names_call_failure_reads_the_refusals_first():
    """The structural pin of the endpoint-unreachable tests, repeated here because this
    class rides the same wire: no `…["verdict"]` naming `call_failure(` without
    `defer_refusal(` in front."""
    src = (HERE / "nb_coder_driver.py").read_text(encoding="utf-8")
    rows = []
    for node in ast.walk(ast.parse(src)):
        if not isinstance(node, ast.Assign):
            continue
        for tgt in node.targets:
            sl = tgt.slice if isinstance(tgt, ast.Subscript) else None
            if isinstance(sl, ast.Constant) and sl.value == "verdict":
                seg = ast.get_source_segment(src, node.value) or ""
                if "call_failure(" in seg:
                    rows.append((node.lineno, "defer_refusal(" in seg))
    assert len(rows) >= 6
    assert all(ok for _, ok in rows), [ln for ln, ok in rows if not ok]


def _cut_env():
    return {"response": "", "conversation_id": "cx",
            "error": d.empty_cut(_glm("```", steps=[]), CAP, tools=True)}


def test_a_cut_build_defers_bare_neither_bisected_nor_repaired(monkeypatch):
    """The measured build (#29108, o74b and o81b): `2-build+0` answered '```', which the
    truncation test let through to a format repair, cut the same way, then
    `stage2-unparsed:0`. Now one call, and the verdict is the deferral."""
    plan_cells = [{"idx": i, "cell_type": "code", "titre": f"c{i}"} for i in range(8)]
    calls = []

    async def fake(session, args, rec, stage, prompt, conv, max_tokens=None):
        calls.append(stage)
        return _cut_env()

    monkeypatch.setattr(d, "sk_call_retry", fake)
    rec: dict = {}
    assert asyncio.run(d.create_segments(None, None, rec, None, plan_cells, 8, "")) == {}
    assert calls == ["2-build+0"]
    assert rec["verdict"].startswith("deferred-by-empty-cut: ")
    assert "served=glm-5.3" in rec["verdict"]
    assert "bisected" not in rec and "format_repairs" not in rec


def test_a_cut_format_repair_hands_the_refusal_back(monkeypatch):
    async def fake(session, args, rec, stage, prompt, conv, max_tokens=None):
        return _cut_env()

    monkeypatch.setattr(d, "sk_call_retry", fake)
    env = {"response": "```json\nceci n'est pas du JSON\n```", "conversation_id": "cx"}
    obj, out = asyncio.run(d.parse_or_repair(None, None, {}, "2-build+0", env, "cx"))
    assert obj is None and out is not env
    assert d.defer_refusal(out).startswith("deferred-by-empty-cut: ")


FINDINGS = [{"cell": 0, "severity": "major", "detail": "précision"}]


def _built(tmp_path: Path) -> Path:
    p = tmp_path / "built.ipynb"
    p.write_text(json.dumps({"nbformat": 4, "nbformat_minor": 5,
                             "metadata": {"kernelspec": {"name": "python3"}}, "cells": [
        {"cell_type": "code", "metadata": {}, "execution_count": 1,
         "source": ["print(1 - 0.5)"], "outputs": []}]}), encoding="utf-8")
    return p


def test_a_cut_revision_round_defers_the_run_and_keeps_the_reject(monkeypatch, tmp_path):
    """The measured revisions (#29114, #29175, #29188): the round was recorded `unparsed`
    and the run kept the reject it never answered. Now the run's verdict is the deferral
    and the reject is kept for a --revise-from resume; no kernel, gate or verifier paid."""
    built = _built(tmp_path)
    before = built.read_bytes()
    calls = []

    @contextlib.asynccontextmanager
    async def fake_sessions(out_dir):
        yield "SK", "PM"

    async def fake_sk(sk, args, rec, stage, prompt, conv, max_tokens=None, model=None):
        calls.append(stage)
        return {"response": "", "conversation_id": "cx",
                "error": d.empty_cut(_glm("Ré"), CAP, tools=False)}

    def never(*a, **k):
        raise AssertionError("a refused round pays no kernel, no gate and no verifier")

    monkeypatch.setattr(d, "mcp_sessions", fake_sessions)
    monkeypatch.setattr(d, "sk_call_retry", fake_sk)
    monkeypatch.setattr(d, "start_kernel", never)
    monkeypatch.setattr(d, "run_gates", never)
    monkeypatch.setattr(d, "stage4_verify", never)
    rec = {"verdict": "verify-reject", "calls": [], "stages": {}, "conversation_id": "c-build",
           "verify": {"verdict": "reject", "findings": list(FINDINGS)}}
    args = SimpleNamespace(revise_rounds=2, max_stage=4, from_spec=True, repair_rounds=0)
    asyncio.run(d.revise_loop(
        args, rec, issue={"title": "T", "body": "B"}, src_nb=tmp_path / "twin.ipynb",
        built_path=built, kname="python3", exec_dir=tmp_path, conventions="",
        create_mode=True, wt_path=tmp_path, out_dir=tmp_path))
    assert calls == ["6-revise+0"]                          # no format repair either
    assert rec["verdict"].startswith("deferred-by-empty-cut: ")
    assert rec["last_content_verdict"] == "verify-reject"
    assert rec["revisions"][0]["result"].startswith("call-failed: empty cut")
    assert built.read_bytes() == before


# ---- scheduler ------------------------------------------------------------------------
def _sched(tmp_path, verdict, clock):
    q = tmp_path / "queue.jsonl"
    q.write_text(json.dumps({"issue": 1, "notebook": "Dir/N1.ipynb"}) + "\n", encoding="utf-8")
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
    path = sched.journal_path
    rows = [json.loads(l) for l in path.read_text(encoding="utf-8").splitlines() if l.strip()]
    return [r for r in rows if r["kind"] == kind]


CUT_VERDICT = ("deferred-by-empty-cut: completion_tokens=32768/32768, visible=2 chars, "
               "served=glm-5.3")


def test_the_hourly_floor_is_attached_to_it_only():
    assert S.empty_cut_wait(CUT_VERDICT) == S.EMPTY_CUT_WAIT_S >= 3600
    assert S.empty_cut_wait("deferred-by-endpoint-unreachable: x") is None
    assert S.empty_cut_wait("stage2-unparsed:0") is None
    assert S.provider_wall_wait(CUT_VERDICT, 1000.0) is None


def test_an_empty_cut_grain_waits_the_hour_and_is_never_released(tmp_path):
    clock = {"t": 1000.0}
    sched = _sched(tmp_path, CUT_VERDICT, clock)
    released = []
    sched._release_claim = lambda *a, **k: released.append(a)
    sched.tick()
    clock["t"] += 10
    sched.tick()
    g = sched.state["grains"]["#1:Dir/N1.ipynb"]
    ramp = sched.state["ramp"]
    assert g["status"] == "deferred" and g["attempts"] == 1
    assert g["not_before"] == 1010.0 + max(sched.args.backoff_s, S.EMPTY_CUT_WAIT_S)
    assert ramp["failed"] == 0 and ramp.get("content_failed", 0) == 0
    clock["t"] = g["not_before"] - 1
    assert sched.tick()["launched"] == 0                         # the floor holds
    clock["t"] = g["not_before"] + 1
    assert sched.tick()["launched"] == 1
    assert released == [] and not _journal(sched, "claim-released")
    assert not _journal(sched, "failed")


def test_an_outlasting_empty_cut_ends_attempts_exhausted_never_released(tmp_path):
    clock = {"t": 1000.0}
    sched = _sched(tmp_path, CUT_VERDICT, clock)
    sched.args.max_attempts = 2
    released = []
    sched._release_claim = lambda *a, **k: released.append(a)
    sched.tick()
    clock["t"] += 10
    sched.tick()
    for _ in range(3):
        g = sched.state["grains"]["#1:Dir/N1.ipynb"]
        clock["t"] = max(clock["t"], (g.get("not_before") or 0)) + 1
        sched.tick()
    g = sched.state["grains"]["#1:Dir/N1.ipynb"]
    assert g["status"] == "failed" and g["attempts"] == 2
    assert released == [] and not _journal(sched, "failed")
    assert _journal(sched, "attempts-exhausted")


def test_the_control_the_old_verdict_does_release(tmp_path):
    """Proves the recorder is live: what the cut used to be named reaches the release."""
    clock = {"t": 1000.0}
    sched = _sched(tmp_path, "stage2-unparsed:0", clock)
    released = []
    sched._release_claim = lambda *a, **k: released.append(a)
    sched.tick()
    clock["t"] += 10
    sched.tick()
    assert sched.state["grains"]["#1:Dir/N1.ipynb"]["status"] == "failed"
    assert released and _journal(sched, "failed")
