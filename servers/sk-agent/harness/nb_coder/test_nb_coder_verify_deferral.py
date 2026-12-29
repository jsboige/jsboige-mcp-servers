#!/usr/bin/env python3
# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# NEW in this tree (29/11): no jsboige/vllm original. The failure class it pins (a verifier
# refused by a relaying proxy that lost its hub, read as a crash and [RELEASED]) was measured
# on CoursIA#29108, po-2028:claudish, 29/11 01:21Z-01:25Z, after the 22/11 cutover. This tree
# is the source of truth; the vllm copy of the sibling tests stays frozen at
# 7a09e1caec22441d9402ab25a222206c8905bfe1 — never re-copy it over this tree.
# -----------------------------------------------------------------------------
"""Offline tests: a verifier call refused for a reason that says RETRY waits on its trace.

29/11, CoursIA#29108 (Numerique-01b C#, po-2028:claudish, batch o93b). The seat's claudish
sidecar lost its hub three times between 01:19:07Z and 01:27:46Z and served locally, where
no credential for `gpt-6.1-terra` exists. The run's verifier call (01:21:01Z) came back as
the router's 400 `[Route] No credentialed providers in chain`, after a 2329 s build with
its gates green. The scheduler spent its one --verify-from recovery; the recovery met the
same refusal at 01:24:42Z; the grain ended `failed` and the scheduler posted [RELEASED] with
an empty cause. Nothing had judged the notebook.

Now: the driver names the refusal in the record (`verify.deferral`, read with the build
stages' own `defer_refusal`), the verdict stays verify-error, and the scheduler waits on the
same trace without spending the recovery. A grain whose launches run out ends
`attempts-exhausted` with its claim kept and its trace named."""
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

# Verbatim: `call_error` of verify-29108.json (run issue-29108-8db55d5e, batch o93b, the
# recovery of 01:24:42Z), as the verifier records it -- cut at 600 characters by
# nb_coder_verify.py. The length is pinned so a retyped constant cannot pass for the measured
# one.
ROUTE = ('("<class \'semantic_kernel.connectors.ai.open_ai.services.open_ai_chat_'
         "completion.OpenAIChatCompletion'> service failed to complete the promp"
         't", BadRequestError(\'Error code: 400 - {\\\'error\\\': {\\\'message\\\': \\\'[Ro'
         'ute] No credentialed providers in chain for "gpt-6.1-terra" (tried: op'
         'enai-codex, openai, openrouter).\\\\nNo credentials found for "gpt-6.1-t'
         'erra". Options:\\\\n  Run:  claudish login codex  (authenticate via OAut'
         'h)\\\\n  Set:  export OPENAI_CODEX_API_KEY=your-key  (for openai-codex)\\'
         '\\n  Set:  export OPENAI_API_KEY=your-key  (for openai)\\\\n  Set:  expor'
         't OPENROUTER_API_KEY=your-key  (for open')
EMPTY = "empty response from the model (0 chars)"
RATE_WALL = ("Error code: 429 - {'error': {'type': 'rate_limit_error', 'message': "
             "'Usage limit reached for 5 hour. Your limit will reset at 2026-11-29 08:48:53'}}")


def test_the_measured_constant_is_the_record_s():
    assert len(ROUTE) == 600
    assert "No credentialed providers in chain for \"gpt-6.1-terra\"" in ROUTE


# ---- driver: the classifier ------------------------------------------------------------
def test_the_router_refusal_is_a_cut_transport():
    v = d.endpoint_unreachable({"error": ROUTE})
    assert v.startswith(d.ENDPOINT_UNREACHABLE_VERDICT + ": ")
    # the excerpt is centred on the marker: the word that justifies the verdict travels
    assert "No credentialed providers in chain" in v
    assert d.defer_refusal({"error": ROUTE}) == v


def test_a_bare_400_is_still_not_a_deferral():
    """The marker is the router's phrase, not the status: a provider's own 400 (a schema
    refusal, a context overflow) is the grain's problem and must stay a failure."""
    bad = ("Error code: 400 - {'error': {'message': 'This model's maximum context length "
           "is 131072 tokens'}}")
    assert d.endpoint_unreachable({"error": bad}) == ""
    assert d.defer_refusal({"error": bad}) == ""


