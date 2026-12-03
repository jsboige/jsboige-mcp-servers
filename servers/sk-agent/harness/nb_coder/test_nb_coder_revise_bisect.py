#!/usr/bin/env python3
# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# NEW in this tree (29/11): no jsboige/vllm original. The cut answer's ending is pinned
# verbatim from a po-2028:claudish run record: CoursIA#29148, revision round 4 (batch o119,
# 29/11 20:17Z, `revisions[4].raw_tail`). This tree is the source of truth; the vllm copy of
# the sibling tests stays frozen at 7a09e1caec22441d9402ab25a222206c8905bfe1 -- never
# re-copy it over this tree.
# -----------------------------------------------------------------------------
"""Offline tests for a revision answer cut at its token cap.

CoursIA#29148, round 4: nine findings on seven cells, completion_tokens 32 768 =
BUILD_MAX_TOKENS, the answer ending inside a C# string. parse_or_repair skips the format
repair on a cut answer (the same budget would cut the re-emission), so the round came out
`unparsed`: the revision was never judged and the grain was released on it. The revision
now asks each half of the findings on its own -- split by cited cell, halved again while
--revise-bisect-depth allows -- merges what came back and goes on as for one answer. A half
that says RETRY defers the whole round and applies nothing (defer contract). No engine, no
MCP session, no GitHub.

The cut is read against the revision's own cap (REVISE_MAX_TOKENS, 02/12), not the build's:
that answer of 32 768 tokens now meets its cap almost three times earlier. Under the build
cap a loaded stream reaches the model entry's request timeout first (11 turns through 02/12,
the answered ones at a median 22.7 tok/s), so nothing is cut and nothing is bisected."""
import asyncio
import contextlib
import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

pytest.importorskip("mcp")

sys.path.insert(0, str(Path(__file__).resolve().parent))
import nb_coder_driver as D  # noqa: E402

# The last characters of the measured cut answer (CoursIA#29148 round 4), verbatim.
CUT_END_29148 = ("es deux dynamiques reste descriptive : une seule paire\\n// de trajectoires ne "
                 "constitue pas une demonstration statistique d'equivalence.\\ndouble "
                 "ecartDescriptif")
CUT = '```json\n{"cells":[{"idx":1,"cell_type":"code","source":"' + CUT_END_29148
# The revision's own cap: the cut answers below carry that many completion tokens, where the
# measured answer of 29/11 carried the build cap.
CAP = D.REVISE_MAX_TOKENS

# The window wall pinned in test_nb_coder_revise.py (CoursIA#28069, 23/11 00:08Z).
PROVIDER_WALL = ('("<class \'semantic_kernel.connectors.ai.open_ai.services.open_ai_chat_completion.'
                 'OpenAIChatCompletion\'> service failed to complete the prompt", RateLimitError('
                 '"Error code: 429 - {\'error\': {\'message\': \'Usage limit reached for 5 hour. '
                 'Your limit will reset at 2026-11-23 08:48:53\', \'type\': \'rate_limit_error\', '
                 '\'code\': None}}"))')


def _nb(tmp_path: Path) -> Path:
    """Eight cells: even = markdown, odd = code with one output each."""
    cells = []
    for i in range(8):
        if i % 2:
            cells.append({"cell_type": "code", "metadata": {}, "execution_count": i,
                          "source": [f"x{i} = {i}"],
                          "outputs": [{"output_type": "stream", "name": "stdout",
                                       "text": [f"{i}\n"]}]})
        else:
            cells.append({"cell_type": "markdown", "metadata": {}, "source": [f"Texte {i}."]})
    p = tmp_path / "built.ipynb"
    p.write_text(json.dumps({"nbformat": 4, "nbformat_minor": 5,
                             "metadata": {"kernelspec": {"name": "python3"}},
                             "cells": cells}, ensure_ascii=False), encoding="utf-8")
    return p


