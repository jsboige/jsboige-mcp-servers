#!/usr/bin/env python3
# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Authored here (blank-spec generator) — no jsboige/vllm original. The lane-local
# originals (po-2028 batch generators gen-o87/o88/o89.py, 28/11, and the ai-01:vllm
# generator) hard-coded D:/dev/CoursIA, one batch directory and one spec list; this
# port takes the repository, the ref and the specs file as arguments. This tree is
# the source of truth.
# Harness base is the vllm re-copy @ 7a09e1caec22441d9402ab25a222206c8905bfe1.
# -----------------------------------------------------------------------------
"""Tests of the blank-spec generator: every statement of the body is measured on the notebook it cites.

Synthetic notebooks and a fake tree: no git, no network. One end-to-end test builds a throwaway git
repository in tmp_path to exercise the real reader and the CLI (skipped when git is absent).
"""
from __future__ import annotations

import importlib.util
import json
import shutil
import subprocess
import sys
import warnings
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("nb_coder_blank_spec", HERE / "nb_coder_blank_spec.py")
bs = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = bs  # dataclasses resolve their module through sys.modules
_spec.loader.exec_module(bs)

FOLDER = "Nb/Search/Part1"
SRC = f"{FOLDER}/Search-07-Demo-Python.ipynb"
CS = f"{FOLDER}/Search-07-Demo-CSharp.ipynb"
RS = f"{FOLDER}/Search-07-Demo-Rust.ipynb"


def code(src: str, outputs=None) -> dict:
    return {"cell_type": "code", "source": src, "outputs": outputs or [], "metadata": {}, "execution_count": 1}


def md(src: str) -> dict:
    return {"cell_type": "markdown", "source": src, "metadata": {}}


def notebook(*cells) -> dict:
    return {"cells": list(cells), "metadata": {}, "nbformat": 4, "nbformat_minor": 5}


NB = notebook(
    md("# Search-07"),
    code("import numpy as np\nimport matplotlib.pyplot as plt"),
    code("rng = np.random.default_rng(42)\nx = rng.normal(size=3)\nprint(x | 1)"),
    code("plt.plot([1, 2])\nplt.show()", outputs=[{"output_type": "display_data", "data": {"image/png": "BBBB"}}]),
    code("# Exercice 1 : completer la fonction\ndef f():\n    pass"),
    code("# Exemple guide\nprint(1)"),
    code("from scipy.stats import entropy\nprint(entropy([0.5, 0.5]))"),
    code("print('done')", outputs=[{"output_type": "display_data", "data": {"image/png": "AAAA"}}]),
)

SPEC = {"file": "search-07", "title": "Parité C# : Search-07-Demo", "grain": "parite-csharp/search",
        "parent": 26070, "source": SRC, "target": CS, "objet": "Porter le carnet.",
        "notes": ["Note propre au carnet.", {"clause": "culture"}],
        "libraries": [
            {"roots": ["numpy", "scipy"], "package": "MathNet.Numerics", "version": "5.0.0",
             "license": "MIT", "verdict": "natif", "precedent": "#26800"},
            {"roots": ["matplotlib"], "package": "PlotSvg", "version": "2.3.0",
             "license": "MIT", "verdict": "natif"},
        ]}


def ctx(lang="csharp") -> "bs.Context":
    return bs.Context(lang=bs.LANGS[lang], ref="origin/main", ref_sha="abcdef1234", today="28/11")


def measure(nb=NB, target=False, rust=False, csharp=False, names=()) -> "bs.Measure":
    return bs.Measure(sha="0123456789abcdef0123", nb=nb, target_on_ref=target, rust_on_ref=rust,
                      csharp_on_ref=csharp, folder_names=list(names))


# ---- inventory ---------------------------------------------------------------------------------

def test_inventory_archetype_precedence_and_verbatim_first_line():
    rows = bs.inventory(NB, bs.LANGS["csharp"], force_solved=(5,), force_exo=(), force_pre=())
    by = {r["index"]: r for r in rows}
    assert [r["index"] for r in rows] == [1, 2, 3, 4, 5, 6, 7]
    assert by[1]["archetype"] == "préambule"
    assert by[2]["archetype"] == "calcul" and by[2]["first"] == "rng = np.random.default_rng(42)"
    assert by[4]["archetype"] == "exercice"
    assert by[5]["archetype"] == "exemple résolu" and "PAS un stub" in by[5]["equivalent"]


def test_force_solved_beats_the_exercise_regex():
    nb = notebook(code("# Exercice guide resolu\nprint(2)"))
    assert bs.inventory(nb, bs.LANGS["csharp"], force_solved=(0,))[0]["archetype"] == "exemple résolu"
    assert bs.inventory(nb, bs.LANGS["csharp"])[0]["archetype"] == "exercice"


SOLVED = "\n".join(["PAIRES = {('A', 'U'), ('U', 'A')}", "def possible(a, b, boite=False):",
                    "    # la paire G-U seulement si l'option est ouverte (exercice 1)",
                    "    if (a, b) in PAIRES:", "        return True",
                    "    return boite and {a, b} == {'G', 'U'}", "print(possible('A', 'U'))"])


def test_real_code_that_only_names_an_exercise_is_not_a_stub():
    """Structures-03 cell 5 (lot 7, 23/12): the base-pair rules of the whole notebook were tabled as a stub."""
    row = bs.inventory(notebook(code(SOLVED)), bs.LANGS["rust"])[0]
    assert row["archetype"] == "exemple résolu" and "PAS un stub" in row["equivalent"]
    assert bs.inventory(notebook(code(SOLVED)), bs.LANGS["rust"], force_exo=(0,))[0]["archetype"] == "exercice"