# ---- driver: stage 4 records the deferral ------------------------------------------------
def _stage4(tmp_path, monkeypatch, call_error, rc=2, verdict=None):
    built = tmp_path / "nb_1_built.ipynb"
    built.write_text("{}", encoding="utf-8")

    def fake_run(cmd, **kw):
        trace = {"verdict": verdict or f"error:call-failed: {call_error[:200]}",
                 "model_used": None, "answer": None, "conversation_id": "c-v"}
        if call_error:
            trace["call_error"] = call_error
        (tmp_path / "verify-1.json").write_text(json.dumps(trace), encoding="utf-8")
        return SimpleNamespace(returncode=rc, stdout="{}", stderr="")

    monkeypatch.setattr(d.subprocess, "run", fake_run)
    args = SimpleNamespace(issue=1, verifier_agent="critic-terra", verify_timeout=60,
                           verifier_model=None, notebook="Dir/N1-CSharp.ipynb",
                           from_spec=False)
    rec = {"calls": []}
    d.stage4_verify(args, rec, tmp_path / "src.ipynb", built, tmp_path)
    return rec


def test_a_verifier_refused_by_the_router_records_its_deferral(tmp_path, monkeypatch):
    rec = _stage4(tmp_path, monkeypatch, ROUTE)
    assert rec["verdict"] == "verify-error"                 # every reader keeps its verdict
    assert rec["verify"]["deferral"].startswith(d.ENDPOINT_UNREACHABLE_VERDICT + ": ")


def test_a_verifier_on_a_window_wall_records_the_wall(tmp_path, monkeypatch):
    rec = _stage4(tmp_path, monkeypatch, RATE_WALL)
    assert rec["verdict"] == "verify-error"
    assert rec["verify"]["deferral"].startswith(d.PROVIDER_RATE_LIMIT_VERDICT + ":wall: ")


def test_a_verifier_crash_records_no_deferral(tmp_path, monkeypatch):
    for err in (EMPTY, ""):
        rec = _stage4(tmp_path, monkeypatch, err)
        assert rec["verdict"] == "verify-error" and "deferral" not in rec["verify"]


def test_a_judgement_never_carries_a_deferral(tmp_path, monkeypatch):
    """Only the verify-error branch writes it: a reject read alongside a stale error text
    must stay a reject the scheduler never waits on."""
    rec = _stage4(tmp_path, monkeypatch, ROUTE, rc=1, verdict="reject")
    assert rec["verdict"] == "verify-reject" and "deferral" not in rec["verify"]


# ---- scheduler ---------------------------------------------------------------------------
PORT = {"issue": 1, "notebook": "Dir/N1-CSharp.ipynb", "source_nb": "Dir/N1-Python.ipynb",
        "claim": True}
KEY = S.grain_key(PORT)
ROUTE_DEFERRAL = d.endpoint_unreachable({"error": ROUTE})
WALL_DEFERRAL = d.provider_rate_refusal({"error": RATE_WALL})


def _sched(tmp_path, clock, items=(PORT,), max_attempts=6, verdict="verify-error"):
    q = tmp_path / "queue.jsonl"
    q.write_text("".join(json.dumps(i) + "\n" for i in items), encoding="utf-8")
    args = S.parse_args(["--queue", str(q), "--state-dir", str(tmp_path / "state"),
                         "--repo", "D:/CoursIA", "--max-active", "2",
                         "--max-attempts", str(max_attempts)])
    spawned = []

    def spawn(cmd):
        spawned.append(cmd)
        return S.FakeProc(verdict, 1, 0)

    sched = S.Scheduler(args, spawn=spawn,
                        gate=lambda: {"verdict": "green", "running": 0, "waiting": 0,
                                      "preemptions": 0},
                        sleep=lambda s=0: None, clock=lambda: clock["t"])
    loaded, digest = S.load_queue(q)
    sched.merge_queue(loaded, digest)
    sched._save_state()
    released = []
    sched._release_claim = lambda *a, **k: released.append(a)
    return sched, spawned, released


def _record(path, deferral, verdict="verify-error"):
    path.parent.mkdir(parents=True, exist_ok=True)
    rec = {"issue": 1, "verdict": verdict, "built_notebook": {"path": "nb_1_built.ipynb"},
           "verify": {"rc": 2, "agent": "critic-terra"}}
    if deferral is not None:
        rec["verify"]["deferral"] = deferral
    path.write_text(json.dumps(rec), encoding="utf-8")
    return path


def _own_record(sched, deferral, verdict="verify-error"):
    return _record(Path(sched.args.out_root) / f"issue-{S.grain_slug(PORT)}" / "issue-1.json",
                   deferral, verdict)


def _journal(sched, kind):
    rows = [json.loads(l) for l in sched.journal_path.read_text(encoding="utf-8").splitlines()
            if l.strip()]
    return [r for r in rows if r["kind"] == kind]


