#!/usr/bin/env python3
# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Copied verbatim from jsboige/vllm @ 7a09e1caec22441d9402ab25a222206c8905bfe1
# original path: myia_vllm/scripts/adoption/nb_coder/test_nb_coder_revise.py
# Source of truth is THIS tree since the 22/11 cutover (#4781): fix bugs here. The
# jsboige/vllm copy is frozen at the SHA above: never re-copy it over this tree.
# -----------------------------------------------------------------------------
"""Offline pins for the constructive-review loop (20/11, IT08 CoursIA#27460).

A verify-reject used to END the grain: the first draft could never be improved by the
review it had just received. `--revise-rounds` feeds the verifier's findings back to the
builder (fresh, self-contained conversation), re-executes the whole notebook, re-gates and
re-verifies with the previous round attached; `--revise-from` resumes an already-rejected
grain without re-paying plan and build.

Pinned here: what the reviser sees (real outputs, declared cuts), what it may change (no
insert/delete/retype), the stale-verify-trace hazard, the loop's stop conditions, the
fail-closed resume, the CLI guards and the scheduler forwarding. No engine, no MCP
session, no GitHub.
"""
import asyncio
import contextlib
import json
import os
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

pytest.importorskip("mcp")

sys.path.insert(0, str(Path(__file__).resolve().parent))
import nb_coder_driver as D  # noqa: E402
import nb_coder_verify as V  # noqa: E402


def _write(p: Path, nb: dict) -> Path:
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(nb, ensure_ascii=False), encoding="utf-8")
    return p


def _nb(tmp_path: Path, name: str = "built.ipynb", out_text: str = "0.5\n") -> Path:
    return _write(tmp_path / name, {"nbformat": 4, "nbformat_minor": 5, "metadata": {
        "kernelspec": {"name": "python3"}}, "cells": [
        {"cell_type": "markdown", "metadata": {}, "source": ["# Titre"]},
        {"cell_type": "code", "metadata": {}, "execution_count": 1,
         "source": ["print(1 - 0.5)"],
         "outputs": [{"output_type": "stream", "name": "stdout", "text": [out_text]}]},
        {"cell_type": "markdown", "metadata": {}, "source": ["Synthèse."]},
        {"cell_type": "code", "metadata": {}, "execution_count": 2,
         "source": ["x = 2"], "outputs": []},
    ]})


def _cells(p: Path) -> list:
    return json.loads(p.read_text(encoding="utf-8"))["cells"]


# ---------------------------------------------------------------- what the reviser sees
def test_revision_view_shows_real_outputs_and_counts(tmp_path):
    v = D.revision_view(_nb(tmp_path))
    assert "=== cellule 1 | code ===" in v and "print(1 - 0.5)" in v
    assert "--- sortie réelle (execution_count=1) ---\n0.5" in v
    assert "=== cellule 3 | code ===" in v and "(aucune sortie)" in v
    assert "=== cellule 0 | markdown ===" in v and "sortie réelle" not in v.split(
        "=== cellule 1")[0]


def test_revision_view_declares_both_cuts(tmp_path):
    v = D.revision_view(_nb(tmp_path, out_text="y" * 50), out_cap=10)
    assert "…[sortie tronquée : 40 caractères non affichés]" in v
    whole = D.revision_view(_nb(tmp_path), max_chars=40)
    assert "vue du carnet TRONQUÉ" in whole


def test_revision_prompt_contract():
    p = D.revision_prompt({"title": "IT08", "body": "## Plan des cellules\n…"}, "VIEW",
                          [{"cell": 8, "severity": "major", "detail": "grille sans α=1"},
                           "not-a-dict"], conventions="CONV", spec=True)
    assert "## Issue — spec" in p and "CONV" in p and "VIEW" in p
    assert "grille sans α=1" in p and "not-a-dict" not in p
    assert "Ne crée ni ne supprime aucune cellule" in p
    assert "réexécute TOUT le carnet" in p
    assert "contested" in p and "addressed" in p
    assert "critères d'acceptation" in D.revision_prompt(
        {"title": "T", "body": "B"}, "V", [], spec=False)


# ---------------------------------------------------------------- what it may change
def test_apply_revision_rewrites_code_and_markdown_and_resets_outputs(tmp_path):
    p = _nb(tmp_path)
    rep = D.apply_revision(p, {"cells": [
        {"idx": 1, "cell_type": "code", "source": "print(round(1 - 0.5, 3))"},
        {"idx": 2, "cell_type": "markdown", "source": "Synthèse qualifiée."}]})
    assert rep == {"replaced": [1, 2], "unknown_idx": [], "bad": [], "type_changed": []}
    c = _cells(p)
    assert "".join(c[1]["source"]) == "print(round(1 - 0.5, 3))"
    assert c[1]["outputs"] == [] and c[1]["execution_count"] is None
    assert "".join(c[2]["source"]) == "Synthèse qualifiée."
    assert c[3]["execution_count"] == 2                 # untouched cell keeps its state
    assert len(c) == 4 and [x["cell_type"] for x in c] == ["markdown", "code",
                                                           "markdown", "code"]


@pytest.mark.parametrize("cell, field", [
    ({"idx": 1, "cell_type": "markdown", "source": "x"}, "type_changed"),
    ({"idx": 9, "cell_type": "code", "source": "x"}, "unknown_idx"),
    ({"idx": -1, "cell_type": "code", "source": "x"}, "unknown_idx"),
    ({"idx": 1, "cell_type": "code", "source": "   "}, "bad"),
    ({"idx": "un", "cell_type": "code", "source": "x"}, "bad"),
])
def test_apply_revision_refusals_write_nothing(tmp_path, cell, field):
    p = _nb(tmp_path)
    before = p.read_bytes()
    rep = D.apply_revision(p, {"cells": [cell]})
    assert rep["replaced"] == [] and rep[field]
    assert p.read_bytes() == before


def test_apply_revision_keeps_the_first_of_a_duplicate_idx(tmp_path):
    p = _nb(tmp_path)
    rep = D.apply_revision(p, {"cells": [
        {"idx": 3, "cell_type": "code", "source": "x = 3"},
        {"idx": 3, "cell_type": "code", "source": "x = 4"}]})
    assert rep["replaced"] == [3] and rep["bad"] == [3]
    assert "".join(_cells(p)[3]["source"]) == "x = 3"


# ---------------------------------------------------------------- stale verify trace
def test_archive_verify_trace_renames_and_never_overwrites(tmp_path):
    assert D._archive_verify_trace(tmp_path, 7, "t") is None
    (tmp_path / "verify-7.json").write_text('{"n": 1}', encoding="utf-8")
    a = D._archive_verify_trace(tmp_path, 7, "t")
    (tmp_path / "verify-7.json").write_text('{"n": 2}', encoding="utf-8")
    b = D._archive_verify_trace(tmp_path, 7, "t")
    assert Path(a).name == "verify-7.t.json" and Path(b).name == "verify-7.t-1.json"
    assert json.loads(Path(a).read_text())["n"] == 1
    assert json.loads(Path(b).read_text())["n"] == 2
    assert not (tmp_path / "verify-7.json").exists()


def test_a_dead_verifier_never_returns_the_previous_verdict(monkeypatch, tmp_path):
    """The hazard the archive exists for: an old `approve` trace on disk + a child that
    dies before writing must read as verify-error, never as the old approval."""
    (tmp_path / "verify-5.json").write_text(json.dumps(
        {"verdict": "approve", "answer": {"findings": []}}), encoding="utf-8")
    seen = {}

    def fake_run(cmd, **kw):
        seen["cmd"] = cmd
        return SimpleNamespace(returncode=0, stdout="", stderr="died")

    monkeypatch.setattr(D.subprocess, "run", fake_run)
    args = SimpleNamespace(issue=5, verifier_agent="critic", verify_timeout=10,
                           from_spec=True)
    rec: dict = {}
    D.stage4_verify(args, rec, tmp_path / "s.ipynb", tmp_path / "b.ipynb", tmp_path,
                    prior={"round": 0, "findings": [{"cell": 1}]})
    assert rec["verdict"] == "verify-error"
    assert Path(rec["verify"]["previous_trace"]).is_file()
    assert "--mode" in seen["cmd"] and "--prior" in seen["cmd"]
    prior_p = Path(seen["cmd"][seen["cmd"].index("--prior") + 1])
    assert json.loads(prior_p.read_text(encoding="utf-8"))["findings"] == [{"cell": 1}]


def test_verify_prompt_carries_the_previous_round_only_when_given():
    prior = {"round": 0, "findings": [{"cell": 8, "detail": "α=1 manquant"}],
             "addressed": [{"cell": 8, "how": "grille étendue"}],
             "contested": [{"cell": 12, "why": "149,99 n'est pas atteignable"}]}
    p = V.verify_prompt({"title": "T", "body": "B"}, "S", "B", {}, "", mode="spec",
                        prior=prior)
    assert "## Tour précédent" in p and "AFFIRMATIONS" in p
    assert "149,99 n'est pas atteignable" in p and "grille étendue" in p
    assert "## Tour précédent" not in V.verify_prompt(
        {"title": "T", "body": "B"}, "S", "B", {}, "", mode="spec")


# ---------------------------------------------------------------- the loop
FINDINGS = [{"cell": 1, "severity": "major", "detail": "précision"},
            {"cell": 2, "severity": "minor", "detail": "synthèse"}]
REVISION = ('```json\n{"cells":[{"idx":1,"cell_type":"code",'
            '"source":"print(round(1 - 0.5, 3))"}],'
            '"addressed":[{"cell":1,"how":"arrondi"}],'
            '"contested":[{"cell":2,"why":"déjà qualifiée"}]}\n```')


def _loop_args(**kw):
    base = dict(revise_rounds=2, max_stage=4, from_spec=True, repair_rounds=0,
                issue=7, notebook="Dir/A.ipynb")
    base.update(kw)
    return SimpleNamespace(**base)


def _fake_engine(monkeypatch, responses: list[str], verdicts: list[tuple]):
    """responses: one model answer per revision call. verdicts: one (verdict, findings)
    per verifier call. Execution writes sequential counts like a real kernel."""
    calls = {"sk": [], "kernels": 0, "verify": [], "stops": 0}

    @contextlib.asynccontextmanager
    async def fake_sessions(out_dir):
        yield "SK", "PM"

    async def fake_sk(sk, args, rec, stage, prompt, conv, max_tokens=None, model=None):
        calls["sk"].append({"stage": stage, "conv": conv, "prompt": prompt})
        rec["calls"].append({"stage": stage})
        return {"response": responses[len(calls["sk"]) - 1], "conversation_id": "c-rev"}

    async def fake_start(pm, kname, cwd):
        calls["kernels"] += 1
        return f"k{calls['kernels']}"

    async def fake_exec(pm, nb_path, kid, idx):
        nb = json.loads(nb_path.read_text(encoding="utf-8"))
        n = 0
        for i in idx:
            n += 1
            nb["cells"][i]["execution_count"] = n
            nb["cells"][i]["outputs"] = [{"output_type": "stream", "name": "stdout",
                                          "text": ["0.5\n"]}]
        nb_path.write_text(json.dumps(nb), encoding="utf-8")
        return [{"cell": i, "ok": True} for i in idx]

    async def fake_pm(pm, tool, payload):
        calls["stops"] += payload.get("action") == "stop"
        return {}

    def fake_verify(args, rec, src_nb, built_nb, out_dir, prior=None):
        verdict, findings = verdicts[len(calls["verify"])]
        calls["verify"].append(prior)
        rec["verify"] = {"verdict": verdict, "findings": findings}
        rec["verdict"] = {"approve": "verify-approved", "reject": "verify-reject"}[verdict]

    monkeypatch.setattr(D, "mcp_sessions", fake_sessions)
    monkeypatch.setattr(D, "sk_call_retry", fake_sk)
    monkeypatch.setattr(D, "start_kernel", fake_start)
    monkeypatch.setattr(D, "execute_cells", fake_exec)
    monkeypatch.setattr(D, "pm_call", fake_pm)
    monkeypatch.setattr(D, "run_gates", lambda *a, **kw: [{"gate": "g", "ok": True}])
    monkeypatch.setattr(D, "stage4_verify", fake_verify)
    return calls


def _rejected_rec():
    return {"verdict": "verify-reject", "calls": [], "stages": {}, "conversation_id": "c-build",
            "verify": {"verdict": "reject", "findings": list(FINDINGS)}}


def _loop(args, rec, built, tmp_path):
    return asyncio.run(D.revise_loop(
        args, rec, issue={"title": "T", "body": "B"}, src_nb=tmp_path / "twin.ipynb",
        built_path=built, kname="python3", exec_dir=tmp_path, conventions="",
        create_mode=True, wt_path=tmp_path, out_dir=tmp_path))


def test_one_round_that_approves(monkeypatch, tmp_path):
    built = _nb(tmp_path)
    original = built.read_bytes()
    calls = _fake_engine(monkeypatch, [REVISION], [("approve", [])])
    rec = _rejected_rec()
    _loop(_loop_args(), rec, built, tmp_path)
    assert rec["verdict"] == "verify-approved"
    (r,) = rec["revisions"]
    assert r["result"] == "verify-approved" and r["majors_in"] == 1 and r["findings_in"] == 2
    assert r["apply"]["replaced"] == [1] and r["exec_verdict"] == "built-executed-ok"
    assert r["contested"] == [{"cell": 2, "why": "déjà qualifiée"}]
    assert Path(r["draft_backup"]).read_bytes() == original        # rejected draft kept
    assert "".join(_cells(built)[1]["source"]) == "print(round(1 - 0.5, 3))"
    assert rec["c2"]["sequential"] is True
    # a FRESH conversation, the real outputs and the findings reach the reviser
    assert calls["sk"][0]["conv"] is None and calls["sk"][0]["stage"] == "6-revise+0"
    assert "sortie réelle (execution_count=1)" in calls["sk"][0]["prompt"]
    assert '"précision"' in calls["sk"][0]["prompt"]
    # the verifier gets its own previous findings + the builder's answer
    assert calls["verify"][0]["findings"] == FINDINGS
    assert calls["verify"][0]["addressed"] == [{"cell": 1, "how": "arrondi"}]
    assert calls["kernels"] == 1 and calls["stops"] == 1


def test_what_the_gates_read_rides_with_the_round_it_did_not_open(monkeypatch, tmp_path):
    """29/12, CoursIA#35257: ten ports out of twenty-one spoke of their own conformance check, the
    harness had read it at the first build and told nobody. The reviser receives it with the
    verifier's findings; the verifier is not told it said so, and an approval still ends the loop."""
    built = _nb(tmp_path)
    calls = _fake_engine(monkeypatch, [REVISION], [("approve", [])])
    rec = _rejected_rec()
    rec["gates"] = [{"gate": "rust-reading", "ok": True, "detail": {
        "measured": True, "advisory": True, "total": 1, "cells": [2],
        "findings": [{"cell": 2, "rule": "parity-talk", "text": "cellule 2 : « comme en Python »"}]}}]
    _loop(_loop_args(), rec, built, tmp_path)
    assert "relevé automatique (parity-talk) — cellule 2 : « comme en Python »" in calls["sk"][0]["prompt"]
    (r,) = rec["revisions"]
    assert (r["findings_in"], r["majors_in"], r["reading_in"]) == (2, 1, 1)
    assert calls["verify"][0]["findings"] == FINDINGS and rec["verdict"] == "verify-approved"
    assert len(calls["sk"]) == 1


def test_two_rounds_chain_their_findings(monkeypatch, tmp_path):
    built = _nb(tmp_path)
    second = [{"cell": 1, "severity": "major", "detail": "toujours 0.5"}]
    calls = _fake_engine(monkeypatch, [REVISION, REVISION],
                         [("reject", second), ("approve", [])])
    rec = _rejected_rec()
    _loop(_loop_args(), rec, built, tmp_path)
    assert [r["result"] for r in rec["revisions"]] == ["verify-reject", "verify-approved"]
    assert rec["revisions"][0]["findings_out"] == 1
    assert calls["verify"][1]["round"] == 1 and calls["verify"][1]["findings"] == second
    assert (tmp_path / "built.r0.ipynb").is_file() and (tmp_path / "built.r1.ipynb").is_file()


def test_rounds_are_bounded(monkeypatch, tmp_path):
    built = _nb(tmp_path)
    calls = _fake_engine(monkeypatch, [REVISION] * 3, [("reject", FINDINGS)] * 3)
    rec = _rejected_rec()
    _loop(_loop_args(revise_rounds=2), rec, built, tmp_path)
    assert len(rec["revisions"]) == 2 and len(calls["sk"]) == 2
    assert rec["verdict"] == "verify-reject"


def _majors(n: int, minors: int = 1) -> list[dict]:
    return ([{"cell": 1, "severity": "major", "detail": f"majeur {i}"} for i in range(n)]
            + [{"cell": 2, "severity": "minor", "detail": "mineur"}] * minors)


def _reject_with(n_majors: int) -> dict:
    rec = _rejected_rec()
    rec["verify"]["findings"] = _majors(n_majors)
    return rec


def test_a_converging_loop_earns_a_round_past_its_budget(monkeypatch, tmp_path):
    # CoursIA#27747 (21/11): majors 6 -> 4 -> 1, the budget ran out with one major left
    built = _nb(tmp_path)
    calls = _fake_engine(monkeypatch, [REVISION] * 3,
                         [("reject", _majors(2)), ("reject", _majors(1)), ("approve", [])])
    rec = _reject_with(3)
    _loop(_loop_args(revise_rounds=2), rec, built, tmp_path)
    assert rec["verdict"] == "verify-approved" and len(calls["sk"]) == 3
    r = rec["revisions"]
    assert [x["majors_in"] for x in r] == [3, 2, 1]
    assert [x.get("majors_out") for x in r] == [2, 1, 0]
    assert "extended" not in r[0]                 # inside the budget: nothing to extend
    assert r[1]["extended"] == {"budget": 3, "cap": 4}


def test_the_extension_is_capped(monkeypatch, tmp_path):
    built = _nb(tmp_path)
    calls = _fake_engine(monkeypatch, [REVISION] * 6,
                         [("reject", _majors(n)) for n in (4, 3, 2, 1, 0)])
    rec = _reject_with(5)
    _loop(_loop_args(revise_rounds=2, revise_extend=2), rec, built, tmp_path)
    assert len(rec["revisions"]) == 4 and len(calls["sk"]) == 4       # 2 + 2, never more
    assert rec["verdict"] == "verify-reject"
    assert "extended" not in rec["revisions"][-1]


def test_a_stalled_loop_is_not_extended(monkeypatch, tmp_path):
    # same day: [2, 1, 1] — the last round fixed no major
    built = _nb(tmp_path)
    calls = _fake_engine(monkeypatch, [REVISION] * 3,
                         [("reject", _majors(1)), ("reject", _majors(1)), ("approve", [])])
    rec = _reject_with(2)
    _loop(_loop_args(revise_rounds=2), rec, built, tmp_path)
    assert len(calls["sk"]) == 2 and rec["verdict"] == "verify-reject"


