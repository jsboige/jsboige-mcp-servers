# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Copied verbatim from jsboige/vllm @ 7a09e1caec22441d9402ab25a222206c8905bfe1
# original path: myia_vllm/scripts/adoption/nb_coder/test_nb_coder_conformance_spec_tolerances.py
# Source of truth is THIS tree since the 22/11 cutover (#4781): fix bugs here. The
# jsboige/vllm copy is frozen at the SHA above: never re-copy it over this tree.
# -----------------------------------------------------------------------------
"""Spec `## Tolerances` contracts in the Rust conformance organ (22/11).

CoursIA#28072 (Sudoku-04, lot Rust std) declared a STOCHASTIC contract by
invariants: the Rust notebook uses its own std RNG, so seed-dependent outputs
can never match the Python twin. The stage-3 gate still demanded strict text
equality, failed twice, and the model's correct contest (quoting the spec's
own table) changed nothing. These tests pin the fix: the spec's
`## Tolerances` table is parsed (multi-cell rows, accents, bold), each row is
classified (invariants / mixed / duration / strict), a spec-declared Rust side
is written `absent:` quoting the row (the repo checker reports an absent side,
it never fails on one), and everything else -- including App-12 #28069's
strict MT19937 contract and a spec without a table -- stays exactly as strict
as before.
"""
import importlib.util
import json
import re
from pathlib import Path

import pytest

_HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("nb_coder_integrate_tol",
                                               _HERE / "nb_coder_integrate.py")
nbci = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(nbci)

FAMILY = "MyIA.AI.Notebooks/Demo"
PY = f"{FAMILY}/Demo-01-Thing-Python.ipynb"
RS = f"{FAMILY}/Demo-01-Thing-Rust.ipynb"


def _stream(text: str) -> dict:
    return {"output_type": "stream", "name": "stdout", "text": text}


def _code(outputs: list) -> dict:
    return {"cell_type": "code", "source": "x", "outputs": outputs, "metadata": {},
            "execution_count": 1}


def _md() -> dict:
    return {"cell_type": "markdown", "source": "# t", "metadata": {}}


def _nb(path: Path, cells: list, language: str = "python") -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"cells": cells, "nbformat": 4, "nbformat_minor": 5,
                                "metadata": {"kernelspec": {"language": language,
                                                            "name": language}}},
                               ensure_ascii=False, indent=1), encoding="utf-8")
    return path


def _repo(tmp_path: Path, py: list, rs: list) -> Path:
    (tmp_path / nbci.RUST_CONFORMANCE_DIR).mkdir(parents=True)
    _nb(tmp_path / PY, py)
    _nb(tmp_path / RS, rs, "rust")
    return tmp_path


def _spec(rows: str, heading: str = "## Tolerances") -> str:
    """A lot-spec body carrying the per-cell tolerance table (lots 1-12 format)."""
    return (f"{heading} (une par cellule numerique)\n\n"
            "Sortes flottantes presentes : oui.\n\n"
            "| Cellule (source) | Grandeur comparee | Tolerance | Compare a |\n"
            "|---|---|---|---|\n"
            f"{rows}\n"
            "\n## Crates cibles\n\n- Aucune.\n")


# The real #28072 table, shape for shape (multi-cell row, bold markup, prose
# between the heading and the table, a section after it).
SPEC_28072 = """# Spec portage Rust -- Sudoku-04

## Contrat stochastique

Le carnet tire au sort ; les valeurs affichees dependent de la graine.

## Tolerances (une par cellule numerique)

Sorties flottantes presentes : oui. Le contrat est celui des invariants.

| Cellule (source) | Grandeur comparee | Tolerance | Compare a |
|---|---|---|---|
| 1 | 1 ligne constante | egalite stricte | sortie Python cellule 1 |
| **13** | **invariants** : permutation par ligne | invariants (voir Contrat) | invariants, pas le committe |
| 18 | **invariants** : echange entre 2 cases non fixes | invariants (voir Contrat) | invariants, pas le committe |
| 23 | en-tete + `Cellules vides: 36` ; duree : presence seule | voir ci-contre | sortie Python cellule 23 + invariants |
| 33 | vides 36/49/51 ; durees : presence seule | voir ci-contre | sortie Python cellule 33 + invariants |
| 48 | structure du tableau + `None` ; SAUF les 6 durees | egalite stricte ; durees : presence seule | sortie Python cellule 48 |
| 9, 16, 32, 39, 41, 43 | lignes d'exercice verbatim | egalite stricte | sorties Python |

## Crates cibles

- Aucune. `std` seulement.
"""


# ------------------------------------------------------------- table parsing

def test_parse_multicell_rows_bold_and_prose():
    rows = nbci.parse_spec_tolerances(SPEC_28072)
    assert set(rows) == {1, 13, 18, 23, 33, 48, 9, 16, 32, 39, 41, 43}
    assert rows[13]["compare"] == "invariants, pas le committe"
    assert rows[13]["tolerance"] == "invariants (voir Contrat)"
    assert "permutation par ligne" in rows[13]["quantity"]
    assert rows[1]["tolerance"] == "egalite stricte"
    assert rows[9] == rows[43] == rows[16]        # every cell of the multi-cell row
    assert rows[48]["tolerance"] == "egalite stricte ; durees : presence seule"


def test_parse_tolerant_of_accents_and_casing():
    body = ("## Tolérances\n\n"
            "| Cellule (source) | Grandeur comparée | Tolérance | Comparé à |\n"
            "|---|---|---|---|\n"
            "| 5 | grille témoin | égalité stricte | sortie Python cellule 5 |\n")
    rows = nbci.parse_spec_tolerances(body)
    assert set(rows) == {5}
    assert rows[5]["compare"] == "sortie Python cellule 5"
    assert rows[5]["tolerance"] == "égalité stricte"   # values keep the spec's wording


@pytest.mark.parametrize("body", [
    None,
    "",
    "## Tolerances\n\nPas de tableau ici, seulement de la prose.\n",
    "Un corps sans aucun heading, avec un | faux | tableau | sur | une ligne.",
    "## Autre section\n\n| Cellule (source) | a | b | c |\n|---|---|---|---|\n| 3 | x | y | z |\n",
])
def test_no_table_means_no_tolerances(body):
    assert nbci.parse_spec_tolerances(body) == {}


def test_row_classification():
    rows = nbci.parse_spec_tolerances(SPEC_28072)
    assert nbci.spec_row_kind(rows[13]) == "invariants"
    assert nbci.spec_row_kind(rows[18]) == "invariants"
    assert nbci.spec_row_kind(rows[23]) == "mixed"
    assert nbci.spec_row_kind(rows[33]) == "mixed"
    assert nbci.spec_row_kind(rows[48]) == "duration"
    assert nbci.spec_row_kind(rows[1]) == "strict"
    assert nbci.spec_row_kind(rows[9]) == "strict"
    assert nbci.spec_row_kind(None) == "strict"          # cell absent from the table


# ------------------------------------------------------------- the behaviour

def _checker_read(text: str, pattern: str):
    m = re.search(pattern, text, re.DOTALL)
    return None if not m else (m.group(1) if m.groups() else m.group(0)).strip()


def _assert_checker_reads_back(wt: Path, built: dict) -> None:
    files = {"python": wt / PY, "rust": wt / RS}
    for m in built["entry"]["measures"]:
        ref = m["sides"]["python"]
        want = _checker_read(nbci.notebook_outputs(files["python"])[ref["cell"]], ref["pattern"])
        assert want is not None, m["id"]
        for side, spec in m["sides"].items():
            if "absent" in spec:
                continue
            got = _checker_read(nbci.notebook_outputs(files[side])[spec["cell"]], spec["pattern"])
            assert got == want, (m["id"], side, got, want)


def test_invariants_row_diverging_is_declared_absent_never_a_divergence(tmp_path):
    spec = _spec("| 1 | **invariants** : grille | invariants (voir Contrat) |"
                 " invariants, pas le committe |\n")
    wt = _repo(tmp_path,
               [_md(), _code([_stream("9 7 2 | 1 8 5\nEnergie initiale: 35\n")])],
               [_md(), _code([_stream("9 6 2 | 1 7 5\nEnergie initiale: 33\n")])])
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec, spec_ref="#28072")
    assert b["divergences"] == []                      # the cell is never a gate divergence
    rust = b["entry"]["measures"][0]["sides"]["rust"]
    assert rust == {"absent": "contrat a invariants declare par la spec "
                              "(#28072, Tolerances, cellule 1) : invariants, pas le committe"}
    assert b["spec_absent"] == [{"id": "c1_text", "cell": 1,
                                 "reason": rust["absent"]}]
    assert any(s.startswith("c1_text: côté Rust déclaré absent") for s in b["skipped"])
    assert "contrat de la spec" in b["entry"]["measures"][0]["description"]
    _assert_checker_reads_back(wt, b)
    assert nbci.conformance_divergences(wt / PY, wt / RS, spec_body=spec,
                                        spec_ref="#28072") == []
    # without a spec_ref the motif still names the table and the cell
    b2 = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec)
    assert b2["spec_absent"][0]["reason"].startswith(
        "contrat a invariants declare par la spec (Tolerances, cellule 1)")


def test_mixed_row_matching_stays_strict_and_diverging_is_absent(tmp_path):
    spec = _spec("| 1 | en-tete + invariants | voir ci-contre |"
                 " sortie Python cellule 1 + invariants |\n")
    wt = _repo(tmp_path, [_md(), _code([_stream("=== Test ===\nCellules vides: 36\n")])],
               [_md(), _code([_stream("=== Test ===\nCellules vides: 36\n")])])
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec)
    assert b["divergences"] == [] and b["spec_absent"] == []
    assert b["entry"]["measures"][0]["sides"]["rust"]["cell"] == 1   # strict measure kept
    wt2 = _repo(tmp_path / "div", [_md(), _code([_stream("Temperature Energy\n")])],
                [_md(), _code([_stream("=== Test ===\n")])])
    b2 = nbci.build_conformance_entry(wt2, RS, PY, spec_body=spec, spec_ref="#28072")
    assert b2["divergences"] == []
    assert "contrat a invariants declare par la spec" in \
        b2["entry"]["measures"][0]["sides"]["rust"]["absent"]
    assert len(b2["spec_absent"]) == 1


def test_duration_row_numbers_only_is_absent_a_word_change_is_not(tmp_path):
    spec = _spec("| 1 | tableau ; SAUF les 6 durees |"
                 " egalite stricte ; durees : presence seule | sortie Python cellule 1 |\n")
    py = "Puzzle 1       36        1.8        302.0           None\n"
    wt = _repo(tmp_path, [_md(), _code([_stream(py)])],
               [_md(), _code([_stream("Puzzle 1       36        0.0          0.3           None\n")])])
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec, spec_ref="#28072")
    assert b["divergences"] == []
    reason = b["entry"]["measures"][0]["sides"]["rust"]["absent"]
    assert reason.startswith("durees en presence seule (spec #28072, Tolerances, cellule 1)")
    assert "egalite stricte ; durees : presence seule" in reason
    assert b["spec_absent"][0]["id"] == "c1_text"
    # the SAME cell where a non-numeric token differs stays a divergence
    # (`None` -> `Some`: a word, not a number -- masking must not hide it)
    wt2 = _repo(tmp_path / "word", [_md(), _code([_stream(py)])],
                [_md(), _code([_stream("Puzzle 1       36        0.0          0.3           Some\n")])])
    b2 = nbci.build_conformance_entry(wt2, RS, PY, spec_body=spec)
    assert [d["id"] for d in b2["divergences"]] == ["c1_text"]
    assert b2["spec_absent"] == []


@pytest.mark.parametrize("tolerance", [
    "egalite stricte ; temps : presence seule",          # App-12 #28069 cell 39
    "egalite stricte ; ms/coup : presence seule",        # App-12 #28069 cell 55
    "egalite stricte ; durées murales : présence seule",
])
def test_duration_row_wordings_seen_in_specs(tolerance):
    row = {"quantity": "tableau du tournoi", "tolerance": tolerance,
           "compare": "sortie Python cellule 39"}
    assert nbci.spec_row_kind(row) == "duration"


def test_duration_word_without_presence_seule_stays_strict():
    row = {"quantity": "temps de calcul", "tolerance": "egalite stricte",
           "compare": "sortie Python cellule 3"}
    assert nbci.spec_row_kind(row) == "strict"


def test_duration_row_never_hides_an_integer_result(tmp_path):
    """App-12 #28069 cell 39: `Greedy 6W-0D-0L ... 2306.2` vs a Rust run that
    wins fewer games. The duration row tolerates the wall-clock DECIMAL, never
    the integer game results printed next to it."""
    spec = _spec("| 1 | tableau du tournoi | egalite stricte ; temps : presence seule |"
                 " sortie Python cellule 1 |\n")
    # a table column with no unit: the duration-LINE detector cannot anchor it,
    # only the spec row can tolerate it
    py = "Greedy      6W-0D-0L   Score 66   2306.2\n"
    wt = _repo(tmp_path, [_md(), _code([_stream(py)])],
               [_md(), _code([_stream("Greedy      6W-0D-0L   Score 66   1.7\n")])])
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec, spec_ref="#28069")
    assert b["divergences"] == []
    assert b["entry"]["measures"][0]["sides"]["rust"]["absent"].startswith(
        "durees en presence seule (spec #28069, Tolerances, cellule 1)")
    for i, wrong in enumerate(("Greedy      4W-0D-2L   Score 66   1.7\n",     # W/D/L
                               "Greedy      6W-0D-0L   Score 48   1.7\n")):   # score
        wt2 = _repo(tmp_path / f"wrong{i}", [_md(), _code([_stream(py)])],
                    [_md(), _code([_stream(wrong)])])
        b2 = nbci.build_conformance_entry(wt2, RS, PY, spec_body=spec)
        assert [d["id"] for d in b2["divergences"]] == ["c1_text"], wrong
        assert b2["spec_absent"] == []


def test_strict_rows_and_absent_cells_stay_strict(tmp_path):
    """App-12 (#28069) reproduces MT19937 exactly: its rows are all strict, and a
    one-character divergence must still fail the gate. A cell with NO row too."""
    spec = _spec("| 2 | sortie exacte | egalite stricte | sortie Python cellule 2 |\n")
    # cell 1 has NO row, cell 2 a strict row: both must fail on a one-char gap
    wt = _repo(tmp_path, [_md(), _code([_stream("a\n")]), _code([_stream("b\n")])],
               [_md(), _code([_stream("A\n")]), _code([_stream("B\n")])])
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec)
    assert [d["id"] for d in b["divergences"]] == ["c1_text", "c2_text"]
    assert b["spec_absent"] == []
    assert nbci.conformance_divergences(wt / PY, wt / RS, spec_body=spec) == \
        b["divergences"]


