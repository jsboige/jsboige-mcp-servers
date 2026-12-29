# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# NEW in this tree (27/12): no jsboige/vllm original. The failure class it pins (a C# port
# printing computed values at the decimal comma although its Python twin prints them at the
# point) was measured on the CoursIA C# lot 29, #34984, ai-01:vllm conveyor, 26-27/12.
# -----------------------------------------------------------------------------
"""culture-decimal gate (27/12, CoursIA lot 29): the MLC-04b port pinned its culture with
`CultureInfo.CurrentCulture` / `CurrentUICulture` and printed its computed values at the
decimal comma (46 read by this gate on the refused build, 42 by its first pattern); the
independent verifier rejected it. The gate compares, cell by cell, what the port prints at
the comma with what the twin prints at the point."""
import importlib.util
import json
from pathlib import Path

import pytest

pytest.importorskip("mcp")

_DRV = Path(__file__).resolve().parent / "nb_coder_driver.py"
_spec = importlib.util.spec_from_file_location("nbcd_culture", _DRV)
nbcd = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(nbcd)

CS_REL = "MyIA.AI.Notebooks/X/Serie-04-Canal-CSharp.ipynb"
RS_REL = "MyIA.AI.Notebooks/X/Serie-04-Canal-Rust.ipynb"


def _nb(p: Path, cells: list, kernel: str) -> Path:
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps({"cells": cells, "nbformat": 4, "nbformat_minor": 5,
                             "metadata": {"kernelspec": {"name": kernel, "language": kernel}}}),
                 encoding="utf-8")
    return p


def _code(outputs: list, source: str = "x") -> dict:
    return {"cell_type": "code", "source": source, "outputs": outputs, "metadata": {},
            "execution_count": 1}


def _out(text, name="stdout", kind="stream") -> dict:
    if kind == "stream":
        return {"output_type": "stream", "name": name, "text": text}
    return {"output_type": "execute_result", "metadata": {}, "execution_count": 1,
            "data": {"text/plain": text}}


def _md(text="# t") -> dict:
    return {"cell_type": "markdown", "source": text, "metadata": {}}


def _run(tmp_path, src_cells, built_cells, rel=CS_REL, create=True):
    src = _nb(tmp_path / "s.ipynb", src_cells, "python")
    built = _nb(tmp_path / "b.ipynb", built_cells, ".net-csharp")
    return src, built, nbcd.run_gates(src, built, create_mode=create, rel=rel)


def _gate(gates, name):
    return next((g for g in gates if g["gate"] == name), None)


def test_a_value_printed_at_the_comma_where_the_twin_prints_it_at_the_point_fails(tmp_path):
    src, built, gates = _run(
        tmp_path,
        [_code([_out("Baseline classe majoritaire : 0.626\nseul : 0.912\n")]),
         _code([_out("epsilon = 0.073  (accuracy train 0.927)\n")])],
        [_code([_out("Baseline classe majoritaire : 0,626\nseul : 0,912\n")]),
         _code([_out("epsilon = 0,073  (accuracy train 0,927)\n"), _out("0,912\n", "stderr")])])
    g = _gate(gates, "culture-decimal")
    assert g["ok"] is False and g["detail"]["measured"] is True
    assert g["detail"]["cells"] == [0, 1]
    texts = [f["text"] for f in g["detail"]["findings"]]
    assert texts[0] == ("cellule 0 : « 0,626 », « 0,912 » à virgule décimale, que le jumeau "
                        "imprime au point : « 0.626 », « 0.912 » — la culture du fil "
                        "d'exécution est celle de la machine, pas la culture invariante")
    assert "« 0,073 », « 0,927 »" in texts[1]                 # stderr is not judged


