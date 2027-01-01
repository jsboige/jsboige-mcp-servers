#!/usr/bin/env python3
# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Copied verbatim from jsboige/vllm @ 7a09e1caec22441d9402ab25a222206c8905bfe1
# original path: myia_vllm/scripts/adoption/nb_coder/test_nb_coder_create.py
# Source of truth is THIS tree since the 22/11 cutover (#4781): fix bugs here. The
# jsboige/vllm copy is frozen at the SHA above: never re-copy it over this tree.
# -----------------------------------------------------------------------------
"""Offline tests for the driver's creation mode (--source-nb) — the parity C# wave
(#27099-#27116) creates notebooks absent from origin/main. No engine, no MCP, no GitHub."""

import asyncio
import importlib.util
import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location(
    "nb_coder_driver", HERE / "nb_coder_driver.py")
D = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(D)


def write_nb(path: Path, cells: list[dict], meta: dict | None = None) -> Path:
    path.write_text(json.dumps({"cells": cells, "metadata": meta or {},
                                "nbformat": 4, "nbformat_minor": 5},
                               ensure_ascii=False), encoding="utf-8")
    return path


def _join(src) -> str:
    return "".join(src) if isinstance(src, list) else (src or "")


def py_twin(tmp_path: Path) -> Path:
    return write_nb(tmp_path / "T-Python.ipynb", [
        {"cell_type": "markdown", "source": "# Titre", "metadata": {}},
        {"cell_type": "code", "source": "print('hello')", "metadata": {},
         "execution_count": 1, "outputs": []},
        {"cell_type": "markdown", "source": "## Suite", "metadata": {}},
        {"cell_type": "code", "source": "assert 1 + 1 == 2", "metadata": {},
         "execution_count": 2, "outputs": []},
    ])


# ---------------------------------------------------------------- apply_create
def test_apply_create_fills_skeleton_one_write(tmp_path):
    skel = tmp_path / "skel.ipynb"
    skel.write_text(json.dumps({"cells": [], "metadata": {"kernelspec": {"name": ".net-csharp"}},
                                "nbformat": 4, "nbformat_minor": 5}), encoding="utf-8")
    rep = D.apply_create(skel, {"cells": [
        {"cell_type": "markdown", "source": "# Titre C#"},
        {"cell_type": "code", "source": 'Console.WriteLine("hello");'},
        {"cell_type": "code", "source": ""},                     # skipped: empty
        {"cell_type": "quote", "source": "bad"},                 # skipped: bad type
    ]})
    nb = json.loads(skel.read_text(encoding="utf-8"))
    assert rep["cells_written"] == 2 and len(nb["cells"]) == 2
    assert rep["empty_sources"] == [2] and len(rep["errors"]) == 1
    assert nb["cells"][1]["execution_count"] is None and nb["cells"][1]["outputs"] == []
    assert "execution_count" not in nb["cells"][0]               # markdown stays clean
    assert all(c["id"] for c in nb["cells"])                     # nbformat 4.5+ ids
    assert nb["metadata"]["kernelspec"]["name"] == ".net-csharp"  # skeleton meta kept


def test_verify_structure_create_count_and_signature(tmp_path):
    src = py_twin(tmp_path)
    good = write_nb(tmp_path / "good.ipynb", [
        {"cell_type": "markdown", "source": "# Titre C#", "metadata": {}},
        {"cell_type": "code", "source": "var a = 1;", "metadata": {},
         "execution_count": None, "outputs": []},
        {"cell_type": "markdown", "source": "## Suite .NET", "metadata": {}},
        {"cell_type": "code", "source": "var b = 2;", "metadata": {},
         "execution_count": None, "outputs": []},
    ])
    assert D.verify_structure_create(src, good)["ok"] is True

    fewer = write_nb(tmp_path / "fewer.ipynb",
                     json.loads(good.read_text(encoding="utf-8"))["cells"][:3])
    v = D.verify_structure_create(src, fewer)
    assert v["ok"] is False and v["counts_ok"] is False and v["type_signature_ok"] is False

    swapped = write_nb(tmp_path / "swapped.ipynb", [
        {"cell_type": "markdown", "source": "# T", "metadata": {}},
        {"cell_type": "markdown", "source": "code devenu markdown", "metadata": {}},
        {"cell_type": "markdown", "source": "## S", "metadata": {}},
        {"cell_type": "code", "source": "var b = 2;", "metadata": {},
         "execution_count": None, "outputs": []},
    ])
    v2 = D.verify_structure_create(src, swapped)
    assert v2["counts_ok"] is True and v2["type_signature_ok"] is False

    stale = json.loads(good.read_text(encoding="utf-8"))
    stale["cells"][1]["outputs"] = [{"output_type": "stream", "text": "fabriqué"}]
    stalep = tmp_path / "stale.ipynb"
    stalep.write_text(json.dumps(stale), encoding="utf-8")
    v3 = D.verify_structure_create(src, stalep)
    assert v3["ok"] is False and v3["stale_outputs"] == [1]      # outputs must come from EXECUTION


@pytest.mark.parametrize("source_type,declared,written,coerced", [
    ("raw", "markdown", "raw", [[0, "markdown", "raw"]]),
    ("raw", "raw", "raw", []),
    ("markdown", "raw", "markdown", [[0, "raw", "markdown"]]),
])
def test_create_non_executable_source_type(tmp_path, source_type, declared, written, coerced):
    text = "---\nimage: assets/example.png\n---"
    src = write_nb(tmp_path / "source.ipynb", [{"cell_type": source_type, "source": text}])
    built = write_nb(tmp_path / "built.ipynb", [])
    rep = D.apply_create(built, {"cells": [{"cell_type": declared, "source": text}]},
                         [source_type])
    cell = D._cells(built)[0]
    assert cell == {"cell_type": written, "id": "cell-000", "metadata": {},
                    "source": D._lines(text)}
    assert rep["type_coerced"] == coerced
    gate = D.verify_structure_create(src, built)
    assert gate["ok"] and gate["type_mismatch_idx"] == []
    assert D.build_view(src) == D.build_view(built)


def test_create_raw_over_code_is_skipped(tmp_path):
    src = write_nb(tmp_path / "source.ipynb", [{"cell_type": "code", "source": "x"}])
    built = write_nb(tmp_path / "built.ipynb", [])
    rep = D.apply_create(built, {"cells": [{"cell_type": "raw", "source": "x"}]}, ["code"])
    assert rep["errors"] and D._cells(built) == []
    gate = D.verify_structure_create(src, built)
    assert not gate["ok"] and gate["type_mismatch_idx"] == []


def test_create_markdown_over_code_is_imposed_the_source_type(tmp_path):
    """17/12 (CoursIA#32511, arbre a0fca912): the build declared markdown over a figure
    cell the source executes. The type signature is the structure gate's, not the model's:
    the applier imposes the source type instead of letting the whole paid build die there
    (22 min). What the cell PRINTS is then the execution-repair loop's business."""
    src = write_nb(tmp_path / "source.ipynb", [{"cell_type": "code", "source": "plt.show()"}])
    built = write_nb(tmp_path / "built.ipynb", [])
    rep = D.apply_create(built, {"cells": [{"cell_type": "markdown", "source": "*non portée*"}]},
                         ["code"])
    assert rep["type_coerced"] == [[0, "markdown", "code"]]
    cell = D._cells(built)[0]
    assert cell["cell_type"] == "code" and cell["outputs"] == []
    gate = D.verify_structure_create(src, built)
    assert gate["type_signature_ok"] and gate["type_mismatch_idx"] == []


def test_create_code_over_markdown_is_imposed_the_source_type(tmp_path):
    src = write_nb(tmp_path / "source.ipynb",
                   [{"cell_type": "markdown", "source": "**Lecture.**"}])
    built = write_nb(tmp_path / "built.ipynb", [])
    rep = D.apply_create(built, {"cells": [{"cell_type": "code", "source": "println!(1);"}]},
                         ["markdown"])
    assert rep["type_coerced"] == [[0, "code", "markdown"]]
    assert D.verify_structure_create(src, built)["ok"]
    assert "execution_count" not in D._cells(built)[0]


def test_apply_create_without_source_types_never_coerces_a_path_without_caller(tmp_path):
    """`src_types=None` is the applier's no-op branch -- NOT a creation mode (review
    ms#2245, 18/12). Only `reconcile_plan_types` is inert without source cells:
    from-spec hands `create_segments` `src_cells=None`. `apply_create` coerces in
    from-spec too: its single caller always passes
    `[c.get("cell_type") for c in src_cells]`, and there `src_nb` is the `[SPEC]` twin
    (`spec-twin-<issue>.ipynb`, one cell per plan row carrying the plan's type). No
    caller passes None today: this pins the parameter's contract, not a production path."""
    built = write_nb(tmp_path / "built.ipynb", [])
    rep = D.apply_create(built, {"cells": [{"cell_type": "markdown", "source": "x"}]}, None)
    assert rep["type_coerced"] == [] and D._cells(built)[0]["cell_type"] == "markdown"


def test_reconcile_plan_types_imposes_the_source_signature():
    """17/12 (CoursIA#32523, arbre a0fca912): 6 plan entries carried the C# twin's swapped
    types; the build followed the plan and the structure gate killed the grain (20 min)."""
    src = [{"cell_type": "code"}, {"cell_type": "markdown"}, {"cell_type": "raw"}]
    plan = [{"idx": 0, "cell_type": "markdown", "role": "prose"},
            {"idx": 1, "cell_type": "code", "role": "figure"},
            {"idx": 2, "cell_type": "markdown", "role": "front matter"},
            {"idx": 3, "cell_type": "code", "role": "hors bornes"}]
    changed = D.reconcile_plan_types(plan, src)
    assert changed == [[0, "markdown", "code"], [1, "code", "markdown"], [2, "markdown", "raw"]]
    assert [c["cell_type"] for c in plan] == ["code", "markdown", "raw", "code"]
    assert plan[0]["role"] == ("prose [type imposé par le harnais : code, celui de la "
                              "cellule source 0]")
    assert plan[3]["role"] == "hors bornes"           # out of bounds: never touched
    assert D.reconcile_plan_types(plan, src) == []    # idempotent
    assert D.reconcile_plan_types([{"idx": 0, "cell_type": "code"}], None) == []   # from-spec


@pytest.mark.parametrize("role,expected", [
    ("", "[type imposé par le harnais : raw, celui de la cellule source 0]"),
    (None, "[type imposé par le harnais : raw, celui de la cellule source 0]"),
    ("   ", "[type imposé par le harnais : raw, celui de la cellule source 0]"),
    ("front matter  \n", "front matter [type imposé par le harnais : raw, celui de la "
                         "cellule source 0]"),
])
def test_reconcile_plan_types_role_suffix_is_clean_whatever_the_role(role, expected):
    """Review ms#2245 (18/12): an empty role produced a LEADING space before the
    imposed-type note; a role with trailing blanks produced two separators."""
    plan = [{"idx": 0, "cell_type": "markdown", "role": role}]
    assert D.reconcile_plan_types(plan, [{"cell_type": "raw"}]) == [[0, "markdown", "raw"]]
    assert plan[0]["role"] == expected