@pytest.mark.parametrize("mark", ["# TODO etudiant : etape 2", "# a completer", "# à compléter", "    return None",
                                  "    pass", "    ...", "resultat = None  # remplacer", "raise NotImplementedError"])
def test_a_mark_anywhere_in_the_cell_keeps_it_an_exercise(mark):
    body = "# Exercice 2\n" + SOLVED + "\n" + mark
    assert bs.inventory(notebook(code(body)), bs.LANGS["rust"])[0]["archetype"] == "exercice"


def test_an_exercise_cell_that_computes_almost_nothing_stays_an_exercise():
    body = "# Exercice 1 : quatre alternatives\n# une boucle suffit\nalternatives = ['A', 'B']\nprint('Exercice 1')"
    assert bs.inventory(notebook(code(body)), bs.LANGS["rust"])[0]["archetype"] == "exercice"


def test_a_pipe_in_the_first_line_is_escaped_in_the_table():
    row = bs.inventory(notebook(code("print(a | b)")), bs.LANGS["csharp"])[0]
    assert bs.render_row(row) == "| 0 | `print(a \\| b)` | calcul | mêmes entrées, mêmes calculs, sorties affichées |"


def test_the_spec_forbids_parity_scaffolding_in_the_notebook():
    """CoursIA#31679: parity lives in the attestation; the notebook keeps at most one sentence.

    The instruction used to demand an EXECUTABLE assertion per displayed value — the measured
    cause of ten merged C# twins carrying references to Python cell numbers and control throws.
    """
    body = bs.render_body(SPEC, measure(), ctx())
    assert "assertion EXÉCUTABLE" not in body
    assert "assertions exécutables" not in body
    assert "assertions comprises" not in body
    assert "HORS du carnet" in body
    assert "twin_pairs.d" in body
    assert "au plus UNE phrase" in body
    assert "numéro de cellule de la source" in body


def test_rust_spec_forbids_python_banners_and_copied_output_assertions():
    body = bs.render_body({**SPEC, "lang": "rust", "target": RS, "allow_no_csharp": True},
                          measure(), ctx("rust"))
    assert "version de bibliothèque Python" in body and "Imports OK" in body
    assert "Rust, bibliothèque standard seule" in body
    assert "graine, taille ou budget" in body
    assert "une valeur retrouvée par une seconde voie" in body
    assert "registre de conformité" in body and "comme en Python" in body
    assert "au plus UNE phrase de conclusion" in body
    assert "imprimées et assertées" not in body and "propriété vraie pour toute entrée" in body
    assert "dispense de comparaison" not in body
    prose = bs.render_body({**SPEC, "lang": "rust", "target": RS, "allow_no_csharp": True,
                            "notes": [{"clause": "prose_run", "cited": "cellule 3"}]},
                           measure(), ctx("rust"))
    assert "Note de parité" not in prose and "Aucun tableau ni registre de parité" in prose


def test_csharp_spec_keeps_its_parity_wording_without_the_rust_hygiene():
    body = bs.render_body(SPEC, measure(), ctx())
    assert "Aucun échafaudage de vérification de parité dans le carnet" in body
    assert "version de bibliothèque Python" not in body
    assert "Rust, bibliothèque standard seule" not in body
    assert "registre de conformité" not in body
    assert "imprimées et assertées" in body and "dispense de comparaison" in body
    prose = bs.render_body({**SPEC, "notes": [{"clause": "prose_run", "cited": "cellule 3"}]},
                           measure(), ctx())
    assert "TABLEAU de la « Note de parité »" in prose


def test_import_roots_are_sorted_and_deduplicated():
    assert bs.import_roots(NB) == ["matplotlib.pyplot", "numpy", "scipy.stats"]


# ---- CoursIA #34786, review of 25/12: the imports are read by `ast`, not by a line pattern ----

def test_a_multiple_import_line_gives_every_module():
    assert bs.import_roots(notebook(code("import os, numpy"))) == ["numpy", "os"]


def test_an_aliased_multiple_import_line_gives_every_module():
    assert bs.import_roots(notebook(code("import numpy as np, pandas as pd"))) == ["numpy", "pandas"]


def test_two_imports_on_one_line_give_both_roots():
    assert bs.import_roots(notebook(code("import os; import numpy"))) == ["numpy", "os"]


def test_an_import_nested_in_a_block_is_read():
    assert bs.import_roots(notebook(code("if True:\n    import numpy"))) == ["numpy"]


def test_a_docstring_line_is_prose_not_an_import():
    assert bs.import_roots(notebook(code('"""from the paper of Shannon"""'))) == []


def test_the_magics_are_removed_before_the_cell_is_parsed():
    assert bs.import_roots(notebook(code("%%time\n%matplotlib inline\nimport numpy"))) == ["numpy"]


def test_a_relative_import_is_local_not_a_third_party_root():
    assert bs.import_roots(notebook(code("from . import helpers\nfrom ..pkg import thing"))) == []


def test_an_unanalysable_cell_whose_import_was_read_is_not_refused():
    # the cell is no module (`def f(:` is broken), but the tokenizer read `import scipy`: none of
    # its imports stayed unread, the root is handed back. The refusal goes to an unread import
    nb = notebook(code("import numpy"), code("import scipy\ndef f(:\n    pass"))
    assert bs.import_roots(nb) == ["numpy", "scipy"]


# ---- review of 26/12: a cell is a fragment as often as it is a module ----

def test_a_fragment_cell_is_read_not_refused():
    # a cell that opens with the body of a block the reader cannot see is not a module:
    # `ast.parse` refuses it as one, the tokenizer reads its logical lines
    assert bs.import_roots(notebook(code("  x = a | b\nimport z\nimport a"))) == ["a", "z"]


