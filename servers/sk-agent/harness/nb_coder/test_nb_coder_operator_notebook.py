#!/usr/bin/env python3
# --- provenance ---------------------------------------------------------------
# Canonical home is sk-agent: ms#2208 (creation-mode operator notebook).
# Authored here -- no vllm counterpart.
# Harness base is the vllm re-copy @ 7a09e1caec22441d9402ab25a222206c8905bfe1.
# -----------------------------------------------------------------------------
"""Offline pins for --operator-notebook (ms#2208): a whole notebook built by the lane
operator replaces the coder on a fresh creation run. Admitted only when
verify_structure_create answers ok against the source twin at origin/main; refused before
any reservation, claim or model token otherwise; traced in `operator_notebook` with
`calls: []`, disclosed in the PR body, and no coder round by default."""
import asyncio
import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import nb_coder_driver as D  # noqa: E402


def _nb(types=("markdown", "code", "markdown"), outputs=False):
    cells = []
    for i, t in enumerate(types):
        if t == "code":
            cells.append({"cell_type": "code", "metadata": {},
                          "execution_count": 1 if outputs else None,
                          "source": [f"x = {i}"],
                          "outputs": [{"output_type": "stream", "name": "stdout",
                                       "text": ["1\n"]}] if outputs else []})
        else:
            cells.append({"cell_type": "markdown", "metadata": {}, "source": [f"texte {i}"]})
    return {"cells": cells, "metadata": {"kernelspec": {"name": "python3"},
                                         "language_info": {"name": "python"}},
            "nbformat": 4, "nbformat_minor": 5}


def _run_args(tmp_path, **kw):
    base = dict(out_dir=str(tmp_path), repo="D:/repo", issue=27999,
                notebook="Series/New-08.ipynb", source_nb="Series/Old-01.ipynb",
                from_spec=False, meta_from=None, allow_foreign_origin=False,
                lane="lane:a", claim=True, intention="witness", conventions="",
                max_stage=5, worktree=str(tmp_path / "wt"), fresh_worktree=False,
                gate_mode="advisory", gate=None, kernel_override="python3",
                operator_notebook=str(tmp_path / "op.ipynb"), write_mode="json",
                exec_mode="auto", repair_rounds=2, spec_mode="skip", spec_model=None)
    base.update(kw)
    return SimpleNamespace(**base)


def _stub(monkeypatch, tmp_path, op_nb):
    wt = tmp_path / "wt"
    (wt / "Series").mkdir(parents=True, exist_ok=True)
    (wt / "Series/Old-01.ipynb").write_text(json.dumps(_nb()), encoding="utf-8")
    (tmp_path / "op.ipynb").write_text(json.dumps(op_nb), encoding="utf-8")
    monkeypatch.setattr(D, "app_token", lambda repo: "")
    monkeypatch.setattr(D, "refresh_gh_token", lambda repo: "t")
    monkeypatch.setattr(D, "read_conventions", lambda p: "")
    monkeypatch.setattr(D, "check_claim", lambda *a: {"rc": 0, "ok": True})
    monkeypatch.setattr(D, "claim_verdict", lambda seen: None)
    monkeypatch.setattr(D, "fetch_issue", lambda *a: {
        "title": "N", "state": "open", "labels": [], "body": "B"})
    monkeypatch.setattr(D, "reserve_claim", lambda *a: {"verdict": None})
    monkeypatch.setattr(D, "prepare_worktree", lambda *a: {"path": str(wt), "ok": True})
    monkeypatch.setattr(D.subprocess, "run", lambda *a, **kw: SimpleNamespace(
        stdout="https://github.com/jsboige/CoursIA.git\n"))
    monkeypatch.setattr(D, "gate_call", lambda *a: {"blocking_refusal": True})
    monkeypatch.setattr(D, "claim_verdict", lambda seen: None)


