#!/usr/bin/env python3
"""A --revise-from refused on a trace that was never rejected is never a delivery (18/12).

The driver answers `refused-revise-not-rejected:<content verdict of the prior>` BEFORE any
model call. With <prior> = verify-approved that verdict ENDS with a done suffix, and the
reaper counted the grain `done`: on a stage-5 seat the prior trace is an APPROVED build
that stage 5 never delivered (measured by ai-01:vllm on CoursIA#32861's shape), the state
file read `done` and nothing named the waiting build.

The reaper now reads the prior's own top-level verdict in the launch record. Offline: fake
claims, fake driver, no GitHub. Run: python -m pytest test_nb_coder_revise_not_rejected.py
-q from this directory."""

import json
from pathlib import Path

import pytest

from test_nb_coder_claim_release import (  # noqa: E402
    APPROVED, FakeClaims, S, _Delivery, _events, _sched)

ISSUE, NB = 32861, "SymbolicAI/ArgumentAnalysis/Argumentation-01b-Schemes-Walton-Rust.ipynb"
KEY = f"#{ISSUE}:{NB}"
REFUSED = "refused-revise-not-rejected:verify-approved"
# the top-level verdict of CoursIA#32861's trace (read 18/12 21:1xZ): the verifier approved,
# stage 5 kept the branch unpushed on a red integration guard
STAGE5_REFUSED = "pr-integration-red:twin-parity-changed"


def _prior(tmp_path, **changes):
    """The trace the queue line asks to revise, where the driver leaves it once the
    launch's own record took its name (renamed aside, `kept_as`)."""
    run = tmp_path / "runs" / f"issue-{ISSUE}"
    run.mkdir(parents=True, exist_ok=True)
    kept = run / f"issue-{ISSUE}.pre-revise-20261218T170247Z.json"
    rec = json.loads(json.dumps(APPROVED)) | {"verdict": STAGE5_REFUSED} | changes
    kept.write_text(json.dumps(rec), encoding="utf-8")
    return run, kept


def _launch(run, kept, prior_verdict=None):
    """The refused launch: its record (what the driver writes next to the trace) names the
    prior in `revised_from`; `None` leaves no record at all."""
    rec = None if kept is None else {
        "issue": ISSUE, "verdict": REFUSED, "calls": [], "stages": {},
        "revised_from": {"trace": str(run / f"issue-{ISSUE}.json"),
                         "verdict": prior_verdict or json.loads(kept.read_text(
                             encoding="utf-8"))["verdict"],
                         "started": "2026-12-18T16:15:00+00:00", "mode": "revise",
                         "kept_as": str(kept)}}
    return _Delivery([(rec, REFUSED, 1)])


def _item(run):
    return {"issue": ISSUE, "notebook": NB, "claim": True,
            "revise_from": str(run / f"issue-{ISSUE}.json")}


def _reap(tmp_path, spawn):
    run, _ = _prior(tmp_path)
    sched = _sched(tmp_path, [_item(run)], spawn, FakeClaims(), max_active=1)
    sched.tick()                       # launch: the driver writes its record, refuses
    sched.tick()                       # reap
    return sched, sched.state["grains"][KEY]


# --- the measured hole: an approved build stage 5 never delivered ---------------------

def test_a_refused_revision_of_an_approved_undelivered_build_is_not_done(tmp_path):
    run, kept = _prior(tmp_path)
    claims = FakeClaims()
    sched = _sched(tmp_path, [_item(run)], _launch(run, kept), claims, max_active=1)
    sched.tick()
    sched.tick()
    g = sched.state["grains"][KEY]
    assert g["status"] == "failed", g["status"]
    assert not _events(sched, "completed")
    failed, = _events(sched, "failed")
    assert failed["verdict"] == REFUSED and failed["prior_verdict"] == STAGE5_REFUSED
    assert failed["failure_class"] == S.failure_class(REFUSED)      # unchanged: not re-litigated


def test_that_build_keeps_the_claim_and_names_its_record(tmp_path):
    run, kept = _prior(tmp_path)
    claims = FakeClaims()
    sched = _sched(tmp_path, [_item(run)], _launch(run, kept), claims, max_active=1)
    sched.tick()
    sched.tick()
    g = sched.state["grains"][KEY]
    assert g["status"] == "failed"
    assert claims.releases == [] and not _events(sched, "claim-released")
    skip, = _events(sched, "claim-release-skipped")
    assert skip["reason"] == "approved-build-undelivered" and skip["verdict"] == REFUSED
    assert skip["trace"] == g["deliverable_trace"] == str(kept)
    assert "resumable_trace" not in g            # a revise is not a first content failure