def _cells(p: Path) -> list:
    return json.loads(p.read_text(encoding="utf-8"))["cells"]


def _finding(cell, detail=None, severity="major"):
    return {"cell": cell, "severity": severity, "detail": detail or f"constat-{cell}"}


def _answer(*idx, contested=()):
    return {"response": "```json\n" + json.dumps({
        "cells": [{"idx": i, "cell_type": "code", "source": f"x{i} = {i} * 10"} for i in idx],
        "addressed": [{"cell": i, "how": f"corrige-{i}"} for i in idx],
        "contested": [{"cell": c, "why": f"conteste-{c}"} for c in contested]},
        ensure_ascii=False) + "\n```", "usage": {"prompt_tokens": 1000,
                                                  "completion_tokens": 900}}


def _cut(comp=CAP):
    return {"response": CUT, "usage": {"prompt_tokens": 55633, "completion_tokens": comp}}


def _engine(monkeypatch, answers: dict, verdicts: list, cap=CAP):
    """answers: stage -> envelope. verdicts: one (verdict, findings) per verifier call.
    cap: the max_tokens every revision call of the loop must ask for."""
    calls = {"stages": [], "caps": {}, "prompts": {}, "kernels": 0, "verify": []}

    @contextlib.asynccontextmanager
    async def fake_sessions(out_dir):
        yield "SK", "PM"

    async def fake_sk(sk, args, rec, stage, prompt, conv, max_tokens=None, model=None):
        calls["stages"].append(stage)
        calls["caps"][stage] = max_tokens
        calls["prompts"][stage] = prompt
        assert conv is None and max_tokens == cap     # fresh conversation, the revision budget
        rec["calls"].append({"stage": stage})
        env = dict(answers[stage])
        env.setdefault("conversation_id", f"c-{stage}")
        return env

    async def fake_start(pm, kname, cwd):
        calls["kernels"] += 1
        return f"k{calls['kernels']}"

    async def fake_exec(pm, nb_path, kid, idx):
        nb = json.loads(nb_path.read_text(encoding="utf-8"))
        for n, i in enumerate(idx, 1):
            nb["cells"][i]["execution_count"] = n
            nb["cells"][i]["outputs"] = [{"output_type": "stream", "name": "stdout",
                                          "text": ["ok\n"]}]
        nb_path.write_text(json.dumps(nb), encoding="utf-8")
        return [{"cell": i, "ok": True} for i in idx]

    async def fake_pm(pm, tool, payload):
        return {}

    def fake_verify(args, rec, src_nb, built_nb, out_dir, prior=None):
        verdict, findings = verdicts[len(calls["verify"])]
        calls["verify"].append(prior)
        rec["verify"] = {"verdict": verdict, "findings": findings}
        rec["verdict"] = {"approve": "verify-approved", "reject": "verify-reject"}[verdict]

    def never(*a, **k):
        raise AssertionError("a deferred round pays no kernel, no gate and no verifier")

    monkeypatch.setattr(D, "mcp_sessions", fake_sessions)
    monkeypatch.setattr(D, "sk_call_retry", fake_sk)
    monkeypatch.setattr(D, "start_kernel", fake_start if verdicts else never)
    monkeypatch.setattr(D, "execute_cells", fake_exec)
    monkeypatch.setattr(D, "pm_call", fake_pm)
    monkeypatch.setattr(D, "run_gates", (lambda *a, **kw: [{"gate": "g", "ok": True}])
                        if verdicts else never)
    monkeypatch.setattr(D, "stage4_verify", fake_verify if verdicts else never)
    return calls


def _rec(findings):
    return {"verdict": "verify-reject", "calls": [], "stages": {}, "conversation_id": "c-build",
            "verify": {"verdict": "reject", "findings": list(findings)}}