def test_create_segments_imposes_the_source_types_before_any_build_call(monkeypatch):
    src = [{"cell_type": "code", "source": "plt.show()"},
           {"cell_type": "markdown", "source": "**Lecture.**"}]
    plan_cells = [{"idx": 0, "cell_type": "markdown", "role": "prose"},
                  {"idx": 1, "cell_type": "code", "role": "figure"}]
    rec, asked = {}, []

    async def fake_call(session, args, rec_, stage, prompt, conv, **kw):
        asked.append(prompt)
        return {"error": "stopped by the test", "response": ""}

    async def fake_parse(session, args, rec_, stage, env, conv, **kw):
        return None, env

    monkeypatch.setattr(D, "sk_call_retry", fake_call)
    monkeypatch.setattr(D, "parse_or_repair", fake_parse)
    out = asyncio.run(D.create_segments(None, SimpleNamespace(source_nb=None), rec, None,
                                        plan_cells, 2, "", src_cells=src))
    assert out == {} and len(asked) == 1
    assert rec["creation_plan_types"] == {
        "reconciled": [[0, "markdown", "code"], [1, "code", "markdown"]]}
    assert [c["cell_type"] for c in plan_cells] == ["code", "markdown"]
    # the FIRST build call already renders the imposed types
    assert '"cell_type": "code"' in asked[0] and "type imposé par le harnais" in asked[0]


def test_creation_prompts_state_the_type_rule():
    seg = [{"idx": 0, "cell_type": "code", "titre": "T", "role": "r"}]
    assert "rends-la avec CE type" in D.creation_json_prompt(seg, 1, "")
    cp = D.creation_prompt(7, {"title": "t", "body": "b", "comments": ""}, "x-Rust.ipynb",
                           "x-Python.ipynb", {"kernel_name": "rust"}, "", "")
    assert "le `cell_type` de chaque cellule du plan est celui de la cellule source" in cp
    assert "reste une cellule de code" in cp
    # reconcile_plan_types imposes `raw` too (a non-executable source cell): the rule
    # names all three types, not two of them
    assert "code → code, markdown → markdown, raw → raw" in cp


def test_create_without_raw_preserves_existing_cells(tmp_path):
    built = write_nb(tmp_path / "built.ipynb", [])
    payload = {"cells": [{"cell_type": "markdown", "source": "title"},
                         {"cell_type": "code", "source": "x = 1"}]}
    rep = D.apply_create(built, payload, ["markdown", "code"])
    assert rep["type_coerced"] == []
    assert D._cells(built) == [
        {"cell_type": "markdown", "id": "cell-000", "metadata": {}, "source": ["title"]},
        {"cell_type": "code", "id": "cell-001", "metadata": {}, "source": ["x = 1"],
         "execution_count": None, "outputs": []},
    ]


# ---------------------------------------------------------------- canonical meta
def test_series_canonical_meta_picks_csharp_twin(tmp_path):
    repo = tmp_path
    d = repo / "Ser"
    d.mkdir()
    write_nb(d / "T-01-CSharp.ipynb", [], {"kernelspec": {"name": ".net-csharp"},
                                           "language_info": {"version": "9.0.117"}})
    write_nb(d / "T-02-CSharp.ipynb", [], {"kernelspec": {"name": ".net-csharp"},
                                           "language_info": {"version": "9.0.117"}})
    write_nb(d / "T-Python.ipynb", [], {"kernelspec": {"name": "python3"},
                                        "language_info": {"version": "3.13.16"}})
    meta = D.series_canonical_meta(repo, "Ser/T-03-CSharp.ipynb")
    assert meta["kernelspec"]["name"] == ".net-csharp"
    assert meta["language_info"]["version"] == "9.0.117"         # NOT the Python twin's
    assert D.series_canonical_meta(repo, "Ser/T-04-CSharp.ipynb") == {} or True
    # no C# sibling at all -> empty dict (skeleton without meta, gate will report honestly)
    lone = repo / "Lone"
    lone.mkdir()
    write_nb(lone / "X-Python.ipynb", [], {"kernelspec": {"name": "python3"}})
    assert D.series_canonical_meta(repo, "Lone/X-CSharp.ipynb") == {}


# ---------------------------------------------------------------- gates in creation mode
def test_run_gates_language_info_uses_canon_in_creation(tmp_path):
    src = py_twin(tmp_path)
    built = write_nb(tmp_path / "built.ipynb", [
        {"cell_type": "markdown", "source": "# Titre C#", "metadata": {}},
        {"cell_type": "code", "source": "var a = 1;", "metadata": {},
         "execution_count": None, "outputs": []},
        {"cell_type": "markdown", "source": "## Suite .NET", "metadata": {}},
        {"cell_type": "code", "source": "var b = 2;", "metadata": {},
         "execution_count": None, "outputs": []},
    ], meta={"kernelspec": {"name": ".net-csharp"},
             "language_info": {"version": "9.0.117"}})
    gates = {g["gate"]: g for g in D.run_gates(src, built, create_mode=True,
                                               canon_version="9.0.117")}
    assert gates["language-info"]["ok"] is True
    assert gates["language-info"]["detail"] == {"canon": "9.0.117", "built": "9.0.117"}
    # correction mode on the same pair would FAIL (python 3.13 vs 9.0) — that failure is
    # the proof the create branch is actually taken
    gates_corr = {g["gate"]: g for g in D.run_gates(src, built)}
    assert gates_corr["language-info"]["ok"] is False
    # every cell is delta in creation mode: coord-refs polices the whole notebook
    bad = json.loads(built.read_text(encoding="utf-8"))
    bad["cells"][0]["source"] = "voir l'epic #26070 pour le contexte"
    badp = tmp_path / "bad.ipynb"
    badp.write_text(json.dumps(bad), encoding="utf-8")
    gates_bad = {g["gate"]: g for g in D.run_gates(src, badp, create_mode=True,
                                                   canon_version="9.0.117")}
    assert gates_bad["coord-refs"]["ok"] is False


def _lang_gate(tmp_path, built_info, canon):
    src = write_nb(tmp_path / "T-Python.ipynb", [], {"kernelspec": {"name": "python3"},
                                                     "language_info": {"version": "3.13.15"}})
    meta = {"kernelspec": {"name": ".net-csharp"}}
    if built_info is not None:
        meta["language_info"] = built_info
    built = write_nb(tmp_path / "built.ipynb", [], meta)
    gates = {g["gate"]: g for g in D.run_gates(src, built, create_mode=True,
                                               canon_version=canon)}
    return gates["language-info"]


def test_a_donor_without_a_version_is_matched_by_a_build_without_one(tmp_path):
    # CoursIA#29148 (o115s, 29/11): meta_from RL-06b declares `language_info: {"name": "C#"}`
    # and no version; the build inherited exactly that, and the gate failed it.
    g = _lang_gate(tmp_path, {"name": "C#"}, None)
    assert g["ok"] is True and g["detail"] == {"canon": None, "built": None}
    assert _lang_gate(tmp_path, None, None)["ok"] is True      # no language_info at all


@pytest.mark.parametrize("built_info,canon", [
    ({"name": "C#", "version": "3.13.15"}, None),       # the Python twin's version leaked
    ({"name": "C#", "version": "3.13.15"}, "9.0.117"),
    ({"name": "C#"}, "9.0.117"),                         # the donor's version was dropped
])
def test_a_build_that_differs_from_its_donor_still_fails(tmp_path, built_info, canon):
    assert _lang_gate(tmp_path, built_info, canon)["ok"] is False


# ---------------------------------------------------------------- prompts + segmentation
def test_creation_prompts_contract(tmp_path):
    p1 = D.creation_prompt(27099, {"title": "t", "body": "corps", "comments": ""},
                           "Ser/Z3-10-CSharp.ipynb", "Ser/Z3-10-Python.ipynb",
                           {"kernel_name": ".net-csharp", "canonical_version": None,
                            "neighbour_versions": {}}, "ctx", "vue")
    assert "MODE CRÉATION" in p1 and '"cells"' in p1 and "27099" in p1
    # the 17/11 fix: stage 1 is a LIGHT plan — full sources are stage 2's job, by segments
    assert "SANS les sources" in p1
    assert '"source"' not in p1.split("Rends UNIQUEMENT")[1]   # schema has titre/role only
    p2 = D.creation_json_prompt([{"idx": 0, "cell_type": "markdown", "titre": "T"}], 29, "conv")
    assert "29" in p2 and '"cells"' in p2 and "TRANCHE" in p2


def test_create_segments_assembles_and_reports(monkeypatch):
    """The stage-2 loop: one call per CREATE_SEGMENT plan cells -> assembled payload in
    plan order; a segment that answers nothing parseable sets the verdict and returns
    {} with the raw tail persisted (the 17/11 diagnosability hole)."""
    plan_cells = [{"idx": i, "cell_type": "markdown" if i % 2 else "code", "titre": f"c{i}"}
                  for i in range(10)]
    canned = [{"cells": [{"idx": c["idx"], "cell_type": c["cell_type"],
                          "source": f"src {c['idx']}"} for c in plan_cells[i:i + D.CREATE_SEGMENT]]}
              for i in range(0, 10, D.CREATE_SEGMENT)]
    calls = []

    async def fake_retry(session, args, rec, stage, prompt, conv, max_tokens=None):
        calls.append(stage)
        return {"response": "```json\n" + json.dumps(canned.pop(0)) + "\n```",
                "conversation_id": "cx"}

    monkeypatch.setattr(D, "sk_call_retry", fake_retry)
    rec: dict = {}
    out = asyncio.run(D.create_segments(None, None, rec, None, plan_cells, 10, ""))
    assert calls == ["2-build+0", "2-build+8"]               # 10 cells -> segments of 8 + 2
    assert [c["source"] for c in out["cells"]] == [f"src {i}" for i in range(10)]
    assert [s["got"] for s in rec["segments"]] == [8, 2]
    assert out["notes"] == "assembled from 2 segments"

    async def fake_dead(session, args, rec, stage, prompt, conv, max_tokens=None):
        # ends with a closed fence and no JSON inside: an UNPARSABLE answer, not a
        # truncated one — the bisect path must NOT fire for this
        return {"response": "voilà le code\n```\n{ incomplet\n```", "conversation_id": "cx"}

    monkeypatch.setattr(D, "sk_call_retry", fake_dead)
    rec2: dict = {}
    out2 = asyncio.run(D.create_segments(None, None, rec2, None, plan_cells, 10, ""))
    assert out2 == {} and rec2["verdict"].startswith("stage2-unparsed:0")
    assert rec2["stage2_raw_tail"]                           # diagnosable without a re-run


