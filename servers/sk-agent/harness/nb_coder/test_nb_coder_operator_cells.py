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
model rounds.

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
        # (verdict, findings) or (verdict, findings, contests): the third is the
        # verifier's arbitration of the contested claims (rx#5098), None when it gave none
        call = verdicts[len(calls["verify"])]
        verdict, findings = call[0], call[1]
        calls["verify"].append(prior)
        rec["verify"] = {"verdict": verdict, "findings": findings,
                         "contests": call[2] if len(call) > 2 else None}
        rec["verdict"] = {"approve": "verify-approved", "reject": "verify-reject",
                          "error": "verify-error"}[verdict]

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
    # Review F3 (myia-po-2024): a claim whose `cell` is not an integer used to be dropped
    # SILENTLY -- neither claimed nor unruled -- and the coder round it was meant to avoid
    # was paid. The file fails loud everywhere else; the claims are held to the same rule.
    ({"cells": [{"idx": 1, "cell_type": "code", "source": "x"}],
      "contested": [{"cell": "1", "why": "w"}]}, "cell must be a non-negative integer"),
    ({"cells": [{"idx": 1, "cell_type": "code", "source": "x"}],
      "addressed": ["x"]}, "addressed #0 is not an object"),
    ({"cells": [{"idx": 1, "cell_type": "code", "source": "x"}], "note": 3},
     "note must be a string"),
    ({"cells": [{"idx": 1, "cell_type": "code", "source": "x"}], "known_differences": "SHA-256 en std"},
     "known_differences must be a list"),
    ({"cells": [{"idx": 1, "cell_type": "code", "source": "x"}], "known_differences": ["deux\nlignes"]},
     "known_differences must be a list of one-line strings"),
])
def test_an_invalid_payload_is_refused_with_its_cause(tmp_path, payload, needle):
    got, info = D.load_operator_cells(str(_payload(tmp_path, payload)))
    assert got is None and needle in info["error"]


def test_a_missing_payload_is_refused(tmp_path):
    got, info = D.load_operator_cells(str(tmp_path / "absent.json"))
    assert got is None and info["error"].startswith("unreadable")


def test_only_an_applied_payload_adds_to_the_pair_file():
    rec = {"operator_revisions": [
        {"result": "applied", "known_differences": ["a", " b "]}, {"result": "applied", "known_differences": ["b"]},
        {"result": "refused-unapplicable", "known_differences": ["c"]}, {"result": "applied"}]}
    assert D.operator_known_differences(rec) == ["a", "b"] and D.operator_known_differences({}) == []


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


# ---------------------------------------------------------------- roo-extensions #5114 (04/12)
def test_an_operator_resume_defaults_to_zero_coder_rounds():
    """Ask 3: ms#2070 only ADMITTED an explicit 0. The flag absent, the driver default (2)
    still armed two model rounds on the very cells the operator had just restored (measured
    CoursIA#30168, batch o157: the builder rewrote them). An operator payload now takes 0
    by default, a declared budget always wins, any other run keeps 2."""
    opt, = [a for a in D.build_parser()._actions if "--revise-rounds" in a.option_strings]
    assert opt.default is None                        # a sentinel, resolved per run
    assert D.default_revise_rounds(SimpleNamespace(revise_rounds=None,
                                                   operator_cells="op.json")) == 0
    assert D.default_revise_rounds(SimpleNamespace(revise_rounds=None,
                                                   operator_cells=None)) == 2
    assert D.default_revise_rounds(SimpleNamespace(revise_rounds=1,
                                                   operator_cells="op.json")) == 1
    assert D.default_revise_rounds(SimpleNamespace(revise_rounds=0, operator_cells=None)) == 0


