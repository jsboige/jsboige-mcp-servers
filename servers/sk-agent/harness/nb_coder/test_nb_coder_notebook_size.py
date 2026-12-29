# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# NEW in this tree (27/12): no jsboige/vllm original. The failure class it pins (a C# port
# that writes one `<rect>` per mesh of a decision-boundary grid) was measured on the
# CoursIA C# lot 29, #34983 and #34985, ai-01:vllm conveyor, 26-27/12.
# -----------------------------------------------------------------------------
"""notebook-size gate + GRILLE rule (27/12, CoursIA lot 29): two C# ports wrote one
`<rect>` per mesh of a decision-boundary grid -- 11.6 Mo executed each, 10.2 Mo and 10.1
Mo of it SVG, 115 221 and 120 032 `<rect>` -- for figures their Python twin draws in
notebooks of 0.9 Mo and 0.6 Mo. The gate stops an executed port heavier than max(2 Mo,
twice its Python twin) before the verifier; the rule gives the coder the idiom (one
`<path>` per class); the conventions carry it too."""
import importlib.util
import json
from pathlib import Path

import pytest

pytest.importorskip("mcp")

_DRV = Path(__file__).resolve().parent / "nb_coder_driver.py"
_spec = importlib.util.spec_from_file_location("nbcd_nbsize", _DRV)
nbcd = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(nbcd)

CS_REL = "MyIA.AI.Notebooks/X/Serie-04-Canal-CSharp.ipynb"
MB = 1024 * 1024


def _nb(p: Path, cells: list, kernel: str = "python") -> Path:
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps({"cells": cells, "nbformat": 4, "nbformat_minor": 5,
                             "metadata": {"kernelspec": {"name": kernel, "language": kernel}}}),
                 encoding="utf-8")
    return p


def _code(outputs: list, source: str = "x") -> dict:
    return {"cell_type": "code", "source": source, "outputs": outputs, "metadata": {},
            "execution_count": 1}


def _md(text="# t") -> dict:
    return {"cell_type": "markdown", "source": text, "metadata": {}}


def _svg(rects: int) -> dict:
    body = "".join(f'<rect x="{i}" y="1" width="1" height="1" fill="#4575B4"/>' for i in range(rects))
    return {"output_type": "display_data", "metadata": {},
            "data": {"image/svg+xml": f"<svg xmlns='http://www.w3.org/2000/svg'>{body}</svg>"}}


def _stream(text) -> dict:
    return {"output_type": "stream", "name": "stdout", "text": text}


def _gate(gates, name):
    return next((g for g in gates if g["gate"] == name), None)


def _run(tmp_path, src_cells, built_cells, rel=CS_REL, create=True, src_kernel="python"):
    src = _nb(tmp_path / "s.ipynb", src_cells, src_kernel)
    built = _nb(tmp_path / "b.ipynb", built_cells, ".net-csharp")
    return src, built, nbcd.run_gates(src, built, create_mode=create, rel=rel)


def test_a_port_heavier_than_two_megabytes_fails_with_the_cells_that_weigh(tmp_path):
    _src, _built, gates = _run(tmp_path, [_md("source"), _code([_stream("ok\n")])],
                               [_md("port"), _code([_stream("ok\n")]),
                                _code([_svg(40_000)]), _code([_svg(28_800)])])
    g = _gate(gates, "notebook-size")
    assert g["ok"] is False and g["detail"]["measured"] is True
    assert g["detail"]["limit"] == 2 * MB and g["detail"]["bytes"] > 2 * MB
    assert g["detail"]["cells"] == [2, 3]                      # the heaviest first
    texts = [f["text"] for f in g["detail"]["findings"]]
    assert len(texts) == 2 and texts[0].startswith("cellule 2 : ")
    assert " Ko de sorties, dont " in texts[0] and " Ko de SVG" in texts[0]
    assert "40000 éléments `<rect>`" in texts[0] and "28800 éléments `<rect>`" in texts[1]
    assert "maille par maille" in texts[0] and "maille par maille" in texts[1]


def test_a_port_under_the_ceiling_passes_and_names_no_cell(tmp_path):
    _src, _built, gates = _run(tmp_path, [_code([_svg(3_000)])],
                               [_code([_stream("ok\n"), _svg(7_203)]), _code([_svg(4)])])
    g = _gate(gates, "notebook-size")
    assert g["ok"] is True and g["detail"]["cells"] == [] and g["detail"]["findings"] == []