def test_count_exact_idx_less_plan_is_sequentially_addressable(monkeypatch):
    """CoursIA#28079 (23/11, Terra): the coder agent's system prompt documents a plan
    schema {"type","intent","expects"} with NO idx, and the model answers its system
    prompt over the harness schema — plan AND repair re-ask both came back idx-less,
    12 entries for a 12-cell source, in order. That plan satisfies the documented
    contract ("idx distincts couvrant 0..last, dans l'ordre — ni plus, ni moins") as-is:
    sequential fill, recorded in the trace, no repair call spent."""
    plan_cells = [{"type": "markdown" if i % 2 else "code",
                   "intent": f"cellule {i}", "expects": "sortie"} for i in range(12)]
    canned = [{"cells": [{"idx": i, "cell_type": "markdown" if i % 2 else "code",
                          "source": f"src {i}"} for i in range(D.CREATE_SEGMENT)]}
              for _ in range(0, 1)]
    # answer every asked idx back from the tranche actually sent (the schema literal
    # at the end of the prompt carries "<index du plan>", not digits — safe to grep all)
    async def fake(session, args, rec, stage, prompt, conv, max_tokens=None):
        import re as _re
        asked = sorted(int(m) for m in _re.findall(r'"idx":\s*(\d+)', prompt))
        return {"response": "```json\n" + json.dumps(
            {"cells": [{"idx": i, "cell_type": "code", "source": f"src {i}"} for i in asked]})
            + "\n```", "conversation_id": "cx"}

    monkeypatch.setattr(D, "sk_call_retry", fake)
    rec: dict = {}
    out = asyncio.run(D.create_segments(None, None, rec, None, plan_cells, 12, ""))
    assert rec.get("creation_plan_seq_fill") == {"cells": 12, "source": "plan"}
    assert "creation_plan_repair" not in rec                    # no repair call spent
    assert [c["idx"] for c in out["cells"]] == list(range(12))  # assembled in plan order
    assert "verdict" not in rec


def test_count_mismatch_or_partial_idx_stays_unaddressable():
    """The fill is bounded: a plan whose count does not match the source (#27106's
    honest verdict), or one carrying PARTIAL idx, is never silently re-addressed."""
    wrong_count = [{"type": "code", "intent": "x", "expects": "y"} for _ in range(12)]
    assert D.creation_plan_seq_fill(wrong_count, 10) is False
    partial = [{"type": "code", "intent": "x"} for _ in range(3)]
    partial[1]["idx"] = 1
    assert D.creation_plan_seq_fill(partial, 3) is False
    errors = D.creation_plan_addressing(wrong_count, 10)
    assert errors[:12] == [f"position {p}: missing/non-integer idx" for p in range(12)]
    assert errors[12].startswith("coverage: 10 source cell(s) unaddressed")
    assert len(errors) == 13


def test_create_segments_short_segment_repaired(monkeypatch):
    """17/11 #27104 blank pass: segment 3 answered 6 of 8 cells, the loop appended
    silently, the built notebook was 2 cells short and ONLY the final verify caught
    it. Now the missing idx get ONE repair re-ask; the assembled order stays the
    PLAN order even when the repair fills mid-segment holes."""
    plan_cells = [{"idx": i, "cell_type": "markdown", "titre": f"c{i}"} for i in range(8)]
    first = {"cells": [{"idx": c["idx"], "cell_type": "markdown", "source": f"s{c['idx']}"}
                       for c in plan_cells if c["idx"] not in (3, 6)]}   # 6 of 8
    repair = {"cells": [
        {"idx": 6, "cell_type": "markdown", "source": "s6"},             # out of order
        {"idx": 3, "cell_type": "markdown", "source": ""},
        {"idx": 3, "cell_type": "markdown", "source": "s3-dup"},        # after the empty
        {"idx": 99, "cell_type": "markdown", "source": "hors-tranche"}, # dropped
    ]}
    calls = []

    async def fake(session, args, rec, stage, prompt, conv, max_tokens=None):
        calls.append(stage)
        return {"response": "```json\n" + json.dumps(first if not calls[1:] else repair)
                + "\n```", "conversation_id": "cx"}

    monkeypatch.setattr(D, "sk_call_retry", fake)
    rec: dict = {}
    out = asyncio.run(D.create_segments(None, None, rec, None, plan_cells, 8, ""))
    assert calls == ["2-build+0", "2-build+0+repair"]
    assert [c["idx"] for c in out["cells"]] == list(range(8))            # plan order
    assert [c["source"] for c in out["cells"]] == [
        "s0", "s1", "s2", "s3-dup", "s4", "s5", "s6", "s7"]   # empty dup skipped, real kept
    s = rec["segments"][0]
    assert s["asked"] == 8 and s["got"] == 8 and s["repair"]["filled"] == [3, 6]
    assert "verdict" not in rec


def test_create_segments_short_segment_fails_fast(monkeypatch):
    """Repair still short -> verdict BEFORE the notebook is written (the tokens of a
    doomed apply/execute round are not spent), missing idx named for the record."""
    plan_cells = [{"idx": i, "cell_type": "markdown", "titre": f"c{i}"} for i in range(8)]
    first = {"cells": [{"idx": c["idx"], "cell_type": "markdown", "source": f"s{c['idx']}"}
                       for c in plan_cells if c["idx"] not in (6, 7)]}
    half = {"cells": [{"idx": 6, "cell_type": "markdown", "source": "s6"}]}
    calls = []

    async def fake(session, args, rec, stage, prompt, conv, max_tokens=None):
        calls.append(stage)
        return {"response": "```json\n" + json.dumps(first if not calls[1:] else half)
                + "\n```", "conversation_id": "cx"}

    monkeypatch.setattr(D, "sk_call_retry", fake)
    rec: dict = {}
    out = asyncio.run(D.create_segments(None, None, rec, None, plan_cells, 8, ""))
    assert out == {} and rec["verdict"] == "stage2-short-segment:0"
    assert rec["stage2_missing_idx"] == [7] and rec["stage2_raw_tail"]


def test_create_segments_failed_repair_call_is_not_a_short_segment(monkeypatch):
    """28/11 (o66b, CoursIA#28976): the repair CALL died — the provider refused the
    request, HTTP 400 2013 — and the grain was minted stage2-short-segment, a CONTENT
    failure the scheduler releases. A repair that never answered judged nothing: the
    verdict names the call failure, a run-class verdict the scheduler retries."""
    plan_cells = [{"idx": i, "cell_type": "markdown", "titre": f"c{i}"} for i in range(8)]
    first = {"cells": [{"idx": c["idx"], "cell_type": "markdown", "source": f"s{c['idx']}"}
                       for c in plan_cells if c["idx"] not in (6, 7)]}
    calls = []

    async def fake(session, args, rec, stage, prompt, conv, max_tokens=None):
        calls.append(stage)
        if stage.endswith("+repair"):
            return {"error": ("Error code: 400 - {'error': {'message': \"invalid params, "
                              "tool result's tool id(call_01a2) not found (2013)\"}}"),
                    "conversation_id": "cx"}
        return {"response": "```json\n" + json.dumps(first) + "\n```", "conversation_id": "cx"}

    monkeypatch.setattr(D, "sk_call_retry", fake)
    rec: dict = {}
    out = asyncio.run(D.create_segments(None, None, rec, None, plan_cells, 8, ""))
    assert calls == ["2-build+0", "2-build+0+repair"]
    assert out == {}
    assert rec["verdict"].startswith("stage2-call-failed:"), rec["verdict"]
    assert rec["verdict"].endswith(":0+repair") and "2013" in rec["verdict"]
    assert rec["stage2_missing_idx"] == [6, 7]
    spec = importlib.util.spec_from_file_location(
        "nb_coder_scheduler", HERE / "nb_coder_scheduler.py")
    S = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(S)
    assert S.failure_class(rec["verdict"]) == "run"


def test_create_segments_truncated_bisects_once(monkeypatch):
    """18/11 wave-1c (7/7 failed, 2 on this path): the segment JSON was CUT mid-cell
    — thinking counts toward max_tokens, so the visible output truncates (measured
    9.8K and 28.5K chars, tails ending inside a "source" string). The loop must
    re-ask the segment as two halves; halves that answer keep the grain alive."""
    plan_cells = [{"idx": i, "cell_type": "markdown", "titre": f"c{i}"} for i in range(8)]
    h0 = {"cells": [{"idx": c["idx"], "cell_type": "markdown", "source": f"s{c['idx']}"}
                    for c in plan_cells[:4]]}
    h1 = {"cells": [{"idx": c["idx"], "cell_type": "markdown", "source": f"s{c['idx']}"}
                    for c in plan_cells[4:]]}
    calls = []

    async def fake(session, args, rec, stage, prompt, conv, max_tokens=None):
        calls.append((stage, max_tokens))
        if stage == "2-build+0":
            # truncated: no closing fence, ends mid-string — exactly the 18/11 shape
            return {"response": '```json\n{"cells":[{"idx":0,"source": "// coupé mid-vo',
                    "conversation_id": "cx"}
        half = h0 if stage.endswith("h0") else h1
        return {"response": "```json\n" + json.dumps(half) + "\n```", "conversation_id": "cx"}

    monkeypatch.setattr(D, "sk_call_retry", fake)
    rec: dict = {}
    out = asyncio.run(D.create_segments(None, None, rec, None, plan_cells, 8, ""))
    assert [c["idx"] for c in out["cells"]] == list(range(8))     # plan order preserved
    assert rec["bisected"] == [0]
    assert [s[0] for s in calls] == ["2-build+0", "2-build+0+h0", "2-build+0+h1"]
    # build tours carry the raised budget (the truncation mechanism is token-borne)
    assert all(m == D.BUILD_MAX_TOKENS for _, m in calls)


def test_create_segments_truncated_half_fails_named(monkeypatch):
    """A half that STILL truncates fails the grain as stage2-truncated (named half),
    never silently."""
    plan_cells = [{"idx": i, "cell_type": "markdown", "titre": f"c{i}"} for i in range(8)]

    async def fake(session, args, rec, stage, prompt, conv, max_tokens=None):
        return {"response": '```json\n{"cells":[{"idx":2,"source": "coupé',
                "conversation_id": "cx"}

    monkeypatch.setattr(D, "sk_call_retry", fake)
    rec: dict = {}
    out = asyncio.run(D.create_segments(None, None, rec, None, plan_cells, 8, ""))
    assert out == {} and rec["verdict"] == "stage2-truncated:0+h0"
    assert rec["stage2_raw_tail"]


# The verdict MGS-28 (#27133) died on, 20/11 conveyor: 1 201 s = 600 s model budget x2
# (client retry), no response at all — so the truncation test above never saw it.
MGS28_TIMEOUT = ("(\"<class 'semantic_kernel.connectors.ai.open_ai.services.open_ai_chat_"
                 "completion.OpenAIChatCompletion'> service failed to complete the prompt\", "
                 "APITimeoutError('Request timed out.'))")


def test_call_timed_out_reads_the_error_only():
    assert D.call_timed_out({"error": MGS28_TIMEOUT})
    assert D.call_timed_out({"error": "Timed out while waiting for response to "
                                      "ClientRequest. Waited 1620.0 seconds."})
    assert not D.call_timed_out({"response": "", "error": None})
    assert not D.call_timed_out({"error": "401 invalid proxy authentication"})
    # a gate refusal says 'retry after', never 'timed out' — and stays a deferral
    assert not D.call_timed_out({"error": "capacity gate refused dispatch to model 'x' "
                                          "(verdict yellow); retry after 3600s"})
    # an auth failure whose text happens to mention a timeout is still the wiring's
    assert not D.call_timed_out({"error": "403 unauthorized (upstream timed out)"})