def test_no_table_behaviour_identical_to_today(tmp_path):
    wt = _repo(tmp_path, [_code([_stream("9 7 2\n")]), _code([_stream("ok\n")])],
               [_code([_stream("9 6 2\n")]), _code([_stream("ok\n")])])
    b = nbci.build_conformance_entry(wt, RS, PY)
    assert [d["id"] for d in b["divergences"]] == ["c0_text"]
    assert b["spec_absent"] == []
    # a spec WITHOUT a table changes nothing either
    b2 = nbci.build_conformance_entry(wt, RS, PY, spec_body="## Tolerances\n\nprose\n")
    assert b2["divergences"] == b["divergences"] and b2["spec_absent"] == []


def test_yaml_renders_and_loads_the_absent_side(tmp_path):
    yaml = pytest.importorskip("yaml")
    spec = _spec("| 1 | **invariants** | invariants | invariants, pas le committe |\n")
    wt = _repo(tmp_path, [_md(), _code([_stream("grille A\n")])],
               [_md(), _code([_stream("grille B\n")])])
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec, spec_ref="#28072")
    text = nbci.render_conformance_yaml(b)
    assert "#   - c1_text: côté Rust déclaré absent -- contrat a invariants" in text
    doc = yaml.safe_load(text)
    assert doc[0]["measures"] == b["entry"]["measures"]
    assert doc[0]["measures"][0]["sides"]["rust"] == \
        {"absent": b["spec_absent"][0]["reason"]}


# ------------------------------------------------------------- driver wiring

def _driver():
    pytest.importorskip("mcp")
    spec = importlib.util.spec_from_file_location("nbcd_tol", _HERE / "nb_coder_driver.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_gate_honours_the_spec_tolerances(tmp_path):
    """#28072's failure mode: the gate turns green on the spec's own contract."""
    nbcd = _driver()
    spec = _spec("| 1 | **invariants** | invariants | invariants, pas le committe |\n")
    src = _nb(tmp_path / "twin.ipynb", [_md(), _code([_stream("9 7 2\n")])])
    built = _nb(tmp_path / "built.ipynb", [_md(), _code([_stream("9 6 2\n")])], "rust")
    strict = nbcd.rust_conformance_gate(src, built)
    assert strict["ok"] is False and strict["detail"]["cells"] == [1]
    tol = nbcd.rust_conformance_gate(src, built, spec_body=spec, spec_ref="#28072")
    assert tol["ok"] is True and tol["detail"]["cells"] == []


def test_run_gates_threads_the_spec_body(tmp_path):
    nbcd = _driver()
    spec = _spec("| 1 | **invariants** | invariants | invariants, pas le committe |\n")
    src = _nb(tmp_path / "twin.ipynb", [_md(), _code([_stream("9 7 2\n")])])
    built = _nb(tmp_path / "built.ipynb", [_md(), _code([_stream("9 6 2\n")])], "rust")
    gates = nbcd.run_gates(src, built, create_mode=True, rel=RS,
                           spec_body=spec, spec_ref="#28072")
    conf = [g for g in gates if g["gate"] == "rust-conformance"][0]
    assert conf["ok"] is True


def test_pr_body_says_the_spec_declared_absent_sides():
    nbcd = _driver()
    body = nbcd.integration_pr_lines({
        "readme": "Rust", "nav": "list",
        "conformance": {"todo": True, "file": "scripts/notebook_tools/rust_conformance.d/x.yaml",
                        "measures": 9, "three_sided": 0,
                        "spec_absent": [{"id": "c1_text", "cell": 1,
                                         "reason": "contrat a invariants declare par la spec "
                                                   "(#28072, Tolerances, cellule 1) : "
                                                   "invariants, pas le committe"}],
                        "divergences": []}})
    assert "Côté Rust déclaré absent c1_text" in body
    assert "contrat a invariants declare par la spec (#28072" in body
    # absent only when the generator declared one
    clean = nbcd.integration_pr_lines({
        "readme": "Rust", "nav": "list",
        "conformance": {"todo": True, "file": "f.yaml", "measures": 3, "three_sided": 0,
                        "spec_absent": [], "divergences": []}})
    assert "déclaré absent" not in clean


# =============================================================================
# CoursIA#28944 (28/11) : le vocabulaire du coordinateur -- « non comparee »,
# « forme seulement », « ecart declare » -- et le MASQUE qui les honore.
#
# Ces trois lignes ne disent PAS « cette cellule n'est pas comparee » : elles
# nomment UNE valeur. L'organe les lisait comme `strict` (toute la table
# d'etre stricte), donc la porte de l'etape 3 exigeait l'egalite stricte du
# texte -- et le producteur recopiait les constantes du jumeau Python au lieu
# de ses durees mesurees (deux refus successifs, 22/11 et 28/11).
#
# Le masque remplace la valeur nommee par une classe non capturante et compare
# TOUT LE RESTE, morceau par morceau : un compteur change, une ligne en trop,
# un mot ajoute restent des divergences.
# =============================================================================

_TEMPS_HEADER = "Strategie                    Assigns   Backtracks    Temps(ms)   Succes"
_TEMPS_PY = ("=== Benchmark sur 2 puzzles faciles ===\n"
             + _TEMPS_HEADER + "\n"
             "BACKTRACKING SIMPLE          2889322       499461         1613 2/2\n"
             "FORWARD CHECKING                  81            0            9 2/2\n")
_TEMPS_RS = ("=== Benchmark sur 2 puzzles faciles ===\n"
             + _TEMPS_HEADER + "\n"
             "BACKTRACKING SIMPLE          2889322       499461           15 2/2\n"
             "FORWARD CHECKING                  81            0           11 2/2\n")

_ROW_NON_COMPARABLE = ("| 1 | `Temps(ms)` (2 valeurs) | **non comparee** |"
                       " declaree non comparable (machines et langages differents) |\n")
# Une grandeur qui n'est PAS une duree : une ligne de duree est deja portee par
# le mecanisme des ancres (decimales en presence seule, le reste du modele
# compare) ; le masque `forme seulement` est ce qui reste quand elle ne l'est pas.
_ROW_FORM = ("| 1 | `Taux de resolution: …%` | **forme seulement** |"
             " regex `Taux de resolution: [0-9.]+ % \\(81 grilles, 0 echec\\)` |\n")
_ROW_GAP = ("| 1 | separateur de chemin | **ecart declare** |"
            " `/` au lieu de `\\`, une seule ligne concernee |\n")


def test_parse_keeps_every_row_of_a_cell():
    """Une cellule peut porter PLUSIEURS lignes de tolerance (#28944 cellule 33
    : les compteurs exacts ET la duree non comparee). Jusqu'ici la derniere
    ligne ecrasait les precedentes : une ligne stricte disparaissait sous la
    ligne toleree posee en dessous."""
    spec = _spec(_ROW_NON_COMPARABLE
                 + "| 1 | `assignations`, `backtracks` | **exacte** (entiers) |"
                   " sortie Python cellule 1 |\n")
    rows = nbci.parse_spec_tolerance_rows(spec)
    assert len(rows[1]) == 2
    assert rows[1][0]["tolerance"] == "**non comparee**"
    assert rows[1][1]["tolerance"] == "**exacte** (entiers)"
    merged = nbci.parse_spec_tolerances(spec)[1]
    assert merged["rows"] == rows[1]
    assert "non comparee" in merged["tolerance"] and "exacte" in merged["tolerance"]


def test_new_vocabulary_is_classified():
    assert nbci._spec_one_row_kind(
        {"quantity": "`Temps(ms)` (6 valeurs)", "tolerance": "**non comparee**",
         "compare": "declaree non comparable"}) == "non_comparable"
    assert nbci._spec_one_row_kind(
        {"quantity": "`Solution (MAC)`", "tolerance": "**forme seulement**",
         "compare": "regex `x`"}) == "form"
    assert nbci._spec_one_row_kind(
        {"quantity": "separateur", "tolerance": "**ecart declare**",
         "compare": "`/` au lieu de `\\`"}) == "declared_gap"
    # accents et casse : la table du coordinateur les porte
    assert nbci._spec_one_row_kind(
        {"quantity": "x", "tolerance": "**non comparée**", "compare": "y"}) == "non_comparable"
    assert nbci._spec_one_row_kind(
        {"quantity": "x", "tolerance": "**forme seule**", "compare": "y"}) == "form"
    assert nbci._spec_one_row_kind(
        {"quantity": "x", "tolerance": "**écart déclaré**", "compare": "y"}) == "declared_gap"


def test_rows_kind_never_loses_a_strict_row():
    """Le kind d'une CELLULE vient de TOUTES ses lignes, et fail-closed : une
    ligne qui exige l'egalite exacte n'est jamais absorbee par une ligne
    tolerante."""
    exact = {"quantity": "a", "tolerance": "**exacte**", "compare": "sortie Python"}
    noncomp = {"quantity": "`Temps(ms)`", "tolerance": "**non comparee**", "compare": "x"}
    inv = {"quantity": "a", "tolerance": "invariants", "compare": "invariants, pas le committe"}
    dur = {"quantity": "a", "tolerance": "durees : presence seule", "compare": "sortie Python"}
    assert nbci.spec_rows_kind([exact, noncomp]) == "strict"
    assert nbci.spec_rows_kind([noncomp, exact]) == "strict"
    assert nbci.spec_rows_kind([inv, inv]) == "invariants"
    assert nbci.spec_rows_kind([inv, exact]) == "strict"
    assert nbci.spec_rows_kind([dur, noncomp]) == "duration"
    assert nbci.spec_rows_kind([noncomp]) == "strict"
    # la ligne fusionnee d'une cellule multi-lignes porte le kind de ses lignes
    # (#28944 cellule 33 : la duree non comparee POSEE SOUS les compteurs exacts)
    merged = nbci.parse_spec_tolerances(_spec(
        _ROW_NON_COMPARABLE
        + "| 1 | `assignations`, `backtracks` | **exacte** (entiers) |"
          " sortie Python cellule 1 |\n"))[1]
    assert merged["rows"] and nbci.spec_row_kind(merged) == "strict"


def test_non_comparable_masks_the_duration_and_keeps_the_counters(tmp_path):
    """La duree n'est pas comparee ; le compteur qui l'accompagne, si."""
    spec = _spec(_ROW_NON_COMPARABLE)
    wt = _repo(tmp_path, [_md(), _code([_stream(_TEMPS_PY)])],
               [_md(), _code([_stream(_TEMPS_RS)])])
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec, spec_ref="#28944")
    assert b["divergences"] == []
    assert len(b["spec_masked"]) == 1 and b["spec_masked"][0]["cell"] == 1
    ids = [m["id"] for m in b["entry"]["measures"]]
    assert "c1_text_structure" in ids           # l'ordre des lignes et des jetons
    assert "c1_text_l1" in ids                  # la ligne de titre
    assert len(ids) == 7                        # titre + en-tete + 4 morceaux + structure
    assert ids[:2] == ["c1_text_l1", "c1_text_l2"]
    _assert_checker_reads_back(wt, b)
    # le compteur qui suit la duree ne voyage PAS avec elle
    bad = _TEMPS_RS.replace("2889322", "2889323")
    wt2 = _repo(tmp_path / "counter", [_md(), _code([_stream(_TEMPS_PY)])],
                [_md(), _code([_stream(bad)])])
    b2 = nbci.build_conformance_entry(wt2, RS, PY, spec_body=spec, spec_ref="#28944")
    assert [d["id"] for d in b2["divergences"]] == ["c1_text"]
    assert "ne couvre que la valeur qu'elle nomme" in b2["divergences"][0]["text"]
    # le message nomme le compteur fautif et JAMAIS la duree toleree : un
    # message qui montre d'abord l'ecart de duree envoie le producteur recopier
    # les constantes du jumeau Python (defaut mesure sur #28944)
    text = b2["divergences"][0]["text"]
    assert "« 2889323 » côté Rust contre « 2889322 » côté Python" in text
    assert "1613" not in text and "15 2/2" not in text


def test_an_invariants_row_beside_an_exact_row_is_named(tmp_path):
    """Deux lignes pour une cellule : des compteurs EXACTS et une grandeur
    « invariants ». La cellule reste stricte (fail-closed : le contrat
    `invariants` declare TOUT le cote Rust absent, les compteurs avec) et la
    divergence dit laquelle de ses lignes n'a pas pu s'appliquer, et comment
    l'ecrire pour qu'elle le soit."""
    spec = _spec("| 1 | `Temps(ms)` (2 valeurs) : durees non reproductibles |"
                 " **invariants** | invariants, pas le committe |\n"
                 "| 1 | `Assigns`, `Backtracks` | **exacte** (entiers) |"
                 " sortie Python cellule 1 |\n")
    wt = _repo(tmp_path, [_md(), _code([_stream(_TEMPS_PY)])],
               [_md(), _code([_stream(_TEMPS_RS)])])
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec, spec_ref="#28944")
    assert [d["id"] for d in b["divergences"]] == ["c1_text"]
    assert b["spec_masked"] == [] and b["spec_absent"] == []
    text = b["divergences"][0]["text"]
    assert "tenues pour strictes" in text and "**invariants**" in text
    assert "« non comparée »" in text


def test_non_comparable_refuses_when_the_declared_count_is_not_read(tmp_path):
    """La ligne declare SIX valeurs ; la colonne n'en porte que deux : le
    masque ne s'applique pas et le dit."""
    spec = _spec("| 1 | `Temps(ms)` (6 valeurs) | **non comparee** | x |\n")
    wt = _repo(tmp_path, [_md(), _code([_stream(_TEMPS_PY)])],
               [_md(), _code([_stream(_TEMPS_RS)])])
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec, spec_ref="#28944")
    assert [d["id"] for d in b["divergences"]] == ["c1_text"]
    assert "6 valeur(s)" in b["divergences"][0]["text"]
    assert b["spec_masked"] == []