def test_a_frame_of_a_few_rectangles_is_not_called_a_grid(tmp_path):
    # the weight is elsewhere (a long text output beside a 17-<rect> frame): the finding
    # states the weights alone; the word "grid" is said only from _GRID_RECT_MIN on
    heavy_text = _stream("x" * (2 * MB + 10_000))
    _src, _built, gates = _run(tmp_path, [_code([_stream("a\n")])],
                               [_code([heavy_text, _svg(17)]), _code([_svg(600)])])
    g = _gate(gates, "notebook-size")
    assert g["ok"] is False and g["detail"]["cells"] == [0, 1]
    texts = {f["cell"]: f["text"] for f in g["detail"]["findings"]}
    assert texts[0].startswith("cellule 0 : ") and "17 éléments `<rect>`" in texts[0]
    assert "maille par maille" not in texts[0]                # not a grid: no remedy word
    assert texts[1].count("<rect>`") == 1 and "600 éléments `<rect>`" in texts[1]
    assert "maille par maille" in texts[1]


def test_the_ceiling_follows_a_twin_that_is_heavier(tmp_path):
    # a faithful port of a twin that carries raster images is not refused at 2 Mo
    png = "iVBORw0KGgoAAAANSUhEUg" * 80_000                    # ~1.8 Mo in one output
    twin_fig = {"output_type": "display_data", "metadata": {}, "data": {"image/png": png}}
    _src, _built, gates = _run(tmp_path, [_code([twin_fig])], [_code([_svg(40_000)])])
    g = _gate(gates, "notebook-size")
    assert g["detail"]["twin_bytes"] > MB
    assert g["detail"]["limit"] == 2 * g["detail"]["twin_bytes"]
    assert g["detail"]["bytes"] > 2 * MB and g["ok"] is True


def test_the_gate_is_charged_on_a_creation_from_a_python_twin_only(tmp_path):
    cells = ([_code([_stream("a\n")])], [_code([_svg(40_000)])])
    assert _gate(_run(tmp_path, *cells, create=False)[2], "notebook-size") is None
    assert _gate(_run(tmp_path, *cells, src_kernel="rust")[2], "notebook-size") is None


def test_a_port_that_weighs_beside_the_outputs_names_that_cell(tmp_path):
    """Review of 27/12 on jsboige-mcp-servers#2484: the finding list was empty, or named a
    cell of a few bytes of output, when the weight sat in a cell's source or in an
    attachment. That cell is named, whatever its type, and the finding says where the
    weight is."""
    data = "x" * (2 * MB + 10_000)
    joined = {"cell_type": "raw", "source": "a", "metadata": {},
              "attachments": {"data.bin": {"application/octet-stream": data}}}
    _src, _built, gates = _run(tmp_path, [_code([_stream("ok\n")])],
                               [_md("port"), joined, _code([_stream("ok\n")]), _code([_stream("fait\n")])])
    g = _gate(gates, "notebook-size")
    assert g["ok"] is False and g["detail"]["cells"] == [1]
    text = g["detail"]["findings"][0]["text"]
    assert text.startswith("cellule 1 (raw) : ") and " Ko dans la cellule : " in text
    assert "le poids est dans la source de la cellule ou dans une pièce jointe, pas dans les sorties" in text
    assert "de sorties," not in text and "<rect>" not in text and "note" not in g["detail"]
    # the same weight written in the source of a code cell
    written = _code([_stream("2049\n")], source='var data = "' + data + '";')
    _src, _built, gates = _run(tmp_path, [_code([_stream("2049\n")])],
                               [_md("port"), _code([_stream("ok\n")]), written])
    g = _gate(gates, "notebook-size")
    assert g["ok"] is False and g["detail"]["cells"] == [2]
    assert g["detail"]["findings"][0]["text"].startswith("cellule 2 (code) : ")
    assert ", dont 0 Ko de sorties : le poids est dans la source" in g["detail"]["findings"][0]["text"]
    # a cell that weighs there is named beside the outputs that weigh too
    _src, _built, gates = _run(tmp_path, [_code([_stream("a\n")])],
                               [_code([_svg(40_000)]), joined])
    g = _gate(gates, "notebook-size")
    assert g["ok"] is False and g["detail"]["cells"] == [0, 1]
    texts = [f["text"] for f in g["detail"]["findings"]]
    assert texts[0].startswith("cellule 0 : ") and " Ko de sorties" in texts[0]
    assert texts[1].startswith("cellule 1 (raw) : ")
    # a cell whose outputs carry its own weight is told of its outputs, its source long or not;
    # and a long source beside a heavy figure is not named: it is not where the weight is
    long_source = _code([_svg(40_000)], source="var x = 1;\n" * 2000)          # 20 Ko of source
    _src, _built, gates = _run(tmp_path, [_code([_stream("a\n")])], [long_source])
    g = _gate(gates, "notebook-size")
    assert g["ok"] is False and g["detail"]["cells"] == [0]
    assert g["detail"]["findings"][0]["text"].startswith("cellule 0 : ")
    _src, _built, gates = _run(tmp_path, [_code([_stream("a\n")])],
                               [_code([_svg(40_000)]), _code([_stream("ok\n")], source="var y = 2;\n" * 2000)])
    g = _gate(gates, "notebook-size")
    assert g["ok"] is False and g["detail"]["cells"] == [0]