def _loop(rec, built, tmp_path, **kw):
    base = dict(revise_rounds=1, revise_extend=0, max_stage=4, from_spec=True,
                repair_rounds=0)
    base.update(kw)
    asyncio.run(D.revise_loop(
        SimpleNamespace(**base), rec, issue={"title": "T", "body": "B"},
        src_nb=tmp_path / "twin.ipynb", built_path=built, kname="python3", exec_dir=tmp_path,
        conventions="", create_mode=True, wt_path=tmp_path, out_dir=tmp_path))
    (entry,) = rec["revisions"]
    return entry


# ------------------------------------------------------------------- the pure helpers
def test_the_measured_ending_reads_as_a_cut():
    assert D.looks_truncated({"response": CUT})
    assert D.parse_json_report(CUT)[0] is None


@pytest.mark.parametrize("env, want", [
    (_cut(), True),                                              # the measured case
    ({"response": CUT}, False),                                  # no usage: the cap unmeasured
    ({"response": "je ne sais pas", "usage": {"completion_tokens": 40}}, False),
    (_cut(comp=CAP - 1), False),                                 # under the cap: no cut
    ({"response": CUT, "error": "boom", "usage": {"completion_tokens": CAP}}, False),
    ({"response": '```json\n{"cells":[]}\n```', "usage": {"completion_tokens": CAP}}, False),
    ({"response": "", "usage": {"completion_tokens": CAP}}, False),  # the empty cut's class
])
def test_revision_cut(env, want):
    assert D.revision_cut(env, CAP) is want


def test_split_on_the_cited_cells_and_the_first_cell_of_each_finding():
    fs = [_finding(7), _finding(1), {"cells": [3, 7], "detail": "deux"}, _finding(None),
          _finding(5)]
    first, second = D.split_findings_by_cell(fs)
    # cited cells 1 3 5 7 -> lower 1 3 / upper 5 7; [3, 7] goes by its FIRST cell; the
    # finding without a cell rides with the first half; none is asked twice.
    assert first == [fs[1], fs[2], fs[3]] and second == [fs[0], fs[4]]


@pytest.mark.parametrize("fs", [
    [],
    [_finding(4), _finding(4, "autre")],                 # one cell: nothing to halve
    [{"cells": [3, 7], "detail": "seul"}],               # two cells, one finding
    [_finding(None)],
])
def test_nothing_to_halve(fs):
    assert D.split_findings_by_cell(fs) is None


def test_merge_keeps_the_first_rewrite_of_a_cell_and_names_the_dropped_one():
    a = {"cells": [{"idx": 1, "source": "a1"}, {"idx": 3, "source": "a3"}],
         "addressed": [{"cell": 1}], "contested": "pas une liste"}
    b = {"cells": [{"idx": "3", "source": "b3"}, {"idx": 5, "source": "b5"}, "cassé"],
         "addressed": [{"cell": 5}], "contested": [{"cell": 7}]}
    merged, dup = D.merge_revision_parts([a, b])
    assert [c if isinstance(c, str) else c["source"] for c in merged["cells"]] == [
        "a1", "a3", "b5", "cassé"]
    assert dup == [3]
    assert merged["addressed"] == [{"cell": 1}, {"cell": 5}]
    assert merged["contested"] == [{"cell": 7}]


def test_the_halves_stay_toolless_and_the_flag_defaults_on():
    for stage in ("6-revise+4/a", "6-revise+0/a/b"):
        assert D.TOOLLESS_STAGE_RE.search(stage)
    args = D.build_parser().parse_args(["--issue", "1", "--notebook", "n.ipynb"])
    assert args.revise_bisect_depth == D.REVISE_BISECT_DEPTH == 2


