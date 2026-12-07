#!/usr/bin/env python3
# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# NEW in this tree (04/12): no jsboige/vllm original. The failure it answers is MEASURED on
# the po-2028 OpenAI campaign (04/12), in the traces themselves: #29786 round 1 asked 12
# findings and named 6 cells in `addressed` (the verifier lifted exactly 6), round 2 asked 7
# and answered 2; #29787 round 1 asked 12 and answered 6. Each of those rounds paid a whole
# re-execution and a whole independent verification for half the list. This tree is the
# source of truth; the vllm copy of the sibling tests stays frozen at
# 7a09e1caec22441d9402ab25a222206c8905bfe1 -- never re-copy it over this tree.
# -----------------------------------------------------------------------------
"""Offline tests for draining a parsed revision answer that left findings unanswered.

An answer that is NOT cut at its token cap can still name only some of the findings: the
round is then applied, executed, gated and verified once, and the next round asks the rest
again -- one full verification per partial fix. The drain asks the findings the answer named
NOWHERE (neither `addressed`, nor `contested`, nor a rewritten cell) again in the SAME round,
against a working copy so the next answer sees the sources already rewritten, and the round
still executes and verifies ONCE. No engine, no MCP session, no GitHub.
"""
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

CAP = D.REVISE_MAX_TOKENS

# The window wall pinned in test_nb_coder_revise_bisect.py (CoursIA#28069, 23/11 00:08Z).
PROVIDER_WALL = ('("<class \'semantic_kernel.connectors.ai.open_ai.services.open_ai_chat_completion.'
                 'OpenAIChatCompletion\'> service failed to complete the prompt", RateLimitError('
                 '"Error code: 429 - {\'error\': {\'message\': \'Usage limit reached for 5 hour. '
                 'Your limit will reset at 2026-11-23 08:48:53\', \'type\': \'rate_limit_error\', '
                 '\'code\': None}}"))')

CUT_END = ("double ecartDescriptif = moyenne + 1.0 * ecartType; // le commentaire reste "
           "descriptif et ne constitue pas une demonstration statistique")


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


def _src(p: Path, i: int) -> str:
    return "".join(_cells(p)[i]["source"])


def _finding(cell, detail=None, severity="major"):
    return {"cell": cell, "severity": severity, "detail": detail or f"constat-{cell}"}


def _answer(*idx, contested=(), addressed=None, how="corrige"):
    return {"response": "```json\n" + json.dumps({
        "cells": [{"idx": i, "cell_type": "code", "source": f"x{i} = {i} * 10"} for i in idx],
        "addressed": ([{"cell": i, "how": f"{how}-{i}"} for i in idx]
                      if addressed is None else addressed),
        "contested": [{"cell": c, "why": f"conteste-{c}"} for c in contested]},
        ensure_ascii=False) + "\n```",
        "usage": {"prompt_tokens": 1000, "completion_tokens": 900}}


def _cut(comp=CAP):
    return {"response": '```json\n{"cells":[{"idx":1,"cell_type":"code","source":"' + CUT_END,
            "usage": {"prompt_tokens": 55633, "completion_tokens": comp}}


def _engine(monkeypatch, answers: dict, verdicts: list):
    """answers: stage -> envelope (every stage must be scripted). verdicts: one
    (verdict, findings) per verifier call -- an empty list forbids the verifier."""
    calls = {"stages": [], "caps": {}, "prompts": {}, "kernels": 0, "verify": []}

    @contextlib.asynccontextmanager
    async def fake_sessions(out_dir):
        yield "SK", "PM"

    async def fake_sk(sk, args, rec, stage, prompt, conv, max_tokens=None, model=None):
        calls["stages"].append(stage)
        calls["caps"][stage] = max_tokens
        calls["prompts"][stage] = prompt
        assert conv is None and max_tokens == CAP     # fresh conversation, the revision budget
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
                repair_rounds=0, revise_drain=D.REVISE_DRAIN_DEFAULT)
    base.update(kw)
    asyncio.run(D.revise_loop(
        SimpleNamespace(**base), rec, issue={"title": "T", "body": "B"},
        src_nb=tmp_path / "twin.ipynb", built_path=built, kname="python3", exec_dir=tmp_path,
        conventions="", create_mode=True, wt_path=tmp_path, out_dir=tmp_path))
    (entry,) = rec["revisions"]
    return entry


