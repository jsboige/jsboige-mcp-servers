#!/usr/bin/env python3
# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Copied verbatim from jsboige/vllm @ 7a09e1caec22441d9402ab25a222206c8905bfe1
# original path: myia_vllm/scripts/adoption/nb_coder/test_nb_coder_rate_limit.py
# Source of truth is THIS tree since the 22/11 cutover (#4781): fix bugs here. The
# jsboige/vllm copy is frozen at the SHA above: never re-copy it over this tree.
# -----------------------------------------------------------------------------
"""Offline tests for deferring a grain killed by GitHub's rate limit — CoursIA#27134, 2026-11-21.

At 04:32Z the shared per-user REST bucket was at 0/5000. The re-offered 2.3c died at its
issue fetch 30 s after launch with `crashed:RuntimeError: issue fetch failed rc=1: {"message":
"API rate limit exceeded for user ID …"}`. The scheduler classed that as a run failure: the
grain's retry was spent and the ramp's promotion blocked, for a refusal that said nothing
about the grain. The driver now names it a deferral with the bucket's reset epoch, and the
scheduler waits until then.

The same contract for a MODEL provider's 429 (23/11, section at the end of this file)."""

import asyncio
import importlib.util
import json
import re
from datetime import datetime, timezone
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent


def _load(name):
    spec = importlib.util.spec_from_file_location(name, HERE / f"{name}.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


d = _load("nb_coder_driver")
S = _load("nb_coder_scheduler")

REAL = ('issue fetch failed rc=1: {\n\t"message": "API rate limit exceeded for user ID 3159389. '
        'If you reach out to GitHub Support for help, please include the request ID '
        'E7C5:21F36A:178589:2ABFAF:6B011EDD and timestamp 2026-11-21 04:32:29 UTC.')


# ---- driver ---------------------------------------------------------------------------
def test_the_real_refusal_is_recognised_and_ordinary_failures_are_not():
    assert d.github_rate_limited(REAL)
    assert d.github_rate_limited("You have exceeded a secondary rate limit. Please wait")
    assert not d.github_rate_limited('issue fetch failed rc=1: {"message": "Not Found"}')
    assert not d.github_rate_limited("")


def test_the_verdict_carries_the_reset_when_it_is_known():
    assert d.rate_limit_verdict(1795237229) == "deferred-by-github-rate-limit:reset=1795237229"
    assert d.rate_limit_verdict(None) == "deferred-by-github-rate-limit"


def test_the_reset_is_read_from_the_free_endpoint(monkeypatch):
    seen = []

    def fake_gh(args, token=None, timeout=60):
        seen.append(args)
        return 0, "1795237229"
    monkeypatch.setattr(d, "gh", fake_gh)
    assert d.github_core_reset() == 1795237229
    assert seen == [["api", "-i", "repos/jsboige/CoursIA"],
                    ["api", "rate_limit", "--jq", ".resources.core.reset"]]
    monkeypatch.setattr(d, "gh", lambda *a, **k: (1, "gh: error"))
    assert d.github_core_reset() is None


def _headers(status, remaining, reset):
    return (f"HTTP/2.0 {status}\r\nX-Ratelimit-Limit: 5000\r\n"
            f"X-Ratelimit-Remaining: {remaining}\r\nX-Ratelimit-Reset: {reset}\r\n"
            f"X-Ratelimit-Resource: core\r\n\r\n{{}}")


def test_the_reset_of_a_refused_call_beats_the_free_endpoint(monkeypatch):
    """22/12 11:38Z: `/rate_limit` announced a later reset than the refusals themselves."""
    def fake_gh(args, token=None, timeout=60):
        return (1, _headers("403 Forbidden", 0, 1797940038)) if "-i" in args else (0, "1797941353")
    monkeypatch.setattr(d, "gh", fake_gh)
    assert d.github_core_reset() == 1797940038
    assert d.github_reset("graphql") == 1797941353


def test_a_bucket_that_refilled_meanwhile_is_not_waited_for(monkeypatch):
    monkeypatch.setattr(d, "gh", lambda *a, **k: (0, _headers("200 OK", 4900, 1797943600)))
    monkeypatch.setattr(d.time, "time", lambda: 1797940100.7)
    assert d.github_core_reset() == 1797940100


# ---- a run that holds a paid build waits for the refill (22/12) ---------------------------
def _bucket(monkeypatch, refusals, reset=2000.0, app=False, message=REAL):
    """A GitHub that refuses `refusals` calls, then answers. The clock only moves by sleep."""
    clock, seen = {"t": 1000.0, "slept": []}, []
    left = {"n": refusals}

    def once(args, token=None, timeout=60):
        if args[:2] == ["api", "-i"]:                    # the reset probe
            return 1, _headers("403 Forbidden", 0, int(reset))
        seen.append(args)
        if left["n"] > 0:
            left["n"] -= 1
            return 1, message
        return 0, "answered"

    def sleep(s):
        clock["slept"].append(s)
        clock["t"] += s
    monkeypatch.setattr(d, "_gh_once", once)
    monkeypatch.setattr(d, "gh_app_configured", lambda: app)
    monkeypatch.setattr(d.time, "time", lambda: clock["t"])
    monkeypatch.setattr(d.time, "sleep", sleep)
    monkeypatch.setitem(d._github_wait, "rec", None)
    return clock, seen


def test_a_drained_bucket_is_not_waited_for_before_the_build(monkeypatch):
    clock, seen = _bucket(monkeypatch, 1)
    assert d.gh(["api", "x"]) == (1, REAL)
    assert clock["slept"] == [] and len(seen) == 1


def test_a_run_that_holds_a_build_waits_for_the_refill_then_repeats_the_call(monkeypatch):
    clock, seen = _bucket(monkeypatch, 1)
    rec = {}
    d.arm_github_wait(rec)
    call = ["api", "--method", "PATCH", "x"]
    assert d.gh(call) == (0, "answered")
    assert seen == [call, call]
    wait, = clock["slept"]
    assert 1015 <= wait < 1075                           # the reset, then a per-process spread
    noted, = rec["github_waits"]
    assert noted["bucket"] == "core" and noted["reset"] == 2000 and noted["wait_s"] == round(wait)
    d.disarm_github_wait()
    assert d._github_wait["rec"] is None


def test_the_waits_of_a_run_are_bounded(monkeypatch):
    clock, seen = _bucket(monkeypatch, 99)
    rec = {}
    d.arm_github_wait(rec)
    assert d.gh(["api", "x"]) == (1, REAL)
    assert len(clock["slept"]) == len(rec["github_waits"]) == d.GITHUB_WAIT_MAX
    assert len(seen) == d.GITHUB_WAIT_MAX + 1
    d.gh(["api", "y"])                                   # spent for the whole run
    assert len(clock["slept"]) == d.GITHUB_WAIT_MAX


def test_an_ordinary_failure_is_never_waited_for(monkeypatch):
    clock, _ = _bucket(monkeypatch, 1, message='{"message": "Not Found"}')
    d.arm_github_wait({})
    assert d.gh(["api", "x"])[0] == 1 and clock["slept"] == []


def test_a_secondary_limit_waits_its_floor_even_with_calls_left(monkeypatch):
    clock, _ = _bucket(monkeypatch, 1, reset=900.0,      # already past
                       message="You have exceeded a secondary rate limit")
    d.arm_github_wait({})
    assert d.gh(["api", "x"]) == (0, "answered")
    assert clock["slept"][0] >= d.GITHUB_WAIT_SECONDARY_S


def test_an_app_run_is_not_armed(monkeypatch):
    """Its 1-hour token could die during the wait, and its bucket is its own."""
    clock, _ = _bucket(monkeypatch, 1, app=True)
    d.arm_github_wait({})
    assert d.gh(["api", "x"]) == (1, REAL) and clock["slept"] == []


def test_the_pull_request_is_read_until_it_shows_the_pushed_head(monkeypatch):
    """22/12, PR #33640, #33642, #33648: the push had landed, the read still said the old head."""
    slept, answers = [], ["old", "old", "new", "new"]
    monkeypatch.setattr(d.time, "sleep", slept.append)
    monkeypatch.setattr(d, "gh", lambda *a, **k: (
        0, json.dumps({"state": "open", "head": {"sha": answers.pop(0)}})))
    rc, out = d.read_pr_after_push("o/r", 7, "new", None)
    assert rc == 0 and json.loads(out)["head"]["sha"] == "new"
    assert slept == list(d.PR_HEAD_WAITS_S[1:3]) and answers == ["new"]


def test_a_closed_pull_request_is_not_waited_for(monkeypatch):
    slept = []
    monkeypatch.setattr(d.time, "sleep", slept.append)
    monkeypatch.setattr(d, "gh", lambda *a, **k: (
        0, json.dumps({"state": "closed", "head": {"sha": "old"}})))
    assert json.loads(d.read_pr_after_push("o/r", 7, "new", None)[1])["state"] == "closed"
    assert slept == []


def test_a_head_that_never_shows_ends_with_the_last_answer(monkeypatch):
    slept = []
    monkeypatch.setattr(d.time, "sleep", slept.append)
    monkeypatch.setattr(d, "gh", lambda *a, **k: (1, "unavailable"))
    assert d.read_pr_after_push("o/r", 7, "new", None) == (1, "unavailable")
    assert slept == list(d.PR_HEAD_WAITS_S[1:])


def test_the_two_copies_of_the_verdict_constant_agree():
    """The driver and the scheduler each name this verdict, and the scheduler cannot
    import the driver (it would pull `mcp`). One equality pin instead of a third copy
    that drifts silently (review 05/12)."""
    assert d.CLAIM_GUARD_TRANSIENT_VERDICT == S.CLAIM_GUARD_TRANSIENT_VERDICT
    assert d.CLAIM_GUARD_TRANSIENT_VERDICT == "deferred-by-claim-guard-transient"


def test_the_reset_is_read_from_the_bucket_the_refusal_names(monkeypatch):
    seen = []

    def fake_gh(args, token=None, timeout=60):
        seen.append(args)
        return 0, "1795237229"
    monkeypatch.setattr(d, "gh", fake_gh)
    assert d.github_reset("graphql") == 1795237229
    assert seen == [["api", "rate_limit", "--jq", ".resources.graphql.reset"]]
    assert d.github_rate_bucket('GraphQL a retourne des erreurs: [{"type":"RATE_LIMITED"}]') \
        == "graphql"
    assert d.github_rate_bucket(REAL) == "core"


def test_a_verifier_killed_by_a_drained_bucket_defers_with_its_reset(monkeypatch):
    """CoursIA#30328, 04/12: the verifier's issue fetch died on the shared REST bucket
    after 35.4 M prompt tokens, `defer_refusal` had no member for it, and the stage
    ended `verify-error` -- a verdict on the run for a wait on GitHub."""
    monkeypatch.setattr(d, "github_reset", lambda bucket="core", token=None: 1795237229)
    v = d.defer_refusal({"error": "RuntimeError: " + REAL})
    assert v == "deferred-by-github-rate-limit:reset=1795237229"
    assert v.startswith(S.DEFERRED_VERDICT_PREFIXES)
    # a GraphQL-leg wall names the other bucket
    seen = []
    monkeypatch.setattr(d, "github_reset", lambda bucket="core", token=None:
                        seen.append(bucket) or 1795237229)
    assert d.defer_refusal({"error": 'GraphQL a retourne des erreurs: '
                            '[{"type":"RATE_LIMITED"}]'}).endswith("reset=1795237229")
    assert seen == ["graphql"]
    # nothing else is caught by it
    assert d.defer_refusal({"error": 'issue fetch failed rc=1: {"message": "Not Found"}'}) == ""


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


def test_a_rate_limited_grain_waits_for_the_reset_and_is_not_failed(tmp_path):
    clock = {"t": 1000.0}
    sched = _sched(tmp_path, "deferred-by-github-rate-limit:reset=1500", clock)
    sched.tick()
    clock["t"] += 10
    sched.tick()
    g = sched.state["grains"]["#1:Dir/N1.ipynb"]
    ramp = sched.state["ramp"]
    assert g["status"] == "deferred"
    assert g["not_before"] == 1010.0 + (1500 - 1010) + S.GITHUB_RESET_MARGIN_S
    assert ramp["failed"] == 0 and ramp.get("content_failed", 0) == 0
    clock["t"] = 1400.0
    assert sched.tick()["launched"] == 0          # the bucket is still dry
    clock["t"] = g["not_before"] + 1
    assert sched.tick()["launched"] == 1


def test_without_a_reset_the_ordinary_backoff_applies(tmp_path):
    clock = {"t": 1000.0}
    sched = _sched(tmp_path, "deferred-by-github-rate-limit", clock)
    sched.tick()
    clock["t"] += 10
    sched.tick()
    g = sched.state["grains"]["#1:Dir/N1.ipynb"]
    assert g["status"] == "deferred"
    assert g["not_before"] == 1010.0 + sched.args.backoff_s


# 20/12, grain #33070: a --claim-late run whose late reservation was deferred by GitHub's
# rate limit ends `late-claim-refused:deferred-by-github-rate-limit:reset=<epoch>` (the
# driver wraps the guard's verdict in LATE_CLAIM_REFUSED). The scheduler matched the
# deferral prefixes at the START of the verdict, read the wrapper as a refusal, and the
# grain ended `failed` until a manual `retry`. The deferral is read through the wrapper.
LATE = "late-claim-refused:"
MEASURED = LATE + "deferred-by-github-rate-limit:reset=1797742487"


def test_a_late_claim_deferred_by_the_rate_limit_waits_for_the_reset_like_the_bare_one(tmp_path):
    clock = {"t": 1000.0}
    verdict = LATE + "deferred-by-github-rate-limit:reset=1500"
    sched = _sched(tmp_path, verdict, clock)
    sched.tick()
    clock["t"] += 10
    sched.tick()
    g = sched.state["grains"]["#1:Dir/N1.ipynb"]
    assert g["status"] == "deferred" and g["last_verdict"] == verdict
    assert g["not_before"] == 1010.0 + (1500 - 1010) + S.GITHUB_RESET_MARGIN_S
    ramp = sched.state["ramp"]
    assert ramp["failed"] == 0 and ramp.get("content_failed", 0) == 0 and ramp["deferred"] == 1
    clock["t"] = g["not_before"] + 1
    assert sched.tick()["launched"] == 1          # offered again once the bucket refills


def test_the_measured_verdict_of_grain_33070_is_a_deferral(tmp_path):
    clock = {"t": 1000.0}
    sched = _sched(tmp_path, MEASURED, clock)
    sched.tick()
    clock["t"] += 10
    sched.tick()
    g = sched.state["grains"]["#1:Dir/N1.ipynb"]
    assert g["status"] == "deferred" and sched.state["ramp"]["failed"] == 0
    assert g["not_before"] == 1010.0 + S.GITHUB_RESET_MAX_S     # an hour at most


def test_a_late_claim_deferred_without_a_reset_takes_the_ordinary_backoff(tmp_path):
    clock = {"t": 1000.0}
    sched = _sched(tmp_path, LATE + "deferred-by-claim-guard-transient", clock)
    sched.tick()
    clock["t"] += 10
    sched.tick()
    g = sched.state["grains"]["#1:Dir/N1.ipynb"]
    assert g["status"] == "deferred" and sched.state["ramp"]["failed"] == 0
    assert g["not_before"] == 1010.0 + sched.args.backoff_s


def test_a_late_implicit_occupation_is_parked_like_the_bare_one(tmp_path):
    clock = {"t": 1000.0}
    verdict = LATE + "deferred-by-claim-implicit-occupation:#42"
    sched = _sched(tmp_path, verdict, clock)
    sched.tick()
    clock["t"] += 10
    sched.tick()
    g = sched.state["grains"]["#1:Dir/N1.ipynb"]
    assert g["status"] == "deferred" and g["occupation_wait"] is True
    assert g["occupation_prs"] == [42] and g["attempts"] == 0
    assert sched.state["ramp"]["failed"] == 0
    assert [e for e in _journal(sched, "occupation-parked")][0]["verdict"] == verdict


@pytest.mark.parametrize("verdict", [
    LATE + "refused-claim-held-by-another-lane",
    LATE + "refused-claim-implicit-occupation:#5",
    LATE + "refused-branch-held:pushed",
    "refused-claim-held-by-another-lane",
])
def test_a_late_claim_that_is_refused_stays_a_failure(tmp_path, verdict):
    clock = {"t": 1000.0}
    sched = _sched(tmp_path, verdict, clock)
    released = []
    sched._release_claim = lambda *a, **k: released.append(a)
    sched.tick()
    clock["t"] += 10
    sched.tick()
    g = sched.state["grains"]["#1:Dir/N1.ipynb"]
    assert g["status"] == "failed" and sched.state["ramp"]["deferred"] == 0
    assert S.deferred_verdict(verdict) is None


def test_the_deferral_and_its_reset_are_read_through_the_late_claim_wrapper():
    assert S.deferred_verdict(MEASURED) == "deferred-by-github-rate-limit:reset=1797742487"
    assert S.deferred_verdict("deferred-by-capacity-gate") == "deferred-by-capacity-gate"
    assert S.deferred_verdict("pr-created") is None and S.deferred_verdict("") is None
    assert S.deferred_verdict(None) is None
    assert S.github_reset_wait(LATE + "deferred-by-github-rate-limit:reset=1500", 1000.0) \
        == 500.0 + S.GITHUB_RESET_MARGIN_S
    assert S.github_reset_wait(LATE + "refused-claim-held-by-another-lane", 0.0) is None
    assert S.github_reset_wait(LATE + "deferred-by-capacity-gate", 0.0) is None


def test_an_absurd_reset_is_capped_and_a_past_one_is_not_negative():
    v = "deferred-by-github-rate-limit:reset="
    assert S.github_reset_wait(v + "999999999", 0.0) == S.GITHUB_RESET_MAX_S
    assert S.github_reset_wait(v + "10", 100.0) == S.GITHUB_RESET_MARGIN_S
    assert S.github_reset_wait(v + "oops", 0.0) is None
    assert S.github_reset_wait("deferred-by-capacity-gate", 0.0) is None


# ---- a MODEL provider's 429 (23/11) ---------------------------------------------------
# Verbatim: the `error` of call "2-build+32" in the 23/11 run record of CoursIA#28097
# (po-2028:claudish, batch s6r). With its three siblings (#28064, #28065, #28085) it was
# failed as a run failure on its first launch in that batch and [RELEASED] — a three-day
# fleet-wide lock. The same wall met inside a revision round: test_nb_coder_revise.py.
WALL = ('("<class \'semantic_kernel.connectors.ai.open_ai.services.open_ai_chat_completion.'
        'OpenAIChatCompletion\'> service failed to complete the prompt", RateLimitError('
        '"Error code: 429 - {\'error\': {\'message\': \'Usage limit reached for 5 hour. Your '
        'limit will reset at 2026-11-23 08:48:53\', \'type\': \'rate_limit_error\', '
        '\'code\': None}}"))')
# The transient wording: measured in this fleet's notebook outputs (code 1302), not yet in
# a harness verdict. Named by the same markers, without the wall marker.
TRANSIENT = ("Error code: 429 - {'error': {'code': '1302', "
             "'message': 'Rate limit reached for requests'}}")
# The same class as a 403, when what ran dry is a KEY's CREDIT rather than a usage window.
# Verbatim from the 27/11 run records (`driver.log` of batches o57b and o58b, po-2028:claudish):
# CoursIA#28880 at 15:26:11Z, then MGS-27 at 16:09:59Z — the request reached the seat proxy
# and a cascade leg answered 403. The key URL carries an identifier in the record: here it is
# replaced by an id of the same SHAPE (64 hex), and the mask test below proves the verdict
# never carries one.
KEY_LIMIT = ('("<class \'semantic_kernel.connectors.ai.open_ai.services.open_ai_chat_completion.'
             'OpenAIChatCompletion\'> service failed to complete the prompt", PermissionDeniedError("'
             'Error code: 403 - {\'error\': {\'message\': \'Key limit exceeded (total limit). '
             'Manage it using https://openrouter.ai/workspaces/default/keys/'
             + "0123456789abcdef" * 4 +
             ' $20.58 of $20.00 used; does not reset.\', \'type\': \'permission_error\', '
             '\'code\': None}}"))')


def test_a_key_credit_wall_defers_and_never_takes_the_wall_marker():
    """27/11: two launches were spent on `does not reset` for grains that had done nothing.
    A dead cascade leg is not a clock to wait on, so this takes the ordinary backoff."""
    v = d.provider_rate_refusal({"error": KEY_LIMIT})
    assert v.startswith("deferred-by-provider-rate-limit: ")
    assert ":wall" not in v and "Key limit exceeded" in v


def test_the_key_identifier_never_rides_the_verdict():
    """The message carries the provider's key URL; the verdict is copied into run records,
    dashboards and reports. The identifier is masked there."""
    v = d.provider_rate_refusal({"error": KEY_LIMIT})
    assert "keys/<masque>" in v
    assert not re.search(r"[0-9a-f]{16,}", v)


def test_the_real_wall_is_a_bare_deferral_marked_wall():
    v = d.provider_rate_refusal({"error": WALL})
    assert v.startswith("deferred-by-provider-rate-limit:wall: ")
    # the excerpt is centred on the cause: it names the announced reset and the type
    assert "reset at 2026-11-23 08:48:53" in v and "'type': 'rate_limit_error'" in v


def test_the_transient_wording_is_the_ordinary_deferral():
    v = d.provider_rate_refusal({"error": TRANSIENT})
    assert v.startswith("deferred-by-provider-rate-limit: ")
    assert ":wall" not in v.split(":")[1:] and "Rate limit reached for requests" in v


def test_nothing_else_is_deferred_by_it():
    gate = "capacity gate refused dispatch to model 'x' (verdict yellow); retry after 3600s"
    assert d.provider_rate_refusal({"error": gate}) == ""            # the gate's, not ours
    assert d.gate_refusal({"error": gate}).startswith("deferred-by-capacity-gate")
    assert d.provider_rate_refusal({"error": "401 invalid proxy authentication"}) == ""
    assert d.provider_rate_refusal(
        {"error": "claudish: unknown model nb-luna — not found in any provider catalog"}) == ""
    assert d.provider_rate_refusal({"error": "TimeoutError: read timed out"}) == ""
    # a 403 that names no key wall is not ours either: a wrong key is a wiring bug, not a
    # wall, and deferring it would hide the bug behind a plausible retry
    assert d.provider_rate_refusal(
        {"error": "Error code: 403 - {'error': {'message': 'Forbidden: this key may not "
                  "use this model', 'type': 'permission_error', 'code': None}}"}) == ""
    # GitHub's bucket is the OTHER rate limit: it keeps its own verdict and reset epoch
    assert d.provider_rate_refusal({"error": REAL}) == ""
    assert d.provider_rate_refusal({}) == ""
    assert d.provider_rate_refusal({"response": "an answer"}) == ""


def test_the_diagnostic_naming_of_the_cause_is_untouched():
    assert d.call_failure({"error": WALL}).startswith("call-failed: ")


def test_the_driver_verdict_is_one_the_scheduler_defers_on():
    """The contract between the two modules: the scheduler matches its prefixes from the
    FIRST character, so the verdict must be bare — `stage2-` + deferral still failed."""
    assert S.PROVIDER_RATE_LIMIT_VERDICT == d.PROVIDER_RATE_LIMIT_VERDICT
    assert S.PROVIDER_RATE_LIMIT_VERDICT in S.DEFERRED_VERDICT_PREFIXES
    for env in ({"error": WALL}, {"error": TRANSIENT}, {"error": KEY_LIMIT}):
        assert d.provider_rate_refusal(env).startswith(S.DEFERRED_VERDICT_PREFIXES)


def test_a_walled_build_defers_bare_with_one_call_spent(monkeypatch):
    plan_cells = [{"idx": i, "cell_type": "code", "titre": f"c{i}"} for i in range(8)]
    calls = []

    async def fake(session, args, rec, stage, prompt, conv, max_tokens=None):
        calls.append(stage)
        return {"response": "", "error": WALL, "conversation_id": "cx"}

    monkeypatch.setattr(d, "sk_call_retry", fake)
    rec: dict = {}
    assert asyncio.run(d.create_segments(None, None, rec, None, plan_cells, 8, "")) == {}
    assert calls == ["2-build+0"]                 # neither bisected nor repaired into the wall
    assert rec["verdict"].startswith("deferred-by-provider-rate-limit:wall: ")
    assert "bisected" not in rec


def test_a_walled_format_repair_hands_the_refusal_back(monkeypatch):
    """The build answered, its JSON did not decode, and the repair call met the wall. The
    caller must see the REFUSAL: handed the original error-less answer, it would name the
    grain `unparsed` and fail it."""

    async def fake(session, args, rec, stage, prompt, conv, max_tokens=None):
        return {"response": "", "error": WALL, "conversation_id": "cx"}

    monkeypatch.setattr(d, "sk_call_retry", fake)
    env = {"response": "```json\nceci n'est pas du JSON\n```", "conversation_id": "cx"}
    obj, out = asyncio.run(d.parse_or_repair(None, None, {}, "2-build+0", env, "cx"))
    assert obj is None and out is not env
    assert d.provider_rate_refusal(out).startswith("deferred-by-provider-rate-limit:wall: ")


def _journal(sched, kind):
    path = sched.journal_path
    rows = [json.loads(l) for l in path.read_text(encoding="utf-8").splitlines() if l.strip()]
    return [r for r in rows if r["kind"] == kind]


def test_a_walled_grain_is_probed_hourly_and_never_released(tmp_path):
    clock = {"t": 1000.0}
    sched = _sched(tmp_path, "deferred-by-provider-rate-limit:wall: " + WALL[:120], clock)
    released = []
    sched._release_claim = lambda *a, **k: released.append(a)
    sched.tick()
    clock["t"] += 10
    sched.tick()
    g = sched.state["grains"]["#1:Dir/N1.ipynb"]
    ramp = sched.state["ramp"]
    assert g["status"] == "deferred" and g["attempts"] == 1
    assert g["not_before"] == 1010.0 + S.PROVIDER_WALL_WAIT_S
    assert ramp["failed"] == 0 and ramp.get("content_failed", 0) == 0
    assert ramp["deferred"] == 1
    clock["t"] = g["not_before"] - 1
    assert sched.tick()["launched"] == 0          # the wall is still met
    clock["t"] = g["not_before"] + 1
    assert sched.tick()["launched"] == 1          # probed an hour later, not waited out
    assert released == [] and not _journal(sched, "claim-released")
    assert not _journal(sched, "failed")


def test_without_the_wall_marker_the_ordinary_backoff_applies(tmp_path):
    clock = {"t": 1000.0}
    sched = _sched(tmp_path, "deferred-by-provider-rate-limit: " + TRANSIENT, clock)
    sched.tick()
    clock["t"] += 10
    sched.tick()
    g = sched.state["grains"]["#1:Dir/N1.ipynb"]
    assert g["status"] == "deferred"
    assert g["not_before"] == 1010.0 + sched.args.backoff_s


def test_an_exhausted_wall_ends_terminal_on_the_path_that_never_releases(tmp_path):
    """A wall that outlasts the launches ends `attempts-exhausted`, never `failed`: the
    claim is kept and no [RELEASED] is posted."""
    clock = {"t": 1000.0}
    sched = _sched(tmp_path, "deferred-by-provider-rate-limit:wall: " + WALL[:120], clock)
    sched.args.max_attempts = 2
    released = []
    sched._release_claim = lambda *a, **k: released.append(a)
    sched.tick()                                  # launch 1
    clock["t"] += 10
    sched.tick()                                  # deferred once
    for _ in range(3):
        g = sched.state["grains"]["#1:Dir/N1.ipynb"]
        clock["t"] = max(clock["t"], (g.get("not_before") or 0)) + 1
        sched.tick()                              # relaunch when due, then the next reap
    g = sched.state["grains"]["#1:Dir/N1.ipynb"]
    assert g["status"] == "failed" and g["attempts"] == 2
    assert released == [] and not _journal(sched, "failed")
    assert not _journal(sched, "claim-released")
    assert _journal(sched, "attempts-exhausted")


def test_the_control_an_ordinary_failure_does_release(tmp_path):
    """Proves the recorder above is live: an ordinary failure does reach the release."""
    clock = {"t": 1000.0}
    sched = _sched(tmp_path, "stage2-call-failed: something else", clock)
    released = []
    sched._release_claim = lambda *a, **k: released.append(a)
    sched.tick()
    clock["t"] += 10
    sched.tick()
    assert sched.state["grains"]["#1:Dir/N1.ipynb"]["status"] == "failed"
    assert released and _journal(sched, "failed")


def test_every_deferral_is_named_bare():
    """The invariant the two modules share: a deferral is recognised by its first
    characters, so no caller may assemble one behind a stage prefix."""
    for prefix in S.DEFERRED_VERDICT_PREFIXES:
        assert prefix.startswith("deferred-by-"), prefix


def test_the_wall_marker_is_a_whole_part_never_a_substring():
    w = lambda v: S.provider_wall_wait(v, 0.0)
    assert w("deferred-by-provider-rate-limit:wall: x") == S.PROVIDER_WALL_WAIT_S
    assert w("deferred-by-provider-rate-limit: firewall: x") is None
    assert w("deferred-by-provider-rate-limit: x") is None
    assert w("deferred-by-github-rate-limit:reset=5: wall") is None
    assert w("deferred-by-capacity-gate") is None


# The 28/11 wall of CoursIA#29178 (po-2028:claudish, walled at 2026-11-28T21:08:10Z): the
# driver message verbatim, behind the exception prefix of the 23/11 sample above.
WALL_2811 = ('("<class \'semantic_kernel.connectors.ai.open_ai.services.open_ai_chat_completion.'
            'OpenAIChatCompletion\'> service failed to complete the prompt", RateLimitError('
            '"Error code: 429 - {\'error\': {\'message\': \'Usage limit reached for 5 hour. '
            'Your limit will reset at 2026-11-29 05:14:09\', \'type\': \'rate_limit_error\', '
            '\'code\': None}}"))')


def test_the_announced_reset_survives_the_excerpt_and_reaches_the_wait():
    """Driver -> scheduler, on the measured verdict. The excerpt is cut to 160 chars around
    the marker and the reset sits 40 chars before it: it survives, and the scheduler waits
    to it (read in UTC+8: 05:14:09 there is 21:14:09Z, 6 min after the wall). A smaller
    excerpt would cut inside the time and silently bring the hourly floor back."""
    v = d.provider_rate_refusal({"error": WALL_2811})
    assert v == ("deferred-by-provider-rate-limit:wall: reset at 2026-11-29 05:14:09', "
                 "'type': 'rate_limit_error', 'code': None}}\"))")
    now = datetime(2026, 11, 28, 21, 8, 10, tzinfo=timezone.utc).timestamp()
    assert S.provider_wall_wait(v, now) == 359.0 + S.PROVIDER_WALL_RESET_MARGIN_S


# ---- 17/12 (ai-01:vllm, conveyor-20261203-reprise): the claim guard's own wording --------
# The guard's GraphQL leg came back « GraphQL: API rate limit already exceeded for user ID
# 3159389. » (rc 2, implicit_occupation_measured false). « already » was not read as a drained
# bucket: three grains (#32623, #32611, and #32644's re-run) were REFUSED
# `refused-claim-check-not-scoped` and failed with zero model call.
GUARD_1712 = (
    "[TRANSPORT] gh issue view (GraphQL) indisponible (GraphQL: API rate limit already "
    "exceeded for user ID 3159389.) -- bascule REST, quota distinct.\n"
    "WARN: la jambe PR-ouverte n'a pas pu tourner sur `--paths` (gh repo view failed "
    "(exit 1): GraphQL: API rate limit already exceeded for user ID 3159389.)")


def test_the_guard_wording_already_exceeded_defers_never_refuses(monkeypatch):
    """Driver -> scheduler, on the guard's verbatim wording."""
    assert d.github_rate_limited(GUARD_1712)
    assert d.github_rate_bucket(GUARD_1712) == "graphql"      # GraphQL's own reset is read
    monkeypatch.setattr(d, "github_reset", lambda bucket="core", token=None: 1_800_000_000)
    v = d.claim_verdict({"rc": 2, "out": GUARD_1712, "warnings": GUARD_1712})
    assert v == "deferred-by-github-rate-limit:reset=1800000000"
    assert v.startswith(S.DEFERRED_VERDICT_PREFIXES)
    assert S.github_reset_wait(v, 1_800_000_000 - 600) == 600 + S.GITHUB_RESET_MARGIN_S


def test_the_older_wording_still_reads_the_same(monkeypatch):
    assert d.github_rate_limited(REAL) and not d.github_rate_limited("gh: command not found")