# ------------------------------------------------------------------- the round
def test_a_cut_revision_is_asked_per_half_then_applied_and_judged(monkeypatch, tmp_path):
    built = _nb(tmp_path)
    fs = [_finding(1), _finding(3), _finding(5, severity="minor"), _finding(7)]
    calls = _engine(monkeypatch, {"6-revise+0": _cut(),
                                  "6-revise+0/a": _answer(1, 3),
                                  "6-revise+0/b": _answer(5, contested=(7,))},
                    [("approve", [])])
    rec = _rec(fs)
    e = _loop(rec, built, tmp_path)
    assert calls["stages"] == ["6-revise+0", "6-revise+0/a", "6-revise+0/b"]
    assert e["apply"]["replaced"] == [1, 3, 5] and rec["verdict"] == "verify-approved"
    assert [lf["result"] for lf in e["bisect"]["leaves"]] == ["parsed", "parsed"]
    assert e["bisect"]["completion_tokens"] == CAP and e["bisect"]["lost_findings"] == 0
    assert e["bisect"]["cut_tail"].endswith("ecartDescriptif") and e["bisect"]["dup_idx"] == []
    # each half sees ITS findings only; the verifier still gets all of them, plus both
    # halves' addressed/contested answers
    assert "constat-1" in calls["prompts"]["6-revise+0/a"]
    assert "constat-5" not in calls["prompts"]["6-revise+0/a"]
    assert "constat-5" in calls["prompts"]["6-revise+0/b"]
    assert "constat-1" not in calls["prompts"]["6-revise+0/b"]
    (prior,) = calls["verify"]
    assert prior["findings"] == fs
    assert [a["cell"] for a in prior["addressed"]] == [1, 3, 5]
    assert prior["contested"] == [{"cell": 7, "why": "conteste-7"}]
    # the kernel-repair conversation is a half that answered, never the cut one
    assert e["conversation_id"] == "c-6-revise+0/b"
    assert "".join(_cells(built)[3]["source"]) == "x3 = 3 * 10"


def test_a_cut_half_is_halved_again_within_the_depth(monkeypatch, tmp_path):
    built = _nb(tmp_path)
    fs = [_finding(1), _finding(3), _finding(5), _finding(7)]
    calls = _engine(monkeypatch, {"6-revise+0": _cut(), "6-revise+0/a": _cut(),
                                  "6-revise+0/a/a": _answer(1), "6-revise+0/a/b": _answer(3),
                                  "6-revise+0/b": _answer(5, 7)},
                    [("approve", [])])
    e = _loop(_rec(fs), built, tmp_path)
    assert calls["stages"] == ["6-revise+0", "6-revise+0/a", "6-revise+0/a/a",
                               "6-revise+0/a/b", "6-revise+0/b"]
    assert e["apply"]["replaced"] == [1, 3, 5, 7]
    assert [(lf["stage"], lf["result"]) for lf in e["bisect"]["leaves"]] == [
        ("6-revise+0/a", "cut"), ("6-revise+0/a/a", "parsed"), ("6-revise+0/a/b", "parsed"),
        ("6-revise+0/b", "parsed")]


