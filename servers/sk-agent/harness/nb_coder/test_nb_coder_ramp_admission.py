# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Copied verbatim from jsboige/vllm @ 7a09e1caec22441d9402ab25a222206c8905bfe1
# original path: myia_vllm/scripts/adoption/nb_coder/test_nb_coder_ramp_admission.py
# Source of truth is THIS tree since the 22/11 cutover (#4781): fix bugs here. The
# jsboige/vllm copy is frozen at the SHA above: never re-copy it over this tree.
# -----------------------------------------------------------------------------
"""Pins for the admission class of ramp failures (21/11).

Measured 21/11 04:50Z: step 0 of the live conveyor stood at "failures 5>0", and all
five were refused-claim-* verdicts (MGS-25 not-verified, MGS-28/MGS-29/Search-11
check-not-scoped, Sudoku-05 held by po-2024). The driver refuses those grains at its
claim step, before any model call: they cost the engine nothing and say nothing about
its capacity. They now neither prove a served run nor block the promotion. Sudoku-05
alone would otherwise have held the ramp for as long as po-2024 holds the notebook.
"""
import importlib.util
import json
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("nb_coder_scheduler", HERE / "nb_coder_scheduler.py")
S = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(S)


def item(n):
    return {"issue": n, "notebook": f"Dir/N{n}.ipynb"}


def _sched(tmp_path, items, verdicts, clock, **over):
    """verdicts: (verdict, rc) of successive launches; later launches stay in flight."""
    q = tmp_path / "queue.jsonl"
    q.write_text("\n".join(json.dumps(x) for x in items) + "\n", encoding="utf-8")
    args = S.parse_args(["--queue", str(q), "--state-dir", str(tmp_path / "state"),
                         "--repo", "D:/CoursIA", "--ramp", "1,2"])
    for k, v in over.items():
        setattr(args, k, v)
    queue = list(verdicts)

    def spawn(cmd):
        if not queue:
            return S.FakeProc(done_after=10**6)
        verdict, rc = queue.pop(0)
        return S.FakeProc(verdict=verdict, rc=rc, done_after=0)

    sched = S.Scheduler(args, spawn=spawn, gate=lambda: {"verdict": "green", "running": 0},
                        sleep=lambda s=0: None, clock=lambda: clock["t"],
                        probe=lambda pid: None)
    sched.merge_queue(*S.load_queue(q))
    return sched


def _drive(sched, clock, ticks):
    for _ in range(ticks):
        clock["t"] += 1
        sched.tick()


def _events(sched, kind):
    return [e for e in (json.loads(l) for l in
                        (sched.state_dir / "scheduler.jsonl").read_text().splitlines())
            if e["kind"] == kind]


# Every refused-claim verdict the driver returns (nb_coder_driver.py claim step).
ADMISSION_VERDICTS = [
    "refused-claim-implicit-occupation",
    "refused-claim-held-by-another-lane",
    "refused-claim-not-qualified:RELACHEE",
    "refused-claim-check-broken",
    "refused-claim-check-not-scoped",
    "refused-claim-post-failed",
    "refused-claim-not-verified",
    # the stage-5 preflight (ms#1912 review, 24/11): the delivery branch of this grain
    # is already there -- kept local, or already on origin
    "refused-branch-held:local",
    "refused-branch-held:pushed",
]


@pytest.mark.parametrize("verdict", ADMISSION_VERDICTS)
def test_refused_claim_verdicts_classify_as_admission(verdict):
    assert S.failure_class(verdict) == "admission"


@pytest.mark.parametrize("verdict", [
    # a prefix match only: a verdict merely CONTAINING the word is not admission
    "x-refused-claim-check-not-scoped", "refused-spec-plan-unusable",
    "refused-revise-not-rejected:verify-reject"])
def test_admission_is_a_prefix_match(verdict):
    assert S.failure_class(verdict) != "admission"


def test_admission_refusals_do_not_block_the_promotion(tmp_path):
    clock = {"t": 1000.0}
    sched = _sched(tmp_path, [item(i) for i in (1, 2, 3, 4, 5)],
                   [("refused-claim-held-by-another-lane", 1), ("built-executed-ok", 0),
                    ("refused-claim-check-not-scoped", 1), ("built-executed-ok", 0)],
                   clock, ramp_min_done=2, ramp_green_s=0)
    _drive(sched, clock, 6)
    assert sched.state["ramp"]["max_active"] == 2, sched.state.get("last_promotion_block")
    report = sched.state["ramp_history"][-1]
    assert report["done"] == 2 and report["failed"] == 0
    assert report["admission_failed"] == 2 and report["content_failed"] == 0


def test_admission_refusals_alone_are_not_served_runs(tmp_path):
    clock = {"t": 1000.0}
    sched = _sched(tmp_path, [item(i) for i in (1, 2, 3)],
                   [("refused-claim-not-verified", 1), ("refused-claim-post-failed", 1)],
                   clock, ramp_min_done=1, ramp_green_s=0)
    _drive(sched, clock, 4)
    block = sched.state.get("last_promotion_block") or ""
    assert sched.state["ramp"]["max_active"] == 1
    assert "failures" not in block
    assert "served 0/1 (done 0 + content-failed 0)" in block
    assert sched.state["ramp"]["admission_failed"] == 2
    assert sched.state["ramp"]["failed"] == 0