def test_non_comparable_refuses_a_value_that_is_not_a_number(tmp_path):
    spec = _spec(_ROW_NON_COMPARABLE)
    bad = _TEMPS_RS.replace("           15 2/2", "           abc 2/2")
    wt = _repo(tmp_path, [_md(), _code([_stream(_TEMPS_PY)])],
               [_md(), _code([_stream(bad)])])
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec, spec_ref="#28944")
    assert [d["id"] for d in b["divergences"]] == ["c1_text"]
    assert "un nombre est attendu" in b["divergences"][0]["text"]


def test_non_comparable_refuses_a_line_more(tmp_path):
    spec = _spec(_ROW_NON_COMPARABLE)
    bad = _TEMPS_RS + "MAC                               81            0           11 2/2\n"
    wt = _repo(tmp_path, [_md(), _code([_stream(_TEMPS_PY)])],
               [_md(), _code([_stream(bad)])])
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec, spec_ref="#28944")
    assert [d["id"] for d in b["divergences"]] == ["c1_text"]
    assert "lignes côté Python" in b["divergences"][0]["text"]


def test_form_masks_the_number_and_pins_the_counters(tmp_path):
    """`forme seulement` : la regex de la ligne est satisfaite par les DEUX
    cotes, et seule la partie variable (le nombre) est masquee."""
    py = "Taux de resolution: 33.7 % (81 grilles, 0 echec)\n"
    rs = "Taux de resolution: 6.1 % (81 grilles, 0 echec)\n"
    spec = _spec(_ROW_FORM)
    wt = _repo(tmp_path, [_md(), _code([_stream(py)])],
               [_md(), _code([_stream(rs)])])
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec, spec_ref="#28944")
    assert b["divergences"] == []
    assert len(b["spec_masked"]) == 1 and b["spec_masked"][0]["cell"] == 1
    ids = [m["id"] for m in b["entry"]["measures"]]
    assert len(ids) == 3 and "c1_text_structure" in ids   # 2 morceaux + structure
    _assert_checker_reads_back(wt, b)
    # le compteur que la regex pinne reste compare : la sortie Rust ne
    # satisfait plus la forme declaree -- le masque ne s'applique pas et le dit
    bad = rs.replace("81 grilles", "82 grilles")
    wt2 = _repo(tmp_path / "counter", [_md(), _code([_stream(py)])],
                [_md(), _code([_stream(bad)])])
    b2 = nbci.build_conformance_entry(wt2, RS, PY, spec_body=spec, spec_ref="#28944")
    assert [d["id"] for d in b2["divergences"]] == ["c1_text"]
    assert "ne satisfait pas la regex" in b2["divergences"][0]["text"]
    assert b2["spec_masked"] == []


_ROWS_RESIDUE = (
    "| 1 | residu des rotations | forme seulement | `rotations [0-9.]+e[+-][0-9]+` |\n"
    "| 1 | residu des azimuts | forme seulement | `azimuts [0-9.]+e[+-][0-9]+` |\n")
_ROW_RESIDUES = ("| 1 | les deux residus | forme seulement |"
                 " `rotations [0-9.]+e[+-][0-9]+, azimuts [0-9.]+e[+-][0-9]+` |\n")
_RESIDUES_PY = "angle +45.0000 deg\ndispersion : rotations 7.8e-16, azimuts 7.8e-14\n"


def _form_cell(tmp_path, py: str, rs: str, rows: str) -> dict:
    wt = _repo(tmp_path, [_md(), _code([_stream(py)])], [_md(), _code([_stream(rs)])])
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=_spec(rows), spec_ref="#1")
    if not b["divergences"]:
        _assert_checker_reads_back(wt, b)
    return b


@pytest.mark.parametrize("rows", [_ROWS_RESIDUE, _ROW_RESIDUES])
@pytest.mark.parametrize("residues", [
    ("4.4e-16", "9.2e-14"),     # both differ
    ("7.8e-16", "9.2e-14"),     # the first one comes out equal
    ("4.4e-16", "7.8e-14"),     # the second one comes out equal
    ("1.3e-15", "0.0e+00"),     # other exponents
])
def test_form_reads_rounding_residues_equal_or_not(tmp_path, rows, residues):
    """Un residu d'arrondi depend de l'ordre des operations : il peut tomber
    egal a celui de Python, ou changer d'exposant. Les deux cas tiennent."""
    rs = _RESIDUES_PY.replace("7.8e-16", residues[0]).replace("7.8e-14", residues[1])
    assert _form_cell(tmp_path / "ok", _RESIDUES_PY, rs, rows)["divergences"] == []
    # everything the regex does not name stays compared
    bad = _form_cell(tmp_path / "bad", _RESIDUES_PY, rs.replace("45.0000", "46.0000"), rows)
    assert [d["id"] for d in bad["divergences"]] == ["c1_text"]
    assert "ne couvre que la valeur" in bad["divergences"][0]["text"]


def test_form_never_masks_a_plain_counter_beside_the_number(tmp_path):
    """Une regex trop large laisse un compteur libre : il differe, la ligne ne
    tient pas."""
    row = "| 1 | taux et essais | forme seulement | `[0-9.]+ %, [0-9]+ essais` |\n"
    bad = _form_cell(tmp_path / "pct", "33.7 %, 81 essais\n", "6.1 %, 82 essais\n", row)
    assert "n'est pas un nombre" in bad["divergences"][0]["text"]
    row = "| 1 | residu et essais | forme seulement | `[0-9.e-]+, [0-9]+ essais` |\n"
    bad = _form_cell(tmp_path / "exp", "7.8e-16, 81 essais\n", "1.3e-15, 82 essais\n", row)
    assert "n'est pas un nombre" in bad["divergences"][0]["text"]


def test_form_row_applies_when_the_first_output_line_is_indented(tmp_path):
    """Issue #2254 : `println!(\" {}", …)` indente la première ligne de la sortie.
    `_segments` strippe le texte de référence, le motif de la ligne 1 ancré en
    `(?m:^…)` ne se relisait plus sur la sortie brute -- le masque « forme
    seulement » était ignoré et la cellule tombait silencieusement au strict."""
    py = " Taux de resolution: 33.7 % (81 grilles, 0 echec)\n"
    rs = " Taux de resolution: 6.1 % (81 grilles, 0 echec)\n"
    b = _form_cell(tmp_path / "ok", py, rs, _ROW_FORM)
    assert b["divergences"] == []
    assert len(b["spec_masked"]) == 1 and b["spec_masked"][0]["cell"] == 1
    # fail-closed : ce que la regex ne nomme pas reste comparé, indenté ou non
    bad = _form_cell(tmp_path / "bad", py, rs.replace("81 grilles", "82 grilles"), _ROW_FORM)
    assert [d["id"] for d in bad["divergences"]] == ["c1_text"]
    assert bad["spec_masked"] == []


def test_form_row_that_cannot_be_read_back_is_named():
    """Issue #2254 : une ligne « forme seulement » dont la mesure ne se relit
    pas sur la sortie Python le DIT, au lieu de laisser le strict sans motif."""
    py = "Taux de resolution: 33.7 % (81 grilles, 0 echec)\n"
    rs = "Taux de resolution: 6.1 % (81 grilles, 0 echec)\n"
    rows = nbci.parse_spec_tolerance_rows(_spec(_ROW_FORM))[1]
    seg = nbci._segments(py)[0]
    out = nbci._masked_segment("c1_text", 1, seg, rs.strip(), rs, "x" + py,
                               rows, "#1", None, set())
    assert out["masked"] is None and out["measures"] == []
    assert "ne se relit pas sur la sortie Python" in out["divergence"]["text"]


def test_declared_gap_masks_the_named_difference_only(tmp_path):
    py = "Dossier Puzzles: <repo>MyIA.AI.Notebooks\\Sudoku\\Puzzles\n"
    rs = "Dossier Puzzles: <repo>MyIA.AI.Notebooks/Sudoku/Puzzles\n"
    spec = _spec(_ROW_GAP)
    wt = _repo(tmp_path, [_md(), _code([_stream(py)])],
               [_md(), _code([_stream(rs)])])
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec, spec_ref="#28944")
    assert b["divergences"] == []
    assert len(b["spec_masked"]) == 1
    _assert_checker_reads_back(wt, b)
    # une AUTRE difference sur la meme ligne : l'ecart declare n'est pas la
    # seule difference -- le masque ne s'applique pas et le dit
    bad = rs.replace("Dossier Puzzles:", "Dossier Puzzles extra:")
    wt2 = _repo(tmp_path / "word", [_md(), _code([_stream(py)])],
                [_md(), _code([_stream(bad)])])
    b2 = nbci.build_conformance_entry(wt2, RS, PY, spec_body=spec, spec_ref="#28944")
    assert [d["id"] for d in b2["divergences"]] == ["c1_text"]
    assert "n'est pas la seule différence" in b2["divergences"][0]["text"]
    assert b2["spec_masked"] == []


@pytest.mark.parametrize("tail", ["", "Total : 3\n"])
def test_a_declared_gap_is_read_on_a_line_only_rust_shows_as_a_banner(tmp_path, tail):
    """CoursIA#33923 cellule 2 : la ligne Rust est exactement la forme declaree, mais la
    porte la retirait comme banniere d'environnement et comparait le jumeau a rien."""
    ref, dec = "Pret : numpy + matplotlib", "Pret : Rust, bibliothèque standard seule"
    assert nbci.drop_leading_env_banner(ref + "\n")[1] == 0
    assert nbci.drop_leading_env_banner(dec + "\n")[1] == 1
    spec = _spec(f"| 1 | ligne d'environnement | écart déclaré | `{ref}` devient `{dec}` |\n")

    def build(name, rust):
        wt = _repo(tmp_path / name, [_md(), _code([_stream(ref + "\n" + tail)])],
                   [_md(), _code([_stream(rust)])])
        return wt, nbci.build_conformance_entry(wt, RS, PY, spec_body=spec, spec_ref="#33923")

    wt, good = build("good", dec + "\n" + tail)
    assert good["divergences"] == []
    # du texte reste : il est mesure ; rien ne reste : le contrat est cite
    assert (len(good["spec_masked"]), len(good["spec_absent"])) == ((1, 0) if tail else (0, 1))
    if tail:
        _assert_checker_reads_back(wt, good)
    else:
        assert dec in good["spec_absent"][0]["reason"]
    # une autre banniere que la forme declaree reste refusee
    _, other = build("other", "Rust, bibliothèque standard seule\n" + tail)
    assert [d["cell"] for d in other["divergences"]] == [1] and other["spec_masked"] == []
    if tail:
        _, wrong = build("wrong", dec + "\nTotal : 4\n")
        assert "n'est pas la seule différence" in wrong["divergences"][0]["text"]


def test_masked_cell_is_written_in_the_yaml_with_its_reason(tmp_path):
    yaml = pytest.importorskip("yaml")
    spec = _spec(_ROW_NON_COMPARABLE)
    wt = _repo(tmp_path, [_md(), _code([_stream(_TEMPS_PY)])],
               [_md(), _code([_stream(_TEMPS_RS)])])
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec, spec_ref="#28944")
    text = nbci.render_conformance_yaml(b)
    assert "Valeurs non comparées" in text
    assert "c1_text : valeur non comparée" in text
    doc = yaml.safe_load(text)
    assert doc[0]["measures"] == b["entry"]["measures"]


def test_gate_goes_green_on_a_masked_cell_and_red_on_a_counter(tmp_path):
    """La porte de l'etape 3 : sous la table du #28944, la duree mesuree par
    le port Rust est acceptee ; un compteur change reste un echec."""
    nbcd = _driver()
    spec = _spec(_ROW_NON_COMPARABLE)
    src = _nb(tmp_path / "twin.ipynb", [_md(), _code([_stream(_TEMPS_PY)])])
    built = _nb(tmp_path / "built.ipynb", [_md(), _code([_stream(_TEMPS_RS)])], "rust")
    strict = nbcd.rust_conformance_gate(src, built)
    assert strict["ok"] is False
    tol = nbcd.rust_conformance_gate(src, built, spec_body=spec, spec_ref="#28944")
    assert tol["ok"] is True and tol["detail"]["cells"] == []
    bad = _nb(tmp_path / "bad.ipynb", [_md(), _code([_stream(_TEMPS_RS.replace(
        "2889322", "2889323"))])], "rust")
    red = nbcd.rust_conformance_gate(src, bad, spec_body=spec, spec_ref="#28944")
    assert red["ok"] is False and red["detail"]["cells"] == [1]


def test_pr_body_says_the_masked_value():
    nbcd = _driver()
    body = nbcd.integration_pr_lines({
        "readme": "Rust", "nav": "list",
        "conformance": {"todo": True, "file": "f.yaml", "measures": 6, "three_sided": 0,
                        "spec_absent": [],
                        "spec_masked": [{"id": "c1_text", "cell": 1,
                                         "reason": "valeur non comparée, déclarée par la spec "
                                                   "(#28944, Tolerances, cellule 1) : "
                                                   "**non comparee**"}],
                        "divergences": []}})
    assert "Valeur non comparée c1_text" in body
    assert "tout le reste comparé" in body



# ------------------------------------------------- ms#1949: the empty table is said

def test_gate_records_the_tolerance_count_and_states_the_cause_on_an_empty_table(tmp_path):
    """A spec without a `## Tolerances` row used to fail like a real divergence, with
    nothing naming the contract (CoursIA#27133, three rounds for nothing)."""
    nbcd = _driver()
    spec = _spec("| 1 | **invariants** | invariants | invariants, pas le committe |\n")
    src = _nb(tmp_path / "twin.ipynb", [_md(), _code([_stream("9 7 2\n")])])
    built = _nb(tmp_path / "built.ipynb", [_md(), _code([_stream("9 6 2\n")])], "rust")
    strict = nbcd.rust_conformance_gate(src, built)
    d = strict["detail"]
    assert strict["ok"] is False and d["spec_tolerances"] == 0
    assert d["cause"] == nbcd.EMPTY_TOLERANCES_CAUSE
    assert d["remedy"] == nbcd.EMPTY_TOLERANCES_REMEDY
    assert "## Tolerances" in d["remedy"] and "#28072" in d["remedy"]
    assert [f["cell"] for f in d["findings"]] == [1]        # the per-cell finding is untouched
    tol = nbcd.rust_conformance_gate(src, built, spec_body=spec, spec_ref="#28072")
    assert tol["ok"] is True and tol["detail"]["spec_tolerances"] == 1
    assert "cause" not in tol["detail"] and "remedy" not in tol["detail"]