def test_a_gate_broken_by_the_last_round_earns_one_round(monkeypatch, tmp_path):
    # 22/11 CoursIA#27930: the budgeted round fixed the verifier major but its rewrite
    # dropped the comments of a long cell; the gate ended the grain with no round on it.
    built = _nb(tmp_path)
    calls = _fake_engine(monkeypatch, [REVISION] * 2, [("approve", [])])
    broken = {"gate": "uncommented-code", "ok": False,
              "detail": {"measured": True, "cells": [1], "flagged": 1,
                         "findings": [{"cell": 1, "text": "cellule 1 : 89 lignes, 0 commentaire"}]}}
    gate_runs = iter([[broken], [{"gate": "uncommented-code", "ok": True}]])
    monkeypatch.setattr(D, "run_gates", lambda *a, **kw: next(gate_runs))
    rec = _rejected_rec()
    _loop(_loop_args(revise_rounds=1), rec, built, tmp_path)
    assert rec["verdict"] == "verify-approved" and len(calls["sk"]) == 2
    r = rec["revisions"]
    assert r[0]["result"] == "verify-reject" and r[0]["extended"]["budget"] == 2
    assert "uncommented-code" in calls["sk"][1]["prompt"] or "commentaire" in calls["sk"][1]["prompt"]
    assert len(calls["verify"]) == 1          # the verifier ran once, on the repaired draft


def test_revise_extend_zero_keeps_the_fixed_budget(monkeypatch, tmp_path):
    built = _nb(tmp_path)
    calls = _fake_engine(monkeypatch, [REVISION] * 3,
                         [("reject", _majors(2)), ("reject", _majors(1)), ("approve", [])])
    rec = _reject_with(3)
    _loop(_loop_args(revise_rounds=2, revise_extend=0), rec, built, tmp_path)
    assert len(calls["sk"]) == 2 and rec["verdict"] == "verify-reject"


def test_majors_of_another_source_do_not_extend(monkeypatch, tmp_path):
    # a synthesized execution major then a verifier reject with none: not one scale
    built = _failing_nb(tmp_path)
    calls = _fake_engine(monkeypatch, [REVISION] * 2, [("reject", _majors(0)), ("approve", [])])
    rec = _exec_seeded_rec()
    _loop(_loop_args(revise_rounds=1), rec, built, tmp_path)
    assert len(calls["sk"]) == 1 and rec["verdict"] == "verify-reject"
    assert "extended" not in rec["revisions"][0]


@pytest.mark.parametrize("done, budget, cap, s_in, s_out, m_in, m_out, want", [
    (2, 2, 4, None, None, 4, 1, True),
    (1, 2, 4, None, None, 4, 1, False),          # budget not spent yet
    (4, 4, 4, None, None, 2, 1, False),          # cap reached
    (2, 2, 4, None, None, 1, 1, False),          # no strict progress
    (2, 2, 4, "execution", None, 3, 1, False),   # different sources
    (2, 2, 4, "execution", "execution", 3, 1, True),
    (2, 2, 4, None, None, 3, None, False),       # no verifier count after the round
    # 22/11 CoursIA#27930: a verifier round whose rewrite broke a gate -> one round for it
    (2, 2, 4, None, "gates", 1, 1, True),
    (2, 2, 4, "gates", "execution", 1, 1, True),  # a gate fix that broke execution
    (4, 4, 4, None, "gates", 1, 1, False),        # still bounded by the cap
    (2, 2, 4, "gates", None, 1, 1, False),        # the verifier coming back: no extension
])
def test_revise_round_extends(done, budget, cap, s_in, s_out, m_in, m_out, want):
    assert D.revise_round_extends(done, budget, cap, s_in, s_out, m_in, m_out) is want


def test_an_unparsed_revision_keeps_the_reject_and_the_draft(monkeypatch, tmp_path):
    built = _nb(tmp_path)
    before = built.read_bytes()
    calls = _fake_engine(monkeypatch, ["je ne sais pas"], [])
    rec = _rejected_rec()
    _loop(_loop_args(), rec, built, tmp_path)
    assert rec["verdict"] == "verify-reject"
    (r,) = rec["revisions"]                         # no second round on a dead answer
    assert r["result"] == "unparsed" and built.read_bytes() == before
    assert calls["kernels"] == 0 and calls["verify"] == []


# The same window wall as WALL in test_nb_coder_rate_limit.py (pinned there character for
# character against CoursIA#28097's record). CoursIA#28069 met it on 23/11 at its revise
# call and at that call's retry (00:08:13Z and 00:08:30Z, driver.log, batch s6r).
PROVIDER_WALL = ('("<class \'semantic_kernel.connectors.ai.open_ai.services.open_ai_chat_completion.'
                 'OpenAIChatCompletion\'> service failed to complete the prompt", RateLimitError('
                 '"Error code: 429 - {\'error\': {\'message\': \'Usage limit reached for 5 hour. '
                 'Your limit will reset at 2026-11-23 08:48:53\', \'type\': \'rate_limit_error\', '
                 '\'code\': None}}"))')


@pytest.mark.parametrize("source, seeded, origin", [
    ("execution", "exec_repair", "built-execution-failed"),
    ("gates", "gate_repair", "gates-failed:parity"),
])
def test_a_walled_revision_round_defers_the_run_and_keeps_the_reject(
        monkeypatch, tmp_path, source, seeded, origin):
    """CoursIA#28069 (23/11 00:08Z): the built notebook was rejected on its execution, and
    the revise call met the five-hour wall. Left on its reject the grain came out
    `built-execution-failed` -- a content failure, [RELEASED], a three-day fleet-wide lock
    for a repair the provider refused to hear. The refusal is the run's verdict (the
    scheduler defers); the reject it interrupted is kept for a --revise-from resume, and
    the exhaustion-restore must not trade it back for the seeded origin."""
    built = _nb(tmp_path)
    before = built.read_bytes()
    calls = {"sk": []}

    @contextlib.asynccontextmanager
    async def fake_sessions(out_dir):
        yield "SK", "PM"

    async def fake_sk(sk, args, rec, stage, prompt, conv, max_tokens=None, model=None):
        calls["sk"].append(stage)
        return {"response": "", "error": PROVIDER_WALL, "conversation_id": "cx"}

    def never(*a, **k):
        raise AssertionError("a refused round pays no kernel, no gate and no verifier")

    monkeypatch.setattr(D, "mcp_sessions", fake_sessions)
    monkeypatch.setattr(D, "sk_call_retry", fake_sk)
    monkeypatch.setattr(D, "start_kernel", never)
    monkeypatch.setattr(D, "run_gates", never)
    monkeypatch.setattr(D, "stage4_verify", never)
    rec = _rejected_rec()
    rec["verify"] = {"verdict": "exec-reject" if source == "execution" else "gate-reject",
                     "findings": list(FINDINGS), "source": source}
    rec[seeded] = {"from": origin, "findings": len(FINDINGS), "seeded": 1, "resumed": True}
    _loop(_loop_args(), rec, built, tmp_path)
    assert calls["sk"] == ["6-revise+0"]             # neither repaired into the wall nor retried
    assert rec["verdict"].startswith("deferred-by-provider-rate-limit:wall: ")
    assert "reset at 2026-11-23 08:48:53" in rec["verdict"]
    assert rec["last_content_verdict"] == "verify-reject"
    assert rec["revisions"][0]["result"].startswith("call-failed: ")   # the cause, by name
    assert built.read_bytes() == before              # the judged draft is the draft kept


# The model client's timeout envelope, as MGS28_TIMEOUT in test_nb_coder_create.py: a call
# that died on its time budget comes back with no response at all.
REVISE_TIMEOUT = ("(\"<class 'semantic_kernel.connectors.ai.open_ai.services.open_ai_chat_"
                  "completion.OpenAIChatCompletion'> service failed to complete the prompt\", "
                  "APITimeoutError('Request timed out.'))")


@pytest.mark.parametrize("source, seeded, origin", [
    (None, None, None),
    ("execution", "exec_repair", "built-execution-failed"),
    ("gates", "gate_repair", "gates-failed:parity"),
])
def test_a_timed_out_revision_round_defers_the_run_and_keeps_the_reject(
        monkeypatch, tmp_path, source, seeded, origin):
    """02/12, measured by ai-01:vllm on CoursIA#29787, #29793 and #29796: the revise call
    timed out, `call_timed_out` was true, but no deferral class matched, so the round fell
    through to `verify-reject` -- a content failure, the reservation released for a repair
    nobody heard. A timed-out round judged nothing: the run defers, the reject is kept for
    a --revise-from resume, and the exhaustion-restore does not trade it back."""
    built = _nb(tmp_path)
    before = built.read_bytes()
    calls = {"sk": []}

    @contextlib.asynccontextmanager
    async def fake_sessions(out_dir):
        yield "SK", "PM"

    async def fake_sk(sk, args, rec, stage, prompt, conv, max_tokens=None, model=None):
        calls["sk"].append(stage)
        return {"response": "", "error": REVISE_TIMEOUT, "conversation_id": "cx"}

    def never(*a, **k):
        raise AssertionError("a timed-out round pays no kernel, no gate and no verifier")

    monkeypatch.setattr(D, "mcp_sessions", fake_sessions)
    monkeypatch.setattr(D, "sk_call_retry", fake_sk)
    monkeypatch.setattr(D, "start_kernel", never)
    monkeypatch.setattr(D, "run_gates", never)
    monkeypatch.setattr(D, "stage4_verify", never)
    rec = _rejected_rec()
    if source:
        rec["verify"] = {"verdict": "exec-reject" if source == "execution" else "gate-reject",
                         "findings": list(FINDINGS), "source": source}
        rec[seeded] = {"from": origin, "findings": len(FINDINGS), "seeded": 1,
                       "resumed": True}
    _loop(_loop_args(), rec, built, tmp_path)
    assert calls["sk"] == ["6-revise+0"]             # one call, no second round
    assert rec["verdict"] == "deferred-by-revise-timeout: 6-revise+0"
    assert rec["last_content_verdict"] == "verify-reject"
    assert rec["revisions"][0]["result"].startswith("call-failed: ")   # the cause, by name
    assert built.read_bytes() == before              # the judged draft is the draft kept


def test_a_timed_out_format_repair_of_the_revision_defers_the_run(monkeypatch, tmp_path):
    """ms#2057 review (02/12): the revision answered, but not in readable JSON, and the ONE
    format-repair call died on its time budget. parse_or_repair handed back the original
    answer, so the round read as `unparsed` and fell through to the reject. The repair's
    timeout reaches the revision: the run defers and keeps the reject."""
    built = _nb(tmp_path)
    before = built.read_bytes()
    calls = {"sk": []}

    @contextlib.asynccontextmanager
    async def fake_sessions(out_dir):
        yield "SK", "PM"

    async def fake_sk(sk, args, rec, stage, prompt, conv, max_tokens=None, model=None):
        calls["sk"].append(stage)
        if stage.endswith("-format"):
            return {"response": "", "error": REVISE_TIMEOUT, "conversation_id": "cx"}
        # ends on its fence (not a cut), does not decode: the format repair is asked
        return {"response": '```json\n{"cells": [oops]}\n```', "conversation_id": "cx"}

    def never(*a, **k):
        raise AssertionError("a timed-out round pays no kernel, no gate and no verifier")

    monkeypatch.setattr(D, "mcp_sessions", fake_sessions)
    monkeypatch.setattr(D, "sk_call_retry", fake_sk)
    monkeypatch.setattr(D, "start_kernel", never)
    monkeypatch.setattr(D, "run_gates", never)
    monkeypatch.setattr(D, "stage4_verify", never)
    rec = _rejected_rec()
    _loop(_loop_args(), rec, built, tmp_path)
    assert calls["sk"] == ["6-revise+0", "6-revise+0-format"]
    assert rec["verdict"] == "deferred-by-revise-timeout: 6-revise+0"
    assert rec["last_content_verdict"] == "verify-reject"
    assert rec["format_repairs"][0]["ok"] is False
    assert built.read_bytes() == before              # the judged draft is the draft kept


def test_a_build_format_repair_timeout_keeps_the_original_answer():
    """The flag is the revision's only: a build call keeps parse_or_repair's old contract
    (the original answer back, so its own verdicts and raw tail stay as they were)."""
    async def fake_sk(sk, args, rec, stage, prompt, conv, max_tokens=None, model=None):
        return {"response": "", "error": REVISE_TIMEOUT, "conversation_id": "cx"}

    original = {"response": '```json\n{"cells": [oops]}\n```', "conversation_id": "c0"}
    rec: dict = {"calls": []}
    mp = pytest.MonkeyPatch()
    try:
        mp.setattr(D, "sk_call_retry", fake_sk)
        obj, env = asyncio.run(D.parse_or_repair("SK", SimpleNamespace(), rec, "2-build",
                                                 original, "c0"))
    finally:
        mp.undo()
    assert obj is None and env is original


def test_the_revise_timeout_verdict_is_one_the_scheduler_defers_on():
    import nb_coder_scheduler as S
    assert S.REVISE_TIMEOUT_VERDICT == D.REVISE_TIMEOUT_VERDICT
    verdict = D.revise_timeout_refusal({"error": REVISE_TIMEOUT}, "6-revise+0")
    assert verdict.startswith(S.DEFERRED_VERDICT_PREFIXES)
    # only a timeout: an empty answer, an auth failure or a gate refusal is not one
    assert D.revise_timeout_refusal({"response": "je ne sais pas"}, "6-revise+0") == ""
    assert D.revise_timeout_refusal(
        {"error": "403 unauthorized (upstream timed out)"}, "6-revise+0") == ""


def test_an_ordinary_dead_answer_in_a_round_still_keeps_the_reject(monkeypatch, tmp_path):
    """The control: an answer that is merely unparsed is no refusal — the reject stands."""
    built = _nb(tmp_path)
    _fake_engine(monkeypatch, ["je ne sais pas"], [])
    rec = _rejected_rec()
    _loop(_loop_args(), rec, built, tmp_path)
    assert rec["verdict"] == "verify-reject"
    assert "last_content_verdict" not in rec


def test_contested_only_is_a_verifiable_reply_not_an_unparsed_one(monkeypatch, tmp_path):
    """CoursIA#27288, o1 (23/11): Terra parsed cleanly, returned no edits and contested the
    three missing-data findings. The old branch reported that answer as `unparsed` and never
    gave the verifier the builder's explanation. Nothing changes on disk, so no kernel is paid.
    A maintained reject is final for this invocation, not a loop over the same unchanged draft.
    """
    built = _nb(tmp_path)
    before = built.read_bytes()
    answer = ('**Awaiting required data**```json\n'
              '{"cells":[],"addressed":[],"contested":'
              '[{"cell":1,"why":"Les corpus Ciqual et RecipeML sont absents."}]}\n```')
    calls = _fake_engine(monkeypatch, [answer], [("reject", FINDINGS)])
    rec = _rejected_rec()
    _loop(_loop_args(revise_rounds=3), rec, built, tmp_path)
    assert rec["verdict"] == "verify-reject" and built.read_bytes() == before
    assert len(rec["revisions"]) == 1
    entry = rec["revisions"][0]
    assert entry["result"] == "verify-reject"
    assert entry["exec_verdict"] == "contested-only"
    assert calls["kernels"] == 0 and calls["stops"] == 0
    assert entry["contest"] == "maintained"
    assert calls["verify"][0]["contested"] == [
        {"cell": 1, "why": "Les corpus Ciqual et RecipeML sont absents."}]


def test_contested_gate_without_patch_remains_red(monkeypatch, tmp_path):
    built = _nb(tmp_path)
    before = built.read_bytes()
    answer = '```json\n{"cells":[],"contested":[{"cell":1,"why":"acceptable"}]}\n```'
    calls = _fake_engine(monkeypatch, [answer], [("approve", [])])
    rec = _rejected_rec()
    rec["verify"]["source"] = "gates"
    rec["gate_repair"] = {"from": "gates-failed:rust-hygiene"}
    _loop(_loop_args(), rec, built, tmp_path)
    assert rec["verdict"] == "gates-failed:rust-hygiene"
    assert built.read_bytes() == before and not calls["verify"]
    assert rec["revisions"][0]["contested"]


@pytest.mark.parametrize("contested, findings, want", [
    ([{"cell": 2}], [{"cell": 10}], False),                # lifted: the reject moved
    ([{"cell": 2}], [{"cell": 10}, {"cell": 2}], True),      # still rejected on the contest
    ([{"cell": 2}, {"cell": 3}], [{"cell": 3}], True),      # one of two maintained
    ([], [{"cell": 10}], True),                              # nothing identifiable: no proven lift
    (["pas un dict", {"why": "sans cellule"}], [{"cell": 10}], True),
])
def test_contest_maintained_reads_the_cells(contested, findings, want):
    assert D.contest_maintained(contested, findings) is want


def test_a_lifted_contest_hands_the_new_findings_to_the_builder(monkeypatch, tmp_path):
    """Fournée o20 (CoursIA#27742, 23/11): the builder contested cell 2 and edited nothing.
    The verifier, reading the module sources for the first time, LIFTED cell 2 and rejected
    on cell 10 instead. The old rule stopped the invocation on any reject after a contest,
    so the new finding never reached the builder: the grain died on a finding it was never
    shown (126 s, rc -1). A lifted contest continues the loop like any other reject."""
    built = _nb(tmp_path)
    contest = '```json\n{"cells":[],"contested":[{"cell":2,"why":"réimplémentation fidèle"}]}\n```'
    new = [{"cell": 3, "severity": "major", "detail": "R2 inverse les coups avant le payoff"}]
    calls = _fake_engine(monkeypatch, [contest, REVISION], [("reject", new), ("approve", [])])
    rec = _rejected_rec()
    _loop(_loop_args(revise_rounds=2), rec, built, tmp_path)
    assert rec["verdict"] == "verify-approved"
    r0, r1 = rec["revisions"]
    assert r0["exec_verdict"] == "contested-only" and r0["contest"] == "lifted"
    assert calls["sk"][1]["stage"] == "6-revise+1"
    assert "R2 inverse les coups avant le payoff" in calls["sk"][1]["prompt"]
    assert calls["verify"][1]["findings"] == new and r1["result"] == "verify-approved"
    assert calls["kernels"] == 1                       # none for the untouched draft, one after


def test_a_lifted_contest_without_a_new_finding_still_stops(monkeypatch, tmp_path):
    """A reject that names no finding gives the builder nothing to act on."""
    built = _nb(tmp_path)
    before = built.read_bytes()
    contest = '```json\n{"cells":[],"contested":[{"cell":2,"why":"réimplémentation fidèle"}]}\n```'
    calls = _fake_engine(monkeypatch, [contest], [("reject", [])])
    rec = _rejected_rec()
    _loop(_loop_args(revise_rounds=3), rec, built, tmp_path)
    assert rec["verdict"] == "verify-reject" and built.read_bytes() == before
    assert len(rec["revisions"]) == 1 and "contest" not in rec["revisions"][0]
    assert len(calls["sk"]) == 1 and calls["kernels"] == 0


