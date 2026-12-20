#!/usr/bin/env python3
# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# NEW in this tree (16/12): the failure class it pins (a build tranche that reasons to
# BUILD_MAX_TOKENS and writes nothing, then pays a fresh retry that meets the same cap) was
# measured on ai-01:vllm, CoursIA#32375, 4th pass (conveyor-20261203-reprise). This tree is
# the source of truth; the vllm copy of the sibling tests stays frozen at
# 7a09e1caec22441d9402ab25a222206c8905bfe1 — never re-copy it over this tree.
# -----------------------------------------------------------------------------
"""Offline tests for bisecting a build TRANCHE that came back EMPTY AT THE CAP.

Measured 16/12 on ai-01:vllm (conveyor-20261203-reprise, CoursIA#32375, 4th pass, run
record issue-32375-65e26ad8): tranche `2-build+8` returned `empty model response —
agent.invoke produced no output` after 419.8 s, completion_tokens 32768 = BUILD_MAX_TOKENS,
0 visible char; the one fresh retry (`2-build+8-retry`, same tranche, same prompt plus the
RETRY_NOTE) ran 877.2 s, 65 919 completion tokens over its tool rounds, 0 char, and the
grain died `stage2-call-failed: empty model response — agent.invoke produced no output:8`.
Three of four passes ended so (about 2 h of engine, nothing delivered). Raising the cap is
not a cure (it would meet the request timeout): the tranche is bisected instead, and the
fresh retry of the same prompt at the same cap is not spent.

Same contract for the two other bisect causes: test_nb_coder_create.py."""
import asyncio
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

CAP = d.BUILD_MAX_TOKENS
EMPTY_ERR = "empty model response — agent.invoke produced no output"


def _empty_at(comp, **extra):
    """The measured envelope of `2-build+8`: sk-agent's own empty-output error, usage at
    32768 = BUILD_MAX_TOKENS, 0 visible char (no `steps`: the error path returns before
    setting them)."""
    env = {"response": "", "conversation_id": "cx", "error": EMPTY_ERR,
           "usage": {"prompt_tokens": 85662, "completion_tokens": comp},
           "model_used": "qwen3.6-35b-a3b-nbcoder", "agent_used": "notebook-coder"}
    env.update(extra)
    return env


def _cells(cells):
    return {"response": "```json\n" + json.dumps({"cells": [
        {"idx": c["idx"], "cell_type": c["cell_type"], "source": f"s{c['idx']}"}
        for c in cells]}) + "\n```", "conversation_id": "cx"}


PLAN = [{"idx": i, "cell_type": "markdown", "titre": f"c{i}"} for i in range(16)]


def _args():
    return SimpleNamespace(agent="notebook-coder", timeout=600, max_tokens=4096,
                           coder_model=None)


def _script_sk(monkeypatch, envs, seen):
    """Drive the REAL sk_call_retry (and create_segments) with a scripted model."""
    monkeypatch.setattr(d, "engine_tokens", lambda: {})

    async def fake_sk(session, args, prompt, conv, max_tokens=None, model=None, **kw):
        seen.append({"prompt": prompt, "max_tokens": max_tokens, **kw})
        return dict(envs.pop(0)), 1.0

    monkeypatch.setattr(d, "sk_call", fake_sk)


# ---- the predicate ---------------------------------------------------------------------
def test_the_predicate_reads_sk_agents_error_and_the_usage_only():
    assert d.empty_at_cap(_empty_at(CAP), CAP)
    assert d.empty_at_cap(_empty_at(CAP + 1), CAP)                  # summed usage >= cap
    assert not d.empty_at_cap(_empty_at(CAP - 1), CAP)
    assert not d.empty_at_cap(_empty_at(CAP), None)                 # no budget, no reading
    assert not d.empty_at_cap(_empty_at(CAP), 0)
    assert not d.empty_at_cap(_empty_at(CAP, usage=None), CAP)      # no usage, no reading
    assert not d.empty_at_cap({"response": "", "usage": {"completion_tokens": CAP}}, CAP)
    assert not d.empty_at_cap({"error": "APITimeoutError: x", "response": "",
                               "usage": {"completion_tokens": CAP}}, CAP)