# ------------------------------------------------------------------- the pure helpers
def test_a_finding_named_nowhere_is_unanswered_and_a_named_one_is_not():
    fs = [_finding(1), _finding(3), _finding(5), {"cell": None, "detail": "sans cellule"}]
    part = {"cells": [{"idx": 3, "source": "x"}], "addressed": [{"cell": 1}],
            "contested": [{"cell": 5, "why": "w"}]}
    assert D.unanswered_findings(fs, part) == []
    assert D.unnamed_findings(fs) == [fs[3]]
    # a rewritten cell counts as answered even when `addressed` forgets it
    assert D.unanswered_findings([_finding(7)], {"cells": [{"idx": 7, "source": "x"}]}) == []


def test_a_finding_that_cites_no_cell_is_never_drained():
    part = {"cells": [], "addressed": [], "contested": []}
    assert D.unanswered_findings([{"cell": None, "detail": "nulle part"}], part) == []


def test_draft_cells_is_the_diff_and_refuses_a_count_change(tmp_path):
    a = _nb(tmp_path)
    b = tmp_path / "draft.ipynb"
    b.write_bytes(a.read_bytes())
    assert D.draft_cells(a, b) == []
    nb = json.loads(a.read_text(encoding="utf-8"))
    nb["cells"][1]["source"] = ["x1 = 99"]
    b.write_text(json.dumps(nb), encoding="utf-8")
    assert D.draft_cells(a, b) == [{"idx": 1, "cell_type": "code", "source": "x1 = 99"}]
    nb["cells"] = nb["cells"][:-1]
    b.write_text(json.dumps(nb), encoding="utf-8")
    with pytest.raises(RuntimeError):
        D.draft_cells(a, b)


def test_merge_apply_report_keeps_what_the_copy_refused_without_duplicates():
    final = {"replaced": [1, 3], "bad": [2], "unknown_idx": [], "type_changed": []}
    earlier = {"replaced": [1], "bad": [2, None], "unknown_idx": [99],
               "type_changed": [4]}
    out = D.merge_apply_report(final, earlier)
    assert out["replaced"] == [1, 3]
    assert out["bad"] == [2, None] and out["unknown_idx"] == [99]
    assert out["type_changed"] == [4]


# ------------------------------------------------------------------- the round
def test_a_partial_answer_is_drained_then_executed_and_verified_once(monkeypatch, tmp_path):
    """the measured shape: four findings, an answer naming two cells, a second answer for the
    rest -- ONE kernel, ONE verification, and the drain sees the first rewrite in its view."""
    built = _nb(tmp_path)
    fs = [_finding(1), _finding(3), _finding(5), _finding(7)]
    calls = _engine(monkeypatch, {"6-revise+0": _answer(1, 3),
                                  "6-revise+0/d1": _answer(5, 7)},
                    [("approve", [])])
    rec = _rec(fs)
    e = _loop(rec, built, tmp_path)
    assert calls["stages"] == ["6-revise+0", "6-revise+0/d1"]
    assert calls["kernels"] == 1 and len(calls["verify"]) == 1
    assert e["apply"]["replaced"] == [1, 3, 5, 7] and rec["verdict"] == "verify-approved"
    assert e["drain"]["silent_before"] == 2 and e["drain"]["silent_after"] == 0
    assert e["drain"]["left"] == [] and len(e["drain"]["calls"]) == 1
    assert e["drain"]["calls"][0]["result"] == "parsed"
    assert e["drain"]["calls"][0]["findings"] == 2
    # the walk's prompt lists ONLY the unanswered findings and shows the first answer's sources
    prompt = calls["prompts"]["6-revise+0/d1"]
    assert "constat-5" in prompt and "constat-7" in prompt
    assert "constat-1" not in prompt and "constat-3" not in prompt
    assert "x1 = 1 * 10" in prompt


