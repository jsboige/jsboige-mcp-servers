# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Copied verbatim from jsboige/vllm @ 7a09e1caec22441d9402ab25a222206c8905bfe1
# original path: myia_vllm/scripts/adoption/nb_coder/test_nb_coder_driver.py
# Source of truth is THIS tree since the 22/11 cutover (#4781): fix bugs here. The
# jsboige/vllm copy is frozen at the SHA above: never re-copy it over this tree.
# -----------------------------------------------------------------------------
"""Pins for the call-failure classifier (vllm#457, on top of #442's F5).

#442 shipped `call_failure()` with **no test at all** — one file touched, the driver. That
function carries two properties worth freezing: the verdict must name the right REPAIR
(a credential problem and a model-name problem are repaired in different places, by
different people), and a long error must not lose the sentence that explains it.

Every fixture below is a string measured on po-2028:claudish the 16/11 three-model sweep,
not an invented shape — a pin built on a made-up payload protects nothing.

Skipped when `mcp` is not importable (the driver imports the MCP client at load).
"""
import json
import re
import sys
from pathlib import Path

import pytest

pytest.importorskip("mcp")

sys.path.insert(0, str(Path(__file__).resolve().parent))
import nb_coder_driver as d  # noqa: E402


# The real 403 body, verbatim from the luna run's driver.log (em dashes included: they are
# what the proxy emits, and a pin that normalises them stops testing the real string).
_LUNA_403 = (
    'ServiceResponseException: ("<class \'…OpenAIChatCompletion\'> service failed to complete '
    "the prompt\", PermissionDeniedError(\"Error code: 403 - {'error': {'message': 'claudish: "
    "unknown model nb-luna — not found in any provider catalog or routing map (it was "
    "defaulted to the native lane, which this proxy cannot serve: no Anthropic credential) "
    "— use provider@model or a configured alias', 'type': 'permission_error', 'code': "
    'None}}"))'
)


def _verdict(err: str) -> str:
    return d.call_failure({"error": err})


def test_unknown_model_403_is_model_unresolved():
    v = _verdict(_LUNA_403)
    assert v.startswith("model-unresolved: "), v


def test_model_unresolved_wins_over_the_status_code():
    """Both markers are present (403 and 'unknown model'); the body must win.

    This is the whole point of #457: the code is ambiguous (`permission_error` rides 403 on
    the OpenAI wire), the wording is not. A future refactor that checks the code first turns
    this test red without moving the fixture.
    """
    v = _verdict(_LUNA_403)
    assert "auth-failed" not in v


def test_401_invalid_proxy_authentication_is_still_auth_failed():
    """The #441 case must not regress: an unset api_key_env IS a credential problem."""
    v = _verdict("Error code: 401 - invalid proxy authentication")
    assert v.startswith("auth-failed: "), v


def test_timeout_with_a_large_ms_count_is_not_auth():
    """Word boundaries, not substring search: '1401' must never match '401'."""
    v = _verdict("timeout after 1401 ms")
    assert v.startswith("call-failed: "), v


def test_a_port_number_is_not_auth():
    v = _verdict("listening on port 8403")
    assert v.startswith("call-failed: "), v


def test_a_model_unresolved_verdict_names_the_model():
    """The window is centred on the marker: the verdict must carry the word that justifies it.

    Head+tail alone put the model name at char ~185 — past the head slice, before the tail
    slice. The pin found that gap in the fix itself; this assertion is what keeps it closed.
    """
    v = _verdict(_LUNA_403)
    assert "nb-luna" in v, "the verdict lost the model name it is about"
    assert "unknown model" in v


def test_a_long_plain_error_keeps_both_ends():
    """Without a marker: the head names the exception, the tail names the cause."""
    v = _verdict("E" * 300 + " THE ACTUAL CAUSE")
    assert v.startswith("call-failed: EEE"), v
    assert v.endswith("THE ACTUAL CAUSE"), v


def test_the_abbreviated_payload_stays_bounded():
    payload = _verdict(_LUNA_403).removeprefix("model-unresolved: ")
    assert len(payload) <= 160, len(payload)
    assert not payload.startswith(" "), "the window opens mid-token"


def test_the_short_error_is_not_abbreviated():
    v = _verdict("boom")
    assert v == "call-failed: boom"


def test_an_answered_call_returns_no_verdict():
    assert d.call_failure({}) == ""
    assert d.call_failure({"response": "fine"}) == ""


# ---- grain tag (CoursIA's merge gate, 16/11) ----
# The tag is read by TWO guards, and the second one was measured the hard way: the tier guard
# wants `Grain: <TIER>/<GENRE>`, and #10983's guard poses `variation-tag-prev-absent` on a tag
# that declares no predecessor. CoursIA#26943 carried both labels the moment it opened.

def test_grain_tag_is_the_line_the_parser_reads():
    assert d.grain_tag("MED", "myia-po-2028:claudish") == (
        "Grain: MED/notebook-python — lane myia-po-2028:claudish — "
        "prev: none (premier grain)")


def test_auto_is_refused_rather_than_written_silently():
    """The exact string that made every harness PR unmergeable: `auto` is not a tier."""
    with pytest.raises(ValueError):
        d.grain_tag("auto", "myia-po-2028:claudish")


def test_a_predecessor_is_cited_verbatim():
    assert d.grain_tag("LIGHT", "l", prev="MED/tooling #26943") == (
        "Grain: LIGHT/notebook-python — lane l — prev: MED/tooling #26943")


def test_a_prev_that_is_not_a_predecessor_is_refused():
    """`prev:` is read as a CITATION, so a value that is not one must not reach the body."""
    with pytest.raises(ValueError):
        d.grain_tag("MED", "l", prev="auto/notebook-python")
    with pytest.raises(ValueError):
        d.grain_tag("MED", "l", prev="see the previous one")


def test_an_unreadable_history_omits_the_field_rather_than_inventing_one():
    """No predecessor READ is not the same fact as no predecessor EXISTING.

    Writing the exemption here would assert a first grain nobody checked; the guard's label
    is then the true verdict, and the trace records why (see `lane_predecessor`).
    """
    tag = d.grain_tag("MED", "myia-po-2028:claudish", prev=None)
    assert "prev" not in tag
    assert tag == "Grain: MED/notebook-python — lane myia-po-2028:claudish"


def test_nothing_scannable_follows_the_prev_field():
    """The parser takes the first `#N` within 120 chars after `prev: <TIER>/<GENRE>`.

    A trailing `— issue #26804` (this harness's old tag shape) would be READ AS THE PR
    NUMBER: an adjacency verdict against an issue that is not a grain. `prev:` is last.
    """
    tag = d.grain_tag("MED", "l", prev="MED/notebook-python")
    assert tag.endswith("prev: MED/notebook-python")


def test_the_pr_body_is_built_from_the_flag_not_from_a_literal():
    """A pin on the CALL SITE: `grain_tag()` can be perfect and still never be used.

    Reverting the body to its old literal would leave every behavioural pin green — the
    regression lives in a string, so the pin reads the source (house pattern: grep the
    wiring, not the intent).
    """
    src = Path(d.__file__).read_text(encoding="utf-8")
    assert 'f"{grain_tag(args.grain_tier' in src, "the PR body no longer uses the flag"
    assert '"Grain: auto' not in src, "a literal `auto` tier is back in the source"
    # The predecessor reaches the tag from a real read, not from a constant.
    assert "lane_predecessor(repo_slug, args.lane, token)" in src
    assert "prev=prev" in src, "the read predecessor is no longer handed to the tag"


# ---- lane predecessor (vllm#459: `prev:` is lane history, not a value this run knows) ----

def _stub_gh(monkeypatch, prs, rc=0):
    """Replace the `gh` runner: the pins below are about READING, not about GitHub."""
    calls = []

    def fake(args, token=None, timeout=60):
        calls.append(args)
        if rc != 0:
            return rc, "HTTP 502"
        return 0, json.dumps(prs)
    monkeypatch.setattr(d, "gh", fake)
    return calls


def test_a_lane_with_no_earlier_grain_cites_the_documented_exemption(monkeypatch):
    _stub_gh(monkeypatch, [])
    assert d.lane_predecessor("o/r", "myia-po-2028:claudish", None) == d.GRAIN_PREV_FIRST


def test_the_newest_matching_grain_is_the_predecessor(monkeypatch):
    _stub_gh(monkeypatch, [
        {"number": 26950, "body": "Grain: LIGHT/docs — lane myia-po-2028:claudish — prev: none"},
        {"number": 26920, "body": "Grain: DEEP/tooling — lane myia-po-2028:claudish"},
    ])
    assert d.lane_predecessor("o/r", "myia-po-2028:claudish", None) == "LIGHT/docs #26950"


def test_the_predecessor_is_the_highest_number_not_the_first_row(monkeypatch):
    """GitHub's search ordering is not creation order — measured 16/11 on CoursIA, where
    `#26790` came back ABOVE `#26806`. Reading the first row would cite an older grain."""
    _stub_gh(monkeypatch, [
        {"number": 26790, "body": "Grain: MED/notebook-python — lane myia-po-2028:claudish"},
        {"number": 26821, "body": "Grain: MED/notebook-python — lane myia-po-2028:claudish"},
    ])
    assert d.lane_predecessor("o/r", "myia-po-2028:claudish", None) == "MED/notebook-python #26821"


def test_a_sibling_lane_is_not_cited(monkeypatch):
    """The search is a substring match: `lane myia-po-2028:claudish` also returns
    `…:claudish-2`. Citing a sibling's grain would make the adjacency verdict meaningless."""
    _stub_gh(monkeypatch, [
        {"number": 26951, "body": "Grain: DEEP/docs — lane myia-po-2028:claudish-2"},
        {"number": 26949, "body": "Grain: MED/notebook-python — lane myia-po-2028:claudish"},
    ])
    assert d.lane_predecessor("o/r", "myia-po-2028:claudish", None) == "MED/notebook-python #26949"


def test_an_unreadable_history_says_so_instead_of_citing_a_first_grain(monkeypatch):
    _stub_gh(monkeypatch, [], rc=1)
    assert d.lane_predecessor("o/r", "myia-po-2028:claudish", None) is None


def test_a_tag_without_grain_is_not_a_predecessor(monkeypatch):
    _stub_gh(monkeypatch, [
        {"number": 26952, "body": "Fix something. Closes #26804"},
        {"number": 26940, "body": "Grain: MED/notebook-python — lane myia-po-2028:claudish"},
    ])
    assert d.lane_predecessor("o/r", "myia-po-2028:claudish", None) == "MED/notebook-python #26940"


def test_the_cited_pr_number_is_the_pull_request_not_an_issue(monkeypatch):
    """The wrong-pointer pin. The harness's OWN old tag ends `— issue #26804`; reading that
    line must yield the PR it lives in, never the issue it cites."""
    _stub_gh(monkeypatch, [
        {"number": 26943, "body": "Grain: LIGHT/docs — lane myia-po-2028:claudish — issue #26804"},
    ])
    assert d.lane_predecessor("o/r", "myia-po-2028:claudish", None) == "LIGHT/docs #26943"


def test_the_flag_the_pr_body_reads_is_defined_by_the_parser():
    """The OTHER half of the wiring (vllm-c2 review of #481, 18/11): a call-site pin
    cannot see a missing add_argument — a body reading `args.grain_tier` with no
    `--grain-tier` flag raises AttributeError at EVERY stage5, while every unit pin
    stays green. Asserts the definition exists, is unique, keeps its contract, and
    that argparse normalisation (str.upper) accepts a lowercase DEEP."""
    src = Path(d.__file__).read_text(encoding="utf-8")
    assert 'ap.add_argument("--grain-tier"' in src, \
        "the parser no longer defines --grain-tier the PR body reads"
    assert "type=str.upper" in src and "choices=list(GRAIN_TIERS)" in src, \
        "the flag lost its normalisation/choices contract"
    import ast
    tree = ast.parse(src)
    flags = [n.args[0].value for n in ast.walk(tree)
             if isinstance(n, ast.Call) and getattr(n.func, "attr", "") == "add_argument"
             and n.args and isinstance(n.args[0], ast.Constant)
             and n.args[0].value == "--grain-tier"]
    assert flags == ["--grain-tier"], \
        f"expected exactly one --grain-tier definition, found {flags}"
    import argparse as _ap
    p = _ap.ArgumentParser()
    p.add_argument("--grain-tier", type=str.upper,
                   choices=list(d.GRAIN_TIERS), default="MED")
    assert p.parse_args(["--grain-tier", "deep"]).grain_tier == "DEEP"


def test_grain_tag_round_trips_through_the_coursia_parser():
    """Read by the CONSUMER, not by a copy of its grammar. Skipped where CoursIA is absent."""
    coursia = Path(r"D:\dev\CoursIA\scripts")
    if not (coursia / "grain_tag.py").is_file():
        pytest.skip("CoursIA checkout absent on this seat")
    sys.path.insert(0, str(coursia))
    import grain_tag as g  # noqa: E402

    parsed = g.parse_grain_tag(d.grain_tag("LIGHT", "myia-po-2028:claudish"))
    assert parsed["tier"] == "LIGHT"
    assert parsed["genre"] == "notebook-python"
    assert parsed["lane"] == "myia-po-2028:claudish"


def test_the_prev_field_round_trips_through_the_coursia_parser():
    """Both shapes reach the guard as what they claim: an exemption, and a citation."""
    coursia = Path(r"D:\dev\CoursIA\scripts")
    if not (coursia / "grain_tag.py").is_file():
        pytest.skip("CoursIA checkout absent on this seat")
    sys.path.insert(0, str(coursia))
    import grain_tag as g  # noqa: E402

    first = g.parse_prev(d.grain_tag("MED", "myia-po-2028:claudish"))
    assert first["exempt"] is True, "the documented exemption must not be labelled"

    cited = g.parse_prev(d.grain_tag("MED", "myia-po-2028:claudish",
                                     prev="LIGHT/docs #26943"))
    assert cited["present"] is True
    assert (cited["tier"], cited["genre"], cited["pr_number"]) == ("LIGHT", "docs", 26943)


# ---- creation plan addressing (vllm#486, measured on CoursIA#27106 rerun) ----