def test_a_fragment_cell_keeps_every_root_of_its_imports():
    assert bs.import_roots(notebook(code("  x = 1\nimport numpy as np, pandas as pd"))) \
        == ["numpy", "pandas"]


def test_a_fragment_cell_that_declares_no_import_stays_silent():
    assert bs.import_roots(notebook(code("  x = a | b"))) == []


def test_an_unanalysable_cell_without_an_import_does_not_block_the_spec():
    nb = notebook(code("import numpy"), code("def f(:\n    pass"))
    assert bs.import_roots(nb) == ["numpy"]


# ---- review of 26/12, third round: an import that stayed unread is refused, never dropped ----

def test_an_import_statement_that_ast_refuses_makes_the_cell_unreadable():
    # the tokenizer isolates `import os; import numpy +` and `ast` refuses it: « no import » for
    # that cell would drop two roots to the BCL without a word
    with pytest.raises(bs.SpecError, match="cellule 0 non analysable — imports illisibles"):
        bs.import_roots(notebook(code("  x=1\nimport os; import numpy +")))


def test_the_refusal_is_decided_on_the_keyword_wherever_it_opens_a_statement():
    # `if True: import numpy; f(` declares an import; no line of the cell starts with the keyword
    with pytest.raises(bs.SpecError, match="cellule 0 non analysable — imports illisibles"):
        bs.import_roots(notebook(code("if True: import numpy; f(")))


def test_a_cell_holding_an_unreadable_import_never_reaches_the_body_without_a_library_line():
    nb = notebook(code("if True: import numpy; f("))
    spec = {k: v for k, v in SPEC.items() if k != "libraries"}
    with pytest.raises(bs.SpecError, match="cellule 0 non analysable"):
        bs.render_body(spec, measure(nb=nb), ctx())


def test_an_import_in_the_text_the_tokenizer_stopped_before_is_refused():
    # the unindent of `except` is inconsistent: the tokenizer stops there and never sees line 4
    with pytest.raises(bs.SpecError, match="cellule 0 non analysable"):
        bs.import_roots(notebook(code("try:\n    x = 1\n except ImportError:\n    import numpy")))


def test_a_keyword_that_opens_no_statement_is_not_an_import():
    # `raise … from None` and `yield from` stand where no import can: neither is read, neither refuses
    assert bs.import_roots(notebook(code('except ValueError:\n    raise ImportError("x") from None'))) == []
    assert bs.import_roots(notebook(code("def g(:\n    yield from xs"))) == []


def test_a_keyword_in_a_comment_or_an_unterminated_string_is_prose():
    assert bs.import_roots(notebook(code("# import numpy\nx = ("))) == []
    assert bs.import_roots(notebook(code('"""Intro\nfrom the paper of Shannon'))) == []
    assert bs.import_roots(notebook(code('s = "import numpy'))) == []


def test_an_import_after_an_unterminated_string_on_the_next_line_is_refused():
    # Python 3.11 does not stop on an unterminated string: the quote comes as an ERRORTOKEN and
    # what follows is read as code. The reading stops there too, so that the answer of a cell does
    # not depend on the version of the interpreter (the CI runs 3.11, the seat 3.14).
    with pytest.raises(bs.SpecError, match="cellule 0 non analysable"):
        bs.import_roots(notebook(code('s = "abc\nimport numpy')))


def test_an_import_after_a_character_python_does_not_know_is_refused():
    # `x = a $ import numpy`: the `$` is not Python, so the keyword may open a statement after it;
    # reading it as prose would drop the root without a word
    with pytest.raises(bs.SpecError, match="cellule 0 non analysable"):
        bs.import_roots(notebook(code("x = a $ import numpy")))


def test_a_character_python_does_not_know_on_another_line_does_not_stop_the_reading():
    # the reading stops where the text leaves Python; a later line is read as usual
    assert bs.import_roots(notebook(code("x = a $ b\nimport numpy"))) == ["numpy"]


def test_an_invalid_escape_sequence_is_read_the_same_whatever_the_warnings_filter():
    # `"\l"` is not an escape sequence: Python 3.12+ warns (a DeprecationWarning on 3.11) and
    # refuses under a filter set to error. Measured 26/12 on the CoursIA tree: 24 such
    # warnings on the stderr of one reading. The cell runs, so its imports are read, quietly.
    cell = 'path = "C:\\lib"\nimport numpy'
    with warnings.catch_warnings():
        warnings.simplefilter("error")
        assert bs.import_roots(notebook(code(cell))) == ["numpy"]
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        assert bs.import_roots(notebook(code(cell))) == ["numpy"]
    assert [w for w in caught
            if issubclass(w.category, (SyntaxWarning, DeprecationWarning))
            and "escape" in str(w.message)] == []


# ---- the four measured detections ---------------------------------------------------------------

def test_alea_cites_the_literal_seeds_with_their_cells():
    nb = notebook(code("import random\nrandom.seed(7)\nprint(random.random())"),
                  code("torch.manual_seed(0)"), code("g = np.random.default_rng(seed=3)"),
                  code("m = KMeans(random_state=5)"), code("print(1)"))
    alea = bs.detect_alea(nb)
    assert alea["cells"] == [0, 1, 2, 3]
    assert [s for _, s in alea["seeds"]] == ["seed(7)", "manual_seed(0)", "default_rng(seed=3)", "random_state=5"]
    text = bs.alea_bullet(alea)
    assert "`seed(7)` (cellule 0)" in text and "`random_state=5` (cellule 3)" in text


