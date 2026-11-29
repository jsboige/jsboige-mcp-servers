# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# NEW in this tree (28/11): no jsboige/vllm original. The failure class it pins (a C# port
# that loses every figure of its Python twin) was measured on the CoursIA C# lot
# #29141-#29144, ai-01:vllm conveyor, 28/11, after the 22/11 cutover. This tree is the
# source of truth; the vllm copy of the sibling tests stays frozen at
# 7a09e1caec22441d9402ab25a222206c8905bfe1 — never re-copy it over this tree.
# -----------------------------------------------------------------------------
"""figure-lost gate + FIGURES rule (28/11, CoursIA C# lot #29141-#29144): every reject whose
twin draws figures lost all of them in every round. The gate catches the absence after
execution, index-aligned in creation mode, C# targets only; the rule gives the coder the
idiom that displays (Register + SetPreferredMimeTypesFor + display)."""
import importlib.util
import json
from pathlib import Path

import pytest

pytest.importorskip("mcp")

_DRV = Path(__file__).resolve().parent / "nb_coder_driver.py"
_spec = importlib.util.spec_from_file_location("nbcd_figlost", _DRV)
nbcd = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(nbcd)

CS_REL = "MyIA.AI.Notebooks/X/Serie-04-Canal-CSharp.ipynb"
RS_REL = "MyIA.AI.Notebooks/X/Serie-04-Canal-Rust.ipynb"


def _nb(p: Path, cells: list) -> Path:
    p.write_text(json.dumps({"cells": cells, "nbformat": 4, "nbformat_minor": 5,
                             "metadata": {}}), encoding="utf-8")
    return p


def _code(outputs: list, source: str = "x") -> dict:
    return {"cell_type": "code", "source": source, "outputs": outputs, "metadata": {},
            "execution_count": 1}


def _md(text="# t") -> dict:
    return {"cell_type": "markdown", "source": text, "metadata": {}}


def _png():
    return {"output_type": "display_data", "metadata": {},
            "data": {"image/png": "iVBORw0KGgo=", "text/plain": "<Figure size 640x480>"}}


def _svg():
    return {"output_type": "display_data", "metadata": {},
            "data": {"image/svg+xml": "<svg xmlns='http://www.w3.org/2000/svg'><line/></svg>"}}


def _treeview():
    # what Register without SetPreferredMimeTypesFor produced on #29143: the record, as html
    return {"output_type": "execute_result", "execution_count": 1, "metadata": {},
            "data": {"text/html": "<details class=\"dni-treeview\">PlotSvg { Content = "
                                  "&lt;svg xmlns=...&gt; }</details>"}}


def _stream(text):
    return {"output_type": "stream", "name": "stdout", "text": text}


def _gate(gates, name):
    return next((g for g in gates if g["gate"] == name), None)


def _run(tmp_path, src_cells, built_cells, rel=CS_REL, create=True, spec_body=None):
    src = _nb(tmp_path / "s.ipynb", src_cells)
    built = _nb(tmp_path / "b.ipynb", built_cells)
    return nbcd.run_gates(src, built, create_mode=create, rel=rel, spec_body=spec_body)


def test_twin_figure_absent_from_port_fails_with_one_finding_per_cell(tmp_path):
    g = _gate(_run(tmp_path,
                   [_md(), _code([_png()]), _code([_stream("ok\n")]), _code([_png()])],
                   [_md(), _code([_stream("taille du SVG : 4096\n")]),
                    _code([_stream("ok\n")]), _code([_treeview()])]),
              "figure-lost")
    assert g["ok"] is False
    assert g["detail"]["cells"] == [1, 3]
    assert g["detail"]["measured"] is True
    texts = [f["text"] for f in g["detail"]["findings"]]
    assert texts[0] == ("cellule 1 : le jumeau y affiche une figure (image/png), "
                        "ce carnet n'en affiche aucune")
    assert len(texts) == 2