def test_the_predicate_reads_the_answer_itself_not_only_the_error_wording():
    """Review 6376414103 (P3): the error says `produced no output`, and the predicate reads the
    answer. An envelope that carries text (or a non-text `response`) with that error and a usage
    at the cap is NOT read as empty: its retry is kept and its text is not dropped."""
    assert d.empty_at_cap(_empty_at(CAP, response=""), CAP)
    assert d.empty_at_cap(_empty_at(CAP, response=" \n\t"), CAP)            # blank = empty
    assert d.empty_at_cap(_empty_at(CAP, response=None), CAP)               # absent = empty
    assert not d.empty_at_cap(_empty_at(CAP, response='```json\n{"cells": []}\n```'), CAP)
    assert not d.empty_at_cap(_empty_at(CAP, response=[{"type": "text", "text": "x"}]), CAP)


def test_a_token_count_that_is_not_a_number_is_never_read_as_at_the_cap():
    """Review 6376414103 (P3): a serialised, boolean, null or listed count is dropped by
    `usage_fields` — the predicate says False, without exception; the retry is kept."""
    for not_a_number in ("32768", True, None, [CAP]):
        assert d.empty_at_cap(_empty_at(not_a_number), CAP) is False, not_a_number
    assert d.empty_at_cap(_empty_at(3.5), CAP) is False                    # a number, under the cap
    assert d.empty_at_cap(_empty_at(float(CAP)), CAP) is True              # 32768.0 = 32768


def test_the_exhausted_loop_variant_is_not_read_as_at_the_cap():
    """`error_code` auto_invoke_exhausted names its own rounds: the usage is a sum over a
    full auto-invoke loop, not a completion cut at the cap — that one keeps its retry."""
    env = _empty_at(CAP, error_code="auto_invoke_exhausted",
                    error="empty model response — 128 tool rounds exhausted the auto-invoke "
                          "limit, the final call without tools produced no output")
    assert d.empty_at_cap(env, CAP) is False


def test_an_empty_cut_error_is_not_read_as_at_the_cap():
    """The empty cut is a rerouted call, deferred and never bisected: its error text is not
    sk-agent's empty-output error, whatever the usage says."""
    env = {"response": "", "conversation_id": "cx",
           "error": "empty cut at max_tokens: completion_tokens=32768/32768, visible=2 chars, "
                    "served=glm-5.3",
           "usage": {"prompt_tokens": 50939, "completion_tokens": CAP}}
    assert d.empty_at_cap(env, CAP) is False


# ---- a: empty at the cap bisects ------------------------------------------------
def test_an_empty_answer_at_the_cap_bisects_the_tranche_without_a_retry(monkeypatch):
    """The measured failure: `2-build+8` empty at 32768. No `-retry` call is spent; the two
    halves are asked and the cause is recorded as `capped`."""
    seen = []
    _script_sk(monkeypatch, [_cells(PLAN[:8]), _empty_at(CAP),
                             _cells(PLAN[8:12]), _cells(PLAN[12:16])], seen)
    rec = {"calls": []}
    out = asyncio.run(d.create_segments(None, _args(), rec, None, PLAN, 16, ""))
    assert [c["idx"] for c in out["cells"]] == list(range(16))
    assert [c["stage"] for c in rec["calls"]] == ["2-build+0", "2-build+8",
                                                  "2-build+8+h0", "2-build+8+h1"]
    assert rec["bisected"] == [8] and rec["bisect_cause"] == {"8": "capped"}
    assert "verdict" not in rec
    # every build call kept the build cap (halving the tranche, never the cap)
    assert [s["max_tokens"] for s in seen] == [CAP] * 4


# ---- b: under the cap is unchanged ------------------------------------------------
def test_an_empty_answer_under_the_cap_keeps_its_fresh_retry_and_never_bisects(monkeypatch):
    seen = []
    _script_sk(monkeypatch, [_cells(PLAN[:8]), _empty_at(CAP - 1),
                             _cells(PLAN[8:16])], seen)
    rec = {"calls": []}
    out = asyncio.run(d.create_segments(None, _args(), rec, None, PLAN, 16, ""))
    assert [c["idx"] for c in out["cells"]] == list(range(16))
    assert [c["stage"] for c in rec["calls"]] == ["2-build+0", "2-build+8", "2-build+8-retry"]
    assert d.RETRY_NOTE in seen[2]["prompt"]            # the retry asked for shorter reasoning
    assert "bisected" not in rec and "verdict" not in rec


def test_an_empty_answer_under_the_cap_that_stays_empty_keeps_its_old_verdict(monkeypatch):
    seen = []
    _script_sk(monkeypatch, [_cells(PLAN[:8]), _empty_at(CAP - 1), _empty_at(CAP - 1)], seen)
    rec = {"calls": []}
    out = asyncio.run(d.create_segments(None, _args(), rec, None, PLAN, 16, ""))
    assert out == {}
    assert [c["stage"] for c in rec["calls"]] == ["2-build+0", "2-build+8", "2-build+8-retry"]
    assert rec["verdict"] == f"stage2-call-failed: {EMPTY_ERR}:8"
    assert "bisected" not in rec