def test_minor_alone_stays_in_trace_without_a_drain_call(monkeypatch, tmp_path):
    built = _nb(tmp_path)
    fs = [_finding(1), _finding(7, severity="minor")]
    calls = _engine(monkeypatch, {"6-revise+0": _answer(1)}, [("approve", [])])
    e = _loop(_rec(fs), built, tmp_path)
    assert calls["stages"] == ["6-revise+0"]
    assert e["drain"]["calls"] == [] and e["drain"]["left"] == [7]


def test_only_unanswered_major_is_drained(monkeypatch, tmp_path):
    built = _nb(tmp_path)
    fs = [_finding(1), _finding(5), _finding(7, severity="minor")]
    calls = _engine(monkeypatch, {"6-revise+0": _answer(1),
                                  "6-revise+0/d1": _answer(5)}, [("approve", [])])
    e = _loop(_rec(fs), built, tmp_path)
    assert calls["stages"] == ["6-revise+0", "6-revise+0/d1"]
    assert "constat-5" in calls["prompts"]["6-revise+0/d1"]
    assert "constat-7" not in calls["prompts"]["6-revise+0/d1"]
    assert e["drain"]["left"] == [7] and len(e["drain"]["calls"]) == 1


def test_disabled_drain_does_not_trace_unnamed_findings(monkeypatch, tmp_path):
    built = _nb(tmp_path)
    fs = [_finding(1), {"cell": None, "severity": "major", "detail": "aucune cellule"}]
    calls = _engine(monkeypatch, {"6-revise+0": _answer(1)}, [("approve", [])])
    e = _loop(_rec(fs), built, tmp_path, revise_drain=0)
    assert calls["stages"] == ["6-revise+0"] and "drain" not in e


def test_the_walk_is_bounded_and_names_what_it_left(monkeypatch, tmp_path):
    """one extra answer allowed: the contested finding 5 is answered, 7 is left -- named."""
    built = _nb(tmp_path)
    fs = [_finding(1), _finding(3), _finding(5), _finding(7)]
    calls = _engine(monkeypatch, {"6-revise+0": _answer(1, 3),
                                  "6-revise+0/d1": _answer(contested=(5,))},
                    [("reject", fs)])
    rec = _rec(fs)
    e = _loop(rec, built, tmp_path, revise_drain=1)
    assert calls["stages"] == ["6-revise+0", "6-revise+0/d1"]
    assert calls["kernels"] == 1 and len(calls["verify"]) == 1
    assert e["drain"]["silent_after"] == 1 and e["drain"]["left"] == [7]
    assert e["contested"] == [{"cell": 5, "why": "conteste-5"}]
    assert rec["verdict"] == "verify-reject" and e["apply"]["replaced"] == [1, 3]


def test_zero_applies_the_partial_answer_as_before(monkeypatch, tmp_path):
    built = _nb(tmp_path)
    fs = [_finding(1), _finding(3), _finding(5), _finding(7)]
    calls = _engine(monkeypatch, {"6-revise+0": _answer(1, 3)}, [("approve", [])])
    rec = _rec(fs)
    e = _loop(rec, built, tmp_path, revise_drain=0)
    assert calls["stages"] == ["6-revise+0"]
    assert "drain" not in e and e["apply"]["replaced"] == [1, 3]
    assert calls["kernels"] == 1 and len(calls["verify"]) == 1


def test_a_refused_walk_keeps_the_round_and_does_not_defer_it(monkeypatch, tmp_path):
    """A RETRY on the walk's call: the first answer is already in hand, so the round is held
    (applied, executed, judged) -- the defer contract is about a round nobody answered, and
    here the unanswered findings simply wait for the next round, named in the trace."""
    built = _nb(tmp_path)
    fs = [_finding(1), _finding(3), _finding(5)]
    calls = _engine(monkeypatch, {"6-revise+0": _answer(1, 3),
                                  "6-revise+0/d1": {"response": "", "error": PROVIDER_WALL}},
                    [("reject", fs)])
    rec = _rec(fs)
    e = _loop(rec, built, tmp_path)
    assert calls["stages"] == ["6-revise+0", "6-revise+0/d1"]
    assert calls["kernels"] == 1 and len(calls["verify"]) == 1
    assert not rec["verdict"].startswith("deferred-by-")
    assert rec["verdict"] == "verify-reject" and e["apply"]["replaced"] == [1, 3]
    assert e["drain"]["calls"][0]["result"].startswith(
        "deferred-by-provider-rate-limit:wall: ")
    assert e["drain"]["left"] == [5]