def test_a_verifier_can_resolve_a_contested_finding_without_an_edit(monkeypatch, tmp_path):
    built = _nb(tmp_path)
    before = built.read_bytes()
    answer = '```json\n{"cells":[],"contested":[{"cell":2,"why":"déjà qualifiée"}]}\n```'
    calls = _fake_engine(monkeypatch, [answer], [("approve", [])])
    rec = _rejected_rec()
    _loop(_loop_args(), rec, built, tmp_path)
    assert rec["verdict"] == "verify-approved" and built.read_bytes() == before
    assert rec["revisions"][0]["result"] == "verify-approved"
    assert calls["kernels"] == 0


# ---------------------------------------------------------------- needs-operator (03/12, #5098)
# CoursIA#29955 (o136): the coder contested the same major twice and introduced a second
# one -- two model calls, two full re-executions, two verifies, for a draft nobody had
# arbitrated. One contested round on the same major is paid; the next is the operator's.
CONTESTING = ('```json\n{"cells":[{"idx":2,"cell_type":"markdown","source":"Synthèse corrigée."}],'
              '"addressed":[{"cell":2,"how":"précision corrigée"}],'
              '"contested":[{"cell":1,"why":"un critère sur les blocs nouveaux ne retire pas '
              'un bloc de la source"}]}\n```')
WHY = "un critère sur les blocs nouveaux ne retire pas un bloc de la source"


def test_a_contested_major_goes_to_the_operator_instead_of_a_second_round(monkeypatch, tmp_path):
    """The builder edited a cell AND contested the major on cell 1; the verifier maintains
    it. The old loop paid every round of that; the loop now stops after the one it paid."""
    built = _nb(tmp_path)
    calls = _fake_engine(monkeypatch, [CONTESTING, REVISION], [("reject", FINDINGS)])
    rec = _rejected_rec()
    _loop(_loop_args(revise_rounds=3), rec, built, tmp_path)
    assert rec["verdict"] == "verify-reject"            # the verdict the resume gate reads
    assert rec["state"] == "needs-operator"
    assert len(rec["revisions"]) == 1 and len(calls["sk"]) == 1    # no second paid round
    assert calls["kernels"] == 1 and len(calls["verify"]) == 1     # one re-execution, one verify
    (r,) = rec["revisions"]
    assert r["contest"] == "maintained" and r["result"] == "verify-reject"
    no = rec["needs_operator"]
    assert no["reason"] == "contested-major-maintained" and no["cells"] == [1]
    assert no["round"] == 0 and no["contested"] == [{"cell": 1, "why": WHY}]
    assert [f["cell"] for f in no["standing"]] == [1]            # the majors that still stand
    assert no["contests"] == []                                  # no ruling came with this one
    # the next move is written out: the trace to resume, the cells file to fill
    # (rx#5114: the advised resume is an OPERATOR pass -- zero coder rounds, never the
    # original run's budget, which handed the queue a line that re-armed the builder)
    assert no["queue_line"] == {"issue": 7, "notebook": "Dir/A.ipynb",
                                "revise_from": no["trace"],
                                "operator_cells": no["operator_cells"],
                                "revise_rounds": 0, "max_stage": 4}
    template = Path(no["operator_cells"])
    assert template.parent == tmp_path and template.is_file()
    written = json.loads(template.read_text(encoding="utf-8"))
    assert written["cells"] == []                                # never a placeholder source
    assert written["_contested_by_builder"] == [{"cell": 1, "why": WHY}]
    assert [f["cell"] for f in written["_standing_majors"]] == [1]
    assert "contested" not in written                    # the builder's claims are not the operator's
    payload, info = D.load_operator_cells(str(template))
    assert payload is None and "no cells" in info["error"]          # refused until it is filled
    filled = written | {"cells": [{"idx": 1, "cell_type": "code", "source": "print(1)"}]}
    template.write_text(json.dumps(filled), encoding="utf-8")
    payload, info = D.load_operator_cells(str(template))
    assert payload is not None and info["cells"] == [1]


def test_the_verifiers_rulings_travel_with_the_hand_over(monkeypatch, tmp_path):
    rulings = [{"cell": 1, "ruling": "rejected",
                "detail": "Acceptation : « aucune cellule de la source n'est retirée »"}]
    built = _nb(tmp_path)
    calls = _fake_engine(monkeypatch, [CONTESTING], [("reject", FINDINGS)])
    real_verify = D.stage4_verify

    def verify_with_rulings(args, rec, src_nb, built_nb, out_dir, prior=None):
        real_verify(args, rec, src_nb, built_nb, out_dir, prior=prior)
        rec["verify"]["contests"] = rulings

    monkeypatch.setattr(D, "stage4_verify", verify_with_rulings)
    rec = _rejected_rec()
    _loop(_loop_args(revise_rounds=3), rec, built, tmp_path)
    assert rec["state"] == "needs-operator"
    assert rec["needs_operator"]["contests"] == rulings
    template = Path(rec["needs_operator"]["operator_cells"])
    assert json.loads(template.read_text(encoding="utf-8"))["_verifier_rulings"] == rulings


def test_a_contested_only_major_names_the_operator_too(monkeypatch, tmp_path):
    """The no-edit path already stopped on a maintained contest (CoursIA#27288); it now
    says WHY it stopped, with the same hand-over."""
    built = _nb(tmp_path)
    answer = '```json\n{"cells":[],"addressed":[],"contested":[{"cell":1,"why":"corpus absents"}]}\n```'
    calls = _fake_engine(monkeypatch, [answer], [("reject", FINDINGS)])
    rec = _rejected_rec()
    _loop(_loop_args(revise_rounds=3), rec, built, tmp_path)
    assert rec["state"] == "needs-operator"
    assert rec["needs_operator"]["cells"] == [1] and calls["kernels"] == 0
    assert rec["needs_operator"]["contested"] == [{"cell": 1, "why": "corpus absents"}]


def test_a_lifted_contest_does_not_go_to_the_operator(monkeypatch, tmp_path):
    """The verifier dropped the contested major and rejects elsewhere: the loop goes on
    handing the new finding to the builder, as before."""
    built = _nb(tmp_path)
    elsewhere = [{"cell": 3, "severity": "major", "detail": "autre défaut"}]
    calls = _fake_engine(monkeypatch, [CONTESTING, REVISION],
                         [("reject", elsewhere), ("approve", [])])
    rec = _rejected_rec()
    _loop(_loop_args(revise_rounds=2), rec, built, tmp_path)
    assert "state" not in rec and rec["verdict"] == "verify-approved"
    assert len(calls["sk"]) == 2 and "autre défaut" in calls["sk"][1]["prompt"]


def test_a_contested_minor_does_not_go_to_the_operator(monkeypatch, tmp_path):
    # REVISION contests cell 2, a minor: only a contested MAJOR is the operator's
    built = _nb(tmp_path)
    calls = _fake_engine(monkeypatch, [REVISION, REVISION],
                         [("reject", FINDINGS), ("approve", [])])
    rec = _rejected_rec()
    _loop(_loop_args(revise_rounds=2), rec, built, tmp_path)
    assert "state" not in rec and rec["verdict"] == "verify-approved"
    assert len(calls["sk"]) == 2


def test_a_contested_cell_a_broken_gate_cites_is_not_a_verifier_contest(monkeypatch, tmp_path):
    """The builder contested cell 1 and the rewrite broke a gate ON CELL 1: a mechanical
    gate is not argued with, so it is not a contested VERIFIER major and the loop keeps
    its rounds."""
    built = _nb(tmp_path)
    broken = {"gate": "uncommented-code", "ok": False,
              "detail": {"measured": True, "cells": [1], "flagged": 1,
                         "findings": [{"cell": 1, "text": "cellule 1 : 89 lignes, 0 commentaire"}]}}
    gate_runs = iter([[broken], [{"gate": "g", "ok": True}]])
    calls = _fake_engine(monkeypatch, [CONTESTING, REVISION], [("approve", [])])
    monkeypatch.setattr(D, "run_gates", lambda *a, **kw: next(gate_runs))
    rec = _rejected_rec()
    _loop(_loop_args(revise_rounds=2), rec, built, tmp_path)
    assert "state" not in rec and "needs_operator" not in rec
    assert len(calls["sk"]) == 2 and rec["verdict"] == "verify-approved"


@pytest.mark.parametrize("contested, findings, want", [
    ([{"cell": 1}], [{"cell": 1, "severity": "major"}], [1]),
    ([{"cell": 1}], [{"cell": 1, "severity": "minor"}], []),      # only a major is contested
    ([{"cell": 2}], [{"cell": 1, "severity": "major"}], []),      # lifted
    ([{"cell": 1}, {"cell": 3}], [{"cell": 3, "severity": "major"}], [3]),
    (["pas un dict"], [{"cell": 1, "severity": "major"}], []),
    ([{"cell": 1}], "pas une liste", []),
])
def test_contested_majors_standing_reads_the_cells(contested, findings, want):
    assert D.contested_majors_standing(contested, findings) == want


def test_the_verifier_arbitrates_the_contested_claims():
    """03/12 (#5098): the contest was arbitrated by nobody. The verifier rules each one,
    against the conservation clauses of its own reference, and says the ruling out."""
    prior = {"round": 0, "findings": [{"cell": 8, "severity": "major", "detail": "bloc retiré"}],
             "addressed": [], "contested": [{"cell": 8, "why": "le critère l'exige"}]}
    p = V.verify_prompt({"title": "T", "body": "B"}, "S", "B", {}, "", mode="spec", prior=prior)
    assert "Arbitrage des contestations" in p and "upheld" in p and "rejected" in p
    assert "CONSERVATION" in p and "contredit une clause de conservation" in p
    assert '"contests":[{"cell":<index>,"ruling":"upheld|rejected","detail":"..."}]' in p
    assert "`contests` est FACULTATIF" in p
    source = V.verify_prompt({"title": "T", "body": "B"}, "S", "B", {}, "", mode="source",
                             prior=prior)
    assert "carnet d'origine" in source and "contenu perdu" in source


def test_a_conservation_clause_cannot_demand_a_cell_that_cannot_exist():
    """04/12, roo-extensions #5114 ask 1b (CoursIA#30168): the arbiter was told that a
    contested claim contradicting a CONSERVATION clause is refused. It then refused the
    contest of a finding that demanded « une nouvelle cellule finale distincte » -- the
    one placement the creation gate forbids -- so the only executable option was ruled
    out. A clause that leaves no physically possible placement never grounds `rejected`:
    uphold, or name the executable placement."""
    prior = {"round": 0, "findings": [{"cell": 11, "severity": "major", "detail": "attestation"}],
             "addressed": [], "contested": [{"cell": 11, "why": "le gate impose le compte"}]}
    for mode in ("source", "spec"):
        p = V.verify_prompt({"title": "T", "body": "B"}, "S", "B", {}, "", mode=mode,
                            prior=prior)
        assert "ne peut jamais fonder un" in p and "`rejected`" in p
        assert "physiquement impossible" in p
        assert "placement EXÉCUTABLE" in p and "sous sa navigation" in p
        # the conservation clause keeps its force everywhere else
        assert "contredit une clause de conservation est refusée" in p


def test_the_verifiers_rulings_and_the_mint_journal_reach_the_record(monkeypatch, tmp_path):
    (tmp_path / "verify-5.json").write_text(json.dumps({
        "verdict": "reject",
        "answer": {"findings": [{"cell": 1, "severity": "major", "detail": "bloc retiré"}],
                   "contests": [{"cell": 1, "ruling": "rejected", "detail": "clause"}]},
        "token_mint": {"token_source": "github-app", "ok": False, "rc": 2,
                       "stderr_tail": "UNREACHABLE: POST app/installations/9/access_tokens"}}),
        encoding="utf-8")
    monkeypatch.setattr(D, "_archive_verify_trace", lambda *a, **kw: None)
    monkeypatch.setattr(D.subprocess, "run",
                        lambda cmd, **kw: SimpleNamespace(returncode=1, stdout="", stderr=""))
    args = SimpleNamespace(issue=5, verifier_agent="critic", verify_timeout=10, from_spec=True)
    rec: dict = {}
    D.stage4_verify(args, rec, tmp_path / "s.ipynb", tmp_path / "b.ipynb", tmp_path,
                    prior={"round": 0, "findings": [{"cell": 1}]})
    assert rec["verdict"] == "verify-reject"
    assert rec["verify"]["contests"] == [{"cell": 1, "ruling": "rejected", "detail": "clause"}]
    assert rec["verify"]["token_mint"]["rc"] == 2


def test_a_revision_that_applies_nothing_stops(monkeypatch, tmp_path):
    built = _nb(tmp_path)
    bad = '```json\n{"cells":[{"idx":1,"cell_type":"markdown","source":"x"}]}\n```'
    calls = _fake_engine(monkeypatch, [bad], [])
    rec = _rejected_rec()
    _loop(_loop_args(), rec, built, tmp_path)
    (r,) = rec["revisions"]
    assert r["result"] == "nothing-applied" and r["apply"]["type_changed"] == [1]
    assert rec["verdict"] == "verify-reject" and calls["kernels"] == 0


def test_no_findings_means_no_revision_call(monkeypatch, tmp_path):
    built = _nb(tmp_path)
    calls = _fake_engine(monkeypatch, [], [])
    rec = _rejected_rec()
    rec["verify"]["findings"] = []
    _loop(_loop_args(), rec, built, tmp_path)
    assert rec["revisions"][0]["result"] == "no-findings" and calls["sk"] == []


@pytest.mark.parametrize("kw", [{"revise_rounds": 0}, {"max_stage": 3}])
def test_the_loop_is_inert_when_disabled(monkeypatch, tmp_path, kw):
    built = _nb(tmp_path)
    calls = _fake_engine(monkeypatch, [], [])
    rec = _rejected_rec()
    _loop(_loop_args(**kw), rec, built, tmp_path)
    assert "revisions" not in rec and calls["sk"] == []


def test_a_dead_kernel_after_revision_is_not_verified(monkeypatch, tmp_path):
    built = _nb(tmp_path)
    calls = _fake_engine(monkeypatch, [REVISION], [])

    async def no_kernel(pm, kname, cwd):
        return None

    monkeypatch.setattr(D, "start_kernel", no_kernel)
    rec = _rejected_rec()
    _loop(_loop_args(), rec, built, tmp_path)
    assert rec["verdict"] == "kernel-start-failed" and calls["verify"] == []
    assert rec["revisions"][0]["result"] == "kernel-start-failed"
    assert "executed_kernel" not in rec     # a start that returned no kernel is no execution


def test_a_revision_records_the_kernel_it_actually_started(monkeypatch, tmp_path):
    """#28332: the carried record says .net-csharp, while the resume selected rust
    from the target tag. The execution record, not that stale metadata, feeds stage 5."""
    built = _nb(tmp_path)
    _fake_engine(monkeypatch, [REVISION], [("approve", [])])
    rec = _rejected_rec()
    rec["kernel"] = {"kernel_name": ".net-csharp", "kernel_source": "meta-from-kernelspec"}
    rec["kernelspec_align"] = {"from": ".net-csharp", "to": "rust"}
    asyncio.run(D.revise_loop(
        _loop_args(), rec, issue={"title": "T", "body": "B"},
        src_nb=tmp_path / "twin.ipynb", built_path=built, kname="rust",
        exec_dir=tmp_path, conventions="", create_mode=True, wt_path=tmp_path,
        out_dir=tmp_path))
    assert rec["verdict"] == "verify-approved"
    assert rec["executed_kernel"]["name"] == "rust"
    assert rec["executed_kernel"]["kernel_id"] == "k1"
    assert rec["executed_kernel"]["source"] == "manage_kernel-start"
    assert D.published_execution_kernel(_loop_args(), rec) == ("rust", "")


def test_a_kernel_that_ran_no_cell_is_never_an_executed_kernel(monkeypatch, tmp_path):
    """exec mode `none` still starts a kernel: a start is not an execution, and
    stage 5 must fall back to a READING rather than claim a measurement."""
    rec = {"kernel_id": "k1", "execution": [],
           "kernelspec_align": {"from": ".net-csharp", "to": "rust"}}
    D.note_execution_kernel(rec, "rust")
    assert "executed_kernel" not in rec
    name, note = D.published_execution_kernel(_loop_args(), rec)
    assert name == "rust" and "noyau lu" in note and "exécution non enregistrée" in note


def test_a_resume_without_a_new_execution_keeps_the_paid_kernel_record(
        monkeypatch, tmp_path):
    """--verify-from can publish without a builder turn: both the measured kernel
    and the old-trace alignment fallback survive the carry."""
    seen = _stub_resume(monkeypatch)
    measured = {"name": "rust", "source": "manage_kernel-start"}
    got = _resume(_rev_args(tmp_path, _trace(
        tmp_path, executed_kernel=measured,
        kernelspec_align={"from": ".net-csharp", "to": "rust"})))
    assert got["verdict"] == "pr-created" and seen["pr"] == 1
    assert got["executed_kernel"] == measured
    assert got["kernelspec_align"]["to"] == "rust"


# ---------------------------------------------------------------- --revise-from
NB_REL = "Series/New-08.ipynb"


def _trace(tmp_path: Path, **over) -> Path:
    wt = tmp_path / "wt"
    (wt / "Series").mkdir(parents=True, exist_ok=True)
    twin = _nb(tmp_path, "twin.ipynb")
    built = _nb(tmp_path, "nb_8_built.ipynb")
    t = {"issue": 8, "notebook": NB_REL, "verdict": "verify-reject",
         "started": "2026-11-20T05:36:00Z",
         "stages": {"worktree": {"path": str(wt), "ok": True},
                    "claim_reservation": {"verdict": None}},
         "create_mode": {"spec_twin": str(twin)},
         "kernel": {"kernel_name": "python3"}, "kernel_cwd": str(wt / "Series"),
         "built_notebook": {"path": str(built)},
         "verify": {"verdict": "reject", "findings": FINDINGS}}
    t.update(over)
    p = tmp_path / "issue-8.json"
    p.write_text(json.dumps(t), encoding="utf-8")
    return p


def _rev_args(tmp_path, trace, **kw):
    base = dict(revise_from=str(trace), out_dir=str(tmp_path), issue=8, notebook=NB_REL,
                repo=str(tmp_path / "repo"), allow_foreign_origin=False, lane="lane:a",
                conventions="", gate_mode="advisory", gate=None, kernel_override=None,
                max_stage=5, revise_rounds=2, from_spec=False)
    base.update(kw)
    return SimpleNamespace(**base)


def _stub_resume(monkeypatch, claim_rc=0, blocking=False, claim=None):
    seen = {"loop": 0, "pr": 0}
    monkeypatch.setattr(D.subprocess, "run", lambda *a, **kw: SimpleNamespace(
        stdout="https://github.com/jsboige/CoursIA.git\n"))
    monkeypatch.setattr(D, "check_claim", lambda *a: {"rc": claim_rc, **(claim or {})})
    monkeypatch.setattr(D, "app_token", lambda repo: "")
    monkeypatch.setattr(D, "read_conventions", lambda p: "")
    monkeypatch.setattr(D, "fetch_issue", lambda *a: {"title": "T", "body": "B",
                                                      "state": "open", "labels": []})
    monkeypatch.setattr(D, "gate_call", lambda *a: {"blocking_refusal": blocking})

    async def fake_loop(args, rec, **kw):
        seen["loop"] += 1
        seen["entry"] = rec.get("verdict")          # what the loop is handed
        seen["kw"] = kw
        seen["from_spec"] = args.from_spec
        rec["verdict"] = "verify-approved"

    def fake_pr(args, rec, wt, built, issue, token):
        seen["pr"] += 1
        rec["verdict"] = "pr-created"

    monkeypatch.setattr(D, "revise_loop", fake_loop)
    monkeypatch.setattr(D, "stage5_pr", fake_pr)
    return seen


