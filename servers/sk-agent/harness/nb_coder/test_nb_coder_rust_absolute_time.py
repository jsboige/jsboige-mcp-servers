# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# NEW in this tree (28/11): no jsboige/vllm original. The failure class it pins (a Rust port
# freezing absolute timings in its markdown) was measured on CoursIA#29124 after the 22/11
# cutover. This tree is the source of truth; the vllm copy of the sibling tests stays frozen
# at 7a09e1caec22441d9402ab25a222206c8905bfe1 — never re-copy it over this tree.
# -----------------------------------------------------------------------------
"""rust-absolute-time gate (coordinator ai-01:CoursIA, c0182, 28/11): CoursIA#29124, the CSP-01
Rust twin, came back from review because its « Ce que Rust apporte — mesuré » table carried two
columns of milliseconds. The rule: what Rust brings is a measured RATIO (« x14 ») with its method
in one sentence, absolute times are dated in the PR body and never frozen in the notebook. The
review fix (CoursIA 35c16f48d0) kept the ratio column and dropped the times. Deterministic on the
MARKDOWN of a Rust creation, delta-judged against the twin's own prose."""
import importlib.util
import json
from pathlib import Path

import pytest

pytest.importorskip("mcp")

_DRV = Path(__file__).resolve().parent / "nb_coder_driver.py"
_spec = importlib.util.spec_from_file_location("nbcd_rusttime", _DRV)
nbcd = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(nbcd)

REL = "MyIA.AI.Notebooks/Search/Part2-CSP/CSP-01-Fundamentals-Rust.ipynb"

# Verbatim rows of CoursIA#29124 cell 0, before (35c16f48d0^) and after (35c16f48d0) the fix.
BEFORE = (
    "| Mesure (même travail des deux côtés) | Port Rust | Source Python | Ce que la mesure montre |\n"
    "|---|---:|---:|---|\n"
    "| Brute force, cellule 14 : 2 187 combinaisons, 18 solutions | ≈ 0,29 ms (médiane de 9) "
    "| ≈ 4,1 ms (médiane de 200) | x14 : la boucle d'énumération est le terrain du port |\n"
    "| 8-Reines, MRV + LCV, cellule 47 : 677 assignations, même solution | ≈ 0,58 ms (médiane de 9) "
    "| ≈ 7,1 à 7,2 ms (médiane de 200) | x12 : même gain sur la recherche avec heuristiques |\n"
    "| Coloration de l'Australie, cellule 42 : 11 à 15 assignations | 0,01 à 0,04 ms (sortie "
    "committée, une exécution) | ≈ 0,014 à 0,12 ms (médiane de 500) | à cette taille, les deux "
    "temps restent sous le dixième de milliseconde : rien de net à gagner |\n")
AFTER = (
    "| Mesure (même travail des deux côtés) | Ce que la mesure montre |\n"
    "|---|---|\n"
    "| Brute force, cellule 14 : 2 187 combinaisons, 18 solutions | x14 : la boucle "
    "d'énumération est le terrain du port |\n"
    "| 8-Reines, MRV + LCV, cellule 47 : 677 assignations, même solution | x12 : même gain sur "
    "la recherche avec heuristiques |\n"
    "| Coloration de l'Australie, cellule 42 : 11 à 15 assignations | à cette taille, les plages "
    "mesurées des deux côtés se recouvrent : rien de net à gagner |\n")


def _nb(p: Path, cells: list) -> Path:
    p.write_text(json.dumps({"cells": cells, "nbformat": 4, "nbformat_minor": 5,
                             "metadata": {}}), encoding="utf-8")
    return p


def _md(text: str) -> dict:
    return {"cell_type": "markdown", "source": text, "metadata": {}}


def _code(text_out: str) -> dict:
    return {"cell_type": "code", "source": "let t = Instant::now(); // garde : 0,5 ms", "metadata": {},
            "execution_count": 1,
            "outputs": [{"output_type": "stream", "name": "stdout", "text": text_out}]}


def _gate(tmp_path, built_cells, src_cells=(), rel=REL, create_mode=True):
    src = _nb(tmp_path / "s.ipynb", list(src_cells))
    built = _nb(tmp_path / "b.ipynb", list(built_cells))
    found = [g for g in nbcd.run_gates(src, built, create_mode=create_mode, rel=rel)
             if g["gate"] == "rust-absolute-time"]
    return found[0] if found else None