def test_a_divergence_under_a_declared_table_is_not_blamed_on_the_spec(tmp_path):
    """With rows in the table, a divergence on an unlisted cell is the port's own."""
    nbcd = _driver()
    spec = _spec("| 1 | **invariants** | invariants | invariants, pas le committe |\n")
    src = _nb(tmp_path / "twin.ipynb",
              [_md(), _code([_stream("9 7 2\n")]), _code([_stream("42\n")])])
    built = _nb(tmp_path / "built.ipynb",
                [_md(), _code([_stream("9 6 2\n")]), _code([_stream("41\n")])], "rust")
    got = nbcd.rust_conformance_gate(src, built, spec_body=spec, spec_ref="#28072")
    assert got["ok"] is False and got["detail"]["cells"] == [2]
    assert got["detail"]["spec_tolerances"] == 1
    assert "cause" not in got["detail"] and "remedy" not in got["detail"]


def test_an_unreadable_table_is_recorded_as_unknown_never_as_zero(monkeypatch, tmp_path):
    from types import SimpleNamespace
    nbcd = _driver()
    src = _nb(tmp_path / "twin.ipynb", [_md(), _code([_stream("9 7 2\n")])])
    built = _nb(tmp_path / "built.ipynb", [_md(), _code([_stream("9 6 2\n")])], "rust")

    def boom(_body):
        raise ValueError("unreadable")

    real = nbcd._load_integrate_module()
    monkeypatch.setattr(nbcd, "_load_integrate_module", lambda: SimpleNamespace(
        conformance_reading=real.conformance_reading, parse_spec_tolerances=boom))
    got = nbcd.rust_conformance_gate(src, built, spec_body="## Tolerances\n")
    assert got["ok"] is False and got["detail"]["spec_tolerances"] is None
    assert "cause" not in got["detail"]
    assert nbcd._failing_on_an_empty_tolerance_table([got]) is False
    assert nbcd._failing_on_an_empty_tolerance_table([got | {"detail": got["detail"] | {"spec_tolerances": 0}}])


# =============================================================================
# CoursIA#32656 / #32531 (18/12) : les lignes que la PAGE declare et que
# l'organe ne lisait pas -- `\|` dans une cellule, lignes « absentes côté
# Rust », lignes « propres à Rust », colonne « hors mesure », lignes « N et M
# ... déclaré ici ».
# =============================================================================

# The real #32531 cell-17 row, shape for shape: escaped pipes in the cells.
_ROW_32531 = ("| 17 | tremble critique (×2), `\\|H(0)\\|` (×4), census (×7 lignes), "
              "coefficient cubique (×3), verdict du tremble fermé, racine triple, "
              "`solve_cutoff` (×5 lignes), bord de fenêtre | exacte (texte) sur "
              "**24 lignes** ; les deux lignes 5 et 7 portent une borne "
              "`\\|H_ferme - H_carnet\\|` différente en Rust (`2.2e-16` contre "
              "`4.4e-16`) : **hors registre**, déclaré ici | sortie Python 17 |\n")


def test_parse_keeps_escaped_pipes_inside_a_cell():
    """#32531: `strip('|').split('|')` cut the row into six pieces and truncated
    its three columns. A `|` escaped `\\|` stays inside its cell, unescaped."""
    cells = nbci._split_spec_table_row("| 17 | a \\| b \\| c | tol | sortie |")
    assert cells == ["17", "a | b | c", "tol", "sortie"]
    rows = nbci.parse_spec_tolerance_rows(_spec(_ROW_32531))
    assert set(rows) == {17} and len(rows[17]) == 1
    r = rows[17][0]
    assert "`|H(0)|` (×4)" in r["quantity"]
    assert r["tolerance"].startswith("exacte (texte) sur **24 lignes**")
    assert "`|H_ferme - H_carnet|`" in r["tolerance"]
    assert r["compare"] == "sortie Python 17"
    # an unescaped pipe still splits; a row that does not yield 4 cells is ignored
    assert nbci._split_spec_table_row("| 1 | a | b | c | d |") == ["1", "a", "b", "c", "d"]
    body = _spec("| 1 | only | three |\n" + _ROW_32531)
    assert set(nbci.parse_spec_tolerance_rows(body)) == {17}


def test_new_row_kinds_are_classified():
    rows = nbci.parse_spec_tolerance_rows(_spec(_ROW_32531))[17]
    assert [nbci._spec_one_row_kind(r) for r in rows] == ["line_gap"]
    assert nbci._declared_line_numbers(rows[0]) == [5, 7]
    # each new word, accents and English spellings
    assert nbci._spec_one_row_kind({
        "quantity": "4 lignes de chargement Python (`X`)",
        "tolerance": "**absentes côté Rust** (témoins négatifs `c03_l21_ref`)",
        "compare": "sortie Python 03"}) == "absent_rust"
    assert nbci._spec_one_row_kind({
        "quantity": "2 lignes", "tolerance": "absent on the rust side",
        "compare": "sortie Python 3"}) == "absent_rust"
    assert nbci._spec_one_row_kind({
        "quantity": "2 lignes propres à Rust (`Socle Rust`)",
        "tolerance": "exactes au motif Rust, tolérance 0",
        "compare": "sortie Rust mesurée"}) == "rust_only"
    assert nbci._spec_one_row_kind({
        "quantity": "2 lignes", "tolerance": "propres au jumeau Rust",
        "compare": "sortie Rust mesurée"}) == "rust_only"
    assert nbci._spec_one_row_kind({
        "quantity": "8 lignes de table (`mode solveur exploitabilite strategie Q`)",
        "tolerance": "exacte sur le **préfixe stable** (colonnes mode, solveur), "
                     "tolérance 0 ; **colonne temps horloge hors mesure**",
        "compare": "sortie Python 11 (préfixe)"}) == "prefix"
    assert nbci._spec_one_row_kind({
        "quantity": "table", "tolerance": "colonne temps horloge hors de la mesure",
        "compare": "sortie Python 11"}) == "prefix"
    assert nbci._spec_one_row_kind({
        "quantity": "borne", "tolerance": "2 lignes ; lines 5 and 7 differ, declared here",
        "compare": "sortie Python 17"}) == "line_gap"
    # non-regression: a count written BEFORE the word, or no `déclaré`, stays strict
    assert nbci._spec_one_row_kind({
        "quantity": "9 lignes communes (2 lignes 3/6 donnes)", "tolerance": "exacte, tolérance 0",
        "compare": "sortie Python 11"}) == "strict"
    assert nbci._spec_one_row_kind({
        "quantity": "x", "tolerance": "lignes 5 et 7 exactes", "compare": "sortie Python 17"}
    ) == "strict"
    # every existing word keeps its kind (the new checks come AFTER them)
    assert nbci._spec_one_row_kind({"quantity": "`Temps(ms)`", "tolerance": "**non comparée**",
                                    "compare": "x"}) == "non_comparable"
    assert nbci._spec_one_row_kind({"quantity": "x", "tolerance": "**forme seulement**",
                                    "compare": "y"}) == "form"
    assert nbci._spec_one_row_kind({"quantity": "x", "tolerance": "**écart déclaré**",
                                    "compare": "y"}) == "declared_gap"
    # a cell with these rows keeps its exact rows (kind of the cell is `strict`)
    assert nbci.spec_rows_kind(rows + [{"quantity": "21 lignes communes",
                                        "tolerance": "exacte, tolérance 0",
                                        "compare": "sortie Python 17"}]) == "strict"


def test_declared_literals_drop_witness_names_and_reference():
    row = {"quantity": "2 lignes (`Socle Rust : x`, `  OpenSpiel non requis : y` ; "
                       "`reference: rust`) et témoins `c03_l21_ref`, `c11_t01_ref`",
           "tolerance": "propres à Rust", "compare": "sortie Rust mesurée"}
    assert nbci._declared_literals(row) == [
        "Socle Rust : x", "  OpenSpiel non requis : y"]


def _cell_text(lines: list[str]) -> list:
    return [_md(), _code([_stream("\n".join(lines) + "\n")])]


_ROW_ABSENT = ("| 1 | 2 lignes de chargement Python (`Socle charge depuis …`, "
               "`OPENSPIEL_AVAILABLE: True`) | **absentes côté Rust** (témoins négatifs "
               "`c01_l03_ref`, `c01_l05_ref`) | sortie Python 1 |\n")
_ROW_RUSTONLY = ("| 1 | 2 lignes propres à Rust (`Socle Rust : definitions locales`, "
                 "`  OpenSpiel non requis : exploitabilite locale` ; `reference: rust`) | "
                 "exactes au motif Rust, tolérance 0 | sortie Rust mesurée |\n")
_PY_RECON = ["ligne commune 1", "ligne commune 2",
             "Socle charge depuis twin.ipynb", "  Classes: A, B", "  OPENSPIEL_AVAILABLE: True"]
_RS_RECON = ["ligne commune 1", "ligne commune 2",
             "Socle Rust : definitions locales", "  Classes: A, B",
             "  OpenSpiel non requis : exploitabilite locale"]


def test_absent_rust_and_rust_only_lines_are_reconciled(tmp_path):
    """#32656 cell 03: the spec FORBIDS copying the 4 Python loading lines and
    declares 2 lines Rust-only. The organ removes the declared lines from each
    side and compares the rest byte for byte; the cell stays measured."""
    spec = _spec(_ROW_ABSENT + _ROW_RUSTONLY)
    wt = _repo(tmp_path, _cell_text(_PY_RECON), _cell_text(_RS_RECON))
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec, spec_ref="#32656")
    assert b["divergences"] == []
    assert len(b["spec_masked"]) == 1 and b["spec_masked"][0]["cell"] == 1
    reason = b["spec_masked"][0]["reason"]
    assert "#32656, Tolerances, cellule 1" in reason
    assert "Socle charge depuis …" in reason and "Socle Rust : definitions locales" in reason
    assert [m["id"] for m in b["entry"]["measures"]] == ["c1_text"]
    _assert_checker_reads_back(wt, b)
    assert nbci.conformance_divergences(wt / PY, wt / RS, spec_body=spec,
                                        spec_ref="#32656") == []


def test_absent_rust_refuses_a_copied_line_even_when_the_text_is_equal(tmp_path):
    """The negative witness of #32656: the `built` notebook COPIED the 4 Python
    loading lines. Strict equality held; the spec says they are ABSENT on the
    Rust side -- the gate refuses them now."""
    spec = _spec(_ROW_ABSENT + _ROW_RUSTONLY)
    wt = _repo(tmp_path, _cell_text(_PY_RECON), _cell_text(_PY_RECON))  # copied verbatim
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec, spec_ref="#32656")
    assert len(b["divergences"]) == 1
    text = b["divergences"][0]["text"]
    assert "ligne de tolérance non applicable (#32656, Tolerances, cellule 1)" in text
    assert "absent_rust" in text and "apparaît côté Rust" in text
    assert b["spec_masked"] == []


@pytest.mark.parametrize("rs_lines, need", [
    (["ligne commune 1 bis", "ligne commune 2", "Socle Rust : definitions locales",
      "  Classes: A, B", "  OpenSpiel non requis : exploitabilite locale"],
     "restantes diffèrent"),                                   # undeclared line changed
    (["ligne commune 1", "ligne commune 2", "Socle charge depuis twin.ipynb",
      "  Classes: A, B", "  OpenSpiel non requis : exploitabilite locale"],
     "apparaît côté Rust"),                                    # absent line still copied
    (["ligne commune 1", "ligne commune 2", "Socle Rust : definitions locales",
      "  Classes: A, B", "  Classes: A, B",
      "  OpenSpiel non requis : exploitabilite locale"],
     "restantes diffèrent"),                                   # a line more
])
def test_reconciliation_is_fail_closed(tmp_path, rs_lines, need):
    spec = _spec(_ROW_ABSENT + _ROW_RUSTONLY)
    wt = _repo(tmp_path, _cell_text(_PY_RECON), _cell_text(rs_lines))
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec, spec_ref="#32656")
    assert len(b["divergences"]) == 1, rs_lines
    assert need in b["divergences"][0]["text"]
    assert b["spec_masked"] == []


def test_absent_rust_literal_missing_from_python_is_named(tmp_path):
    spec = _spec(_ROW_ABSENT)
    py = ["ligne commune 1", "Socle charge depuis twin.ipynb", "  Classes: A, B"]
    rs = ["ligne commune 1", "  Classes: A, B"]
    wt = _repo(tmp_path, _cell_text(py), _cell_text(rs))
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec)
    assert len(b["divergences"]) == 1
    assert "absent côté Python" in b["divergences"][0]["text"]
    assert "OPENSPIEL_AVAILABLE: True" in b["divergences"][0]["text"]


def test_rust_only_literal_appearing_in_python_is_named(tmp_path):
    spec = _spec(_ROW_RUSTONLY)
    py = ["ligne commune 1", "Socle Rust : definitions locales"]
    rs = ["ligne commune 1", "Socle Rust : definitions locales"]
    wt = _repo(tmp_path, _cell_text(py), _cell_text(rs))
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec)
    assert len(b["divergences"]) == 1
    assert "rust_only" in b["divergences"][0]["text"]
    assert "apparaît côté Python" in b["divergences"][0]["text"]


# --- `lignes N et M … déclaré` (CoursIA#32531 cell 17) ---------------------

_ROW_LINE_GAP = ("| 1 | borne | exacte (texte) sur **2 lignes** ; la ligne 2 porte une "
                 "borne `2.2e-16` contre `4.4e-16` : déclaré ici | sortie Python 1 |\n")
_GAP_PY = ["alpha 1.5", "beta 4.4e-16", "gamma ok"]
_GAP_RS = ["alpha 1.5", "beta 2.2e-16", "gamma ok"]


def test_line_gap_masks_only_the_declared_line_and_one_number(tmp_path):
    spec = _spec(_ROW_LINE_GAP)
    wt = _repo(tmp_path, _cell_text(_GAP_PY), _cell_text(_GAP_RS))
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec, spec_ref="#32531")
    assert b["divergences"] == []
    assert len(b["spec_masked"]) == 1
    ids = [m["id"] for m in b["entry"]["measures"]]
    assert "c1_text_l1" in ids and "c1_text_l2" in ids and "c1_text_l3" in ids
    assert "c1_text_structure" in ids
    _assert_checker_reads_back(wt, b)
    assert nbci.conformance_divergences(wt / PY, wt / RS, spec_body=spec) == []