def _resume(args):
    return asyncio.run(D.run_revision(args, {"stages": {}, "calls": []}))


def test_resume_happy_path_reuses_the_trace(monkeypatch, tmp_path):
    seen = _stub_resume(monkeypatch)
    got = _resume(_rev_args(tmp_path, _trace(tmp_path)))
    assert got["verdict"] == "pr-created" and seen["loop"] == 1 and seen["pr"] == 1
    assert seen["from_spec"] is True                    # derived from the trace's twin
    assert seen["kw"]["src_nb"] == tmp_path / "twin.ipynb"
    assert seen["kw"]["create_mode"] is True and seen["kw"]["kname"] == "python3"
    assert got["verify"]["findings"] == FINDINGS        # carried, so it can chain again
    assert got["stages"]["claim_reservation"] == {"verdict": None}
    assert got["revised_from"]["verdict"] == "verify-reject"


def test_resume_stops_before_the_pr_below_stage_5(monkeypatch, tmp_path):
    seen = _stub_resume(monkeypatch)
    got = _resume(_rev_args(tmp_path, _trace(tmp_path), max_stage=4))
    assert got["verdict"] == "verify-approved" and seen["pr"] == 0


@pytest.mark.parametrize("over, args_kw, verdict", [
    ({}, {"issue": 9}, "refused-revise-trace-mismatch"),
    ({}, {"notebook": "Other/X.ipynb"}, "refused-revise-trace-mismatch"),
    ({"verdict": "gates-ok"}, {}, "refused-revise-not-rejected:gates-ok"),
    ({"verdict": "verify-error"}, {}, "refused-revise-not-rejected:verify-error"),
    ({"stages": {"worktree": {"path": "x"}, "claim_reservation":
                 {"verdict": "refused-claim-post-failed"}}}, {},
     "refused-revise-no-reservation"),
    ({"built_notebook": {"path": "Z:/absent.ipynb"}}, {}, "refused-revise-built-missing"),
    ({"kernel_cwd": "Z:/absent"}, {}, "refused-revise-kernel-cwd-missing"),
])
def test_resume_refusals_spend_nothing(monkeypatch, tmp_path, over, args_kw, verdict):
    seen = _stub_resume(monkeypatch)
    got = _resume(_rev_args(tmp_path, _trace(tmp_path, **over), **args_kw))
    assert got["verdict"].startswith(verdict) and seen["loop"] == 0


def test_a_refusal_poisoned_trace_still_revises(monkeypatch, tmp_path):
    """23/11 (two waves, one morning): a dead App token made the verify stage write
    verify-error and the claim guard answer rc=2 -- both overwrote the trace's top-level
    verdict AFTER a real verify-reject, and this gate then re-refused every reprise
    (refused-revise-not-rejected:refused-claim-check-not-scoped). last_content_verdict
    carries the last real judgment past those writes."""
    seen = _stub_resume(monkeypatch)
    got = _resume(_rev_args(tmp_path, _trace(
        tmp_path, verdict="refused-claim-check-not-scoped",
        last_content_verdict="verify-reject")))
    assert got["verdict"] == "pr-created" and seen["loop"] == 1 and seen["pr"] == 1


def test_the_loop_is_entered_on_the_carried_judgment_not_on_the_refusal(monkeypatch, tmp_path):
    """A trace whose top-level verdict a refusal overwrote must hand the loop the JUDGMENT:
    its first check is `verdict == verify-reject`, so handed the refusal it would break at
    once and give that refusal back as this run's verdict. Both measured overwrites of
    23/11: the claim guard's, and a provider wall met during a revision round."""
    for top in ("refused-claim-check-not-scoped",
                "deferred-by-provider-rate-limit:wall: Error code: 429"):
        seen = _stub_resume(monkeypatch)
        got = _resume(_rev_args(tmp_path, _trace(
            tmp_path, verdict=top, last_content_verdict="verify-reject")))
        assert seen["entry"] == "verify-reject", top
        assert got["verdict"] == "pr-created" and seen["loop"] == 1 and seen["pr"] == 1


def test_a_carried_field_that_names_no_reject_buys_no_revision(monkeypatch, tmp_path):
    """Only `verify-reject` in the carried field enters the loop; any other value is
    refused before a spend, named for what it carries."""
    for carried in ("deferred-by-capacity-gate", "gates-ok", "verify-approved", ""):
        seen = _stub_resume(monkeypatch)
        got = _resume(_rev_args(tmp_path, _trace(
            tmp_path, verdict="gates-ok", last_content_verdict=carried)))
        assert got["verdict"] == f"refused-revise-not-rejected:{carried or 'gates-ok'}"
        assert seen["loop"] == 0 and seen["pr"] == 0


def test_a_poisoned_trace_without_a_content_verdict_still_refuses(monkeypatch, tmp_path):
    # old traces carry no last_content_verdict: the top-level verdict decides, unchanged
    seen = _stub_resume(monkeypatch)
    got = _resume(_rev_args(tmp_path, _trace(
        tmp_path, verdict="refused-claim-check-not-scoped")))
    assert got["verdict"].startswith("refused-revise-not-rejected:refused-claim")
    assert seen["loop"] == 0


def test_content_verdict_class_separates_judgments_from_infra():
    for v in ("verify-reject", "verify-approved", "verify-same-served-model",
              "gates-ok", "gates-failed:parity", "built-execution-failed",
              "built-executed-ok", "built-executed-counts-broken"):
        assert D.content_verdict_class(v), v
    for v in ("verify-error", "refused-claim-check-not-scoped",
              "refused-revise-not-rejected:verify-error", "crashed:RuntimeError",
              "pr-created", "deferred-by-github-rate-limit:reset=1", None, ""):
        assert not D.content_verdict_class(v), v


def test_refresh_gh_token_rebinds_the_environment(monkeypatch):
    monkeypatch.setattr(D, "app_token", lambda repo: "ghs_fresh")
    assert D.refresh_gh_token(Path("x")) == "ghs_fresh"
    assert os.environ["GH_TOKEN"] == "ghs_fresh"
    monkeypatch.setattr(D, "app_token", lambda repo: None)
    assert D.refresh_gh_token(Path("x")) is None
    assert os.environ["GH_TOKEN"] == "ghs_fresh"   # a failed mint never clobbers


def test_resume_refuses_a_missing_trace(monkeypatch, tmp_path):
    seen = _stub_resume(monkeypatch)
    got = _resume(_rev_args(tmp_path, tmp_path / "nope.json"))
    assert got["verdict"].startswith("refused-revise-trace-missing") and seen["loop"] == 0


def test_resume_old_trace_livereads_the_reservation(monkeypatch, tmp_path):
    # w1*-era traces (18-19/11) carry no claim_reservation stage: the resume re-reads
    # the LIVE scoped claim instead of refusing on a missing attestation (20/11: 3
    # grains were refused as no-reservation while our lane still held the claim).
    seen = _stub_resume(monkeypatch)
    trace = _trace(tmp_path, stages={"worktree": {"path": str(tmp_path / "wt"),
                                                  "ok": True}})
    got = _resume(_rev_args(tmp_path, trace))
    assert got["verdict"] == "pr-created" and seen["loop"] == 1
    assert got["stages"]["claim_reservation"] == {"verdict": None, "live_recheck": True}


def test_resume_released_reservation_is_refused_even_if_the_trace_attests_one(monkeypatch, tmp_path):
    # 24/11 (salvage o33): the paid trace of #28082 carried claim_reservation.verdict None,
    # and run_revision() admitted the resume on that attestation -- while the grain had been
    # [RELEASED] hours earlier. A trace says what WAS, the guard says what IS.
    seen = _stub_resume(monkeypatch, claim_rc=1)
    trace = _trace(tmp_path)                       # claim_reservation: {"verdict": None}
    got = _resume(_rev_args(tmp_path, trace))
    assert got["verdict"].startswith("refused-revise-no-reservation:")
    assert seen["loop"] == 0 and seen["pr"] == 0, "nothing may be spent on a released grain"


def test_resume_live_reservation_still_admits(monkeypatch, tmp_path):
    # the other half of the same rule: a reservation attested in the trace AND still held
    # now resumes normally -- the live re-read must not turn into a blanket refusal
    seen = _stub_resume(monkeypatch, claim_rc=0)
    trace = _trace(tmp_path)
    got = _resume(_rev_args(tmp_path, trace))
    assert got["verdict"] == "pr-created" and seen["loop"] == 1
    assert got["stages"]["claim_reservation"].get("verdict") is None

def test_resume_old_trace_live_conflict_refuses(monkeypatch, tmp_path):
    seen = _stub_resume(monkeypatch, claim_rc=1)
    trace = _trace(tmp_path, stages={"worktree": {"path": str(tmp_path / "wt"),
                                                  "ok": True}})
    got = _resume(_rev_args(tmp_path, trace))
    assert got["verdict"].startswith(
        "refused-revise-no-reservation:refused-claim-held-by-another-lane")
    assert seen["loop"] == 0


def test_resume_rereads_the_claim_and_the_capacity_gate(monkeypatch, tmp_path):
    seen = _stub_resume(monkeypatch, claim_rc=1)
    got = _resume(_rev_args(tmp_path, _trace(tmp_path)))
    # 24/11: the reservation branch now re-reads the LIVE claim instead of trusting the
    # trace's attestation (a [RELEASED] grain was admitted). The refusal therefore carries
    # the same refused-revise-no-reservation:<code> shape as the two sibling branches, and
    # it happens BEFORE refresh_gh_token/fetch_issue instead of at the later claim_check:
    # same refusal, zero loop, less spend.
    assert got["verdict"] == "refused-revise-no-reservation:refused-claim-held-by-another-lane"
    assert seen["loop"] == 0
    seen = _stub_resume(monkeypatch, blocking=True)
    got = _resume(_rev_args(tmp_path, _trace(tmp_path)))
    assert got["verdict"] == "deferred-by-capacity-gate" and seen["loop"] == 0


# ---------------------------------------------------------------- --verify-from
def _verify_args(tmp_path, trace, **kw):
    return _rev_args(tmp_path, trace, verify_from=str(trace), revise_from=None, **kw)


def test_verify_from_recovers_a_crashed_verifier_without_a_model_turn(monkeypatch, tmp_path):
    seen = _stub_resume(monkeypatch)
    calls = {}

    def fake_gates(args, rec, src_nb, built, create_mode, kname, wt, out_dir, prior=None, **kw):
        calls["verdict_in"] = rec.get("verdict")
        calls["built"] = built
        rec["verdict"] = "gates-ok"
        rec["verify"] = {"verdict": "approve"}

    monkeypatch.setattr(D, "gates_then_verify", fake_gates)
    trace = _trace(tmp_path, verdict="verify-error")
    got = _resume(_verify_args(tmp_path, trace))
    assert got["verdict"] == "pr-created"
    # gates+verify are re-run on the SAME on-disk build the crash left behind
    assert calls["verdict_in"] == "built-executed-ok"
    assert calls["built"] == tmp_path / "nb_8_built.ipynb"
    assert got["calls"] == []                     # zero model turn: nothing was re-paid
    assert seen["loop"] == 1 and seen["pr"] == 1
    assert got["revised_from"]["mode"] == "verify"
    assert got["revised_from"]["verdict"] == "verify-error"


def test_verify_from_refuses_a_delivered_reject(monkeypatch, tmp_path):
    seen = _stub_resume(monkeypatch)
    trace = _trace(tmp_path)                      # verdict verify-reject: a revise job
    got = _resume(_verify_args(tmp_path, trace))
    assert got["verdict"] == "refused-verify-not-crashed:verify-reject" and seen["loop"] == 0


def _put_off(tmp_path, trace, verdict="deferred-by-capacity-gate", resumed=None, calls=()):
    """What a resume put off before any work leaves: the launch record renamed aside, and
    under its name a record that says "retry later" (main() after run_revision). From the
    second one on, the launch was already answering a record kept aside: `resumed`."""
    old = json.loads(trace.read_text(encoding="utf-8"))
    kept = tmp_path / f"issue-8.pre-verify-{len(list(tmp_path.glob('issue-8.pre-*')))}.json"
    trace.rename(kept)
    trace.write_text(json.dumps(
        {"issue": 8, "notebook": NB_REL, "verdict": verdict, "stages": {}, "calls": list(calls),
         "revised_from": {"trace": str(resumed or trace), "verdict": old["verdict"],
                          "mode": "verify", "kept_as": str(kept)}}), encoding="utf-8")
    return kept


def _approving_gates(args, rec, *a, **kw):
    rec["verdict"] = "gates-ok"
    rec["verify"] = {"verdict": "approve"}


@pytest.mark.parametrize("verdicts", [
    ["deferred-by-capacity-gate"],
    ["deferred-by-capacity-gate", "deferred-by-worktree-timeout",
     "deferred-by-claim-guard-transient"],
    # as claim_verdict writes them (review of ms#2368)
    ["deferred-by-claim-timeout:check"],
    ["deferred-by-claim-implicit-occupation:#27691,#27692"],
    ["deferred-by-github-rate-limit:reset=1795237229", "deferred-by-capacity-gate"],
])
def test_a_crashed_verifier_is_still_resumed_after_launches_put_off(monkeypatch, tmp_path,
                                                                    verdicts):
    # 23/12, CoursIA#33897: verify-error, resumed, refused by the capacity gate, then
    # refused-verify-not-crashed:deferred-by-capacity-gate -- the paid build was lost.
    seen = _stub_resume(monkeypatch)
    monkeypatch.setattr(D, "gates_then_verify", _approving_gates)
    trace = _trace(tmp_path, verdict="verify-error")
    crashed = _put_off(tmp_path, trace, verdicts[0])
    for v in verdicts[1:]:
        _put_off(tmp_path, trace, v, resumed=crashed)
    got = _resume(_verify_args(tmp_path, trace))
    assert got["verdict"] == "pr-created" and seen["pr"] == 1 and got["calls"] == []
    assert got["revised_from"]["verdict"] == "verify-error"
    assert got["revised_from"]["trace"] == str(crashed)


def test_a_launch_put_off_does_not_admit_what_was_refused_before(monkeypatch, tmp_path):
    # the record behind the refusal is judged as it would have been: a delivered reject
    # stays a --revise-from job, a mid-run refusal or a broken chain is not read through
    seen = _stub_resume(monkeypatch)
    trace = _trace(tmp_path)
    _put_off(tmp_path, trace)
    got = _resume(_verify_args(tmp_path, trace))
    assert got["verdict"] == "refused-verify-not-crashed:verify-reject"
    for midrun, calls in (("deferred-by-capacity-gate: capacity gate refused dispatch", ()),
                          ("deferred-by-github-rate-limit:reset=1795237229", ("4-verify",))):
        trace = _trace(tmp_path, verdict="verify-error")
        _put_off(tmp_path, trace, midrun, calls=calls)
        assert _resume(_verify_args(tmp_path, trace))["verdict"] == (
            f"refused-verify-not-crashed:{midrun}")
    trace = _trace(tmp_path, verdict="verify-error")
    _put_off(tmp_path, trace).unlink()
    assert _resume(_verify_args(tmp_path, trace))["verdict"] == (
        "refused-verify-not-crashed:deferred-by-capacity-gate")
    assert seen["loop"] == 0


# 23/12 (CoursIA#33898, #33922): two builds written, then two hours of host memory ROUGE.
def _waiting_build(monkeypatch, tmp_path, responses=(), verdicts=(("approve", []),), **over):
    loop = D.revise_loop
    seen = _stub_resume(monkeypatch)
    monkeypatch.setattr(D, "revise_loop", loop)          # the real loop reads the verdict
    calls = _fake_engine(monkeypatch, list(responses), list(verdicts))
    trace = _trace(tmp_path, verdict="kernel-start-failed", kernel_start_cause="host-memory",
                   **{"verify": None, **over})
    return seen, calls, _verify_args(tmp_path, trace, repair_rounds=2)


def test_verify_from_runs_a_build_that_never_had_its_kernel(monkeypatch, tmp_path):
    seen, calls, args = _waiting_build(monkeypatch, tmp_path)
    got = _resume(args)
    assert got["verdict"] == "pr-created" and seen["pr"] == 1
    assert calls["kernels"] == 1 and calls["stops"] == 1 and len(calls["verify"]) == 1
    assert got["calls"] == []                            # no cell is written again
    assert [e["cell"] for e in got["execution"]] == [1, 3] and got["c2"]["sequential"]
    assert got["executed_kernel"]["name"] == "python3"
    assert got["revised_from"] == {"trace": args.verify_from, "verdict": "kernel-start-failed",
                                   "started": "2026-11-20T05:36:00Z", "mode": "execute"}


def test_a_waiting_build_put_off_by_the_gate_still_runs(monkeypatch, tmp_path):
    seen, calls, args = _waiting_build(monkeypatch, tmp_path)
    kept = _put_off(tmp_path, Path(args.verify_from))
    got = _resume(args)
    assert got["verdict"] == "pr-created" and calls["kernels"] == 1
    assert got["revised_from"]["mode"] == "execute" and got["revised_from"]["trace"] == str(kept)


def test_a_waiting_build_gets_its_repair_rounds(monkeypatch, tmp_path):
    fix = json.dumps({"cells": [{"idx": 1, "cell_type": "code", "source": "print(0.5)"}]})
    _, calls, args = _waiting_build(monkeypatch, tmp_path, responses=[fix])
    good, runs = D.execute_cells, []

    async def first_run_fails(pm, nb_path, kid, idx):
        runs.append(kid)
        out = await good(pm, nb_path, kid, idx)
        return out if len(runs) > 1 else [{**e, "ok": e["cell"] != 1} for e in out]

    monkeypatch.setattr(D, "execute_cells", first_run_fails)
    got = _resume(args)
    assert got["verdict"] == "pr-created" and runs == ["k1", "k2"]
    assert [c["stage"] for c in calls["sk"]] == ["2.5-repair+0"] and calls["sk"][0]["conv"] is None
    assert got["repairs"][0]["replaced"] == [1]


def test_a_waiting_build_refused_its_kernel_again_waits_again(monkeypatch, tmp_path):
    seen, calls, args = _waiting_build(monkeypatch, tmp_path)

    async def no_kernel(pm, kname, cwd):
        D._kernel_refusal = "host-memory"

    monkeypatch.setattr(D, "_kernel_refusal", "start")   # restored after the test
    monkeypatch.setattr(D, "start_kernel", no_kernel)
    got = _resume(args)
    assert (got["verdict"], got["kernel_start_cause"]) == ("kernel-start-failed", "host-memory")
    assert calls["verify"] == [] and seen["pr"] == 0
    assert D.awaits_its_kernel(got)                      # its own record is resumable