def _flag(cmd, name):
    return cmd[cmd.index(name) + 1] if name in cmd else None


def _step(sched, clock):
    g = sched.state["grains"][KEY]
    clock["t"] = max(clock["t"] + 10, (g.get("not_before") or 0) + 1)
    sched.tick()


def test_a_refused_verifier_waits_on_its_trace_without_spending_the_recovery(tmp_path):
    clock = {"t": 1000.0}
    sched, spawned, released = _sched(tmp_path, clock)
    trace = _own_record(sched, ROUTE_DEFERRAL)
    sched.tick()                                     # launch: a full build
    clock["t"] += 10
    sched.tick()                                     # reap: verify-error + deferral
    g = sched.state["grains"][KEY]
    assert g["status"] == "deferred" and g["resume_from"] == str(trace)
    assert g["verify_deferrals"] == 1 and "verify_recoveries" not in g
    assert g["not_before"] == clock["t"] + sched.args.backoff_s
    ev = _journal(sched, "verify-deferred")[-1]
    assert ev["trace"] == str(trace) and ev["deferral"].startswith("deferred-by-endpoint")
    assert not _journal(sched, "verify-recovery") and not _journal(sched, "failed")
    _step(sched, clock)                              # relaunch on the same trace
    cmd = spawned[1]
    assert _flag(cmd, "--verify-from") == str(trace) and "--source-nb" not in cmd
    assert released == [] and not _journal(sched, "claim-released")


WAITING = {"issue": 1, "verdict": "kernel-start-failed", "kernel_start_cause": "host-memory",
           "create_mode": {"source": "Dir/N1-Python.ipynb"},
           "built_notebook": {"path": "nb_1_built.ipynb"}, "stages": {}}


def _reaped_without_a_kernel(tmp_path, over):
    clock = {"t": 1000.0}
    sched, spawned, released = _sched(tmp_path, clock, verdict="kernel-start-failed")
    trace = Path(sched.args.out_root) / f"issue-{S.grain_slug(PORT)}" / "issue-1.json"
    trace.parent.mkdir(parents=True)
    trace.write_text(json.dumps({**WAITING, **over}), encoding="utf-8")
    sched.tick()
    clock["t"] += 10
    sched.tick()
    return sched, clock, spawned, released, trace


def test_a_build_the_host_memory_kept_from_its_kernel_waits_on_its_trace(tmp_path):
    """23/12, CoursIA#33898 and #33922: the wait of a finished build ran out while the host's
    memory stayed ROUGE. The grain keeps its claim and its tree and is run later."""
    sched, clock, spawned, released, trace = _reaped_without_a_kernel(tmp_path, {})
    g = sched.state["grains"][KEY]
    assert g["status"] == "deferred" and g["resume_from"] == str(trace)
    ev = _journal(sched, "verify-deferred")[-1]
    assert ev["deferral"] == S.HOST_MEMORY_DEFERRAL and not _journal(sched, "failed")
    assert sched.state["ramp"]["failed"] == 0
    _step(sched, clock)
    assert _flag(spawned[1], "--verify-from") == str(trace) and released == []
    # the first judgement of that draft is still to come: a reject keeps its trace
    trace.write_text(json.dumps({**WAITING, "verdict": "verify-reject"}), encoding="utf-8")
    assert sched.resumable_trace(KEY, PORT, "verify-reject") == trace


@pytest.mark.parametrize("over", [
    {"kernel_start_cause": "start"}, {"create_mode": None}, {"built_notebook": None},
    {"stages": {"pr_revision": {"branch": "b"}}}, {"verdict": "verify-reject"}])
def test_any_other_missing_kernel_fails_as_before(tmp_path, over):
    sched, _, _, released, _ = _reaped_without_a_kernel(tmp_path, over)
    assert sched.state["grains"][KEY]["status"] == "failed" and len(released) == 1


def test_the_wait_grows_and_a_wall_waits_the_hour(tmp_path):
    clock = {"t": 1000.0}
    sched, _, _ = _sched(tmp_path, clock)
    _own_record(sched, ROUTE_DEFERRAL)
    sched.tick()
    clock["t"] += 10
    sched.tick()
    _step(sched, clock)                              # 2nd launch, refused again
    clock["t"] += 10
    sched.tick()
    g = sched.state["grains"][KEY]
    assert g["verify_deferrals"] == 2
    assert g["not_before"] == clock["t"] + min(2 * sched.args.backoff_s,
                                               sched.args.backoff_max_s)
    _own_record(sched, WALL_DEFERRAL)
    _step(sched, clock)
    clock["t"] += 10
    sched.tick()
    assert g["not_before"] >= clock["t"] + S.PROVIDER_WALL_WAIT_S