# ---- c: the two existing causes are unchanged -----------------------------------------
CUT = {"response": '```json\n{"cells":[{"idx":0,"source": "// coupé mid-vo',
       "conversation_id": "cx",
       "usage": {"prompt_tokens": 60000, "completion_tokens": CAP}}
TIMEOUT = {"response": "", "error": "APITimeoutError('Request timed out.')",
           "conversation_id": "cx"}


def _fake_retry(monkeypatch, first, calls):
    async def fake(session, args, rec, stage, prompt, conv, max_tokens=None, **kw):
        calls.append(stage)
        if stage == "2-build+0":
            return dict(first)
        return _cells(PLAN[:4] if stage.endswith("h0") else PLAN[4:8])

    monkeypatch.setattr(d, "sk_call_retry", fake)


def test_a_cut_tranche_is_still_bisected_as_truncated_whatever_its_usage(monkeypatch):
    calls = []
    _fake_retry(monkeypatch, CUT, calls)
    rec = {}
    out = asyncio.run(d.create_segments(None, None, rec, None, PLAN[:8], 8, ""))
    assert [c["idx"] for c in out["cells"]] == list(range(8))
    assert calls == ["2-build+0", "2-build+0+h0", "2-build+0+h1"]
    assert rec["bisected"] == [0] and rec["bisect_cause"] == {"0": "truncated"}


def test_a_timed_out_tranche_is_still_bisected_as_timeout(monkeypatch):
    calls = []
    _fake_retry(monkeypatch, TIMEOUT, calls)
    rec = {}
    out = asyncio.run(d.create_segments(None, None, rec, None, PLAN[:8], 8, ""))
    assert [c["idx"] for c in out["cells"]] == list(range(8))
    assert calls == ["2-build+0", "2-build+0+h0", "2-build+0+h1"]
    assert rec["bisected"] == [0] and rec["bisect_cause"] == {"0": "timeout"}


def test_a_retry_that_meets_the_cap_is_bisected_as_capped(monkeypatch):
    """The cause is read on the answer at hand: the first answer was under the cap, so its
    retry was spent; the retry came back AT the cap — a smaller tranche is the cure."""
    seen = []
    _script_sk(monkeypatch, [_cells(PLAN[:8]), _empty_at(CAP - 1), _empty_at(CAP),
                             _cells(PLAN[8:12]), _cells(PLAN[12:16])], seen)
    rec = {"calls": []}
    out = asyncio.run(d.create_segments(None, _args(), rec, None, PLAN, 16, ""))
    assert [c["idx"] for c in out["cells"]] == list(range(16))
    assert [c["stage"] for c in rec["calls"]] == ["2-build+0", "2-build+8",
                                                  "2-build+8-retry", "2-build+8+h0",
                                                  "2-build+8+h1"]
    assert rec["bisected"] == [8] and rec["bisect_cause"] == {"8": "capped"}


# ---- d: the fresh retry is not spent on a tranche at the cap --------------------------
def _retry(monkeypatch, envs, stage, max_tokens=CAP):
    seen = []
    monkeypatch.setattr(d, "engine_tokens", lambda: {})

    async def fake_sk(session, args, prompt, conv, max_tokens=None, model=None, **kw):
        seen.append({"prompt": prompt, "tools": kw.get("tools")})
        return dict(envs.pop(0)), 1.0

    monkeypatch.setattr(d, "sk_call", fake_sk)
    rec = {"calls": []}
    args = SimpleNamespace(max_tokens=4096)
    out = asyncio.run(d.sk_call_retry(None, args, rec, stage, "P", None, max_tokens=max_tokens))
    return out, rec, seen


def test_a_tranche_empty_at_the_cap_spends_one_call_and_returns_the_cap_error(monkeypatch):
    out, rec, seen = _retry(monkeypatch, [_empty_at(CAP), {"response": "ok"}], "2-build+8")
    assert len(seen) == 1 and seen[0]["prompt"] == "P"        # no RETRY_NOTE, no 2nd call
    assert out["error"] == EMPTY_ERR and out["usage"]["completion_tokens"] == CAP
    assert [c["stage"] for c in rec["calls"]] == ["2-build+8"]
    assert d.empty_at_cap(out, CAP) and not d.call_timed_out(out) and not d.gate_refusal(out)