@pytest.mark.parametrize("over, verdict", [
    ({"create_mode": None}, "refused-verify-not-crashed:kernel-start-failed"),
    ({"built_notebook": None}, "refused-verify-not-crashed:kernel-start-failed"),
    ({"stages": {"pr_revision": {"branch": "b"}}}, "refused-pr-revision-recovery-required")])
def test_only_a_written_creation_awaits_its_kernel(monkeypatch, tmp_path, over, verdict):
    _, calls, args = _waiting_build(monkeypatch, tmp_path, **over)
    assert _resume(args)["verdict"] == verdict and calls["kernels"] == 0


def test_verify_from_refuses_a_missing_trace(monkeypatch, tmp_path):
    seen = _stub_resume(monkeypatch)
    got = _resume(_verify_args(tmp_path, tmp_path / "nope.json"))
    assert got["verdict"].startswith("refused-revise-trace-missing") and seen["loop"] == 0


LATE_REFUSED = "late-claim-refused:refused-claim-held-by-another-lane"


def _late_trace(tmp_path, **over):
    """A claim-late grain approved and built, refused at late_reservation; the
    scheduler then released its worktree (21/11: CoursIA#27851)."""
    import shutil
    base = dict(verdict=LATE_REFUSED, verify={"verdict": "approve"},
                stages={"worktree": {"path": str(tmp_path / "wt"), "ok": True,
                                     "head": "0df1b6ad8c7c"},
                        "claim_reservation": dict(D.LATE_CLAIM_DEFERRED)})
    base.update(over)
    trace = _trace(tmp_path, **base)
    shutil.rmtree(tmp_path / "wt")
    return trace


def _stub_restore(monkeypatch, ok=True):
    seen = {"restore": [], "late": 0}

    def fake_restore(repo, dest, head):
        seen["restore"].append((dest, head))
        if ok:
            (dest / "Series").mkdir(parents=True, exist_ok=True)
        return {"ok": ok, "head": head, "path": str(dest)}

    def fake_late(args, rec):
        seen["late"] += 1
        return True

    monkeypatch.setattr(D, "restore_worktree", fake_restore)
    monkeypatch.setattr(D, "late_reservation", fake_late)
    return seen


def test_verify_from_publishes_an_approved_late_claim_refusal(monkeypatch, tmp_path):
    """#27851: approved + built, refused by the late-claim guard, then [RELEASED]
    by the holder. --verify-from re-creates the released worktree at the trace's
    head, re-reads the live claim, re-gates the SAME build and opens the PR, with
    the reservation still taken by late_reservation() right before stage 5."""
    seen = _stub_resume(monkeypatch)
    rs = _stub_restore(monkeypatch)
    gates = {}

    def fake_gates(args, rec, src_nb, built, create_mode, kname, wt, out_dir, prior=None, **kw):
        gates["built"] = built
        rec["verdict"] = "gates-ok"
        rec["verify"] = {"verdict": "approve"}

    monkeypatch.setattr(D, "gates_then_verify", fake_gates)
    got = _resume(_verify_args(tmp_path, _late_trace(tmp_path)))
    assert got["verdict"] == "pr-created" and seen["pr"] == 1
    assert rs["restore"] == [(tmp_path / "wt", "0df1b6ad8c7c")]
    assert got["stages"]["worktree_restored"]["ok"] is True
    assert gates["built"] == tmp_path / "nb_8_built.ipynb"
    assert got["calls"] == []                     # no coder turn re-paid
    assert rs["late"] == 1                        # the deferred claim is still taken
    assert got["stages"]["claim_reservation"]["deferred"] == "late"
    assert got["revised_from"]["verdict"] == LATE_REFUSED


def test_verify_from_late_refusal_still_held_refuses_before_any_spend(monkeypatch, tmp_path):
    seen = _stub_resume(monkeypatch, claim_rc=1)
    rs = _stub_restore(monkeypatch)
    got = _resume(_verify_args(tmp_path, _late_trace(tmp_path)))
    assert got["verdict"] == ("refused-revise-no-reservation:"
                              "refused-claim-held-by-another-lane")
    assert rs["restore"] == [] and seen["loop"] == 0 and seen["pr"] == 0


def test_verify_from_refuses_an_unapproved_late_claim_refusal(monkeypatch, tmp_path):
    seen = _stub_resume(monkeypatch)
    _stub_restore(monkeypatch)
    trace = _late_trace(tmp_path, verify={"verdict": "reject", "findings": FINDINGS})
    got = _resume(_verify_args(tmp_path, trace))
    assert got["verdict"] == f"refused-verify-not-crashed:{LATE_REFUSED}"
    assert seen["loop"] == 0


def test_resume_refuses_when_the_worktree_cannot_be_restored(monkeypatch, tmp_path):
    seen = _stub_resume(monkeypatch)
    rs = _stub_restore(monkeypatch, ok=False)
    got = _resume(_verify_args(tmp_path, _late_trace(tmp_path)))
    assert got["verdict"].startswith("refused-revise-worktree-missing")
    assert len(rs["restore"]) == 1 and seen["loop"] == 0


# ------------------------------ --verify-from on an APPROVED build stage 5 could not deliver
# 23/11, CoursIA#28209: approved at the 19th verifier pass, then refused at stage 5 by a
# source drift made of ONE markdown cell. Every resume mode refused that trace
# (refused-verify-not-crashed:source-drifted:structure, refused-revise-not-rejected) and
# the approved build had no way back. The build is delivered as it is: no gate, no verify.

PR_REFUSED = "source-drifted:structure"


def _pr_trace(tmp_path, **over) -> Path:
    """An approved build that stage 5 refused to deliver; the approval is bound to the
    build's bytes (stage4_verify writes built_sha256 on every approval)."""
    _trace(tmp_path)                                   # lays out worktree, twin and build
    built = tmp_path / "nb_8_built.ipynb"
    import hashlib
    base = dict(verdict=PR_REFUSED, last_content_verdict="verify-approved",
                verify={"verdict": "approve", "findings": [],
                        "built_sha256": hashlib.sha256(built.read_bytes()).hexdigest()})
    base.update(over)
    return _trace(tmp_path, **base)


def _no_reverify(*a, **k):
    raise AssertionError("an approved build is not gated or verified again")


def test_verify_from_redelivers_an_approved_build_without_a_model_turn(monkeypatch, tmp_path):
    seen = _stub_resume(monkeypatch)
    monkeypatch.setattr(D, "gates_then_verify", _no_reverify)
    got = _resume(_verify_args(tmp_path, _pr_trace(tmp_path)))
    assert got["verdict"] == "pr-created" and seen["pr"] == 1 and seen["loop"] == 0
    assert got["calls"] == []                          # nothing re-paid
    assert got["verify"]["findings"] == []             # the approval is carried as it was
    assert got["revised_from"]["mode"] == "pr" and got["last_content_verdict"] == "verify-approved"
    build = got["stages"]["pr_resume"]
    assert build["from"] == PR_REFUSED
    assert build["build"]["changed"] is False and build["build"]["by"] == "sha256"


def test_a_red_guard_delivery_is_recycled_without_a_model_turn(monkeypatch, tmp_path):
    """ms#1912 (merge of main, 29/11): a build approved, then kept unpushed because a repo
    guard measured red after the integration (CoursIA#29300: check-nav-chain, 8
    orphan_entry). Once the guard's cause is repaired, stage 5 alone is re-run on that
    build -- the paid grain is recycled, never rebuilt."""
    seen = _stub_resume(monkeypatch)
    monkeypatch.setattr(D, "gates_then_verify", _no_reverify)
    red = "pr-integration-red:check-nav-chain"
    got = _resume(_verify_args(tmp_path, _pr_trace(tmp_path, verdict=red)))
    assert got["verdict"] == "pr-created" and seen["pr"] == 1 and seen["loop"] == 0
    assert got["calls"] == []
    assert got["stages"]["pr_resume"]["from"] == red
    assert got["stages"]["pr_resume"]["pushed_sha"] is None     # never pushed: no lease


def test_an_approval_that_stopped_at_stage_4_is_delivered_without_a_model_turn(monkeypatch,
                                                                              tmp_path):
    """23/12 (CoursIA#33920, #33921, #33966..#33969): the queue was capped at stage 4, the
    ports were approved, and no launch could deliver them."""
    seen = _stub_resume(monkeypatch)
    monkeypatch.setattr(D, "gates_then_verify", _no_reverify)
    trace = _pr_trace(tmp_path, verdict="verify-approved")
    got = _resume(_verify_args(tmp_path, trace))
    assert got["verdict"] == "pr-created" and seen["pr"] == 1 and seen["loop"] == 0
    assert got["calls"] == [] and got["revised_from"]["mode"] == "pr"
    assert got["stages"]["pr_resume"]["from"] == "verify-approved"


def test_an_approval_that_stopped_at_stage_4_needs_a_stage_5_and_its_own_build(monkeypatch,
                                                                             tmp_path):
    seen = _stub_resume(monkeypatch)
    monkeypatch.setattr(D, "gates_then_verify", _no_reverify)
    trace = _pr_trace(tmp_path, verdict="verify-approved")
    got = _resume(_verify_args(tmp_path, trace, max_stage=4))    # nothing left to do
    assert got["verdict"] == "refused-verify-not-crashed:verify-approved" and seen["pr"] == 0
    trace = _pr_trace(tmp_path, verdict="verify-approved", pr={"number": 7})   # delivered
    got = _resume(_verify_args(tmp_path, trace))
    assert got["verdict"] == "refused-verify-not-crashed:verify-approved" and seen["pr"] == 0
    trace = _pr_trace(tmp_path, verdict="verify-approved")
    (tmp_path / "nb_8_built.ipynb").write_text("{}", encoding="utf-8")         # edited since
    got = _resume(_verify_args(tmp_path, trace))
    assert got["verdict"] == "refused-pr-resume-build-changed:sha256" and seen["pr"] == 0


def test_a_pr_resume_stops_below_stage_5(monkeypatch, tmp_path):
    seen = _stub_resume(monkeypatch)
    monkeypatch.setattr(D, "gates_then_verify", _no_reverify)
    got = _resume(_verify_args(tmp_path, _pr_trace(tmp_path), max_stage=4))
    assert got["verdict"] == "verify-approved" and seen["pr"] == 0


def test_a_late_claim_the_guard_could_not_measure_is_a_pr_resume(monkeypatch, tmp_path):
    """22/12, CoursIA#33743: nobody holds the notebook, the build is approved. It is
    reserved and delivered as it is: no gate, no second verifier call."""
    seen = _stub_resume(monkeypatch)
    monkeypatch.setattr(D, "gates_then_verify", _no_reverify)
    late = []
    monkeypatch.setattr(D, "late_reservation", lambda args, rec: late.append(1) or True)
    trace = _pr_trace(tmp_path, verdict="late-claim-refused:deferred-by-github-rate-limit"
                                        ":reset=1797941353")
    t = json.loads(trace.read_text(encoding="utf-8"))
    t["stages"]["claim_reservation"] = dict(D.LATE_CLAIM_DEFERRED)
    trace.write_text(json.dumps(t), encoding="utf-8")
    got = _resume(_verify_args(tmp_path, trace))
    assert got["verdict"] == "pr-created" and seen["pr"] == 1 and late == [1]


def test_a_pr_resume_needs_a_kernel_cwd_no_longer(monkeypatch, tmp_path):
    # stage 5 executes nothing: a kernel cwd swept since the build is not a reason to throw
    # an approved port away
    seen = _stub_resume(monkeypatch)
    got = _resume(_verify_args(tmp_path, _pr_trace(tmp_path, kernel_cwd="Z:/swept")))
    assert got["verdict"] == "pr-created" and seen["pr"] == 1


def test_a_pr_resume_refuses_a_build_written_since_its_approval(monkeypatch, tmp_path):
    seen = _stub_resume(monkeypatch)
    trace = _pr_trace(tmp_path)
    (tmp_path / "nb_8_built.ipynb").write_text('{"cells": []}', encoding="utf-8")
    got = _resume(_verify_args(tmp_path, trace))
    assert got["verdict"] == "refused-pr-resume-build-changed:sha256"
    assert seen["pr"] == 0 and seen["loop"] == 0


def test_a_pr_resume_accepts_the_build_a_graft_wrote(monkeypatch, tmp_path):
    # a grafted build differs from the approved bytes by the markdown cells the source
    # gained: the graft records its own digest (stage5_graft_markdown) and that one is
    # accepted too -- the approved digest alone no longer matches
    import hashlib
    seen = _stub_resume(monkeypatch)
    built = tmp_path / "nb_8_built.ipynb"
    trace = _pr_trace(tmp_path)                       # approval bound to the bytes on disk
    built.write_text('{"cells": [{"cell_type": "markdown"}]}', encoding="utf-8")
    t = json.loads(trace.read_text(encoding="utf-8"))
    t["pr"] = {"graft": {"ok": True,
                         "sha256": hashlib.sha256(built.read_bytes()).hexdigest()}}
    trace.write_text(json.dumps(t), encoding="utf-8")
    got = _resume(_verify_args(tmp_path, trace))
    assert got["verdict"] == "pr-created" and seen["pr"] == 1


def test_an_older_trace_is_held_to_its_last_verify_record(monkeypatch, tmp_path):
    """Pre-23/11 traces bind nothing: #28209's own. The build must not have been written
    after its last verification finished -- and with no record, nothing proves it."""
    import hashlib
    from datetime import datetime, timezone
    seen = _stub_resume(monkeypatch)
    built = tmp_path / "nb_8_built.ipynb"
    trace = _pr_trace(tmp_path, verify={"verdict": "approve"})
    got = _resume(_verify_args(tmp_path, trace))
    assert got["verdict"] == ("refused-pr-resume-build-changed:"
                             "no verify record to hold the build to")
    (tmp_path / "verify-8.json").write_text(json.dumps(
        {"verdict": "approve", "finished": "2026-11-23T18:26:53+00:00"}), encoding="utf-8")
    before = int(datetime(2026, 11, 23, 18, 26, 40, tzinfo=timezone.utc).timestamp())
    os.utime(built, (before, before))                  # written 13 s before the verdict
    got = _resume(_verify_args(tmp_path, trace))
    assert got["verdict"] == "pr-created" and seen["pr"] == 1
    os.utime(built, (before + 60, before + 60))        # written 47 s after it
    got = _resume(_verify_args(tmp_path, trace))
    assert got["verdict"] == "refused-pr-resume-build-changed:mtime-vs-last-verify"
    assert got["stages"]["pr_resume"]["build"]["changed"] is True


@pytest.mark.parametrize("over, verdict", [
    # stage 5 refused, but the content was never approved
    ({"last_content_verdict": "verify-reject",
      "verify": {"verdict": "reject", "findings": FINDINGS}},
     f"refused-verify-not-crashed:{PR_REFUSED}"),
    # an approval whose top-level refusal is not a stage-5 one
    ({"verdict": "refused-claim-check-not-scoped"},
     "refused-verify-not-crashed:refused-claim-check-not-scoped"),
    # delivered already: nothing to resume
    ({"verdict": "pr-created"}, "refused-verify-not-crashed:pr-created"),
])
def test_only_a_stage5_refusal_of_an_approval_is_a_pr_resume(monkeypatch, tmp_path, over,
                                                             verdict):
    seen = _stub_resume(monkeypatch)
    monkeypatch.setattr(D, "gates_then_verify", _no_reverify)
    got = _resume(_verify_args(tmp_path, _pr_trace(tmp_path, **over)))
    assert got["verdict"] == verdict and seen["pr"] == 0 and seen["loop"] == 0


def test_every_stage5_refusal_verdict_names_itself_in_the_gate():
    """Source pin: a refusal stage 5 can write without landing in PR_REFUSED_VERDICTS
    could never be resumed -- the list is read from the code, never re-typed."""
    import re
    src = Path(D.__file__).read_text(encoding="utf-8")
    fn = src.split("def stage5_pr", 1)[1].split("\ndef ", 1)[0]
    written = set(re.findall(r'rec\["verdict"\], rec\["pr"\] = (\S+), entry', fn))
    names = {w.strip('",') for w in written if not w.startswith("f")}
    # A revision failure must not enter the original PR-creation recovery gate.
    revision = {"pr-revision-read-failed", "pr-revision-patch-failed",
                "refused-pr-revision-pr-closed:unreadable",
                "refused-pr-revision-worktree-mismatch",
                "refused-pr-revision-local-branch-mismatch",
                "refused-pr-revision-drift-unmeasured", "verdict"}
    names -= revision
    assert names == {"pr-branch-failed", "pr-git-failed", "pr-push-failed",
                     "pr-auth-shadowed", "pr-repo-unresolved",
                     "pr-create-failed", "source-drifted:graft-failed",
                     "pr-rebase-failed"}
    prefixes = set(D.PR_REFUSED_VERDICTS)
    assert "source-drifted:" in prefixes          # the gate of every source-drifted:<class>
    assert all(n in prefixes or any(n.startswith(p) for p in prefixes) for n in names)
    # …and the f-string ones (source-drifted:<class>, pr-integration-red:<guards>) are
    # covered by their prefix. `refused-pr-revision-notebook:<reason>` (20/12; named
    # `pr-revision-refused:` before ms#2294) is a revision's own refusal -- the delivered
    # notebook could not be recomposed -- and, like every revision failure above, never a
    # creation-gate verdict.
    assert all(w.startswith(('f"source-drifted:', 'f"pr-integration-red:',
                             'f"refused-pr-revision-notebook:'))
               for w in written if w.startswith("f"))
    assert "pr-integration-red:" in prefixes      # a red-guard delivery is recyclable (ms#1912)


@pytest.mark.parametrize("verdict, recorded, lease", [
    ("pr-create-failed", "c" * 40, "c" * 40),   # pushed, then died at `gh pr create`
    ("pr-create-failed", None, None),           # an older trace recorded no commit
    ("pr-push-failed", "c" * 40, None),         # nothing proved to have landed
    (PR_REFUSED, "c" * 40, None),               # refused before any branch
])
def test_only_a_resume_from_pr_create_failed_holds_a_lease(monkeypatch, tmp_path, verdict,
                                                           recorded, lease):
    """The lease of the stage-5 push exists exactly where the previous attempt is known to
    have left its branch on origin (#1885 review): a run that died at `gh pr create`. Any
    other refusal gets none, so a same-named branch on origin stays refused -- never
    force-replaced -- and a trace that records no commit cannot lease one."""
    seen = _stub_resume(monkeypatch)
    monkeypatch.setattr(D, "gates_then_verify", _no_reverify)
    pr = {"branch": "nbcoder/auto-8"} | ({"head_sha": recorded} if recorded else {})
    got = _resume(_verify_args(tmp_path, _pr_trace(tmp_path, verdict=verdict, pr=pr)))
    assert got["verdict"] == "pr-created" and seen["pr"] == 1
    assert got["stages"]["pr_resume"]["pushed_sha"] == lease