@pytest.mark.parametrize("rs_lines, need", [
    (["alpha 1.5", "beta 2.2e-16", "gamma NOPE"], "ligne 3 non déclarée diffère"),
    (["alpha 1.5", "beta 2.2e-16 oops", "gamma ok"],
     "la structure diffère par autre chose qu'un nombre"),
    (["alpha 1.5", "beta 2.2e-16 changed", "gamma ok"],
     "la structure diffère par autre chose qu'un nombre"),
    (["alpha 1.5", "beta 2.2e-16", "gamma ok", "delta en plus"],
     "lignes côté Python, 4 côté Rust"),
])
def test_line_gap_is_fail_closed(tmp_path, rs_lines, need):
    spec = _spec(_ROW_LINE_GAP)
    wt = _repo(tmp_path, _cell_text(_GAP_PY), _cell_text(rs_lines))
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec, spec_ref="#32531")
    assert len(b["divergences"]) == 1, rs_lines
    assert "ligne de tolérance non applicable (#32531, Tolerances, cellule 1)" in \
        b["divergences"][0]["text"]
    assert need in b["divergences"][0]["text"]
    assert b["spec_masked"] == []


def test_line_gap_tolerates_one_differing_number_when_the_line_has_several(tmp_path):
    spec = _spec("| 1 | borne | la ligne 2 diffère : déclaré ici | sortie Python 1 |\n")
    py = ["alpha ok", "beta 4.4e-16 1.0", "gamma ok"]
    two = ["alpha ok", "beta 2.2e-16 2.0", "gamma ok"]
    wt = _repo(tmp_path / "two", _cell_text(py), _cell_text(two))
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec)
    assert len(b["divergences"]) == 1
    assert "2 jeton(s) numérique(s) diffèrent" in b["divergences"][0]["text"]
    one = ["alpha ok", "beta 2.2e-16 1.0", "gamma ok"]
    wt2 = _repo(tmp_path / "one", _cell_text(py), _cell_text(one))
    b2 = nbci.build_conformance_entry(wt2, RS, PY, spec_body=spec)
    assert b2["divergences"] == [] and len(b2["spec_masked"]) == 1
    _assert_checker_reads_back(wt2, b2)


def test_line_gap_out_of_range_is_named(tmp_path):
    spec = _spec("| 1 | borne | la ligne 9 diffère : déclaré ici | sortie Python 1 |\n")
    wt = _repo(tmp_path, _cell_text(_GAP_PY), _cell_text(_GAP_RS))
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec)
    assert len(b["divergences"]) == 1
    assert "la ligne déclarée 9 n'existe pas" in b["divergences"][0]["text"]


# --- `préfixe stable … colonne … hors mesure` (CoursIA#32656 cell 11) ------

_ROW_PREFIX = ("| 1 | 3 lignes de table (`mode solveur exploitabilite`) | exacte sur le "
               "**préfixe stable** (colonnes mode, solveur, exploitabilité, stratégie Q), "
               "tolérance 0 ; **colonne temps horloge hors mesure** | sortie Python 1 "
               "(préfixe) |\n")
_PFX_PY = ["tableau des modes",
           "      mode  solveur  exploitabilite  temps total",
           "simultaneous  CFR  0.006505  7.243"]
_PFX_RS = ["tableau des modes",
           "      mode  solveur  exploitabilite  temps total",
           "simultaneous  CFR  0.006505  0.048"]


def test_prefix_masks_the_final_clock_column_and_keeps_the_prefix(tmp_path):
    spec = _spec(_ROW_PREFIX)
    wt = _repo(tmp_path, _cell_text(_PFX_PY), _cell_text(_PFX_RS))
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec, spec_ref="#32656")
    assert b["divergences"] == []
    assert len(b["spec_masked"]) == 1 and "colonne temps horloge hors mesure" in \
        b["spec_masked"][0]["reason"]
    ids = [m["id"] for m in b["entry"]["measures"]]
    assert any(i.startswith("c1_text_l") for i in ids) and "c1_text_structure" in ids
    _assert_checker_reads_back(wt, b)
    assert nbci.conformance_divergences(wt / PY, wt / RS, spec_body=spec) == []


def test_prefix_refuses_a_changed_stable_column(tmp_path):
    spec = _spec(_ROW_PREFIX)
    bad = list(_PFX_RS)
    bad[2] = bad[2].replace("CFR", "DCFR")
    wt = _repo(tmp_path, _cell_text(_PFX_PY), _cell_text(bad))
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec, spec_ref="#32656")
    assert len(b["divergences"]) == 1
    assert "ne couvre que la valeur qu'elle nomme" in b["divergences"][0]["text"]


def test_prefix_refuses_a_non_numeric_clock_value(tmp_path):
    spec = _spec(_ROW_PREFIX)
    bad = list(_PFX_RS)
    bad[2] = bad[2].replace("0.048", "abc")
    wt = _repo(tmp_path, _cell_text(_PFX_PY), _cell_text(bad))
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec, spec_ref="#32656")
    assert len(b["divergences"]) == 1
    assert ("prefix : ligne 3 : « abc » côté Rust, une valeur d'horloge est attendue"
            in b["divergences"][0]["text"])
    assert b["spec_masked"] == []
    # the Python side is checked the same way: a non-clock final token there is
    # refused too, and the motif names the Python side
    bad_py = list(_PFX_PY)
    bad_py[2] = bad_py[2].replace("7.243", "abc")
    wt2 = _repo(tmp_path / "python-side", _cell_text(bad_py), _cell_text(_PFX_RS))
    b2 = nbci.build_conformance_entry(wt2, RS, PY, spec_body=spec, spec_ref="#32656")
    assert len(b2["divergences"]) == 1
    assert ("prefix : ligne 3 : « abc » côté Python, une valeur d'horloge est attendue"
            in b2["divergences"][0]["text"])
    assert b2["spec_masked"] == []


def test_prefix_refuses_a_table_with_a_different_line_count(tmp_path):
    """`_mask_prefix` refuses by name when the two sides do not carry the same
    number of lines: one table line more on the Rust side is not a clock gap to
    mask, and the motif counts both sides."""
    spec = _spec(_ROW_PREFIX)
    bad = list(_PFX_RS) + ["MAC  CFR  0.006505  0.011"]
    wt = _repo(tmp_path, _cell_text(_PFX_PY), _cell_text(bad))
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec, spec_ref="#32656")
    assert len(b["divergences"]) == 1
    assert "prefix : 3 lignes côté Python, 4 côté Rust" in b["divergences"][0]["text"]
    assert b["spec_masked"] == []


def test_prefix_refuses_a_table_line_at_the_blank_line_end(tmp_path):
    """The Python table ends at a blank line; the Rust cell still carries tokens
    there. `_mask_prefix` stops at the blank line and refuses a table line
    present on ONE side only, naming the line -- the text after the table is
    never masked."""
    spec = _spec(_ROW_PREFIX)
    py = list(_PFX_PY) + ["", "note apres la table"]
    bad = list(_PFX_RS) + ["ligne de table en plus", "note apres la table"]
    wt = _repo(tmp_path, _cell_text(py), _cell_text(bad))
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec, spec_ref="#32656")
    assert len(b["divergences"]) == 1
    assert b["divergences"][0]["text"].startswith(
        "ligne de tolérance non applicable (#32656, Tolerances, cellule 1) : "
        "prefix : ligne 4 : ligne de table présente d'un seul côté")
    assert b["spec_masked"] == []


def test_prefix_names_the_missing_named_column(tmp_path):
    spec = _spec("| 1 | 3 lignes de table (`mode solveur exploitabilite`) | exacte sur le "
                 "**préfixe stable** (colonnes mode, solveur) ; **colonne horloge hors "
                 "mesure** | sortie Python 1 (préfixe) |\n")
    wt = _repo(tmp_path, _cell_text(_PFX_PY), _cell_text(_PFX_RS))
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec, spec_ref="#32656")
    assert len(b["divergences"]) == 1
    text = b["divergences"][0]["text"]
    assert "la colonne « horloge » ne se retrouve pas" in text
    assert b["spec_masked"] == []


def test_gate_goes_green_on_the_declared_rows_and_red_off_contract(tmp_path):
    nbcd = _driver()
    spec = _spec(_ROW_LINE_GAP)
    src = _nb(tmp_path / "twin.ipynb", _cell_text(_GAP_PY))
    built = _nb(tmp_path / "built.ipynb", _cell_text(_GAP_RS), "rust")
    strict = nbcd.rust_conformance_gate(src, built)
    assert strict["ok"] is False
    tol = nbcd.rust_conformance_gate(src, built, spec_body=spec, spec_ref="#32531")
    assert tol["ok"] is True and tol["detail"]["cells"] == []
    bad = _nb(tmp_path / "bad.ipynb",
              _cell_text(["alpha 1.5", "beta 2.2e-16", "gamma NOPE"]), "rust")
    red = nbcd.rust_conformance_gate(src, bad, spec_body=spec, spec_ref="#32531")
    assert red["ok"] is False and red["detail"]["cells"] == [1]


def test_a_leading_banner_leaves_a_masked_cell_masked_and_readable(tmp_path):
    """18/12: the leading environment banner (LEAD_BANNER_SKIP carried by every
    pattern) and a `non comparée` mask row compose: the cell stays masked, the repo
    checker reads the pieces on the FULL outputs (banner skipped), and a changed
    counter still fails."""
    spec = _spec(_ROW_NON_COMPARABLE)
    banner_py = "numpy 2.5.2 | matplotlib 3.10.8\n"
    banner_rs = "Tete compilee : myia_nb 0.1.0, num-rational 0.4.2, plotters 0.3.7\n"
    wt = _repo(tmp_path, [_md(), _code([_stream(banner_py + _TEMPS_PY)])],
               [_md(), _code([_stream(banner_rs + _TEMPS_RS)])])
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec, spec_ref="#28944")
    assert b["divergences"] == []
    assert len(b["spec_masked"]) == 1 and b["spec_masked"][0]["cell"] == 1
    ids = [m["id"] for m in b["entry"]["measures"]]
    assert "c1_text_structure" in ids and "c1_text_l1" in ids
    assert ("c1: lignes d'environnement (versions) en tête, non mesurées "
            "(1 côté Python, 1 côté Rust)") in b["skipped"]
    _assert_checker_reads_back(wt, b)
    bad = banner_rs + _TEMPS_RS.replace("2889322", "2889323")
    wt2 = _repo(tmp_path / "counter", [_md(), _code([_stream(banner_py + _TEMPS_PY)])],
                [_md(), _code([_stream(bad)])])
    b2 = nbci.build_conformance_entry(wt2, RS, PY, spec_body=spec, spec_ref="#28944")
    assert [d["id"] for d in b2["divergences"]] == ["c1_text"]


# =============================================================================
# jsboige-mcp-servers#2255 (18/12) : `_reconcile_declared` laissait en divergence
# trois cellules de CoursIA#32644 dont chaque ligne déclarée tient -- lignes vides
# comparées (c30, c34), motif de séquence illisible sur la sortie brute (c30, c34),
# capture bornée quand aucune ligne non vide ne reste (c43).
# =============================================================================

_ROW_BARS = ("| 1 | barres de progression (`it/s]`) | **absentes côté Rust** |"
             " sortie Python 1 |\n")
_ROW_PY_VALUES = ("| 1 | `17.206`, `5.91e-12` | **absentes côté Rust** |"
                  " sortie Python 1 |\n")
_ROW_RS_VALUES = ("| 1 | `12.579`, `5.23e-12` | **propres à Rust** |"
                  " sortie Rust mesurée |\n")


def _py_recon_with_a_blank(position: str) -> list:
    """The #32656 cell with ONE blank line more among its kept lines, where the
    real streams put it: the next stream opens with `\\n` (c34, line 7), or
    tqdm's final `\\n` arrives as its own stream after a stdout ending in `\\n`
    (c30, last line)."""
    head = _PY_RECON[0] + "\n"
    tail = "\n".join(_PY_RECON[1:]) + "\n"
    if position == "middle":
        return [_md(), _code([_stream(head), _stream("\n" + tail)])]
    return [_md(), _code([_stream(head + tail), _stream("\n")])]


@pytest.mark.parametrize("position", ["middle", "end"])
def test_declared_reconciliation_sets_empty_lines_aside(tmp_path, position):
    """ms#2255 gap 1 (CoursIA#32644 c30/c34): the two streams do not split the
    blank lines the same way, and no row can name an empty line. The kept lines
    are compared once empty lines are set aside (the soft path's `bruit ignoré`)
    and the cell stays measured."""
    spec = _spec(_ROW_ABSENT + _ROW_RUSTONLY)
    wt = _repo(tmp_path, _py_recon_with_a_blank(position), _cell_text(_RS_RECON))
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec, spec_ref="#32644")
    assert b["divergences"] == []
    assert [m["id"] for m in b["entry"]["measures"]] == ["c1_text"]
    assert len(b["spec_masked"]) == 1
    # what is compared is counted: the 3 non-blank lines common to both sides
    assert "3 ligne(s) commune(s) identique(s) à l'octet près" in \
        b["spec_masked"][0]["reason"]
    # a cell with a masked value is measured: the header says it once (CoursIA#32833, 22/12)
    head = nbci.render_conformance_yaml(b).split("\n- name:")[0]
    assert head.count("c1_text") == 1 and "Cellules non mesurées" not in head
    assert "#   - c1_text : " in head.split("# Valeurs non comparées")[1]
    assert "mesure de séquence" in head
    _assert_checker_reads_back(wt, b)
    assert nbci.conformance_divergences(wt / PY, wt / RS, spec_body=spec,
                                        spec_ref="#32644") == []


def test_declared_reconciliation_names_the_changed_line_never_a_blank_one(tmp_path):
    """The blank-insensitive comparison stays fail-closed, and its message names
    the changed non-blank line -- never the blank line Python carries one
    position earlier (a message blaming a blank sends the port hunting a
    difference that no row can declare)."""
    spec = _spec(_ROW_ABSENT + _ROW_RUSTONLY)
    rs = list(_RS_RECON)
    rs[1] = "ligne commune 2 bis"
    wt = _repo(tmp_path, _py_recon_with_a_blank("middle"), _cell_text(rs))
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec, spec_ref="#32644")
    assert [d["id"] for d in b["divergences"]] == ["c1_text"]
    text = b["divergences"][0]["text"]
    assert "3 contre 3 lignes restantes diffèrent" in text
    assert "« ligne commune 2 bis » contre « ligne commune 2 »" in text
    assert b["spec_masked"] == []