def test_the_failed_event_carries_the_admission_class_and_the_grain_stays_failed(tmp_path):
    clock = {"t": 1000.0}
    sched = _sched(tmp_path, [item(1), item(2)],
                   [("refused-claim-check-not-scoped", 1), ("stage2-timeout:0", 1)], clock,
                   ramp=[2], ramp_min_done=9, ramp_green_s=0)
    _drive(sched, clock, 3)
    classes = {e["key"]: e["failure_class"] for e in _events(sched, "failed")}
    assert classes == {"#1:Dir/N1.ipynb": "admission", "#2:Dir/N2.ipynb": "run"}
    assert sched.state["grains"]["#1:Dir/N1.ipynb"]["status"] == "failed"
    ramp = sched.state["ramp"]
    assert ramp["admission_failed"] == 1 and ramp["failed"] == 1


def test_a_refusal_recorded_before_the_class_reclassifies_from_its_verdict(tmp_path):
    """The live state of 21/11: five refusals counted as run failures by the old code."""
    clock = {"t": 1000.0}
    sched = _sched(tmp_path, [item(1), item(2)], [], clock)
    ramp = sched.state["ramp"]
    ramp.pop("admission_failed")
    ramp["failed"] = 1
    sched.state["grains"]["#1:Dir/N1.ipynb"].update(
        {"status": "failed", "ramp_failed_ts": ramp["step_started"] + 1,
         "last_verdict": "refused-claim-held-by-another-lane"})
    sched._maybe_promote(1, clock["t"])
    assert ramp["failed"] == 0 and ramp["admission_failed"] == 1
    assert "failures" not in (sched.state.get("last_promotion_block") or "")


# --- 03/12: a GitHub outage on the claim guard is a WAIT, not an admission failure
# The four grains burned that day (CoursIA#29799, #29803, #29808, #29805) were
# counted as admission failures and their claims were [RELEASED] for a GitHub
# outage. The deferral must cost the ramp nothing and must not release the claim.
# One definition, no recopy (review 05/12): the scheduler's own constant, whose
# equality with the driver's is pinned in test_nb_coder_rate_limit.py (loading the
# driver here would pull `mcp` into a test that needs only the scheduler).
TRANSIENT = S.CLAIM_GUARD_TRANSIENT_VERDICT


def test_a_guard_outage_is_not_an_admission_failure():
    assert S.failure_class(TRANSIENT) != "admission"
    assert S.failure_class(TRANSIENT) != "content"
    # it IS a deferral: the scheduler waits and re-launches
    assert TRANSIENT.startswith(S.DEFERRED_VERDICT_PREFIXES)
    assert any(p == TRANSIENT for p in S.DEFERRED_VERDICT_PREFIXES)


def test_a_guard_outage_defers_the_grain_and_leaves_the_ramp_untouched(tmp_path):
    clock = {"t": 1000.0}
    sched = _sched(tmp_path, [item(1)], [(TRANSIENT, 1)], clock,
                   ramp_min_done=1, ramp_green_s=0)
    _drive(sched, clock, 2)
    g = sched.state["grains"]["#1:Dir/N1.ipynb"]
    assert g["status"] == "deferred"
    ramp = sched.state["ramp"]
    assert ramp["deferred"] == 1
    assert ramp["admission_failed"] == 0 and ramp["failed"] == 0
    assert ramp["content_failed"] == 0 and ramp["done"] == 0
    # and no claim was released for a grain that did nothing wrong
    assert not _events(sched, "claim-released")


def test_the_wrapped_revise_verdict_of_an_outage_is_a_deferral(tmp_path):
    """The driver's --revise-from path wraps its inner verdict:
    `refused-revise-no-reservation:<inner>` (measured 03/12 on the four grains).
    The scheduler unwraps it before classifying, so an outage inside the wrap is
    still a deferral."""
    clock = {"t": 1000.0}
    wrapped = f"{S.REVISE_REFUSAL_PREFIX}{TRANSIENT}"
    sched = _sched(tmp_path, [item(1)], [(wrapped, 1)], clock,
                   ramp_min_done=1, ramp_green_s=0)
    _drive(sched, clock, 2)
    g = sched.state["grains"]["#1:Dir/N1.ipynb"]
    assert g["status"] == "deferred"
    assert g["last_verdict"] == TRANSIENT
    ramp = sched.state["ramp"]
    assert ramp["deferred"] == 1
    assert ramp["admission_failed"] == 0 and ramp["failed"] == 0


def test_a_revision_refused_on_its_notebook_before_the_round_is_an_admission_failure():
    """ms#2294 (21/12, review NanoClaw P2): the notebook refusals of a post-delivery
    revision are decided at admission, before any kernel or model call -- the engine was
    never asked. They were a run failure (one that holds the ramp) when they came after
    the round; they are an admission failure now, like every refusal that costs the
    engine nothing."""
    for verdict in ("refused-pr-revision-notebook:delivered-unreadable",
                    "refused-pr-revision-notebook:delivered-format",
                    "refused-pr-revision-notebook:cell-count:delivered=5,pre-revision=4",
                    "refused-pr-revision-notebook:revised-cell-out-of-range:9"):
        assert S.failure_class(verdict) == "admission"
    # a prefix, never a word the verdict merely contains
    assert S.failure_class("x-refused-pr-revision-notebook:y") != "admission"