def test_alea_draw_without_a_literal_seed_says_so():
    alea = bs.detect_alea(notebook(code("x = np.random.rand(3)")))
    assert alea == {"cells": [0], "seeds": []}
    assert "aucune graine littérale" in bs.alea_bullet(alea)


def test_alea_none_is_a_measured_statement_not_a_determinism_claim():
    text = bs.alea_bullet(bs.detect_alea(notebook(code("print('random words in a string')"))))
    assert text.startswith("ALÉA (mesuré) — aucun appel de générateur aléatoire")
    assert "déterministe" not in text


def test_figures_from_plt_calls_and_png_outputs():
    assert bs.detect_figures(NB) == [3, 7]  # the import cell names plt and draws nothing
    assert "SVG" in bs.figure_bullet([3], bs.LANGS["csharp"])
    assert "la cellule 3 trace (" in bs.figure_bullet([3], bs.LANGS["csharp"])
    assert "EVCXR_BEGIN_CONTENT" in bs.figure_bullet([3], bs.LANGS["rust"])


def test_no_figure_is_said_as_measured():
    assert bs.figure_bullet([], bs.LANGS["csharp"]) == (
        "Figures (mesuré) : la source ne trace aucune figure (aucune sortie `image/*` dans ses cellules "
        "exécutées, ni `plt.` dans le code d'une cellule non exécutée).")


def test_libraries_without_a_bcl_equivalent_are_cited_with_their_cells():
    nb = notebook(code("from scipy.special import rel_entr"), code("import networkx as nx"),
                  code("import mpmath"), code("import torch"), code("import math"))
    found = dict(bs.detect_no_equivalent(nb))
    assert found["scipy `entropy` / `rel_entr`"] == [0]
    assert found["networkx"] == [1] and found["mpmath"] == [2] and found["torch"] == [3]
    # CoursIA #34786: the « Sans équivalent BCL » bullet is kept for a C# `from_scratch` accrétion only.
    text = bs.no_equivalent_bullet(bs.detect_no_equivalent(nb), bs.LANGS["csharp"])
    assert "réimplémentation fidèle" in text and "jamais une substitution" in text
    assert bs.no_equivalent_bullet([], bs.LANGS["csharp"]) is None
    body = bs.render_body({**SPEC, "from_scratch": True}, measure(nb=nb), ctx())
    assert "Sans équivalent BCL (mesuré)" in body and "réimplémentation fidèle" in body


# ---- CoursIA #34786: the SOTA library first; a dependency without a qualified line blocks the spec -----

def test_a_third_party_root_without_a_libraries_line_is_refused_a_qualifier_d_abord():
    spec = {k: v for k, v in SPEC.items() if k != "libraries"}
    with pytest.raises(bs.SpecError, match="search-07: à qualifier d'abord — racines tierces sans ligne"):
        bs.render_body(spec, measure(), ctx())


def test_a_third_party_root_no_line_covers_is_refused_and_local_roots_is_the_escape():
    nb = notebook(code("import numpy as np"), code("import polars as pl"))
    libs = [{"roots": ["numpy"], "package": "MathNet.Numerics", "version": "5.0.0",
             "license": "MIT", "verdict": "natif"}]
    with pytest.raises(bs.SpecError, match="racines tierces sans ligne qualifiée : polars"):
        bs.render_body({**SPEC, "libraries": libs}, measure(nb=nb), ctx())
    body = bs.render_body({**SPEC, "libraries": libs, "local_roots": ["polars"]}, measure(nb=nb), ctx())
    assert "Racines tierces mesurées dans la source : `numpy`." in body and "polars" not in body.split("## Bibliothèques")[1].split("## Amorce")[0]


def test_a_source_with_no_third_party_root_needs_no_libraries_line():
    nb = notebook(code("import math\nfrom pathlib import Path"), code("print(math.pi)"))
    spec = {k: v for k, v in SPEC.items() if k != "libraries"}
    body = bs.render_body(spec, measure(nb=nb), ctx())
    assert "Racines tierces mesurées dans la source : aucune" in body
    assert "sans objet — aucune dépendance tierce" in body
    assert "BCL seule" not in body and "BCL seulement" not in body


def test_a_library_line_needs_package_version_license_and_verdict():
    for missing in ("package", "version", "license", "verdict"):
        lib = {k: v for k, v in SPEC["libraries"][0].items() if k != missing}
        with pytest.raises(bs.SpecError, match=f"libraries\\[0\\] missing {missing}"):
            bs.render_body({**SPEC, "libraries": [lib]}, measure(), ctx())


@pytest.mark.parametrize("bad", ["*", "latest", "5.x", "à épingler", "5.0.0 latest"])
def test_a_library_version_must_be_pinned(bad):
    spec = {**SPEC, "libraries": [{**SPEC["libraries"][0], "version": bad}]}
    with pytest.raises(bs.SpecError, match="version must be pinned"):
        bs.render_body(spec, measure(), ctx())


def test_the_libraries_lines_must_be_a_non_empty_list():
    for libs in ([], {}, "numpy"):
        with pytest.raises(bs.SpecError, match="requires a non-empty list of qualified lines"):
            bs.render_body({**SPEC, "libraries": libs}, measure(), ctx())


def test_a_from_scratch_entry_keeps_the_bcl_only_wording_and_adds_no_nuget_section():
    body = bs.render_body({**SPEC, "from_scratch": True}, measure(), ctx())
    assert "BCL seule ; aucun NuGet" in body and "BCL seulement" not in body
    assert "## Bibliothèques NuGet" not in body
    assert "sans objet — BCL seule" in body
    assert "Sans équivalent BCL (mesuré)" in body   # NB imports numpy/matplotlib/scipy → the from-scratch bullet stays
    assert "MathNet.Numerics" not in body            # the libraries lines are ignored, not silently qualified