def test_declared_sequence_pattern_reads_on_the_raw_output(tmp_path):
    """ms#2255 gap 2 (CoursIA#32644 c30/c34): the pattern is built on the
    CR->LF normalised lines, where each tqdm fragment is its own line. Read on
    the RAW output -- the text the repo checker replays it on -- a lone `\\r`
    was not the line break it expected. The pattern's line break is now any of
    the three the normalisation reads as one."""
    spec = _spec(_ROW_BARS)
    py_txt = ("ligne commune 1\n"
              "  0%|          | 0/10 [00:00<?, ?it/s]\r"
              " 50%|#####     | 5/10 [00:00<?, ?it/s]\n"
              "ligne commune 2\n")
    wt = _repo(tmp_path, [_md(), _code([_stream(py_txt)])],
               _cell_text(["ligne commune 1", "ligne commune 2"]))
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec, spec_ref="#32644")
    assert b["divergences"] == []
    assert [m["id"] for m in b["entry"]["measures"]] == ["c1_text"]
    assert len(b["spec_masked"]) == 1 and "« it/s] »" in b["spec_masked"][0]["reason"]
    _assert_checker_reads_back(wt, b)        # on the FULL raw outputs


def test_declared_reconciliation_captures_a_blank_line_when_no_common_line_remains(
        tmp_path):
    """ms#2255 gap 3 (CoursIA#32644 c43): every content line of the cell is
    one-sided, the kept lines are blank on both sides. The capture then falls
    on the first kept blank line -- here the trailing one, which the pattern
    must keep instead of clamping the capture onto a removed content line."""
    spec = _spec(_ROW_PY_VALUES + _ROW_RS_VALUES)
    py = ["R^X = 17.206   R^Y = 13.858", "   ecart = 5.91e-12"]
    rs = ["R^X = 12.579   R^Y = 13.238", "   ecart = 5.23e-12"]
    wt = _repo(tmp_path, _cell_text(py), _cell_text(rs))
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec, spec_ref="#32644")
    assert b["divergences"] == []
    assert [m["id"] for m in b["entry"]["measures"]] == ["c1_text"]
    assert len(b["spec_masked"]) == 1
    _assert_checker_reads_back(wt, b)
    assert nbci.conformance_divergences(wt / PY, wt / RS, spec_body=spec,
                                        spec_ref="#32644") == []
    # fail-closed: an undeclared Rust line surviving among the blanks is a divergence
    wt2 = _repo(tmp_path / "extra", _cell_text(py), _cell_text(rs + ["ligne en plus"]))
    b2 = nbci.build_conformance_entry(wt2, RS, PY, spec_body=spec, spec_ref="#32644")
    assert [d["id"] for d in b2["divergences"]] == ["c1_text"]
    assert "lignes restantes diffèrent" in b2["divergences"][0]["text"]
    assert b2["spec_masked"] == []


# =============================================================================
# jsboige-mcp-servers#2252, review 6414081105 (18/12) : the two fail-closed
# guards of the declared lines. The head behaved well, but neither guard was
# pinned: this file stayed green with either one removed.
# =============================================================================

# Cell 1 carries a `line_gap` row that HOLDS on the texts below (line 4 differs
# by ONE number) beside a declared line that does not.
_ROW_GAP_LINE_4 = ("| 1 | borne | exacte (texte) sur **5 lignes** ; la ligne 4 porte "
                   "une borne `2.2e-16` contre `4.4e-16` : déclaré ici | sortie Python 1 |\n")
_COPIED_PY = ["ligne commune 1", "Socle charge depuis twin.ipynb",
              "  OPENSPIEL_AVAILABLE: True", "beta 4.4e-16", "gamma ok"]
_COPIED_RS = ["ligne commune 1", "Socle charge depuis twin.ipynb",
              "  OPENSPIEL_AVAILABLE: True", "beta 2.2e-16", "gamma ok"]


def test_a_broken_declared_line_refuses_the_masks_of_its_cell(tmp_path):
    """The `not decl_broken` term of the masking condition. The port COPIED the
    two Python loading lines the `absent_rust` row declares absent from Rust,
    and the same cell carries a `line_gap` row that holds on the very same
    texts. A declared line that does not hold masks NOTHING of its cell: the
    divergence stays reported, every broken declared line is named, no masked
    piece is written. Without the guard the `line_gap` row masked the bound,
    the copied lines went unreported and the cell turned green."""
    spec = _spec(_ROW_ABSENT + _ROW_GAP_LINE_4)
    wt = _repo(tmp_path, _cell_text(_COPIED_PY), _cell_text(_COPIED_RS))
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec, spec_ref="#32656")
    assert [d["id"] for d in b["divergences"]] == ["c1_text"]
    assert b["divergences"][0]["text"].startswith(
        "ligne de tolérance non applicable (#32656, Tolerances, cellule 1) : "
        "absent_rust : « Socle charge depuis … » apparaît côté Rust (1 ligne(s)) ; "
        "absent_rust : « OPENSPIEL_AVAILABLE: True » apparaît côté Rust (1 ligne(s))")
    assert b["spec_masked"] == []
    assert [m["id"] for m in b["entry"]["measures"]] == ["c1_text"]    # the strict measure alone
    assert nbci.conformance_divergences(wt / PY, wt / RS, spec_body=spec,
                                        spec_ref="#32656") == b["divergences"]
    # the `line_gap` row holds on these very texts: ALONE it masks the bound
    alone = _repo(tmp_path / "gap-alone", _cell_text(_COPIED_PY), _cell_text(_COPIED_RS))
    b2 = nbci.build_conformance_entry(alone, RS, PY, spec_body=_spec(_ROW_GAP_LINE_4))
    assert b2["divergences"] == [] and len(b2["spec_masked"]) == 1


def test_a_declared_line_naming_no_literal_is_refused_on_equal_texts(tmp_path):
    """The `la ligne ne nomme aucun littéral entre backticks` refusal of
    `_declared_side_reasons`. An `absentes côté Rust` row without a backticked
    literal says nothing about which lines are one-sided: it holds nothing, even
    on texts already equal (nothing else in the cell would report it). Without
    the refusal the row read as holding and the cell turned green."""
    spec = _spec("| 1 | 2 lignes de chargement Python | **absentes côté Rust** |"
                 " sortie Python 1 |\n")
    same = ["ligne commune 1", "ligne commune 2"]
    wt = _repo(tmp_path, _cell_text(same), _cell_text(same))
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec, spec_ref="#32656")
    assert [d["id"] for d in b["divergences"]] == ["c1_text"]
    assert b["divergences"][0]["text"].startswith(
        "ligne de tolérance non applicable (#32656, Tolerances, cellule 1) : "
        "absent_rust : la ligne ne nomme aucun littéral entre backticks")
    assert b["spec_masked"] == []


# =============================================================================
# ms#2256 (18/12), review 6416455583: the reconciliation capture took its rank
# on the Rust side, blank lines included. `k` was the rank of the first
# non-blank line of `kept_py` and indexed BOTH `kpy` and `krs`, while the blank
# lines stay in the two kept lists and do not fall at the same rank on both
# sides -- the very case the reconciliation exists for. A blank line before the
# first common line of ONE side only (a separator after a declared banner is
# enough) and the Rust capture fell on another line: « motif de séquence non
# relu ». The capture is the first non-blank KEPT line of EACH side.
# =============================================================================

_A, _B = "ligne commune 1", "ligne commune 2"
_PY_DECL = ["Socle charge depuis twin.ipynb", "  OPENSPIEL_AVAILABLE: True"]
_RS_DECL = ["Socle Rust : definitions locales", "  OpenSpiel non requis : exploitabilite locale"]


def _reconciled_cell(tmp_path: Path, py_lines: list, rs_lines: list) -> tuple:
    """The #32656 cell (spec `_ROW_ABSENT + _ROW_RUSTONLY`: two declared lines
    on each side), the lines each side prints being the arguments."""
    spec = _spec(_ROW_ABSENT + _ROW_RUSTONLY)
    wt = _repo(tmp_path, _cell_text(py_lines), _cell_text(rs_lines))
    return spec, wt, nbci.build_conformance_entry(wt, RS, PY, spec_body=spec, spec_ref="#32644")


def _assert_cell_measured(wt: Path, spec: str, b: dict) -> None:
    """One sequence measure, one masked entry, no divergence; the repo checker
    reads the same value on both FULL outputs; the gate agrees."""
    assert b["divergences"] == []
    assert [m["id"] for m in b["entry"]["measures"]] == ["c1_text"]
    assert len(b["spec_masked"]) == 1
    _assert_checker_reads_back(wt, b)
    assert nbci.conformance_divergences(wt / PY, wt / RS, spec_body=spec,
                                        spec_ref="#32644") == []


@pytest.mark.parametrize("py_lines, rs_lines", [
    (_PY_DECL + ["", _A, _B], _RS_DECL + [_A, _B]),       # the blank line is Python's
    (_PY_DECL + [_A, _B], _RS_DECL + ["", _A, _B]),       # the blank line is Rust's
    (_PY_DECL + ["", _A, _B], _RS_DECL + [_A, "", _B]),   # one on each side, at different ranks
], ids=["python-blank", "rust-blank", "both-at-different-ranks"])
def test_reconciliation_captures_the_first_common_line_of_each_side(tmp_path, py_lines, rs_lines):
    """The captured line is the first non-blank KEPT line of EACH side, read at
    its own rank (the upstream comparison guarantees the two are identical):
    the blank lines may precede it on one side only."""
    spec, wt, b = _reconciled_cell(tmp_path, py_lines, rs_lines)
    _assert_cell_measured(wt, spec, b)
    m = b["entry"]["measures"][0]
    for side, rel in (("python", PY), ("rust", RS)):
        got = _checker_read(nbci.notebook_outputs(wt / rel)[m["sides"][side]["cell"]],
                            m["sides"][side]["pattern"])
        assert got == _A, side
    # the stage-3 gate reads it the same way: green on the declared contract
    nbcd = _driver()
    src = _nb(tmp_path / "twin.ipynb", _cell_text(py_lines))
    built = _nb(tmp_path / "built.ipynb", _cell_text(rs_lines), "rust")
    gate = nbcd.rust_conformance_gate(src, built, spec_body=spec, spec_ref="#32644")
    assert gate["ok"] is True and gate["detail"]["cells"] == []


def test_reconciliation_compares_the_first_common_line_stripped(tmp_path):
    """The capture is read STRIPPED on both sides, as the checker reads a
    region: a first common line indented on both sides is measured."""
    spec, wt, b = _reconciled_cell(tmp_path, _PY_DECL + ["  " + _A, _B],
                                   _RS_DECL + ["  " + _A, _B])
    _assert_cell_measured(wt, spec, b)
    m = b["entry"]["measures"][0]
    for side, rel in (("python", PY), ("rust", RS)):
        assert _checker_read(nbci.notebook_outputs(wt / rel)[m["sides"][side]["cell"]],
                             m["sides"][side]["pattern"]) == _A, side


def test_declared_sequence_pattern_reads_on_a_raw_crlf_output(tmp_path):
    """The line break of the sequence pattern is `\\r\\n`, `\\n` or a lone `\\r`
    (the tqdm fixture above pins the lone `\\r` only). A cell written in raw
    CRLF, a blank line in the middle of both sides, pins the `\\r\\n`."""
    spec = _spec(_ROW_ABSENT + _ROW_RUSTONLY)
    py_txt = "\r\n".join(_PY_DECL + [_A, "", _B]) + "\r\n"
    rs_txt = "\r\n".join(_RS_DECL + [_A, "", _B]) + "\r\n"
    wt = _repo(tmp_path, [_md(), _code([_stream(py_txt)])],
               [_md(), _code([_stream(rs_txt)])])
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec, spec_ref="#32644")
    _assert_cell_measured(wt, spec, b)


@pytest.mark.parametrize("py_lines, rs_lines", [
    (_PY_DECL + ["   ", _A, _B], _RS_DECL + ["", _A, _B]),   # before, Python's
    (_PY_DECL + ["", _A, _B], _RS_DECL + ["   ", _A, _B]),   # before, Rust's
    (_PY_DECL + [_A, "   ", _B], _RS_DECL + [_A, "", _B]),   # in the middle
], ids=["python-before", "rust-before", "python-middle"])
def test_reconciliation_reads_a_line_of_spaces_as_a_blank_line(tmp_path, py_lines, rs_lines):
    """« Blank » is `ln.strip()`: a line of spaces is set aside exactly as an
    empty line is (the soft path's rule), whichever side prints it and wherever
    it stands."""
    spec, wt, b = _reconciled_cell(tmp_path, py_lines, rs_lines)
    _assert_cell_measured(wt, spec, b)


def test_reconciliation_motif_counts_the_blank_lines_set_aside_on_each_side(tmp_path):
    """The motif names its noise as the ordinary path does (« bruit ignoré :
    N ligne(s) vide(s) »): how many kept lines were set aside on each side --
    here the separator line Python prints, and the trailing empty line of each
    text, read the same way as on the ordinary path. The description's count of
    compared lines is read back as well."""
    spec, wt, b = _reconciled_cell(tmp_path, _PY_DECL + ["", _A, _B], _RS_DECL + [_A, _B])
    _assert_cell_measured(wt, spec, b)
    reason = b["spec_masked"][0]["reason"]
    assert ("2 ligne(s) commune(s) identique(s) à l'octet près ; bruit ignoré : "
            "2 ligne(s) vide(s) côté Python, 1 côté Rust") in reason
    assert "2 lignes communes comparées à l'octet près" in \
        b["entry"]["measures"][0]["description"]


# =============================================================================
# ms#2259 (18/12), review 6417710777: the twin of the pinned guard on the
# `prefix` path (`not decl_broken`), and the two `rust_only` refusals of
# `_declared_side_reasons`.
# =============================================================================