def test_port_displaying_svg_passes(tmp_path):
    g = _gate(_run(tmp_path, [_code([_png()]), _code([_svg()])],
                   [_code([_stream("n=3\n"), _svg()]), _code([_svg()])]), "figure-lost")
    assert g["ok"] is True and g["detail"]["cells"] == []


def test_twin_without_figures_is_never_charged(tmp_path):
    # the #29140 control: no figure in the twin, nothing to lose
    g = _gate(_run(tmp_path, [_code([_stream("a\n")]), _md()],
                   [_code([_stream("a\n")]), _md()]), "figure-lost")
    assert g["ok"] is True


def test_plan_shift_is_not_charged(tmp_path):
    # index beyond the build, or a markdown cell at the twin's figure index
    g = _gate(_run(tmp_path, [_md(), _code([_png()]), _code([_png()])],
                   [_md(), _md("décalé")]), "figure-lost")
    assert g["ok"] is True


def test_gate_is_csharp_creation_only(tmp_path):
    lost = ([_code([_png()])], [_code([_stream("rien\n")])])
    assert _gate(_run(tmp_path, *lost, rel=RS_REL), "figure-lost") is None
    assert _gate(_run(tmp_path, *lost, create=False), "figure-lost") is None
    assert _gate(_run(tmp_path, *lost, rel=None), "figure-lost") is None


def test_gate_follows_the_issue_svg_clause(tmp_path):
    lost = ([_code([_png()])], [_code([_stream("rien\n")])])
    # the 28/11 lot: « mêmes calculs, valeurs tracées imprimées et assertées, figure SVG »
    asked = "| 6 | `fig, axes = plt.subplots(1, 3)` | calcul + figure | figure SVG |"
    g = _gate(_run(tmp_path, *lost, spec_body=asked), "figure-lost")
    assert g is not None and g["ok"] is False
    # an issue that never asks for SVG: the merged pre-clause ports are not charged
    assert _gate(_run(tmp_path, *lost, spec_body="Porter le carnet en C#."), "figure-lost") is None


def test_a_failed_figure_gate_is_repairable_with_the_idiom():
    rec = {"gates": [{"gate": "figure-lost", "ok": False,
                      "detail": {"measured": True, "cells": [6],
                                 "findings": [{"cell": 6, "text": "cellule 6 : …"}]}}]}
    out = nbcd.gate_repair_findings(rec)
    assert len(out) == 1 and out[0]["cell"] == 6 and out[0]["severity"] == "major"
    d = out[0]["detail"]
    assert d.startswith("porte figure-lost en échec — ")
    assert "SetPreferredMimeTypesFor(typeof(PlotSvg), \"image/svg+xml\")" in d
    assert "display(new PlotSvg(svg.ToString()));" in d
    assert "figure-lost" not in nbcd._GATE_NON_REPAIRABLE


def test_figures_rule_carries_the_idiom_to_creation_and_revision():
    r = nbcd.PORT_CONTENT_RULES
    assert "- FIGURES :" in r
    for line in ("record PlotSvg(string Content);",
                 "Formatter.Register<PlotSvg>((v, w) => w.Write(v.Content), \"image/svg+xml\");",
                 "Formatter.SetPreferredMimeTypesFor(typeof(PlotSvg), \"image/svg+xml\");",
                 "display(new PlotSvg(svg.ToString()));",
                 "EVCXR_BEGIN_CONTENT image/svg+xml\\n{}\\nEVCXR_END_CONTENT"):
        assert line in r, line
    # the marker the coder sees in the twin view is the one the rule names
    assert "[affichage non textuel image/" in r
    assert nbcd.nontext_witness(_code([_png()]))[0].startswith("[affichage non textuel image/png")
    seg = [{"idx": 0, "cell_type": "code"}]
    assert "- FIGURES :" in nbcd.creation_json_prompt(seg, 1, "")
    body = r.split("\n", 1)[1]
    assert "- FIGURES :" in body