def test_a_reject_after_the_operator_round_takes_no_model_round_unless_asked(monkeypatch,
                                                                              tmp_path):
    """The queue line of a hand-over names no budget: the operator's cells are executed,
    gated and judged, and a reject surfaces as verify-reject -- the builder is never asked."""
    new = [{"cell": 1, "severity": "major", "detail": "trois chiffres ne suffisent pas"}]
    calls = _harness(monkeypatch, verdicts=[("reject", new)], responses=[REVISION])
    args = _args(tmp_path, _trace(tmp_path), _payload(tmp_path, OP), revise_rounds=None)
    args.revise_rounds = D.default_revise_rounds(args)   # what main() does with the flag absent
    assert args.revise_rounds == 0
    got = _resume(args)
    assert got["verdict"] == "verify-reject"
    assert calls["sk"] == [] and not got.get("revisions")   # no model turn was paid
    assert [p["round"] for p in calls["verify"]] == ["operator"]
    assert calls["pr"] == 0


def test_an_operator_contest_nobody_arbitrated_buys_no_coder_round(monkeypatch, tmp_path):
    """Asks 2-3: the operator CONTESTED a finding (a cell the gate cannot let exist), the
    verifier judged again and ruled on NONE of it. Before: the claim rode one prompt and
    left no trace, and the coder round ran regardless -- the builder re-arguing what the
    operator, who runs the grain, had already answered. The claims and the (absent) ruling
    are written in the trace, and the round is refused with a named state."""
    new = [{"cell": 1, "severity": "major",
            "detail": "placer l'attestation dans une nouvelle cellule finale distincte"}]
    calls = _harness(monkeypatch, verdicts=[("reject", new, [])], responses=[REVISION])
    payload = OP | {"contested": [{"cell": 1, "why": "le gate impose le nombre de cellules"}]}
    got = _resume(_args(tmp_path, _trace(tmp_path), _payload(tmp_path, payload), revise_rounds=2))
    assert got["verdict"] == "verify-reject" and got["state"] == D.NEEDS_OPERATOR_STATE
    block = got["needs_operator"]
    assert block["reason"] == "operator-contest-unarbitrated"
    assert block["cells"] == [1] and block["contested"] == payload["contested"]
    assert block["contests"] == [] and [f["cell"] for f in block["standing"]] == [1]
    assert Path(block["trace"]).name == "issue-8.json" and block["operator_cells"]
    entry, = got["operator_revisions"]
    assert entry["contested"] == payload["contested"] and entry["addressed"] == OP["addressed"]
    assert entry["contest_ruling"] == {"claimed": [1], "ruled": [], "rulings": [],
                                       "unruled": [1]}
    assert calls["sk"] == [] and not got.get("revisions")       # the builder was never asked
    assert calls["verify"] == [{"round": "operator", "findings": FINDINGS,
                                "addressed": OP["addressed"], "contested": payload["contested"]}]


def test_an_arbitrated_operator_contest_lets_the_declared_rounds_run(monkeypatch, tmp_path):
    """The verifier RULED on the operator's claim (rx#5098 `contests`): the round it was
    denied above is the operator's declared choice again, and the ruling stays in the trace."""
    new = [{"cell": 1, "severity": "major", "detail": "en pied de la dernière cellule"}]
    ruling = [{"cell": 1, "ruling": "rejected", "detail": "un placement exécutable existe"}]
    calls = _harness(monkeypatch, verdicts=[("reject", new, ruling), ("approve", [])],
                     responses=[REVISION])
    payload = OP | {"contested": [{"cell": 1, "why": "w"}]}
    got = _resume(_args(tmp_path, _trace(tmp_path), _payload(tmp_path, payload), revise_rounds=2))
    assert got["verdict"] == "pr-created" and got.get("needs_operator") is None
    entry, = got["operator_revisions"]
    assert entry["contest_ruling"]["ruled"] == [1] and entry["contest_ruling"]["rulings"] == ruling
    assert entry["contest_ruling"]["unruled"] == []              # every claim was ruled
    assert [c["stage"] for c in calls["sk"]] == ["6-revise+0"]