def test_a_bisected_half_empty_at_the_cap_spends_one_call_too(monkeypatch):
    out, rec, seen = _retry(monkeypatch, [_empty_at(CAP), {"response": "ok"}], "2-build+8+h0")
    assert len(seen) == 1 and [c["stage"] for c in rec["calls"]] == ["2-build+8+h0"]
    assert out["error"] == EMPTY_ERR


def test_an_error_envelope_that_carries_text_keeps_its_fresh_retry(monkeypatch):
    """Review 6376414103 (P3): the wording of the error is not enough. An envelope that carries
    text is not read as empty at the cap: its one fresh retry is spent as before."""
    env = _empty_at(CAP, response='```json\n{"cells": []}\n```')
    out, rec, seen = _retry(monkeypatch, [env, {"response": "ok"}], "2-build+8")
    assert len(seen) == 2 and out == {"response": "ok"}
    assert seen[1]["prompt"].endswith(d.RETRY_NOTE)
    assert [c["stage"] for c in rec["calls"]] == ["2-build+8", "2-build+8-retry"]


def test_a_tranche_whose_error_envelope_carries_text_is_not_bisected(monkeypatch):
    """Same reading on the build path: no bisect, the retry is asked, the grain goes on."""
    seen = []
    _script_sk(monkeypatch, [_cells(PLAN[:8]), _empty_at(CAP, response="un texte"),
                             _cells(PLAN[8:16])], seen)
    rec = {"calls": []}
    out = asyncio.run(d.create_segments(None, _args(), rec, None, PLAN, 16, ""))
    assert [c["idx"] for c in out["cells"]] == list(range(16))
    assert [c["stage"] for c in rec["calls"]] == ["2-build+0", "2-build+8", "2-build+8-retry"]
    assert "bisected" not in rec and "verdict" not in rec


@pytest.mark.parametrize("stage", ["2-build", "2-build+8+repair", "2-build+8+recover",
                                   "2-build+8-format", "2-build+8+h0+recover", "1-plan",
                                   "6-revise+0"])
def test_every_other_stage_keeps_its_fresh_retry_at_the_cap(monkeypatch, stage):
    out, rec, seen = _retry(monkeypatch, [_empty_at(CAP), {"response": "ok"}], stage)
    assert len(seen) == 2 and out == {"response": "ok"}
    assert seen[1]["prompt"].endswith(d.RETRY_NOTE) and d.RETRY_NOTE not in seen[0]["prompt"]
    assert [c["stage"] for c in rec["calls"]] == [stage, f"{stage}-retry"]


def test_the_exhausted_loop_variant_keeps_its_fresh_retry_on_a_tranche(monkeypatch):
    env = _empty_at(CAP, error_code="auto_invoke_exhausted",
                    error="empty model response — 128 tool rounds exhausted the auto-invoke "
                          "limit, the final call without tools produced no output")
    out, rec, seen = _retry(monkeypatch, [env, {"response": "ok"}], "2-build+8")
    assert len(seen) == 2 and out == {"response": "ok"}
    assert [c["stage"] for c in rec["calls"]] == ["2-build+8", "2-build+8-retry"]


# ---- e: a ONE-CELL tranche is never bisected — the noted retry is its cure -------------
# Review 6422478474 P2 (po-2024) / 6427171421 P2 (owner): len(seg) == 1 gave halves
# [[seg[0]], []], so the only half asked was the tranche itself — same prompt, same
# conversation, same cap — and the fresh retry with RETRY_NOTE was skipped. Scope measured
# by the review: the last tranche whenever n ≡ 1 (mod 8), and a one-cell half of a two-cell
# tranche. The remedy: len(seg) == 1 -> no bisect (no smaller tranche exists); the fresh
# retry with the note — a DIFFERENT prompt — is the cure.
def test_a_one_cell_tranche_empty_at_the_cap_takes_the_noted_retry_never_a_same_prompt_reask(monkeypatch):
    seen = []
    one = PLAN[:1]
    _script_sk(monkeypatch, [_empty_at(CAP), _cells(one)], seen)
    rec = {"calls": []}
    out = asyncio.run(d.create_segments(None, _args(), rec, None, one, 1, ""))
    assert [c["idx"] for c in out["cells"]] == [0]
    assert [c["stage"] for c in rec["calls"]] == ["2-build+0", "2-build+0-retry"]
    assert d.RETRY_NOTE in seen[1]["prompt"] and d.RETRY_NOTE not in seen[0]["prompt"]
    assert [s["max_tokens"] for s in seen] == [CAP, CAP]
    assert "bisected" not in rec and "verdict" not in rec