def test_a_standard_csharp_body_never_writes_bcl_only():
    body = bs.render_body(SPEC, measure(), ctx())
    assert "BCL seulement" not in body and "BCL seule" not in body
    assert "réimplémentation fidèle" not in body and "Sans équivalent BCL" not in body


def test_the_libraries_section_names_the_roots_the_version_and_the_precedent():
    text = bs.libraries_section(SPEC["libraries"], ["matplotlib", "numpy", "scipy"])
    assert "Racines tierces mesurées dans la source : `matplotlib`, `numpy`, `scipy`." in text
    assert "| `numpy`, `scipy` | MathNet.Numerics | 5.0.0 | MIT | natif | #26800 |" in text
    assert "| `matplotlib` | PlotSvg | 2.3.0 | MIT | natif | aucun |" in text
    assert '`#r "nuget: PlotSvg, 2.3.0"`' in text
    assert "à qualifier d'abord" in text and "dotnet-ecosystem-map.md" in text


def test_the_amorce_section_is_the_rust_line_6_bis_for_csharp():
    text = bs.amorce_section(SPEC["libraries"])
    assert text.startswith("## Amorce du spécifieur\n\n")
    assert "exécutée une fois sous `.net-csharp`" in text and "ligne 6 bis" in text
    assert "ne part pas au codeur" in text
    assert "- Types centraux :" in text and "- Premier appel :" in text and "Documentation d'API" in text
    assert "sans objet — BCL seule" in bs.amorce_section([], bcl_only=True)


def test_the_rust_mode_is_unchanged_by_the_csharp_library_rule():
    body = bs.render_body({**SPEC, "lang": "rust", "target": RS, "allow_no_csharp": True}, measure(), ctx("rust"))
    assert "std seulement ; aucune crate" in body
    assert "## Bibliothèques NuGet" not in body and "## Amorce du spécifieur" not in body


def test_siblings_of_the_same_language_exclude_the_target():
    names = [f"{FOLDER}/Search-01-A-CSharp.ipynb", f"{FOLDER}/Search-01-A-Python.ipynb", CS,
             f"{FOLDER}/Search-02-B-Rust.ipynb", f"{FOLDER}/README.md"]
    assert bs.siblings(names, CS, bs.LANGS["csharp"]) == ["Search-01-A-CSharp.ipynb"]
    assert bs.siblings(names, RS, bs.LANGS["rust"]) == ["Search-02-B-Rust.ipynb"]
    assert "premier C# de sa série" in bs.siblings_bullet([], bs.LANGS["csharp"], FOLDER)
    assert "`Search-01-A-CSharp.ipynb`" in bs.siblings_bullet(["Search-01-A-CSharp.ipynb"], bs.LANGS["csharp"], FOLDER)


def test_twin_of_swaps_the_language_suffix():
    assert bs.twin_of(SRC, "csharp") == CS
    assert bs.twin_of(SRC, "rust") == RS


# ---- refusals -----------------------------------------------------------------------------------

def test_target_already_on_the_ref_is_refused():
    with pytest.raises(bs.SpecError, match="already on the ref"):
        bs.render_body(SPEC, measure(target=True), ctx())


def test_csharp_grain_refused_when_the_rust_twin_is_on_the_ref():
    with pytest.raises(bs.SpecError, match="Rust twin is on the ref"):
        bs.render_body(SPEC, measure(rust=True), ctx())


def test_rust_grain_needs_the_csharp_twin_unless_overridden():
    spec = {**SPEC, "lang": "rust", "target": RS}
    with pytest.raises(bs.SpecError, match="no C# twin"):
        bs.render_body(spec, measure(), ctx("rust"))
    assert "Cible Rust" in bs.render_body({**spec, "allow_no_csharp": True}, measure(), ctx("rust"))
    body = bs.render_body(spec, measure(csharp=True), ctx("rust"))
    assert f"`{CS}` — référence d'IDIOMES" in body


def test_missing_required_keys_are_refused():
    with pytest.raises(bs.SpecError, match="missing keys parent"):
        bs.render_body({k: v for k, v in SPEC.items() if k != "parent"}, measure(), ctx())


def test_unknown_clause_is_refused():
    with pytest.raises(bs.SpecError, match="search-07: unknown clause"):
        bs.render_body({**SPEC, "notes": [{"clause": "nope"}]}, measure(), ctx())
    with pytest.raises(bs.SpecError, match="unknown clause"):  # an unhashable name, not a TypeError
        bs.render_note({"clause": ["readme_defer"]}, ctx())


def test_a_clause_missing_a_parameter_is_refused_with_its_name():
    # review ms#1990 (ai-01, 29/11): this note raised an uncaught TypeError and stopped the run
    with pytest.raises(bs.SpecError, match=r"search-07: clause 'readme_defer': .*'path'"):
        bs.render_body({**SPEC, "notes": [{"clause": "readme_defer", "prs": [29124]}]}, measure(), ctx())


def test_readme_defer_refuses_a_malformed_prs_or_path():
    for prs in ("29124", [], [True], None, ["29x"]):
        with pytest.raises(bs.SpecError, match="prs is a non-empty list of PR numbers"):
            bs.render_note({"clause": "readme_defer", "prs": prs, "path": f"{FOLDER}/README.md"}, ctx())
    for path in ("", None, 3):
        with pytest.raises(bs.SpecError, match="path is a non-empty string"):
            bs.render_note({"clause": "readme_defer", "prs": [29124], "path": path}, ctx())
    ok = bs.render_note({"clause": "readme_defer", "prs": ["29124"], "path": f"{FOLDER}/README.md"}, ctx())
    assert "la PR OUVERTE #29124" in ok