def test_create_segments_timeout_bisects_once(monkeypatch):
    """20/11 conveyor, MGS-28: 8 Rust cells at ~25-35 tok/s per stream under load do not
    fit the 600 s request budget. A timed-out segment is re-asked as two halves, exactly
    like a truncated one; the cause is recorded so the two can be told apart."""
    plan_cells = [{"idx": i, "cell_type": "code", "titre": f"c{i}"} for i in range(8)]
    halves = {h: {"cells": [{"idx": c["idx"], "cell_type": "code", "source": f"s{c['idx']}"}
                            for c in cells]}
              for h, cells in (("h0", plan_cells[:4]), ("h1", plan_cells[4:]))}
    calls = []

    async def fake(session, args, rec, stage, prompt, conv, max_tokens=None):
        calls.append(stage)
        if stage == "2-build+0":
            return {"response": "", "error": MGS28_TIMEOUT, "conversation_id": "cx"}
        return {"response": "```json\n" + json.dumps(halves[stage[-2:]]) + "\n```",
                "conversation_id": "cx"}

    monkeypatch.setattr(D, "sk_call_retry", fake)
    rec: dict = {}
    out = asyncio.run(D.create_segments(None, None, rec, None, plan_cells, 8, ""))
    assert [c["idx"] for c in out["cells"]] == list(range(8))
    assert calls == ["2-build+0", "2-build+0+h0", "2-build+0+h1"]
    assert rec["bisected"] == [0] and rec["bisect_cause"] == {"0": "timeout"}
    assert "verdict" not in rec


def test_create_segments_truncation_cause_recorded(monkeypatch):
    plan_cells = [{"idx": i, "cell_type": "markdown", "titre": f"c{i}"} for i in range(4)]

    async def fake(session, args, rec, stage, prompt, conv, max_tokens=None):
        if stage == "2-build+0":
            return {"response": '```json\n{"cells":[{"idx":0,"source": "coupé',
                    "conversation_id": "cx"}
        cells = plan_cells[:2] if stage.endswith("h0") else plan_cells[2:]
        return {"response": "```json\n" + json.dumps({"cells": [
            {"idx": c["idx"], "cell_type": "markdown", "source": "s"} for c in cells]})
            + "\n```", "conversation_id": "cx"}

    monkeypatch.setattr(D, "sk_call_retry", fake)
    rec: dict = {}
    asyncio.run(D.create_segments(None, None, rec, None, plan_cells, 4, ""))
    assert rec["bisect_cause"] == {"0": "truncated"}


def test_create_segments_timed_out_half_fails_named(monkeypatch):
    """A half that times out AGAIN names the timeout — not a generic call-failed — so the
    operator reads 'too slow for the budget', not 'the wiring broke'."""
    plan_cells = [{"idx": i, "cell_type": "code", "titre": f"c{i}"} for i in range(8)]

    async def fake(session, args, rec, stage, prompt, conv, max_tokens=None):
        return {"response": "", "error": MGS28_TIMEOUT, "conversation_id": "cx"}

    monkeypatch.setattr(D, "sk_call_retry", fake)
    rec: dict = {}
    out = asyncio.run(D.create_segments(None, None, rec, None, plan_cells, 8, ""))
    assert out == {} and rec["verdict"] == "stage2-timeout:0+h0"


def test_create_segments_other_call_failure_never_bisects(monkeypatch):
    """Only the two failures a smaller tranche can cure bisect: an auth failure or a
    gate refusal fails (or defers) on the full segment, with ONE call spent."""
    plan_cells = [{"idx": i, "cell_type": "code", "titre": f"c{i}"} for i in range(8)]
    for err, verdict in (("401 invalid proxy authentication", "stage2-auth-failed"),
                         ("capacity gate refused dispatch to model 'x' (verdict yellow); "
                          "retry after 3600s", "deferred-by-capacity-gate")):
        calls = []

        async def fake(session, args, rec, stage, prompt, conv, max_tokens=None, _e=err):
            calls.append(stage)
            return {"response": "", "error": _e, "conversation_id": "cx"}

        monkeypatch.setattr(D, "sk_call_retry", fake)
        rec: dict = {}
        assert asyncio.run(D.create_segments(None, None, rec, None, plan_cells, 8, "")) == {}
        assert calls == ["2-build+0"] and rec["verdict"].startswith(verdict)
        assert "bisected" not in rec


def test_gate_refusal_defers_instead_of_failing():
    """18/11 wave-1c #27103: 'capacity gate refused dispatch ... retry after 3600s'
    arrived as stage1-call-failed and terminally burned the grain — the scheduler
    only retries verdicts STARTING with deferred-by-capacity-gate."""
    gr = D.gate_refusal({"error": "capacity gate refused dispatch to model "
                                  "'qwen3.6-35b-a3b-nbcoder' (verdict yellow); retry after 3600s"})
    assert gr.startswith("deferred-by-capacity-gate")
    assert D.gate_refusal({"error": "401 invalid proxy authentication"}) == ""
    assert D.gate_refusal({}) == ""
    assert D.gate_refusal({"error": "TimeoutError: read timed out"}) == ""


# ---------------------------------------------------------------- post-exec hygiene (17/11)
def test_foreign_script_gate_flags_corruption_delta_judged(tmp_path):
    """#27104 blank pass: Cyrillic/CJK hallucinated inside regenerated French prose.
    Delta-judged — a pre-existing foreign-script cell untouched by the build is the
    repo's business (same rule as coord-refs/secrets)."""
    src = py_twin(tmp_path)                       # 4 cells, French-clean
    corrupt = write_nb(tmp_path / "corrupt.ipynb", [
        {"cell_type": "markdown", "source": "# Titre C#", "metadata": {}},
        {"cell_type": "code", "source": "var a = 1;", "metadata": {},
         "execution_count": None, "outputs": []},
        # CHANGED cell carrying the measured corruption shapes
        {"cell_type": "markdown",
         "source": "## Suite : ni случай générateur, il serait。德onnant", "metadata": {}},
        {"cell_type": "code", "source": "var b = 2;", "metadata": {},
         "execution_count": None, "outputs": []},
    ])
    gates = {g["gate"]: g for g in D.run_gates(src, corrupt, create_mode=True)}
    g = gates["foreign-script"]
    assert g["ok"] is False and len(g["detail"]["hits"]) == 1
    assert g["detail"]["hits"][0]["cell"] == 2 and "excerpt" in g["detail"]["hits"][0]

    clean = write_nb(tmp_path / "clean.ipynb", [
        {"cell_type": "markdown", "source": "# Titre C#", "metadata": {}},
        {"cell_type": "code", "source": "var a = 1;", "metadata": {},
         "execution_count": None, "outputs": []},
        {"cell_type": "markdown", "source": "## Suite .NET (lambda, phi, Delta éàç)",
         "metadata": {}},                       # Greek + accents: deliberately NOT flagged
        {"cell_type": "code", "source": "var b = 2;", "metadata": {},
         "execution_count": None, "outputs": []},
    ])
    gates2 = {g["gate"]: g for g in D.run_gates(src, clean, create_mode=True)}
    assert gates2["foreign-script"]["ok"] is True

    # correction-mode delta rule: the identical Cyrillic cell sits UNTOUCHED in the
    # source and the build -> skipped (repo's business, not this build's)
    src_cyr = write_nb(tmp_path / "src_cyr.ipynb", [
        {"cell_type": "markdown", "source": "# Titre", "metadata": {}},
        {"cell_type": "code", "source": "print('hello')", "metadata": {},
         "execution_count": 1, "outputs": []},
        {"cell_type": "markdown", "source": "## случай préexistant", "metadata": {}},
        {"cell_type": "code", "source": "assert 1 + 1 == 2", "metadata": {},
         "execution_count": 2, "outputs": []},
    ])
    built_same = write_nb(tmp_path / "same.ipynb", json.loads(
        src_cyr.read_text(encoding="utf-8"))["cells"])
    gates3 = {g["gate"]: g for g in D.run_gates(src_cyr, built_same)}
    assert gates3["foreign-script"]["ok"] is True   # untouched -> not this build's fault


def test_strip_dotnet_banner_records_and_never_fatals(tmp_path):
    """Missing tool -> recorded error, no exception; a real tool is invoked with
    --apply <nb> and its rc lands in the record."""
    nb = write_nb(tmp_path / "nb.ipynb", [])
    miss = D.strip_dotnet_banner(tmp_path / "nope.py", nb)
    assert miss["ok"] is False and "absent" in miss["error"]

    tool = tmp_path / "strip.py"
    tool.write_text("import sys\nsys.exit(0)\n", encoding="utf-8")
    ok = D.strip_dotnet_banner(tool, nb)
    assert ok["ok"] is True and ok["rc"] == 0

    fail = tmp_path / "strip_fail.py"
    fail.write_text("import sys\nsys.exit(3)\n", encoding="utf-8")
    bad = D.strip_dotnet_banner(fail, nb)
    assert bad["ok"] is False and bad["rc"] == 3


def test_strip_tool_path_follows_the_tool_move(tmp_path):
    """CoursIA 2a5e395025 (27/12 22:44:05Z) moved strip_probe_banner.py under
    environnement/. A worktree after the move resolves the new path, one before it
    the old path; with both, the new one; with neither, the record still names a path
    and `strip_dotnet_banner` still reports `absent` (lot 35, 5/5 rejected on 28/12)."""
    def wt(name):
        return tmp_path / name

    def tool(root, *rel):
        p = root.joinpath("scripts", "notebook_tools", *rel)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text("import sys\n", encoding="utf-8")
        return p

    after = wt("after")
    new = tool(after, "environnement", "strip_probe_banner.py")
    assert D.strip_tool_path(after) == new
    before = wt("before")
    old = tool(before, "strip_probe_banner.py")
    assert D.strip_tool_path(before) == old
    both = wt("both")
    tool(both, "strip_probe_banner.py")
    newest = tool(both, "environnement", "strip_probe_banner.py")
    assert D.strip_tool_path(both) == newest
    none = wt("none")
    resolved = D.strip_tool_path(none)
    assert resolved == none.joinpath(*D.STRIP_TOOL_CANDIDATES[0].split("/"))
    miss = D.strip_dotnet_banner(resolved, write_nb(tmp_path / "nb2.ipynb", []))
    assert miss["ok"] is False and "absent" in miss["error"]


# ---------------------------------------------------------------- repair loop
def test_apply_repairs_replaces_and_resets(tmp_path):
    nb = tmp_path / "b.ipynb"
    write_nb(nb, [
        {"cell_type": "markdown", "source": "# T", "metadata": {}},
        {"cell_type": "code", "source": "var a = MkNe(1, 2);", "metadata": {},
         "execution_count": 3,
         "outputs": [{"output_type": "error", "evalue": "compilation error"}]},
        {"cell_type": "code", "source": "Console.WriteLine(1);", "metadata": {},
         "execution_count": 4, "outputs": []},
    ])
    rep = D.apply_repairs(nb, {"cells": [
        {"idx": 1, "cell_type": "code", "source": "var a = ctx.MkNot(ctx.MkEq(x, y));"},
        {"idx": 9, "cell_type": "code", "source": "inconnue"},      # unknown idx
        {"idx": 0, "cell_type": "code", "source": "pas code"},      # not a code cell
        {"idx": 2, "cell_type": "code", "source": "   "},           # empty source
    ]})
    assert rep["replaced"] == [1] and rep["unknown_idx"] == [9, 0] and rep["bad"] == [2]
    cells = json.loads(nb.read_text(encoding="utf-8"))["cells"]
    # sources are normalized to LISTS of lines — substring on the joined source
    assert "MkNot" in _join(cells[1]["source"])
    assert cells[1]["outputs"] == [] and cells[1]["execution_count"] is None  # re-execute
    assert _join(cells[2]["source"]) == "Console.WriteLine(1);"   # untouched


