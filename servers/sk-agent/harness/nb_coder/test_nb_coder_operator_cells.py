#!/usr/bin/env python3
# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# NEW in this tree (29/11): no jsboige/vllm original. The two incidents it pins were read
# from po-2028:claudish run records: CoursIA#29143 (batch o124, a cell the operator had
# tested never reached a built version) and CoursIA#29144 (batch o125, a 45 kB intention
# killed the detached spawn with WinError 206). This tree is the source of truth; the vllm
# copy of the sibling tests stays frozen at 7a09e1caec22441d9402ab25a222206c8905bfe1 --
# never re-copy it over this tree.
# -----------------------------------------------------------------------------
"""Offline pins for the operator revision payload of a --revise-from resume (29/11).

`--intention` is claim text only: no prompt reads it. On o124 a cell the operator had
tested 12/12 rode the intention, never reached the coder, and the resume failed on the
very finding that cell fixed. `--operator-cells <file.json>` carries such cells in the
schema of a model revision answer. The harness applies them before any model turn, then
re-executes, gates and verifies the notebook independently. A reject takes the normal
model rounds — unless the lane declares `--revise-rounds 0` (04/12, admitted with
operator cells only): the operator's answer is then the whole answer, the reject stands
and the trace stays resumable with a corrected payload.

Pinned here:
- the payload's validation, which fails closed before any spend;
- the whole-or-nothing application;
- the zero-model-turn approval path;
- the handover to the review loop on a reject or a failed execution;
- the markdown-only case that keeps the paid outputs;
- the trace and the PR-body disclosure;
- the CLI guard;
- the scheduler's field and its intention-length refusal.
No engine, no MCP session, no GitHub.
"""
import asyncio
import contextlib
import hashlib
import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

pytest.importorskip("mcp")

sys.path.insert(0, str(Path(__file__).resolve().parent))
import nb_coder_driver as D  # noqa: E402

REAL_LOOP = D.revise_loop
REAL_GATES_THEN_VERIFY = D.gates_then_verify
NB_REL = "Series/New-08.ipynb"
FINDINGS = [{"cell": 1, "severity": "major", "detail": "précision"},
            {"cell": 2, "severity": "minor", "detail": "synthèse"}]
OP_CODE = "print(round(1 - 0.5, 3))"
REVISION = ('```json\n{"cells":[{"idx":1,"cell_type":"code",'
            '"source":"print(round(1 - 0.5, 4))"}],'
            '"addressed":[{"cell":1,"how":"quatre chiffres"}]}\n```')


def _write(p: Path, nb: dict) -> Path:
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(nb, ensure_ascii=False), encoding="utf-8")
    return p


def _nb(tmp_path: Path, name: str) -> Path:
    return _write(tmp_path / name, {"nbformat": 4, "nbformat_minor": 5, "metadata": {
        "kernelspec": {"name": "python3"}}, "cells": [
        {"cell_type": "markdown", "metadata": {}, "source": ["# Titre"]},
        {"cell_type": "code", "metadata": {}, "execution_count": 1,
         "source": ["print(1 - 0.5)"],
         "outputs": [{"output_type": "stream", "name": "stdout", "text": ["0.5\n"]}]},
        {"cell_type": "markdown", "metadata": {}, "source": ["Synthèse."]},
        {"cell_type": "code", "metadata": {}, "execution_count": 2,
         "source": ["x = 2"], "outputs": []},
    ]})


def _cells(p: Path) -> list:
    return json.loads(p.read_text(encoding="utf-8"))["cells"]


def _payload(tmp_path: Path, payload, name: str = "op.json") -> Path:
    p = tmp_path / name
    p.write_text(payload if isinstance(payload, str) else json.dumps(payload, ensure_ascii=False),
                 encoding="utf-8")
    return p


OP = {"cells": [{"idx": 1, "cell_type": "code", "source": OP_CODE}],
      "addressed": [{"cell": 1, "how": "arrondi testé 12/12"}],
      "note": "cellule testée hors harnais"}