def test_the_rejected_29124_table_fails_on_its_six_timings(tmp_path):
    g = _gate(tmp_path, [_md(BEFORE)])
    assert g["ok"] is False and g["detail"]["measured"] is True
    assert g["detail"]["cells"] == [0]
    toks = [f["text"].split("«")[1].split("»")[0].strip() for f in g["detail"]["findings"]]
    assert toks == ["0,29 ms", "4,1 ms", "0,58 ms", "7,2 ms", "0,04 ms", "0,12 ms"]


def test_the_review_fix_passes_ratios_and_counts_untouched(tmp_path):
    """x14 / x12 (a letter before the digits), « 2 187 combinaisons », « 18 solutions »."""
    g = _gate(tmp_path, [_md(AFTER)])
    assert g["ok"] is True and g["detail"]["cells"] == []


@pytest.mark.parametrize("text", [
    "la **progression** se mesure par budgets croissants : 1 s, 2 s, 4 s, 6 s",  # CSP-04 Rust
    "Exécution : std uniquement, CPU, ~20 min de lecture, ~5 s d'exécution.",     # Search-11d
    "La section 2 s'arrête à $k = 8$. Prolongez la table.",                       # ANALYSE-08
    "La crate en version 0.24 s'installe sans feature supplémentaire.",          # elided « se »
    "Le facteur x14 vient de la boucle ; les(s) cellule(s) suivante(s).",
])
def test_protocol_budgets_reading_time_and_elisions_pass(tmp_path, text):
    """Census of the 95 Rust notebooks on CoursIA main (28/11): these shapes are not timings."""
    assert _gate(tmp_path, [_md(text)])["ok"] is True


@pytest.mark.parametrize("text,token", [
    ("K4 passe de 49,2 ms (Python) à 0,1 ms ici", "49,2 ms"),    # Frontieres-01 Rust
    ("| Variante | Temps (ms) |\n|---|---:|\n| DLX | 3 |", "(ms)"),  # a column unit
    ("le moteur termine en 22.142µs", "22.142µs"),                # Sudoku-02 Rust
    ("édition complète en 19,56 s", "19,56 s"),                    # Sudoku-12 Rust
    ("le cas lourd prend 2 823,9 ms", "2 823,9 ms"),                # App-12 Rust
])
def test_measured_timings_fail(tmp_path, text, token):
    g = _gate(tmp_path, [_md(text)])
    assert g["ok"] is False
    assert f"« {token} »" in g["detail"]["findings"][0]["text"]


def test_a_duration_the_twin_prose_already_carries_is_stock(tmp_path):
    line = "La version naïve prend environ 42,7 ms sur n = 100."
    g = _gate(tmp_path, [_md("# Titre"), _md(line)], src_cells=[_md(line)])
    assert g["ok"] is True


def test_code_cells_keep_their_timings_source_and_outputs(tmp_path):
    g = _gate(tmp_path, [_code("brute force : 0,29 ms (médiane de 9)\n")])
    assert g["ok"] is True


def test_only_rust_creations_are_judged(tmp_path):
    cells = [_md(BEFORE)]
    assert _gate(tmp_path, cells, rel=REL.replace("-Rust", "-CSharp")) is None
    assert _gate(tmp_path, cells, create_mode=False) is None


def test_gate_routes_to_repair_with_the_ratio_remedy(tmp_path):
    src = _nb(tmp_path / "s.ipynb", [])
    built = _nb(tmp_path / "b.ipynb", [_md("intro"), _md(BEFORE)])
    rec = {"gates": nbcd.run_gates(src, built, create_mode=True, rel=REL)}
    found = [f for f in nbcd.gate_repair_findings(rec) if "rust-absolute-time" in f["detail"]]
    assert len(found) == 6 and {f["cell"] for f in found} == {1}
    assert all(f["severity"] == "major" for f in found)
    assert "RAPPORT mesuré" in found[0]["detail"] and "« 0,29 ms »" in found[0]["detail"]
    assert "rust-absolute-time" not in nbcd._GATE_NON_REPAIRABLE


def test_the_ratio_rule_reaches_the_creation_prompt():
    out = nbcd.creation_json_prompt([{"idx": 0, "cell_type": "markdown"}], 1)
    assert "- VITESSE (carnet Rust)" in out and "RAPPORT mesuré" in out