def test_the_record_the_queue_line_names_is_read_when_the_launch_wrote_elsewhere(tmp_path):
    """The #29186 shape: the line names a COPY of an older trace, in another name; the
    driver renames nothing there, so the prior record stays where the line points."""
    copy = tmp_path / "o103" / "resume" / "x" / f"issue-{ISSUE}.o103-src.json"
    copy.parent.mkdir(parents=True)
    copy.write_text(json.dumps(APPROVED | {"verdict": STAGE5_REFUSED}), encoding="utf-8")
    rec = {"issue": ISSUE, "verdict": REFUSED, "calls": [], "stages": {},
           "revised_from": {"trace": str(copy), "verdict": STAGE5_REFUSED, "mode": "revise"}}
    claims = FakeClaims()
    sched = _sched(tmp_path, [_item(copy.parent) | {"revise_from": str(copy)}],
                   _Delivery([(rec, REFUSED, 1)]), claims, max_active=1)
    sched.tick()
    sched.tick()
    g = sched.state["grains"][KEY]
    assert g["status"] == "failed" and claims.releases == []
    assert g["deliverable_trace"] == str(copy)


# --- what stays as before -------------------------------------------------------------

@pytest.mark.parametrize("prior_verdict", [
    "pr-created",          # the grain was delivered: the refusal re-ran a finished grain
    "verify-approved",     # a seat whose last stage is the verify
    "gates-ok", "built-executed-ok", "stage0-only", "stage1-only",
])
def test_a_refused_revision_of_a_finished_grain_stays_done(tmp_path, prior_verdict):
    run, kept = _prior(tmp_path, **({"pr": {"number": 32871}} if prior_verdict == "pr-created" else {}))
    claims = FakeClaims()
    sched = _sched(tmp_path, [_item(run)], _launch(run, kept, prior_verdict), claims, max_active=1)
    sched.tick()
    sched.tick()
    g = sched.state["grains"][KEY]
    assert g["status"] == "done" and "deliverable_trace" not in g
    assert len(_events(sched, "completed")) == 1 and not _events(sched, "failed")
    assert claims.reads == [] and claims.releases == []


def test_an_old_driver_zero_exit_code_does_not_make_it_done_either(tmp_path):
    """The driver returned 0 for that verdict until 18/12: `rc == 0` alone is no delivery."""
    run, kept = _prior(tmp_path)
    claims = FakeClaims()
    sched = _sched(tmp_path, [_item(run)], _Delivery([(_launch(run, kept).steps[0][0], REFUSED, 0)]),
                   claims, max_active=1)
    sched.tick()
    sched.tick()
    g = sched.state["grains"][KEY]
    assert g["status"] == "failed" and claims.releases == [] and g["deliverable_trace"] == str(kept)


@pytest.mark.parametrize("shape", [
    "no-record",        # the launch left nothing to read
    "no-revised_from",  # a record that says nothing about the prior
    "kept-missing",     # the renamed record is gone
    "kept-unreadable",
    "never-approved",   # the prior's last content verdict is not an approval
    "verifier-rejected",
    "no-verify",
    "has-a-pr",         # approved AND delivered before: nothing waits
], ids=["no-record", "no-revised_from", "kept-missing", "kept-unreadable",
        "never-approved", "verifier-rejected", "no-verify", "has-a-pr"])
def test_without_an_approved_waiting_build_behind_it_the_grain_fails_and_releases_as_before(
        tmp_path, shape):
    run, kept = _prior(tmp_path)
    if shape == "never-approved":
        run, kept = _prior(tmp_path, last_content_verdict="gates-ok")
    elif shape == "verifier-rejected":
        run, kept = _prior(tmp_path, verify={"verdict": "reject"})
    elif shape == "no-verify":
        run, kept = _prior(tmp_path, verify=None)
    elif shape == "has-a-pr":
        run, kept = _prior(tmp_path, pr={"number": 32871, "branch": "x"})
    steps = _launch(run, kept).steps
    rec = steps[0][0]
    if shape == "no-record":
        rec = None
    elif shape == "no-revised_from":
        rec = {"issue": ISSUE, "verdict": REFUSED, "calls": [], "stages": {}}
    elif shape == "kept-missing":
        kept.unlink()
    elif shape == "kept-unreadable":
        kept.write_text("{not json", encoding="utf-8")
    claims = FakeClaims()
    sched = _sched(tmp_path, [_item(run)], _Delivery([(rec, REFUSED, 1)]), claims, max_active=1)
    sched.tick()
    sched.tick()
    g = sched.state["grains"][KEY]
    assert g["status"] == "failed", (shape, g["status"])
    assert "deliverable_trace" not in g, shape
    (issue, lane, nb, note), = claims.releases
    assert issue == ISSUE and lane == "myia-ai-01:vllm" and note.startswith("nb_coder:")
    assert not any(e["reason"] == "approved-build-undelivered"
                   for e in _events(sched, "claim-release-skipped"))