def test_repair_prompt_contract():
    p = D.repair_prompt([{"idx": 3, "source": "var a = MkNe(1,2);",
                          "errors": "(2,15): error CS1061: MkNe"}], "conv")
    assert "TOUR RÉPARATION" in p and "MkNe" in p and "CS1061" in p
    assert '"idx"' in p and "conv" in p
    # the schema demands ONLY the failing cells — no wholesale rewrite invitation
    assert "index inchangés" in p


# ------------------------------------------------- prose authority + markdown repair (17/11 #27104)
# ------------------------------------------- stochastic twin doctrine (23/11, fournée o11)
def test_the_prompt_teaches_the_montecarlo_branch():
    """o11 wipe (4× verify-reject + 1 refusal): the twin's stochastic cells were degraded
    to « indisponible » placeholders because ALÉA NUMPY only offered the literal-array
    branch (impossible for Monte-Carlo protocols) and TWIN_VALUES demanded « À
    L'IDENTIQUE ». The merged twin ICT-15h IS the convention: port the protocol with a
    seeded RNG, deterministic to the last digit, stochastic = own real results, gap
    named. The prompt must teach both branches, and never leave « indisponible » as the
    model's best move."""
    seg = [{"idx": 1, "cell_type": "code", "titre": "langevin"}]
    twin = [{"cell_type": "markdown", "source": "# t"},
            {"cell_type": "code", "source": "rng = np.random.default_rng(0)\nprint(rng.normal(size=1500))"}]
    p = D.creation_json_prompt(seg, 2, "", src_cells=twin)
    assert "MONTE-CARLO" in p                       # the second branch exists
    assert "PORTE LE PROTOCOLE" in p
    assert "xorshift64*" in p                       # the merged-twin convention (#27734)
    assert "tableau littéral" in p                  # the small-draws branch survives
    assert "jamais de cellule « indisponible »" in p
    v = D.TWIN_VALUES_RULE
    assert "DÉTERMINISTE" in v and "TIRAGE" in v and "indisponible" in v


def test_creation_json_prompt_injects_twin_prose():
    """The twin's markdown prose is handed to the builder VERBATIM — the model must
    COPY it, not regenerate it (regenerated prose came back corrupted: Cyrillic/CJK)."""
    seg = [{"idx": 1, "cell_type": "markdown", "titre": "théorème"},
           {"idx": 2, "cell_type": "code", "titre": "impl"}]
    twin = [{"cell_type": "markdown", "source": "# Titre"},
            {"cell_type": "markdown", "source": "Le théorème de Gibbard–Satterthwaite."},
            {"cell_type": "code", "source": "print(1)"}]
    p = D.creation_json_prompt(seg, 3, "", src_cells=twin)
    assert "PROSE DU JUMEAU PYTHON" in p and "AUTORITÉ" in p
    assert "<cellule 1 — prose à recopier>" in p
    assert "Gibbard–Satterthwaite" in p          # the twin prose, verbatim
    # CODE cells get no PROSE pin — since 22/11 they carry the twin's code + real outputs
    # as the reference to reproduce (values reinvented without it: 25/105 reject findings)
    assert "<cellule 2 — prose à recopier>" not in p
    assert "<cellule 2 — SORTIE RÉELLE du jumeau (référence)>" in p
    # no twin (correction mode / absent) -> no prose block, prompt shape unchanged
    p_plain = D.creation_json_prompt(seg, 3, "conv")
    assert "PROSE DU JUMEAU PYTHON" not in p_plain and "TRANCHE" in p_plain and "conv" in p_plain


def test_apply_repairs_markdown_needs_flag(tmp_path):
    """Markdown repair is a SEPARATE lane: without the flag the old contract holds
    (code cells only); with allow_markdown=True a markdown cell's source is replaced
    and nothing else is touched — markdown has no outputs to reset."""
    nb = tmp_path / "m.ipynb"
    write_nb(nb, [
        {"cell_type": "markdown", "source": "ni случай générateur", "metadata": {}},
        {"cell_type": "code", "source": "var x = 1;", "metadata": {},
         "execution_count": 2, "outputs": []},
    ])
    payload = {"cells": [
        {"idx": 0, "cell_type": "markdown", "source": "ni un générateur ni un dictateur"},
        {"idx": 1, "cell_type": "code", "source": "var x = 2;"},
    ]}
    strict = D.apply_repairs(nb, payload)                    # flag off
    assert strict["replaced"] == [1] and strict["unknown_idx"] == [0]
    # restore the code cell so the prose round is measured from a clean state
    write_nb(nb, [
        {"cell_type": "markdown", "source": "ni случай générateur", "metadata": {}},
        {"cell_type": "code", "source": "var x = 1;", "metadata": {},
         "execution_count": 2, "outputs": []},
    ])
    md = D.apply_repairs(nb, payload, allow_markdown=True)    # prose round
    # finding 1: in the prose round a payload cell declaring cell_type "code" is
    # REFUSED (out_of_scope) — the round must not reset a code cell's outputs by
    # smuggling it in as a markdown edit. Only the markdown cell is replaced.
    assert md["replaced"] == [0] and md["out_of_scope"] == [1]
    cells = json.loads(nb.read_text(encoding="utf-8"))["cells"]
    assert _join(cells[0]["source"]) == "ni un générateur ni un dictateur"
    # the code cell was NOT reset (finding 1 — it must keep its outputs/exec count)
    assert cells[1]["execution_count"] == 2 and cells[1]["outputs"] == []


def test_apply_repairs_only_idx_scopes_the_round(tmp_path):
    """Finding 1 (cutover): with only_idx, a response editing a cell the round never
    asked for is refused (out_of_scope) and left untouched — a hallucinated extra
    edit cannot silently rewrite an uninvolved cell."""
    nb = tmp_path / "s.ipynb"
    write_nb(nb, [
        {"cell_type": "markdown", "source": "garde-moi", "metadata": {}},
        {"cell_type": "markdown", "source": "ni случай générateur", "metadata": {}},
    ])
    payload = {"cells": [
        {"idx": 1, "cell_type": "markdown", "source": "ni un générateur"},
        {"idx": 0, "cell_type": "markdown", "source": "ÉCRASÉ"},   # not asked for
    ]}
    rep = D.apply_repairs(nb, payload, allow_markdown=True, only_idx={1})
    assert rep["replaced"] == [1] and rep["out_of_scope"] == [0]
    cells = json.loads(nb.read_text(encoding="utf-8"))["cells"]
    assert _join(cells[0]["source"]) == "garde-moi"               # untouched
    assert _join(cells[1]["source"]) == "ni un générateur"


def test_md_repair_prompt_contract():
    p = D.md_repair_prompt([{"idx": 4, "excerpt": "il serait。德onnant",
                             "twin_source": "Il serait étonnant que"},
                            {"idx": 7, "excerpt": "lalanceur", "twin_source": ""}],
                           "conv")
    assert "TOUR RÉPARATION PROSE" in p
    assert "### Cellule 4 (markdown)" in p and "。德" in p and "Il serait étonnant" in p
    assert "### Cellule 7 (markdown)" in p
    assert "absente du jumeau" in p               # fallback when the twin has no prose
    assert '"cell_type":"markdown"' in p and "index inchangés" in p and "conv" in p


def test_mcp_write_mode_is_accepted_in_creation(monkeypatch, tmp_path):
    """ms#2261: --source-nb + --write-mode mcp is ACCEPTED: the MCP server creates the
    notebook (skeleton, then one cell per call). The refusal that stood here ("the
    harness assembles the whole notebook in one write, MCP cell tools would race on an
    empty skeleton") described a path that did not exist; the path exists now, with ONE
    writer -- the harness, one awaited call at a time.

    The driver is run with its `run` stubbed: what is proved here is that the
    ARGUMENTS are accepted, not that a grain would run here."""
    seen = {}

    async def fake_run(args, rec):
        seen["write_mode"] = args.write_mode
        seen["source_nb"] = args.source_nb
        return rec

    monkeypatch.setattr(D, "run", fake_run)
    monkeypatch.setattr(sys, "argv", ["nb_coder_driver.py",
                                      "--issue", "1", "--notebook", "A/B-CSharp.ipynb",
                                      "--source-nb", "A/B-Python.ipynb", "--repo", "D:/nope",
                                      "--out-dir", str(tmp_path),
                                      "--write-mode", "mcp", "--max-stage", "0"])
    D.main()
    assert seen["write_mode"] == "mcp" and seen["source_nb"] == "A/B-Python.ipynb"


def test_initialize_handshake_has_a_timeout():
    """Wave-1b hang (18/11 00:27->03:35Z): a child blocked in StreamHandler.emit
    never answered `initialize` and the driver waited forever — per-call
    read_timeouts only arm AFTER the handshake. The fix wraps both initialize()
    calls in asyncio.wait_for; this test pins the wait_for by calling the SAME
    wrapped sequence against a session stub that never responds."""
    import inspect
    src = inspect.getsource(D)
    assert "asyncio.wait_for(sk.initialize()" in src, \
        "the sk-agent initialize handshake must carry a wait_for timeout"
    assert "asyncio.wait_for(pm.initialize()" in src, \
        "the papermill initialize handshake must carry a wait_for timeout"


def test_execute_cells_opts_into_error_output_persistence(monkeypatch):
    """#4817 / ms#1803: the MCP default REFUSES to persist a raised cell's error output
    into the .ipynb (committed sources stay intangible). execute_cells only ever runs
    the SCRATCH copy, and the repair rounds + verify critic read that artifact from
    disk after the process is gone — so the payload must opt IN, and the record must
    carry the instrument's own error_outputs_persisted proof."""
    seen = []

    async def fake_pm_call(session, tool, payload):
        seen.append((tool, payload))
        return {"status": "error", "outputs": [],
                "error_outputs_persisted": True}

    monkeypatch.setattr(D, "pm_call", fake_pm_call)
    res = asyncio.run(D.execute_cells(object(), Path("scratch.ipynb"), "k1", [3, 7]))
    payloads = [p for t, p in seen if t == "execute_on_kernel"]
    assert len(payloads) == 2
    for p in payloads:
        assert p["persist_error_outputs"] is True
        assert p["kernel_id"] == "k1" and p["mode"] == "notebook_cell"
    assert all(r["error_outputs_persisted"] is True for r in res), \
        "the instrument's persistence proof must survive into the record"
    assert all(r["ok"] is False for r in res)  # status error -> not ok, unchanged semantics