def _trace(tmp_path: Path, **over) -> Path:
    wt = tmp_path / "wt"
    (wt / "Series").mkdir(parents=True, exist_ok=True)
    twin = _nb(tmp_path, "twin.ipynb")
    built = _nb(tmp_path, "nb_8_built.ipynb")
    t = {"issue": 8, "notebook": NB_REL, "verdict": "verify-reject",
         "started": "2026-11-29T15:25:00Z",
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


def _args(tmp_path, trace, op_path, **kw):
    base = dict(revise_from=str(trace), out_dir=str(tmp_path), issue=8, notebook=NB_REL,
                repo=str(tmp_path / "repo"), allow_foreign_origin=False, lane="lane:a",
                conventions="", gate_mode="advisory", gate=None, kernel_override=None,
                max_stage=5, revise_rounds=2, from_spec=False, repair_rounds=0,
                operator_cells=str(op_path) if op_path else None)
    base.update(kw)
    return SimpleNamespace(**base)


def _harness(monkeypatch, *, verdicts=(), responses=(), kernel_ok=True, fail_cells=(),
             real_loop=True, gates=({"gate": "g", "ok": True},)):
    """Stubs the resume's outside world (git, claim guard, GitHub) and the engine (MCP
    sessions, kernel, model, verifier); keeps the REAL run_revision, gates_then_verify and,
    by default, revise_loop. verdicts: one (verdict, findings) per verifier call."""
    calls = {"claim": 0, "issue": 0, "sk": [], "kernels": 0, "executed": [], "verify": [],
             "pr": 0, "loop_entry": None}
    monkeypatch.setattr(D.subprocess, "run", lambda *a, **kw: SimpleNamespace(
        stdout="https://github.com/jsboige/CoursIA.git\n"))

    def fake_claim(*a):
        calls["claim"] += 1
        return {"rc": 0}

    def fake_issue(*a):
        calls["issue"] += 1
        return {"title": "T", "body": "B", "state": "open", "labels": []}

    monkeypatch.setattr(D, "check_claim", fake_claim)
    monkeypatch.setattr(D, "fetch_issue", fake_issue)
    monkeypatch.setattr(D, "app_token", lambda repo: "")
    monkeypatch.setattr(D, "read_conventions", lambda p: "")
    monkeypatch.setattr(D, "gate_call", lambda *a: {"blocking_refusal": False})
    monkeypatch.setattr(D, "strip_kernel_extension_banner", lambda p: {})
    monkeypatch.setattr(D, "resolve_dead_links", lambda *a: {})
    monkeypatch.setattr(D, "align_kernelspec", lambda *a: None)
    monkeypatch.setattr(D, "run_gates", lambda *a, **kw: [dict(g) for g in gates])

    @contextlib.asynccontextmanager
    async def fake_sessions(out_dir):
        yield "SK", "PM"

    async def fake_sk(sk, args, rec, stage, prompt, conv, max_tokens=None, model=None):
        calls["sk"].append({"stage": stage, "prompt": prompt})
        rec["calls"].append({"stage": stage})
        return {"response": responses[len(calls["sk"]) - 1], "conversation_id": "c-rev"}

    async def fake_start(pm, kname, cwd):
        calls["kernels"] += 1
        return f"k{calls['kernels']}" if kernel_ok else None

    async def fake_exec(pm, nb_path, kid, idx):
        calls["executed"].append(list(idx))
        nb = json.loads(nb_path.read_text(encoding="utf-8"))
        out = []
        for n, i in enumerate(idx, 1):
            nb["cells"][i]["execution_count"] = n
            if i in fail_cells:
                nb["cells"][i]["outputs"] = [{"output_type": "error", "ename": "NameError",
                                              "evalue": "name 'y' is not defined",
                                              "traceback": ["NameError: y"]}]
                out.append({"cell": i, "ok": False, "status": "error"})
            else:
                nb["cells"][i]["outputs"] = [{"output_type": "stream", "name": "stdout",
                                              "text": ["0.5\n"]}]
                out.append({"cell": i, "ok": True})
        nb_path.write_text(json.dumps(nb), encoding="utf-8")
        return out

    async def fake_pm(pm, tool, payload):
        return {}

    def fake_verify(args, rec, src_nb, built_nb, out_dir, prior=None):
        verdict, findings = verdicts[len(calls["verify"])]
        calls["verify"].append(prior)
        rec["verify"] = {"verdict": verdict, "findings": findings}
        rec["verdict"] = {"approve": "verify-approved", "reject": "verify-reject"}[verdict]

    def fake_pr(args, rec, wt, built, issue, token):
        calls["pr"] += 1
        rec["verdict"] = "pr-created"

    async def stub_loop(args, rec, **kw):
        calls["loop_entry"] = rec.get("verdict")

    monkeypatch.setattr(D, "mcp_sessions", fake_sessions)
    monkeypatch.setattr(D, "sk_call_retry", fake_sk)
    monkeypatch.setattr(D, "start_kernel", fake_start)
    monkeypatch.setattr(D, "execute_cells", fake_exec)
    monkeypatch.setattr(D, "pm_call", fake_pm)
    monkeypatch.setattr(D, "stage4_verify", fake_verify)
    monkeypatch.setattr(D, "stage5_pr", fake_pr)
    monkeypatch.setattr(D, "revise_loop", REAL_LOOP if real_loop else stub_loop)
    return calls


def _resume(args):
    return asyncio.run(D.run_revision(args, {"stages": {}, "calls": []}))


# ---------------------------------------------------------------- payload validation
def test_a_valid_payload_is_read_with_its_digest_and_its_cells(tmp_path):
    p = _payload(tmp_path, {"cells": [{"idx": 3, "cell_type": "code", "source": ["y = 1\n"]},
                                      {"idx": 1, "cell_type": "markdown", "source": "Texte"}],
                            "contested": [{"cell": 2, "why": "w"}]})
    payload, info = D.load_operator_cells(str(p))
    assert payload is not None and "error" not in info
    assert info["cells"] == [1, 3]
    assert info["sha256"] == hashlib.sha256(p.read_bytes()).hexdigest()


def test_a_bom_payload_is_read(tmp_path):
    p = tmp_path / "bom.json"
    p.write_bytes(b"\xef\xbb\xbf" + json.dumps(OP).encode("utf-8"))
    payload, info = D.load_operator_cells(str(p))
    assert payload is not None and info["cells"] == [1]


@pytest.mark.parametrize("payload, needle", [
    ("{not json", "invalid JSON"),
    ([1, 2], "not a JSON object"),
    ({"cells": []}, "no cells"),
    ({"addressed": []}, "no cells"),
    ({"cells": [{"idx": i, "cell_type": "code", "source": "x"} for i in range(65)]},
     "more than 64"),
    ({"cells": ["x"]}, "is not an object"),
    ({"cells": [{"idx": True, "cell_type": "code", "source": "x"}]}, "non-negative integer"),
    ({"cells": [{"idx": -1, "cell_type": "code", "source": "x"}]}, "non-negative integer"),
    ({"cells": [{"idx": "1", "cell_type": "code", "source": "x"}]}, "non-negative integer"),
    ({"cells": [{"idx": 1, "cell_type": "code", "source": "x"},
                {"idx": 1, "cell_type": "code", "source": "y"}]}, "duplicate idx 1"),
    ({"cells": [{"idx": 1, "source": "x"}]}, "cell_type must be code or markdown"),
    ({"cells": [{"idx": 1, "cell_type": "raw", "source": "x"}]}, "cell_type must be"),
    ({"cells": [{"idx": 1, "cell_type": "code", "source": "  \n"}]}, "empty source"),
    ({"cells": [{"idx": 1, "cell_type": "code", "source": "x"}], "addressed": "c1"},
     "addressed must be a list"),
    ({"cells": [{"idx": 1, "cell_type": "code", "source": "x"}], "contested": {}},
     "contested must be a list"),
    ({"cells": [{"idx": 1, "cell_type": "code", "source": "x"}], "note": 3},
     "note must be a string"),
])
def test_an_invalid_payload_is_refused_with_its_cause(tmp_path, payload, needle):
    got, info = D.load_operator_cells(str(_payload(tmp_path, payload)))
    assert got is None and needle in info["error"]


def test_a_missing_payload_is_refused(tmp_path):
    got, info = D.load_operator_cells(str(tmp_path / "absent.json"))
    assert got is None and info["error"].startswith("unreadable")


# ---------------------------------------------------------------- the resume
def test_an_approved_operator_round_opens_the_pr_without_a_model_turn(monkeypatch, tmp_path):
    calls = _harness(monkeypatch, verdicts=[("approve", [])])
    trace = _trace(tmp_path)
    built = tmp_path / "nb_8_built.ipynb"
    before = built.read_bytes()
    op = _payload(tmp_path, OP)
    got = _resume(_args(tmp_path, trace, op))
    assert got["verdict"] == "pr-created" and calls["pr"] == 1
    assert calls["sk"] == [] and got["calls"] == []          # no model turn was paid
    assert calls["kernels"] == 1 and calls["executed"] == [[1, 3]]   # whole notebook
    assert "".join(_cells(built)[1]["source"]) == OP_CODE
    # the verifier judged the operator's answer to the carried findings
    assert calls["verify"] == [{"round": "operator", "findings": FINDINGS,
                                "addressed": OP["addressed"], "contested": []}]
    entry, = got["operator_revisions"]
    assert entry["result"] == "applied" and entry["cells"] == [1]
    assert entry["sha256"] == hashlib.sha256(op.read_bytes()).hexdigest()
    assert entry["exec"] == "built-executed-ok"
    assert Path(entry["draft_backup"]).read_bytes() == before   # the rejected draft is kept
    assert got["revised_from"]["mode"] == "operator"
    assert got["revisions"] == []


@pytest.mark.parametrize("cells", [
    [{"idx": 9, "cell_type": "code", "source": "y = 1"}],            # no such cell
    [{"idx": 0, "cell_type": "code", "source": "y = 1"}],            # cell 0 is markdown
    [{"idx": 1, "cell_type": "code", "source": OP_CODE},             # one applies, one not
     {"idx": 9, "cell_type": "code", "source": "y = 1"}],
])
def test_an_unapplicable_payload_changes_nothing_and_keeps_the_judgment(monkeypatch, tmp_path,
                                                                        cells):
    calls = _harness(monkeypatch, verdicts=[])
    trace = _trace(tmp_path)
    built = tmp_path / "nb_8_built.ipynb"
    before = built.read_bytes()
    got = _resume(_args(tmp_path, trace, _payload(tmp_path, {"cells": cells})))
    assert got["verdict"] == "refused-operator-cells-unapplicable"
    assert built.read_bytes() == before                      # nothing half-applied
    assert got["verify"]["findings"] == FINDINGS             # still resumable
    assert calls["kernels"] == 0 and calls["verify"] == [] and calls["pr"] == 0
    assert got["operator_revisions"][-1]["result"] == "refused-unapplicable"


def test_an_unreadable_payload_is_refused_before_any_claim_read(monkeypatch, tmp_path):
    calls = _harness(monkeypatch, verdicts=[])
    got = _resume(_args(tmp_path, _trace(tmp_path), _payload(tmp_path, {"cells": []})))
    assert got["verdict"] == "refused-operator-cells-unreadable:no cells"
    assert calls["claim"] == 0 and calls["issue"] == 0 and calls["kernels"] == 0
    assert got["operator_revisions"][0]["result"] == "refused-unreadable"


def test_a_reject_after_the_operator_round_takes_the_model_rounds(monkeypatch, tmp_path):
    new = [{"cell": 1, "severity": "major", "detail": "trois chiffres ne suffisent pas"}]
    calls = _harness(monkeypatch, verdicts=[("reject", new), ("approve", [])],
                     responses=[REVISION])
    got = _resume(_args(tmp_path, _trace(tmp_path), _payload(tmp_path, OP)))
    assert got["verdict"] == "pr-created"
    assert [c["stage"] for c in calls["sk"]] == ["6-revise+0"]
    assert "trois chiffres ne suffisent pas" in calls["sk"][0]["prompt"]
    assert [p["round"] for p in calls["verify"]] == ["operator", 0]
    assert calls["verify"][1]["findings"] == new
    assert len(got["revisions"]) == 1 and got["operator_revisions"][0]["result"] == "applied"


def test_a_zero_round_operator_resume_spends_no_coder_turn_on_a_reject(monkeypatch, tmp_path):
    """revise_rounds 0 is the operator-answered mode the CLI admits with --operator-cells
    (04/12): the operator answered the carried findings, the verifier alone judges, and a
    reject is NOT attacked by the coder — the trace stays resumable with a corrected
    payload. Measured need (o160b, 03/12): the CLI floor of 1 spent two coder turns
    (~100k prompt tokens) after an operator verdict and left the notebook worse than the
    operator state it started from."""
    new = [{"cell": 1, "severity": "major", "detail": "toujours trois chiffres"}]
    calls = _harness(monkeypatch, verdicts=[("reject", new)])
    got = _resume(_args(tmp_path, _trace(tmp_path), _payload(tmp_path, OP),
                        revise_rounds=0))
    assert got["verdict"] == "verify-reject"
    # zero rounds never enter the loop: no coder turn was paid and the trace carries no
    # `revisions` list at all (every reader already goes through .get(...) or [])
    assert calls["sk"] == [] and not got.get("revisions")
    assert [p["round"] for p in calls["verify"]] == ["operator"]
    entry, = got["operator_revisions"]
    assert entry["result"] == "applied" and entry["exec"] == "built-executed-ok"
    # still resumable: the carried judgment is the operator round's own reject
    assert got["verify"]["findings"] == new


def test_a_failed_execution_after_the_operator_round_is_seeded_into_the_loop(monkeypatch,
                                                                             tmp_path):
    calls = _harness(monkeypatch, fail_cells=(1,), real_loop=False)
    got = _resume(_args(tmp_path, _trace(tmp_path), _payload(tmp_path, OP)))
    assert calls["loop_entry"] == "verify-reject"
    assert got["verify"]["source"] == "execution" and got["verify"]["verdict"] == "exec-reject"
    assert got["exec_repair"]["seeded"] == 1                 # this execution's, not a carried one
    assert got["operator_revisions"][0]["exec"] == "built-execution-failed"
    assert calls["verify"] == []                             # nothing for the verifier yet


def _failed_build_trace(tmp_path: Path) -> Path:
    """The #29143 shape: the trace ends on built-execution-failed, the build on disk
    carries the error output of cell 1."""
    trace = _trace(tmp_path, verdict="built-execution-failed",
                   execution=[{"cell": 1, "ok": False, "status": "error"},
                              {"cell": 3, "ok": True}])
    built = tmp_path / "nb_8_built.ipynb"
    nb = json.loads(built.read_text(encoding="utf-8"))
    nb["cells"][1]["outputs"] = [{"output_type": "error", "ename": "OverflowError",
                                  "evalue": "math range error", "traceback": ["Overflow"]}]
    built.write_text(json.dumps(nb), encoding="utf-8")
    return trace


def test_an_operator_fix_of_a_failed_execution_answers_its_findings(monkeypatch, tmp_path):
    calls = _harness(monkeypatch, verdicts=[("approve", [])])
    got = _resume(_args(tmp_path, _failed_build_trace(tmp_path), _payload(tmp_path, OP)))
    assert got["verdict"] == "pr-created" and calls["sk"] == []
    prior, = calls["verify"]
    assert prior["round"] == "operator"
    assert [f["cell"] for f in prior["findings"]] == [1]        # the execution's findings
    assert "math range error" in json.dumps(prior["findings"], ensure_ascii=False)


def test_the_carried_repair_state_never_relabels_the_operator_round(monkeypatch, tmp_path):
    """The carried exec-reject must not survive the operator round: the loop's exhaustion
    restore would read its source and turn a gates failure of THIS build back into the old
    built-execution-failed."""
    calls = _harness(monkeypatch, gates=({"gate": "kernelspec", "ok": False,
                                          "detail": {"built": "x"}},))
    got = _resume(_args(tmp_path, _failed_build_trace(tmp_path), _payload(tmp_path, OP)))
    assert got["verdict"] == "gates-failed:kernelspec"
    assert "verify" not in got and "exec_repair" not in got
    assert calls["sk"] == [] and calls["verify"] == [] and calls["pr"] == 0


def test_a_markdown_only_payload_keeps_the_paid_outputs(monkeypatch, tmp_path):
    calls = _harness(monkeypatch, verdicts=[("approve", [])])
    trace = _trace(tmp_path, execution=[{"cell": 1, "ok": True}, {"cell": 3, "ok": True}])
    md = {"cells": [{"idx": 2, "cell_type": "markdown", "source": "Synthèse chiffrée."}]}
    got = _resume(_args(tmp_path, trace, _payload(tmp_path, md)))
    assert got["verdict"] == "pr-created" and calls["kernels"] == 0
    assert got["operator_revisions"][0]["exec"] == "kept-markdown-only"
    assert _cells(tmp_path / "nb_8_built.ipynb")[1]["outputs"]     # kept, not redrawn


def test_a_markdown_only_payload_without_a_sound_record_is_executed(monkeypatch, tmp_path):
    calls = _harness(monkeypatch, verdicts=[("approve", [])])
    md = {"cells": [{"idx": 2, "cell_type": "markdown", "source": "Synthèse chiffrée."}]}
    got = _resume(_args(tmp_path, _trace(tmp_path), _payload(tmp_path, md)))
    assert got["verdict"] == "pr-created" and calls["kernels"] == 1


def test_a_dead_kernel_keeps_the_carried_judgment(monkeypatch, tmp_path):
    calls = _harness(monkeypatch, kernel_ok=False)
    got = _resume(_args(tmp_path, _trace(tmp_path), _payload(tmp_path, OP)))
    assert got["verdict"] == "kernel-start-failed" and calls["pr"] == 0
    assert got["verify"]["findings"] == FINDINGS and calls["verify"] == []


def test_a_second_operator_round_chains_on_the_carried_record(monkeypatch, tmp_path):
    _harness(monkeypatch, verdicts=[("approve", [])])
    first = {"path": "o1.json", "sha256": "a" * 64, "cells": [3], "result": "applied"}
    got = _resume(_args(tmp_path, _trace(tmp_path, operator_revisions=[first]),
                        _payload(tmp_path, OP)))
    assert [o["result"] for o in got["operator_revisions"]] == ["applied", "applied"]
    assert got["operator_revisions"][1]["draft_backup"].endswith("nb_8_built.op1.ipynb")
    assert "operator_revisions" in D._REVISE_CARRY


# ---------------------------------------------------------------- disclosure
def test_the_pr_body_names_the_applied_operator_cells_only():
    lines = D.operator_revision_pr_lines([
        {"result": "applied", "cells": [12, 17], "sha256": "0123456789abcdef" + "f" * 48,
         "note": "testées 11/11"},
        {"result": "refused-unapplicable", "cells": [99], "sha256": "b" * 64},
        "garbage",
    ])
    assert lines.count("Révision opérateur") == 1
    assert "12, 17" in lines and "`0123456789abcdef`" in lines and "testées 11/11" in lines
    assert "99" not in lines
    assert D.operator_revision_pr_lines(None) == ""


# ---------------------------------------------------------------- CLI + scheduler
def test_cli_refuses_operator_cells_without_a_revise_from(monkeypatch, capsys):
    monkeypatch.setattr(sys, "argv", ["nb_coder_driver.py", "--issue", "1", "--notebook",
                                      "S/N.ipynb", "--repo", "D:/repo", "--max-stage", "4",
                                      "--operator-cells", "op.json"])
    with pytest.raises(SystemExit) as e:
        D.main()
    assert e.value.code == 2
    assert "--revise-from resume only" in capsys.readouterr().err


def test_cli_admits_zero_revise_rounds_when_operator_cells_carry_the_answer(monkeypatch,
                                                                             tmp_path):
    """The positive half of the guard test_nb_coder_revise.py pins: 0 without operator
    cells is still refused there; 0 WITH them reaches the resume unchanged."""
    seen = {}

    async def fake_rev(args, rec):
        seen["revise_rounds"] = args.revise_rounds
        rec["verdict"] = "verify-reject"
        return rec

    monkeypatch.setattr(D, "run_revision", fake_rev)
    monkeypatch.setattr(D, "_preflight", lambda ap, args: None)
    monkeypatch.setattr(D, "engine_tokens", lambda: {})
    monkeypatch.setattr(sys, "argv", ["nb_coder_driver.py", "--issue", "1", "--notebook",
                                      "S/N.ipynb", "--repo", "D:/repo", "--max-stage", "4",
                                      "--out-dir", str(tmp_path), "--revise-from", "t.json",
                                      "--operator-cells", "op.json",
                                      "--revise-rounds", "0"])
    D.main()
    assert seen["revise_rounds"] == 0


def test_scheduler_forwards_operator_cells_with_revise_from(tmp_path):
    import test_nb_coder_scheduler as TS
    op = _payload(tmp_path, OP)
    sched = TS.make_sched(tmp_path, [{"issue": 44, "notebook": "A/D.ipynb", "max_stage": 5,
                                      "revise_from": "D:/t/issue-44.json",
                                      "operator_cells": str(op)}])
    cmd = sched.driver_command(sched.items_by_key["#44:A/D.ipynb"])
    i = cmd.index("--operator-cells")
    assert cmd[i + 1] == str(op) and "--revise-from" in cmd


@pytest.mark.parametrize("item, needle", [
    ({"operator_cells": "OP"}, "revise_from resume only"),
    ({"revise_from": "D:/t/issue-44.json", "operator_cells": "ABSENT"},
     "operator_cells file not found"),
    ({"revise_from": "D:/t/issue-44.json", "revise_rounds": 0},
     "revise_rounds 0 needs operator_cells"),
    ({"intention": "x" * 2001}, "intention is 2001 chars"),
])
def test_scheduler_refuses_a_misused_operator_field_or_a_long_intention(tmp_path, item, needle):
    import test_nb_coder_scheduler as TS
    op = _payload(tmp_path, OP)
    item = {k: (str(op) if v == "OP" else str(tmp_path / "absent.json") if v == "ABSENT" else v)
            for k, v in item.items()}
    q = TS.write_queue(tmp_path, [{"issue": 44, "notebook": "A/D.ipynb", **item}])
    with pytest.raises(TS.S.QueueError, match=needle):
        TS.S.load_queue(q)


def test_scheduler_accepts_an_intention_at_the_bound(tmp_path):
    import test_nb_coder_scheduler as TS
    q = TS.write_queue(tmp_path, [{"issue": 44, "notebook": "A/D.ipynb",
                                   "intention": "x" * TS.S.INTENTION_MAX_CHARS}])
    items, _ = TS.S.load_queue(q)
    assert len(items) == 1


def test_scheduler_accepts_and_forwards_a_zero_round_operator_resume(tmp_path):
    """0 WITH operator_cells is the operator-answered mode: the queue accepts it and the
    driver command carries it verbatim (a dropped or defaulted 0 would silently re-open
    the coder rounds this mode exists to avoid)."""
    import test_nb_coder_scheduler as TS
    op = _payload(tmp_path, OP)
    sched = TS.make_sched(tmp_path, [{"issue": 44, "notebook": "A/D.ipynb", "max_stage": 5,
                                      "revise_from": "D:/t/issue-44.json",
                                      "operator_cells": str(op), "revise_rounds": 0}])
    item = sched.items_by_key["#44:A/D.ipynb"]
    assert item["revise_rounds"] == 0
    cmd = sched.driver_command(item)
    i = cmd.index("--revise-rounds")
    assert cmd[i + 1] == 0 or cmd[i + 1] == "0"