def test_restore_worktree_adds_a_detached_tree_at_the_trace_head(monkeypatch, tmp_path):
    cmds = []
    dest = tmp_path / "wt"

    def fake_run(cmd, **kw):
        cmds.append(cmd)
        if "add" in cmd:
            dest.mkdir()
        return SimpleNamespace(returncode=0, stdout="", stderr="")

    monkeypatch.setattr(D.subprocess, "run", fake_run)
    got = D.restore_worktree(tmp_path / "repo", dest, "0df1b6ad8c7c")
    assert got["ok"] is True and got["head"] == "0df1b6ad8c7c"
    assert cmds[0][-2:] == ["worktree", "prune"]
    # the leftover registration of an interrupted add is dropped in between (22/12)
    add = [c for c in cmds if "add" in c]
    assert len(add) == 1 and add[0][-4:] == ["add", "--detach", str(dest), "0df1b6ad8c7c"]
    assert "--force" not in add[0]
    assert D.restore_worktree(tmp_path / "repo", tmp_path / "x", None)["ok"] is False


def test_revise_from_repairs_a_gates_failed_trace(monkeypatch, tmp_path):
    seen = _stub_resume(monkeypatch)
    trace = _trace(tmp_path, verdict="gates-failed:machine-path",
                   gates=[{"gate": "machine-path", "ok": False,
                           "detail": {"cells": [15], "build_hits": [15]}}])
    got = _resume(_rev_args(tmp_path, trace))
    assert got["verdict"] == "pr-created" and seen["loop"] == 1 and seen["pr"] == 1
    assert got["gate_repair"]["resumed"] is True
    assert got["gate_repair"]["from"] == "gates-failed:machine-path"
    assert got["verify"]["source"] == "gates" and got["verify"]["findings"][0]["cell"] == 15


def test_revise_from_refuses_a_gates_failure_that_names_no_failing_gate(monkeypatch, tmp_path):
    seen = _stub_resume(monkeypatch)
    monkeypatch.setattr(D, "gates_then_verify", _no_reverify)
    trace = _trace(tmp_path, verdict="gates-failed:language-info", gates=[])
    got = _resume(_rev_args(tmp_path, trace))
    assert got["verdict"].startswith("refused-gate-repair-unrepairable:gates-failed")
    assert seen["loop"] == 0 and "regate" not in got


# CoursIA#29148 (o115sb, 29/11): every repairable gate passed after the repair rounds, and
# language-info failed on {canon: None, built: None} -- a harness defect fixed since (ms#2012).
# The trace's verdict still lists the gate the last round had fixed; its `gates` are the truth.
LANG_ONLY = [{"gate": "uncommented-code", "ok": True, "detail": {"findings": []}},
             {"gate": "language-info", "ok": False, "detail": {"canon": None, "built": None}}]
STALE_VERIFY = {"verdict": "gate-reject", "source": "gates",
                "findings": [{"cell": 62, "severity": "major",
                              "detail": "porte uncommented-code en échec"}]}


@pytest.mark.parametrize("gates", [
    LANG_ONLY,
    [{"gate": "kernelspec", "ok": False, "detail": {"built": "x"}},
     {"gate": "language-info", "ok": False, "detail": {"canon": None, "built": None}}],
])
def test_a_metadata_only_gates_failure_is_regated_on_the_same_build(monkeypatch, tmp_path,
                                                                     gates):
    seen = _stub_resume(monkeypatch)
    calls = {}

    def fake_gates(args, rec, src_nb, built, create_mode, kname, wt, out_dir, prior=None, **kw):
        calls["verdict_in"] = rec.get("verdict")
        calls["built"] = built
        calls["verify_in"] = rec.get("verify")
        rec["verdict"] = "gates-ok"
        rec["verify"] = {"verdict": "approve"}

    monkeypatch.setattr(D, "gates_then_verify", fake_gates)
    trace = _trace(tmp_path, verdict="gates-failed:language-info,uncommented-code",
                   last_content_verdict="gates-failed:language-info,uncommented-code",
                   gates=gates, verify=STALE_VERIFY)
    got = _resume(_rev_args(tmp_path, trace))
    assert got["verdict"] == "pr-created" and seen["pr"] == 1 and seen["loop"] == 1
    # the SAME on-disk build is gated again, entering as an executed build
    assert calls["verdict_in"] == "built-executed-ok"
    assert calls["built"] == Path(json.loads(trace.read_text(encoding="utf-8"))
                                  ["built_notebook"]["path"])
    # the carried gate-reject of the last repair round never reaches the gates
    assert calls["verify_in"] is None
    assert got["regate"] == {"from": "gates-failed:language-info,uncommented-code",
                             "gates": [g["gate"] for g in gates if not g["ok"]]}
    assert got["revised_from"]["mode"] == "regate"
    assert "gate_repair" not in got


def test_a_regate_that_fails_again_stays_gates_failed_without_a_turn(monkeypatch, tmp_path):
    seen = _stub_resume(monkeypatch)

    def fake_gates(args, rec, *a, **kw):
        rec["verdict"] = "gates-failed:language-info"

    async def no_turn_loop(args, rec, **kw):
        seen["loop"] += 1
        assert rec["verdict"] != "verify-reject"        # nothing for a builder to answer

    monkeypatch.setattr(D, "gates_then_verify", fake_gates)
    monkeypatch.setattr(D, "revise_loop", no_turn_loop)
    trace = _trace(tmp_path, verdict="gates-failed:language-info", gates=LANG_ONLY,
                   verify=STALE_VERIFY)
    got = _resume(_rev_args(tmp_path, trace))
    assert got["verdict"] == "gates-failed:language-info" and seen["pr"] == 0
    assert "verify" not in got


def test_a_repairable_gate_beside_a_metadata_one_still_gets_its_repair(monkeypatch, tmp_path):
    seen = _stub_resume(monkeypatch)
    monkeypatch.setattr(D, "gates_then_verify", _no_reverify)
    trace = _trace(tmp_path, verdict="gates-failed:language-info,machine-path",
                   gates=[LANG_ONLY[1], {"gate": "machine-path", "ok": False,
                                         "detail": {"cells": [15], "build_hits": [15]}}])
    got = _resume(_rev_args(tmp_path, trace))
    assert got["verdict"] == "pr-created" and seen["entry"] == "verify-reject"
    assert got["gate_repair"]["resumed"] is True and "regate" not in got
    assert [f["cell"] for f in got["verify"]["findings"]] == [15]


# ---------------------------------------------------------------- gate repair
def _gates_call(monkeypatch, tmp_path, gates, **args_kw):
    built = _nb(tmp_path)
    monkeypatch.setattr(D, "run_gates", lambda *a, **kw: gates)
    rec = {"stages": {}, "calls": [], "verdict": "built-executed-ok"}
    args = SimpleNamespace(max_stage=5, revise_rounds=2)
    for k, v in args_kw.items():
        setattr(args, k, v)
    D.gates_then_verify(args, rec, tmp_path / "twin.ipynb", built, True, "python3",
                        tmp_path, tmp_path)
    return rec


def test_a_gate_failure_seeds_the_constructive_loop(monkeypatch, tmp_path):
    rec = _gates_call(monkeypatch, tmp_path, [
        {"gate": "machine-path", "ok": False,
         "detail": {"cells": [15], "source_hits": [], "build_hits": [15]}},
        {"gate": "language-info", "ok": False, "detail": {"canon": None, "built": None}}])
    assert rec["verdict"] == "verify-reject"              # routed into the review loop
    assert rec["verify"]["source"] == "gates" and rec["verify"]["verdict"] == "gate-reject"
    f = rec["verify"]["findings"]
    assert len(f) == 1                                    # language-info is NOT builder-fixable
    assert f[0]["cell"] == 15 and f[0]["severity"] == "major"
    assert "machine-path" in f[0]["detail"]
    assert rec["gate_repair"]["from"].startswith("gates-failed:")


def test_a_metadata_only_gate_failure_stays_terminal(monkeypatch, tmp_path):
    rec = _gates_call(monkeypatch, tmp_path, [
        {"gate": "language-info", "ok": False, "detail": {"canon": None, "built": None}}])
    assert rec["verdict"] == "gates-failed:language-info" and "verify" not in rec


def test_gate_repair_respects_a_disabled_loop(monkeypatch, tmp_path):
    rec = _gates_call(monkeypatch, tmp_path,
                      [{"gate": "machine-path", "ok": False, "detail": {"cells": [3]}}],
                      revise_rounds=0)
    assert rec["verdict"] == "gates-failed:machine-path" and "verify" not in rec


def _gate_seeded_rec():
    return {"verdict": "verify-reject", "calls": [], "stages": {},
            "gate_repair": {"from": "gates-failed:machine-path", "findings": 1},
            "verify": {"verdict": "gate-reject", "source": "gates",
                       "findings": [{"cell": 15, "severity": "major",
                                     "detail": "porte machine-path en échec"}]}}


def test_gate_repair_exhaustion_restores_the_honest_verdict(monkeypatch, tmp_path):
    built = _nb(tmp_path)
    _fake_engine(monkeypatch, ["pas du tout du json"], [("approve", [])])
    rec = _gate_seeded_rec()
    _loop(_loop_args(), rec, built, tmp_path)
    assert rec["verdict"] == "gates-failed:machine-path"   # never masked as verify-reject


def test_gate_repair_success_keeps_the_real_verdict(monkeypatch, tmp_path):
    built = _nb(tmp_path)
    _fake_engine(monkeypatch, [REVISION], [("approve", [])])
    rec = _gate_seeded_rec()
    _loop(_loop_args(), rec, built, tmp_path)
    assert rec["verdict"] == "verify-approved"
    assert "source" not in rec["verify"]                   # the REAL verify overwrote it


# ---------------------------------------------------------------- execution repair
# 21/11 (po-2028 report, Swift conveyor 18/46 launches): a build whose cells still failed
# after the kernel-repair rounds ended `built-execution-failed` with `revisions: []`.

def _err(ename: str, evalue: str) -> dict:
    return {"output_type": "error", "ename": ename, "evalue": evalue,
            "traceback": [f"{ename}: {evalue}"]}


def _failing_nb(tmp_path: Path, name: str = "built.ipynb") -> Path:
    """Cell 1 fails on its own; cell 3 fails only because cell 1 never bound `y`."""
    return _write(tmp_path / name, {"nbformat": 4, "nbformat_minor": 5, "metadata": {
        "kernelspec": {"name": "python3"}}, "cells": [
        {"cell_type": "markdown", "metadata": {}, "source": ["# Titre"]},
        {"cell_type": "code", "metadata": {}, "execution_count": 1,
         "source": ["y = 1 / 0"], "outputs": [_err("ZeroDivisionError", "division by zero")]},
        {"cell_type": "markdown", "metadata": {}, "source": ["Synthèse."]},
        {"cell_type": "code", "metadata": {}, "execution_count": 2,
         "source": ["print(y)"], "outputs": [_err("NameError", "name 'y' is not defined")]},
    ]})


FAILED_EXEC = [{"cell": 1, "status": "ok", "ok": False, "error": "ZeroDivisionError"},
               {"cell": 3, "status": "ok", "ok": False, "error": "NameError"}]


def _exec_call(tmp_path, **args_kw):
    built = _failing_nb(tmp_path)
    rec = {"stages": {}, "calls": [], "verdict": "built-execution-failed",
           "execution": [dict(e) for e in FAILED_EXEC]}
    args = SimpleNamespace(max_stage=5, revise_rounds=2)
    for k, v in args_kw.items():
        setattr(args, k, v)
    D.gates_then_verify(args, rec, tmp_path / "twin.ipynb", built, True, "python3",
                        tmp_path, tmp_path)
    return rec


def test_an_execution_failure_seeds_the_constructive_loop(tmp_path):
    rec = _exec_call(tmp_path)
    assert rec["verdict"] == "verify-reject"
    assert rec["verify"]["source"] == "execution" and rec["verify"]["verdict"] == "exec-reject"
    root, cascade = rec["verify"]["findings"]
    assert root["cell"] == 1 and root["severity"] == "major"
    assert "EXÉCUTION" in root["detail"] and "division by zero" in root["detail"]
    # the dependent cell points at its root instead of asking a workaround
    assert cascade["cell"] == 3 and "CASCADE de la cellule 1" in cascade["detail"]
    assert rec["exec_repair"] == {"from": "built-execution-failed", "seeded": 1, "findings": 2}


@pytest.mark.parametrize("kw", [{"revise_rounds": 0}, {"max_stage": 3}])
def test_execution_repair_respects_a_disabled_loop(tmp_path, kw):
    rec = _exec_call(tmp_path, **kw)
    assert rec["verdict"] == "built-execution-failed" and "verify" not in rec


def test_execution_findings_cap_is_declared(tmp_path):
    cells = [{"cell_type": "code", "metadata": {}, "execution_count": i + 1,
              "source": [f"v{i} = 1 / 0"], "outputs": [_err("ZeroDivisionError", f"cell {i}")]}
             for i in range(D.EXEC_FINDINGS_MAX + 2)]
    built = _write(tmp_path / "many.ipynb", {"nbformat": 4, "nbformat_minor": 5,
                                             "metadata": {}, "cells": cells})
    rec = {"execution": [{"cell": i, "ok": False} for i in range(len(cells))]}
    f = D.exec_repair_findings(rec, built)
    assert len(f) == D.EXEC_FINDINGS_MAX + 1
    assert f[-1]["cell"] is None and "2 autres cellules" in f[-1]["detail"]
    assert f[-1]["detail"].endswith(f"{[D.EXEC_FINDINGS_MAX, D.EXEC_FINDINGS_MAX + 1]}")


def test_execution_findings_fall_back_on_the_recorded_error(tmp_path):
    built = _nb(tmp_path)                       # no error output persisted on disk
    f = D.exec_repair_findings({"execution": [{"cell": 3, "ok": False, "status": "timeout",
                                               "error": "délai dépassé"}]}, built)
    assert f[0]["cell"] == 3 and "(statut timeout)" in f[0]["detail"]
    assert "délai dépassé" in f[0]["detail"]
    assert D.exec_repair_findings({"execution": [{"cell": 1, "ok": True}]}, built) == []


def _exec_seeded_rec():
    return {"verdict": "verify-reject", "calls": [], "stages": {},
            "execution": [dict(e) for e in FAILED_EXEC],
            "exec_repair": {"from": "built-execution-failed", "seeded": 1, "findings": 1},
            "verify": {"verdict": "exec-reject", "source": "execution",
                       "findings": [{"cell": 1, "severity": "major",
                                     "detail": "échec d'EXÉCUTION réel du noyau"}]}}


def test_execution_repair_exhaustion_restores_the_honest_verdict(monkeypatch, tmp_path):
    built = _failing_nb(tmp_path)
    _fake_engine(monkeypatch, ["pas du tout du json"], [])
    rec = _exec_seeded_rec()
    _loop(_loop_args(), rec, built, tmp_path)
    assert rec["verdict"] == "built-execution-failed"      # never masked as verify-reject


def test_execution_repair_success_reaches_the_real_verifier(monkeypatch, tmp_path):
    built = _failing_nb(tmp_path)
    calls = _fake_engine(monkeypatch, [REVISION], [("approve", [])])
    rec = _exec_seeded_rec()
    _loop(_loop_args(), rec, built, tmp_path)
    assert rec["verdict"] == "verify-approved" and len(calls["verify"]) == 1
    assert "source" not in rec["verify"]                   # the REAL verify overwrote it
    assert rec["revisions"][0]["exec_verdict"] == "built-executed-ok"
    # the reviser saw the real kernel error, not only the finding
    assert "ZeroDivisionError" in calls["sk"][0]["prompt"]


def test_a_draft_that_fails_again_is_reseeded_from_its_own_errors(monkeypatch, tmp_path):
    built = _failing_nb(tmp_path)
    calls = _fake_engine(monkeypatch, [REVISION, REVISION], [("approve", [])])
    real_exec = D.execute_cells
    runs = {"n": 0}

    async def flaky_exec(pm, nb_path, kid, idx):
        runs["n"] += 1
        if runs["n"] > 1:
            return await real_exec(pm, nb_path, kid, idx)
        nb = json.loads(nb_path.read_text(encoding="utf-8"))
        for n, i in enumerate(idx, 1):
            nb["cells"][i]["execution_count"] = n
            nb["cells"][i]["outputs"] = ([_err("TypeError", "second failure")] if i == 1
                                         else [])
        nb_path.write_text(json.dumps(nb), encoding="utf-8")
        return [{"cell": i, "ok": i != 1} for i in idx]

    monkeypatch.setattr(D, "execute_cells", flaky_exec)
    rec = _exec_seeded_rec()
    _loop(_loop_args(), rec, built, tmp_path)
    assert [r["result"] for r in rec["revisions"]] == ["verify-reject", "verify-approved"]
    assert rec["exec_repair"]["seeded"] == 2
    # round 1 answers the CURRENT failure, not the first one
    assert "second failure" in calls["sk"][1]["prompt"]
    assert rec["verdict"] == "verify-approved"


def test_a_dead_kernel_during_execution_repair_keeps_its_verdict(monkeypatch, tmp_path):
    built = _failing_nb(tmp_path)
    _fake_engine(monkeypatch, [REVISION], [])

    async def no_kernel(pm, kname, cwd):
        return None

    monkeypatch.setattr(D, "start_kernel", no_kernel)
    rec = _exec_seeded_rec()
    _loop(_loop_args(), rec, built, tmp_path)
    assert rec["verdict"] == "kernel-start-failed"


def test_revise_from_repairs_a_built_execution_failed_trace(monkeypatch, tmp_path):
    seen = _stub_resume(monkeypatch)
    trace = _trace(tmp_path, verdict="built-execution-failed",
                   execution=[dict(e) for e in FAILED_EXEC])
    _failing_nb(tmp_path, "nb_8_built.ipynb")              # the build the trace points at
    got = _resume(_rev_args(tmp_path, trace))
    assert got["verdict"] == "pr-created" and seen["loop"] == 1
    assert got["exec_repair"]["resumed"] is True
    assert got["verify"]["source"] == "execution"
    assert [f["cell"] for f in got["verify"]["findings"]] == [1, 3]


def test_revise_from_refuses_an_execution_trace_with_nothing_failing(monkeypatch, tmp_path):
    seen = _stub_resume(monkeypatch)
    trace = _trace(tmp_path, verdict="built-execution-failed",
                   execution=[{"cell": 1, "ok": True}])
    got = _resume(_rev_args(tmp_path, trace))
    assert got["verdict"] == "refused-exec-repair-unrepairable:built-execution-failed"
    assert seen["loop"] == 0