@pytest.mark.parametrize("depth", [1, 2], ids=["depth-1", "depth-2"])
def test_both_halves_cut_again_cost_2_pow_depth_plus_1_minus_2_calls(monkeypatch, tmp_path,
                                                                     depth):
    """Review ms#2022 (ai-01, 29/11): "depth 2 = at most four leaf calls" was wrong. Every
    intermediate cut is paid and recorded too: with BOTH halves cut again the walk costs
    2^(d+1) - 2 calls -- 2 at depth 1 (nothing halved, both halves lost), 6 at depth 2, of
    which 4 are terminal leaves. The whole answer is never one call: the round that was cut
    is paid on top of the walk."""
    built = _nb(tmp_path)
    fs = [_finding(1), _finding(3), _finding(5), _finding(7)]
    answers = {st: _cut() for st in ("6-revise+0", "6-revise+0/a", "6-revise+0/b")}
    answers.update({"6-revise+0/a/a": _answer(1), "6-revise+0/a/b": _answer(3),
                    "6-revise+0/b/a": _answer(5), "6-revise+0/b/b": _answer(7)})
    calls = _engine(monkeypatch, answers, [("approve", [])])
    rec = _rec(fs)
    e = _loop(rec, built, tmp_path, revise_bisect_depth=depth)
    walked = calls["stages"][1:]                        # "6-revise+0" is the round cut first
    assert len(walked) == 2 ** (depth + 1) - 2          # 2 at depth 1, 6 at depth 2
    leaves = e["bisect"]["leaves"]
    assert [lf["stage"] for lf in leaves] == walked     # one leaf per call, in call order
    assert [lf["stage"] for lf in leaves if lf["result"] == "cut"] == ["6-revise+0/a",
                                                                      "6-revise+0/b"]
    if depth == 1:
        assert all(lf.get("lost") for lf in leaves)     # a half cut again at depth 1 is lost
        assert e["bisect"]["lost_findings"] == 4
        assert e["result"] == "unparsed" and rec["verdict"] == "verify-reject"
    else:
        assert not any(lf.get("lost") for lf in leaves)
        assert [lf["result"] for lf in leaves if lf["result"] == "parsed"] == ["parsed"] * 4
        assert e["apply"]["replaced"] == [1, 3, 5, 7] and rec["verdict"] == "verify-approved"


def test_a_half_of_one_finding_is_a_leaf_whatever_the_depth(monkeypatch, tmp_path):
    """The 2^(d+1) - 2 bound is an UPPER bound: the walk stops where the findings cannot be
    halved any more. At depth 3 with one finding per cell, halving `[1, 3]` gives `[1]`,
    which cannot split -- it is a lost leaf, not another pair of calls. Measured shape: 6
    calls for the walk, not 14."""
    built = _nb(tmp_path)
    fs = [_finding(1), _finding(3), _finding(5), _finding(7)]
    answers = {st: _cut() for st in ("6-revise+0", "6-revise+0/a", "6-revise+0/a/a",
                                     "6-revise+0/b")}
    answers.update({"6-revise+0/a/b": _answer(3), "6-revise+0/b/a": _answer(5),
                    "6-revise+0/b/b": _answer(7)})
    calls = _engine(monkeypatch, answers, [("approve", [])])
    rec = _rec(fs)
    e = _loop(rec, built, tmp_path, revise_bisect_depth=3)
    assert calls["stages"] == ["6-revise+0", "6-revise+0/a", "6-revise+0/a/a",
                               "6-revise+0/a/b", "6-revise+0/b", "6-revise+0/b/a",
                               "6-revise+0/b/b"]
    assert len(calls["stages"]) - 1 == 6 < 2 ** 4 - 2
    lost = [lf for lf in e["bisect"]["leaves"] if lf.get("lost")]
    assert [(lf["stage"], lf["cells"]) for lf in lost] == [("6-revise+0/a/a", [1])]
    assert e["bisect"]["lost_findings"] == 1 and e["apply"]["replaced"] == [3, 5, 7]


BOTH_CUT = ["6-revise+0/a", "6-revise+0/a/a", "6-revise+0/a/b",
            "6-revise+0/b", "6-revise+0/b/a", "6-revise+0/b/b"]


def test_the_bound_holds_when_every_leaf_is_cut_too(monkeypatch, tmp_path):
    """The bound is the DEPTH's, not the leaves' luck. The four terminal leaves are cut as
    well, and each still cites two cells, so only the depth stops the walk there: no seventh
    call is paid, every finding is named lost, and the round stays `unparsed` as before.
    (ms#2022's own bound test has its terminal leaves answered; a walk that forgot to
    decrement the depth passes it and fails here -- measured by the Hermes review, 30/11.)"""
    built = _nb(tmp_path)
    before = built.read_bytes()
    fs = [_finding(c) for c in range(1, 9)]       # quarters of two cells: still halvable
    calls = _engine(monkeypatch, {"6-revise+0": _cut(), **{st: _cut() for st in BOTH_CUT}},
                    [])
    rec = _rec(fs)
    e = _loop(rec, built, tmp_path)
    assert calls["stages"] == ["6-revise+0"] + BOTH_CUT
    lost = [(lf["stage"], lf["cells"]) for lf in e["bisect"]["leaves"] if lf.get("lost")]
    assert lost == [("6-revise+0/a/a", [1, 2]), ("6-revise+0/a/b", [3, 4]),
                    ("6-revise+0/b/a", [5, 6]), ("6-revise+0/b/b", [7, 8])]
    assert e["bisect"]["lost_findings"] == 8 and e["result"] == "unparsed"
    assert rec["verdict"] == "verify-reject" and built.read_bytes() == before