def test_a_broken_declared_line_refuses_the_prefix_mask_of_its_cell(tmp_path):
    """The `not decl_broken` term of the PREFIX branch (`prefix_rows and not
    decl_broken ...`, twin of the `line_gap` guard above). The port COPIED the
    two Python loading lines the `absent_rust` row declares absent from Rust,
    and the same cell carries a `prefix` row that holds on the very same texts.
    A declared line that does not hold masks NOTHING of its cell: the
    divergence stays reported, every broken declared line is named, no masked
    piece is written. Without the guard the whole-cell prefix mask masked the
    clock column, the copied lines went unreported and the cell turned green."""
    spec = _spec(_ROW_PREFIX + _ROW_ABSENT)
    load = ["Socle charge depuis twin.ipynb", "  OPENSPIEL_AVAILABLE: True"]
    wt = _repo(tmp_path, _cell_text(_PFX_PY + [""] + load),
               _cell_text(_PFX_RS + [""] + load))
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec, spec_ref="#32656")
    assert [d["id"] for d in b["divergences"]] == ["c1_text"]
    assert b["divergences"][0]["text"].startswith(
        "ligne de tolérance non applicable (#32656, Tolerances, cellule 1) : "
        "absent_rust : « Socle charge depuis … » apparaît côté Rust (1 ligne(s)) ; "
        "absent_rust : « OPENSPIEL_AVAILABLE: True » apparaît côté Rust (1 ligne(s))")
    assert b["spec_masked"] == []
    assert [m["id"] for m in b["entry"]["measures"]] == ["c1_text"]    # the strict measure alone
    # the `prefix` row holds on these very texts: ALONE it masks the clock gap
    alone = _repo(tmp_path / "prefix-alone", _cell_text(_PFX_PY + [""] + load),
                  _cell_text(_PFX_RS + [""] + load))
    b2 = nbci.build_conformance_entry(alone, RS, PY, spec_body=_spec(_ROW_PREFIX))
    assert b2["divergences"] == [] and len(b2["spec_masked"]) == 1


def test_a_rust_only_row_naming_no_literal_is_refused_and_named_rust_only(tmp_path):
    """The « la ligne ne nomme aucun littéral entre backticks » refusal is
    named after the KIND of the row: a `rust_only` row without a backticked
    literal is refused as `rust_only`, never as `absent_rust`."""
    spec = _spec("| 1 | 2 lignes propres à Rust | propres à Rust | sortie Rust mesurée |\n")
    same = ["ligne commune 1", "ligne commune 2"]
    wt = _repo(tmp_path, _cell_text(same), _cell_text(same))
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec, spec_ref="#32656")
    assert [d["id"] for d in b["divergences"]] == ["c1_text"]
    assert b["divergences"][0]["text"].startswith(
        "ligne de tolérance non applicable (#32656, Tolerances, cellule 1) : "
        "rust_only : la ligne ne nomme aucun littéral entre backticks")
    assert b["spec_masked"] == []


def test_a_rust_only_literal_missing_from_rust_is_named(tmp_path):
    """The mirror of `test_absent_rust_literal_missing_from_python_is_named`: a
    `rust_only` row whose literal does not appear in the Rust output holds
    nothing, even on texts already equal, and the motif names the sort and each
    literal in citation order."""
    spec = _spec(_ROW_RUSTONLY)
    same = ["ligne commune 1", "ligne commune 2"]
    wt = _repo(tmp_path, _cell_text(same), _cell_text(same))
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec, spec_ref="#32656")
    assert [d["id"] for d in b["divergences"]] == ["c1_text"]
    assert b["divergences"][0]["text"].startswith(
        "ligne de tolérance non applicable (#32656, Tolerances, cellule 1) : "
        "rust_only : « Socle Rust : definitions locales » est absent côté Rust ; "
        "rust_only : «   OpenSpiel non requis : exploitabilite locale » est absent "
        "côté Rust")
    assert b["spec_masked"] == []


GAP_ELSEWHERE = _spec("| 1 | chemin | écart déclaré | `out/a` au lieu de `out\\a`, une seule ligne concernée |\n")


@pytest.mark.parametrize("py_head,rs_head", [
    ("", "Rust, bibliothèque standard seule\n"),
    ("NumPy 2.5.2 | matplotlib 3.10.8\n", ""),
    ("NumPy 2.5.2 | matplotlib 3.10.8\n", "Rust, bibliothèque standard seule\n"),
    ("", ""),
])
def test_a_declared_gap_on_another_line_leaves_the_banner_out(tmp_path, py_head, rs_head):
    """The row names a form of the SECOND line: a banner on one side only is still dropped."""
    wt = _repo(tmp_path,
               [_md(), _code([_stream(py_head + "Total : 3\nfichier out\\a\nfin\n")])],
               [_md(), _code([_stream(rs_head + "Total : 3\nfichier out/a\nfin\n")])])
    e = nbci.build_conformance_entry(wt, RS, PY, spec_body=GAP_ELSEWHERE, spec_ref="#1")
    assert e["divergences"] == []
    assert len(e["spec_masked"]) == 1 and not e["spec_absent"]


# =============================================================================
# CoursIA#34081, #34083, #34084 (23/12) : quand la ligne « écart déclaré » ne
# tient pas, la raison cite la LIGNE Rust que la porte accepterait. Le modèle
# avait imprimé la forme déclarée « Rust, bibliothèque standard seule » à la
# place de la ligne entière « Imports OK : json, re (…) » ; le constat nommait
# les deux formes et le premier écart, jamais la ligne à écrire, et les grains
# ont perdu leurs tours de révision à contester. Message seul : le verdict ne
# change pas -- les tests épinglent le texte ancien, indice retiré.
# =============================================================================

# La ligne de tolérance de #34084, forme pour forme (la cellule y est la 3).
ROW_34084 = ("| 1 | ligne d'environnement | écart déclaré : `json, re "
             "(bibliotheque standard, aucune dependance externe)` côté Python, "
             "`Rust, bibliothèque standard seule` côté Rust | sorties Python |\n")
_REF_34084 = "json, re (bibliotheque standard, aucune dependance externe)"
_DEC_34084 = "Rust, bibliothèque standard seule"
_LINE_34084 = "Imports OK : " + _REF_34084
_TAIL_34084 = ("Depot openai/math fige au commit d8a83e95f2784780115951f4e26343f0de305676 "
               "(2026-12-15T07:46:08Z) -- toutes les mesures du carnet viennent de cet "
               "instantane.\n")
_WANT_34084 = "Imports OK : Rust, bibliothèque standard seule"
_AT_34084 = "ligne de tolérance non applicable (#34084, Tolerances, cellule 1) : "
_NOT_ONLY = (f"declared_gap : l'écart « {_DEC_34084} » au lieu de « {_REF_34084} » "
             "n'est pas la seule différence")


def _finding(tmp_path: Path, py: str, rs: str, row: str = ROW_34084) -> str:
    wt = _repo(tmp_path, [_md(), _code([_stream(py)])], [_md(), _code([_stream(rs)])])
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=_spec(row), spec_ref="#34084")
    assert [d["id"] for d in b["divergences"]] == ["c1_text"], b["divergences"]
    assert b["spec_masked"] == [] and b["spec_absent"] == []
    return b["divergences"][0]["text"]


def test_a_declared_gap_not_holding_names_the_rust_line_it_would_accept(tmp_path):
    """The shape of #34084: the Rust line kept the declared form and lost
    `Imports OK : `. The reason now says the whole line this gate accepts, and
    nothing else moves: the old message is found whole around the addition."""
    py, rs = _LINE_34084 + "\n" + _TAIL_34084, _DEC_34084 + "\n" + _TAIL_34084
    text = _finding(tmp_path, py, rs)
    assert text == (
        _AT_34084 + _NOT_ONLY
        + f" ; ligne attendue côté Rust : « {_WANT_34084} »"
          " (ligne 1 du jumeau Python, seul l'écart déclaré remplacé)"
        + " -- la cellule reste comparée strictement ; premier écart : "
        + nbci._first_diff(py.strip(), rs.strip()))
    # the two other shapes of the day: the whole cell (#34081), and a suffix
    # of its own on the Rust line (#34083)
    assert f"ligne attendue côté Rust : « {_WANT_34084} »" in _finding(
        tmp_path / "cell", "Imports OK : 3.13.16 -- 3.11.1\n", _DEC_34084 + "\n",
        ROW_34084.replace(_REF_34084, "3.13.16 -- 3.11.1"))
    assert f"ligne attendue côté Rust : « {_WANT_34084} »" in _finding(
        tmp_path / "suffix", "Imports OK : math, random\nTotal : 3\n",
        _DEC_34084 + " ; graine 20261124\nTotal : 3\n",
        ROW_34084.replace(_REF_34084, "math, random"))


def test_the_matching_case_still_passes_and_the_named_line_is_the_accepted_one(tmp_path):
    """The line the reason names is the one the row accepts: printed, the cell is
    masked-measured exactly as before and the checker reads it back."""
    spec = _spec(ROW_34084)
    py = [_md(), _code([_stream(_LINE_34084 + "\n" + _TAIL_34084)])]
    good = _repo(tmp_path / "good", py, [_md(), _code([_stream(_WANT_34084 + "\n" + _TAIL_34084)])])
    b = nbci.build_conformance_entry(good, RS, PY, spec_body=spec, spec_ref="#34084")
    assert b["divergences"] == [] and b["spec_absent"] == []
    assert len(b["spec_masked"]) == 1 and "écart déclaré" in b["spec_masked"][0]["reason"]
    _assert_checker_reads_back(good, b)
    # even when the whole cell is the declared line, the row yields a masked
    # measure (`_declared_gap_holds` is the strict-divergence fallback, and this
    # cell is not one): same reading as before, only the message changed
    cell = _repo(tmp_path / "cell", [_md(), _code([_stream(_LINE_34084 + "\n")])],
                 [_md(), _code([_stream(_WANT_34084 + "\n")])])
    c = nbci.build_conformance_entry(cell, RS, PY, spec_body=spec, spec_ref="#34084")
    assert c["divergences"] == [] and c["spec_absent"] == []
    assert len(c["spec_masked"]) == 1
    _assert_checker_reads_back(cell, c)


def test_the_expected_line_is_the_first_one_the_rust_text_gets_wrong():
    """`(line number, Rust line)` on the FIRST line where the Rust text parts from
    the text the row would accept, `None` when the Python line there carries no
    reference form (the row says nothing of it), when the Rust side runs past
    the expected text, or when the row declares a count of concerned lines that
    is not read (no single line can then make it hold)."""
    expected = nbci._declared_expected_line

    def rows(text):
        return nbci.parse_spec_tolerance_rows(_spec(text))[1][0]

    row = rows(ROW_34084)
    one_line = rows(ROW_34084.replace("écart déclaré :", "écart déclaré, une seule ligne concernée :"))
    unreadable = rows(ROW_34084.replace("écart déclaré :",
                                        "écart déclaré, " + "1" * 5000 + " lignes concernées :"))

    def first(py, rs, r=row):
        return expected(py, rs, _REF_34084, _DEC_34084, r)

    assert first(_LINE_34084 + "\n", _DEC_34084 + "\n") == (1, _WANT_34084)
    assert first("tête\n" + _LINE_34084 + "\nfin\n",
                 "tête\n" + _DEC_34084 + "\nfin\n") == (2, _WANT_34084)
    # line 1 is right, line 2 is not: nothing is promised about line 2
    assert first(_LINE_34084 + "\nTotal : 3\n", _WANT_34084 + "\nTotal : 4\n") is None
    # the Rust side lacks the line / prints one more: no line to quote, or none
    # of the row's
    assert first("tête\n" + _LINE_34084 + "\n", "tête\n") == (2, _WANT_34084)
    assert first(_LINE_34084 + "\n", _WANT_34084 + "\nen plus\n") is None
    # the row holds: there is no line to promise
    assert first(_LINE_34084, _WANT_34084) is None
    # the same form on two lines: the first the Rust text gets wrong is named
    twice = _LINE_34084 + "\n" + _LINE_34084 + "\n"
    assert first(twice, _WANT_34084 + "\n" + _DEC_34084 + "\n") == (2, _WANT_34084)
    # ... unless the row declares ONE concerned line: two are read, the row can
    # never hold and no line is promised; a count that is not a number neither
    assert first(twice, _WANT_34084 + "\n" + _DEC_34084 + "\n", one_line) is None
    assert first(_LINE_34084 + "\n", _DEC_34084 + "\n", unreadable) is None


def test_the_expected_line_is_bounded_and_its_cut_is_said():
    """A long Python line never makes the finding an unbounded wall, and the cut
    keeps the head of the line (the prefix the port lost)."""
    long_py = "Imports OK : " + "x" * 400 + " " + _REF_34084 + "\n"
    row = nbci.parse_spec_tolerance_rows(_spec(ROW_34084))[1][0]
    spans, spans_rs, why = nbci._mask_declared_gap(long_py, _DEC_34084 + "\n", row)
    assert spans == [] and spans_rs == [] and why is not None
    m = re.search(r" ; ligne attendue côté Rust : « (.*?) »", why)
    assert m is not None
    quoted = m.group(1)
    assert quoted.startswith("Imports OK : ")
    assert len(quoted) <= nbci.DECLARED_EXPECTED_MAX + 40
    assert "…" in quoted and "caractères non montrés" in quoted
    # a line that fits is never cut, and its quoted length is exact
    assert nbci._bounded_quote(_WANT_34084) == _WANT_34084
    exact = "a" * nbci.DECLARED_EXPECTED_MAX
    assert nbci._bounded_quote(exact) == exact
    assert nbci._bounded_quote(exact + "b").startswith(exact)
    # the reason stays short: the old one, plus the bounded quote and its clause
    assert len(why) < len(_NOT_ONLY) + nbci.DECLARED_EXPECTED_MAX + 120


def test_the_old_message_stays_when_no_line_can_be_promised(tmp_path):
    """Ambiguous or absent literal, a difference elsewhere, a count of lines the
    row does not declare: the reason is the old one, byte for byte."""
    not_readable = "declared_gap : une seule des deux formes doit être lisible côté Python"
    one_line = ROW_34084.replace("écart déclaré :", "écart déclaré, une seule ligne concernée :")
    twice = "\n".join([_LINE_34084, _LINE_34084]) + "\n"
    cases = [
        # the reference form is on NO Python line: no substitution is computed
        ("absent literal", "Ligne : 3\n", _DEC_34084 + "\n", ROW_34084, not_readable),
        # both forms are readable on the Python side: no reference is decided
        ("ambiguous literal", _LINE_34084 + "\n" + _DEC_34084 + "\n",
         _DEC_34084 + "\n" + _DEC_34084 + "\n", ROW_34084, not_readable),
        # the declared gap is right on line 1 and the difference sits on line 2:
        # a line the row says nothing about
        ("difference on another line", _LINE_34084 + "\nTotal : 3\n",
         _WANT_34084 + "\nTotal : 4\n", ROW_34084, _NOT_ONLY),
        # the row declares ONE concerned line and two are read: whatever else
        # differs, that count alone keeps the row from ever holding
        ("declared line count not read", twice, _DEC_34084 + "\n" + _DEC_34084 + " x\n",
         one_line, _NOT_ONLY),
    ]
    for case, py, rs, row, why in cases:
        assert _finding(tmp_path / case.replace(" ", "_"), py, rs, row) == (
            _AT_34084 + why + " -- la cellule reste comparée strictement ; premier écart : "
            + nbci._first_diff(py.strip(), rs.strip())), case