# ---------------------------------------------------------------- CLI + scheduler
@pytest.mark.parametrize("extra, needle", [
    (["--revise-from", "t.json", "--from-spec", "--meta-from", "S/M.ipynb"], "do not pass"),
    (["--revise-from", "t.json", "--revise-rounds", "0"], "--revise-rounds >= 1"),
    (["--revise-from", "t.json", "--max-stage", "3"], "--max-stage >= 4"),
    (["--revise-from", "t.json", "--verify-from", "t.json"], "exclusive"),
    (["--verify-from", "t.json", "--max-stage", "3"], "--max-stage >= 4 (that is the stage"),
    (["--verify-from", "t.json", "--source-nb", "S/P.ipynb"], "do not pass"),
])
def test_cli_guards(monkeypatch, capsys, extra, needle):
    monkeypatch.setattr(sys, "argv", ["nb_coder_driver.py", "--issue", "1", "--notebook",
                                      "S/N.ipynb", "--repo", "D:/repo", "--max-stage", "4",
                                      *extra])
    with pytest.raises(SystemExit) as e:
        D.main()
    assert e.value.code == 2
    assert needle in capsys.readouterr().err


def test_main_keeps_the_revised_trace(monkeypatch, tmp_path):
    out = tmp_path / "issue-1.json"
    out.write_text('{"verdict": "verify-reject"}', encoding="utf-8")

    async def fake_rev(args, rec):
        rec["verdict"] = "verify-approved"
        return rec

    monkeypatch.setattr(D, "run_revision", fake_rev)
    monkeypatch.setattr(D, "_preflight", lambda ap, args: None)
    monkeypatch.setattr(D, "engine_tokens", lambda: {})
    monkeypatch.setattr(sys, "argv", ["nb_coder_driver.py", "--issue", "1", "--notebook",
                                      "S/N.ipynb", "--repo", "D:/repo", "--max-stage", "4",
                                      "--out-dir", str(tmp_path), "--revise-from", str(out)])
    D.main()
    kept = list(tmp_path.glob("issue-1.pre-revise-*.json"))
    assert len(kept) == 1 and json.loads(kept[0].read_text())["verdict"] == "verify-reject"
    new = json.loads(out.read_text(encoding="utf-8"))
    assert new["verdict"] == "verify-approved"
    assert new["revised_from"]["kept_as"] == str(kept[0])
    led = json.loads((tmp_path / "ledger.jsonl").read_text(encoding="utf-8").splitlines()[-1])
    assert led["revised_from"] is True


def test_main_journals_a_mint_that_raised(monkeypatch, tmp_path):
    # #5098: a hung forge raises out of refresh_gh_token before rec["token_mint"] is set;
    # the crash trace and the ledger must still name the mint's outcome
    out = tmp_path / "issue-1.json"
    out.write_text('{"verdict": "verify-error"}', encoding="utf-8")

    async def hung_rev(args, rec):
        D._note_token_mint(False, None, "mint timed out after 60s", None)
        raise D.subprocess.TimeoutExpired(cmd=["mint"], timeout=60)

    D.TOKEN_MINT.clear()
    monkeypatch.setattr(D, "run_revision", hung_rev)
    monkeypatch.setattr(D, "_preflight", lambda ap, args: None)
    monkeypatch.setattr(D, "engine_tokens", lambda: {})
    monkeypatch.setattr(sys, "argv", ["nb_coder_driver.py", "--issue", "1", "--notebook",
                                      "S/N.ipynb", "--repo", "D:/repo", "--max-stage", "4",
                                      "--out-dir", str(tmp_path), "--verify-from", str(out)])
    try:
        D.main()
        new = json.loads(out.read_text(encoding="utf-8"))
        assert new["verdict"].startswith("crashed:TimeoutExpired")
        assert new["token_mint"]["ok"] is False and "timed out" in new["token_mint"]["stderr_tail"]
        led = json.loads((tmp_path / "ledger.jsonl").read_text(encoding="utf-8").splitlines()[-1])
        assert led["token_mint"]["ok"] is False
    finally:
        D.TOKEN_MINT.clear()


def test_main_keeps_the_verify_trace(monkeypatch, tmp_path):
    out = tmp_path / "issue-1.json"
    out.write_text('{"verdict": "verify-error"}', encoding="utf-8")

    async def fake_rev(args, rec):
        rec["verdict"] = "verify-approved"
        return rec

    monkeypatch.setattr(D, "run_revision", fake_rev)
    monkeypatch.setattr(D, "_preflight", lambda ap, args: None)
    monkeypatch.setattr(D, "engine_tokens", lambda: {})
    monkeypatch.setattr(sys, "argv", ["nb_coder_driver.py", "--issue", "1", "--notebook",
                                      "S/N.ipynb", "--repo", "D:/repo", "--max-stage", "4",
                                      "--out-dir", str(tmp_path), "--verify-from", str(out)])
    D.main()
    kept = list(tmp_path.glob("issue-1.pre-verify-*.json"))
    assert len(kept) == 1 and json.loads(kept[0].read_text())["verdict"] == "verify-error"
    led = json.loads((tmp_path / "ledger.jsonl").read_text(encoding="utf-8").splitlines()[-1])
    assert led["revised_from"] is True


def test_scheduler_forwards_revise_rounds(tmp_path):
    import test_nb_coder_scheduler as TS
    sched = TS.make_sched(tmp_path, [{"issue": 44, "notebook": "A/D.ipynb", "max_stage": 4,
                                      "revise_rounds": 3}])
    joined = " ".join(sched.driver_command(sched.items_by_key["#44:A/D.ipynb"]))
    assert "--revise-rounds 3" in joined
    sched2 = TS.make_sched(tmp_path, [{"issue": 45, "notebook": "A/E.ipynb", "max_stage": 4}])
    joined2 = " ".join(sched2.driver_command(sched2.items_by_key["#45:A/E.ipynb"]))
    assert "--revise-rounds 2" in joined2                 # the scheduler default applies


# --- a wiring refusal must never destroy the trace it refuses (24/11, o33) -----------
# A resumed grain's --out-dir IS the old run directory. _preflight() wrote its refusal at
# out_dir/issue-<N>.json unconditionally, so a seat whose wiring did not resolve erased the
# paid record (execution, findings, gates, worktree head) and the scheduler then read the
# refusal back and posted [RELEASED] on a grain that had never been judged.

_PAID = {"issue": 1, "notebook": "S/N.ipynb", "verdict": "verify-reject",
         "last_content_verdict": "verify-reject", "calls": [{"turn": "build"}],
         "execution": {"executed_cells": 17, "errors": []},
         "verify": {"verdict": "reject", "findings": [{"cell": 3, "issue": "stub"}]},
         "stages": {"worktree": {"path": "D:/repo/.tmp/wt-1", "head": "abc123"}},
         "built_notebook": {"path": "D:/out/nb_1_built.ipynb"}}


def _unresolved_wiring(monkeypatch, tmp_path):
    """A seat directory holding only sk_agent.py: SK_DIR resolves, the venv does not."""
    seat = tmp_path / "seat"
    seat.mkdir()
    (seat / "sk_agent.py").write_text("# stub\n", encoding="utf-8")
    monkeypatch.setattr(D, "SK_DIR", seat)
    monkeypatch.setattr(D, "SK_PY", seat / "venv/Scripts/python.exe")
    monkeypatch.setattr(D, "SK_CONFIG", seat / "sk_agent_config.json")
    monkeypatch.setattr(D, "PM_PY", seat / "no-python.exe")
    monkeypatch.setattr(D, "PM_CWD", seat / "no-papermill")
    return seat


def _refusal_argv(out_dir, resume=("--revise-from",)):
    return ["nb_coder_driver.py", "--issue", "1", "--notebook", "S/N.ipynb",
            "--repo", "D:/repo", "--max-stage", "5", "--out-dir", str(out_dir),
            *resume, str(out_dir / "issue-1.json")]


def test_a_wiring_refusal_never_overwrites_the_paid_trace_it_resumes(monkeypatch, tmp_path, capsys):
    _unresolved_wiring(monkeypatch, tmp_path)
    out = tmp_path / "issue-1.json"
    out.write_text(json.dumps(_PAID), encoding="utf-8")
    monkeypatch.setattr(sys, "argv", _refusal_argv(tmp_path))
    with pytest.raises(SystemExit) as e:
        D.main()
    assert e.value.code == 2
    assert "NBCODER_SK_PY" in capsys.readouterr().err        # the refusal still says why
    kept = list(tmp_path.glob("issue-1.pre-revise-*.json"))
    assert len(kept) == 1, "the paid record must be snapshotted before the refusal is written"
    assert json.loads(kept[0].read_text(encoding="utf-8")) == _PAID, "and byte-for-byte intact"
    rec = json.loads(out.read_text(encoding="utf-8"))
    assert rec["verdict"] == "refused-wiring-unresolved"
    assert rec["preserved_prior_trace"] == str(kept[0]), "the refusal must NAME what it kept"
    led = json.loads((tmp_path / "ledger.jsonl").read_text(encoding="utf-8").splitlines()[-1])
    assert led["verdict"] == "refused-wiring-unresolved"
    assert led["preserved_prior_trace"] == str(kept[0]), "the ledger must point at it too"


def test_the_refusal_of_a_verify_from_keeps_its_trace_too(monkeypatch, tmp_path):
    _unresolved_wiring(monkeypatch, tmp_path)
    paid = _PAID | {"verdict": "verify-error: rc=2", "last_content_verdict": None}
    (tmp_path / "issue-1.json").write_text(json.dumps(paid), encoding="utf-8")
    monkeypatch.setattr(sys, "argv", _refusal_argv(tmp_path, resume=("--verify-from",)))
    with pytest.raises(SystemExit):
        D.main()
    kept = list(tmp_path.glob("issue-1.pre-verify-*.json"))
    assert len(kept) == 1 and json.loads(kept[0].read_text(encoding="utf-8")) == paid


def test_a_refusal_without_a_prior_record_still_writes_its_own_trace(monkeypatch, tmp_path):
    """The F3-1 contract is unchanged: a refusal leaves an out-dir, a trace and a ledger line."""
    _unresolved_wiring(monkeypatch, tmp_path)
    out_dir = tmp_path / "fresh"
    monkeypatch.setattr(sys, "argv", _refusal_argv(out_dir))
    with pytest.raises(SystemExit):
        D.main()
    rec = json.loads((out_dir / "issue-1.json").read_text(encoding="utf-8"))
    assert rec["verdict"] == "refused-wiring-unresolved"
    assert "preserved_prior_trace" not in rec, "nothing existed: nothing to claim preserved"
    assert not list(out_dir.glob("issue-1.pre-*.json"))
    assert len((out_dir / "ledger.jsonl").read_text(encoding="utf-8").splitlines()) == 1


def test_a_second_refusal_in_the_same_second_keeps_both_copies(monkeypatch, tmp_path):
    """A retry loop lands two refusals in one second: the copy name must not collide."""
    _unresolved_wiring(monkeypatch, tmp_path)
    from datetime import datetime as real_datetime
    monkeypatch.setattr(D, "datetime", type("FrozenSecond", (), {
        "now": staticmethod(lambda tz=None: real_datetime(2026, 11, 24, 8, 26, 28))}))
    (tmp_path / "issue-1.json").write_text(json.dumps(_PAID), encoding="utf-8")
    for _ in range(2):
        monkeypatch.setattr(sys, "argv", _refusal_argv(tmp_path))
        with pytest.raises(SystemExit):
            D.main()
    kept = sorted(tmp_path.glob("issue-1.pre-revise-*.json"))
    assert len(kept) == 2, "the second snapshot must not replace the first"
    bodies = [json.loads(p.read_text(encoding="utf-8")) for p in kept]
    assert any(b.get("calls") == _PAID["calls"] for b in bodies), "the paid copy survives"
    refusal = json.loads((tmp_path / "issue-1.json").read_text(encoding="utf-8"))
    assert refusal["preserved_prior_trace"] in {str(p) for p in kept}, \
        "the second refusal must point at ITS copy, not at the one it did not make"

def test_a_resolved_wiring_refuses_nothing(monkeypatch, tmp_path):
    seat = _unresolved_wiring(monkeypatch, tmp_path)
    (seat / "venv/Scripts").mkdir(parents=True)
    (seat / "venv/Scripts/python.exe").write_text("", encoding="utf-8")
    (seat / "sk_agent_config.json").write_text("{}", encoding="utf-8")
    (seat / "no-python.exe").write_text("", encoding="utf-8")
    (seat / "no-papermill").mkdir()
    called = []

    async def fake_rev(args, rec):
        called.append(True)
        rec["verdict"] = "verify-approved"
        return rec

    monkeypatch.setattr(D, "run_revision", fake_rev)
    monkeypatch.setattr(D, "engine_tokens", lambda: {})
    monkeypatch.setattr(sys, "argv", _refusal_argv(tmp_path))
    D.main()
    assert called, "a fully resolved seat must not be refused"
    assert json.loads((tmp_path / "issue-1.json").read_text(encoding="utf-8"))["verdict"] \
        == "verify-approved"



# ---------------------------------------------------------------- twin reference (22/11)
# 25 of 105 verify-reject findings (w3a-w3x) were values the builder reinvented: the
# reviser saw the findings and the draft, never what the twin actually printed.
def _twin(tmp_path):
    nb = {"cells": [
        {"cell_type": "markdown", "source": "# T", "metadata": {}},
        {"cell_type": "code", "source": "print(3.97)", "metadata": {}, "execution_count": 1,
         "outputs": [{"output_type": "stream", "name": "stdout", "text": "3.97\n"}]},
        {"cell_type": "code", "source": "x = 1", "metadata": {}, "execution_count": 2,
         "outputs": []}],
        "metadata": {}, "nbformat": 4, "nbformat_minor": 5}
    p = tmp_path / "twin.ipynb"
    p.write_text(json.dumps(nb), encoding="utf-8")
    return p


def test_twin_reference_view_shows_code_and_real_outputs(tmp_path):
    v = D.twin_reference_view(_twin(tmp_path))
    assert "print(3.97)" in v and "3.97" in v.split("SORTIE RÉELLE")[1]
    assert "(aucune sortie enregistrée)" in v          # declared, never filled in
    assert "# T" not in v                               # markdown is not a reference
    assert D.twin_reference_view(tmp_path / "absent.ipynb") == ""


def test_revision_prompt_carries_twin_reference_and_values_rule():
    p = D.revision_prompt({"title": "T", "body": "B"}, "V", [], twin_view="REF-3.97")
    assert "Jumeau source — code ET sorties de RÉFÉRENCE" in p and "REF-3.97" in p
    assert "VALEURS :" in p
    bare = D.revision_prompt({"title": "T", "body": "B"}, "V", [])
    assert "RÉFÉRENCE" not in bare and "VALEURS :" not in bare


# -------------------------------------------------- figures in the views (CoursIA#28338)
# The reviser read its own draft through `_outputs_text`, which rendered text mimes only (it
# reads the JSON values too since #2082; a figure is still not text): a
# cell whose whole output is a figure read as « (aucune sortie) » — a FALSE statement made to
# the model — and the twin's figure read as « (aucune sortie enregistrée) ». Neither the
# reviser nor the builder had ever seen the figure they were asked to reproduce.


def _figure_cell():
    return {"cell_type": "code", "source": "draw()", "metadata": {}, "execution_count": 1,
            "outputs": [{"output_type": "display_data",
                         "data": {"image/svg+xml": "<svg width='40' height='40'>"
                                                   "<text>j(t)</text><polyline points='0,0'/></svg>"}}]}


def _fig_nb(tmp_path, cells, name="fig.ipynb"):
    return _write(tmp_path / name, {"cells": cells, "metadata": {},
                                    "nbformat": 4, "nbformat_minor": 5})


def test_twin_reference_view_declares_a_figure(tmp_path):
    p = _fig_nb(tmp_path, [_figure_cell()])
    view = D.twin_reference_view(p)
    assert "(aucune sortie enregistrée)" not in view, "a figure IS an output"
    assert "image/svg+xml" in view and "«j(t)»" in view
    assert "SORTIE RÉELLE du jumeau" in view


def test_twin_reference_view_keeps_declaring_a_real_absence(tmp_path):
    p = _fig_nb(tmp_path, [{"cell_type": "code", "source": "x = 1", "metadata": {},
                            "execution_count": 1, "outputs": []}])
    assert "(aucune sortie enregistrée)" in D.twin_reference_view(p)


def test_revision_view_declares_a_figure(tmp_path):
    view = D.revision_view(_fig_nb(tmp_path, [_figure_cell()]))
    assert "(aucune sortie)" not in view
    assert "image/svg+xml" in view and "«j(t)»" in view


def test_figure_survives_the_revision_view_cut(tmp_path):
    cell = _figure_cell()
    cell["outputs"].insert(0, {"output_type": "stream", "name": "stdout",
                               "text": "0 1.3 0.4\n" * 4000})
    view = D.revision_view(_fig_nb(tmp_path, [cell]))
    assert "…[sortie tronquée :" in view
    assert "image/svg+xml" in view and "«j(t)»" in view, \
        "a long stream must not hide the figure that follows it"


def test_delta_gates_still_compare_the_text_only():
    """The error digests and the machine-path / svg-display delta gates key on
    `_outputs_text`: a figure must NOT enter that string (a pre-existing figure on one side
    of a port is not a new defect, and an error digest is text)."""
    c = _figure_cell()
    assert D._outputs_text(c) == ""
    c["outputs"].insert(0, {"output_type": "stream", "name": "stdout", "text": "kept\n"})
    assert D._outputs_text(c) == "kept\n"
    assert D._svg_text_offenders([c]) == []      # the figure is display_data, not text
    assert D.nontext_witness(c), "the witness lives in its own helper"


def test_creation_segment_carries_twin_reference_outputs(tmp_path):
    cells = D._cells(_twin(tmp_path))
    p = D.creation_json_prompt([{"idx": 1, "cell_type": "code"}], 3, "", src_cells=cells)
    assert "CODE ET SORTIES DE RÉFÉRENCE DU JUMEAU" in p and "3.97" in p
    md_only = D.creation_json_prompt([{"idx": 0, "cell_type": "markdown"}], 3, "",
                                     src_cells=cells)
    assert "SORTIES DE RÉFÉRENCE" not in md_only


def test_revise_loop_hands_the_twin_reference_to_the_reviser(monkeypatch, tmp_path):
    """Wiring pin: the reviser of a CREATION sees the twin's real outputs (the values to
    reproduce), not only the findings — unit-testing revision_prompt alone would miss a
    call site that stops passing them."""
    _twin(tmp_path)                                    # src_nb of _loop = tmp_path/twin.ipynb
    built = _nb(tmp_path)
    calls = _fake_engine(monkeypatch, [REVISION], [("approve", [])])
    _loop(_loop_args(), _rejected_rec(), built, tmp_path)
    p = calls["sk"][0]["prompt"]
    assert "Jumeau source — code ET sorties de RÉFÉRENCE" in p and "print(3.97)" in p
    assert "VALEURS :" in p


def _conformance_rejected_rec(python: str = "0.5\n", rust: str = "0.6\n",
                              with_full: bool = True) -> dict:
    """A gates-failed rust-conformance trace as the gate records it since 18/12: the
    finding, and `detail.full` with the cell's complete outputs on both sides
    (`with_full=False`: the same trace as a gate recorded before recorded it)."""
    detail = {"measured": True, "spec_tolerances": 0, "cells": [1],
              "findings": [{"cell": 1, "text": "cellule 1 (c1_text) : ligne 1 : « 0.6 » contre "
                                              "« 0.5 » côté Python"}]}
    if with_full:
        detail["full"] = [{"cell": 1, "python": python, "rust": rust,
                           "python_chars": len(python), "rust_chars": len(rust)}]
    rec = _rejected_rec()
    rec["gates"] = [{"gate": "rust-conformance", "ok": False, "detail": detail}]
    rec["verify"] = {"verdict": "gate-reject", "findings": D.gate_repair_findings(rec),
                     "source": "gates"}
    return rec