def test_an_unaddressed_creation_plan_names_every_problem_before_building():
    cells = [{"type": "markdown"}, {"idx": "bad"}, {"idx": 99},
             {"idx": 1}, {"idx": 1}]
    errors = d.creation_plan_addressing(cells, 3)
    assert len(errors) == 5, errors
    assert errors[0] == "position 0: missing/non-integer idx"
    assert errors[1] == "position 1: missing/non-integer idx"
    assert "outside 0..2" in errors[2]
    assert errors[3] == "position 4: duplicate idx 1"
    assert errors[4].startswith("coverage: 2 source cell(s) unaddressed")


def test_a_well_formed_but_incomplete_plan_is_refused():
    """CoursIA#27305 (23/11, Terra): 10 in-bounds, duplicate-free idx for a 36-cell
    source passed validation and the grain died stage2-empty-segment on a plan the
    model itself contested as truncated. Addressing is necessary, not sufficient:
    the plan must COVER the source, else the port ships truncated."""
    cells = [{"idx": i, "cell_type": "markdown"} for i in range(10)]
    errors = d.creation_plan_addressing(cells, 36)
    assert len(errors) == 1 and errors[0].startswith("coverage: 26 source cell(s)")
    assert "10, 11, 12" in errors[0]
    assert d.creation_plan_addressing(cells, 10) == []


def test_a_fully_addressed_creation_plan_is_accepted():
    cells = [{"idx": 0, "cell_type": "markdown"},
             {"idx": 1, "cell_type": "code"}, {"idx": 2, "cell_type": "markdown"}]
    assert d.creation_plan_addressing(cells, 3) == []


def test_an_empty_creation_plan_is_not_a_valid_noop():
    assert d.creation_plan_addressing([], 35) == ["cells is empty"]


def test_create_segments_refuses_before_any_model_call():
    """The regression is the CALL COUNT, not merely a nicer final verdict."""
    import asyncio
    from types import SimpleNamespace
    rec = {}
    args = SimpleNamespace(max_tokens=100)
    src = Path(d.__file__).read_text(encoding="utf-8")
    fn = src.split("async def create_segments", 1)[1].split("\ndef ", 1)[0]
    guard = fn.index("addressing_errors = creation_plan_addressing")
    ask = fn.index("async def ask_tranche")
    assert guard < ask, "an unaddressable plan can still pay for a build call"
    # No session needed: reaching a model call would fail on this sentinel.
    built = asyncio.run(d.create_segments(None, args, rec, None,
                                          [{"type": "markdown"}], 35, ""))
    assert built == {}
    assert rec["verdict"] == "stage1-unaddressable-creation-plan"
    assert rec["creation_plan_addressing_errors"]


def test_an_overrunning_plan_gets_one_bounded_repair_then_the_verdict(monkeypatch):
    """CoursIA#27580 (20/11): 24 plan entries for a 22-cell source (idx 22/23 outside).

    The re-ask is bounded to ONE turn, and a repair that still overruns never reaches
    the build path — the pin on the CALL COUNT is what keeps that true. The fake repair
    answers a DIFFERENT invalid plan (idx 1/21/40): a mutant that returns None from
    repair_creation_plan would leave errors_after == ["cells is empty"], so asserting
    the repaired plan's OWN defects is what makes that mutant red."""
    import asyncio
    from types import SimpleNamespace
    rec = {}
    args = SimpleNamespace(max_tokens=100)
    seen = []

    async def fake_call(session, args_, rec_, stage, prompt, conv, max_tokens=None):
        seen.append(stage)
        return {"response": '```json\n{"cells": [{"idx": 1}, {"idx": 21}, {"idx": 40}]}\n```',
                "conversation_id": "conv-1"}

    monkeypatch.setattr(d, "sk_call_retry", fake_call)
    plan_cells = [{"idx": 0}, {"idx": 22}]
    built = asyncio.run(d.create_segments(object(), args, rec, "conv-1",
                                          plan_cells, 22, ""))
    assert built == {}
    assert seen == ["1-plan-repair"], "exactly one repair turn, never a build call"
    assert rec["verdict"] == "stage1-unaddressable-creation-plan"
    assert rec["creation_plan_repair"]["kept"] is False
    after = rec["creation_plan_repair"]["errors_after"]
    assert any("idx 40" in e for e in after), f"the repaired plan's own defects: {after}"
    assert not any("idx 22" in e for e in after), "pre-repair errors must not be recycled"
    assert plan_cells == [{"idx": 0}, {"idx": 22}], "a failed repair changes nothing"


def test_a_repaired_plan_is_the_one_that_gets_built(monkeypatch):
    """A successful repair replaces the plan IN PLACE: the build loop must read the
    repaired cells, and rec['plan'] keeps the model's first answer as the trace."""
    import asyncio
    from types import SimpleNamespace

    class BuildReached(Exception):
        pass

    rec = {}
    args = SimpleNamespace(max_tokens=100)
    stages = []

    async def fake_call(session, args_, rec_, stage, prompt, conv, max_tokens=None):
        stages.append(stage)
        if stage.startswith("2-build"):
            raise BuildReached()
        # The repair must now be COMPLETE (#27305): a partially-repaired plan
        # (2 cells for a 22-cell source) is refused by the coverage rule, never
        # built. The model answers the coverage error with the full plan.
        cells = ", ".join(f'{{"idx": {i}}}' for i in range(22))
        return {"response": f'```json\n{{"cells": [{cells}]}}\n```',
                "conversation_id": "conv-1"}

    monkeypatch.setattr(d, "sk_call_retry", fake_call)
    plan_cells = [{"idx": 0}, {"idx": 22}]
    with pytest.raises(BuildReached):
        asyncio.run(d.create_segments(object(), args, rec, "conv-1", plan_cells, 22, ""))
    assert plan_cells == [{"idx": i} for i in range(22)]
    assert stages[0] == "1-plan-repair"
    assert stages[1].startswith("2-build"), "the build runs on the REPAIRED plan"


def test_a_repair_tour_that_never_answered_is_named_as_such(monkeypatch):
    """vllm 6c1ca772ef (follow-up to vllm#519, signaled by ai-01 21/11): when the one
    plan-repair tour dies on a time budget, the trace must NOT read like a model that
    answered badly. The empty re-validation is skipped: errors_after IS errors_before --
    the original defect stands, and the status names the dead call."""
    import asyncio
    from types import SimpleNamespace
    rec = {}
    args = SimpleNamespace(max_tokens=100)
    seen = []

    async def fake_call(session, args_, rec_, stage, prompt, conv, max_tokens=None):
        seen.append(stage)
        return {"error": "APITimeoutError: Request timed out after 1401 ms",
                "conversation_id": "conv-1"}

    monkeypatch.setattr(d, "sk_call_retry", fake_call)
    plan_cells = [{"idx": 0}, {"idx": 22}]
    built = asyncio.run(d.create_segments(object(), args, rec, "conv-1",
                                          plan_cells, 22, ""))
    assert built == {}
    assert seen == ["1-plan-repair"], "the dead tour is the only call, never a build"
    assert rec["verdict"] == "stage1-unaddressable-creation-plan"
    repair = rec["creation_plan_repair"]
    assert repair["status"] == "call-failed"
    assert "APITimeoutError" in repair["failure"], "the failure excerpt names the cause"
    after = repair["errors_after"]
    assert after == repair["errors_before"], "no invented errors from an empty re-validation"
    assert repair["kept"] is False
    assert any("idx 22" in e for e in after), "the ORIGINAL defect stands, named as such"
    assert plan_cells == [{"idx": 0}, {"idx": 22}]
    assert "creation_plan_seq_fill" not in rec, "nothing was answered to be seq-fill"


@pytest.mark.parametrize("error, failure", [
    ("401 invalid proxy authentication", "auth-failed"),
    ("claudish: unknown model nb-luna -- not found in any provider catalog", "model-unresolved"),
])
def test_a_dead_repair_tour_names_its_class_through_call_failure(monkeypatch, error, failure):
    """The failure excerpt is `call_failure`'s: a dead credential or an unresolved model
    keeps the class that sends the operator after the wiring, not after the model."""
    import asyncio
    from types import SimpleNamespace
    rec = {}

    async def fake_call(session, args_, rec_, stage, prompt, conv, max_tokens=None):
        return {"error": error, "conversation_id": "conv-1"}

    monkeypatch.setattr(d, "sk_call_retry", fake_call)
    built = asyncio.run(d.create_segments(object(), SimpleNamespace(max_tokens=100), rec,
                                          "conv-1", [{"idx": 0}, {"idx": 22}], 22, ""))
    assert built == {}
    repair = rec["creation_plan_repair"]
    assert repair["status"] == "call-failed" and repair["failure"].startswith(failure + ":")
    assert repair["errors_after"] == repair["errors_before"]


@pytest.mark.parametrize("error, prefix", [
    ("capacity gate refused dispatch (verdict yellow); retry after 3600s",
     "deferred-by-capacity-gate"),
    ("Error code: 429 - {'error': {'type': 'rate_limit_error'}}", "deferred-by-provider-rate-limit"),
    ("APIConnectionError: Connection error.", "deferred-by-endpoint-unreachable"),
])
def test_a_refused_repair_tour_defers_and_judges_nothing(monkeypatch, error, prefix):
    """The defer contract applies to the repair tour too, read through the same
    `defer_refusal` as every stage-1 call site (vllm read the capacity gate alone): a
    refusal that says RETRY makes the grain DEFERRED, never terminal -- the verdict is
    the bare scheduler one, and nothing is re-validated, kept or built."""
    import asyncio
    from types import SimpleNamespace
    rec = {}

    async def fake_call(session, args_, rec_, stage, prompt, conv, max_tokens=None):
        return {"error": error, "conversation_id": "conv-1"}

    monkeypatch.setattr(d, "sk_call_retry", fake_call)
    plan_cells = [{"idx": 0}, {"idx": 22}]
    built = asyncio.run(d.create_segments(object(), SimpleNamespace(max_tokens=100), rec,
                                          "conv-1", plan_cells, 22, ""))
    assert built == {}
    assert rec["verdict"].startswith(prefix), rec["verdict"]
    # errors_before is the plan's own, read from the function that judges it (main reports
    # the overrun AND the coverage it leaves, #27305): the record carries that list and
    # nothing derived from it -- no errors_after, no `kept`, no failure excerpt.
    before = d.creation_plan_addressing([{"idx": 0}, {"idx": 22}], 22)
    assert before and any("idx 22" in e for e in before)
    assert rec["creation_plan_repair"] == {"status": "deferred", "errors_before": before}
    assert plan_cells == [{"idx": 0}, {"idx": 22}]


@pytest.mark.parametrize("answer", ["je ne peux pas produire de JSON ici", "   "])
def test_an_unreadable_repair_answer_keeps_the_original_defect(monkeypatch, answer):
    """A tour that answers something that is not a plan -- non-JSON, or nothing -- is
    `unparseable`, not 'the model repaired badly': the verdict stays terminal on the
    ORIGINAL plan defects, and both error sets name them."""
    import asyncio
    from types import SimpleNamespace
    rec = {}

    async def fake_call(session, args_, rec_, stage, prompt, conv, max_tokens=None):
        return {"response": answer, "conversation_id": "conv-1"}

    monkeypatch.setattr(d, "sk_call_retry", fake_call)
    built = asyncio.run(d.create_segments(object(), SimpleNamespace(max_tokens=100), rec,
                                          "conv-1", [{"idx": 0}, {"idx": 22}], 22, ""))
    assert built == {}
    assert rec["verdict"] == "stage1-unaddressable-creation-plan"
    repair = rec["creation_plan_repair"]
    assert repair["status"] == "unparseable" and repair["kept"] is False
    assert repair["errors_after"] == repair["errors_before"]
    assert any("idx 22" in e for e in repair["errors_after"])
    assert "failure" not in repair


def test_the_repair_prompt_names_the_exact_source_range():
    prompt = d.creation_plan_repair_prompt(["position 22: idx 22 outside 0..21"], 22)
    assert "0..21" in prompt and "idx 22 outside" in prompt
    assert "une entrée par cellule source" in prompt


def test_an_empty_cell_assembly_never_reaches_apply_create():
    src = Path(d.__file__).read_text(encoding="utf-8")
    run = src.split("async def run(", 1)[1].split("\nasync def ", 1)[0]
    assert 'if not built or not built.get("cells"):' in run
    guard = run.index('if not built or not built.get("cells"):')
    applied = run.index("rec[\"apply\"] = apply_create", guard)
    assert guard < applied
# ---- creation kernel selection (vllm#484, measured on CoursIA#27106) ----

def test_creation_execution_uses_the_canonical_twin_kernelspec():
    """A C# target is absent, so its GameTheory path defaults to python3. The C# twin's
    metadata is the only source that names the deliverable's actual execution kernel.

    Wiring pin, deliberately: unit-testing series_kernel() alone would miss the real bug,
    which was the driver choosing it BEFORE reading create_metadata. The call-site order
    and assignment are what keep execution, repair, stripping and the PR trace coherent.
    """
    src = Path(d.__file__).read_text(encoding="utf-8")
    run = src.split("async def run(", 1)[1].split("\nasync def ", 1)[0]
    selection = run.split("kernel = series_kernel", 1)[1].split('rec["kernel"]', 1)[0]
    assert "if create_mode:" in selection
    assert "series_canonical_meta(wt_path, args.notebook)" in selection
    assert '(twin_meta.get("kernelspec") or {}).get("name")' in selection
    assert 'kernel["kernel_name"] = twin_kernel' in selection
    assert 'kernel["kernel_source"] = "canonical-twin-kernelspec"' in selection
    assignment = next(line for line in selection.splitlines()
                      if 'kernel["kernel_name"] = twin_kernel' in line)
    guard = next(line for line in selection.splitlines()
                 if "if twin_kernel:" in line)
    assert guard.endswith("if twin_kernel:"), "the twin selection is no longer reachable"
    assert selection.index(guard) < selection.index(assignment)