def test_a_declared_count_that_does_not_hold_is_still_its_own_message(tmp_path):
    """The substitution is right and the count is not: the old message, unchanged
    by the hint (it comes with no other difference to explain)."""
    row = ROW_34084.replace("écart déclaré :", "écart déclaré, une seule ligne concernée :")
    twice = _LINE_34084 + "\n" + _LINE_34084 + "\n"
    rs = (_WANT_34084 + "\n") * 2
    text = _finding(tmp_path, twice, rs, row)
    assert text == (
        _AT_34084 + "declared_gap : la ligne déclare 1 ligne(s) concernée(s), 2 lue(s)"
        " -- la cellule reste comparée strictement ; premier écart : "
        + nbci._first_diff(twice.strip(), rs.strip()))
    assert "ligne attendue" not in text


def test_the_expected_line_reaches_the_reviser_through_the_gate_uncut(tmp_path):
    """Gate -> synthesized finding -> revision prompt. Nothing on that way cuts a
    finding's text (the driver's cuts are on its views and on the issue body;
    the gate caps a COUNT of findings), and the prompt's JSON carries the line
    whole, before the complete outputs that follow the findings."""
    nbcd = _driver()
    spec = _spec(ROW_34084)
    src = _nb(tmp_path / "twin.ipynb",
              [_md(), _code([_stream(_LINE_34084 + "\n" + _TAIL_34084)])])
    built = _nb(tmp_path / "built.ipynb",
                [_md(), _code([_stream(_DEC_34084 + "\n" + _TAIL_34084)])], "rust")
    gate = nbcd.rust_conformance_gate(src, built, spec_body=spec, spec_ref="#34084")
    assert gate["ok"] is False and gate["detail"]["cells"] == [1]   # the verdict, unchanged
    want = "ligne attendue côté Rust : « " + _WANT_34084 + " »"
    assert want in gate["detail"]["findings"][0]["text"]
    findings = nbcd.gate_repair_findings({"gates": [gate]})
    assert len(findings) == 1 and findings[0]["severity"] == "major"
    detail = findings[0]["detail"]
    assert want in detail and gate["detail"]["findings"][0]["text"] in detail
    prompt = nbcd.revision_prompt(
        {"title": "Portage Rust", "body": "spec", "comments": []}, "vue du carnet", findings,
        conformance_full=nbcd.conformance_full_outputs({"gates": [gate]}), rust=True)
    block = prompt.split("## Constats du vérificateur\n", 1)[1].split("\n\n", 1)[0]
    assert json.loads(block) == [{"cell": 1, "severity": "major", "detail": detail}]
    assert "TRONQUÉ" not in block and "ligne attendue côté Rust" in block
    assert nbcd.cited_cells(findings) == [1]


# ------------------------------------------------- an unreadable row (ms#2304)

# CoursIA#33156 cell 13, shape for shape: the gap is told in prose, there are not two
# backticked forms to substitute one for the other.
_ROW_PROSE_GAP = ("| 1 | la résolution | écart déclaré : la sortie committée est un échec "
                  "d'environnement, le port imprime la branche de succès | sortie Python |\n")
_FAILURE = "Erreur lors de la resolution\n"
_UNREADABLE = "ligne de tolérance illisible (#33156, Tolerances, cellule 1) : « "


@pytest.mark.parametrize("port", [_FAILURE, "Solution trouvée : 4 actions\n"])
def test_an_unreadable_declared_gap_row_is_a_finding_never_a_measure(tmp_path, port):
    """The port copied the committed failure: the strict measure accepted the copy and would
    have rejected the success the spec asks for. Copied or not, the cell gets no measure and
    the finding names the row."""
    wt = _repo(tmp_path, [_md(), _code([_stream(_FAILURE)]), _code([_stream("fin\n")])],
               [_md(), _code([_stream(port)]), _code([_stream("fin\n")])])
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=_spec(_ROW_PROSE_GAP),
                                     spec_ref="#33156")
    assert [m["id"] for m in b["entry"]["measures"]] == ["c2_text"]
    assert [(d["id"], d["cell"]) for d in b["divergences"]] == [("c1_text", 1)]
    text = b["divergences"][0]["text"]
    assert text.startswith(_UNREADABLE) and "le port imprime la branche de succès" in text
    assert f"#   - c1_text: {text}" in nbci.render_conformance_yaml(b)


def test_an_unreadable_row_writes_no_measure_of_the_text_beside_a_figure(tmp_path):
    figure = {"output_type": "display_data", "metadata": {},
              "data": {"text/plain": "<Figure size 640x480 with 1 Axes>", "image/png": "iVBOR"}}
    cell = _code([_stream("plan trouvé en 4 actions\n"), figure])
    wt = _repo(tmp_path, [_md(), cell],
               [_md(), _code([_stream("plan trouvé en 4 actions\n")])])
    assert [m["id"] for m in nbci.build_conformance_entry(wt, RS, PY)["entry"]["measures"]] \
        == ["c1_fig1"]
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=_spec(_ROW_PROSE_GAP),
                                     spec_ref="#33156")
    assert b["entry"]["measures"] == []
    assert [d["id"] for d in b["divergences"]] == ["c1_text"]
    assert b["divergences"][0]["text"].startswith(_UNREADABLE)


@pytest.mark.parametrize("output,said", [
    # CoursIA#33899 c3: four literals, over a version banner no measure ever pinned
    ("python      3.13.16\nnumpy       2.5.3\nmatplotlib  3.11.2\n",
     ["c1: bannière d'environnement (versions) côté Python, non mesurée"]),
    ("Temps : 12.5 ms\n", []),          # a duration line only: an anchor, no segment
])
def test_an_unreadable_row_over_a_cell_with_nothing_to_measure_says_nothing(
        tmp_path, output, said):
    row = ("| 1 | les trois lignes de versions | écart déclaré : `python 3.13.16`, "
           "`numpy 2.5.2`, `matplotlib 3.10.3` côté Python, `Rust, bibliothèque standard "
           "seule` côté Rust | sorties Python |\n")
    wt = _repo(tmp_path, [_md(), _code([_stream(output)])],
               [_md(), _code([_stream("Rust, bibliothèque standard seule\n")])])
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=_spec(row), spec_ref="#33899")
    assert b["divergences"] == [] and b["entry"]["measures"] == []
    assert b["skipped"] == said


def test_the_gate_surfaces_an_unreadable_row_on_equal_outputs(tmp_path):
    nbcd = _driver()
    src = _nb(tmp_path / "twin.ipynb", [_md(), _code([_stream(_FAILURE)])])
    built = _nb(tmp_path / "built.ipynb", [_md(), _code([_stream(_FAILURE)])], "rust")
    assert nbcd.rust_conformance_gate(src, built)["ok"] is True
    gate = nbcd.rust_conformance_gate(src, built, spec_body=_spec(_ROW_PROSE_GAP),
                                      spec_ref="#33156")
    assert gate["ok"] is False and gate["detail"]["cells"] == [1]
    assert _UNREADABLE in gate["detail"]["findings"][0]["text"]


# =============================================================================
# 29/12, CoursIA#35257 (ICT-01): the twin had moved a folder, the `absent_rust` row still
# named the old path. The gate refused it 2 h 52 after the launch, on two identical outputs.

def test_a_row_no_port_can_satisfy_is_read_on_the_twin_alone(tmp_path):
    wt = _repo(tmp_path, _cell_text(["Fichier : nouveau/chemin.lean", "sorry : 0"]),
               _cell_text(["x"]))
    row = "| 1 | `Fichier : ancien/chemin.lean` | **absentes côté Rust** | sortie Python 1 |\n"
    assert nbci.stale_declared_rows(_spec(row), wt / PY) == [
        "cellule 1 : absent_rust : « Fichier : ancien/chemin.lean » est absent côté Python"]
    # the gate agrees on ANY port, a perfect one included
    same = _repo(tmp_path / "same", _cell_text(["Fichier : nouveau/chemin.lean", "sorry : 0"]),
                 _cell_text(["Fichier : nouveau/chemin.lean", "sorry : 0"]))
    assert nbci.build_conformance_entry(same, RS, PY, spec_body=_spec(row))["divergences"]


@pytest.mark.parametrize("row", [_ROW_ABSENT, _ROW_RUSTONLY, _ROW_GAP_LINE_4, _ROW_PREFIX])
def test_a_row_that_waits_for_the_port_is_not_stale(tmp_path, row):
    """What depends on the Rust side is not judged before the port exists."""
    wt = _repo(tmp_path, _cell_text(_COPIED_PY), _cell_text(["x"]))
    assert nbci.stale_declared_rows(_spec(row), wt / PY) == []


@pytest.mark.parametrize("row, want", [
    ("| 1 | 2 lignes de chargement | **absentes côté Rust** | sortie Python 1 |\n",
     "absent_rust : la ligne ne nomme aucun littéral entre backticks"),
    ("| 1 | 1 ligne propre à Rust (`ligne commune 1`) | propres à Rust | sortie Rust |\n",
     "rust_only : « ligne commune 1 » apparaît côté Python (1 ligne(s))"),
])
def test_a_row_without_a_literal_or_printed_by_the_twin_is_stale(tmp_path, row, want):
    wt = _repo(tmp_path, _cell_text(["ligne commune 1", "ligne commune 2"]), _cell_text(["x"]))
    assert nbci.stale_declared_rows(_spec(row), wt / PY) == [f"cellule 1 : {want}"]


def test_stale_rows_of_a_cell_the_gate_does_not_measure_are_not_judged(tmp_path):
    row = "| 1 | `jamais imprime` | **absentes côté Rust** | sortie Python 1 |\n"
    wt = _repo(tmp_path, _cell_text(["<object at 0x7f3a2b1c4d50>"]), _cell_text(["x"]))
    assert nbci.stale_declared_rows(_spec(row), wt / PY) == []
    assert nbci.stale_declared_rows(None, wt / PY) == []


# =============================================================================
# 29/12, CoursIA#35258 (RL-03 c16): the spec waived « Using cuda device », the strict text went on
# asking for the two « Wrapping the env … » lines, and the port wrote them out by hand.

_SB3 = ["Using cuda device", "Wrapping the env with a `Monitor` wrapper", "Wrapping the env in a DummyVecEnv."]
_ROW_CUDA = "| 1 | `Using cuda device` | **absentes côté Rust** | sortie Python 1 |\n"


@pytest.mark.parametrize("spec", [None, _spec(_ROW_CUDA)], ids=["no-row", "row-for-one-line"])
def test_no_port_is_asked_for_the_log_of_a_library(tmp_path, spec):
    wt = _repo(tmp_path, _cell_text(_SB3 + ["pas : 5000"]), _cell_text(["pas : 5000"]))
    b = nbci.build_conformance_entry(wt, RS, PY, spec_body=spec, spec_ref="#35258")
    assert b["divergences"] == [] and [m["id"] for m in b["entry"]["measures"]] == ["c1_text"]
    assert "journal d'une bibliothèque Python, reconnu par le harnais" in b["spec_masked"][0]["reason"]
    assert ("déclarées par la spec" in b["spec_masked"][0]["reason"]) is bool(spec)
    _assert_checker_reads_back(wt, b)


def test_a_port_that_copies_the_log_is_refused(tmp_path):
    wt = _repo(tmp_path, _cell_text(_SB3 + ["pas : 5000"]), _cell_text(_SB3[1:] + ["pas : 5000"]))
    found = nbci.conformance_divergences(wt / PY, wt / RS)
    assert len(found) == 1 and "« Wrapping the env in a DummyVecEnv. » apparaît côté Rust" in found[0]["text"]


def test_the_rest_of_the_cell_stays_strict(tmp_path):
    wt = _repo(tmp_path, _cell_text(_SB3 + ["pas : 5000"]), _cell_text(["pas : 4000"]))
    assert "5000" in nbci.conformance_divergences(wt / PY, wt / RS)[0]["text"]


def test_a_cell_made_of_library_lines_alone_is_not_measured(tmp_path):
    wt = _repo(tmp_path, _cell_text(_SB3), _cell_text(["politique entraînée"]))
    b = nbci.build_conformance_entry(wt, RS, PY)
    assert b["divergences"] == [] and b["entry"]["measures"] == []
    assert b["skipped"] == ["c1: journal d'une bibliothèque côté Python, non mesuré"]


def test_a_cell_the_reconciliation_does_not_read_keeps_its_rows():
    masked = [{"quantity": "le score", "tolerance": "non comparée", "compare": "sortie Python 1"}]
    assert nbci.with_library_row("Using cpu device\nscore 3\n", masked) == masked
    assert nbci.with_library_row("score 3\n", []) == []


def test_the_name_of_a_python_type_is_not_asked_of_a_port(tmp_path):
    wt = _repo(tmp_path, _cell_text(["action : 1", "type : <class 'int'>"]), _cell_text(["action : 1"]))
    b = nbci.build_conformance_entry(wt, RS, PY)
    assert b["divergences"] == [] and [m["id"] for m in b["entry"]["measures"]] == ["c1_text"]
    _assert_checker_reads_back(wt, b)


_LAKE = ["Lancement de `lake build Conway`...", "Build completed successfully (8804 jobs).", "SUCCESS : 0 sorry"]


def test_the_journal_of_a_lake_build_is_not_asked_of_a_port(tmp_path):
    wt = _repo(tmp_path, _cell_text(_LAKE), _cell_text(["2 fichiers Lean lus"]))
    b = nbci.build_conformance_entry(wt, RS, PY)
    assert b["divergences"] == [] and b["entry"]["measures"] == []
    assert b["skipped"] == ["c1: journal d'un `lake build` côté Python, que le port ne lance pas, non mesuré"]


def test_a_spec_row_on_a_lake_cell_keeps_the_last_word(tmp_path):
    row = "| 1 | `SUCCESS : 0 sorry` | **absentes côté Rust** | sortie Python 1 |\n"
    wt = _repo(tmp_path, _cell_text(_LAKE), _cell_text(["2 fichiers Lean lus"]))
    assert nbci.build_conformance_entry(wt, RS, PY, spec_body=_spec(row), spec_ref="#35258")["divergences"]