def test_a_refusal_that_outlasts_the_launches_keeps_the_claim_and_names_the_trace(tmp_path):
    clock = {"t": 1000.0}
    sched, spawned, released = _sched(tmp_path, clock, max_attempts=3)
    trace = _own_record(sched, ROUTE_DEFERRAL)
    sched.tick()
    for _ in range(8):
        _step(sched, clock)
    g = sched.state["grains"][KEY]
    assert len(spawned) == 3 and g["status"] == "failed"
    assert "verify_recoveries" not in g             # never spent on a refusal
    assert g["resumable_trace"] == str(trace)
    assert _journal(sched, "attempts-exhausted")[-1]["trace"] == str(trace)
    assert released == [] and not _journal(sched, "failed")


def test_the_control_a_crash_still_spends_the_recovery_then_releases(tmp_path):
    """Proves the recorder is live: a verifier crash (no deferral named) keeps the old path,
    one recovery, then failed and released."""
    clock = {"t": 1000.0}
    sched, spawned, released = _sched(tmp_path, clock)
    _own_record(sched, None)
    sched.tick()
    for _ in range(4):
        _step(sched, clock)
    g = sched.state["grains"][KEY]
    assert g["status"] == "failed" and g["verify_recoveries"] == 1 and len(spawned) == 2
    assert not _journal(sched, "verify-deferred")
    assert len(released) == 1


def test_a_deferral_left_by_another_round_is_never_waited_on(tmp_path):
    """A record whose verdict is not the reaped one belongs to an earlier round: its
    deferral says nothing about this launch."""
    clock = {"t": 1000.0}
    sched, _, _ = _sched(tmp_path, clock)
    _own_record(sched, ROUTE_DEFERRAL, verdict="verify-reject")
    sched.tick()
    clock["t"] += 10
    sched.tick()
    assert not _journal(sched, "verify-deferred")
    assert S.verify_deferral(None, "verify-error") == ""
    rec = _own_record(sched, ROUTE_DEFERRAL)
    assert S.verify_deferral(rec, "verify-reject") == ""       # not a verify-error reap
    rec.write_text("{not json", encoding="utf-8")
    assert S.verify_deferral(rec, "verify-error") == ""        # never raises


def test_only_a_known_deferral_is_waited_on(tmp_path):
    clock = {"t": 1000.0}
    sched, _, _ = _sched(tmp_path, clock)
    rec = _own_record(sched, "call-failed: something else")
    assert S.verify_deferral(rec, "verify-error") == ""
    _own_record(sched, 42)
    assert S.verify_deferral(rec, "verify-error") == ""


def test_a_resumed_item_waits_on_the_record_next_to_its_trace(tmp_path):
    """A revise_from item writes next to the trace it names (launch_record). The wait reads
    THAT record, and the relaunch re-verifies it instead of paying the revision again."""
    clock = {"t": 1000.0}
    src = tmp_path / "resume" / "issue-1-abc" / "issue-1.o1-src.json"
    src.parent.mkdir(parents=True)
    src.write_text(json.dumps({"issue": 1, "verdict": "verify-reject"}), encoding="utf-8")
    item = {"issue": 1, "notebook": PORT["notebook"], "claim": True,
            "revise_from": src.as_posix()}
    sched, spawned, released = _sched(tmp_path, clock, items=(item,))
    rec = _record(src.parent / "issue-1.json", ROUTE_DEFERRAL)
    sched.tick()
    assert _flag(spawned[0], "--revise-from") == src.as_posix()
    clock["t"] += 10
    sched.tick()
    g = sched.state["grains"][KEY]
    assert g["status"] == "deferred" and g["resume_from"] == str(rec)
    _step(sched, clock)
    cmd = spawned[1]
    assert _flag(cmd, "--verify-from") == str(rec) and "--revise-from" not in cmd
    assert _flag(cmd, "--out-dir") == str(src.parent)
    assert released == []