def test_creation_metadata_and_execution_read_the_same_twin():
    """Do not grow two independent metadata reads that could select different kernels."""
    src = Path(d.__file__).read_text(encoding="utf-8")
    run = src.split("async def run(", 1)[1].split("\nasync def ", 1)[0]
    assert run.count("series_canonical_meta(wt_path, args.notebook)") == 1, (
        "creation reads the twin twice; selection and delivered metadata can diverge")
    assert '\n                meta = series_canonical_meta(wt_path, args.notebook)' not in run
    assert ('rec["create_metadata"] = {"kernelspec": '
            '(twin_meta.get("kernelspec") or {}).get("name")') in run


def test_explicit_kernel_override_still_wins_at_every_execution_site():
    src = Path(d.__file__).read_text(encoding="utf-8")
    assert src.count('args.kernel_override or kernel["kernel_name"]') == 3
# ---- banner strip variant (vllm#482, measured on the #27104 verify) ----

def test_the_banner_strip_covers_the_discovery_bootstrap():
    """#27104: the probe-only strip reported ok while the committed cell-3 output
    still carried the DISCOVERY bootstrap (dotnet-interactive-this-cell) — the
    verify rejected it MAJOR. The deliverable is stripped --variant both; the
    probe-only calibration of #22728 binds the COMMITTED-corpus guard, never a
    fresh deliverable. Source pin: the wiring is a CLI argument list."""
    src = Path(d.__file__).read_text(encoding="utf-8")
    fn = src.split("def strip_dotnet_banner", 1)[1].split("\ndef ", 1)[0]
    assert '"--variant", "both"' in fn, \
        "the strip lost the discovery variant — a creation-mode notebook keeps its banner"


def test_stage5_commit_carries_its_own_identity(tmp_path, monkeypatch):
    """ms#1813 regression, upstreamed here after two re-copies dropped it from the
    sk-agent harness: a CI runner has NO user.name/user.email configured and the
    stage5 commit is the first commit of a fresh worktree — git dies "Author
    identity unknown" and the whole grain fails at the last step, after every
    token was spent.

    Hermetic: GIT_CONFIG_GLOBAL points at an EMPTY file and the system config is
    off, so the driver's own `-c` pairs are the only possible identity source. A
    mutant that drops them fails the commit and never reaches pr-created."""
    import os
    import subprocess
    from types import SimpleNamespace

    def sh(*cmd, cwd=None):
        p = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", cwd=cwd)
        assert p.returncode == 0, (cmd, p.stderr)
        return p.stdout

    nb_rel = "Series/N-CSharp.ipynb"
    origin = tmp_path / "origin.git"
    origin.mkdir()
    sh("git", "init", "--bare", str(origin), cwd=origin)
    wt = tmp_path / "wt"
    wt.mkdir()
    sh("git", "init", cwd=wt)
    sh("git", "checkout", "-b", "main", cwd=wt)
    sh("git", "remote", "add", "origin", str(origin), cwd=wt)
    (wt / "README.md").write_text("x", encoding="utf-8")
    sh("git", "add", "README.md", cwd=wt)
    sh("git", "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "init", cwd=wt)

    empty_cfg = tmp_path / "empty-gitconfig"
    empty_cfg.write_text("", encoding="utf-8")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(empty_cfg))
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    for var in ("GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL",
                "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"):
        monkeypatch.delenv(var, raising=False)

    out_dir = tmp_path / "out"
    out_dir.mkdir()
    built_nb = out_dir / "built.ipynb"
    built_nb.write_text("{}", encoding="utf-8")
    (wt / "Series").mkdir()

    args = SimpleNamespace(
        issue=27102, notebook=nb_rel, pr_branch="nbcoder/ident-27102", agent="producer",
        verifier_agent="critic", grain_tier="MED", lane="myia-po-2028:claudish",
        pr_base="main", pr_repo="jsboige/CoursIA", out_dir=str(out_dir))
    rec = {"plan": {"plan": []}, "verify": {"verdict": "approve", "model_used": "glm-5.3",
                                            "conversation_id": "v", "findings": []},
           "kernel": {"kernel_name": ".net-csharp"}, "execution": [1], "c2": {"sequential": True},
           "calls": [], "conversation_id": "p"}

    monkeypatch.setattr(d, "lane_predecessor",
                        lambda *a, **k: "MED/notebook-dotnet #27256")

    def fake_gh(argv, token=None, timeout=60):
        if argv[1].endswith("/pulls"):
            return 0, json.dumps({"number": 27998, "html_url": "pr-url"})
        return 0, "{}"
    monkeypatch.setattr(d, "gh", fake_gh)

    d.stage5_pr(args, rec, wt, built_nb, {"issue": 27102}, None)

    assert rec["verdict"] == "pr-created", rec.get("pr")
    assert [s["name"] for s in rec["stage5_steps"]] == [
        "authentication", "source_drift_and_base", "branch_and_notebook", "integration",
        "integration_commit", "repo_guards", "pre_push_checks", "push", "pr_and_comment",
    ]
    assert all(s["elapsed_s"] >= 0 for s in rec["stage5_steps"])
    author = sh("git", "-C", str(wt), "log", "-1", "--format=%an <%ae>")
    assert author.strip() == "nb-coder <nb-coder@nb-coder.invalid>"
    # <login>@users.noreply.github.com is attributed by GitHub to the REAL account
    # NB-Coder (id 54853046) — .invalid (RFC 2606) can never collide (vllm-a9).
    # Both commit attempts (primary + the pre-commit auto-fix retry) carry it: a
    # source pin, because the retry path only runs when a hook rewrites. The
    # twin-parity commit is `nb_coder_integrate.commit_registry`'s, same identity.
    src = Path(d.__file__).read_text(encoding="utf-8")
    fn = src.split("def stage5_pr", 1)[1].split("\ndef ", 1)[0]
    assert fn.count("*_GIT_IDENTITY") == 2, "a commit site lost its identity"
    assert d._load_integrate_module().GIT_IDENTITY == d._GIT_IDENTITY


# ---- stage5 commit retry after a pre-commit auto-fixer (CoursIA #27113 + #27102) ----