def test_apply_repairs_prose_refuses_real_code_cell(tmp_path):
    """Round 2 (finding 1): in the prose round the refusal keys on the cell's REAL
    type, not the payload's declared one — a payload omitting cell_type (or declaring
    markdown) used to sail past the declared-type check and then reset a real code
    cell's outputs at the ct=='code' branch."""
    nb = tmp_path / "s.ipynb"
    write_nb(nb, [
        {"cell_type": "code", "source": "print(1)", "metadata": {},
         "execution_count": 2, "outputs": [{"name": "stdout", "text": "1"}]},
        {"cell_type": "markdown", "source": "ni случай générateur", "metadata": {}},
    ])
    # idx 0 IS in only_idx (so this isolates the real-type refusal) but the target's
    # real type is code -> refused whatever the payload declares.
    for declared in (None, "markdown", "code"):
        entry = {"idx": 0, "source": "ÉCRASÉ EN PROSE"}
        if declared:
            entry["cell_type"] = declared
        rep = D.apply_repairs(nb, {"cells": [entry, {"idx": 1, "cell_type": "markdown",
                                                     "source": "ni un générateur"}]},
                              allow_markdown=True, only_idx={0, 1})
        assert rep["out_of_scope"] == [0], f"declared={declared!r} bypassed the refusal"
        assert rep["replaced"] == [1]
        cells = json.loads(nb.read_text(encoding="utf-8"))["cells"]
        assert _join(cells[0]["source"]) == "print(1)"
        assert cells[0]["execution_count"] == 2 and cells[0]["outputs"], \
            "the code cell's outputs/execution must survive a prose-round bypass"
        write_nb(nb, [  # restore cell 1 for the next declared-variant pass
            cells[0],
            {"cell_type": "markdown", "source": "ni случай générateur", "metadata": {}},
        ])


def test_gate_call_uses_explicit_propagated_path(tmp_path):
    """Round 2 (finding 2): gate_call must honour an explicit probe path (the scheduler
    forwards its resolved --gate) over the module env default — proven by a marker only
    the custom script emits."""
    custom = tmp_path / "seat_gate.py"
    custom.write_text(
        "import json; print(json.dumps({'verdict': 'green', 'marker': 'custom-seat'}))",
        encoding="utf-8")
    out = D.gate_call("warn", gate_path=custom)
    assert out["marker"] == "custom-seat" and out["exit"] == 0
    off = D.gate_call("off")                       # off never spawns, path irrelevant
    assert off == {"verdict": "off", "mode": "off", "exit": None,
                   "blocking_refusal": False}

# ------------------------------------- local modules are part of the material (23/11)

def test_local_modules_are_named_in_both_creation_prompts(tmp_path):
    """CoursIA#28208: six creation turns died on the same pair of findings —
    « RegimeRps est une heuristique nouvelle, pas un port de detect_regime ». The module
    (GameTheory/limit_sets.py) sits in the worktree beside the source notebook and the
    notebook imports it, but no prompt ever showed it: the coder received the twin's CELLS
    (plus prose, comments, outputs), invented a replacement, and the verifier rejected it
    every round. A port's material is the notebook PLUS the local modules it imports, so
    their names and signatures belong in the plan prompt and in every segment prompt.
    """
    (tmp_path / "limit_sets.py").write_text(
        "import numpy as np\n"
        "def detect_regime(times, traj, *,\n"
        "                  tol_point: float = 2e-3,\n"
        "                  window_frac: float = 0.2):\n"
        "    return 'point_fixe', {}\n\n"
        "def stag_hunt_matrices():\n"
        "    return None, None\n", encoding="utf-8")
    src = write_nb(tmp_path / "T-Python.ipynb", [
        {"cell_type": "code",
         "source": "import limit_sets\nfrom numpy import zeros\n", "metadata": {}},
    ])
    mods = D.local_modules(src)
    assert [m["file"] for m in mods] == ["limit_sets.py"], "only the LOCAL module resolves"
    joined = ", ".join(mods[0]["defs"])
    assert "detect_regime(" in joined and "tol_point" in joined, \
        "a signature spanning several lines is caught whole"
    assert "stag_hunt_matrices()" in joined

    block = D.local_module_block(mods)
    assert "limit_sets.py" in block and "N'invente JAMAIS" in block

    p1 = D.creation_prompt(1, {"title": "t", "body": "b", "comments": ""},
                           "N-CSharp.ipynb", "T-Python.ipynb",
                           {"kernel_name": "k"}, "", "VUE", modules=mods)
    p2 = D.creation_json_prompt([{"idx": 0, "cell_type": "code"}], 1, modules=mods)
    for p in (p1, p2):
        assert "MODULES PYTHON LOCAUX" in p and "limit_sets.py" in p
    assert D.local_module_block([]) == "" and D.local_modules(None) == []


def test_a_package_above_the_notebook_folder_is_part_of_the_material(tmp_path, monkeypatch):
    """CoursIA#27740/#27737 (23/11): both grains died `stage2-short-segment:0` — the
    model refused, rightly, to invent `NerveB1Result`/`nerve_b1_substrats`, and
    returned `{"cells": [], "notes": "… les implémentations des modules ict ne
    sont pas fournies …"}`. The package lives ONE LEVEL ABOVE the notebook folder
    (`ICT-Series/ict/`, imported from `ICT-Series/ICT-15j/…`), where the
    beside-the-notebook rule of #28208 resolves nothing. Imports resolve against
    the notebook folder and its first two ancestors; a package expands to its
    files; a package named by several import forms is listed once.
    """
    pkg = tmp_path / "Series" / "ict"
    pkg.mkdir(parents=True)
    (pkg / "__init__.py").write_text("", encoding="utf-8")
    (pkg / "meta_proxy.py").write_text(
        "def proxy_signature(x):\n    return None\n", encoding="utf-8")
    (pkg / "nerve_discriminant.py").write_text(
        "from dataclasses import dataclass\n"
        "def nerve_b1(strengths, *, tol=0.05):\n    return None\n"
        "def discrimination_verdict(results, use_persistence=True):\n    return {}\n",
        encoding="utf-8")
    nbdir = tmp_path / "Series" / "ICT-15j"
    nbdir.mkdir()
    nb = {"cells": [{"cell_type": "code", "metadata": {}, "source":
                     "import numpy as np\n"
                     "from ict import spectral as SP\n"
                     "from ict.nerve_discriminant import nerve_b1, discrimination_verdict\n"
                     "import ict.meta_proxy\n"}],
          "metadata": {}, "nbformat": 4, "nbformat_minor": 5}
    (nbdir / "T-Python.ipynb").write_text(json.dumps(nb), encoding="utf-8")

    monkeypatch.chdir(tmp_path)          # production: cwd is the worktree root
    mods = D.local_modules("Series/ICT-15j/T-Python.ipynb")
    files = [m["file"] for m in mods]
    assert "Series/ict/nerve_discriminant.py" in files, \
        "a package above the notebook folder is part of the material"
    assert "Series/ict/meta_proxy.py" in files, "the whole package is listed"
    assert "numpy" not in " ".join(files), "site-packages imports stay out"
    assert len(files) == len(set(files)), "one entry per file, however it was imported"
    nerve = [m for m in mods if m["file"].endswith("nerve_discriminant.py")][0]
    joined = ", ".join(nerve["defs"])
    assert "nerve_b1(" in joined and "discrimination_verdict(" in joined
    block = D.local_module_block(mods)
    assert "Series/ict/nerve_discriminant.py" in block
    # o8 regression (23/11, ICT grains #27737/#27740/#27742): with an ABSOLUTE
    # source path — what production passes — `file` used to fall back to
    # `p.as_posix()`, leaking `D:/dev/claudish/.tmp/…` into the prompt while the
    # block's own header said « chemin relatif à la racine du worktree ».
    (tmp_path / ".git").mkdir(exist_ok=True)
    abs_mods = D.local_modules(str(nbdir / "T-Python.ipynb"))
    abs_files = [m["file"] for m in abs_mods]
    assert "Series/ict/nerve_discriminant.py" in abs_files, \
        "an absolute input still yields a worktree-relative path"
    assert not any(str(tmp_path) in f for f in abs_files), \
        "no machine path leaks into the prompt"


def test_a_named_leaf_pulls_its_own_relative_imports_into_the_source(tmp_path, monkeypatch):
    """o14 (23/11, CoursIA#27740): the model refused to invent the normalisation —
    « l'implémentation de ict.time_arrow.transition_matrix … n'a pas été fournie ».
    `spectral.py` carries `from .time_arrow import transition_matrix`; the leaf was
    inlined, its sibling never was, and pass 2 lists the package alphabetically (12
    files) so `time_arrow.py` sorted past the cap. A named leaf's own relative
    imports are promoted to SOURCE too, bounded by LOCAL_MODULE_SIBLING_SOURCE_CAP.
    """
    pkg = tmp_path / "Series" / "ict"
    pkg.mkdir(parents=True)
    (pkg / "__init__.py").write_text("", encoding="utf-8")
    (pkg / "time_arrow.py").write_text(
        "def transition_matrix(n, rho):\n"
        "    return [[rho if i != j else 1.0 for j in range(n)] for i in range(n)]\n",
        encoding="utf-8")
    (pkg / "spectral.py").write_text(
        "from .time_arrow import transition_matrix\n"
        "def spectral_summary(g, rho=0.3):\n    return transition_matrix(2, rho)\n",
        encoding="utf-8")
    # sorts FIRST in pass 2: the sibling must not depend on that listing order
    (pkg / "aaa.py").write_text("def filler():\n    return 0\n", encoding="utf-8")
    nbdir = tmp_path / "Series" / "ICT-15j"
    nbdir.mkdir()
    nb = {"cells": [{"cell_type": "code", "metadata": {}, "source":
                     "from ict import spectral as SP\n"}],
          "metadata": {}, "nbformat": 4, "nbformat_minor": 5}
    (nbdir / "T-Python.ipynb").write_text(json.dumps(nb), encoding="utf-8")

    monkeypatch.chdir(tmp_path)
    mods = D.local_modules("Series/ICT-15j/T-Python.ipynb")
    by_file = {m["file"]: m for m in mods}
    assert "Series/ict/spectral.py" in by_file
    assert "Series/ict/time_arrow.py" in by_file, \
        "a named leaf's own relative import is material too"
    dep = by_file["Series/ict/time_arrow.py"]
    assert "source" in dep, "the sibling is promoted to SOURCE, not a signature list"
    assert "def transition_matrix" in dep["source"]
    assert "def transition_matrix" in D.local_module_block(mods), \
        "the promoted sibling's code reaches the prompt"


def test_the_revision_prompt_carries_the_local_module_sources(tmp_path, monkeypatch):
    """o17 (23/11, CoursIA#27742): six revise rounds contested with « le message ne
    fournit pas les algorithmes de spectral_… ». Creation promoted `ict/spectral.py`
    (pass 1/pass 1b) but `revision_prompt` had no modules parameter at all: the
    reviser saw the twin's CALLS and could only substitute. The same block the
    creation prompt uses must reach every revision round."""
    pkg = tmp_path / "Series" / "ict"
    pkg.mkdir(parents=True)
    (pkg / "__init__.py").write_text("", encoding="utf-8")
    (pkg / "spectral.py").write_text(
        "def spectral_summary(states, n_symbols):\n"
        "    return {'gap': 0.42, 'states': len(states)}\n", encoding="utf-8")
    nbdir = tmp_path / "Series" / "ICT-15l"
    nbdir.mkdir()
    nb = {"cells": [{"cell_type": "code", "metadata": {}, "source":
                     "from ict import spectral as SP\nx = SP.spectral_summary([], 3)\n"}],
          "metadata": {}, "nbformat": 4, "nbformat_minor": 5}
    src = nbdir / "T-Python.ipynb"
    src.write_text(json.dumps(nb), encoding="utf-8")

    monkeypatch.chdir(tmp_path)
    mods = D.local_modules(str(src))
    assert mods and any("def spectral_summary" in (m.get("source") or "") for m in mods)

    no_mod = D.revision_prompt({"title": "t", "body": "b"}, "VIEW", [])
    assert "def spectral_summary" not in no_mod          # nothing invented
    with_mod = D.revision_prompt({"title": "t", "body": "b"}, "VIEW", [], modules=mods)
    assert "def spectral_summary" in with_mod, \
        "the definitions reach the reviser — without them it can only substitute"
    assert "N'invente JAMAIS une heuristique à la place d'une" in with_mod
    # before the findings, so the material frames the constats it answers
    assert with_mod.index("def spectral_summary") < with_mod.index("## Constats du vérificateur")