def test_a_misaligned_operator_notebook_is_refused_by_run_before_any_model_turn(
        monkeypatch, tmp_path):
    _stub(monkeypatch, tmp_path, _nb(("markdown", "code", "code", "markdown")))
    monkeypatch.setattr(D, "gate_call", lambda *a: (_ for _ in ()).throw(
        AssertionError("an unadmitted notebook must stop before the gate/engine")))
    rec = {"stages": {}, "calls": []}
    got = asyncio.run(D.run(_run_args(tmp_path), rec))
    assert got["verdict"] == "refused-operator-notebook-structure"
    assert got["operator_notebook"]["structure"]["ok"] is False
    assert got["calls"] == []


def test_an_admitted_operator_notebook_is_traced_and_skips_the_plan(monkeypatch, tmp_path):
    _stub(monkeypatch, tmp_path, _nb())
    rec = {"stages": {}, "calls": []}
    got = asyncio.run(D.run(_run_args(tmp_path), rec))
    assert got["verdict"] == "deferred-by-capacity-gate"
    op = got["operator_notebook"]
    assert op["cells"] == 3 and op["code_cells"] == 1
    assert len(op["sha256"]) == 64 and op["path"].endswith("op.ipynb")
    assert "plan" not in got          # the capacity gate stops before the MCP sessions
    assert got["calls"] == []


def test_operator_metadata_is_carried_to_real_gates(monkeypatch, tmp_path):
    op = _nb()
    op["metadata"]["language_info"]["version"] = "3.13.7"
    _stub(monkeypatch, tmp_path, op)
    monkeypatch.setattr(D, "series_canonical_meta", lambda *a: op["metadata"])
    rec = {"stages": {}, "calls": []}
    got = asyncio.run(D.run(_run_args(tmp_path), rec))
    assert got["verdict"] == "deferred-by-capacity-gate"
    assert got["create_metadata"]["language_version"] == "3.13.7"
    got["verdict"] = "built-executed-ok"
    src = tmp_path / "wt/Series/Old-01.ipynb"
    built = tmp_path / "op.ipynb"
    args = _run_args(tmp_path, max_stage=3)
    D.gates_then_verify(args, got, src, built, True, "python3", tmp_path / "wt", tmp_path)
    gate = next(g for g in got["gates"] if g["gate"] == "language-info")
    assert gate["ok"] and gate["detail"] == {"canon": "3.13.7", "built": "3.13.7"}


@pytest.mark.parametrize("field,value", [("kernelspec", "wrong"), ("language_info", "0.1")])
def test_operator_metadata_mismatch_stops_before_capacity_gate(monkeypatch, tmp_path, field, value):
    op = _nb()
    op["metadata"][field]["name" if field == "kernelspec" else "version"] = value
    _stub(monkeypatch, tmp_path, op)
    monkeypatch.setattr(D, "series_canonical_meta", lambda *a: _nb()["metadata"])
    monkeypatch.setattr(D, "gate_call", lambda *a: pytest.fail("capacity gate reached"))
    got = asyncio.run(D.run(_run_args(tmp_path), {"stages": {}, "calls": []}))
    assert got["verdict"] == "refused-operator-notebook-metadata"


def test_an_operator_notebook_takes_zero_coder_rounds_by_default():
    args = SimpleNamespace(revise_rounds=None, operator_cells=None, operator_notebook="op.ipynb")
    assert D.default_revise_rounds(args) == 0
    args.operator_notebook = None
    assert D.default_revise_rounds(args) == D.REVISE_ROUNDS_DEFAULT
    assert D.default_revise_rounds(
        SimpleNamespace(revise_rounds=3, operator_cells=None, operator_notebook="op.ipynb")) == 3


def test_the_pr_body_discloses_the_operator_notebook():
    line = D.operator_notebook_pr_lines({"path": "op.ipynb", "sha256": "ab" * 32,
                                         "cells": 53, "code_cells": 21})
    assert "**Carnet opérateur**" in line and "53" in line and "21" in line
    assert "`abababababababab`" in line and "aucun tour de codeur" in line
    assert D.operator_notebook_pr_lines(None) == ""