def test_a_port_whose_values_are_at_the_point_passes(tmp_path):
    _src, _built, gates = _run(
        tmp_path,
        [_code([_out("accuracy : 0.850\n")])],
        [_code([_out("accuracy : 0.850\n", kind="result"),
                _out("(109,15): warning CS8632\n", "stderr")])])
    g = _gate(gates, "culture-decimal")
    assert g is not None and g["ok"] is True and g["detail"]["findings"] == []


def test_a_comma_that_matches_nothing_of_the_twin_in_that_cell_is_prose(tmp_path):
    # French prose of the port, the twin printing other numbers: nothing is compared, so
    # nothing is claimed -- and a match in ANOTHER cell does not reach this one
    _src, _built, gates = _run(
        tmp_path,
        [_code([_out("seuil : 0.5\n")]), _code([_out("k = 3\n")])],
        [_code([_out("un peu en dessous de 2,5 fois)\n")]), _code([_out("voir 0,5 ci-dessus\n")]),
         _code([_out("3\n")])])
    g = _gate(gates, "culture-decimal")
    assert g["ok"] is True and g["detail"]["cells"] == []


def test_prose_of_the_port_at_the_comma_where_the_twin_cell_prints_the_value(tmp_path):
    # the measured case of lot 29 (MLC-04b, cell 6): a prose line the port formats itself
    # prints « 0,5 » where the twin's same cell prints 0.5 -- text parity, judged too
    _src, _built, gates = _run(
        tmp_path, [_code([_out("seuil : 0.5\n")])],
        [_code([_out("un peu en dessous de 0,5)\n")])])
    g = _gate(gates, "culture-decimal")
    assert g["ok"] is False and g["detail"]["cells"] == [0]
    assert "« 0,5 » à virgule décimale, que le jumeau imprime au point : « 0.5 »" \
        in g["detail"]["findings"][0]["text"]


def test_a_thousands_separator_is_not_a_decimal_comma(tmp_path):
    _src, _built, gates = _run(
        tmp_path, [_code([_out("total 1234.56\n")])],
        [_code([_out("total 1,234.56\n")]), _code([_out("n = 1,000 000\n")])])
    assert _gate(gates, "culture-decimal")["ok"] is True


def test_the_gate_is_charged_on_a_csharp_port_from_a_python_twin_only(tmp_path):
    cells = ([_code([_out("accuracy : 0.850\n")])], [_code([_out("accuracy : 0,850\n")])])
    assert _gate(_run(tmp_path, *cells, create=False)[2], "culture-decimal") is None
    assert _gate(_run(tmp_path, *cells, rel=RS_REL)[2], "culture-decimal") is None


def test_a_number_followed_by_a_point_of_prose_is_judged(tmp_path):
    """Review of 27/12 on jsboige-mcp-servers#2484: closed by `(?![\\d.,])`, the pattern let
    « 3,14. » escape -- a number followed by a point was not captured."""
    _src, _built, gates = _run(
        tmp_path, [_code([_out("La moyenne vaut 3.14.\nEcart type 0.92 %\n")])],
        [_code([_out("La moyenne vaut 3,14.\nEcart type 0,92 %\n")])])
    g = _gate(gates, "culture-decimal")
    assert g["ok"] is False and g["detail"]["cells"] == [0]
    assert "« 3,14 », « 0,92 » à virgule décimale, que le jumeau imprime au point : « 3.14 », « 0.92 »" \
        in g["detail"]["findings"][0]["text"]