def test_a_resumed_item_s_crash_is_recovered_from_its_own_record(tmp_path):
    """The recovery read run_trace(), the grain's OWN run dir, where a resumed item never
    writes: its verifier crash went straight to failed and [RELEASED]."""
    clock = {"t": 1000.0}
    src = tmp_path / "resume" / "issue-1-abc" / "issue-1.o1-src.json"
    src.parent.mkdir(parents=True)
    src.write_text(json.dumps({"issue": 1, "verdict": "verify-reject"}), encoding="utf-8")
    item = {"issue": 1, "notebook": PORT["notebook"], "claim": True,
            "revise_from": src.as_posix()}
    sched, spawned, released = _sched(tmp_path, clock, items=(item,))
    rec = _record(src.parent / "issue-1.json", None)
    sched.tick()
    clock["t"] += 10
    sched.tick()
    g = sched.state["grains"][KEY]
    assert g["status"] == "deferred" and g["verify_recoveries"] == 1
    assert g["resume_from"] == str(rec) and released == []


# ---- review round 29/11 (ai-01, po-2024) ------------------------------------------------
# A wall announced to reset at 10:00 UTC+8 on day 0 resets at epoch 7200, about 1 h 43 min
# after the tests' clock: inside the five-hour window, so the wait runs to that reset.
RATE_WALL_AT = RATE_WALL.replace("2026-11-29 08:48:53", "1970-01-01 10:00:00")
WALL_AT_DEFERRAL = d.provider_rate_refusal({"error": RATE_WALL_AT})


def _deferred_once(tmp_path, clock, deferral=ROUTE_DEFERRAL):
    sched, spawned, released = _sched(tmp_path, clock)
    trace = _own_record(sched, deferral)
    sched.tick()                                     # launch: a full build
    clock["t"] += 10
    sched.tick()                                     # reap: verify-error + deferral
    g = sched.state["grains"][KEY]
    assert g["status"] == "deferred" and g["verify_deferrals"] == 1
    return sched, g, trace, spawned


def test_a_verifier_wall_waits_to_the_reset_read_on_the_scheduler_clock(tmp_path):
    """#1996 gave provider_wall_wait the clock as its second argument; called without it,
    the first refused verifier raised inside _reap, before _save_state() (ai-01)."""
    assert ":wall:" in WALL_AT_DEFERRAL
    clock = {"t": 1000.0}
    _, g, _, _ = _deferred_once(tmp_path, clock, WALL_AT_DEFERRAL)
    assert g["not_before"] == 7200.0 + S.PROVIDER_WALL_RESET_MARGIN_S


def test_a_reset_grain_counts_its_refusals_from_zero_again(tmp_path):
    """Both resets (a raised retry generation, a withdraw then re-add) drop the count that
    feeds the wait, as they drop the recoveries (po-2024): the next generation's first
    refusal waits backoff_s, not the old generation's grown step."""
    clock = {"t": 1000.0}
    sched, g, _, _ = _deferred_once(tmp_path, clock)
    g.update({"verify_deferrals": 5, "status": "failed"})
    sched._apply_retry(KEY, g, 1)
    assert g["status"] == "pending" and "verify_deferrals" not in g
    _step(sched, clock)                              # the new generation's launch
    clock["t"] += 10
    sched.tick()                                     # ... refused again
    assert g["verify_deferrals"] == 1
    assert g["not_before"] == clock["t"] + sched.args.backoff_s
    g["verify_deferrals"] = 5
    sched.merge_queue([], "empty")                   # withdrawn
    assert g["status"] == "withdrawn"
    sched.merge_queue([PORT], "back")                # re-added by the operator
    assert g["status"] == "pending" and "verify_deferrals" not in g


def test_the_first_verdict_after_refusals_only_keeps_the_trace(tmp_path):
    """ai-01 (29/11): a deferral sets resume_from, and resumable_trace() read any
    resume_from as a second chance -- the FIRST verify-reject of a draft the verifier had
    never judged then released the claim and its 3-day hold. A refusal names the transport
    or the provider, never the draft: the trace is kept. A crash recovery stays a resume
    (26/11 decision, test_nb_coder_claim_release.py), alone or mixed with refusals."""
    clock = {"t": 1000.0}
    sched, g, trace, _ = _deferred_once(tmp_path, clock)
    _own_record(sched, None, verdict="verify-reject")    # the resumed launch's judgement
    assert S.failure_class("verify-reject") == "content"
    assert g.get("resume_from") == str(trace)
    assert sched.resumable_trace(KEY, PORT, "verify-reject") == trace
    g["verify_recoveries"] = 1                           # a crash was recovered as well
    assert sched.resumable_trace(KEY, PORT, "verify-reject") is None
    g.pop("verify_recoveries")
    g.pop("verify_deferrals")                            # resume_from alone: a crash
    assert sched.resumable_trace(KEY, PORT, "verify-reject") is None