def test_notes_that_are_not_a_list_are_refused():
    with pytest.raises(bs.SpecError, match="search-07: notes is a list, got str"):
        bs.validate({**SPEC, "notes": "une note"})


# ---- the body -----------------------------------------------------------------------------------

def test_body_shape_cites_the_blob_and_the_measures():
    body = bs.render_body(SPEC, measure(names=[f"{FOLDER}/Search-01-A-CSharp.ipynb"]), ctx())
    head = body.splitlines()
    assert head[:4] == ["Parité C# : Search-07-Demo", "Grain: parite-csharp/search", "", "Parent : #26070"]
    assert f"- Source Python : `{SRC}` (8 cellules, 7 code)" in body
    assert "| 2 | `rng = np.random.default_rng(42)` | calcul |" in body
    assert "`default_rng(42)` (cellule 2)" in body
    assert "les cellules 3, 7 tracent" in body
    # the « Sans équivalent BCL … » bullet is a from_scratch accrétion only now (CoursIA #34786)
    assert "scipy `entropy` / `rel_entr` (cellule 6)" not in body
    assert "`Search-01-A-CSharp.ipynb`" in body
    assert "- Note propre au carnet." in body and "CultureInfo.InvariantCulture" in body
    # CoursIA #34786: the NuGet library first, no BCL-only default, plus the specifier's amorce.
    assert "## Bibliothèques NuGet" in body
    assert "| `numpy`, `scipy` | MathNet.Numerics | 5.0.0 | MIT | natif | #26800 |" in body
    assert "| `matplotlib` | PlotSvg | 2.3.0 | MIT | natif | aucun |" in body
    assert '`#r "nuget: MathNet.Numerics, 5.0.0"`' in body
    assert "## Amorce du spécifieur" in body and "sous `.net-csharp`" in body and "ligne 6 bis" in body
    assert "BCL seulement" not in body and "BCL seule" not in body and "réimplémentation fidèle" not in body
    assert "Dépendances mesurées : matplotlib.pyplot, numpy, scipy.stats" in body
    assert "`0123456789ab` (arbre `origin/main` = `abcdef1234`)" in body
    assert "sans solution et sans indice AJOUTÉ" in body


def test_readme_defer_clause_singular_and_plural():
    one = bs.render_note({"clause": "readme_defer", "prs": [29124], "path": f"{FOLDER}/README.md"}, ctx())
    two = bs.render_note({"clause": "readme_defer", "prs": [1, 2], "path": f"{FOLDER}/README.md"}, ctx())
    assert "la PR OUVERTE #29124" in one and "cette fusion" in one and "du 28/11" in one
    assert "les PR OUVERTES #1 et #2" in two and "modifient" in two and "ces fusions" in two


def test_no_twin_clause_names_the_other_language_and_the_measure():
    assert bs.render_note({"clause": "no_twin"}, ctx()).startswith(
        "Aucun jumeau Rust de ce carnet n'est sur `origin/main` (mesuré 28/11, `abcdef1234`)")
    assert "Aucun jumeau C#" in bs.render_note({"clause": "no_twin"}, ctx("rust"))


def test_load_specs_merges_defaults(tmp_path):
    p = tmp_path / "s.json"
    p.write_text(json.dumps({"defaults": {"parent": 1, "grain": "g"}, "specs": [{"file": "a", "parent": 2}]}),
                 encoding="utf-8")
    assert bs.load_specs(p) == [{"parent": 2, "grain": "g", "file": "a"}]


# ---- end to end, real git reader ----------------------------------------------------------------

def _git(repo: Path, *args: str) -> None:
    subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True)


@pytest.mark.skipif(shutil.which("git") is None, reason="git not available")
def test_cli_end_to_end_on_a_throwaway_repository(tmp_path):
    repo = tmp_path / "repo"
    (repo / FOLDER).mkdir(parents=True)
    (repo / SRC).write_text(json.dumps(NB), encoding="utf-8")
    (repo / f"{FOLDER}/Search-01-A-CSharp.ipynb").write_text(json.dumps(notebook()), encoding="utf-8")
    _git(repo, "init", "-q")
    _git(repo, "add", "-A")
    _git(repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "init")
    specs = tmp_path / "specs.json"
    refused = {**SPEC, "file": "taken", "target": f"{FOLDER}/Search-01-A-CSharp.ipynb"}
    specs.write_text(json.dumps([SPEC, refused]), encoding="utf-8")
    out = tmp_path / "out"
    rc = bs.main(["--repo", str(repo), "--specs", str(specs), "--out", str(out), "--ref", "HEAD",
                  "--grain-tag", str(tmp_path / "absent.py")])
    assert rc == 2  # one entry refused, the other written
    body = (out / "search-07.md").read_text(encoding="utf-8")
    blob = subprocess.run(["git", "-C", str(repo), "rev-parse", f"HEAD:{SRC}"], capture_output=True,
                          encoding="utf-8").stdout.strip()
    assert f"`{blob[:12]}`" in body and "`Search-01-A-CSharp.ipynb`" in body
    written = json.loads((out / "specs.json").read_text(encoding="utf-8"))
    assert [w["file"] for w in written] == ["search-07"] and written[0]["source_blob"] == blob
    assert not (out / "taken.md").exists()


# ---- review ms#1990: a bad entry is refused alone, never aborts the run -------------------------