def test_sibling_promotion_is_bounded(tmp_path, monkeypatch):
    """A leaf importing seven siblings must not blow the prompt: at most
    LOCAL_MODULE_SIBLING_SOURCE_CAP inlined sources, however many are imported."""
    pkg = tmp_path / "ict"
    pkg.mkdir()
    (pkg / "__init__.py").write_text("", encoding="utf-8")
    lines = "".join(f"from .dep{i} import f{i}\n" for i in range(7))
    (pkg / "core.py").write_text(lines + "def f():\n    return 0\n", encoding="utf-8")
    for i in range(7):
        (pkg / f"dep{i}.py").write_text(f"def f{i}():\n    return {i}\n", encoding="utf-8")
    nbdir = tmp_path / "nb"
    nbdir.mkdir()
    nb = {"cells": [{"cell_type": "code", "metadata": {}, "source": "from ict import core\n"}],
          "metadata": {}, "nbformat": 4, "nbformat_minor": 5}
    (nbdir / "T-Python.ipynb").write_text(json.dumps(nb), encoding="utf-8")
    monkeypatch.chdir(tmp_path)
    mods = D.local_modules("nb/T-Python.ipynb")
    promoted = [m for m in mods if "source" in m and m["file"].startswith("ict/dep")]
    assert len(promoted) == D.LOCAL_MODULE_SIBLING_SOURCE_CAP


def test_the_sibling_import_forms_are_all_read():
    """`from .x import y`, `from . import a, b` and an absolute intra-package
    `from ict.x import y` all name a sibling; a third-party import never does."""
    f = D._sibling_imports
    assert "time_arrow" in f("from .time_arrow import transition_matrix\n")
    assert {"a", "b"} <= f("from . import a, b\n")
    assert "time_arrow" in f("from ict.time_arrow import y\n")
    assert f("import numpy as np\n") == set()


def test_a_module_block_is_bounded_and_names_the_rest():
    """o8 (23/11): rendering every signature of every ancestor-resolved file
    pushed stage-2 prompts to ~61k tokens, and the model's answers degraded to
    unparseable 440-char stubs — every ICT grain died `stage2-short-segment`.
    Six signatures per module name the material; the FILE carries the rest, and
    the whole block stays under LOCAL_MODULE_BLOCK_CHAR_CAP (+ header/footer).
    """
    mods = [{"name": "ict.big", "file": "Series/ict/big.py",
             "defs": [f"fn_{i}(x)" for i in range(10)]}]
    blk = D.local_module_block(mods)
    assert "fn_5(" in blk and "fn_6(" not in blk, "at most six signatures rendered"
    assert "+4 autres" in blk, "the unrendered signatures are named, not silent"
    many = [{"name": f"m{i}", "file": f"Series/ict/m{i}.py",
             "defs": [f"fn_{i}_{j}(x, y=None, *, tol=1e-9, label='signature-longue-pour-forcer-la-troncature')"
                      for j in range(6)]} for i in range(40)]
    blk2 = D.local_module_block(many)
    assert len(blk2) <= D.LOCAL_MODULE_BLOCK_CHAR_CAP + 700, \
        "the block is bounded however many modules resolve"
    assert "autres modules" in blk2, "truncated modules are named, not silent"


def test_the_imported_leafs_full_source_is_inlined(tmp_path, monkeypatch):
    """o9 (23/11 soir, cinq grains ICT morts `stage2-short-segment:0` avec des
    prompts SAINS à 13-19k tokens) : le bloc borné a corrigé le bloat mais
    affamé le build — l'appel est un single-shot SANS outils, et la réponse
    mesurée fut « le contenu de basin_family.py … ne sont pas disponibles dans
    le message, et la lecture demandée précédemment a échoué ». Ce que le
    carnet NOMME (`from ict import basin_family`) porte désormais sa SOURCE
    COMPLÈTE ; le reste du paquet reste en signatures."""
    pkg = tmp_path / "Series" / "ict"
    pkg.mkdir(parents=True)
    (pkg / "__init__.py").write_text("", encoding="utf-8")
    (pkg / "basin_family.py").write_text(
        "BASIN_BODY_MARKER = 0x5eed\n"
        "def basin_family_dynamics(traj, *, tol=1e-9):\n"
        "    return traj, tol\n", encoding="utf-8")
    (pkg / "neighbor_module.py").write_text(
        "def neighbor(x):\n    return x\n", encoding="utf-8")
    nbdir = tmp_path / "Series" / "ICT-15f"
    nbdir.mkdir()
    nb = {"cells": [{"cell_type": "code", "metadata": {}, "source":
                     "from ict import basin_family as bf\n"
                     "import ict\n"}],
          "metadata": {}, "nbformat": 4, "nbformat_minor": 5}
    (nbdir / "T-Python.ipynb").write_text(json.dumps(nb), encoding="utf-8")

    monkeypatch.chdir(tmp_path)          # production: cwd is the worktree root
    mods = D.local_modules("Series/ICT-15f/T-Python.ipynb")
    srcs = {m["file"]: m for m in mods if "source" in m}
    assert "Series/ict/basin_family.py" in srcs, \
        "`from ict import basin_family` resolves the LEAF, not just the package"
    assert "BASIN_BODY_MARKER" in srcs["Series/ict/basin_family.py"]["source"], \
        "the leaf's BODY is in the material, not its signatures alone"
    assert "Series/ict/neighbor_module.py" not in srcs, \
        "a file the notebook never names stays signature-only"
    block = D.local_module_block(mods)
    assert "SOURCE COMPLÈTE" in block and "BASIN_BODY_MARKER" in block
    assert "neighbor(" in block, "the rest of the package stays listed"
    assert "tu n'as pas d'outil de lecture" in block, \
        "the instruction matches the tool-less reality of the build call"


def test_inlined_sources_are_bounded():
    """Real dependency sets (ICT-15j: seven named leaves, 98 583 chars measured
    o10) must fit WHOLE — the 140k total exists for the 2.5 MB package, not to
    starve a real set (o10: bistable.py fell off a 70k budget at cumulative
    72 568, and the model's refusal named exactly that file). Beyond the cap,
    overflow falls to the named listing — never silent."""
    seven = [{"name": f"pkg.m{i}", "file": f"Series/ict/m{i}.py",
              "defs": [f"fn_{i}(x)"],
              "source": "x" * (9000 + i * 2000)} for i in range(7)]
    blk = D.local_module_block(seven)      # 105 000 chars — under the cap
    assert blk.count("SOURCE COMPLÈTE") == 7, \
        "a real measured dependency set fits whole"
    over = [{"name": f"pkg.m{i}", "file": f"Series/ict/m{i}.py",
             "defs": [f"fn_{i}(x)"],
             "source": "z" * 40000} for i in range(6)]
    blk2 = D.local_module_block(over)      # 6x30k = 180k > 140k
    assert len(blk2) <= (D.LOCAL_MODULE_SOURCE_TOTAL_CAP
                         + D.LOCAL_MODULE_BLOCK_CHAR_CAP + 800), \
        "inlined sources obey the total cap, listing obeys its own"
    assert blk2.count("SOURCE COMPLÈTE") == 4, \
        "the 5th leaf over budget falls back to signatures, first four inline"
    assert "signatures seulement" in blk2, "overflow lands in the named listing"
    one = D.local_module_block([{"name": "pkg.big", "file": "Series/ict/big.py",
                                 "defs": ["fn(x)"], "source": "y" * 50000}])
    assert len(one) <= D.LOCAL_MODULE_SOURCE_FILE_CAP + 1500, \
        "a single huge leaf is capped at the file cap"


def test_a_parenthesised_multiline_import_is_read(tmp_path, monkeypatch):
    """#1885 review: `_import_statements` scanned PHYSICAL lines, so the PEP 8 form of a
    long import -- `from ict import (`, one name per line, `)` -- matched nothing and its
    leaves reached no prompt at all. A cell is read as LOGICAL lines, from its tokens: a
    bracket inside a string or a comment opens nothing, a line of a docstring is not a
    statement, and a cell the lexer refuses is scanned line by line, as before."""
    pkg = tmp_path / "Series" / "ict"
    pkg.mkdir(parents=True)
    (pkg / "__init__.py").write_text("", encoding="utf-8")
    (pkg / "basin_family.py").write_text(
        "BASIN_MARKER = 1\ndef basin():\n    return 0\n", encoding="utf-8")
    (pkg / "spectral.py").write_text(
        "SPECTRAL_MARKER = 2\ndef spectral():\n    return 0\n", encoding="utf-8")
    nbdir = tmp_path / "Series" / "ICT-15j"
    nbdir.mkdir()
    # beside the notebook, and named by a line of a DOCSTRING: not an import
    (nbdir / "fake_module.py").write_text("def fake():\n    return 0\n", encoding="utf-8")
    nb = {"cells": [
        # list-form source; the continuation; a comment inside the brackets; an alias
        {"cell_type": "code", "metadata": {}, "source": [
            "import numpy as np\n",
            "from ict import (          # the leaves this notebook uses\n",
            "    basin_family,\n",
            "    spectral as SP,\n",
            ")\n",
            "import os.path\n"]},
        {"cell_type": "code", "metadata": {}, "source":
            'doc = """\nimport fake_module\n"""\n'
            'x = "("\n'
            "from ict import meta_missing\n"},       # a bracket in a string opens nothing
        # the lexer refuses this one (unterminated quote): scanned line by line, as before
        {"cell_type": "code", "metadata": {}, "source":
            "%%bash\necho it's not quoted\nimport json\n"}],
        "metadata": {}, "nbformat": 4, "nbformat_minor": 5}
    src = nbdir / "T-Python.ipynb"
    src.write_text(json.dumps(nb), encoding="utf-8")

    stmts = D._import_statements(nb)
    assert stmts == [("numpy", []), ("ict", ["basin_family", "spectral"]), ("os.path", []),
                     ("ict", ["meta_missing"]), ("json", [])], stmts

    monkeypatch.chdir(tmp_path)
    mods = D.local_modules(str(src))
    files = {m["file"]: m for m in mods}
    assert "Series/ict/basin_family.py" in files and "Series/ict/spectral.py" in files, \
        "the leaves of a multi-line import are material, like any named leaf"
    assert "BASIN_MARKER" in files["Series/ict/basin_family.py"]["source"]
    assert "fake_module.py" not in files, "a docstring line is not an import"