def test_stage5_retries_add_commit_once_when_a_prefix_hook_rewrites_the_file(tmp_path):
    """Measured 2/2 on fresh .ipynb grains (w1f3 #27113, w1g #27102): a pre-commit
    auto-fixer hook rewrites the staged notebook and FAILS the first commit, leaving
    status `AM`; the single-shot driver recorded pr-git-failed and both grains had
    to be salvaged by hand (re-add + re-commit, hooks all-Pass on the replay).

    Behavioral pin on a REAL git repo with a simulated auto-fixer hook: the retry
    must (a) happen exactly once, (b) re-add the FIXED file — the committed content
    carries the hook's marker, which is what distinguishes a re-add from committing
    the stale index, (c) reach pr-created. A blocking hook (rewrites nothing) keeps
    failing on the replay — covered by the bounded single retry, asserted here by
    the absence of a second commit attempt after a clean non-AM failure path.
    """
    import os
    import subprocess
    from types import SimpleNamespace

    def sh(*cmd, cwd=None):
        p = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", cwd=cwd)
        assert p.returncode == 0, (cmd, p.stderr)
        return p.stdout

    nb_rel = "Series/N-CSharp.ipynb"
    origin = tmp_path / "origin.git"
    origin.mkdir()
    sh("git", "init", "--bare", str(origin), cwd=origin)
    wt = tmp_path / "wt"
    wt.mkdir()
    sh("git", "init", cwd=wt)
    sh("git", "checkout", "-b", "main", cwd=wt)
    sh("git", "remote", "add", "origin", str(origin), cwd=wt)
    (wt / "README.md").write_text("x", encoding="utf-8")
    sh("git", "add", "README.md", cwd=wt)
    sh("git", "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "init", cwd=wt)
    # Simulated auto-fixer: rewrites the file on disk WITHOUT re-staging, exits 1
    # the first time only -- like the real CoursIA hooks, it passes on the replay
    # because the defect it fixes is already gone from the fixed file.
    hook = wt / ".git" / "hooks" / "pre-commit"
    nb_in_wt = wt / nb_rel
    hook.write_text(
        "#!/bin/sh\n"
        f'if ! grep -q autofix-marker -- "{nb_in_wt}"; then\n'
        f'  printf "autofix-marker\n" >> "{nb_in_wt}"\n'
        '  echo "auto-fixer rewrote the staged file" >&2\n'
        "  exit 1\n"
        "fi\n"
        "exit 0\n", encoding="utf-8", newline="\n")
    os.chmod(hook, 0o755)

    out_dir = tmp_path / "out"
    out_dir.mkdir()
    built_nb = out_dir / "built.ipynb"
    built_nb.write_text("{}", encoding="utf-8")
    (wt / "Series").mkdir()

    args = SimpleNamespace(
        issue=27102, notebook=nb_rel, pr_branch="nbcoder/auto-27102", agent="producer",
        verifier_agent="critic", grain_tier="MED", lane="myia-po-2028:claudish",
        pr_base="main", pr_repo="jsboige/CoursIA", out_dir=str(out_dir))
    rec = {"plan": {"plan": []}, "verify": {"verdict": "approve", "model_used": "glm-5.3",
                                            "conversation_id": "v", "findings": []},
           "kernel": {"kernel_name": ".net-csharp"}, "execution": [1], "c2": {"sequential": True},
           "calls": [], "conversation_id": "p"}

    monkeypr = pytest.MonkeyPatch()
    monkeypr.setattr(d, "lane_predecessor",
                     lambda *a, **k: "MED/notebook-dotnet #27256")
    def fake_gh(argv, token=None, timeout=60):
        if argv[1].endswith("/pulls"):
            return 0, json.dumps({"number": 27999, "html_url": "pr-url"})
        return 0, "{}"
    monkeypr.setattr(d, "gh", fake_gh)
    try:
        d.stage5_pr(args, rec, wt, built_nb, {"issue": 27102}, None)
    finally:
        monkeypr.undo()

    assert rec["verdict"] == "pr-created", rec.get("pr")
    assert rec["pr"]["number"] == 27999
    assert rec["pr"].get("commit_retry") == "pre-commit-auto-fix-read"
    # The re-add staged the FIXED file: the committed blob carries the marker
    # (committing the stale index would land the pre-fix content).
    blob = sh("git", "-C", str(wt), "show", f"HEAD:{nb_rel}")
    assert "autofix-marker" in blob
    assert nb_in_wt.read_text(encoding="utf-8").endswith("autofix-marker\n")


# ---- stage5 push bounded and judged by the remote (CoursIA #28018, 22/11) ----

def _push_repo(tmp_path):
    import subprocess

    def sh(*cmd):
        p = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
        assert p.returncode == 0, (cmd, p.stderr)
        return p.stdout
    origin = tmp_path / "origin.git"
    sh("git", "init", "--bare", "-q", str(origin))
    wt = tmp_path / "wt"
    sh("git", "init", "-q", "-b", "main", str(wt))
    sh("git", "-C", str(wt), "remote", "add", "origin", str(origin))
    (wt / "a.txt").write_text("a", encoding="utf-8")
    sh("git", "-C", str(wt), "add", "a.txt")
    sh("git", "-C", str(wt), "-c", "user.email=t@t", "-c", "user.name=t",
       "commit", "-q", "-m", "a")
    return wt, sh


def test_push_timeout_is_a_recorded_failure_not_a_crash(tmp_path, monkeypatch):
    """#28018: an LFS pre-push hook outlived the 300 s timer and the uncaught
    TimeoutExpired crashed an approved grain. A push killed before it lands is
    now `rc != 0` with a reason stage 5 records as pr-push-failed."""
    import subprocess
    wt, _ = _push_repo(tmp_path)
    real = d._git

    def slow_push(w, *a, timeout=300):
        if a[:1] == ("push",):
            raise subprocess.TimeoutExpired(["git", *a], timeout)
        return real(w, *a, timeout=timeout)
    monkeypatch.setattr(d, "_git", slow_push)
    # the push reads _git_both (both streams, review c0377): patch it the same way
    monkeypatch.setattr(d, "_git_both", slow_push)
    rc, out = d._push_branch(wt, "main", timeout=5)
    assert rc != 0 and "timed out after 5 s" in out and "not at HEAD" in out


def test_push_timeout_after_the_branch_landed_goes_on(tmp_path, monkeypatch):
    """The hook is the slow part, not the transfer: when origin's branch already
    points at HEAD, a timed-out push landed and stage 5 must create the PR."""
    import subprocess
    wt, sh = _push_repo(tmp_path)
    sh("git", "-C", str(wt), "push", "-q", "origin", "main")   # it did land
    real = d._git

    def slow_push(w, *a, timeout=300):
        if a[:1] == ("push",):
            raise subprocess.TimeoutExpired(["git", *a], timeout)
        return real(w, *a, timeout=timeout)
    monkeypatch.setattr(d, "_git", slow_push)
    # the push reads _git_both (both streams, review c0377): patch it the same way
    monkeypatch.setattr(d, "_git_both", slow_push)
    rc, out = d._push_branch(wt, "main", timeout=5)
    assert rc == 0 and "is at HEAD" in out


def test_push_runs_for_real_without_a_timeout(tmp_path):
    wt, sh = _push_repo(tmp_path)
    rc, _ = d._push_branch(wt, "main")
    assert rc == 0
    head = sh("git", "-C", str(wt), "rev-parse", "HEAD").strip()
    assert sh("git", "-C", str(wt), "ls-remote", "origin", "refs/heads/main").split()[0] == head


# ---- executed kernel published at delivery (CoursIA #28332, 24/11) ----

def test_the_published_kernel_prefers_the_execution_record_to_carried_metadata():
    """The resume carried the C# donor's kernel but started Rust. The aligned
    metadata is a fallback for an old trace, never a replacement for the measured
    execution request; a value merely read is labeled as such."""
    from types import SimpleNamespace

    rec = {"kernel": {"kernel_name": ".net-csharp"},
           "kernelspec_align": {"from": ".net-csharp", "to": "rust"},
           "executed_kernel": {"name": "rust", "source": "manage_kernel-start"}}
    args = SimpleNamespace(kernel_override=None)
    assert d.published_execution_kernel(args, rec) == ("rust", "")
    del rec["executed_kernel"]
    name, note = d.published_execution_kernel(args, rec)
    assert name == "rust" and "noyau lu" in note and "non enregistré" in note
    rec["executed_kernel"] = {"name": ".net-csharp"}
    assert d.published_execution_kernel(args, rec) == (".net-csharp", "")
    args.kernel_override = "rust"
    del rec["kernelspec_align"]
    del rec["executed_kernel"]
    name, note = d.published_execution_kernel(args, rec)
    assert name == "rust" and "--kernel-override" in note


def _stage5_kernel_delivery(tmp_path, monkeypatch, rec, create_mode=None, guards=None,
                            expect="pr-created", flags=None, drift=None,
                            nav_form=None, reseal=False, pr_branch="nbcoder/kernel-27947",
                            refresh=None, rust_side=None):
    """Real branch, real commit, real push to a bare origin; gh and the repo
    integration are fakes that return what the caller wants to read back.
    `guards` is what the fake integration replayed; `drift` replaces the
    source-drift reading; `expect` is the verdict the caller wants read;
    `nav_form` is what the integration decided for the twin link; `reseal`
    makes the twin pair exist, so the reseal commit is written; `pr_branch`
    None lets stage 5 cut its own default name; `refresh` is what the base refresh
    of a first run without drift answers (its calls are counted in `refresh_calls`)."""
    from types import SimpleNamespace

    real = d._load_integrate_module()      # read before the fake replaces it
    wt, sh = _push_repo(tmp_path)
    nb_rel = "Series/Planners-05c-Rust.ipynb"
    (wt / "Series").mkdir()
    built = tmp_path / "built.ipynb"
    built.write_text("{}", encoding="utf-8")
    args = SimpleNamespace(
        issue=27947, notebook=nb_rel, pr_branch=pr_branch, agent="producer",
        verifier_agent="critic", grain_tier="MED", lane="myia-po-2028:claudish",
        pr_base="main", pr_repo="jsboige/CoursIA", out_dir=str(tmp_path),
        kernel_override=None, **(flags or {}))
    sent = {"facts": None, "refresh_calls": 0}
    monkeypatch.setattr(d, "lane_predecessor", lambda *a: None)

    def fake_gh(argv, token=None, timeout=60):
        if argv[1].endswith("/pulls"):
            body_arg = next(a for a in argv if a.startswith("body=@"))
            sent["body"] = Path(body_arg[6:]).read_text(encoding="utf-8")
            return 0, json.dumps({"number": 28332, "html_url": "pr-url"})
        return 0, "{}"

    monkeypatch.setattr(d, "gh", fake_gh)
    if create_mode is not None:
        rec["create_mode"] = {"source": "Series/Planners-05c-Python.ipynb",
                              "target": nb_rel}
        # keyword-tolerant: stage5_pr measures the drift with rebase/base_rev/old_blob (#1885)
        monkeypatch.setattr(d, "stage5_source_drift",
                            lambda *a, **k: drift or {"drift": "none"})

        def fake_refresh(w):
            sent["refresh_calls"] += 1
            return dict(refresh or {"rebased": False, "why": "already on origin/main"})
        monkeypatch.setattr(d, "_stage5_base_refresh", fake_refresh)

        def register_pair(w, s, n, lane, facts=None):
            sent["facts"] = facts
            return {"registered": False}

        integ = {"touched": [], "nav": {}, "readme": {}, "pair": None}
        if nav_form is not None:
            integ["nav_form"] = nav_form
        if reseal:
            audit = wt / "scripts" / "notebook_tools" / "twin_pairs.d" / "x.yaml"
            audit.parent.mkdir(parents=True)
            audit.write_text("attestation: 1\n", encoding="utf-8")
        monkeypatch.setattr(d, "_load_integrate_module", lambda: SimpleNamespace(
            integrate=lambda *a, **k: integ,
            register_pair=register_pair,
            find_twin_pair=lambda *a: ("x.yaml" if reseal else None),
            declare_and_seal=lambda *a: (sent.__setitem__("seal_args", a), {
                "rust_side": dict(rust_side or {"declared": True, "held": True}),
                "reseal": {"ok": True, "audit_files": ["x.yaml"]}, "wrote": True,
                "rust_held": (rust_side or {}).get("held", True)})[1],
            commit_registry=real.commit_registry,
            registry_commit_guard=real.registry_commit_guard,
            rust_side_guard=real.rust_side_guard,
            RUST_SIDE_SENTENCE=real.RUST_SIDE_SENTENCE,
            replay_guards=lambda *a: list(guards or []),
            red_guards=real.red_guards))
    d.stage5_pr(args, rec, wt, built, {"issue": 27947}, None)
    assert rec["verdict"] == expect, rec.get("pr")
    sent["rec"] = rec
    sent["commit"] = sh("git", "-C", str(wt), "log", "-1", "--format=%B")
    sent["messages"] = [m.strip() for m in                      # newest first
                        sh("git", "-C", str(wt), "log", "-3", "--format=%B%x1e").split("\x1e")
                        if m.strip()]
    sent["remote_heads"] = sh("git", "-C", str(wt), "ls-remote", "--heads", "origin").strip()
    sent["local_branch"] = sh("git", "-C", str(wt), "rev-parse", "--abbrev-ref", "HEAD").strip()
    return sent


_RED_GUARDS = [
    {"guard": "check-nav-chain", "cmd": "python scripts/…/check_notebook_nav_chain.py …",
     "rc": 1, "tail": "FAIL: 1 NEW finding(s) vs baseline (imputables au diff):\n"
                       "  [independent_chain] MyIA.AI.Notebooks/Physique/InformationQuantique"},
    {"guard": "readme-notebook-coverage", "cmd": "python …", "rc": 0, "tail": ""},
]


def test_stage5_keeps_the_branch_unpushed_on_a_measured_red_guard(tmp_path, monkeypatch):
    """24/11, po-2028 measure: CoursIA#28199/#28282/#28288/#28291/#28293 were
    opened with « Garde `check-nav-chain` : exit 1 (ÉCHEC) » printed in their own
    PR body (the trace of #28293 records the same rc, verdict `pr-created`). CI
    raises the same red, and every repair push restarts the PR's dwell. The
    commits, the branch, the guard and its tail stay; the push and the PR do
    not."""
    sent = _stage5_kernel_delivery(tmp_path, monkeypatch, dict(_STALE_KERNEL_TRACE),
                                   create_mode=True, guards=_RED_GUARDS,
                                   expect="pr-integration-red:check-nav-chain")
    pr = sent["rec"]["pr"]
    assert sent["remote_heads"] == ""                      # nothing reached origin
    assert "body" not in sent                              # no PR was asked for
    assert sent["local_branch"] == "nbcoder/kernel-27947"  # the branch is there, local
    assert "Exécution : kernel rust" in sent["commit"]     # with its notebook commit
    # the trace names that commit: until 24/11 the field held `_git`'s return code
    assert re.fullmatch(r"[0-9a-f]{7,}", pr["commit"]), pr["commit"]
    assert "branch not pushed" in pr["error"]
    assert pr["integration"]["guards"] == _RED_GUARDS      # the tails stay in the trace


def test_stage5_notebook_commit_carries_the_lane_trailer(tmp_path, monkeypatch):
    """20/12 (CoursIA#33101 review, point 4): measured on five delivered PRs --
    the notebook commit of a first delivery (#33101 fecf31ce57, #33087 c8550813e4,
    #32892 5fe804af88) and the commit of a post-delivery revision (#32892 8767065945,
    #33101 4bee083edd) ended with the lone `Co-Authored-By`, while the reseal commit
    of the same branch carried `Lane:`. The lane signature rule reads a branch
    commit by commit, and a published commit is never amended (no force-push on a
    shared branch): the trailer has to be written with the commit. Both commit
    sites share `_lane_trailers`, so the mutant that drops one trailer drops it
    in the unit pin below and in the real commit read here."""
    assert d._lane_trailers("myia-ai-01:vllm") == (
        "Lane: myia-ai-01:vllm\n"
        "Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>")
    sent = _stage5_kernel_delivery(tmp_path, monkeypatch, dict(_STALE_KERNEL_TRACE),
                                   create_mode=True, guards=_RED_GUARDS,
                                   expect="pr-integration-red:check-nav-chain")
    assert sent["commit"].rstrip().endswith(
        "Lane: myia-po-2028:claudish\n"
        "Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>"), sent["commit"]


# ---- two launches of the same grain (ms#1912 review, 24/11) ---------------------

def _sh(*cmd):
    import subprocess
    p = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    assert p.returncode == 0, (cmd, p.stderr)
    return p.stdout


def _resolved_wiring(monkeypatch, tmp_path):
    """A seat whose five wiring paths exist: `_preflight` lets the run through, so the
    branch preflight is the only refusal that can fire."""
    seat = tmp_path / "seat"
    (seat / "venv" / "Scripts").mkdir(parents=True)
    (seat / "sk_agent.py").write_text("# stub\n", encoding="utf-8")
    (seat / "venv" / "Scripts" / "python.exe").write_text("", encoding="utf-8")
    (seat / "sk_agent_config.json").write_text("{}\n", encoding="utf-8")
    (seat / "papermill").mkdir()
    (seat / "papermill" / "python.exe").write_text("", encoding="utf-8")
    monkeypatch.setattr(d, "SK_DIR", seat)
    monkeypatch.setattr(d, "SK_PY", seat / "venv" / "Scripts" / "python.exe")
    monkeypatch.setattr(d, "SK_CONFIG", seat / "sk_agent_config.json")
    monkeypatch.setattr(d, "PM_PY", seat / "papermill" / "python.exe")
    monkeypatch.setattr(d, "PM_CWD", seat / "papermill")


_RELUNCH_ARGV = ["nb_coder_driver.py", "--issue", "27947",
                 "--notebook", "Series/Planners-05c-Rust.ipynb", "--max-stage", "5",
                 "--lane", "myia-po-2028:claudish"]


def test_a_relaunch_of_a_red_grain_stops_before_any_model_call(tmp_path, monkeypatch,
                                                               capsys):
    """ms#1912 review (myia-ai-01, 24/11): a `pr-integration-red` grain keeps its
    deterministic branch with its commits. Its relaunch used to re-pay plan, build and
    verify, then die at `checkout -b <same name>` with `pr-branch-failed` -- class
    `run`, so it blocked the ramp as well. Two launches of ONE grain on one real repo:
    the first is kept unpushed; the second is refused at the driver's preflight, with
    zero model call, an explicit verdict and recovery, and the first pass's branch and
    trace exactly where they were."""
    # launch 1 -- served, a repo guard measured red: the branch is cut and kept
    sent = _stage5_kernel_delivery(tmp_path, monkeypatch, dict(_STALE_KERNEL_TRACE),
                                   create_mode=True, guards=_RED_GUARDS, pr_branch=None,
                                   expect="pr-integration-red:check-nav-chain")
    wt = tmp_path / "wt"                    # _push_repo's clone: the branch lives here
    branch = d.default_pr_branch(27947, "Series/Planners-05c-Rust.ipynb")
    assert sent["local_branch"] == branch   # stage 5 cut its own default name
    head = _sh("git", "-C", str(wt), "rev-parse", f"refs/heads/{branch}").strip()
    _sh("git", "-C", str(wt), "push", "-q", "origin", "main")   # a readable origin/main
    paid = {"issue": 27947, "notebook": "Series/Planners-05c-Rust.ipynb",
            "verdict": "pr-integration-red:check-nav-chain",
            "calls": [{"turn": "build"}], "pr": {"branch": branch, "commit": head[:7]}}
    out_dir = tmp_path / "run"
    out_dir.mkdir()
    (out_dir / "issue-27947.json").write_text(json.dumps(paid), encoding="utf-8")

    # launch 2 -- the whole driver entry point, wiring resolved
    _resolved_wiring(monkeypatch, tmp_path)
    monkeypatch.setattr(sys, "argv", [*_RELUNCH_ARGV, "--repo", str(wt),
                                      "--out-dir", str(out_dir)])
    with pytest.raises(SystemExit) as e:
        d.main()
    assert e.value.code == 2
    cap = capsys.readouterr()
    assert branch in cap.err and "Refused before any model call" in cap.err
    # the verdict line a detached driver's scheduler reads (one recorder, ms#1912 27/11)
    last = [l for l in cap.out.splitlines() if l.strip()][-1]
    assert json.loads(last) == {"issue": 27947, "verdict": "refused-branch-held:local",
                                "calls": 0}

    rec = json.loads((out_dir / "issue-27947.json").read_text(encoding="utf-8"))
    assert rec["verdict"] == "refused-branch-held:local"
    assert rec["calls"] == []
    assert "engine_tokens_before" not in rec       # the baseline of a run was never taken
    held = rec["held_branch"]
    assert (held["branch"], held["head"]) == (branch, head)
    assert held["pushed"] is False and held["upstream"] is None
    assert held["commits_ahead"] == 1              # the first pass's notebook commit
    assert held["prior_verdict"] == "pr-integration-red:check-nav-chain"
    assert (f"`git -C {wt} branch -m {branch} {branch}-kept-" in rec["recovery"]
            and "never delete paid work" in rec["recovery"])
    # the paid trace of launch 1 is kept, named, and byte-for-byte what it was
    kept = list(out_dir.glob("issue-27947.pre-refusal-*.json"))
    assert len(kept) == 1
    assert json.loads(kept[0].read_text(encoding="utf-8")) == paid
    assert rec["preserved_prior_trace"] == str(kept[0])
    led = json.loads((out_dir / "ledger.jsonl").read_text(encoding="utf-8").splitlines()[-1])
    assert led["verdict"] == "refused-branch-held:local" and led["calls"] == 0
    assert "Refused before any model call" in rec["refusal"] and branch in led["refusal"]
    # the first pass is untouched: same head, still on no remote, no `-kept-` ref created
    assert _sh("git", "-C", str(wt), "rev-parse", f"refs/heads/{branch}").strip() == head
    remote = _sh("git", "-C", str(wt), "ls-remote", "--heads", "origin")
    assert f"refs/heads/{branch}" not in remote
    assert "-kept-" not in _sh("git", "-C", str(wt), "for-each-ref", "--format=%(refname)")


def test_a_pushed_delivery_branch_is_refused_and_names_the_pr(tmp_path, monkeypatch):
    """The other reading: the branch is on origin, so the delivery exists. Nothing is
    renamed (a fresh push over it is the remote's to judge); the recovery names the
    PR to follow instead of a rebuild."""
    wt, _ = _push_repo(tmp_path)
    branch = d.default_pr_branch(27947, "Series/Planners-05c-Rust.ipynb")
    _sh("git", "-C", str(wt), "checkout", "-q", "-b", branch)
    (wt / "b.txt").write_text("b", encoding="utf-8")
    _sh("git", "-C", str(wt), "add", "b.txt")
    _sh("git", "-C", str(wt), "-c", "user.email=t@t", "-c", "user.name=t",
        "commit", "-q", "-m", "b")
    _sh("git", "-C", str(wt), "push", "-q", "-u", "origin", branch)
    held = d.held_branch(wt, branch)
    assert held["pushed"] is True and held["upstream"] == f"origin/{branch}"
    out_dir = tmp_path / "run"
    monkeypatch.setattr(sys, "argv", [*_RELUNCH_ARGV, "--repo", str(wt),
                                      "--out-dir", str(out_dir)])
    args = d.build_parser().parse_args()
    with pytest.raises(SystemExit) as e:
        d._refuse_held_branch(d.build_parser(), args)
    assert e.value.code == 2
    rec = json.loads((out_dir / "issue-27947.json").read_text(encoding="utf-8"))
    assert rec["verdict"] == "refused-branch-held:pushed"
    assert f"`gh pr list --head {branch}`" in rec["recovery"]
    # an upstream configured locally is what was read, not origin (ms#1912 review, 27/11)
    assert f"upstream origin/{branch} configured, origin not re-read" in rec["recovery"]
    assert "is on origin" not in rec["recovery"]
    assert "branch -m" not in rec["recovery"]
    assert "preserved_prior_trace" not in rec       # nothing was there to keep
    assert rec["held_branch"]["head"] == held["head"]
    assert _sh("git", "-C", str(wt), "rev-parse", f"refs/heads/{branch}").strip() == held["head"]


@pytest.mark.parametrize("prior_verdict, refused", [
    ("pr-integration-red:check-nav-chain", False),   # stage 5 alone, its own branch
    ("pr-create-failed", False),                     # #1885: re-cut under lease
    ("verify-error", True),                          # a crash resume cuts with -b
])
def test_a_stage5_only_resume_passes_the_held_branch_gate(tmp_path, monkeypatch,
                                                          prior_verdict, refused):
    """Merge of main (29/11): #1885 admits a stage-5-only resume (`--verify-from` a trace
    in PR_REFUSED_VERDICTS) that re-creates its own branch with `checkout -B`. The
    held-branch gate stands before it in main() and must let exactly that launch
    through -- refusing it closed the path that recycles a red-guard grain -- while a
    resume that cuts with `checkout -b` still meets the refusal."""
    wt, _ = _push_repo(tmp_path)
    branch = d.default_pr_branch(27947, "Series/Planners-05c-Rust.ipynb")
    _sh("git", "-C", str(wt), "branch", "-q", branch)
    out_dir = tmp_path / "run"
    out_dir.mkdir()
    prior = tmp_path / "prior.json"
    prior.write_text(json.dumps({"issue": 27947, "verdict": prior_verdict}), encoding="utf-8")
    monkeypatch.setattr(sys, "argv", [*_RELUNCH_ARGV, "--repo", str(wt),
                                      "--out-dir", str(out_dir), "--verify-from", str(prior)])
    args = d.build_parser().parse_args()
    if not refused:
        d._refuse_held_branch(d.build_parser(), args)        # returns: no refusal
        assert not (out_dir / "issue-27947.json").exists()
        return
    with pytest.raises(SystemExit):
        d._refuse_held_branch(d.build_parser(), args)
    rec = json.loads((out_dir / "issue-27947.json").read_text(encoding="utf-8"))
    assert rec["verdict"] == "refused-branch-held:local"
    assert "--verify-from" in rec["recovery"]


def test_the_verify_resume_of_a_post_delivery_revision_passes_the_held_branch_gate(tmp_path,
                                                                                 monkeypatch):
    """20/12 (grain #32884 -> CoursIA#32892): a revision whose verifier call was refused
    by a provider rate limit ends `verify-error`; the scheduler relaunches it with
    `--verify-from` on its own trace. Its PR branch IS pushed (it is the delivered PR's):
    read as a first pass's leftover, the gate refused the resume before any model call.
    run_revision proves the trace, the open PR, the remote head and the worktree."""
    wt, _ = _push_repo(tmp_path)
    branch = d.default_pr_branch(27947, "Series/Planners-05c-Rust.ipynb")
    _sh("git", "-C", str(wt), "checkout", "-q", "-b", branch)
    (wt / "b.txt").write_text("b", encoding="utf-8")
    _sh("git", "-C", str(wt), "add", "b.txt")
    _sh("git", "-C", str(wt), "-c", "user.email=t@t", "-c", "user.name=t",
        "commit", "-q", "-m", "b")
    _sh("git", "-C", str(wt), "push", "-q", "-u", "origin", branch)
    assert d.held_branch(wt, branch)["pushed"] is True
    out_dir = tmp_path / "run"
    out_dir.mkdir()
    revision = {"issue": 27947, "verdict": "verify-error", "revised_from": {"mode": "pr"},
                "stages": {"pr_revision": {"number": 1, "branch": branch,
                                           "head_sha": "a" * 40}}}
    path = tmp_path / "revision.json"
    path.write_text(json.dumps(revision), encoding="utf-8")
    monkeypatch.setattr(sys, "argv", [*_RELUNCH_ARGV, "--repo", str(wt),
                                      "--out-dir", str(out_dir), "--verify-from", str(path)])
    d._refuse_held_branch(d.build_parser(), d.build_parser().parse_args())   # no refusal
    assert not (out_dir / "issue-27947.json").exists()
    # the same held branch, a FIRST-pass trace that crashed the same way: still refused
    path.write_text(json.dumps(revision | {"revised_from": {"mode": "verify"},
                                           "stages": {}}), encoding="utf-8")
    monkeypatch.setattr(sys, "argv", [*_RELUNCH_ARGV, "--repo", str(wt),
                                      "--out-dir", str(out_dir), "--verify-from", str(path)])
    with pytest.raises(SystemExit):
        d._refuse_held_branch(d.build_parser(), d.build_parser().parse_args())
    rec = json.loads((out_dir / "issue-27947.json").read_text(encoding="utf-8"))
    assert rec["verdict"] == "refused-branch-held:pushed"
    assert d.is_revision_trace(revision) and not d.is_revision_trace({}) \
        and not d.is_revision_trace({"stages": {"pr_revision": {}}})


def _held_repo(tmp_path, branch, author="nb-coder"):
    """A readable origin/main and a local branch one commit ahead of it."""
    wt, _ = _push_repo(tmp_path)
    _sh("git", "-C", str(wt), "push", "-q", "-u", "origin", "main")
    _sh("git", "-C", str(wt), "checkout", "-q", "-b", branch)
    (wt / "b.txt").write_text("b", encoding="utf-8")
    _sh("git", "-C", str(wt), "add", "b.txt")
    _sh("git", "-C", str(wt), "-c", "user.email=t@t", "-c", f"user.name={author}",
        "commit", "-q", "-m", "b")
    return wt, _sh("git", "-C", str(wt), "rev-parse", "HEAD").strip()


@pytest.mark.parametrize("operator,author,passes", [
    (True, "nb-coder", True), (True, "someone", False), (False, "nb-coder", False)])
def test_an_operator_repair_renames_the_branch_of_a_red_integration(tmp_path, monkeypatch,
                                                                    operator, author, passes):
    """22/12 (CoursIA#33574): the repair of a build whose integration was red was refused
    (`refused-branch-held:local`) until the operator renamed the branch by hand. Same
    gesture, made by the driver, for that launch only and on the harness's own commits."""
    branch = d.default_pr_branch(27947, "Series/Planners-05c-Rust.ipynb")
    wt, head = _held_repo(tmp_path, branch, author)
    prior = tmp_path / "prior.json"
    prior.write_text(json.dumps({"issue": 27947, "verdict": "verify-reject"}), encoding="utf-8")
    ops = tmp_path / "ops.json"
    ops.write_text("{}", encoding="utf-8")
    out_dir = tmp_path / "run"
    monkeypatch.setattr(sys, "argv", [
        *_RELUNCH_ARGV, "--repo", str(wt), "--out-dir", str(out_dir),
        "--revise-from", str(prior), *(["--operator-cells", str(ops)] if operator else [])])
    args = d.build_parser().parse_args()
    if not passes:
        with pytest.raises(SystemExit):
            d._refuse_held_branch(d.build_parser(), args)
        assert d.held_branch(wt, branch)["head"] == head            # left where it was
        rec = json.loads((out_dir / "issue-27947.json").read_text(encoding="utf-8"))
        assert rec["verdict"] == "refused-branch-held:local"
        if operator:
            assert rec["held_branch"]["set_aside"] == {
                "ok": False, "reason": "foreign-commits", "head": head, "authors": ["someone"]}
        return
    d._refuse_held_branch(d.build_parser(), args)
    kept = f"{branch}-kept-{head[:10]}"
    assert args.held_branch_set_aside == {"ok": True, "branch": branch, "kept": kept,
                                          "head": head, "commits": 1}
    assert d.held_branch(wt, branch) is None
    assert _sh("git", "-C", str(wt), "rev-parse", f"refs/heads/{kept}").strip() == head


def test_the_unpushed_commits_of_a_red_revision_leave_the_pr_branch(tmp_path):
    """22/12 (CoursIA#33570): a post-delivery revision whose integration was red left two
    commits past the PR head on the local branch; the next revision was refused
    (`refused-pr-revision-local-branch-mismatch`). They are renamed away, checked out or not,
    and stay readable; a commit another hand made keeps the refusal."""
    branch = "nbcoder/auto-1-nb-abcdef"
    wt, pr_head = _held_repo(tmp_path, branch)
    _sh("git", "-C", str(wt), "push", "-q", "-u", "origin", branch)
    for author in ("nb-coder", "someone"):
        (wt / "b.txt").write_text(author, encoding="utf-8")
        _sh("git", "-C", str(wt), "-c", "user.email=t@t", "-c", f"user.name={author}",
            "commit", "-q", "-a", "-m", author)
        tip = _sh("git", "-C", str(wt), "rev-parse", "HEAD").strip()
        out = d._fast_forward_local_branch(wt, branch, pr_head, 1)
        if author == "someone":
            assert out["ok"] is False and out["reason"] == "diverged"
            assert out["set_aside"]["reason"] == "foreign-commits"
            assert d.held_branch(wt, branch)["head"] == tip
            continue
        kept = f"{branch}-kept-{tip[:10]}"
        assert out == {"ok": True, "set_aside": {"ok": True, "branch": branch, "kept": kept,
                                                 "head": tip, "commits": 1}}
        assert d.held_branch(wt, kept)["upstream"] is None
        # the worktree followed the rename: a clean one is set back on the PR head
        assert _sh("git", "-C", str(wt), "rev-parse", "HEAD").strip() == tip
        (wt / "b.txt").write_text("unsaved", encoding="utf-8")
        assert d.leave_kept_branch(wt, branch, pr_head) == {"ok": False, "kept": kept,
                                                            "reason": "dirty"}
        (wt / "b.txt").write_text(author, encoding="utf-8")
        assert d.leave_kept_branch(wt, branch, pr_head) == {"ok": True, "kept": kept,
                                                            "from": tip, "to": pr_head}
        assert _sh("git", "-C", str(wt), "rev-parse", "HEAD").strip() == pr_head
        assert _sh("git", "-C", str(wt), "rev-parse", kept).strip() == tip
        assert d.leave_kept_branch(wt, branch, pr_head) is None
        _sh("git", "-C", str(wt), "checkout", "-q", "-b", branch, pr_head)


def test_a_landed_push_without_upstream_reads_as_pushed(tmp_path):
    """`_push_branch` judges a timed-out push by the remote; the reading does the same.
    A push that landed without `-u` left no upstream: it must not be mistaken for a
    local keep, which the recovery would tell the lane to move aside."""
    wt, _ = _push_repo(tmp_path)
    _sh("git", "-C", str(wt), "push", "-q", "origin", "main")
    held = d.held_branch(wt, "main")
    assert held["pushed"] is True and held["upstream"] is None
    assert held["commits_ahead"] == 0


def test_a_free_branch_name_is_not_a_refusal(tmp_path):
    wt, _ = _push_repo(tmp_path)
    assert d.held_branch(wt, "nbcoder/auto-27947-free-000000") is None


def test_the_branch_preflight_stands_before_any_spend_and_only_for_stage_5():
    """Source pin: the refusal is wired in main() after the wiring preflight, before the
    engine-token baseline (the first thing a run reads), under `--max-stage 5` -- a run
    that stops at stage 4 never cuts a branch."""
    src = Path(d.__file__).read_text(encoding="utf-8")
    main_fn = src.split("\ndef main() -> int:", 1)[1]
    gate = main_fn.index("if args.max_stage >= 5:")
    call = main_fn.index("_refuse_held_branch(ap, args)")
    assert main_fn.index("_preflight(ap, args)") < gate < call
    assert call < main_fn.index("engine_tokens()")


def test_stage5_and_the_preflight_read_one_branch_name():
    """A refusal that computed the name its own way could miss the collision it exists
    to prevent: stage 5 and the preflight share `delivery_branch`."""
    src = Path(d.__file__).read_text(encoding="utf-8")
    stage5 = src.split("def stage5_pr(", 1)[1].split("\ndef ", 1)[0]
    assert "branch = delivery_branch(args)" in stage5
    assert "default_pr_branch(" not in stage5
    preflight = src.split("def _refuse_held_branch(", 1)[1].split("\ndef ", 1)[0]
    assert "delivery_branch(args)" in preflight


def test_stage5_guards_that_could_not_run_are_not_red(tmp_path, monkeypatch):
    """A guard that timed out or lost its organ says nothing (rc None): the PR
    opens, and its body names the guard NON MESURÉE -- never ÉCHEC."""
    unmeasured = [{"guard": "check-nav-chain", "cmd": "python …", "rc": None,
                   "tail": "TimeoutExpired: …"},
                  {"guard": "twin-parity-changed", "cmd": "python …", "rc": 0, "tail": ""}]
    sent = _stage5_kernel_delivery(tmp_path, monkeypatch, dict(_STALE_KERNEL_TRACE),
                                   create_mode=True, guards=unmeasured)
    assert "Garde `check-nav-chain` : exit None (NON MESURÉE)" in sent["body"]
    assert "Garde `twin-parity-changed` : exit 0 (OK)" in sent["body"]
    assert "ÉCHEC" not in sent["body"]


def test_stage5_pushes_a_red_branch_only_when_asked(tmp_path, monkeypatch):
    """`--push-on-red-guards` restores the behaviour before 24/11; the body
    still publishes the red guard."""
    sent = _stage5_kernel_delivery(tmp_path, monkeypatch, dict(_STALE_KERNEL_TRACE),
                                   create_mode=True, guards=_RED_GUARDS,
                                   flags={"push_on_red_guards": True})
    assert "nbcoder/kernel-27947" in sent["remote_heads"]
    assert "Garde `check-nav-chain` : exit 1 (ÉCHEC)" in sent["body"]


def test_stage5_body_names_the_base_refresh(tmp_path, monkeypatch):
    """The PR body says on which tree the guards were read. Since the merge of #1885
    stage 5 measures the drift with rebase=False, so the refresh of a first run whose
    twin did not move is stage 5's own call -- counted here, once."""
    refresh = {"from": "1111111111", "to": "2222222222", "rebased": True}
    sent = _stage5_kernel_delivery(tmp_path, monkeypatch, dict(_STALE_KERNEL_TRACE),
                                   create_mode=True, refresh=refresh)
    assert sent["refresh_calls"] == 1
    assert sent["rec"]["pr"]["source_drift"]["base_refresh"] == refresh
    assert ("Base `main` rafraîchie avant l'intégration (`1111111111` → `2222222222`) : "
            "les gardes sont lues sur l'arbre que la CI teste.") in sent["body"]


@pytest.mark.parametrize("nav_form, word, other", [
    ({"form": "marker-free", "series": "no_internal_nav_edge"}, "lien de jumeau",
     "arête nav"),
    ({"form": "marked", "series": "judged"}, "arête nav", None),
    # the integration said nothing about the form (trace written before it)
    (None, "arête nav", None),
])
def test_stage5_reseal_commit_names_the_link_that_was_added(tmp_path, monkeypatch,
                                                            nav_form, word, other):
    """The reseal commit says what it re-sealed after, with the word the
    integration commit and the PR body use: a marker-free twin link is not a
    nav edge."""
    sent = _stage5_kernel_delivery(tmp_path, monkeypatch, dict(_STALE_KERNEL_TRACE),
                                   create_mode=True, nav_form=nav_form, reseal=True)
    last = sent["messages"][0]                     # git log: newest first
    assert last.startswith("Chore(twin-parity,#27947): rescelle"), last
    assert f"ligne README et {word}." in last
    if other:
        assert other not in last


def test_stage5_reseal_commit_carries_the_lane_trailer(tmp_path, monkeypatch):
    """ms#2303 review 6433476573 (21/12): the one non-equivalent surviving
    mutant of the series emptied the RESEAL site of its `Lane:` trailer while
    the helper stayed intact at the notebook site -- and the suite stayed
    green, because no test read the trailers of the reseal commit. Read here on
    the real commits of the branch (git log, newest first): the reseal commit
    and the notebook commit both end with the two trailers, lane signature
    first."""
    sent = _stage5_kernel_delivery(tmp_path, monkeypatch, dict(_STALE_KERNEL_TRACE),
                                   create_mode=True, nav_form={"form": "marked"},
                                   reseal=True)
    reseal, notebook = sent["messages"][0], sent["messages"][1]
    assert reseal.startswith("Chore(twin-parity,#27947): rescelle"), reseal
    trailers = ("Lane: myia-po-2028:claudish\n"
                "Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>")
    assert reseal.rstrip().endswith(trailers), reseal
    assert notebook.rstrip().endswith(trailers), notebook



def test_stage5_declares_and_seals_with_the_port_path(tmp_path, monkeypatch):
    """17/12 (CoursIA#32623, measured): called without the port's own path, the reseal never
    tried its bounded nav-insertion filter, and every Rust port stayed red on
    `twin-parity-changed`. 22/12: it was called alone, so every first delivery left the pair
    without its `rust:` side. One shared call does both."""
    sent = _stage5_kernel_delivery(tmp_path, monkeypatch, dict(_STALE_KERNEL_TRACE),
                                   create_mode=True, nav_form={"form": "marked"},
                                   reseal=True)
    assert sent["seal_args"][1] == "x.yaml" and sent["seal_args"][4] == "myia-po-2028:claudish"
    assert sent["seal_args"][5] == []                      # no operator payload: nothing to add
    assert sent["seal_args"][2] == "Series/Planners-05c-Rust.ipynb"
    assert sent["seal_args"][3].endswith("Planners-05c-Python.ipynb")
    integ = sent["rec"]["pr"]["integration"]
    assert integ["rust_side"]["declared"] and integ["reseal"]["ok"]
    assert "Le côté `rust:` de la paire est déclaré" in sent["messages"][0]


def test_stage5_holds_a_port_whose_pair_ends_without_its_rust_side(tmp_path, monkeypatch):
    """Six PRs of six came back for it on 22/12. The repo's own guards are green on such a
    pair: the harness says red itself, keeps the branch and pushes nothing."""
    sent = _stage5_kernel_delivery(
        tmp_path, monkeypatch, dict(_STALE_KERNEL_TRACE), create_mode=True, reseal=True,
        nav_form={"form": "marked"}, expect="pr-integration-red:rust-side",
        rust_side={"declared": False, "held": False, "why": "unknown shape: x.yaml"})
    assert sent["remote_heads"] == "" and "body" not in sent
    (guard,) = [g for g in sent["rec"]["pr"]["integration"]["guards"] if g["guard"] == "rust-side"]
    assert "unknown shape: x.yaml" in guard["tail"]
    assert "Le côté `rust:`" not in sent["messages"][0]


_STALE_KERNEL_TRACE = {
    "plan": {"plan": []},
    "verify": {"verdict": "approve", "model_used": "terra", "findings": []},
    # the C# twin lent its metadata; that is what stage 5 used to publish
    "kernel": {"kernel_name": ".net-csharp", "kernel_source": "meta-from-kernelspec"},
    "kernelspec_align": {"from": ".net-csharp", "to": "rust"},
    "execution": [{"cell": i, "ok": True} for i in range(11)],
    "c2": {"sequential": True}, "calls": [], "conversation_id": "p"}


@pytest.mark.parametrize("carried, expected, note", [
    # the trace as this fix writes it: the start was recorded, nothing is read
    ({"executed_kernel": {"name": "rust", "source": "manage_kernel-start"}}, "rust", ""),
    # a trace written before the record existed: the alignment is read, and says so
    ({}, "rust", " (noyau lu : alignement kernelspec, exécution non enregistrée)"),
])
def test_stage5_body_and_commit_name_the_kernel_that_executed(
        tmp_path, monkeypatch, carried, expected, note):
    """Measured #28332 shape: inherited .net-csharp, real rust execution. Capture the
    body passed to gh (the driver unlinks its scratch file) and the real commit
    message, so neither public execution claim can regress independently."""
    sent = _stage5_kernel_delivery(tmp_path, monkeypatch,
                                   {**_STALE_KERNEL_TRACE, **carried})
    assert f"execute_on_kernel, kernel `{expected}`{note})" in sent["body"]
    assert ".net-csharp" not in sent["body"]
    assert f"Exécution : kernel {expected}{note}," in sent["commit"]
    assert ".net-csharp" not in sent["commit"]


def test_the_pair_registration_fact_names_the_executed_kernel(tmp_path, monkeypatch):
    """The twin registry states `Execution reelle sur kernel <name>`: the same
    stale field fed it. Only the name goes there (its line is ASCII, unaccented)."""
    sent = _stage5_kernel_delivery(
        tmp_path, monkeypatch,
        {**_STALE_KERNEL_TRACE,
         "executed_kernel": {"name": "rust", "source": "manage_kernel-start"}},
        create_mode=True)
    assert sent["facts"] == {"kernel": "rust", "kernel_read": False,
                             "executed_cells": 11, "verdict": "approve"}


def test_the_pair_registration_fact_marks_a_read_kernel(tmp_path, monkeypatch):
    """An old trace with no execution record: the registry must not print
    `Execution reelle` for a name that was only READ."""
    sent = _stage5_kernel_delivery(tmp_path, monkeypatch, dict(_STALE_KERNEL_TRACE),
                                   create_mode=True)
    assert sent["facts"]["kernel"] == "rust" and sent["facts"]["kernel_read"] is True


def test_a_stale_metadata_name_never_feeds_a_published_execution_fact():
    """The #28332 wiring, pinned against reintroduction: stage 5 never reads
    rec["kernel"] straight (the registry fact, the commit and the PR body are
    covered behaviorally above) and resolves the kernel exactly once."""
    src = Path(d.__file__).read_text(encoding="utf-8")
    fn = src.split("def stage5_pr(", 1)[1].split("\n# ", 1)[0]
    assert 'rec.get("kernel")' not in fn
    assert "rec.get('kernel'" not in fn
    assert fn.count("published_execution_kernel(args, rec)") == 1
    for published in ('facts = {"kernel": executed_as,',
                      "{executed_as}{kernel_note}, ", "`{executed_as}`{kernel_note})"):
        assert published in fn, published


def test_the_first_run_records_the_kernel_it_executed_on():
    """run() opens real MCP sessions and has no offline end-to-end harness: the
    recording site is pinned where it stands -- after the execution verdict, on the
    very name every execution site of run() uses. A start alone must not record."""
    src = Path(d.__file__).read_text(encoding="utf-8")
    run = src.split("async def run(", 1)[1]
    assert "execution_verdict(rec, scratch)\n" in run
    verdict = run.index("execution_verdict(rec, scratch)")
    record = run.index("note_execution_kernel(rec, kname_used)")
    assert verdict < record < run.index("gates_then_verify(args, rec, src_nb, built_path")
    assert run.index('kid = await start_kernel(pm, args.kernel_override') < verdict, \
        "recording at the start would claim an execution before the cells ran"
    # the existing guard on the three override-aware execution sites still holds
    assert src.count('args.kernel_override or kernel["kernel_name"]') == 3


def test_a_kernel_start_alone_is_not_an_execution_measurement():
    """exec mode `none` starts a kernel and runs no cell; a repair restart that
    returns none clears rec["kernel_id"] while cells of the round never ran."""
    for rec in ({"kernel_id": "k1", "execution": []},      # nothing executed
                {"kernel_id": None, "execution": [{"cell": 0, "ok": True}]},  # dead restart
                {"kernel_id": "k1"},                       # crashed before execution
                {}):
        d.note_execution_kernel(rec, "rust")
        assert "executed_kernel" not in rec, rec
    ran = {"kernel_id": "k1", "execution": [{"cell": 0, "ok": False}]}
    d.note_execution_kernel(ran, "rust")
    assert ran["executed_kernel"]["name"] == "rust"     # a failed cell still RAN
    assert ran["executed_kernel"]["kernel_id"] == "k1"

# ---- stage 5 re-mints the App token and hands git a live one (CoursIA #29186, 29/11) ----
# A revision round was approved in 12 min, then its push died on "Invalid username or token":
# the launcher had baked an App token (1-hour life), minted hours before while the grain waited
# its turn, into an http.extraheader passed through GIT_CONFIG_*. git never reads GH_TOKEN.

def _b64_header(tok):
    import base64
    return "AUTHORIZATION: basic " + base64.b64encode(
        f"x-access-token:{tok}".encode("utf-8")).decode("ascii")


_STALE = _b64_header("ghs_stale")


def _app_env(monkeypatch, pairs):
    """A launch with the App wired and `pairs` passed through GIT_CONFIG_*."""
    monkeypatch.setenv("NBCODER_GH_APP_ID", "5751481")
    monkeypatch.setenv("NBCODER_GH_KEY", "k.pem")
    for i in range(8):
        monkeypatch.delenv(f"GIT_CONFIG_KEY_{i}", raising=False)
        monkeypatch.delenv(f"GIT_CONFIG_VALUE_{i}", raising=False)
    monkeypatch.setenv("GIT_CONFIG_COUNT", str(len(pairs)))
    for i, (k, v) in enumerate(pairs):
        monkeypatch.setenv(f"GIT_CONFIG_KEY_{i}", k)
        monkeypatch.setenv(f"GIT_CONFIG_VALUE_{i}", v)


def test_git_auth_env_rewrites_every_launch_auth_header_in_place(monkeypatch):
    import os
    _app_env(monkeypatch, [("http.extraheader", _STALE),
                           ("core.autocrlf", "false"),
                           ("http.https://github.com/.extraheader", "Authorization: Basic eA=="),
                           ("http.extraheader", "X-Trace: 1")])
    env = d.git_auth_env("ghs_fresh")
    assert env is not None and env["GIT_CONFIG_COUNT"] == "4"          # nothing added
    assert env["GIT_CONFIG_VALUE_0"] == env["GIT_CONFIG_VALUE_2"] == _b64_header("ghs_fresh")
    assert env["GIT_CONFIG_VALUE_1"] == "false"                         # not a header
    assert env["GIT_CONFIG_VALUE_3"] == "X-Trace: 1"                    # not an auth header
    assert os.environ["GIT_CONFIG_VALUE_0"] == _STALE, "the driver's own env is untouched"


@pytest.mark.parametrize("case", ["no-app", "no-token", "credential-helper", "bad-count",
                                  "no-count", "other-header"])
def test_git_auth_env_inherits_when_there_is_nothing_to_refresh(monkeypatch, case):
    pairs = {"credential-helper": [("credential.helper", ""),
                                   ("credential.helper", "!bash cred.sh")],
             "other-header": [("http.extraheader", "X-Trace: 1")]}.get(
        case, [("http.extraheader", _STALE)])
    _app_env(monkeypatch, pairs)
    token = "ghs_fresh"
    if case == "no-app":
        monkeypatch.delenv("NBCODER_GH_APP_ID")
    elif case == "no-token":
        token = None
    elif case == "bad-count":
        monkeypatch.setenv("GIT_CONFIG_COUNT", "one")
    elif case == "no-count":
        monkeypatch.delenv("GIT_CONFIG_COUNT")
    assert d.git_auth_env(token) is None


def test_the_refreshed_environment_reaches_git(tmp_path, monkeypatch):
    """A real git reads the rewritten header from the child's environment."""
    wt, _ = _push_repo(tmp_path)
    _app_env(monkeypatch, [("http.extraheader", _STALE)])
    env = d.git_auth_env("ghs_fresh")
    rc, out = d._git(wt, "config", "--get-all", "http.extraheader", env=env)
    assert rc == 0 and out == _b64_header("ghs_fresh")
    rc, out = d._git(wt, "config", "--get-all", "http.extraheader")
    assert rc == 0 and out == _STALE                     # without env=: inherited, as before


def test_push_branch_hands_its_environment_to_both_calls_that_reach_origin(tmp_path,
                                                                         monkeypatch):
    import subprocess
    seen = []

    def git(w, *a, timeout=300, **k):
        seen.append((a[0], k))
        if a[0] == "push":
            raise subprocess.TimeoutExpired(["git", *a], timeout)
        return 0, ""
    monkeypatch.setattr(d, "_git", git)
    # the push reads _git_both (both streams, review c0377): patch it the same way
    monkeypatch.setattr(d, "_git_both", git)
    env = {"GIT_CONFIG_COUNT": "0"}
    d._push_branch(tmp_path, "b", timeout=5, env=env)
    # the local rev-parse between them never reaches origin: it inherits
    assert seen == [("push", {"env": env}), ("rev-parse", {}), ("ls-remote", {"env": env})]
    seen.clear()
    d._push_branch(tmp_path, "b", timeout=5)
    assert seen == [("push", {}), ("rev-parse", {}), ("ls-remote", {})]   # None: no env=


def _stage5_auth(tmp_path, monkeypatch, refreshed, prepare=None, expect_verdict="pr-created",
                 push_real=True):
    """A real stage 5 (branch, commit, push to a bare origin) with fake gh: what token
    each gh leg got, what environment the push and the drift fetch got."""
    from types import SimpleNamespace

    wt, _ = _push_repo(tmp_path)
    if prepare:
        prepare(wt)
    nb_rel = "Series/Planners-05c-Rust.ipynb"
    (wt / "Series").mkdir()
    built = tmp_path / "built.ipynb"
    built.write_text("{}", encoding="utf-8")
    args = SimpleNamespace(
        issue=29186, notebook=nb_rel, pr_branch="nbcoder/auth-29186", agent="producer",
        verifier_agent="critic", grain_tier="MED", lane="myia-po-2028:claudish",
        pr_base="main", pr_repo="jsboige/CoursIA", out_dir=str(tmp_path),
        kernel_override=None, repo=str(wt))
    seen = {"mints": 0, "tokens": [], "push": None, "drift": None}
    monkeypatch.setattr(d, "lane_predecessor", lambda *a: None)

    def refresh(repo_dir):
        seen["mints"] += 1
        return refreshed

    def fake_gh(argv, token=None, timeout=60):
        seen["tokens"].append(token)
        if argv[1].endswith("/pulls"):
            return 0, json.dumps({"number": 29300, "html_url": "pr-url"})
        return 0, "{}"
    real_push = d._push_branch

    def push(w, branch, **k):
        seen["push"] = k.get("env")
        return real_push(w, branch, **k) if push_real else (0, "")

    def drift(*a, **k):
        seen["drift"] = k.get("env")
        return {"drift": "none"}
    monkeypatch.setattr(d, "refresh_gh_token", refresh)
    monkeypatch.setattr(d, "gh", fake_gh)
    monkeypatch.setattr(d, "_push_branch", push)
    monkeypatch.setattr(d, "stage5_source_drift", drift)
    monkeypatch.setattr(d, "_load_integrate_module", lambda: SimpleNamespace(
        integrate=lambda *a, **k: {"touched": [], "nav": {}, "readme": {}, "pair": None},
        register_pair=lambda *a, **k: {"registered": False},
        find_twin_pair=lambda *a: None, replay_guards=lambda *a: [],
        # main (ms#1912) reads the repo guards measured red after the integration
        red_guards=lambda guards: []))
    rec = {**_STALE_KERNEL_TRACE,
           "create_mode": {"source": "Series/Planners-05c-Python.ipynb", "target": nb_rel}}
    d.stage5_pr(args, rec, wt, built, {"issue": 29186}, "ghs_run_start")
    assert rec["verdict"] == expect_verdict, rec.get("pr")
    return rec, seen


def test_stage5_re_mints_before_it_reaches_github(tmp_path, monkeypatch):
    _app_env(monkeypatch, [("http.extraheader", _STALE)])
    rec, seen = _stage5_auth(tmp_path, monkeypatch, refreshed="ghs_fresh")
    assert seen["mints"] == 1
    assert seen["tokens"] and set(seen["tokens"]) == {"ghs_fresh"}       # every gh leg
    for leg in ("push", "drift"):
        assert seen[leg]["GIT_CONFIG_VALUE_0"] == _b64_header("ghs_fresh"), leg
    assert rec["pr"]["gh_token"] == "re-minted"
    assert rec["pr"]["git_auth"] == "launch-header-refreshed"
    assert "ghs_fresh" not in json.dumps(rec), "the token never lands in the record"


def test_a_failed_mint_keeps_the_token_the_stage_was_given(tmp_path, monkeypatch):
    _app_env(monkeypatch, [("http.extraheader", _STALE)])
    rec, seen = _stage5_auth(tmp_path, monkeypatch, refreshed=None)
    assert set(seen["tokens"]) == {"ghs_run_start"}
    assert seen["push"]["GIT_CONFIG_VALUE_0"] == _b64_header("ghs_run_start")
    assert rec["pr"]["gh_token"] == "mint-failed"


def test_without_an_app_stage5_mints_nothing_and_git_inherits(tmp_path, monkeypatch):
    _app_env(monkeypatch, [("http.extraheader", _STALE)])
    monkeypatch.delenv("NBCODER_GH_APP_ID")
    rec, seen = _stage5_auth(tmp_path, monkeypatch, refreshed="ghs_fresh")
    assert seen["mints"] == 0 and set(seen["tokens"]) == {"ghs_run_start"}
    assert seen["push"] is None and seen["drift"] is None
    assert rec["pr"]["gh_token"] == "no-app" and rec["pr"]["git_auth"] == "inherited"



# ---- 30/11: what git would SEND is read FROM GIT (review myia-web2:roo-extensions) ----

_GH_ORIGIN = "https://github.com/example/example.git"


def _gh_origin(wt, url=_GH_ORIGIN):
    import subprocess
    subprocess.run(["git", "-C", str(wt), "remote", "set-url", "origin", url], check=True,
                   capture_output=True)


@pytest.mark.parametrize("case, expected", [
    ("launch-header", "launch-header-refreshed"),
    ("local-origin", "launch-header-refreshed"),
    ("no-header", "not-in-env"),
    ("no-app", "inherited"),
    ("file-url-section", "shadowed"),
    ("file-plain-key", "shadowed"),
    ("command-line", "shadowed"),
    ("undecodable", "shadowed"),
    ("other-host", "launch-header-refreshed"),
    ("same-token-other-case", "launch-header-refreshed"),
    ("non-auth-header", "launch-header-refreshed"),
    ("scoped-more-specific-stale", "shadowed"),
    ("scoped-less-specific-stale", "shadowed"),
    ("scoped-earlier-more-specific-fresh", "launch-header-refreshed"),
    ("wildcard-base", "shadowed"),
    ("wildcard-other-host", "launch-header-refreshed"),
    ("scoped-other-scheme", "launch-header-refreshed"),
    ("scoped-other-port", "launch-header-refreshed"),
    ("scoped-other-path", "launch-header-refreshed"),
])
def test_git_auth_state_is_read_from_git(tmp_path, monkeypatch, case, expected):
    """The rewrite is only a claim about ONE channel. Measured 30/11 on git 2.56.0, the
    headers read ON THE WIRE: git sends SEVERAL extraheaders for one origin -- the
    root's, a wildcard host's, an exact host's, a shorter and a longer path's -- but the
    SET depends on the config ORDER: the collector keeps a base unless it is STRICTLY
    worse than one read before it. So the truth is asked of git, not of the environment
    we built, and `scoped-earlier-more-specific-fresh` is the case that distinguishes
    the two readings: the shorter STALE base, written after a more specific FRESH one,
    is never on the wire, so the push is safe (the over-inclusive reading refused it)."""
    wt, sh = _push_repo(tmp_path)
    origin = ("https://foo.example.com/base/x.git" if case.startswith("wildcard-")
              else "https://example.com/base/x.git" if case.startswith("scoped-")
              else _GH_ORIGIN)
    if case != "local-origin":
        _gh_origin(wt, origin)
    pairs, token = [("http.extraheader", _STALE)], "ghs_fresh"
    if case == "no-header":
        pairs = [("http.extraheader", "X-Trace: 1")]
    elif case == "file-url-section":
        sh("git", "-C", str(wt), "config", "http.https://github.com/.extraheader", _STALE)
    elif case == "file-plain-key":
        sh("git", "-C", str(wt), "config", "--add", "http.extraheader", _STALE)
    elif case == "command-line":
        monkeypatch.setenv("GIT_CONFIG_PARAMETERS", f"'http.extraheader={_STALE}'")
    elif case == "undecodable":
        sh("git", "-C", str(wt), "config", "http.https://github.com/.extraheader",
           "Authorization: Basic !!!not-base64!!!")
    elif case == "other-host":
        sh("git", "-C", str(wt), "config", "http.https://gitlab.com/.extraheader", _STALE)
    elif case == "same-token-other-case":
        sh("git", "-C", str(wt), "config", "http.https://github.com/.extraheader",
           "authorization: basic " + _b64_header("ghs_fresh").split("basic ")[1])
    elif case == "non-auth-header":
        pairs = [("http.extraheader", _STALE), ("http.extraheader", "X-Trace: 1")]
    elif case == "wildcard-base":
        # a wildcard HOST stands for one label: it reaches example.com, so git sends it
        sh("git", "-C", str(wt), "config", "http.https://*.example.com/.extraheader", _STALE)
    elif case == "wildcard-other-host":
        # the wildcard stands for one label of ANOTHER host: it reaches nothing
        sh("git", "-C", str(wt), "config", "http.https://*.other.com/.extraheader", _STALE)
    elif case == "scoped-other-scheme":
        sh("git", "-C", str(wt), "config", "http.http://example.com/base.extraheader", _STALE)
    elif case == "scoped-other-port":
        sh("git", "-C", str(wt), "config", "http.https://example.com:8443/base.extraheader", _STALE)
    elif case == "scoped-other-path":
        sh("git", "-C", str(wt), "config", "http.https://example.com/other.extraheader", _STALE)
    elif case == "scoped-earlier-more-specific-fresh":
        # the more specific FRESH base is read FIRST; the shorter STALE base written
        # after it is STRICTLY worse, so git never sends it -- a safe push. The
        # over-inclusive "every base that matches" reading refused this one.
        sh("git", "-C", str(wt), "config", "http.https://example.com/base.extraheader",
           _b64_header("ghs_fresh"))
        sh("git", "-C", str(wt), "config", "http.https://example.com/.extraheader", _STALE)
    elif case.startswith("scoped-"):
        # TWO bases match origin and git sends BOTH: a stale one is a dead token
        # whatever its specificity
        stale_key = ("http.https://example.com/.extraheader"
                     if case == "scoped-less-specific-stale"
                     else "http.https://example.com/base.extraheader")
        fresh_key = ("http.https://example.com/base.extraheader"
                     if case == "scoped-less-specific-stale"
                     else "http.https://example.com/.extraheader")
        sh("git", "-C", str(wt), "config", stale_key, _STALE)
        sh("git", "-C", str(wt), "config", fresh_key, _b64_header("ghs_fresh"))
    _app_env(monkeypatch, pairs)
    if case == "no-app":
        monkeypatch.delenv("NBCODER_GH_APP_ID")
    state, sources = d.git_auth_state(wt, token, d.git_auth_env(token))
    assert state == expected, (case, state, sources)
    if expected == "shadowed":
        assert sources and all("ghs_" not in s for s in sources)
    if case == "scoped-more-specific-stale":
        assert any("example.com/base.extraheader" in s for s in sources), sources
        assert not any("example.com/.extraheader" in s for s in sources), sources
    if case == "scoped-less-specific-stale":
        assert any("example.com/.extraheader" in s for s in sources), sources
        assert not any("example.com/base.extraheader" in s for s in sources), sources
    if case == "wildcard-base":
        assert any("*.example.com" in s for s in sources), sources


def test_stage5_refuses_to_push_when_git_would_send_a_dead_token(tmp_path, monkeypatch):
    """The rewrite is recorded only when git agrees. A config FILE holding an
    Authorization extraheader for origin makes the record say `shadowed` and refuses the
    delivery before any git gesture -- nothing dead goes on the wire."""
    def prepare(wt):
        _gh_origin(wt)
        d._git(wt, "config", "http.https://github.com/.extraheader", _STALE)

    _app_env(monkeypatch, [("http.extraheader", _STALE)])
    rec, seen = _stage5_auth(tmp_path, monkeypatch, refreshed="ghs_fresh", prepare=prepare,
                             expect_verdict="pr-auth-shadowed", push_real=False)
    assert seen["push"] is None and seen["drift"] is None, "refused before any gesture"
    assert rec["pr"]["gh_token"] == "re-minted" and rec["pr"]["git_auth"] == "shadowed"
    assert rec["pr"]["git_auth_sources"], "the record says where the other header lives"
    assert "ghs_stale" not in json.dumps(rec) and "ghs_fresh" not in json.dumps(rec)
    assert "not the fresh token" in rec["pr"]["error"]


def test_a_stale_base_kept_by_the_order_is_held(tmp_path, monkeypatch):
    """Measured 30/11 on git 2.56.0, on the wire: the shorter and the longer base ride
    together -- but only in THIS order. The shorter STALE base is read first, so it is
    the best so far and kept; the longer FRESH one is read after and is not strictly
    worse, so it is kept too. Both are on the wire, so the oracle holds the stale one
    and refuses. (The mirror order -- the longer FRESH base first -- sends only that
    one: `scoped-earlier-more-specific-fresh` above.) A note of mine held only the
    longest base, which is not git's rule either."""
    wt, sh = _push_repo(tmp_path)
    _gh_origin(wt, "https://example.com/base/x.git")
    sh("git", "-C", str(wt), "config", "http.https://example.com/.extraheader", _STALE)
    sh("git", "-C", str(wt), "config", "http.https://example.com/base.extraheader",
       _b64_header("ghs_fresh"))
    _app_env(monkeypatch, [("http.extraheader", _b64_header("ghs_fresh"))])
    token = "ghs_fresh"
    state, sources = d.git_auth_state(wt, token, d.git_auth_env(token))
    assert state == "shadowed", (state, sources)
    assert any("example.com/.extraheader" in s for s in sources), sources
    assert not any("example.com/base.extraheader" in s for s in sources), sources


def test_two_values_of_the_same_key_are_both_held(tmp_path, monkeypatch):
    """vllm-f3, 30/11: one key may carry several values, and git sends them ALL --
    `{ROOT, ROOT}` puts two Authorization headers on the request. The oracle iterates
    entries, never a dict keyed by name, so a stale value written beside a fresh one of
    the SAME key is still held and refused. A refactor to `{key: value}` would drop the
    dead token here, so this pin is the guard against it."""
    wt, sh = _push_repo(tmp_path)
    _gh_origin(wt)
    # two values of the same `http.extraheader`: a stale one first, then the fresh one
    sh("git", "-C", str(wt), "config", "--add", "http.extraheader", _STALE)
    sh("git", "-C", str(wt), "config", "--add", "http.extraheader", _b64_header("ghs_fresh"))
    _app_env(monkeypatch, [("http.extraheader", _b64_header("ghs_fresh"))])
    token = "ghs_fresh"
    state, sources = d.git_auth_state(wt, token, d.git_auth_env(token))
    assert state == "shadowed", (state, sources)
    assert any("http.extraheader" in s for s in sources), sources


_MATCH_RULE_CASES = [
    ("https://example.com/base", "https://example.com/base/x.git", True),
    ("https://example.com/base", "https://example.com/basefoo", False),
    ("https://example.com/base/", "https://example.com/base", True),
    ("https://example.com/", "https://example.com/x", True),
    ("https://example.com", "https://example.com.evil.org/x.git", False),
    ("https://example.com:443", "https://example.com/x.git", True),
    ("https://example.com", "https://example.com:8443/x.git", False),
    ("https://example.com:8443", "https://example.com/x.git", False),
    ("https://EXAMPLE.com/base", "https://example.com/base/x.git", True),
    ("HTTPS://example.com", "https://example.com/x.git", True),
    ("http://example.com/base", "https://example.com/base/x.git", False),
    ("https://*.example.com", "https://foo.example.com/x.git", True),
    ("https://*.example.com", "https://bar.foo.example.com/x.git", False),
    ("https://*.example.com", "https://example.com/x.git", False),
    ("https://f*.example.com", "https://foo.example.com/x.git", False),
    ("https://*.example.com/base", "https://foo.example.com/base/x.git", True),
    ("https://*.example.com/base", "https://foo.example.com/other/x.git", False),
    ("https://user@example.com", "https://example.com/x.git", False),
    ("https://user@example.com", "https://user@example.com/x.git", True),
    ("https://example.com", "https://user@example.com/x.git", True),
]


def test_the_match_rule_is_gits_own(tmp_path):
    """The matcher is git's rule, base by base: the same question is put to git --
    `git config --get-urlmatch`, with only that base configured, read outside any
    repository so no local config can answer -- and to the matcher. They must answer
    the same. Measured 30/11 on git 2.56.0."""
    import os
    import subprocess
    outside = tmp_path / "outside"
    outside.mkdir()
    for base, url, expected in _MATCH_RULE_CASES:
        env = dict(os.environ)
        env["GIT_CONFIG_NOSYSTEM"] = "1"
        env["GIT_CONFIG_GLOBAL"] = os.devnull
        for k in list(env):
            if k.startswith(("GIT_CONFIG_KEY_", "GIT_CONFIG_VALUE_")):
                env.pop(k)
        env["GIT_CONFIG_COUNT"] = "1"
        env["GIT_CONFIG_KEY_0"] = f"http.{base}.extraheader"
        env["GIT_CONFIG_VALUE_0"] = "PROBE"
        p = subprocess.run(["git", "config", "--get-urlmatch", "http.extraheader", url],
                           capture_output=True, text=True, encoding="utf-8",
                           errors="replace", env=env, cwd=str(outside))
        git_says = p.stdout.strip() == "PROBE"
        assert git_says == expected, ("git disagrees with the table", base, url,
                                      p.stdout, p.stderr)
        assert d._base_reaches(base, url) == git_says, ("the matcher disagrees with git",
                                                         base, url)


def test_the_wire_set_is_the_collector_replayed(tmp_path):
    """Measured 30/11 on git 2.56.0, read ON THE WIRE by a local server that records
    what it receives, over THREE config orders of the same three bases (root, a
    wildcard host, the exact host). The wire set is not "every base that matches":
    the collector of `urlmatch.c` keeps a base unless it is STRICTLY worse than one
    read before it, so the ORDER decides, and the root key is not always sent. Each
    order's wire tokens are ALSO compared with `_kept_bases` replayed over the same
    entries, so the oracle and git are held together: a git that changes the rule, or
    a replay that drifts from it, is caught here rather than in a refused -- or a
    wrongly allowed -- delivery."""
    import base64
    import http.server
    import os
    import subprocess
    import threading

    received = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            received.append(self.headers.get_all("Authorization") or [])
            self.send_response(401)
            self.send_header("WWW-Authenticate", 'Basic realm="probe"')
            self.send_header("Content-Length", "0")
            self.end_headers()

        def log_message(self, *args):
            pass

    try:
        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    except OSError as exc:                     # a seat that forbids the socket: no wire
        pytest.skip(f"no loopback listener here: {exc}")
    port = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    outside = tmp_path / "outside"
    outside.mkdir()

    def wire_token(h):
        raw = base64.b64decode(h.split(" ", 1)[1].strip()).decode("utf-8", "replace")
        return raw.split(":", 1)[1] if ":" in raw else raw

    def run(order):
        """`order`: [(key, token)], key carrying a `{port}` placeholder. Returns the
        tokens git PUT ON THE WIRE and the tokens `_kept_bases` predicts for the same
        entries in the same read order."""
        env = dict(os.environ)
        env["GIT_CONFIG_NOSYSTEM"] = "1"
        env["GIT_CONFIG_GLOBAL"] = os.devnull
        env["GIT_TERMINAL_PROMPT"] = "0"
        env["GIT_ASKPASS"] = ""            # a seat that sets one would make git ask
        env["SSH_ASKPASS"] = ""
        for k in list(env):
            if k.startswith(("GIT_CONFIG_KEY_", "GIT_CONFIG_VALUE_")):
                env.pop(k)
        env["GIT_CONFIG_COUNT"] = str(len(order))
        entries = []
        for i, (key, tok) in enumerate(order):
            key = key.format(port=port)
            value = "" if tok is None else _b64_header(tok)
            env[f"GIT_CONFIG_KEY_{i}"] = key
            env[f"GIT_CONFIG_VALUE_{i}"] = value
            entries.append(("", key, value))
        received.clear()
        try:
            subprocess.run(["git", "ls-remote", f"http://127.0.0.1:{port}/x.git"],
                           capture_output=True, text=True, encoding="utf-8",
                           errors="replace", env=env, cwd=str(outside), timeout=60)
        except subprocess.TimeoutExpired:
            pytest.skip("git did not answer on the wire here")
        on_wire = [wire_token(h) for h in received[0]] if received else None
        predicted = [d._auth_header_token(v) for (_o, _k, v)
                     in d._kept_bases(entries, f"http://127.0.0.1:{port}/x.git")]
        return on_wire, predicted

    ROOT = ("http.extraheader", "ghs_root")
    HOST = ("http.http://127.0.0.1:{port}.extraheader", "ghs_host")
    WILD = ("http.http://*.0.0.1:{port}.extraheader", "ghs_wild")
    TRAIL = ("http.http://127.0.0.*:{port}.extraheader", "ghs_trail")
    SKEY = "http.http://127.0.0.1:{port}.extraheader"
    try:
        on_wire, predicted = run([HOST, ROOT])        # root read LAST: strictly worse
        assert on_wire is not None, "git sent nothing: the wire was not read"
        assert sorted(on_wire) == ["ghs_host"], on_wire
        assert sorted(predicted) == ["ghs_host"], predicted

        on_wire, predicted = run([ROOT, HOST, WILD])  # wildcard (host text 7) after exact (9)
        assert sorted(on_wire) == ["ghs_host", "ghs_root"], on_wire
        assert sorted(predicted) == sorted(on_wire), (predicted, on_wire)

        on_wire, predicted = run([ROOT, WILD, HOST])  # exact (9) after wildcard (7): all ride
        assert sorted(on_wire) == ["ghs_host", "ghs_root", "ghs_wild"], on_wire
        assert sorted(predicted) == sorted(on_wire), (predicted, on_wire)

        on_wire, predicted = run([HOST, TRAIL])       # equal host text (9, 9): equality passes
        assert sorted(on_wire) == ["ghs_host", "ghs_trail"], on_wire
        assert sorted(predicted) == sorted(on_wire), (predicted, on_wire)

        # EMPTY value (measured 30/11, nine vectors): a KEPT entry whose value is empty
        # resets the accumulated list; a skipped (strictly-worse) one is inert. `None`
        # as the token poses an EMPTY config value.
        on_wire, predicted = run([ROOT, (SKEY, None)])   # scoped empty WINS: clears all
        assert on_wire == [], on_wire
        assert predicted == [], predicted

        on_wire, predicted = run([(SKEY, None), ROOT])   # empty first: later root loses
        assert on_wire == [], on_wire
        assert predicted == [], predicted

        on_wire, predicted = run([ROOT, (SKEY, "ghs_host"), (ROOT[0], None)])
        # a root-empty AFTER a more specific scoped winner is INERT: both survive
        assert sorted(on_wire) == ["ghs_host", "ghs_root"], on_wire
        assert sorted(predicted) == sorted(on_wire), (predicted, on_wire)

        on_wire, predicted = run([(ROOT[0], None), (SKEY, "ghs_host")])
        # J: a kept-empty does NOT block a LATER, better entry from feeding the list
        assert sorted(on_wire) == ["ghs_host"], on_wire
        assert sorted(predicted) == sorted(on_wire), (predicted, on_wire)

        on_wire, predicted = run([ROOT, (SKEY, None), (ROOT[0], "ghs_b")])
        # K: after a clear, `best` is NOT reset -- the later root=B is still strictly
        # worse than the scoped winner and stays out. A mutant that reset `best` would
        # emit ghs_b and is killed here (the empty-clear must not reopen the list).
        assert on_wire == [], on_wire
        assert predicted == [], predicted
    finally:
        srv.shutdown()


def test_the_worktree_is_read_beside_the_verifier_once_and_only_to_deliver(tmp_path, monkeypatch):
    """22/12: the delivery's files are opened while the model verifies. The thread is over
    before stage 4 returns (nothing may hold a file open when stage 5 moves the worktree)."""
    from types import SimpleNamespace
    seen = []
    fake = SimpleNamespace(warm_worktree=lambda p: seen.append(p) or {"files": 3, "elapsed_s": 0.1})
    monkeypatch.setattr(d, "_load_integrate_module", lambda: fake)
    rec = {"stages": {"worktree": {"path": str(tmp_path)}}}
    assert d.warm_worktree_beside(SimpleNamespace(max_stage=4), rec) is None and not seen
    d.warm_worktree_beside(SimpleNamespace(max_stage=5), rec).join(30)
    assert seen == [tmp_path] and rec["stages"]["worktree_warm"] == {"files": 3, "elapsed_s": 0.1}
    assert d.warm_worktree_beside(SimpleNamespace(max_stage=5), rec) is None   # once per run
    assert d.warm_worktree_beside(SimpleNamespace(max_stage=5),
                                  {"stages": {"worktree": {"path": str(tmp_path / "no")}}}) is None

    def boom(path):
        raise RuntimeError("no")
    fake.warm_worktree = boom
    rec = {"stages": {"worktree": {"path": str(tmp_path)}}}
    d.warm_worktree_beside(SimpleNamespace(max_stage=5), rec).join(30)
    assert rec["stages"]["worktree_warm"] == {"error": "RuntimeError: no"}


def test_a_kernel_start_is_not_capped_by_the_flat_client_budget():
    """28/12, po-2025 (SL-09, and the four grains of the 07:28Z cohort): the client's flat
    300 s expired while the server was still starting the Rust kernel -- the server's own
    budget for a start is the kernel's `kernel_start_timeout` (600 s on that seat) plus its
    transport margin. The transport then died and the whole grain ended
    `crashed:ExceptionGroup: ... I/O operation on closed pipe`. The client's cap on a
    start has to sit ABOVE the server's budget, or the client always gives up first.
    """
    import asyncio
    from types import SimpleNamespace

    seen = []

    class FakeSession:
        async def call_tool(self, tool, payload, read_timeout_seconds=None):
            seen.append((tool, read_timeout_seconds.total_seconds()))
            return SimpleNamespace(content=[SimpleNamespace(text='{"kernel_id": "k1"}')])

    kid = asyncio.run(d.start_kernel(FakeSession(), "rust", Path(".")))
    assert kid == "k1"
    assert seen[0][0] == "manage_kernel"
    assert seen[0][1] == d.KERNEL_START_READ_TIMEOUT_S
    assert d.KERNEL_START_READ_TIMEOUT_S > d.PM_READ_TIMEOUT_S

    # every other papermill call keeps the flat cap
    seen.clear()
    asyncio.run(d.pm_call(FakeSession(), "read_notebook", {}))
    assert seen[0][1] == d.PM_READ_TIMEOUT_S