def test_the_last_tranche_when_n_is_one_mod_eight_takes_the_noted_retry(monkeypatch):
    """n = 9: tranches of 8 then 1 (`2-build+8`). The one-cell tranche is retried with the
    note, never re-asked identically as `+h0`."""
    seen = []
    plan9 = [{"idx": i, "cell_type": "markdown", "titre": f"c{i}"} for i in range(9)]
    _script_sk(monkeypatch, [_cells(plan9[:8]), _empty_at(CAP), _cells(plan9[8:])], seen)
    rec = {"calls": []}
    out = asyncio.run(d.create_segments(None, _args(), rec, None, plan9, 9, ""))
    assert [c["idx"] for c in out["cells"]] == list(range(9))
    assert [c["stage"] for c in rec["calls"]] == ["2-build+0", "2-build+8", "2-build+8-retry"]
    assert d.RETRY_NOTE in seen[2]["prompt"]
    assert "bisected" not in rec and "verdict" not in rec


def test_a_one_cell_tranche_still_empty_at_the_cap_fails_named_without_bisect(monkeypatch):
    seen = []
    one = PLAN[:1]
    _script_sk(monkeypatch, [_empty_at(CAP), _empty_at(CAP)], seen)
    rec = {"calls": []}
    out = asyncio.run(d.create_segments(None, _args(), rec, None, one, 1, ""))
    assert out == {}
    assert [c["stage"] for c in rec["calls"]] == ["2-build+0", "2-build+0-retry"]
    assert rec["verdict"] == f"stage2-call-failed: {EMPTY_ERR}:0"
    assert "bisected" not in rec


def test_a_one_cell_half_of_a_two_cell_tranche_takes_the_noted_retry_too(monkeypatch):
    """A tranche of 2 bisected into two one-cell halves: a half empty at the cap cannot be
    halved again — the noted retry is its cure (the prompt gains the note)."""
    seen = []
    two = PLAN[:2]
    _script_sk(monkeypatch, [_empty_at(CAP), _empty_at(CAP), _cells(two[:1]),
                             _cells(two[1:])], seen)
    rec = {"calls": []}
    out = asyncio.run(d.create_segments(None, _args(), rec, None, two, 2, ""))
    assert [c["idx"] for c in out["cells"]] == [0, 1]
    assert [c["stage"] for c in rec["calls"]] == ["2-build+0", "2-build+0+h0",
                                                  "2-build+0+h0-retry", "2-build+0+h1"]
    assert d.RETRY_NOTE in seen[2]["prompt"] and d.RETRY_NOTE not in seen[1]["prompt"]
    assert rec["bisected"] == [0] and rec["bisect_cause"] == {"0": "capped"}
    assert "verdict" not in rec


# ---- one bisect, never two -------------------------------------------------------------
def test_a_half_that_answers_empty_at_the_cap_fails_named_without_a_second_bisect(monkeypatch):
    seen = []
    _script_sk(monkeypatch, [_cells(PLAN[:8]), _empty_at(CAP), _empty_at(CAP)], seen)
    rec = {"calls": []}
    out = asyncio.run(d.create_segments(None, _args(), rec, None, PLAN, 16, ""))
    assert out == {}
    assert [c["stage"] for c in rec["calls"]] == ["2-build+0", "2-build+8", "2-build+8+h0"]
    assert rec["verdict"] == f"stage2-call-failed: {EMPTY_ERR}:8+h0"
    # Review 6422478474 P3 / 6427171421 P3: a grain that dies in the bisect still records
    # that it was bisected, and why.
    assert rec["bisected"] == [8] and rec["bisect_cause"] == {"8": "capped"}
    assert rec["stage2_raw_tail"] == ""


def test_a_grain_that_dies_in_the_bisect_records_the_cause_whatever_it_is(monkeypatch):
    """Review 6427171421 P3: the bookkeeping is written when the bisect is entered, not
    after the halves come back — a half that fails keeps the cause."""
    seen = []
    _script_sk(monkeypatch, [CUT, TIMEOUT], seen)
    rec = {"calls": []}
    out = asyncio.run(d.create_segments(None, _args(), rec, None, PLAN[:8], 8, ""))
    assert out == {}
    assert [c["stage"] for c in rec["calls"]] == ["2-build+0", "2-build+0+h0"]
    assert rec["verdict"] == "stage2-timeout:0+h0"
    assert rec["bisected"] == [0] and rec["bisect_cause"] == {"0": "truncated"}