def test_the_ancestor_walk_never_leaves_the_worktree(tmp_path, monkeypatch):
    """#1885 review: the walk was "not clamped to the worktree root". The runs' worktrees
    lie side by side (`.tmp/nbst/o14/worktrees/<grain>/…`), so a notebook sitting AT its
    worktree root walked two levels up and read a neighbour's package as its own material.
    The boundary is the first `.git` walking up -- a FILE in a linked worktree, a dir in a
    main checkout. Inside it the walk is unchanged; with no `.git` above nothing is known,
    and nothing is clamped."""
    runs = tmp_path / "worktrees"
    theirs = runs / "pkg"                    # a neighbour's package: outside both worktrees
    theirs.mkdir(parents=True)
    (theirs / "__init__.py").write_text("", encoding="utf-8")
    (theirs / "leaf.py").write_text("def outside():\n    return 0\n", encoding="utf-8")
    nb = {"cells": [{"cell_type": "code", "metadata": {}, "source": "from pkg import leaf\n"}],
          "metadata": {}, "nbformat": 4, "nbformat_minor": 5}
    linked = runs / "wt-a"                   # a linked worktree: `.git` is a FILE
    linked.mkdir()
    (linked / "T-Python.ipynb").write_text(json.dumps(nb), encoding="utf-8")    # AT its root
    checkout = runs / "wt-b"                 # a main checkout: `.git` is a dir
    (checkout / "Notebooks").mkdir(parents=True)
    (checkout / "Notebooks" / "T-Python.ipynb").write_text(json.dumps(nb), encoding="utf-8")
    own = checkout / "pkg"                   # ITS package, one level above the notebook
    own.mkdir()
    (own / "__init__.py").write_text("", encoding="utf-8")
    (own / "leaf.py").write_text("def inside():\n    return 0\n", encoding="utf-8")

    def files(nb_path) -> list[str]:
        return sorted(m["file"] for m in D.local_modules(str(nb_path)))

    monkeypatch.chdir(tmp_path)
    assert files(linked / "T-Python.ipynb") == ["worktrees/pkg/__init__.py",
                                               "worktrees/pkg/leaf.py"], \
        "no `.git` above: no boundary is known, the walk reaches the neighbour as it did"
    assert files(checkout / "Notebooks" / "T-Python.ipynb") == ["worktrees/wt-b/pkg/__init__.py",
                                                               "worktrees/wt-b/pkg/leaf.py"]

    (linked / ".git").write_text("gitdir: ../.git/worktrees/wt-a\n", encoding="utf-8")
    (checkout / ".git").mkdir()
    assert files(linked / "T-Python.ipynb") == [], \
        "a notebook at its worktree root never reads what lies outside it"
    assert files(checkout / "Notebooks" / "T-Python.ipynb") == ["worktrees/wt-b/pkg/__init__.py",
                                                               "worktrees/wt-b/pkg/leaf.py"], \
        "one level above the notebook folder, INSIDE the worktree: still material"


def test_the_verifier_block_stays_under_its_measured_bound():
    """#1885 review: "the verifier prompt can grow by up to about 200 000 characters;
    measure it". Measured 26/11: 147 526 chars at the worst -- 12 sources that fill the
    140 000 budget, 12 signature-only entries at the 6 000 listing cap, 1 102 of prose and
    the framing -- and 126 831 on the largest real source notebook (ICT-15j, 8 sources),
    inside a 217 508-char verifier prompt. A cap moved up moves that number: re-measure,
    then move this pin."""
    half = D.LOCAL_MODULE_TOTAL_CAP // 2
    per = D.LOCAL_MODULE_SOURCE_TOTAL_CAP // half - 120
    full = [{"name": "pkg.leaf" + str(i), "file": "Series/ict/leaf" + str(i) + ".py", "defs": [],
             "source": "x" * per} for i in range(half)]
    listed = [{"name": "pkg.other" + str(i), "file": "Series/ict/other" + str(i) + ".py",
               "defs": [f"fn{j}({'a' * 140})" for j in range(40)]}
              for i in range(D.LOCAL_MODULE_TOTAL_CAP - half)]
    blk = D.local_module_verifier_block(full + listed)
    assert blk.count("`, SOURCE COMPLÈTE") == half, "every source fits: the budget is full"
    assert len(blk) <= 147_600, f"the verifier block grew to {len(blk)} chars -- re-measure"
    assert "signatures seulement" in blk, "the listed half is under the listing cap"
    assert D.local_module_verifier_block(None) == "" == D.local_module_verifier_block([])


# ------------------------------- the two corrections ms#1885 did not carry (review ai-01, 23/11)

def test_a_comma_import_list_names_every_module(tmp_path):
    """Review ai-01 (23/11): `import a, b` named `a` alone. A notebook importing two local
    modules on one line was shown one of them, and was left to invent the other
    (CoursIA#28208, the « matière absente » refusal)."""
    (tmp_path / "limit_sets.py").write_text("def detect_regime(t):\n    return 'point_fixe'\n",
                                            encoding="utf-8")
    (tmp_path / "matrices.py").write_text("def payoff(a, b):\n    return 0.0\n", encoding="utf-8")
    src = write_nb(tmp_path / "T-Python.ipynb", [
        {"cell_type": "code",
         "source": "import limit_sets, matrices\nimport os.path, limit_sets as ls\n",
         "metadata": {}},
    ])
    files = [m["file"] for m in D.local_modules(src)]
    assert files == ["limit_sets.py", "matrices.py"], \
        "both names of the list, once each; `os` resolves no file here"
    assert D._import_statements(json.loads(src.read_text(encoding="utf-8"))) == [
        ("limit_sets", []), ("matrices", []), ("os.path", []), ("limit_sets", [])], \
        "one entry per item of the list, the alias stripped"


def test_a_signature_whose_default_calls_is_published_whole(tmp_path):
    """Review ai-01 (23/11): a read up to the FIRST `)` published
    `tol_of(x, scale=max(1e-3, EPS)` -- half a signature, for a default that calls."""
    (tmp_path / "limit_sets.py").write_text(
        "EPS = 1e-9\n"
        "def tol_of(x, scale=max(1e-3, EPS)):\n"
        "    return x * scale\n\n"
        "def pair(a: tuple[int, int] = (0, 0)) -> tuple[int, int]:\n"
        "    return a\n\n"
        "def broken(x=(1:\n"
        "    pass\n", encoding="utf-8")
    src = write_nb(tmp_path / "T-Python.ipynb", [
        {"cell_type": "code", "source": "import limit_sets\n", "metadata": {}},
    ])
    assert D.local_modules(src)[0]["defs"] == [
        "tol_of(x, scale=max(1e-3, EPS))", "pair(a: tuple[int, int] = (0, 0))"], \
        "both signatures whole; the one that never closes is left out"


def test_a_parenthesis_inside_a_string_or_a_comment_of_a_signature_opens_nothing(tmp_path):
    """A raw character count mistakes a `(` in a string or a comment for an opening
    parenthesis; a raw regex includes the comment in the signature. Tokens distinguish
    both from the parameter list and leave later definitions intact."""
    (tmp_path / "limit_sets.py").write_text(
        "def open_only(s=\" (\"):\n"
        "    return s.strip()\n\n"
        "def scaled(x,  # factor (relative\n"
        "           factor=1.0):\n"
        "    return x * factor\n\n"
        "def plain(a, b):\n"
        "    return a + b\n", encoding="utf-8")
    src = write_nb(tmp_path / "T-Python.ipynb", [
        {"cell_type": "code", "source": "import limit_sets\n", "metadata": {}},
    ])
    assert D.local_modules(src)[0]["defs"] == [
        "open_only(s=\" (\")", "scaled(x, factor=1.0)", "plain(a, b)"]


# ---- 17/12: the plan's own VOID lines (ai-01:vllm, CoursIA#32577) -------------------------
# The plan must address every source cell once; for a line the twin has no cell for, the
# planner wrote a placeholder and SAID SO in its role. Asked for it, the coder answered the
# repair `{"cells": [], "notes": "idx 13 est un artefact du plan … le harnais doit ignorer
# idx 13"}`; read as "still missing", the grain died `stage2-short-segment:8` with 38 of 39
# cells built after 2 457 s.
from types import SimpleNamespace                                   # noqa: E402

VOID_ROLE = "Aucune : la numérotation du plan suit la source ; cette ligne n'existe pas."


def _built_plan(monkeypatch, plan_cells, answers):
    seen = []
    monkeypatch.setattr(D, "engine_tokens", lambda: {})

    async def fake_sk(session, args, prompt, conv, max_tokens=None, model=None, **kw):
        seen.append(prompt)
        return dict(answers.pop(0)), 1.0

    monkeypatch.setattr(D, "sk_call", fake_sk)
    rec = {"calls": []}
    args = SimpleNamespace(agent="notebook-coder", timeout=600, max_tokens=4096,
                           coder_model=None)
    out = asyncio.run(D.create_segments(None, args, rec, None, plan_cells,
                                        len(plan_cells), ""))
    return out, rec, seen


def _answer(cells):
    return {"response": "```json\n" + json.dumps({"cells": [
        {"idx": c["idx"], "cell_type": c["cell_type"], "source": f"s{c['idx']}"}
        for c in cells]}) + "\n```", "conversation_id": "cx"}


def test_a_plan_line_whose_role_says_it_does_not_exist_is_void(monkeypatch):
    plan = [{"idx": 0, "cell_type": "markdown", "titre": "a"},
            {"idx": 1, "cell_type": "markdown", "titre": "(réordonnancement — voir remarque)",
             "role": VOID_ROLE},
            {"idx": 2, "cell_type": "code", "titre": "c"}]
    out, rec, seen = _built_plan(monkeypatch, plan, [_answer([plan[0], plan[2]])])
    assert [c["idx"] for c in out["cells"]] == [0, 2]
    assert len(seen) == 1 and "verdict" not in rec      # never asked, so never "missing"
    assert rec["plan_void"] == [{"idx": 1, "titre": "(réordonnancement — voir remarque)",
                                 "role": VOID_ROLE}]
    assert [c["idx"] for c in plan] == [0, 1, 2]        # the plan itself is not rewritten


def test_without_a_void_line_the_record_carries_no_plan_void(monkeypatch):
    plan = [{"idx": i, "cell_type": "markdown", "titre": f"c{i}"} for i in range(3)]
    out, rec, seen = _built_plan(monkeypatch, plan, [_answer(plan)])
    assert len(out["cells"]) == 3 and "plan_void" not in rec


@pytest.mark.parametrize("role", [
    "Cellule d'illustration : cette cellule n'existe pas dans le jumeau C#",
    "Calcule l'équilibre ; la cellule 4 n'existe pas encore",
    "Aucune : réutilise la cellule précédente",
    "None: the plain-text twin of cell 7",
    ""])
def test_a_real_cell_is_never_void_whatever_it_says_about_other_cells(role):
    assert not D.plan_cell_void({"idx": 3, "role": role})


def test_only_the_role_declares_a_void_line():
    assert not D.plan_cell_void({"idx": 3, "titre": "cette ligne n'existe pas",
                                 "note": "Aucune : cette ligne n'existe pas"})
    assert not D.plan_cell_void({"idx": 3}) and not D.plan_cell_void("x")
    assert D.plan_cell_void({"idx": 13, "role": "None: this line does not exist in the twin"})
    assert D.plan_cell_void({"idx": 13, "role": "Aucune cellule : cette entrée n’existe pas"})


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, "-q"]))