def test_the_depth_bounds_the_walk_and_a_lost_half_is_named(monkeypatch, tmp_path):
    """Depth 1: a half cut again is not halved; what the other half answered is applied and
    judged, the lost findings are counted -- the verifier still sees all of them."""
    built = _nb(tmp_path)
    fs = [_finding(1), _finding(3), _finding(5), _finding(7)]
    calls = _engine(monkeypatch, {"6-revise+0": _cut(), "6-revise+0/a": _cut(),
                                  "6-revise+0/b": _answer(5, 7)},
                    [("reject", [_finding(1), _finding(3)])])
    rec = _rec(fs)
    e = _loop(rec, built, tmp_path, revise_bisect_depth=1)
    assert calls["stages"] == ["6-revise+0", "6-revise+0/a", "6-revise+0/b"]
    lost = [lf for lf in e["bisect"]["leaves"] if lf.get("lost")]
    assert [(lf["stage"], lf["result"], lf["cells"]) for lf in lost] == [
        ("6-revise+0/a", "cut", [1, 3])]
    assert e["bisect"]["lost_findings"] == 2 and lost[0]["raw_tail"].endswith("ecartDescriptif")
    assert e["apply"]["replaced"] == [5, 7] and calls["verify"][0]["findings"] == fs
    assert rec["verdict"] == "verify-reject" and e["findings_out"] == 2


def test_a_half_that_says_retry_defers_the_round_and_applies_nothing(monkeypatch, tmp_path):
    built = _nb(tmp_path)
    before = built.read_bytes()
    fs = [_finding(1), _finding(3)]
    calls = _engine(monkeypatch, {"6-revise+0": _cut(), "6-revise+0/a": _answer(1),
                                  "6-revise+0/b": {"response": "", "error": PROVIDER_WALL}},
                    [])
    rec = _rec(fs)
    e = _loop(rec, built, tmp_path)
    assert calls["stages"] == ["6-revise+0", "6-revise+0/a", "6-revise+0/b"]
    assert rec["verdict"].startswith("deferred-by-provider-rate-limit:wall: ")
    assert rec["last_content_verdict"] == "verify-reject"
    assert e["result"].startswith("call-failed: ") and "apply" not in e
    assert built.read_bytes() == before          # the judged draft is the draft kept


# The model client's timeout envelope, as REVISE_TIMEOUT in test_nb_coder_revise.py.
REVISE_TIMEOUT = ("(\"<class 'semantic_kernel.connectors.ai.open_ai.services.open_ai_chat_"
                  "completion.OpenAIChatCompletion'> service failed to complete the prompt\", "
                  "APITimeoutError('Request timed out.'))")