# ---- e: ONE thinking-off attempt after the thinking cures --------------------------------
# 17/12 (ai-01:vllm, conveyor-20261203-reprise, 8 launches / 0 delivered): the half met the
# cap again (CoursIA#32531 `2-build+16+h0`, 575.6 s, 0 char) and nine of fourteen revision
# calls came back empty at REVISE_MAX_TOKENS (CoursIA#32595, a built notebook lost to three
# gates). After the thinking cures, ONE attempt on the same prompt with the thinking off.
NOTHINK = "swift-1.5-27b-no-thinking"


def _retry_with(monkeypatch, envs, stage, max_tokens=CAP, declared=NOTHINK):
    seen = []
    monkeypatch.setattr(d, "engine_tokens", lambda: {})

    async def fake_sk(session, args, prompt, conv, max_tokens=None, model=None, **kw):
        seen.append({"prompt": prompt, "model": model, "conv": conv})
        return dict(envs.pop(0)), 1.0

    monkeypatch.setattr(d, "sk_call", fake_sk)
    rec = {"calls": []}
    args = SimpleNamespace(max_tokens=4096, nothink_model=declared)
    out = asyncio.run(d.sk_call_retry(None, args, rec, stage, "P", "cv", max_tokens=max_tokens))
    return out, rec, seen


def test_a_half_empty_at_the_cap_gets_one_thinking_off_attempt_that_answers(monkeypatch):
    out, rec, seen = _retry_with(monkeypatch, [_empty_at(CAP), {"response": "ok"}],
                                 "2-build+8+h0")
    assert out == {"response": "ok"}
    assert [c["stage"] for c in rec["calls"]] == ["2-build+8+h0", "2-build+8+h0-nothink"]
    assert seen[0]["model"] is None and seen[1]["model"] == NOTHINK
    assert seen[1]["prompt"] == "P"            # the same prompt, no RETRY_NOTE
    assert seen[1]["conv"] == "cv"             # same conversation: the earlier tranches stay


def test_another_stage_takes_the_attempt_only_after_its_fresh_retry(monkeypatch):
    cap = 12288
    out, rec, seen = _retry_with(monkeypatch, [_empty_at(cap), _empty_at(cap), {"response": "ok"}],
                                 "6-revise+0", max_tokens=cap)
    assert out == {"response": "ok"}
    assert [c["stage"] for c in rec["calls"]] == ["6-revise+0", "6-revise+0-retry",
                                                  "6-revise+0-nothink"]
    assert seen[1]["prompt"].endswith(d.RETRY_NOTE) and seen[1]["model"] is None
    assert seen[2]["model"] == NOTHINK and d.RETRY_NOTE not in seen[2]["prompt"]


def test_an_empty_answer_under_the_cap_never_takes_the_attempt(monkeypatch):
    out, rec, seen = _retry_with(monkeypatch, [_empty_at(100), _empty_at(100)], "6-revise+0")
    assert len(seen) == 2 and out["error"] == EMPTY_ERR      # the retry, then the verdict
    assert [c["stage"] for c in rec["calls"]] == ["6-revise+0", "6-revise+0-retry"]


def test_no_declared_model_no_attempt_and_nothing_changes(monkeypatch):
    out, rec, seen = _retry_with(monkeypatch, [_empty_at(CAP), {"response": "ok"}],
                                 "2-build+8+h0", declared="")
    assert len(seen) == 1 and out["error"] == EMPTY_ERR and seen[0]["model"] is None
    assert [c["stage"] for c in rec["calls"]] == ["2-build+8+h0"]


def test_the_attempt_is_spent_once_and_an_empty_one_keeps_the_honest_verdict(monkeypatch):
    seen = []
    monkeypatch.setattr(d, "engine_tokens", lambda: {})

    async def fake_sk(session, args, prompt, conv, max_tokens=None, model=None, **kw):
        seen.append(model)
        return dict(envs.pop(0)), 1.0

    monkeypatch.setattr(d, "sk_call", fake_sk)
    envs = [_cells(PLAN[:8]), _empty_at(CAP), _empty_at(CAP),          # tranche, its half
            _empty_at(40)]                                            # the attempt: empty
    rec = {"calls": []}
    args = SimpleNamespace(agent="notebook-coder", timeout=600, max_tokens=4096,
                           coder_model=None, nothink_model=NOTHINK)
    out = asyncio.run(d.create_segments(None, args, rec, None, PLAN, 16, ""))
    assert out == {} and seen == [None, None, None, NOTHINK]     # tranche 0, +8, +8+h0, attempt
    assert [c["stage"] for c in rec["calls"]] == [
        "2-build+0", "2-build+8", "2-build+8+h0", "2-build+8+h0-nothink"]
    assert rec["verdict"] == f"stage2-call-failed: {EMPTY_ERR}:8+h0"
    assert rec["bisected"] == [8] and rec["bisect_cause"] == {"8": "capped"}