class FakeTree:
    def __init__(self, raw: str) -> None:
        self.raw = raw

    def blob(self, path: str) -> tuple[str, str]:
        return "f" * 40, self.raw

    def exists(self, path: str) -> bool:
        return False

    def list_dir(self, folder: str) -> list[str]:
        return []


def test_an_unknown_lang_is_refused_before_any_measure():
    with pytest.raises(bs.SpecError, match="search-07: unknown lang 'rsut' \\(known: csharp, rust\\)"):
        bs.validate({**SPEC, "lang": "rsut"})


def test_a_missing_source_is_refused_before_measure_reads_it():
    with pytest.raises(bs.SpecError, match="missing keys source"):
        bs.validate({k: v for k, v in SPEC.items() if k != "source"})


def test_a_non_object_entry_is_refused():
    with pytest.raises(bs.SpecError, match="an entry is a JSON object, got str"):
        bs.validate("search-07")


def test_a_non_object_entry_under_defaults_reaches_validate(tmp_path):
    p = tmp_path / "s.json"
    p.write_text(json.dumps({"defaults": {"grain": "g"}, "specs": [{"file": "a"}, "oops"]}), encoding="utf-8")
    assert bs.load_specs(p) == [{"grain": "g", "file": "a"}, "oops"]


def test_a_source_blob_that_is_not_notebook_json_is_refused():
    with pytest.raises(bs.SpecError, match="is not notebook JSON on the ref"):
        bs.measure(FakeTree("{not json"), SPEC)
    with pytest.raises(bs.SpecError, match="is JSON but not a notebook"):
        bs.measure(FakeTree("[1, 2]"), SPEC)
    assert bs.measure(FakeTree(json.dumps(NB)), SPEC).nb == NB


def test_an_executed_cell_is_measured_by_its_outputs_not_its_code():
    unexecuted = {**code("plt.plot([1])"), "execution_count": None}
    nb = notebook(code("plt.rcParams.update({'font.size': 9})"),          # executed, draws nothing
                  code("# trace avec plt. plus bas\nprint(1)", outputs=[{"output_type": "stream", "text": "1"}]),
                  code("draw()", outputs=[{"output_type": "display_data", "data": {"image/svg+xml": "<svg/>"}}]),
                  unexecuted,                                                # no output: the code decides
                  {**code("print(2)"), "execution_count": None})
    assert bs.detect_figures(nb) == [2, 3]


def test_the_csharp_figure_clause_sets_the_preferred_mime_type_and_the_display():
    text = bs.figure_bullet([3], bs.LANGS["csharp"])
    assert "enregistré pour `image/svg+xml` ET type préféré posé" in text
    assert 'Formatter.SetPreferredMimeTypesFor(typeof(PlotSvg), "image/svg+xml")' in text
    assert "display(new PlotSvg(svg.ToString()))" in text


def test_the_rust_figure_clause_states_the_measured_evcxr_order():
    text = bs.figure_bullet([3], bs.LANGS["rust"])
    assert "en UN `execute_result` après tout son texte imprimé" in text and "un seul bloc par cellule" in text


def test_a_backtick_in_the_first_line_widens_the_code_span():
    row = bs.inventory(notebook(code('print(f"`{x}`")')), bs.LANGS["csharp"])[0]
    assert bs.render_row(row).startswith('| 0 | `` print(f"`{x}`") `` | calcul |')


@pytest.mark.skipif(shutil.which("git") is None, reason="git not available")
def test_out_holding_the_specs_file_is_refused(tmp_path):
    # a REAL repository: without the guard the run would succeed and overwrite the input
    repo = tmp_path / "repo"
    (repo / FOLDER).mkdir(parents=True)
    (repo / SRC).write_text(json.dumps(NB), encoding="utf-8")
    _git(repo, "init", "-q")
    _git(repo, "add", "-A")
    _git(repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "init")
    specs = tmp_path / "specs.json"
    specs.write_text(json.dumps([SPEC]), encoding="utf-8")
    rc = bs.main(["--repo", str(repo), "--specs", str(specs), "--out", str(tmp_path), "--ref", "HEAD",
                  "--grain-tag", str(tmp_path / "absent.py")])
    assert rc == 1 and json.loads(specs.read_text(encoding="utf-8")) == [SPEC]
    assert not (tmp_path / "search-07.md").exists()


@pytest.mark.skipif(shutil.which("git") is None, reason="git not available")
def test_cli_refuses_each_bad_entry_alone_and_writes_the_rest(tmp_path, capsys):
    repo = tmp_path / "repo"
    (repo / FOLDER).mkdir(parents=True)
    (repo / SRC).write_text(json.dumps(NB), encoding="utf-8")
    (repo / f"{FOLDER}/Bad-Python.ipynb").write_text("{not json", encoding="utf-8")
    (repo / f"{FOLDER}/Latin-Python.ipynb").write_bytes(b'{"cells": [], "x": "\xe9"}')
    _git(repo, "init", "-q")
    _git(repo, "add", "-A")
    _git(repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "init")
    bad = [
        {**SPEC, "file": "bad-lang", "lang": "rsut"},
        {k: v for k, v in {**SPEC, "file": "no-source"}.items() if k != "source"},
        {**SPEC, "file": "bad-json", "source": f"{FOLDER}/Bad-Python.ipynb", "target": f"{FOLDER}/Bad-CSharp.ipynb"},
        {**SPEC, "file": "latin", "source": f"{FOLDER}/Latin-Python.ipynb", "target": f"{FOLDER}/Latin-CSharp.ipynb"},
        "not-an-object",
        {**SPEC, "file": "bad-note", "notes": [{"clause": "readme_defer", "prs": [29124]}]},
    ]
    specs = tmp_path / "specs.json"
    specs.write_text(json.dumps([*bad, SPEC]), encoding="utf-8")  # the good entry comes LAST
    out = tmp_path / "out"
    rc = bs.main(["--repo", str(repo), "--specs", str(specs), "--out", str(out), "--ref", "HEAD",
                  "--grain-tag", str(tmp_path / "absent.py")])
    printed = capsys.readouterr().out
    assert rc == 2
    assert printed.count("REFUSED ") == 6 and "written 1 | refused 6" in printed
    for why in ("unknown lang 'rsut'", "no-source: missing keys source", "bad-json: source",
                "is not UTF-8 text", "an entry is a JSON object", "bad-note: clause 'readme_defer'"):
        assert why in printed, why
    written = json.loads((out / "specs.json").read_text(encoding="utf-8"))
    assert [w["file"] for w in written] == ["search-07"]
    assert written[0]["grain_tag"] is None  # no tool to replay: absent, never a zero


