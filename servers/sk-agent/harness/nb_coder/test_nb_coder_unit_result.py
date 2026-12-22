# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Copied verbatim from jsboige/vllm @ 7a09e1caec22441d9402ab25a222206c8905bfe1
# original path: myia_vllm/scripts/adoption/nb_coder/test_nb_coder_unit_result.py
# Source of truth is THIS tree since the 22/11 cutover (#4781): fix bugs here. The
# jsboige/vllm copy is frozen at the SHA above: never re-copy it over this tree.
# -----------------------------------------------------------------------------
"""unit-result gate (21/11): a Rust port whose cell ends with a block displays a bare `()`
under evcxr. 11 of 34 verifier traces rejected a port for it; the gate catches it after
execution and routes it to the repair loop with the measured `};` remedy."""
import importlib.util
import json
import sys
from pathlib import Path

import pytest

pytest.importorskip("mcp")

_DRV = Path(__file__).resolve().parent / "nb_coder_driver.py"
_spec = importlib.util.spec_from_file_location("nbcd_unitres", _DRV)
nbcd = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(nbcd)


def _nb(p: Path, cells: list) -> Path:
    p.write_text(json.dumps({"cells": cells, "nbformat": 4, "nbformat_minor": 5,
                             "metadata": {}}), encoding="utf-8")
    return p


def _code(outputs: list, source: str = "x") -> dict:
    return {"cell_type": "code", "source": source, "outputs": outputs, "metadata": {},
            "execution_count": 1}


def _unit(text="()"):
    return {"output_type": "execute_result", "execution_count": 1,
            "data": {"text/plain": text}, "metadata": {}}


def _stream(text):
    return {"output_type": "stream", "name": "stdout", "text": text}


def _gate(gates, name):
    return next(g for g in gates if g["gate"] == name)


def test_bare_unit_after_output_fails(tmp_path):
    src = _nb(tmp_path / "s.ipynb", [_code([_stream("1\n2\n")], "for i in r: print(i)")])
    built = _nb(tmp_path / "b.ipynb",
                [_code([_stream("1\n2\n"), _unit()], "for i in 1..3 { println!(\"{i}\"); }")])
    g = _gate(nbcd.run_gates(src, built, create_mode=True), "unit-result")
    assert g["ok"] is False
    assert g["detail"]["cells"] == [0]
    assert "« () »" in g["detail"]["findings"][0]["text"]


def test_unit_with_whitespace_and_list_text_fails(tmp_path):
    src = _nb(tmp_path / "s.ipynb", [_code([])])
    built = _nb(tmp_path / "b.ipynb", [_code([_unit(["()", "\n"])])])
    assert _gate(nbcd.run_gates(src, built), "unit-result")["ok"] is False


def test_real_values_and_streams_pass(tmp_path):
    src = _nb(tmp_path / "s.ipynb", [_code([]), _code([]), _code([])])
    built = _nb(tmp_path / "b.ipynb", [
        _code([_unit("(1, 2)")]),                          # a real tuple value
        _code([_stream("()\n")]),                          # printed, not the unit result
        _code([{"output_type": "execute_result", "execution_count": 1, "metadata": {},
                "data": {"text/plain": "()", "text/html": "<b>()</b>"}}]),  # rich value
    ])
    assert _gate(nbcd.run_gates(src, built), "unit-result")["ok"] is True


def test_unit_already_in_twin_is_not_charged(tmp_path):
    src = _nb(tmp_path / "s.ipynb", [_code([_unit()])])
    built = _nb(tmp_path / "b.ipynb", [_code([_unit()])])
    g = _gate(nbcd.run_gates(src, built), "unit-result")
    assert g["ok"] is True and g["detail"]["cells"] == []


def test_markdown_cell_never_flagged(tmp_path):
    src = _nb(tmp_path / "s.ipynb", [])
    md = {"cell_type": "markdown", "source": "()", "metadata": {},
          "outputs": [_unit()]}
    built = _nb(tmp_path / "b.ipynb", [md])
    assert _gate(nbcd.run_gates(src, built), "unit-result")["ok"] is True


def test_gate_routes_to_repair_with_semicolon_remedy(tmp_path):
    src = _nb(tmp_path / "s.ipynb", [_code([]), _code([])])
    built = _nb(tmp_path / "b.ipynb", [_code([]), _code([_unit()])])
    rec = {"gates": nbcd.run_gates(src, built)}
    findings = nbcd.gate_repair_findings(rec)
    hits = [f for f in findings if "unit-result" in f["detail"]]
    assert len(hits) == 1 and hits[0]["cell"] == 1
    assert "`};`" in hits[0]["detail"]
    assert "unit-result" not in nbcd._GATE_NON_REPAIRABLE


def test_unit_beside_a_figure_fails(tmp_path):
    fig = {"output_type": "execute_result", "execution_count": 1, "metadata": {},
           "data": {"image/svg+xml": "<svg/>", "text/plain": "()"}}
    alone = {**fig, "data": {"image/svg+xml": "<svg/>"}}
    src = _nb(tmp_path / "s.ipynb", [_code([]), _code([])])
    built = _nb(tmp_path / "b.ipynb", [_code([fig]), _code([alone])])
    assert _gate(nbcd.run_gates(src, built), "unit-result")["detail"]["cells"] == [0]