def test_revise_loop_hands_the_complete_outputs_of_a_failing_conformance_cell(monkeypatch, tmp_path):
    """Wiring pin (18/12, CoursIA#32522): the reviser of a gates-failed
    rust-conformance round sees the COMPLETE outputs of the failing cells under the
    findings -- unit-testing revision_prompt alone would miss a call site that stops
    passing them."""
    _twin(tmp_path)
    built = _nb(tmp_path)
    calls = _fake_engine(monkeypatch, [REVISION], [("approve", [])])
    rec = _conformance_rejected_rec()
    _loop(_loop_args(), rec, built, tmp_path)
    p = calls["sk"][0]["prompt"]
    title = "## " + D.CONFORMANCE_FULL_TITLE
    assert p.index("## Constats du vérificateur") < p.index(title) < p.index("## Règles")
    assert "### Cellule 1 — référence Python (4 caractères)\n\n````text\n0.5\n````" in p
    assert "### Cellule 1 — sortie Rust actuelle (4 caractères)\n\n````text\n0.6\n````" in p
    assert "section « Sorties complètes »" in p


def test_revise_loop_shows_no_complete_outputs_without_a_gate_record(monkeypatch, tmp_path):
    """A verifier reject (no gate failed) and a trace recorded before the complete
    outputs were kept both render exactly the prompt of before."""
    _twin(tmp_path)
    built = _nb(tmp_path)
    title = "## " + D.CONFORMANCE_FULL_TITLE
    calls = _fake_engine(monkeypatch, [REVISION], [("approve", [])])
    _loop(_loop_args(), _rejected_rec(), built, tmp_path)
    assert title not in calls["sk"][0]["prompt"]
    calls = _fake_engine(monkeypatch, [REVISION], [("approve", [])])
    _loop(_loop_args(), _conformance_rejected_rec(with_full=False), built, tmp_path)
    assert title not in calls["sk"][0]["prompt"]
    assert "section « Sorties complètes »" not in calls["sk"][0]["prompt"]


# ---------------------------------------------------------------- a markdown-only round
REVISION_MD = ('```json\n{"cells":[{"idx":2,"cell_type":"markdown",'
               '"source":"Synthèse : le calcul affiche 0.5."}],'
               '"addressed":[{"cell":2,"how":"valeur citée depuis la sortie affichée"}],'
               '"contested":[]}\n```')


def _executed_rec(built: Path) -> dict:
    """A rejected trace whose outputs ARE a recorded, successful execution of every code
    cell — what --revise-from carries (the real #28944 trace: 19 code cells, 19 runs)."""
    rec = _rejected_rec()
    rec["execution"] = [{"cell": i, "status": "ok", "ok": True}
                        for i, c in enumerate(_cells(built)) if c["cell_type"] == "code"]
    return rec


def test_a_markdown_only_round_keeps_the_measured_outputs(monkeypatch, tmp_path):
    """CoursIA#28944 (28/11): the finding asked for ratios COMPUTED from the committed
    outputs. The loop re-executed the whole notebook after the markdown edit, every
    measured duration was redrawn, and the ratio the reviser had quoted from the
    displayed outputs was stale before the verifier read it: the verifier had cited
    1 403 ms, the reviser computed from it, the re-execution committed 1 366 ms.
    No code cell changed, so no kernel is even started."""
    built = _nb(tmp_path)
    measured = json.dumps(_cells(built)[1]["outputs"], ensure_ascii=False)
    calls = _fake_engine(monkeypatch, [REVISION_MD], [("approve", [])])
    rec = _executed_rec(built)
    _loop(_loop_args(), rec, built, tmp_path)
    (r,) = rec["revisions"]
    assert r["exec_skipped"] == "markdown-only" and r["exec_verdict"] == "built-executed-ok"
    assert calls["kernels"] == 0
    assert json.dumps(_cells(built)[1]["outputs"], ensure_ascii=False) == measured
    assert _cells(built)[1]["execution_count"] == 1 and _cells(built)[3]["execution_count"] == 2
    assert "".join(_cells(built)[2]["source"]) == "Synthèse : le calcul affiche 0.5."
    assert rec["c2"]["sequential"] is True and len(calls["verify"]) == 1
    assert rec["verdict"] == "verify-approved"                 # still gated and judged


def test_a_round_that_touches_code_still_reexecutes_the_whole_notebook(monkeypatch, tmp_path):
    built = _nb(tmp_path)
    calls = _fake_engine(monkeypatch, [REVISION, REVISION_MD],
                         [("reject", FINDINGS), ("approve", [])])
    rec = _rejected_rec()
    _loop(_loop_args(), rec, built, tmp_path)
    first, second = rec["revisions"]
    assert calls["kernels"] == 1 and "exec_skipped" not in first
    assert second["exec_skipped"] == "markdown-only"          # the kept ones are THAT run's
    assert rec["verdict"] == "verify-approved"


def test_a_markdown_only_round_still_reexecutes_over_an_error_output(monkeypatch, tmp_path):
    """Fail-closed: an error output on disk is not a sound execution to keep."""
    built = _nb(tmp_path)
    nb = json.loads(built.read_text(encoding="utf-8"))
    nb["cells"][1]["outputs"] = [{"output_type": "error", "ename": "E", "evalue": "x",
                                  "traceback": []}]
    built.write_text(json.dumps(nb), encoding="utf-8")
    calls = _fake_engine(monkeypatch, [REVISION_MD], [("approve", [])])
    rec = _executed_rec(built)
    _loop(_loop_args(), rec, built, tmp_path)
    assert calls["kernels"] == 1 and "exec_skipped" not in rec["revisions"][0]


def test_a_markdown_only_round_still_reexecutes_without_a_recorded_execution(monkeypatch, tmp_path):
    """Fail-closed: outputs nobody recorded producing are not known to be sound. A cell
    that raised does not always leave an error output in the file (the papermill session
    does not persist them by default): the record is the evidence, and it must cover
    every code cell, successfully."""
    built = _nb(tmp_path)
    for runs in (None,                                  # nothing carried
                 [{"cell": 1, "ok": True}],             # a partial record
                 [{"cell": 1, "ok": True}, {"cell": 3, "ok": False}]):   # a cell that raised
        calls = _fake_engine(monkeypatch, [REVISION_MD], [("approve", [])])
        rec = _rejected_rec()
        if runs is not None:
            rec["execution"] = runs
        _loop(_loop_args(), rec, built, tmp_path)
        assert calls["kernels"] == 1 and "exec_skipped" not in rec["revisions"][0], runs
        assert _cells(built)[1]["execution_count"] == 1          # re-executed, not left bare


def test_the_prompt_declares_the_markdown_only_exception():
    p = D.revision_prompt({"title": "T", "body": "B"}, "V", [], spec=True)
    assert "réexécute TOUT le carnet" in p                  # a code change: unchanged
    assert "ne touche QUE du markdown" in p and "LISANT dans une sortie affichée" in p



# CoursIA#27133 (ms#1949, 27/11): a Rust creation whose issue carried no spec -- so no
# `## Tolerances` row -- was judged by strict text equality on every cell. Three revision
# rounds could not converge, for a contract no code can meet.
RC_NO_TOL = {"gate": "rust-conformance", "ok": False,
             "detail": {"measured": True, "spec_tolerances": 0, "cells": [13],
                        "findings": [{"cell": 13, "text": "cellule 13 (c13_text) : x"}]}}


def test_revise_from_refuses_a_spec_without_tolerances_before_any_turn(monkeypatch, tmp_path):
    seen = _stub_resume(monkeypatch)
    monkeypatch.setattr(D, "gates_then_verify", _no_reverify)
    trace = _trace(tmp_path, verdict="gates-failed:rust-conformance", gates=[RC_NO_TOL])
    got = _resume(_rev_args(tmp_path, trace))
    assert got["verdict"] == "refused-revise-spec-without-tolerances:gates-failed:rust-conformance"
    assert seen["loop"] == 0 and seen["pr"] == 0
    assert "## Tolerances" in got["refusal"] and "#28072" in got["refusal"]
    assert D.EMPTY_TOLERANCES_CAUSE in got["refusal"]


def test_operator_payload_passes_empty_tolerance_refusal_without_coder_round(monkeypatch, tmp_path):
    real_loop = D.revise_loop
    _stub_resume(monkeypatch)
    monkeypatch.setattr(D, "revise_loop", real_loop)
    seen = []

    async def apply(rec, payload, info, **kw):
        seen.append(payload)
        rec["operator_revisions"] = [{"contested": []}]
        return True

    def regate(args, rec, *a, **kw):
        rec["verdict"] = "verify-reject"
        rec["verify"] = {"verdict": "reject", "findings": FINDINGS}

    monkeypatch.setattr(D, "apply_operator_cells", apply)
    monkeypatch.setattr(D, "gates_then_verify", regate)
    payload = tmp_path / "operator.json"
    payload.write_text(json.dumps({"cells": [{"idx": 1, "cell_type": "code",
                                             "source": "print(1)"}]}), encoding="utf-8")
    trace = _trace(tmp_path, verdict="gates-failed:rust-conformance", gates=[RC_NO_TOL])
    got = _resume(_rev_args(tmp_path, trace, operator_cells=str(payload), revise_rounds=0,
                            max_stage=4))
    assert len(seen) == 1 and got["revised_from"]["mode"] == "operator"
    assert got["verdict"] == "verify-reject" and not got.get("revisions")
    assert not got["calls"]


def test_revise_from_still_repairs_when_the_table_has_rows_or_is_not_recorded(monkeypatch, tmp_path):
    """A declared table makes the divergence the port's own; a trace written before the
    gate counted the rows says nothing (unknown is never 0)."""
    seen = _stub_resume(monkeypatch)
    for count in (2, None):
        gate = json.loads(json.dumps(RC_NO_TOL))
        if count is None:
            del gate["detail"]["spec_tolerances"]
        else:
            gate["detail"]["spec_tolerances"] = count
        trace = _trace(tmp_path, verdict="gates-failed:rust-conformance", gates=[gate])
        got = _resume(_rev_args(tmp_path, trace))
        assert got["verdict"] == "pr-created", count
        assert got["verify"]["source"] == "gates"
    assert seen["loop"] == 2 and seen["pr"] == 2


def test_a_gate_that_passed_with_no_tolerance_row_never_refuses_a_revision(monkeypatch, tmp_path):
    """Only a FAILING rust-conformance gate is read: when the port agreed under the
    strict rule, another gate's divergence stays repairable."""
    seen = _stub_resume(monkeypatch)
    passed = json.loads(json.dumps(RC_NO_TOL))
    passed["ok"] = True
    passed["detail"]["findings"] = []
    gates = [passed, {"gate": "machine-path", "ok": False,
                      "detail": {"cells": [15], "build_hits": [15]}}]
    trace = _trace(tmp_path, verdict="gates-failed:machine-path", gates=gates)
    got = _resume(_rev_args(tmp_path, trace))
    assert got["verdict"] == "pr-created" and seen["loop"] == 1
    assert D._failing_on_an_empty_tolerance_table(gates) is False


def test_a_refusal_for_a_spec_without_tolerances_costs_the_ramp_nothing():
    import nb_coder_scheduler as S
    verdict = "refused-revise-spec-without-tolerances:gates-failed:rust-conformance"
    assert S.failure_class(verdict) == "admission"
    assert S.failure_class("refused-revise-not-rejected:x") == "run"     # unchanged


def test_repair_findings_carry_the_remedy_only_for_an_empty_tolerance_table():
    def gate(count):
        return {"gate": "rust-conformance", "ok": False,
                "detail": {"spec_tolerances": count,
                           "findings": [{"cell": 13, "text": "cellule 13 (c13_text) : x"}]}}
    empty = D.gate_repair_findings({"gates": [gate(0)]})
    assert len(empty) == 1 and empty[0]["cell"] == 13
    assert empty[0]["detail"].endswith(D.EMPTY_TOLERANCES_REMEDY)
    assert D.EMPTY_TOLERANCES_CAUSE in empty[0]["detail"]
    for other in (2, None):
        detail = D.gate_repair_findings({"gates": [gate(other)]})[0]["detail"]
        assert "## Tolerances" not in detail, other


# ---- ms#1949 ask 3: warning at the admission of a Rust creation with an envelope issue

def _admission_args(tmp_path, body, notebook="X-08-Rust.ipynb", exists=False):
    import subprocess
    import types
    repo = tmp_path / "repo"
    repo.mkdir()
    subprocess.run(["git", "init", "-q", str(repo)], check=True)
    subprocess.run(["git", "-C", str(repo), "remote", "add", "origin",
                    "https://github.com/jsboige/CoursIA.git"], check=True)
    if exists:
        (repo / notebook).parent.mkdir(parents=True, exist_ok=True)
        (repo / notebook).write_text("{}", encoding="utf-8")
    return types.SimpleNamespace(
        out_dir=str(tmp_path / "out"), repo=str(repo), issue=27133, lane="t",
        notebook=notebook, conventions=str(tmp_path / "conv.md"), allow_foreign_origin=False,
        max_stage=1, claim=False), {"title": "Search-11", "state": "open", "labels": [],
                                    "body": body, "spec_comment": None}


@pytest.mark.parametrize("body", [
    "", "Rust port of Search-11.", "#pasUnTitre",          # an envelope, no heading
    "ligne\n=====\n", "colonne | valeur\n--- | ---\n", "    # quatre espaces = code"])   # setext, table and code lines are not headings
def test_an_envelope_body_has_no_section_heading(body):
    assert D.issue_has_section_heading(body) is False


@pytest.mark.parametrize("body", [
    "# Spec", "## Tolerances", "###### six", "   ### indenté", "#\tTabulé", "texte\n\n## Spec\nsuite"])
def test_a_body_with_a_heading_has_one(body):
    assert D.issue_has_section_heading(body) is True


@pytest.mark.parametrize("body", [None, 27133, ["# Spec"], {"body": "# Spec"}])
def test_a_body_that_cannot_be_read_never_reads_as_an_envelope(body):
    assert D.issue_has_section_heading(body) is True


def test_the_warning_names_a_rust_creation_only():
    envelope = "Rust port of Search-11."
    assert D.empty_envelope_warning("X-08-Rust.ipynb", envelope) == D.EMPTY_ENVELOPE_WARNING
    assert D.empty_envelope_warning("d/X-08-Rust.ipynb", envelope) == D.EMPTY_ENVELOPE_WARNING
    assert D.empty_envelope_warning("X-08-Rust.ipynb", "## Spec\n") is None
    assert D.empty_envelope_warning("X-08-Rust.ipynb", envelope, exists=True) is None
    for other in ("X-08-CSharp.ipynb", "X-08-Python.ipynb", "X-08.ipynb", "Rust.ipynb", ""):
        assert D.empty_envelope_warning(other, envelope) is None, other
    assert "titre de section" in D.EMPTY_ENVELOPE_WARNING


def test_admission_records_the_warning_and_blocks_nothing(monkeypatch, tmp_path):
    args, issue = _admission_args(tmp_path, "Rust port of Search-11.")
    monkeypatch.setattr(D, "refresh_gh_token", lambda repo: "t")
    monkeypatch.setattr(D, "read_conventions", lambda p: "")
    monkeypatch.setattr(D, "check_claim", lambda *a: {"verdict": None})
    monkeypatch.setattr(D, "claim_verdict", lambda seen: None)
    monkeypatch.setattr(D, "fetch_issue", lambda *a: issue)
    rec = {"stages": {}, "calls": []}
    got = asyncio.run(D.run(args, rec))
    assert got["verdict"] == "refused-no-reservation"          # the run is NOT refused by it
    assert rec["admission_warnings"] == [D.EMPTY_ENVELOPE_WARNING]
    assert rec["stages"]["issue"]["admission_warning"] == D.EMPTY_ENVELOPE_WARNING
    assert "worktree" not in rec["stages"]                     # nothing reserved or opened


def test_admission_warning_is_visible_before_reservation(monkeypatch, tmp_path, capsys):
    from contextlib import contextmanager
    args, issue = _admission_args(tmp_path, "Rust port of Search-11.")
    args.claim = True
    args.intention = "test"
    monkeypatch.setattr(D, "refresh_gh_token", lambda repo: "t")
    monkeypatch.setattr(D, "read_conventions", lambda p: "")
    monkeypatch.setattr(D, "check_claim", lambda *a: {"verdict": None})
    monkeypatch.setattr(D, "claim_verdict", lambda seen: None)
    monkeypatch.setattr(D, "fetch_issue", lambda *a: issue)

    @contextmanager
    def lock(*args):
        yield {"held": True}

    def reserve(*args):
        assert D.EMPTY_ENVELOPE_WARNING in capsys.readouterr().err
        return {"verdict": "test-stop"}

    monkeypatch.setattr(D, "issue_claim_lock", lock)
    monkeypatch.setattr(D, "reserve_claim", reserve)
    rec = {"stages": {}, "calls": [], "admission_warnings": ["prior"]}
    assert asyncio.run(D.run(args, rec))["verdict"] == "test-stop"
    assert rec["admission_warnings"] == ["prior", D.EMPTY_ENVELOPE_WARNING]


def test_admission_of_a_rust_correction_under_a_short_issue_never_warns(monkeypatch, tmp_path):
    args, issue = _admission_args(tmp_path, "Rust port of Search-11.", exists=True)
    monkeypatch.setattr(D, "refresh_gh_token", lambda repo: "t")
    monkeypatch.setattr(D, "read_conventions", lambda p: "")
    monkeypatch.setattr(D, "check_claim", lambda *a: {"verdict": None})
    monkeypatch.setattr(D, "claim_verdict", lambda seen: None)
    monkeypatch.setattr(D, "fetch_issue", lambda *a: issue)
    rec = {"stages": {}, "calls": []}
    asyncio.run(D.run(args, rec))
    assert rec["stages"]["issue"]["admission_warning"] is None
    assert "admission_warnings" not in rec


def test_admission_of_a_rust_creation_with_a_spec_carries_no_warning(monkeypatch, tmp_path):
    args, issue = _admission_args(tmp_path, "# Spec\n\n## Tolerances\n| cell | règle |\n")
    monkeypatch.setattr(D, "refresh_gh_token", lambda repo: "t")
    monkeypatch.setattr(D, "read_conventions", lambda p: "")
    monkeypatch.setattr(D, "check_claim", lambda *a: {"verdict": None})
    monkeypatch.setattr(D, "claim_verdict", lambda seen: None)
    monkeypatch.setattr(D, "fetch_issue", lambda *a: issue)
    rec = {"stages": {}, "calls": []}
    asyncio.run(D.run(args, rec))
    assert rec["stages"]["issue"]["admission_warning"] is None
    assert "admission_warnings" not in rec