def test_a_cut_walk_stops_and_keeps_what_the_first_answer_held(monkeypatch, tmp_path):
    built = _nb(tmp_path)
    fs = [_finding(1), _finding(3), _finding(5)]
    calls = _engine(monkeypatch, {"6-revise+0": _answer(1, 3), "6-revise+0/d1": _cut()},
                    [("reject", fs)])
    rec = _rec(fs)
    e = _loop(rec, built, tmp_path)
    assert e["drain"]["calls"][0]["result"] == "cut"
    assert e["drain"]["left"] == [5] and e["apply"]["replaced"] == [1, 3]
    assert calls["kernels"] == 1 and len(calls["verify"]) == 1


def test_a_nameless_finding_is_traced_without_paying_a_call(monkeypatch, tmp_path):
    built = _nb(tmp_path)
    fs = [_finding(1), {"cell": None, "severity": "major", "detail": "aucune cellule"}]
    calls = _engine(monkeypatch, {"6-revise+0": _answer(1)}, [("approve", [])])
    rec = _rec(fs)
    e = _loop(rec, built, tmp_path)
    assert calls["stages"] == ["6-revise+0"]
    assert e["drain"]["calls"] == [] and e["drain"]["unnamed"] == ["aucune cellule"]
    assert rec["verdict"] == "verify-approved"


def test_the_working_copy_does_not_survive_the_round(monkeypatch, tmp_path):
    built = _nb(tmp_path)
    fs = [_finding(1), _finding(3)]
    _engine(monkeypatch, {"6-revise+0": _answer(1), "6-revise+0/d1": _answer(3)},
            [("approve", [])])
    _loop(_rec(fs), built, tmp_path)
    assert list(tmp_path.glob("*.drain*")) == []


def test_the_last_source_of_a_cell_two_answers_touch_wins(monkeypatch, tmp_path):
    """the walk rewrites cell 1 again, having seen the first rewrite: the LAST source is kept
    (it was written against a view that already held the first one)."""
    built = _nb(tmp_path)
    fs = [_finding(1), _finding(1, "autre constat", severity="minor"), _finding(3)]
    second = {"response": "```json\n" + json.dumps({
        "cells": [{"idx": 1, "cell_type": "code", "source": "x1 = 1 * 100"}],
        "addressed": [{"cell": 1, "how": "second"}], "contested": []}) + "\n```",
        "usage": {"prompt_tokens": 1000, "completion_tokens": 200}}
    calls = _engine(monkeypatch, {"6-revise+0": _answer(1), "6-revise+0/d1": second,
                                  "6-revise+0/d2": _answer(3)},
                    [("approve", [])])
    rec = _rec(fs)
    e = _loop(rec, built, tmp_path)
    assert calls["stages"] == ["6-revise+0", "6-revise+0/d1", "6-revise+0/d2"]
    assert "x1 = 1 * 10" in calls["prompts"]["6-revise+0/d1"]      # saw the first rewrite
    assert _src(built, 1) == "x1 = 1 * 100"
    assert e["apply"]["replaced"] == [1, 3] and e["drain"]["left"] == []


def test_the_flag_defaults_on_for_the_cli_and_off_for_a_namespace_without_it():
    args = D.build_parser().parse_args(["--issue", "1", "--notebook", "n.ipynb"])
    assert args.revise_drain == D.REVISE_DRAIN_DEFAULT == 2
    assert getattr(SimpleNamespace(), "revise_drain", 0) == 0      # the pre-04/12 behaviour