SEALED = {
    "for": 'let v = [1, 2];\nfor x in v {\n    println!("{x}");\n}',
    "comment after": "for x in 0..2 { f(x); } // fin\n",
    "brace in a string": 'for x in 0..2 { println!("}} {x} {{"); }',
    "label": "'a: for x in 0..2 { if x == 1 { break 'a; } }",
    "if else": 'if a > 0 {\n    println!("oui");\n} else {\n    println!("non");\n}',
    "if alone": "let a = 1;\nif a > 0 { f(a); }",
    "nested": 'if a { for x in 0..2 { f(x); } } else { println!("non"); }',
    "bare block": "{\n    let y = 2;\n    f(y);\n}",
    "match blocks": 'match r {\n    Ok(v) => { f(v); }\n    Err(e) => { eprintln!("{e}"); }\n}',
    "match print": 'match r {\n    Ok(v) => { f(v); }\n    Err(e) => eprintln!("{}", e),\n}',
    "return in a closure": "{\n    let g = |x: i32| { if x > 0 { return 1; } 2 };\n    f(g(1));\n}",
    "break in a loop": "{\n    loop { break; }\n    f(1);\n}",
    "after an item": "fn g() -> i32 { 3 }\nfor x in 0..g() { f(x); }",
    "after a dependency": ':dep serde = "1"\nfor x in 0..2 { f(x); }',
}
KEPT = {
    "already sealed": "for x in 0..2 { f(x); };",
    "function": "fn g() {\n    f(1);\n}",
    "impl for": "impl Display for P {\n    fn fmt(&self) { f(1); }\n}",
    "struct": "struct P {\n    x: i32,\n}",
    "value of an if": "if a > 0 { 1 } else { 2 }",
    "struct value": "P { x: 1 }",
    "value beside a panic": 'match r { Ok(v) => v, Err(e) => { panic!("{e}"); } }',
    "value beside a return": "if a > 0 { v } else { return; }",
    "value beside an exit": "if a > 0 { v } else { std::process::exit(1); }",
    "loop value": "loop { n += 1; if n > 3 { break n; } }",
    "match values": "match r { Ok(v) => { v + 1 } Err(_) => { 0 } }",
    "expression": "x + 1",
    "empty": "",
}


@pytest.mark.parametrize("name", sorted(SEALED))
def test_a_unit_block_is_sealed(name):
    src = SEALED[name]
    out = nbcd._rust_hygiene().seal_unit_tail(src)
    at = nbcd._rust_hygiene().split_rust(src)[0].rstrip().rfind("}") + 1
    assert out == src[:at] + ";" + src[at:]
    assert nbcd._rust_hygiene().seal_unit_tail(out) == out


@pytest.mark.parametrize("name", sorted(KEPT))
def test_a_block_that_may_be_the_display_is_left_alone(name):
    assert nbcd._rust_hygiene().seal_unit_tail(KEPT[name]) == KEPT[name]


def _rust_nb(p: Path, sources: list, language="rust") -> Path:
    p.write_text(json.dumps({"cells": [_code([], s) for s in sources], "nbformat": 4,
                             "nbformat_minor": 5,
                             "metadata": {"kernelspec": {"name": language, "language": language,
                                                         "display_name": language}}}),
                 encoding="utf-8")
    return p


def test_the_tails_are_sealed_before_an_execution_of_a_creation(tmp_path):
    nb = _rust_nb(tmp_path / "b.ipynb", [["for x in 0..2 {\n", "    f(x);\n", "}"], "x + 1"])
    rec = {"create_mode": {"target": "a/B-Rust.ipynb"}}
    assert nbcd.seal_rust_tails(nb, rec, "3-execute") == [0]
    cells = json.loads(nb.read_text(encoding="utf-8"))["cells"]
    assert cells[0]["source"] == ["for x in 0..2 {\n", "    f(x);\n", "};"]
    assert cells[1]["source"] == "x + 1"
    assert rec["unit_tails"] == [{"stage": "3-execute", "cells": [0]}]
    assert nbcd.seal_rust_tails(nb, rec, "again") == []


def test_an_edited_notebook_and_another_language_are_left_alone(tmp_path):
    src = ["for x in 0..2 { f(x); }"]
    edited = _rust_nb(tmp_path / "e.ipynb", src)
    other = _rust_nb(tmp_path / "o.ipynb", src, language="C#")
    before = edited.read_bytes(), other.read_bytes()
    assert nbcd.seal_rust_tails(edited, {}, "3-execute") == []
    assert nbcd.seal_rust_tails(other, {"create_mode": {"target": "x"}}, "3-execute") == []
    assert (edited.read_bytes(), other.read_bytes()) == before


def test_every_execution_of_a_build_is_preceded_by_the_sealing():
    import re
    text = _DRV.read_text(encoding="utf-8")
    calls = [m.start() for m in re.finditer(r"await execute_cells\(", text)]
    assert len(calls) == 4
    for at in calls:
        assert "seal_rust_tails(" in text[max(0, at - 260):at]