def test_a_partially_arbitrated_contest_still_buys_no_coder_round(monkeypatch, tmp_path):
    """Review F1 (myia-po-2024): the trigger is `unruled` NON-EMPTY -- ONE contested cell is
    enough -- while the docstring and INVOCATION.md said "none". The code is kept (a partly
    arbitrated contest must not buy a coder round: the builder would re-argue a cell the
    verifier already settled) and the texts now say "at least one". The two tests above
    cover the extremes (all / none); the divergence lived in the partial case."""
    new = [{"cell": 3, "severity": "major", "detail": "cellule 3 contestée"},
           {"cell": 9, "severity": "major", "detail": "un majeur hors du jeu contesté"}]
    ruling = [{"cell": 1, "ruling": "upheld", "detail": "cellule 1 arbitrée"}]
    calls = _harness(monkeypatch, verdicts=[("reject", new, ruling)], responses=[REVISION])
    payload = OP | {"contested": [{"cell": 1, "why": "w1"}, {"cell": 3, "why": "w3"}]}
    got = _resume(_args(tmp_path, _trace(tmp_path), _payload(tmp_path, payload), revise_rounds=2))
    assert got["verdict"] == "verify-reject" and got["state"] == D.NEEDS_OPERATOR_STATE
    block = got["needs_operator"]
    assert block["reason"] == "operator-contest-unarbitrated" and block["cells"] == [3]
    # Review F2: `standing` promotes the findings on the cells still owed an answer, not
    # every major of the draft -- and the full list travels beside it, so nothing is lost.
    assert [f["cell"] for f in block["standing"]] == [3]
    assert [f["cell"] for f in block["findings"]] == [3, 9]
    assert block["contests"] == ruling and block["contested"] == payload["contested"]
    assert "`--revise-rounds N` explicite ne le paierait pas" in block["advice"]
    entry, = got["operator_revisions"]
    assert entry["contest_ruling"]["claimed"] == [1, 3]
    assert entry["contest_ruling"]["ruled"] == [1]      # cell 1 WAS arbitrated
    assert entry["contest_ruling"]["unruled"] == [3]    # cell 3 was NOT: enough to hand over
    assert calls["sk"] == [] and not got.get("revisions")   # the builder was never asked


def test_a_crashed_verifier_is_not_a_ruling(monkeypatch, tmp_path):
    """Review R2 (myia-po-2024): `startswith("verify-")` also matched `verify-error`, which
    the driver itself posts as NOT a verdict (the verifier crashed on an instrument
    failure). The trace then carried `unruled: [1]`, claiming the verifier had arbitrated
    none of the claims while it had judged nothing at all -- a durable annotation the next
    resume would read. A crash leaves the contest unarbitrated and says so by saying
    nothing: no hand-over, no `unruled`."""
    new = [{"cell": 1, "severity": "major", "detail": "jamais atteint"}]
    calls = _harness(monkeypatch, verdicts=[("error", new)], responses=[REVISION])
    payload = OP | {"contested": [{"cell": 1, "why": "w"}]}
    got = _resume(_args(tmp_path, _trace(tmp_path), _payload(tmp_path, payload), revise_rounds=2))
    assert got["verdict"] == "verify-error" and got.get("needs_operator") is None
    entry, = got["operator_revisions"]
    assert "unruled" not in entry["contest_ruling"]
    assert entry["contest_ruling"]["claimed"] == [1]
    assert entry["contest_ruling"]["ruled"] == [] and entry["contest_ruling"]["rulings"] == []
    assert calls["sk"] == [] and calls["pr"] == 0


def test_the_round_budget_never_reads_the_none_sentinel():
    """Review F4 (myia-po-2024): `--revise-rounds` defaults to None and `main()` resolves
    it per run. A caller that builds `args` in process and skips `main()` would have read
    `None > 0` -- a TypeError where the file wants a clear refusal. The guards now read an
    int: the sentinel resolves exactly as `main()` does, an ABSENT attribute still means
    that no budget was asked for."""
    assert D.revise_rounds_of(SimpleNamespace(revise_rounds=None,
                                               operator_cells=None)) == 2
    assert D.revise_rounds_of(SimpleNamespace(revise_rounds=None,
                                               operator_cells="op.json")) == 0
    assert D.revise_rounds_of(SimpleNamespace(revise_rounds=3, operator_cells="op.json")) == 3
    assert D.revise_rounds_of(SimpleNamespace(revise_rounds=0)) == 0
    assert D.revise_rounds_of(SimpleNamespace()) == 0