def _fake_tool(path: Path, stdout_py: str) -> Path:
    path.write_text("import json\nprint(json.dumps(" + stdout_py + "))\n", encoding="utf-8")
    return path


def test_the_grain_tag_replay_keeps_the_verdict_not_the_exit_code(tmp_path):
    # scripts/grain_tag.py always exits 0 and publishes its verdict as JSON (read 29/11): the rc
    # alone is a structural zero, so an unread verdict made the replay theater.
    tool = _fake_tool(tmp_path / "grain_tag.py",
                      '{"present": False, "tier_valid": False, "genre_valid": False,'
                      ' "short_header_complete": True}')
    body = tmp_path / "body.md"
    body.write_text("x", encoding="utf-8")
    assert bs.grain_tag_verdict(tool, body) == {"rc": 0, "present": False, "tier_valid": False,
                                                "genre_valid": False, "short_header_complete": True}


def test_a_grain_tag_tool_that_prints_no_json_is_recorded_by_its_rc(tmp_path):
    tool = tmp_path / "grain_tag.py"
    tool.write_text("import sys\nprint('not json')\nsys.exit(3)\n", encoding="utf-8")
    body = tmp_path / "body.md"
    body.write_text("x", encoding="utf-8")
    assert bs.grain_tag_verdict(tool, body) == {"rc": 3, "verdict": "unparsed"}


def test_a_grain_tag_tool_that_prints_json_but_not_an_object_is_unparsed(tmp_path):
    # a JSON list parses fine and is not a verdict: the rc is then the only honest record
    tool = _fake_tool(tmp_path / "grain_tag.py", "[1, 2]")
    body = tmp_path / "body.md"
    body.write_text("x", encoding="utf-8")
    assert bs.grain_tag_verdict(tool, body) == {"rc": 0, "verdict": "unparsed"}


def test_a_grain_tag_tool_that_never_answers_is_a_timeout(tmp_path, monkeypatch):
    # review ms#1990: the replay had no timeout, so a hung tool held the whole run
    monkeypatch.setattr(bs, "GRAIN_TAG_TIMEOUT_S", 1.0)
    tool = tmp_path / "grain_tag.py"
    tool.write_text("import time\ntime.sleep(60)\n", encoding="utf-8")
    body = tmp_path / "body.md"
    body.write_text("x", encoding="utf-8")
    assert bs.grain_tag_verdict(tool, body) == {"rc": None, "verdict": "timeout"}


def test_no_grain_tag_tool_is_an_absent_verdict_not_a_zero(tmp_path):
    body = tmp_path / "body.md"
    body.write_text("x", encoding="utf-8")
    assert bs.grain_tag_verdict(tmp_path / "absent.py", body) is None


# ---- 29/12, CoursIA#35258: a training nobody can replay ------------------------------------------

@pytest.mark.parametrize("line", [
    "rng = random.Random(graine)", "a = env.action_space.sample()", "obs, _ = env.reset(seed=SEED + ep)",
    "x = rng_demo.integers(0, 5)", "y = self.rng.random()"])
def test_a_draw_whose_seed_or_generator_is_a_variable_is_read(line):
    assert bs.detect_alea(notebook(code(line)))["cells"] == [0]


@pytest.mark.parametrize("line", [
    "model = PPO('MlpPolicy', env)", 'agent = SAC("MlpPolicy", env, verbose=0)', "model.learn(10_000)",
    "optimizer.step()", "opt.step()", "clf = MLPClassifier((8,))"])
def test_a_training_cell_is_read(line):
    assert bs.detect_training(notebook(code("import numpy"), code(line))) == [1]


@pytest.mark.parametrize("line", [
    "obs, r, done, _, _ = env.step(a)", "# model.learn(10_000)", "loss.backward()",  # a gradient alone trains nothing
    "reg = LogisticRegression().fit(X, y)"])
def test_what_trains_no_network_is_not_a_training_cell(line):
    assert bs.detect_training(notebook(code(line))) == []


def test_the_training_bullet_refuses_the_two_shortcuts_and_names_the_row():
    text = bs.training_bullet([5, 9])
    assert "les cellules 5, 9 de la source entraînent" in text
    assert "en toutes lettres" in text and "retomber sur ce score" in text
    assert "« invariants » dans la table `## Tolerances`" in text
    assert "la cellule 5 de la source entraîne un" in bs.training_bullet([5])
    assert bs.training_bullet([]) is None


def test_the_rust_figure_clause_asks_for_no_added_line():
    # `rust-conformance` compares the printed text: a line the source does not print is a divergence
    text = bs.figure_bullet([3], bs.LANGS["rust"])
    assert "n'ajoute aucune ligne imprimée" in text and "sont imprimées" not in text