def test_a_number_grouped_by_thousands_is_compared_digit_to_digit(tmp_path):
    """Same review: « 1 234,56 » was read « 234,56 », compared to « 1234.56 », and passed.
    The thousands separator (a space, narrow or not, or a point) is not compared."""
    port_twin = [("Prix moyen : 1\u202f234,56 EUR\n", "Prix moyen : 1234.56 EUR\n"),
                 ("Prix moyen : 1 234,56 EUR\n", "Prix moyen : 1,234.56 EUR\n"),
                 ("Prix moyen : 1 234,56 EUR\n", "Prix moyen : 1 234.56 EUR\n"),
                 ("Prix moyen : 1.234,56 EUR\n", "Prix moyen : 1234.56 EUR\n")]
    for port, twin in port_twin:
        _src, _built, gates = _run(tmp_path, [_code([_out(twin)])], [_code([_out(port)])])
        g = _gate(gates, "culture-decimal")
        assert g["ok"] is False and g["detail"]["cells"] == [0], (port, twin)
        assert f"« {port.split(': ', 1)[1].split(' EUR')[0]} » à virgule décimale, que le jumeau " \
            "imprime au point : « 1234.56 »" in g["detail"]["findings"][0]["text"], (port, twin)
    # the same number at the point on both sides, grouped or not, passes
    _src, _built, gates = _run(tmp_path, [_code([_out("Prix moyen : 1,234.56 EUR\n")])],
                               [_code([_out("Prix moyen : 1\u202f234.56 EUR\n")])])
    assert _gate(gates, "culture-decimal")["ok"] is True


def test_the_gate_says_unmeasured_when_no_cell_is_compared(tmp_path):
    """Same review: `measured: True` and `ok: True` came back even when no cell had been
    compared (a twin never executed, cells answering no code cell of the twin). Nothing
    compared is not an agreement: the gate is then listed with the unmeasured ones."""
    _src, _built, gates = _run(tmp_path, [_code([])], [_code([_out("accuracy : 0,850\n")])])
    g = _gate(gates, "culture-decimal")
    assert g["ok"] is True and g["detail"]["measured"] is False and g["detail"]["compared"] == 0
    assert "aucune cellule comparée" in g["detail"]["note"]
    measured, unmeasured = nbcd.split_gates(gates)
    assert "culture-decimal" in unmeasured and "culture-decimal" not in measured
    # a markdown cell of the twin answers no code cell of the port
    _src, _built, gates = _run(tmp_path, [_md("le texte"), _md("la suite")],
                               [_code([_out("accuracy : 0,850\n")])])
    assert _gate(gates, "culture-decimal")["detail"]["measured"] is False
    # two cells compared out of three: measured, and the count says how many
    _src, _built, gates = _run(tmp_path, [_code([_out("accuracy : 0.850\n")]), _code([_out("ok\n")])],
                               [_code([_out("accuracy : 0.850\n")]), _code([_out("ok\n")]),
                                _code([_out("fin\n")])])
    g = _gate(gates, "culture-decimal")
    assert g["ok"] is True and g["detail"]["measured"] is True and g["detail"]["compared"] == 2
    assert "note" not in g["detail"]


def test_a_failed_culture_gate_is_repairable_with_the_two_assignments():
    rec = {"gates": [{"gate": "culture-decimal", "ok": False,
                      "detail": {"measured": True, "cells": [8],
                                 "findings": [{"cell": 8, "text": "cellule 8 : « 0,626 »"}]}}]}
    out = nbcd.gate_repair_findings(rec)
    assert len(out) == 1 and out[0]["cell"] == 8 and out[0]["severity"] == "major"
    d = out[0]["detail"]
    assert d.startswith("porte culture-decimal en échec — ")
    for needle in ("CultureInfo.DefaultThreadCurrentCulture = CultureInfo.InvariantCulture;",
                   "CultureInfo.DefaultThreadCurrentUICulture = CultureInfo.InvariantCulture;",
                   "using System.Globalization;", "ne se retouchent jamais à la main"):
        assert needle in d, needle
    assert "culture-decimal" not in nbcd._GATE_NON_REPAIRABLE


def test_the_conventions_name_the_gate_and_the_measure():
    text = nbcd.read_conventions(str(nbcd.CONVENTIONS))
    for needle in ("porte `culture-decimal`", "46 valeurs calculées à virgule",
                   "42 par le premier motif de la porte", "6 cellules sur 15 comparées",
                   "60 et 11 valeurs", "10 avertissements"):
        assert needle in text, needle