def test_scheduler_forwards_zero_rounds_to_an_operator_line_without_a_budget(tmp_path):
    """The scheduler wrote its own default (2) on every driver command line, so a line
    copied from a hand-over that named no budget armed two coder rounds on the operator's
    cells -- the driver's new default never saw the light. An operator line now forwards 0,
    a declared budget still wins, a plain model resume keeps the scheduler's value."""
    import test_nb_coder_scheduler as TS
    op = _payload(tmp_path, OP)
    sched = TS.make_sched(tmp_path, [
        {"issue": 44, "notebook": "A/D.ipynb", "max_stage": 4, "revise_from": "D:/t/44.json",
         "operator_cells": str(op)},
        {"issue": 45, "notebook": "A/D.ipynb", "max_stage": 4, "revise_from": "D:/t/45.json",
         "operator_cells": str(op), "revise_rounds": 1},
        {"issue": 46, "notebook": "A/D.ipynb", "max_stage": 4, "revise_from": "D:/t/46.json"},
    ])

    def rounds(issue):
        cmd = sched.driver_command(sched.items_by_key[f"#{issue}:A/D.ipynb"])
        return int(cmd[cmd.index("--revise-rounds") + 1])
    assert (rounds(44), rounds(45), rounds(46)) == (0, 1, 2)
    # the pure rule: a scheduler without a default OMITS the flag rather than inventing one
    assert TS.S.grain_revise_rounds({"revise_from": "x"}, None) is None
    assert TS.S.grain_revise_rounds({"revise_from": "x", "operator_cells": "o"}, None) == 0


def test_a_zero_budget_resume_without_an_operator_payload_is_refused_at_load(tmp_path):
    """The driver's own refusal (ms#2070), raised at load instead of burning a spawn."""
    import test_nb_coder_scheduler as TS
    op = _payload(tmp_path, OP)
    bad = TS.write_queue(tmp_path, [{"issue": 44, "notebook": "A/D.ipynb", "max_stage": 4,
                                     "revise_from": "D:/t/issue-44.json", "revise_rounds": 0}])
    with pytest.raises(TS.S.QueueError, match="needs operator_cells"):
        TS.S.load_queue(bad)
    ok = TS.write_queue(tmp_path, [{"issue": 44, "notebook": "A/D.ipynb", "max_stage": 4,
                                    "revise_from": "D:/t/issue-44.json", "revise_rounds": 0,
                                    "operator_cells": str(op)}])
    TS.S.load_queue(ok)                  # the operator pass's zero is admitted, as on the CLI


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


def test_cli_refuses_zero_revise_rounds_without_operator_cells(monkeypatch, capsys):
    # the guard survives for a model-only resume: a reject with nothing to answer it
    # would buy zero rounds and call it a revision.
    monkeypatch.setattr(sys, "argv", ["nb_coder_driver.py", "--issue", "1", "--notebook",
                                      "S/N.ipynb", "--repo", "D:/repo", "--max-stage", "4",
                                      "--revise-from", "trace.json", "--revise-rounds", "0"])
    with pytest.raises(SystemExit) as e:
        D.main()
    assert e.value.code == 2
    assert "unless --operator-cells" in capsys.readouterr().err


def test_cli_accepts_zero_revise_rounds_with_operator_cells(monkeypatch, capsys, tmp_path):
    # 03/12 (#30168): a mechanical payload IS the repair; no model round may rewrite it.
    # Reaching the trace check proves the argument guard let this launch through.
    (tmp_path / "out").mkdir()
    monkeypatch.setattr(D, "_preflight", lambda ap, args: None)
    monkeypatch.setattr(sys, "argv", [
        "nb_coder_driver.py", "--issue", "1", "--notebook", "S/N.ipynb",
        "--repo", str(tmp_path), "--out-dir", str(tmp_path / "out"), "--max-stage", "4",
        "--revise-from", str(tmp_path / "missing.json"), "--revise-rounds", "0",
        "--operator-cells", str(tmp_path / "op.json")])
    D.main()
    err = capsys.readouterr().err
    assert "revise-rounds" not in err
    rec = json.loads((tmp_path / "out" / "issue-1.json").read_text(encoding="utf-8"))
    assert rec["verdict"].startswith("refused-revise-trace-missing")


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