@pytest.mark.parametrize("a, b, stages", [
    ({"response": "", "error": REVISE_TIMEOUT}, None, ["6-revise+0", "6-revise+0/a"]),
    (_answer(1), {"response": "", "error": REVISE_TIMEOUT},
     ["6-revise+0", "6-revise+0/a", "6-revise+0/b"]),
])
def test_a_half_that_timed_out_defers_the_round_and_applies_nothing(monkeypatch, tmp_path,
                                                                     a, b, stages):
    """ms#2057 review (vllm-a9, 02/12): a half whose call died on its time budget answered
    nothing. Marked `lost`, the other half would be applied and judged, and the reject that
    follows would name a content failure for a repair nobody heard. The half defers the
    round like a RETRY envelope: the walk stops there, nothing is applied, the reject is
    kept for a --revise-from resume."""
    built = _nb(tmp_path)
    before = built.read_bytes()
    fs = [_finding(1), _finding(3)]
    answers = {"6-revise+0": _cut(), "6-revise+0/a": a}
    if b is not None:
        answers["6-revise+0/b"] = b
    calls = _engine(monkeypatch, answers, [])
    rec = _rec(fs)
    e = _loop(rec, built, tmp_path)
    assert calls["stages"] == stages                     # the walk stops at the timed-out half
    assert rec["verdict"] == "deferred-by-revise-timeout: 6-revise+0"
    assert rec["last_content_verdict"] == "verify-reject"
    assert e["result"].startswith("call-failed: ") and "apply" not in e
    timed_out = e["bisect"]["leaves"][-1]
    assert timed_out["result"] == f"deferred-by-revise-timeout: {stages[-1]}"
    assert not timed_out.get("lost") and e["bisect"]["lost_findings"] == 0
    assert built.read_bytes() == before          # the judged draft is the draft kept


def test_a_half_whose_format_repair_timed_out_defers_the_round(monkeypatch, tmp_path):
    """ms#2057 review (02/12): a half answered in unreadable JSON and its format repair died
    on its time budget. The repair's timeout reaches the walk like the half's own would."""
    built = _nb(tmp_path)
    before = built.read_bytes()
    answers = {"6-revise+0": _cut(),
               "6-revise+0/a": {"response": '```json\n{"cells": [oops]}\n```'},
               "6-revise+0/a-format": {"response": "", "error": REVISE_TIMEOUT}}
    calls = _engine(monkeypatch, answers, [])
    stages: list = []

    async def fake_sk(sk, args, rec, stage, prompt, conv, max_tokens=None, model=None):
        stages.append(stage)          # the repair continues the half's conversation
        rec["calls"].append({"stage": stage})
        env = dict(answers[stage])
        env.setdefault("conversation_id", f"c-{stage}")
        return env

    monkeypatch.setattr(D, "sk_call_retry", fake_sk)
    rec = _rec([_finding(1), _finding(3)])
    e = _loop(rec, built, tmp_path)
    assert stages == ["6-revise+0", "6-revise+0/a", "6-revise+0/a-format"]
    assert rec["verdict"] == "deferred-by-revise-timeout: 6-revise+0"
    assert rec["last_content_verdict"] == "verify-reject"
    leaf = e["bisect"]["leaves"][-1]
    assert leaf["result"] == "deferred-by-revise-timeout: 6-revise+0/a"
    assert "apply" not in e and not calls["verify"]
    assert built.read_bytes() == before


def test_every_half_lost_keeps_the_old_unparsed_round(monkeypatch, tmp_path):
    built = _nb(tmp_path)
    before = built.read_bytes()
    calls = _engine(monkeypatch, {"6-revise+0": _cut(), "6-revise+0/a": _cut(),
                                  "6-revise+0/b": {"response": "je ne sais pas"}}, [])
    rec = _rec([_finding(1), _finding(3)])
    e = _loop(rec, built, tmp_path)
    assert len(calls["stages"]) == 3                    # [1] and [3] cannot be halved
    assert e["result"] == "unparsed" and rec["verdict"] == "verify-reject"
    assert e["raw_tail"].endswith("ecartDescriptif")   # the answer that broke, as before
    assert [lf["result"] for lf in e["bisect"]["leaves"]] == ["cut", "unparsed"]
    assert e["bisect"]["lost_findings"] == 2 and built.read_bytes() == before