def test_on_the_build_path_the_whole_tranche_keeps_its_bisect_first(monkeypatch):
    """Tranche `+8` empty at the cap -> bisected (the caller's cure, unchanged); the half
    `+h0` empty at the cap -> the thinking-off attempt answers it; `+h1` answers with the
    thinking on. Sixteen cells, the grain lives."""
    seen = []
    monkeypatch.setattr(d, "engine_tokens", lambda: {})

    async def fake_sk(session, args, prompt, conv, max_tokens=None, model=None, **kw):
        seen.append(model)
        return dict(envs.pop(0)), 1.0

    monkeypatch.setattr(d, "sk_call", fake_sk)
    envs = [_cells(PLAN[:8]), _empty_at(CAP), _empty_at(CAP),
            _cells(PLAN[8:12]), _cells(PLAN[12:16])]
    rec = {"calls": []}
    args = SimpleNamespace(agent="notebook-coder", timeout=600, max_tokens=4096,
                           coder_model=None, nothink_model=NOTHINK)
    out = asyncio.run(d.create_segments(None, args, rec, None, PLAN, 16, ""))
    assert [c["idx"] for c in out["cells"]] == list(range(16))
    assert seen == [None, None, None, NOTHINK, None]
    assert [c["stage"] for c in rec["calls"]] == [
        "2-build+0", "2-build+8", "2-build+8+h0", "2-build+8+h0-nothink", "2-build+8+h1"]
    assert rec["bisected"] == [8] and "verdict" not in rec


# ---- f: a WHOLE tranche keeps its bisect, the attempt never replaces its envelope --------
# Review 6422485994 P2 / 6427171479 P2: the attempt was taken as soon as `attempt` was
# true, i.e. also on a WHOLE tranche whose fresh retry came back at the cap. It then handed
# back its OWN envelope: empty under the cap, `why_bisect` read no cause — no bisect, the
# grain died `stage2-call-failed…:0` where the same input bisects without --nothink-model.
def _models_sk(monkeypatch, envs, seen):
    """The scripted model, recording the model entry of every call."""
    monkeypatch.setattr(d, "engine_tokens", lambda: {})

    async def fake_sk(session, args, prompt, conv, max_tokens=None, model=None, **kw):
        seen.append(model)
        return dict(envs.pop(0)), 1.0

    monkeypatch.setattr(d, "sk_call", fake_sk)


def _nothink_args():
    return SimpleNamespace(agent="notebook-coder", timeout=600, max_tokens=4096,
                           coder_model=None, nothink_model=NOTHINK)


def test_a_whole_tranche_whose_retry_meets_the_cap_is_bisected_never_replaced_by_the_attempt(
        monkeypatch):
    """First answer empty UNDER the cap (its fresh retry is spent), retry empty AT the cap:
    the caller reads that capped envelope and bisects. No thinking-off call is spent on a
    whole tranche."""
    seen = []
    _models_sk(monkeypatch, [_empty_at(CAP - 1), _empty_at(CAP),
                             _cells(PLAN[:4]), _cells(PLAN[4:8])], seen)
    rec = {"calls": []}
    out = asyncio.run(d.create_segments(None, _nothink_args(), rec, None, PLAN[:8], 8, ""))
    assert [c["idx"] for c in out["cells"]] == list(range(8))
    assert [c["stage"] for c in rec["calls"]] == ["2-build+0", "2-build+0-retry",
                                                  "2-build+0+h0", "2-build+0+h1"]
    assert seen == [None, None, None, None]            # the thinking-off entry is never used
    assert rec["bisected"] == [0] and rec["bisect_cause"] == {"0": "capped"}


def test_a_whole_tranche_never_takes_the_attempt_even_after_its_fresh_retry(monkeypatch):
    """Same reading at the call: the capped envelope of the retry is what goes back — the
    caller's bisect cause — instead of a third call's envelope."""
    out, rec, seen = _retry_with(monkeypatch, [_empty_at(CAP - 1), _empty_at(CAP)], "2-build+0")
    assert [c["stage"] for c in rec["calls"]] == ["2-build+0", "2-build+0-retry"]
    assert [s["model"] for s in seen] == [None, None]
    assert d.empty_at_cap(out, CAP) and out["error"] == EMPTY_ERR