def test_the_done_rule_reads_the_prior_verdict_and_nothing_else():
    keeps = S.revise_refusal_keeps_done
    assert keeps({"verdict": "pr-created"}) and keeps({"verdict": "verify-approved"})
    assert keeps({"verdict": " built-executed-ok "})
    for not_done in ({}, None, {"verdict": ""}, {"verdict": "pr-push-failed"},
                     {"verdict": "source-drifted: code"},
                     {"record": "/x", "approved": True}):
        assert not keeps(not_done), not_done
    # the prior is held to the reaper's own rule (DONE_VERDICT_SUFFIXES, a suffix match):
    # a verdict the reaper would have counted done keeps the grain done
    assert S.revise_refusal_keeps_done({"verdict": REFUSED}) is False


def test_the_two_refusal_prefixes_are_not_confused(tmp_path):
    """`refused-revise-no-reservation:<inner>` is unwrapped before classification and keeps
    its own path; only the not-rejected refusal carries a prior to read."""
    assert S.REVISE_NOT_REJECTED_PREFIX == "refused-revise-not-rejected:"
    assert not S.REVISE_NOT_REJECTED_PREFIX.startswith(S.REVISE_REFUSAL_PREFIX)
    wrapped = "refused-revise-no-reservation:refused-claim-not-verified"
    sched, g = _reap(tmp_path, _Delivery([(None, wrapped, 1)]))
    assert g["status"] == "failed"
    assert [e["verdict"] for e in _events(sched, "failed")] == ["refused-claim-not-verified"]
    assert "prior_verdict" not in _events(sched, "failed")[0]


# --- review c0377, point 1: the kept_as chain on a relaunch of the same line ------------

def _refused_launch(run, kept, prior_verdict):
    """A refused launch's own record: it renamed `kept` aside (`kept_as`) and read
    `prior_verdict` at admission -- itself a `refused-*` launch's record when `kept`
    names one, which is the shape of every relaunch of the line but the first."""
    return {"issue": ISSUE, "verdict": REFUSED, "calls": [], "stages": {},
            "revised_from": {"trace": str(run / f"issue-{ISSUE}.json"),
                             "verdict": prior_verdict, "mode": "revise",
                             "kept_as": str(kept)}}


@pytest.mark.parametrize("refusals", [2, 3], ids=["two", "three"])
def test_chained_refused_launches_still_keep_the_approved_build(tmp_path, refusals):
    """Every relaunch of the same queue line renames the PREVIOUS refused launch aside:
    the newest launch's `kept_as` names a `refused-*` launch, not the approved trace. The
    chain is followed to the first non-refused record, or the release would post
    [RELEASED] over a build that waits on disk -- exactly the freeze this PR refuses."""
    run, approved = _prior(tmp_path)
    kept, verdict = approved, STAGE5_REFUSED
    for i in range(refusals - 1):          # every refusal but the live one, renamed aside
        p = run / f"issue-{ISSUE}.pre-revise-20261218T1703{i:02d}Z.json"
        p.write_text(json.dumps(_refused_launch(run, kept, verdict)), encoding="utf-8")
        kept, verdict = p, REFUSED
    claims = FakeClaims()
    sched = _sched(tmp_path, [_item(run)],
                   _Delivery([(_refused_launch(run, kept, verdict), REFUSED, 1)]),
                   claims, max_active=1)
    sched.tick()                           # launch: the driver refuses again
    sched.tick()                           # reap
    g = sched.state["grains"][KEY]
    assert g["status"] == "failed" and not _events(sched, "completed")
    assert claims.releases == [] and not _events(sched, "claim-released")
    skip, = _events(sched, "claim-release-skipped")
    assert skip["reason"] == "approved-build-undelivered"
    assert skip["trace"] == g["deliverable_trace"] == str(approved)


@pytest.mark.parametrize("shape", ["missing", "unreadable", "looping"])
def test_a_chain_that_cannot_be_followed_never_counts_the_grain_done(tmp_path, shape):
    """The chain's last link is the approved trace: gone, garbled, or pointing backwards,
    nothing proves a build waits -- the grain is never done, and the claim is released as
    before (unknown is not an approval)."""
    run, approved = _prior(tmp_path)
    if shape == "missing":
        approved.unlink()
    elif shape == "unreadable":
        approved.write_text("{not json", encoding="utf-8")
    r1 = run / f"issue-{ISSUE}.pre-revise-20261218T170300Z.json"
    kept = r1 if shape == "looping" else approved
    verdict = REFUSED if shape == "looping" else STAGE5_REFUSED
    r1.write_text(json.dumps(_refused_launch(run, kept, verdict)), encoding="utf-8")
    claims = FakeClaims()
    sched = _sched(tmp_path, [_item(run)],
                   _Delivery([(_refused_launch(run, r1, REFUSED), REFUSED, 1)]),
                   claims, max_active=1)
    sched.tick()
    sched.tick()
    g = sched.state["grains"][KEY]
    assert g["status"] == "failed" and not _events(sched, "completed")
    assert "deliverable_trace" not in g
    assert len(claims.releases) == 1