@pytest.mark.parametrize("answer, fs, kw", [
    (_cut(comp=CAP - 1), [_finding(1), _finding(3)], {}),       # under the cap: no cut
    (_cut(), [_finding(1), _finding(1, "autre")], {}),          # one cited cell
    (_cut(), [_finding(1), _finding(3)], {"revise_bisect_depth": 0}),   # switched off
])
def test_no_bisect_keeps_one_call_and_the_unparsed_round(monkeypatch, tmp_path, answer, fs,
                                                          kw):
    built = _nb(tmp_path)
    calls = _engine(monkeypatch, {"6-revise+0": answer}, [])
    rec = _rec(fs)
    e = _loop(rec, built, tmp_path, **kw)
    assert calls["stages"] == ["6-revise+0"]
    assert e["result"] == "unparsed" and "bisect" not in e
    assert rec["verdict"] == "verify-reject"


# ------------------------------------------------------------------- the revision's own cap
def test_the_revision_answer_has_a_cap_of_its_own_under_the_build_one():
    """The bisect starts when an answer REACHES its cap. At the build cap a loaded stream
    never does: it dies on the model entry's request timeout first (measured 02/12 on
    ai-01, 100 answered turns at a median 22.7 tok/s against a 1 500 s timeout)."""
    assert 0 < D.REVISE_MAX_TOKENS < D.BUILD_MAX_TOKENS
    assert D.revise_cap(SimpleNamespace()) == D.REVISE_MAX_TOKENS              # flag absent
    assert D.revise_cap(SimpleNamespace(revise_max_tokens=None)) == D.REVISE_MAX_TOKENS
    assert D.revise_cap(SimpleNamespace(revise_max_tokens=0)) == D.BUILD_MAX_TOKENS
    assert D.revise_cap(SimpleNamespace(revise_max_tokens=4096)) == 4096
    args = D.build_parser().parse_args(["--issue", "1", "--notebook", "n.ipynb"])
    assert args.revise_max_tokens == D.REVISE_MAX_TOKENS


def test_every_revision_call_asks_for_the_revision_cap_halves_included(monkeypatch,
                                                                      tmp_path):
    built = _nb(tmp_path)
    fs = [_finding(1), _finding(3), _finding(5), _finding(7)]
    calls = _engine(monkeypatch, {"6-revise+0": _cut(), "6-revise+0/a": _answer(1, 3),
                                  "6-revise+0/b": _answer(5, 7)}, [("approve", [])])
    e = _loop(_rec(fs), built, tmp_path)
    assert calls["caps"] == {st: D.REVISE_MAX_TOKENS for st in
                             ("6-revise+0", "6-revise+0/a", "6-revise+0/b")}
    assert e["bisect"]["max_tokens"] == D.REVISE_MAX_TOKENS
    assert e["apply"]["replaced"] == [1, 3, 5, 7]


def test_an_answer_of_the_revision_cap_is_a_cut_there_and_none_at_the_build_cap():
    """The shape of the 02/12 resumes (#29787, #29793, #29796, #29790 round 3): under the
    build cap the answer is no cut, so the round has nothing to halve."""
    env = _cut()
    assert D.revision_cut(env, D.revise_cap(SimpleNamespace())) is True
    assert D.revision_cut(env, D.revise_cap(SimpleNamespace(revise_max_tokens=0))) is False


def test_zero_restores_the_build_cap_and_the_unparsed_round(monkeypatch, tmp_path):
    built = _nb(tmp_path)
    before = built.read_bytes()
    calls = _engine(monkeypatch, {"6-revise+0": _cut()}, [], cap=D.BUILD_MAX_TOKENS)
    rec = _rec([_finding(1), _finding(3)])
    e = _loop(rec, built, tmp_path, revise_max_tokens=0)
    assert calls["caps"] == {"6-revise+0": D.BUILD_MAX_TOKENS}
    assert calls["stages"] == ["6-revise+0"] and "bisect" not in e
    assert e["result"] == "unparsed" and rec["verdict"] == "verify-reject"
    assert built.read_bytes() == before