def test_a_one_cell_tranche_takes_the_attempt_only_after_its_noted_retry(monkeypatch):
    """The one tranche that cannot be bisected (ms#2227 review): its thinking cure is the
    noted retry; the attempt comes after it, as on any other non-bisectable call."""
    seen = []
    _models_sk(monkeypatch, [_empty_at(CAP), _empty_at(CAP), _cells(PLAN[:1])], seen)
    rec = {"calls": []}
    out = asyncio.run(d.create_segments(None, _nothink_args(), rec, None, PLAN[:1], 1, ""))
    assert [c["idx"] for c in out["cells"]] == [0]
    assert [c["stage"] for c in rec["calls"]] == ["2-build+0", "2-build+0-retry",
                                                  "2-build+0-nothink"]
    assert seen == [None, None, NOTHINK] and "bisected" not in rec


# ---- g: the guards the reviews found unpinned (6402197274 P3-1, P3-2; 6427171479 P3) -------
def test_the_attempt_is_spent_once_even_when_it_is_empty_at_the_cap(monkeypatch):
    """The `not nothink` guard, pinned on the case that meets it: an attempt empty AT the
    cap is where the loop would start again. Three empty answers, one attempt, one verdict."""
    seen = []
    _models_sk(monkeypatch, [_cells(PLAN[:8]), _empty_at(CAP), _empty_at(CAP), _empty_at(CAP)],
                seen)
    rec = {"calls": []}
    out = asyncio.run(d.create_segments(None, _nothink_args(), rec, None, PLAN, 16, ""))
    assert out == {} and seen == [None, None, None, NOTHINK]
    assert [c["stage"] for c in rec["calls"]] == [
        "2-build+0", "2-build+8", "2-build+8+h0", "2-build+8+h0-nothink"]
    assert rec["verdict"] == f"stage2-call-failed: {EMPTY_ERR}:8+h0"


def test_the_attempt_is_spent_once_on_another_stage_too(monkeypatch):
    """`6-revise+0`, three answers empty at its cap: the fresh retry, the attempt, the
    error — never a second attempt."""
    cap = 12288
    out, rec, seen = _retry_with(monkeypatch, [_empty_at(cap)] * 3, "6-revise+0", max_tokens=cap)
    assert out["error"] == EMPTY_ERR
    assert [c["stage"] for c in rec["calls"]] == ["6-revise+0", "6-revise+0-retry",
                                                  "6-revise+0-nothink"]
    assert [s["model"] for s in seen] == [None, None, NOTHINK]


def test_the_attempt_starts_from_a_fresh_prompt_never_as_a_continue(monkeypatch):
    """`resume = False` of the attempt: the call it follows was a continue on a paused
    epoch; the attempt is a fresh prompt of the same text."""
    seen = []
    monkeypatch.setattr(d, "engine_tokens", lambda: {})
    paused = {"status": "paused", "paused": True, "resumable": True, "round_index": 3,
              "conversation_id": "conv-p", "pause": {"reason": "round_budget",
                                                     "round_index": 3},
              "response": "[paused: round_budget] resume with options.continue on 'conv-p'"}
    envs = [paused, _empty_at(CAP), {"response": "ok"}]

    async def fake_sk(session, args, prompt, conv, max_tokens=None, model=None, **kw):
        seen.append({"model": model, "resume": kw.get("resume")})
        return dict(envs.pop(0)), 1.0

    monkeypatch.setattr(d, "sk_call", fake_sk)
    rec = {"calls": []}
    args = SimpleNamespace(max_tokens=4096, nothink_model=NOTHINK)
    out = asyncio.run(d.sk_call_retry(None, args, rec, "2-build+8+h0", "P", None, max_tokens=CAP))
    assert out == {"response": "ok"}
    assert seen == [{"model": None, "resume": False}, {"model": None, "resume": True},
                    {"model": NOTHINK, "resume": False}]
    assert [c["stage"] for c in rec["calls"]] == ["2-build+8+h0", "2-build+8+h0-continue",
                                                  "2-build+8+h0-nothink"]


def test_the_nothink_model_option_defaults_to_the_seat_environment(monkeypatch):
    """`NBCODER_NOTHINK_MODEL` is the default of `--nothink-model`; unset, no attempt."""
    monkeypatch.delenv("NBCODER_NOTHINK_MODEL", raising=False)
    assert d.build_parser().get_default("nothink_model") is None
    monkeypatch.setenv("NBCODER_NOTHINK_MODEL", NOTHINK)
    assert d.build_parser().get_default("nothink_model") == NOTHINK
    assert d.nothink_model(SimpleNamespace(nothink_model="  ")) == ""