def test_a_failed_size_gate_is_repairable_with_the_idiom():
    rec = {"gates": [{"gate": "notebook-size", "ok": False,
                      "detail": {"measured": True, "bytes": 12_157_085, "limit": 2 * MB,
                                 "cells": [5, 7],
                                 "findings": [{"cell": 5, "text": "cellule 5 : 1323 Ko de sorties, dont 1294 Ko de SVG, 14402 éléments `<rect>` : un fond de grille écrit maille par maille pèse ce poids là"}]}}]}
    out = nbcd.gate_repair_findings(rec)
    assert len(out) == 1 and out[0]["cell"] == 5 and out[0]["severity"] == "major"
    d = out[0]["detail"]
    assert d.startswith("porte notebook-size en échec — ")
    for needle in ("2 Mo", "jamais un `<rect>` par maille", "shape-rendering=\"crispEdges\"",
                   "la grille garde la résolution de la source"):
        assert needle in d, needle
    assert "notebook-size" not in nbcd._GATE_NON_REPAIRABLE


def test_the_grid_rule_reaches_creation_and_revision():
    r = nbcd.PORT_CONTENT_RULES
    assert "- GRILLE :" in r and "JAMAIS un `<rect>` par maille" in r
    assert 'shape-rendering="crispEdges"' in r and "notebook-size" in r
    seg = [{"idx": 0, "cell_type": "code"}]
    assert "- GRILLE :" in nbcd.creation_json_prompt(seg, 1, "")
    body = r.split("\n", 1)[1]
    assert body in nbcd.revision_prompt({"title": "T", "body": "B"}, "view",
                                        [{"cell": 5, "severity": "major", "detail": "x"}])
    # the Rust port reads the same rule: the idiom is the SVG writer's, not the kernel's
    assert "- GRILLE :" in nbcd.RUST_PORT_CONTENT_RULES


def test_the_conventions_carry_the_csharp_clauses():
    text = nbcd.read_conventions(str(nbcd.CONVENTIONS))
    for needle in ("CultureInfo.DefaultThreadCurrentCulture = CultureInfo.InvariantCulture;",
                   "CultureInfo.DefaultThreadCurrentUICulture = CultureInfo.InvariantCulture;",
                   "using System.Globalization;", "CS8632", "#nullable enable",
                   "un seul `<path>` par classe"):
        assert needle in text, needle
    for needle in ("chaque rectangle fermé par ses quatre côtés", "porte `figure-geometry`",
                   "ses graduations chiffrées et son nom", "à 15 px au moins du bord gauche"):
        assert needle in text, needle


def test_the_grid_rule_closes_a_run_on_four_sides_and_graduates_the_axes():
    """27/12, CoursIA#35034: the rule of the first merge gave `H{x1}V{y'}Z` as its example -- a
    triangle per run. Read on the rendered figure by the repo's coordinator, after 14 gates and
    the CI; the same reading found the axes of the twin bare where the source graduates its own."""
    for rules in (nbcd.PORT_CONTENT_RULES, nbcd.RUST_PORT_CONTENT_RULES):
        assert "H{x1}V{y'}H{x0}Z M…" in rules                 # the example closes on four sides
        assert "H{x1}V{y'}Z M" not in rules                   # the triangle is no example
        assert "fermé par ses QUATRE côtés" in rules
        assert "marge + n × largeur + (n − 1) × écart + marge = largeur de l'image" in rules
        assert "`figure-geometry`" in rules
        assert "ses graduations chiffrées" in rules and "15 px au moins" in rules
    hint = nbcd._GATE_FIX_TEXT["figure-geometry"]
    assert "quatre côtés" in hint and "image" in hint and "se retouchent jamais" in hint
