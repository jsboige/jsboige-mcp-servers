# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Copied verbatim from jsboige/vllm @ 7a09e1caec22441d9402ab25a222206c8905bfe1
# original path: myia_vllm/scripts/adoption/nb_coder/test_nb_coder_integrate.py
# Source of truth is THIS tree since the 22/11 cutover (#4781): fix bugs here. The
# jsboige/vllm copy is frozen at the SHA above: never re-copy it over this tree.
# -----------------------------------------------------------------------------
"""Regression pins for the stage-5 repo integration (21/11).

The integration reproduces, deterministically, the remedies the Hermes reviewer
asked for on every port PR (measured: CoursIA#27829/#27835 failing exactly
readme-notebook-coverage + check-nav-chain orphan_entry, lot-1 #27803/04/05
fixed by hand, po-2028's 14 C# port PRs for the reseal order): README row on
the twin's own line mirroring the folder's label convention, inbound nav edge
in the twin's Navigation cell, twin-parity reseal last. These tests pin the
convention shapes measured in the repo, the markdown-only guarantee, the
idempotence, and the --sync-main conflict resolution.
"""
import importlib.util
import json
import re
import subprocess
import sys
from pathlib import Path

_spec = importlib.util.spec_from_file_location(
    "nb_coder_integrate",
    Path(__file__).resolve().parent / "nb_coder_integrate.py")
nbci = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(nbci)


def _nb(path: Path, cells: list) -> Path:
    """Repo-format notebook: indent=1, ensure_ascii=False, LF lines, no
    trailing newline, source fields as line lists (measured on CoursIA
    origin/main). `newline=""` keeps Windows from translating to CRLF."""
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"cells": cells, "metadata": {}, "nbformat": 4,
                                "nbformat_minor": 5}, ensure_ascii=False,
                               indent=1), encoding="utf-8", newline="")
    return path


def _md(src: str) -> dict:
    return {"cell_type": "markdown", "source": src.splitlines(keepends=True),
            "metadata": {}, "id": "md"}


def _code(src: str) -> dict:
    return {"cell_type": "code", "source": src.splitlines(keepends=True),
            "outputs": [], "metadata": {}, "execution_count": 1, "id": "code"}


def _readme(path: Path, text: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8", newline="")
    return path


NAV_BAR = ("**Navigation** : [<< Sudoku-06](Sudoku-06.ipynb) | "
           "[Index](README.md) | [Sudoku-08 >>](Sudoku-08.ipynb) | "
           "[twin C#](Serie-07-Norvig-CSharp.ipynb)\n")


# ------------------------------------------------------------- README shapes

def test_readme_row_bare_language_table_cell():
    """Sudoku shape (lot 1, #27805): `[C#](…) · [Python](…)` -> `· [Rust](…)`
    appended right after the LAST twin link, before the next table cell."""
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        repo = Path(td)
        _readme(repo / "MyIA.AI.Notebooks/Serie/README.md",
                "| 07 | Norvig — [C#](Serie-07-Norvig-CSharp.ipynb) · "
                "[Python](Serie-07-Norvig-Python.ipynb) | description |\n")
        action = nbci.plan_readme_row(
            repo, "MyIA.AI.Notebooks/Serie/Serie-07-Norvig-Rust.ipynb",
            "MyIA.AI.Notebooks/Serie/Serie-07-Norvig-Python.ipynb")
        assert action["todo"] and action["label"] == "Rust"
        nbci.apply_readme_row(action)
        line = (repo / "MyIA.AI.Notebooks/Serie/README.md").read_text(
            encoding="utf-8").splitlines()[0]
        assert line == ("| 07 | Norvig — [C#](Serie-07-Norvig-CSharp.ipynb) · "
                        "[Python](Serie-07-Norvig-Python.ipynb) · "
                        "[Rust](Serie-07-Norvig-Rust.ipynb) | description |")


def test_readme_row_jumeau_label_table_cell():
    """SocialChoice shape (lot 1, #27804): `· [jumeau C#](…)` -> `jumeau Rust`."""
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        repo = Path(td)
        _readme(repo / "MyIA.AI.Notebooks/Serie/README.md",
                "| 02 | [Titre](Serie-02-Python.ipynb) · "
                "[jumeau C#](Serie-02-CSharp.ipynb) | desc |\n")
        action = nbci.plan_readme_row(
            repo, "MyIA.AI.Notebooks/Serie/Serie-02-Rust.ipynb",
            "MyIA.AI.Notebooks/Serie/Serie-02-Python.ipynb")
        assert action["label"] == "jumeau Rust"
        assert action["insert"] == " · [jumeau Rust](Serie-02-Rust.ipynb)"


def test_readme_row_plus_group_takes_bare_label():
    """Part1-Foundations shape (lot 1, #27803): inside a `(+ …)` group the
    label is the bare language even next to a `[jumeau C#]` sibling."""
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        repo = Path(td)
        _readme(repo / "MyIA.AI.Notebooks/Serie/README.md",
                "- **[3d Weighted A\\*](Serie-03d.ipynb)** "
                "(+ [jumeau C#](Serie-03d-CSharp.ipynb)) — description\n")
        action = nbci.plan_readme_row(
            repo, "MyIA.AI.Notebooks/Serie/Serie-03d-Rust.ipynb",
            "MyIA.AI.Notebooks/Serie/Serie-03d.ipynb")
        assert action["label"] == "Rust"
        nbci.apply_readme_row(action)
        line = (repo / "MyIA.AI.Notebooks/Serie/README.md").read_text(
            encoding="utf-8").splitlines()[0]
        assert "(+ [jumeau C#](Serie-03d-CSharp.ipynb) · [Rust](Serie-03d-Rust.ipynb))" in line


def test_mirror_label_version_and_titled_shapes():
    """po-2028 folders: `[Version C#]` -> `Version Rust`; Complexity-style
    `[X C#]` -> `X Rust`."""
    assert nbci.mirror_label("Version C#", "Rust", False) == "Version Rust"
    assert nbci.mirror_label("Complexity-06 C#", "Rust", False) == "Complexity-06 Rust"
    assert nbci.mirror_label("jumeau C#", "C#", False) == "jumeau C#"
    assert nbci.mirror_label("Python", "Rust", False) == "Rust"
    assert nbci.mirror_label("whatever", "Rust", False) == "jumeau Rust"
    assert nbci.mirror_label("jumeau C#", "Rust", True) == "Rust"  # (+ ...) group


def test_mirror_label_drops_direction_arrows():
    """CoursIA#33025 (19/12): SemanticWeb bars carry `[<< SW-2 C#]`; the mirror
    is `SW-2 Rust`, never `<< SW-2 Rust` (the reseal filter refuses `<`/`>` in
    a label by design, and the approved grain stayed red on twin parity)."""
    assert nbci.mirror_label("<< SW-2 C#", "Rust", False) == "SW-2 Rust"
    assert nbci.mirror_label("SW-3 Python >>", "Rust", False) == "SW-3 Rust"
    assert nbci.mirror_label("« Version C# »", "Rust", False) == "Version Rust"
    assert nbci.mirror_label("← jumeau C#", "Rust", False) == "jumeau Rust"
    assert nbci.mirror_label("<<", "Rust", False) == "jumeau Rust"
    assert nbci.mirror_label("Complexity-06 C#", "Rust", False) == "Complexity-06 Rust"


def test_nav_label_mirrors_only_links_into_the_twin_family():
    """A previous/next link to ANOTHER notebook is not the twin link: SW-03b's
    `[<< SW-03 Python](SW-03-…)` would mirror to `SW-03 Rust`, a wrong label."""
    fam = nbci.twin_family_names("SW-03b-Operations-Avancees")
    bar = ("**Navigation** : [Index](README.md) | "
           "[<< SW-03 Python](SW-03-GraphOperations-Python.ipynb) | "
           "[SW-04 Python — SPARQL >>](SW-04-SPARQL-Python.ipynb)\n")
    assert nbci._nav_label(bar, bar, "Rust", fam) == "jumeau Rust"
    sw02 = ("**Navigation** : [Index](README.md) | "
            "[<< SW-2 C#](SW-02-RDFBasics-CSharp.ipynb) | "
            "[SW-3 Python >>](SW-03-GraphOperations-Python.ipynb)\n")
    assert nbci._nav_label(sw02, sw02, "Rust",
                           nbci.twin_family_names("SW-02-RDFBasics")) == "SW-2 Rust"
    # no family given: the former reading (first titled link), arrows dropped
    assert nbci._nav_label(bar, bar, "Rust") == "SW-03 Rust"


def test_readme_row_idempotent_when_name_present():
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        repo = Path(td)
        _readme(repo / "MyIA.AI.Notebooks/Serie/README.md",
                "| 07 | [C#](a-CSharp.ipynb) · [Rust](Serie-07-Rust.ipynb) |\n")
        action = nbci.plan_readme_row(
            repo, "MyIA.AI.Notebooks/Serie/Serie-07-Rust.ipynb",
            "MyIA.AI.Notebooks/Serie/Serie-07-Python.ipynb")
        assert not action["todo"]


def test_readme_row_no_twin_line_reported_not_forced():
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        repo = Path(td)
        _readme(repo / "MyIA.AI.Notebooks/Serie/README.md",
                "| 01 | unrelated |\n")
        action = nbci.plan_readme_row(
            repo, "MyIA.AI.Notebooks/Serie/Serie-07-Rust.ipynb",
            "MyIA.AI.Notebooks/Serie/Serie-07-Python.ipynb")
        assert not action["todo"] and "no README line" in action["why"]


# ---------------------------------------------------------------- nav shapes

def test_nav_bar_extended_with_mirrored_twin_label():
    """ChoixSocial shape (lot 1, #27804): `| [twin C#](…)` -> `| [twin Rust](…)`
    appended at the end of the bar."""
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        twin = _nb(Path(td) / "Serie-02-Python.ipynb",
                   [_md(NAV_BAR.replace("Serie-07", "Serie-02")
                        .replace("Sudoku", "ChoixSocial")),
                    _code("x = 1\n")])
        action = nbci.plan_nav_link(twin, "Serie-02-Rust.ipynb")
        assert action["todo"] and action["how"] == "extended-nav-bar"
        assert action["label"] == "twin Rust"
        nbci.apply_nav_link(action)
        nb = json.loads(twin.read_text(encoding="utf-8"))
        assert nb["cells"][0]["source"][0].endswith(
            " | [twin C#](Serie-02-Norvig-CSharp.ipynb) | [twin Rust](Serie-02-Rust.ipynb)\n")


def test_nav_bar_duplicated_in_two_cells_both_extended():
    """The bar duplicated at the end of the notebook (cells 0 and 27 on
    #27804): every copy is extended."""
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        bar = NAV_BAR.replace("Serie-07", "Serie-02").replace("Sudoku", "ChoixSocial")
        twin = _nb(Path(td) / "Serie-02-Python.ipynb", [_md(bar), _code("x=1\n"), _md(bar)])
        action = nbci.plan_nav_link(twin, "Serie-02-Rust.ipynb")
        assert action["cells"] == [0, 2]
        nbci.apply_nav_link(action)
        nb = json.loads(twin.read_text(encoding="utf-8"))
        for i in (0, 2):
            assert nb["cells"][i]["source"][0].endswith(
                " | [twin Rust](Serie-02-Rust.ipynb)\n")


def test_nav_appended_under_navigation_cell():
    """Sudoku-07 shape (lot 1, #27805): no bar, but a `## Navigation` cell ->
    `**Jumeau Rust** : [stem](name)` appended at its end."""
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        cell0 = ("## Navigation\n\n"
                 "| [Sudoku-05-PSO](Sudoku-05-PSO.ipynb) | [Sudoku-07](Sudoku-07.ipynb) |\n")
        twin = _nb(Path(td) / "Serie-07-Python.ipynb", [_md(cell0), _code("x=1\n")])
        action = nbci.plan_nav_link(twin, "Serie-07-Rust.ipynb")
        assert action["todo"] and action["how"] == "appended-under-navigation-cell"
        nbci.apply_nav_link(action)
        nb = json.loads(twin.read_text(encoding="utf-8"))
        text = "".join(nb["cells"][0]["source"])
        assert text.endswith("\n**Jumeau Rust** : [Serie-07-Rust](Serie-07-Rust.ipynb)\n")


def test_nav_minimal_bar_when_no_navigation():
    """Search-03d shape (lot 1, #27803): twin had no navigation at all -> a
    minimal `**Navigation** :` bar is prepended to the first markdown cell and
    REPORTED (the series may want the full prev|index|next bar)."""
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        twin = _nb(Path(td) / "Serie-03d.ipynb",
                   [_md("# Titre\n\nIntro.\n"), _code("x=1\n")])
        action = nbci.plan_nav_link(twin, "Serie-03d-Rust.ipynb")
        assert action["todo"] and action["how"] == "added-minimal-nav-bar"
        assert action["note"]
        nbci.apply_nav_link(action)
        nb = json.loads(twin.read_text(encoding="utf-8"))
        assert "".join(nb["cells"][0]["source"]).startswith(
            "**Navigation** : [jumeau Rust](Serie-03d-Rust.ipynb)\n\n# Titre")


PONTS_CELL = (
    "## 5. Ponts avec le reste de la série\n\n"
    "| Direction | Lien | Relation |\n"
    "|-----------|------|----------|\n"
    "| ← Fondations | [Search-3 — Informed](../P1/Search-03-Informed.ipynb) | A\\\\*, heuristiques |\n"
    "| ↔ Search-03b | [Search-03b — PDB](Search-03b-PatternDatabases.ipynb) | Autre voie |\n"
    "| → Partie 4 | [Métaheuristiques](../P4/README.md) | abandon de l'optimalité |\n"
    "\n**Référence fondatrice** : Harvey & Ginsberg (1995).\n")


def test_nav_table_row_gets_a_new_row_not_an_extra_cell():
    """Search-03c shape (CoursIA#27829): the only nav-marked .ipynb line is a
    body row of a 3-column Markdown table. Widening it (` | [jumeau Rust](…)`)
    gave the row 5 cells under a 3-cell header; the edge must be a whole new
    row, after the table's last row, with the header's column count."""
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        twin = _nb(Path(td) / "Search-03c-LDS.ipynb", [_md(PONTS_CELL), _code("x=1\n")])
        action = nbci.plan_nav_link(twin, "Search-03c-LDS-Rust.ipynb")
        assert action["todo"] and action["how"] == "added-nav-table-row"
        nbci.apply_nav_link(action)
        nb = json.loads(twin.read_text(encoding="utf-8"))
        lines = "".join(nb["cells"][0]["source"]).splitlines()
        new = "| → Jumeau Rust | [Search-03c-LDS-Rust](Search-03c-LDS-Rust.ipynb) | même carnet, porté en Rust |"
        assert lines[lines.index("| → Partie 4 | [Métaheuristiques](../P4/README.md) | abandon de l'optimalité |") + 1] == new
        # every original row untouched, and every table row keeps 3 cells
        for row in PONTS_CELL.splitlines():
            assert row in lines
        assert all(len(nbci._split_row(l)) == 3 for l in lines if l.startswith("|"))
        # the repo guard reads it as an edge, so a second run is a no-op
        assert not nbci.plan_nav_link(twin, "Search-03c-LDS-Rust.ipynb")["todo"]


def test_nav_table_row_at_cell_end_keeps_the_no_trailing_newline():
    """A table that closes the cell (no trailing newline) gets its row on a
    new line and the cell still ends without one."""
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        cell = ("| Direction | Lien |\n|---|---|\n"
                "| ← Avant | [Serie-02](Serie-02.ipynb) |")
        twin = _nb(Path(td) / "Serie-03.ipynb", [_md(cell)])
        action = nbci.plan_nav_link(twin, "Serie-03-Rust.ipynb")
        nbci.apply_nav_link(action)
        text = "".join(json.loads(twin.read_text(encoding="utf-8"))["cells"][0]["source"])
        assert text == cell + "\n| → Jumeau Rust | [Serie-03-Rust](Serie-03-Rust.ipynb) |"


def test_lone_pipe_nav_bar_is_still_extended():
    """A pipe-delimited bar with no separator row is not a table: it keeps the
    lot-1 extend-the-bar shape."""
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        bar = "| [<< Serie-06](Serie-06.ipynb) | [Serie-08 >>](Serie-08.ipynb) |\n"
        twin = _nb(Path(td) / "Serie-07-Python.ipynb", [_md(bar)])
        action = nbci.plan_nav_link(twin, "Serie-07-Rust.ipynb")
        assert action["how"] == "extended-nav-bar"


def test_nav_idempotent_when_edge_exists():
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        bar = NAV_BAR + " | [jumeau Rust](Serie-07-Rust.ipynb)\n"
        twin = _nb(Path(td) / "Serie-07-Python.ipynb", [_md(bar), _code("x=1\n")])
        action = nbci.plan_nav_link(twin, "Serie-07-Rust.ipynb")
        assert not action["todo"]


def test_nav_markdown_only_and_byte_faithful():
    """The twin edit never touches code cells, outputs or cell metadata, and
    preserves the repo's byte formatting (indent=1, list sources, no trailing
    newline) for every unchanged byte."""
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        path = Path(td) / "Serie-02-Python.ipynb"
        cells = [_md(NAV_BAR.replace("Serie-07", "Serie-02")),
                 _code("# terrain pondéré\nx = [1, 2]\n"),
                 _md("## Navigation\n\n| [a](a.ipynb) |\n")]
        _nb(path, cells)
        before_raw = path.read_bytes()
        action = nbci.plan_nav_link(path, "Serie-02-Rust.ipynb")
        nbci.apply_nav_link(action)
        after = json.loads(path.read_text(encoding="utf-8"))
        nbci.assert_markdown_only(json.loads(before_raw)["cells"],
                                  after["cells"], path.name)
        # code cell strictly untouched
        assert after["cells"][1] == json.loads(before_raw)["cells"][1]
        # byte-faithful format: same indent, no trailing newline
        raw = path.read_bytes().decode("utf-8")
        assert raw == json.dumps(after, ensure_ascii=False, indent=1)
        assert not raw.endswith("\n")


# ------------------------------------------------------------- hot cells

def _mdid(src: str, cid: str) -> dict:
    cell = _md(src)
    cell["id"] = cid
    return cell


HOT_BAR = ("# Serie-03 — Titre\n\n"
           "**Navigation** : [Index](README.md) | "
           "[Version C#](Serie-03-CSharp.ipynb) | "
           "[03c — Zoo](Serie-03c-Zoo-Navigation-Python.ipynb)\n\nIntro.\n")
PLUS_LOIN = ("## Pour aller plus loin\n\n"
             "- **Carnet suivant** : [Serie-04 — Suite](Serie-04-Python.ipynb) "
             "— la suite, en prose.\n"
             "- **Dans la même série** : [Serie-03c — Zoo]"
             "(Serie-03c-Zoo-Navigation-Python.ipynb) — prose.\n")


def test_hot_bar_skipped_edge_goes_to_non_hot_list():
    """CoursIA#27855: the only bar sits in a HOT cell (deposited translation)
    -> never edited; the edge becomes a sibling list item, with the `→`
    marker the guard reads, after the « Carnet suivant » item of the non-hot
    « Pour aller plus loin » cell, labelled from the twin's own
    `[Version C#]` link."""
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        twin = _nb(Path(td) / "Serie-03-Python.ipynb",
                   [_mdid(HOT_BAR, "intro"), _code("x=1\n"),
                    _mdid(PLUS_LOIN, "plus-loin")])
        before = json.loads(twin.read_text(encoding="utf-8"))
        action = nbci.plan_nav_link(twin, "Serie-03-Rust.ipynb", {"intro"})
        assert action["todo"] and action["how"] == "added-nav-list-item"
        assert action["cells"] == [2] and action["hot_skipped"] == [0]
        assert action["label"] == "Version Rust"
        nbci.apply_nav_link(action)
        after = json.loads(twin.read_text(encoding="utf-8"))
        assert after["cells"][0] == before["cells"][0]      # hot cell untouched
        lines = "".join(after["cells"][2]["source"]).splitlines()
        assert lines[3] == ("- **Version Rust** → [Serie-03-Rust](Serie-03-Rust.ipynb)"
                            " — le même carnet, porté en Rust.")
        assert lines[4].startswith("- **Dans la même série**")
        # the guard sees the edge: a second plan is a no-op
        assert not nbci.plan_nav_link(twin, "Serie-03-Rust.ipynb", {"intro"})["todo"]


def test_link_url_word_navigation_is_not_a_bar_marker():
    """A prose line whose only « navigation » is inside a link TARGET
    (`…-Zoo-Navigation-Python.ipynb`) is not a nav bar (#27855 measured)."""
    cells = [_mdid("- **Dans la même série** : [Zoo]"
                   "(Serie-03c-Zoo-Navigation-Python.ipynb) — prose.\n", "a")]
    assert nbci._nav_bar_cells(cells) == {}
    cells = [_mdid("**Navigation** : [Index](README.md) | [a](a.ipynb)\n", "b")]
    assert nbci._nav_bar_cells(cells) == {0: 0}


def test_every_markdown_cell_hot_is_declared_not_edited():
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        twin = _nb(Path(td) / "Serie-03-Python.ipynb",
                   [_mdid(HOT_BAR, "intro"), _code("x=1\n")])
        raw = twin.read_bytes()
        action = nbci.plan_nav_link(twin, "Serie-03-Rust.ipynb", {"intro"})
        assert not action["todo"] and action["hot_skipped"] == [0]
        assert "deposited translation" in action["why"]
        assert not nbci.apply_nav_link(action)
        assert twin.read_bytes() == raw


CSV_HEADER = ("notebook,cell_id,cell_type,src_lang,src_hash,text_fr,text_en,"
              "text_es,text_ar,text_fa,text_zh,text_ru,text_pt,translate_policy\n")


def test_hot_cell_ids_reads_deposited_rows_of_this_notebook():
    """Hot = a row for THIS notebook with a non-empty text_<target lang>;
    a pivot-only row (text_fr alone) is not hot; another notebook's
    translated row is not ours; TARGET_LANGS is read from the repo."""
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        repo = Path(td)
        nb_rel = "MyIA.AI.Notebooks/Serie/Serie-03-Python.ipynb"
        _readme(repo / "translations/serie/serie.csv", CSV_HEADER +
                f"{nb_rel},intro,markdown,fr,h1,Titre,Title,,,,,,,\n"
                f"{nb_rel},pivot,markdown,fr,h2,Seul,,,,,,,,\n"
                f"{nb_rel},ru-only,markdown,fr,h3,Texte,,,,,,Текст,,\n"
                "MyIA.AI.Notebooks/Autre/X.ipynb,other,markdown,fr,h4,A,B,,,,,,,\n")
        assert nbci.hot_cell_ids(repo, nb_rel) == {"intro", "ru-only"}
        _readme(repo / "scripts/translation/check_perimeter.py",
                'TARGET_LANGS = ["en"]\n')
        assert nbci.target_langs(repo) == ("en",)
        assert nbci.hot_cell_ids(repo, nb_rel) == {"intro"}
        assert nbci.hot_cell_ids(repo, "MyIA.AI.Notebooks/None.ipynb") == set()


def test_plan_only_wires_the_repo_hot_set():
    """integrate()/plan_only() read the hot set from the worktree's own
    translations CSVs -- the wiring #27855 lacked."""
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        repo = Path(td)
        nb_rel = "MyIA.AI.Notebooks/Serie/Serie-03-Python.ipynb"
        _nb(repo / nb_rel, [_mdid(HOT_BAR, "intro"), _code("x=1\n"),
                            _mdid(PLUS_LOIN, "plus-loin")])
        _readme(repo / "translations/serie/serie.csv", CSV_HEADER +
                f"{nb_rel},intro,markdown,fr,h1,Titre,Title,,,,,,,\n")
        plan = nbci.plan_only(repo, "MyIA.AI.Notebooks/Serie/Serie-03-Rust.ipynb",
                              nb_rel)
        assert plan["nav"]["cells"] == [2] and plan["nav"]["hot_skipped"] == [0]


# ---------------------------------------------------------------- registry

def test_find_twin_pair_by_python_member():
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        d = Path(td) / "scripts" / "notebook_tools" / "twin_pairs.d"
        d.mkdir(parents=True)
        (d / "serie-07-norvig.yaml").write_text(
            "- name: \"Sudoku-07 Norvig\"\n"
            "  family: Sudoku\n"
            "  python: MyIA.AI.Notebooks/Sudoku/Serie-07-Norvig-Python.ipynb\n"
            "  csharp: MyIA.AI.Notebooks/Sudoku/Serie-07-Norvig-CSharp.ipynb\n"
            "  parity_level: semantic\n", encoding="utf-8")
        pair = nbci.find_twin_pair(Path(td),
                                   "MyIA.AI.Notebooks/Sudoku/Serie-07-Norvig-Python.ipynb")
        assert pair == "Sudoku-07 Norvig"
        assert nbci.find_twin_pair(Path(td), "MyIA.AI.Notebooks/Sudoku/other.ipynb") is None


def _parity_level_line(text: str) -> str:
    """Value of the entry's single `parity_level:` field -- a field, never a
    word of the entry's prose."""
    lines = [ln.strip() for ln in text.splitlines()
             if ln.strip().startswith("parity_level:")]
    assert len(lines) == 1, lines
    return lines[0].split(":", 1)[1].strip()


def test_register_pair_csharp_only_and_honest():
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        wt = Path(td)
        d = wt / "scripts" / "notebook_tools" / "twin_pairs.d"
        d.mkdir(parents=True)
        # Rust is not a schema member: registration refused (lot-1 measured)
        rust = nbci.register_pair(wt, "N/S-Python.ipynb", "N/S-Rust.ipynb", "lane")
        assert not rust["registered"]
        cs = nbci.register_pair(wt, "N/S-Python.ipynb", "N/S-CSharp.ipynb", "lane",
                                facts={"kernel": ".net-csharp",
                                       "executed_cells": 12, "verdict": "approve"})
        assert cs["registered"] and cs["pair"] == "S C#"
        text = (wt / cs["file"]).read_text(encoding="utf-8")
        assert _parity_level_line(text) == "semantic"
        assert "bridge_verdict" not in text  # no fabricated SOTA judgment
        assert "firsthand" not in text
        assert ".net-csharp" in text and "approve" in text
        # second registration is refused (idempotent)
        assert not nbci.register_pair(wt, "N/S-Python.ipynb", "N/S-CSharp.ipynb",
                                      "lane")["registered"]
        assert "Execution reelle sur kernel .net-csharp" in text


def test_register_pair_is_semantic_never_native_both():
    """CoursIA#28196 (25/11), after Integrales-01 (23/11): Hermes contested the
    generator's `parity_level: native-both` on two deliveries, a review round
    each. The registry schema reserves that level for a pair whose EACH side
    does the notebook's work through a NAMED external engine ("un cote qui
    reimplemente le sujet du notebook a la main n'est PAS natif"); a
    hand-written C# port is `semantic`. The record says why, and spells
    neither identifier: a registry-wide grep for a level or for a verdict
    must only ever hit a field."""
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        wt = Path(td)
        (wt / "scripts" / "notebook_tools" / "twin_pairs.d").mkdir(parents=True)
        cs = nbci.register_pair(wt, "N/S-Python.ipynb", "N/S-CSharp.ipynb", "lane",
                                facts={"kernel": ".net-csharp",
                                       "executed_cells": 12, "verdict": "approve"})
        text = (wt / cs["file"]).read_text(encoding="utf-8")
        assert _parity_level_line(text) == "semantic"
        assert "native-both" not in text and "bridge_verdict" not in text
        assert "Parite semantic" in text and "laisse a la review" in text
        assert text.isascii()


def test_register_pair_never_upgrades_a_read_kernel_to_an_execution():
    """#28332: with no recorded execution the registry names the kernel that was
    READ, and does not print the measured wording. ASCII, as the schema expects."""
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        wt = Path(td)
        (wt / "scripts" / "notebook_tools" / "twin_pairs.d").mkdir(parents=True)
        cs = nbci.register_pair(wt, "N/S-Python.ipynb", "N/S-CSharp.ipynb", "lane",
                                facts={"kernel": "rust", "kernel_read": True,
                                       "executed_cells": 0, "verdict": "approve"})
        assert cs["registered"]
        text = (wt / cs["file"]).read_text(encoding="utf-8")
        assert "Execution reelle" not in text
        assert "Kernel lu (execution non enregistree) rust" in text
        assert text.isascii()


BRIDGE_HEAD = ('#r "nuget: MathNet.Numerics, 5.0.0"\n#r "nuget: pythonnet, 3.1.0"\n'
               '#load "../../../Config/PythonNetLoader.cs"\nusing Python.Runtime;\n')
TWIN_IMPORTS = "import numpy as np\nfrom sklearn.model_selection import train_test_split\n"


def _port_and_twin(wt: Path, code: list[str], twin: str = TWIN_IMPORTS) -> None:
    _nb(wt / "N" / "S-Python.ipynb", [_code(twin)])
    _nb(wt / "N" / "S-CSharp.ipynb", [_code(c) for c in code])


def test_engine_sentence_is_read_in_a_port_that_calls_python():
    """27/12: the entry said « sans moteur externe nommable » of every C# port. False of
    the ones that reach scikit-learn through Python.NET (CoursIA lots 28 and 29: the
    coordinator contested it on PR #35034). The sentence is now READ in the port and in
    the twin's imports."""
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        wt = Path(td)
        _nb(wt / "N" / "S-Python.ipynb", [_code(TWIN_IMPORTS)])
        # a markdown cell first, as every notebook of the repo begins: cells are numbered
        # as the notebook numbers them (the bridge of MLC-07 is its cell 1)
        _nb(wt / "N" / "S-CSharp.ipynb",
            [_md("# titre"), _code(BRIDGE_HEAD + 'dynamic np = Py.Import("numpy");'),
             _code("var k = 3;"),
             _code('using Python.Runtime;\ndynamic acc = Py.Import("sklearn.metrics");')])
        s = nbci.csharp_engine_sentence(wt, "N/S-CSharp.ipynb", "N/S-Python.ipynb")
        assert s.startswith("Parite semantic : portage C# qui appelle Python a travers le pont Python.NET")
        assert "(lu dans 2 cellule(s) de code : 1, 3)" in s          # cell 2 has no bridge
        assert "modules Python importes : numpy, sklearn.metrics" in s
        assert "bibliotheques importees aussi par le jumeau Python : numpy, sklearn" in s
        assert "paquets NuGet lus dans ses cellules : MathNet.Numerics 5.0.0, pythonnet 3.1.0" in s
        assert s.isascii() and not any(ch in s for ch in '"\\\n')
        assert nbci.GENERIC_ENGINE_SENTENCE not in s


def test_engine_sentence_of_a_port_written_by_hand():
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        wt = Path(td)
        _port_and_twin(wt, ['#r "nuget: MathNet.Numerics, 5.0.0"\nvar m = 2 * 2;'])
        s = nbci.csharp_engine_sentence(wt, "N/S-CSharp.ipynb", "N/S-Python.ipynb")
        assert s.startswith("Parite semantic : portage C# ecrit a la main, sans appel a Python")
        assert "MathNet.Numerics 5.0.0" in s and "pont Python.NET" not in s and "bibliotheques" not in s
        assert s.isascii()


def test_engine_sentence_says_so_when_the_port_is_not_in_the_tree():
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        s = nbci.csharp_engine_sentence(Path(td), "N/S-CSharp.ipynb", "N/S-Python.ipynb")
        assert "carnet absent de l'arbre" in s and "moteurs non lus" in s and s.isascii()


def test_the_engine_sentence_reads_the_code_and_not_the_comments():
    """Review of 27/12 on jsboige-mcp-servers#2484: the patterns ran on the raw source of
    the cells, so « // pas de Py.Import ici » made a hand-written port a bridge, and a
    package written under a comment entered the sentence. A sentence that says « lu » is
    right about comments."""
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        wt = Path(td)
        _port_and_twin(wt, ['// pas de Py.Import ici\n// #r "nuget: sklearn.net, 1.0.0"\n'
                            '/* using Python.Runtime; dynamic np = Py.Import("numpy"); */\n'
                            'var m = 2 * 2;'])
        s = nbci.csharp_engine_sentence(wt, "N/S-CSharp.ipynb", "N/S-Python.ipynb")
        assert s.startswith("Parite semantic : portage C# ecrit a la main, sans appel a Python")
        assert "paquets NuGet" not in s and "bibliotheques" not in s and "pont" not in s
        read = _engines(wt, TWIN_IMPORTS, '// #r "nuget: pythonnet, 3.1.0"\n// using Python.Runtime;\n'
                        '// dynamic np = Py.Import("numpy");\n'
                        '/* scope.Exec(@"\nimport numpy as np\n"); */\nvar m = 2 * 2;')
        assert read["reading"] == "certain"
        assert read["implementation_independence"] == "independent-rewrite"
        assert read["engines"]["csharp"]["engine"] == nbci.OWN_CODE
        assert ".NET seul" in read["engines"]["csharp"]["entry"]
        _said(read)


def test_a_comment_marker_inside_a_string_is_content_and_hides_no_code():
    """The other side of the same review: blanking comments must not blank a string. A
    `//` in a URL, a `/` or a quote in a character literal, the Python text handed to the
    bridge (its own `#` comments, its `//` division) are content; the call written after
    the URL on the same line is read."""
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        wt = Path(td)
        _port_and_twin(wt, [BRIDGE_HEAD
                            + 'var u = "https://example.org/a"; dynamic np = Py.Import("numpy"); // appele\n'
                            'var note = @"un guillemet "" et https://example.org/b";\n'
                            "var sep = '/'; var q = '\"';\n"
                            'using (Py.GIL())\n'
                            'scope.Exec(@"\nimport pandas as pd   # http://pandas.pydata.org\n'
                            'x = 10 // 3\n");'])
        s = nbci.csharp_engine_sentence(wt, "N/S-CSharp.ipynb", "N/S-Python.ipynb")
        assert "modules Python importes : numpy" in s
        read = nbci.pair_engines(wt, "N/S-Python.ipynb", "N/S-CSharp.ipynb")
        assert read["reading"] == "certain" and read["implementation_independence"] == "same-engine"
        assert read["engines"]["csharp"]["engine"] == "NumPy"             # shared with the twin
        assert "numpy, pandas" in read["engines"]["csharp"]["entry"]     # both ways of reaching
        _said(read)


def test_the_pythonnet_package_is_read_whatever_its_case():
    """NuGet ids are case-insensitive: `PythonNet` and `pythonnet_312` are the bridge too
    (same review)."""
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        wt = Path(td)
        for ref, said in (('#r "nuget: PythonNet, 3.1.0"', "PythonNet 3.1.0"),
                          ('#r "nuget: pythonnet_312"', "pythonnet_312")):
            _port_and_twin(wt, [ref + "\nvar m = 2 * 2;"])
            s = nbci.csharp_engine_sentence(wt, "N/S-CSharp.ipynb", "N/S-Python.ipynb")
            assert s.startswith("Parite semantic : portage C# qui appelle Python a travers le pont "
                                "Python.NET"), ref
            assert f"paquets NuGet lus dans ses cellules : {said}" in s, s
            read = nbci.pair_engines(wt, "N/S-Python.ipynb", "N/S-CSharp.ipynb")
            entry = read["engines"]["csharp"]["entry"]
            assert entry.startswith("pont Python.NET") and "aucun appel a Python" not in entry, entry
            _said(read)


def test_register_pair_writes_the_sentence_read_in_the_port():
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        wt = Path(td)
        (wt / "scripts" / "notebook_tools" / "twin_pairs.d").mkdir(parents=True)
        _port_and_twin(wt, [BRIDGE_HEAD + 'dynamic clf = Py.Import("sklearn.svm");'])
        cs = nbci.register_pair(wt, "N/S-Python.ipynb", "N/S-CSharp.ipynb", "lane",
                                facts={"kernel": ".net-csharp",
                                       "executed_cells": 12, "verdict": "approve"})
        text = (wt / cs["file"]).read_text(encoding="utf-8")
        assert "pont Python.NET" in text and "sklearn.svm" in text
        assert nbci.GENERIC_ENGINE_SENTENCE not in text and "sans moteur externe nommable" not in text
        assert _parity_level_line(text) == "semantic"        # the level is not this organ's call
        assert "laisse a la review" in text and text.isascii()


# ------------------------------------------------------------------ engines of a pair (#34219)

def _engines(wt: Path, twin: str, port: str) -> dict:
    _port_and_twin(wt, [port], twin)
    return nbci.pair_engines(wt, "N/S-Python.ipynb", "N/S-CSharp.ipynb")


def _said(read: dict) -> None:
    """What is written must be writable as the registry writes it: ASCII, no quote, no
    backslash (a YAML flow mapping in double quotes), and accepted by the registry's rule."""
    for side, engine in read["engines"].items():
        assert set(engine) == {"engine", "entry"}, (side, engine)
        assert all(engine[k] and engine[k].isascii() and not any(c in engine[k] for c in '"\\\n')
                   for k in engine), engine
    assert not nbci.engine_errors(read["engines"], read["implementation_independence"],
                                  tuple(read["engines"])), read


def test_engines_of_a_port_that_calls_the_libraries_of_its_twin():
    """27/12, PR CoursIA#35034: a port that reaches scikit-learn through Python.NET runs the
    engine of its twin. One name for the two sides, and the reading is certain."""
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        read = _engines(Path(td), TWIN_IMPORTS, BRIDGE_HEAD + 'dynamic clf = Py.Import("sklearn.svm");')
        assert read["reading"] == "certain"
        assert read["implementation_independence"] == "same-engine"
        python, csharp = read["engines"]["python"], read["engines"]["csharp"]
        assert python["engine"] == csharp["engine"] == "scikit-learn"
        assert "sklearn.svm (cellules 0)" in csharp["entry"] and "pythonnet 3.1.0" in csharp["entry"]
        assert "sklearn.model_selection" in python["entry"]
        _said(read)


def test_the_python_text_a_port_hands_to_the_bridge_is_read():
    """49 ports of the tree import nothing by `Py.Import`: the modules sit in the Python text
    they hand to `scope.Exec` (measured 27/12)."""
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        read = _engines(Path(td), TWIN_IMPORTS, BRIDGE_HEAD + 'using (Py.GIL())\n'
                        'scope.Exec(@"\nimport numpy as np\nfrom sklearn.svm import SVC\n");')
        assert read["implementation_independence"] == "same-engine" and read["reading"] == "certain"
        assert read["engines"]["csharp"]["engine"] == "NumPy et scikit-learn"
        _said(read)


def test_engines_of_a_port_written_by_hand():
    """The standard library alone: a rewrite, certain. A NuGet package beside a twin that names
    a library: two named things face each other, and no cell says whether the package does the
    notebook's work -- the reading says so."""
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        wt = Path(td)
        plain = _engines(wt, TWIN_IMPORTS, "var m = 2 * 2;")
        assert plain["reading"] == "certain"
        assert plain["implementation_independence"] == "independent-rewrite"
        assert plain["engines"]["csharp"]["engine"] == nbci.OWN_CODE
        assert plain["engines"]["python"]["engine"] == "NumPy et scikit-learn"
        _said(plain)
        package = _engines(wt, TWIN_IMPORTS, '#r "nuget: MathNet.Numerics, 5.0.0"\nvar m = 2 * 2;')
        assert package["reading"] == "imports-only"
        assert package["implementation_independence"] == "distinct-engines"
        assert package["engines"]["csharp"]["engine"] == "MathNet.Numerics"
        assert "MathNet.Numerics 5.0.0" in package["engines"]["csharp"]["entry"]
        _said(package)
        # a twin that imports nothing but the standard library has no engine to be distinct from
        helper = _engines(wt, "import json\n", '#r "nuget: dotNetRDF, 3.5.2"\nvar g = new VDS.RDF.Graph();')
        assert helper["engines"]["python"]["engine"] == nbci.OWN_CODE
        assert helper["engines"]["csharp"]["engine"] == "code du carnet + dotNetRDF"
        assert helper["implementation_independence"] == "independent-rewrite"
        _said(helper)


def test_the_same_engine_through_two_apis():
    """`z3-python-*` and `planners-7-or-tools` on the registry: the NuGet package beside the
    Python module is one engine, `same-engine`."""
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        wt = Path(td)
        z3 = _engines(wt, "import z3\n", '#r "nuget: Microsoft.Z3, 4.12.2"\nvar s = new Microsoft.Z3.Solver();')
        assert z3["reading"] == "certain" and z3["implementation_independence"] == "same-engine"
        assert z3["engines"]["python"]["engine"] == z3["engines"]["csharp"]["engine"] == "Z3"
        _said(z3)
        cp_sat = _engines(wt, "from ortools.sat.python import cp_model\n",
                          '#r "nuget: Google.OrTools.Sat, 9.15"\nvar s = new Google.OrTools.Sat.CpSolver();')
        assert cp_sat["implementation_independence"] == "same-engine"
        assert cp_sat["engines"]["csharp"]["engine"] == "OR-Tools CP-SAT"
        # another twin: the package is not the engine it is known to be beside
        beside = _engines(wt, "import numpy as np\n", '#r "nuget: Microsoft.Z3, 4.12.2"\nvar s = 1;')
        assert beside["implementation_independence"] == "distinct-engines"
        assert beside["engines"]["csharp"]["engine"] == "Microsoft.Z3"


def test_engines_say_so_when_a_notebook_is_not_in_the_tree():
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        read = nbci.pair_engines(Path(td), "N/S-Python.ipynb", "N/S-CSharp.ipynb")
        assert read["reading"] == "unread"
        assert read["implementation_independence"] == "independent-rewrite"   # the free value
        assert all(e["engine"] == nbci.UNREAD for e in read["engines"].values())
        _said(read)


def test_the_value_follows_the_names():
    of = nbci.independence_of
    assert of({"python": "Z3", "csharp": "Z3", "rust": "Z3"}) == "same-engine"
    assert of({"python": "Z3", "csharp": "Z3", "rust": "smartcore"}) == "distinct-engines"
    assert of({"python": "NumPy", "csharp": "code du carnet"}) == "independent-rewrite"
    assert of({"python": "code du carnet", "csharp": "code du carnet + dotNetRDF",
               "rust": "code du carnet"}) == "independent-rewrite"
    assert of({"python": "pyperplan", "csharp": "FastDownward", "rust": "code du carnet"}) == "distinct-engines"
    errors = nbci.engine_errors
    assert errors({"python": {"engine": "Z3", "entry": "a"}, "csharp": {"engine": "Z3", "entry": "b"}},
                   "same-engine", ("python", "csharp")) == []
    assert errors({"python": {"engine": "Z3", "entry": "a"}, "csharp": {"engine": "BCL", "entry": "b"}},
                   "same-engine", ("python", "csharp"))
    assert errors({"python": {"engine": "Z3", "entry": "a"}, "csharp": {"engine": "Z3", "entry": "b"}},
                   "distinct-engines", ("python", "csharp"))
    assert errors({"python": {"engine": "Z3", "entry": "a"}}, "same-engine", ("python", "csharp"))
    assert errors({"python": {"engine": "Z3", "entry": ""}, "csharp": {"engine": "Z3", "entry": "b"}},
                   "same-engine", ("python", "csharp"))
    assert errors({"python": {"engine": "Z3", "entry": "a"}}, "native", ("python",))          # no enum
    assert errors(None, None) and errors("x", "same-engine")


def test_register_pair_writes_the_engines_read_in_the_notebooks():
    """27/12: the entry of PR CoursIA#35034 was registered without the two fields; `--check`
    alone passed and only the CI's per-pair audit refused it."""
    import tempfile
    import pytest
    yaml = pytest.importorskip("yaml")
    with tempfile.TemporaryDirectory() as td:
        wt = Path(td)
        (wt / "scripts" / "notebook_tools" / "twin_pairs.d").mkdir(parents=True)
        _port_and_twin(wt, [BRIDGE_HEAD + 'dynamic clf = Py.Import("sklearn.svm");'])
        cs = nbci.register_pair(wt, "N/S-Python.ipynb", "N/S-CSharp.ipynb", "lane",
                                facts={"kernel": ".net-csharp",
                                       "executed_cells": 12, "verdict": "approve"})
        assert cs["registered"] and cs["reading"] == "certain"
        text = (wt / cs["file"]).read_text(encoding="utf-8")
        pair = yaml.safe_load(text)[0]
        assert pair["engines"] == cs["engines"] == {
            "python": {"engine": "scikit-learn", "entry": pair["engines"]["python"]["entry"]},
            "csharp": {"engine": "scikit-learn", "entry": pair["engines"]["csharp"]["entry"]}}
        assert pair["implementation_independence"] == cs["implementation_independence"] == "same-engine"
        assert text.isascii() and text.count("\n  engines:\n") == 1
        # the registry's identifiers are fields: a grep of the whole registry finds the value
        # in the field's row and nowhere in the prose
        assert [ln for ln in text.splitlines() if "same-engine" in ln] == [
            "  implementation_independence: same-engine"]
        assert "Moteurs des deux cotes lus dans leurs cellules de code." in text
        assert _parity_level_line(text) == "semantic" and "laisse a la review" in text
        assert "engines:" in text.splitlines()[text.splitlines().index("  parity_level: semantic") + 1]


def test_register_pair_says_when_the_reading_is_the_imports_alone():
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        wt = Path(td)
        (wt / "scripts" / "notebook_tools" / "twin_pairs.d").mkdir(parents=True)
        _port_and_twin(wt, ['#r "nuget: MathNet.Numerics, 5.0.0"\nvar m = 2 * 2;'])
        cs = nbci.register_pair(wt, "N/S-Python.ipynb", "N/S-CSharp.ipynb", "lane")
        assert cs["reading"] == "imports-only" and cs["implementation_independence"] == "distinct-engines"
        text = (wt / cs["file"]).read_text(encoding="utf-8")
        assert "valeur a confirmer par qui a lu le portage." in text and text.isascii()
        assert nbci._READING_SAID["certain"] not in text


def test_an_operator_declares_what_the_cells_cannot_say():
    """The reading of the names is a default where the cells do not decide: whoever read the
    port states the fields, and the registry's own rule refuses a declaration that does not
    hold -- by name, before anything is written."""
    import tempfile
    import pytest
    yaml = pytest.importorskip("yaml")
    declared = {"engines": {"python": {"engine": "code du carnet", "entry": "rdflib importé pour mesurer son échec"},
                            "csharp": {"engine": "code du carnet + dotNetRDF 3.5.2", "entry": "VDS.RDF Graph"}},
                "implementation_independence": "independent-rewrite"}
    facts = {"kernel": ".net-csharp", "executed_cells": 12, "verdict": "approve"}
    with tempfile.TemporaryDirectory() as td:
        wt = Path(td)
        (wt / "scripts" / "notebook_tools" / "twin_pairs.d").mkdir(parents=True)
        _port_and_twin(wt, ['#r "nuget: dotNetRDF, 3.5.2"\nvar g = new VDS.RDF.Graph();'])
        read_first = nbci.register_pair(wt, "N/S-Python.ipynb", "N/S-CSharp.ipynb", "lane", facts=facts)
        assert read_first["implementation_independence"] == "distinct-engines"    # the names alone
        (wt / read_first["file"]).unlink()
        cs = nbci.register_pair(wt, "N/S-Python.ipynb", "N/S-CSharp.ipynb", "lane", facts=facts | declared)
        assert cs["registered"] and cs["reading"] == "declared"
        pair = yaml.safe_load((wt / cs["file"]).read_text(encoding="utf-8"))[0]
        assert pair["engines"] == declared["engines"]          # accents kept, as declared
        assert pair["implementation_independence"] == "independent-rewrite"
        assert "Moteurs declares par l'operateur qui a lu le portage." in pair["known_differences"][0]
        (wt / cs["file"]).unlink()          # the rule alone must be the cause of each refusal
        refused = nbci.register_pair(
            wt, "N/S-Python.ipynb", "N/S-CSharp.ipynb", "lane",
            facts=facts | declared | {"implementation_independence": "same-engine"})
        assert not refused["registered"] and "same-engine, mais les moteurs declares different" in refused["why"]
        half = nbci.register_pair(wt, "N/S-Python.ipynb", "N/S-CSharp.ipynb", "lane",
                                  facts=facts | {"engines": declared["engines"]})
        assert not half["registered"] and "la valeur etre l'une de" in half["why"]
        one_side = nbci.register_pair(wt, "N/S-Python.ipynb", "N/S-CSharp.ipynb", "lane",
                                      facts=facts | declared | {"engines": {"python": declared["engines"]["python"]}})
        assert not one_side["registered"] and "cotes declares" in one_side["why"]
        assert not list((wt / "scripts" / "notebook_tools" / "twin_pairs.d").iterdir())   # nothing written


def test_the_ci_per_pair_audit_is_replayed_where_the_tool_carries_it(tmp_path, monkeypatch):
    """The CI's own command on the registry: the one check that refuses an entry added without
    its engines. A checkout of the repository older than the mode replays nothing of it."""
    from types import SimpleNamespace
    seen = []

    def fake(cmd, cwd=None, timeout=None, grace=None):
        seen.append(list(cmd))
        return SimpleNamespace(returncode=0, stdout="", stderr="", timed_out=False)

    monkeypatch.setattr(nbci, "GUARDS", ())
    monkeypatch.setattr(nbci, "run_guard_bounded", fake)
    assert nbci.replay_guards(tmp_path) == []                        # no tool in the tree
    tool = tmp_path / nbci.TWIN_PARITY_CHECK
    tool.parent.mkdir(parents=True)
    tool.write_text("import sys\n", encoding="utf-8")
    assert nbci.replay_guards(tmp_path) == [] and seen == []
    tool.write_text("import sys\n# --check --per-pair --base origin/main\n", encoding="utf-8")
    rows = nbci.replay_guards(tmp_path)
    assert [g["guard"] for g in rows] == ["twin-parity-audit"]
    assert seen == [[nbci.TWIN_PARITY_CHECK, "--check", "--per-pair", "--base", "origin/main"]]
    assert nbci.red_guards(rows) == []
    monkeypatch.setattr(nbci, "run_guard_bounded",
                        lambda *a, **k: SimpleNamespace(returncode=1, stdout="SCHEMA ERROR: …", stderr=""))
    rows = nbci.replay_guards(tmp_path)
    assert nbci.red_guards(rows) == ["twin-parity-audit"] and "SCHEMA ERROR" in rows[0]["tail"]


def _card(name: str, cs: str, py: str, generic: bool | str = True) -> str:
    engine = (nbci.GENERIC_ENGINE_SENTENCE if generic is True
              else nbci.LEGACY_ENGINE_SENTENCE if generic == "legacy"
              else "Parite semantic : portage C# ecrit a la main, sans appel a Python lu dans ses cellules.")
    return (f"- name: \"{name}\"\n  family: N\n  python: {py}\n  csharp: {cs}\n"
            f"  parity_level: semantic\n  known_differences:\n"
            f"    - \"Enregistrement de livraison (lane, harnais nb_coder stages 0-5) : portage C#. "
            f"Execution reelle sur kernel .net-csharp : 12 cellules, 0 erreur. "
            f"{engine} Aucun verdict de pont porte : jugement de premiere main, laisse a la review.\"\n")


def test_batch_rewrite_replaces_the_generic_sentence_and_nothing_else():
    """Measured 27/12 on CoursIA main: 58 pair files carry the generic sentence. They are
    rewritten in one pass by the corrected organ: the sentence alone moves, the rest byte
    for byte; a pair whose C# notebook is not in the tree is skipped and named, never
    guessed."""
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        wt = Path(td)
        reg = wt / "scripts" / "notebook_tools" / "twin_pairs.d"
        reg.mkdir(parents=True)
        _port_and_twin(wt, [BRIDGE_HEAD + 'dynamic svc = Py.Import("sklearn.svm");'])
        (reg / "a-bridge.yaml").write_text(_card("A C#", "N/S-CSharp.ipynb", "N/S-Python.ipynb"),
                                           encoding="utf-8", newline="")
        (reg / "b-absent.yaml").write_text(_card("B C#", "N/Gone-CSharp.ipynb", "N/Gone-Python.ipynb"),
                                           encoding="utf-8", newline="")
        (reg / "c-fresh.yaml").write_text(_card("C C#", "N/S-CSharp.ipynb", "N/S-Python.ipynb", generic=False),
                                          encoding="utf-8", newline="")
        (reg / "0001-2026-12-27-lane.yaml").write_text(_card("D C#", "N/S-CSharp.ipynb",
                                                             "N/S-Python.ipynb"), encoding="utf-8", newline="")
        before = {f.name: f.read_bytes() for f in reg.iterdir()}
        out = nbci.rewrite_generic_engine_sentences(wt)
        assert out["scanned"] == 3                 # the attestation file is not a pair file
        assert out["with_generic"] == 2 and len(out["rewritten"]) == 1
        assert out["skipped"] == [{"file": "scripts/notebook_tools/twin_pairs.d/b-absent.yaml",
                                   "csharp": "N/Gone-CSharp.ipynb"}]
        a = (reg / "a-bridge.yaml").read_bytes()
        s = nbci.csharp_engine_sentence(wt, "N/S-CSharp.ipynb", "N/S-Python.ipynb")
        assert a == before["a-bridge.yaml"].decode("utf-8").replace(
            nbci.GENERIC_ENGINE_SENTENCE, s).encode("utf-8")
        assert b"sklearn.svm" in a and b"sans moteur externe nommable" not in a
        assert out["loose"] == []
        assert (reg / "b-absent.yaml").read_bytes() == before["b-absent.yaml"]
        assert (reg / "c-fresh.yaml").read_bytes() == before["c-fresh.yaml"]
        assert (reg / "0001-2026-12-27-lane.yaml").read_bytes() == before["0001-2026-12-27-lane.yaml"]
        # idempotent: the rewritten file is left alone; only the pair without its port
        # still carries the sentence, skipped again and never guessed
        again = nbci.rewrite_generic_engine_sentences(wt)
        assert again["with_generic"] == 1 and again["rewritten"] == []
        assert [s["file"].rsplit("/", 1)[1] for s in again["skipped"]] == ["b-absent.yaml"]
        assert (reg / "a-bridge.yaml").read_bytes() == a


def test_batch_rewrite_keeps_the_line_endings_of_a_pair_file():
    """A pair file checked out with CRLF keeps them line for line: only the sentence moves."""
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        wt = Path(td)
        reg = wt / "scripts" / "notebook_tools" / "twin_pairs.d" / "ML" / "02-Cours"
        reg.mkdir(parents=True)                      # pair files now sit by series
        _port_and_twin(wt, ['#r "nuget: MathNet.Numerics, 5.0.0"\nvar m = 2 * 2;'])
        card = _card("A C#", "N/S-CSharp.ipynb", "N/S-Python.ipynb").replace("\n", "\r\n")
        (reg / "a.yaml").write_bytes(card.encode("utf-8"))
        out = nbci.rewrite_generic_engine_sentences(wt)
        assert out["scanned"] == 1 and len(out["rewritten"]) == 1
        assert out["rewritten"][0]["file"] == "scripts/notebook_tools/twin_pairs.d/ML/02-Cours/a.yaml"
        raw = (reg / "a.yaml").read_bytes()
        assert raw.count(b"\r\n") == card.count("\r\n") and raw.count(b"\n") == card.count("\n")
        s = nbci.csharp_engine_sentence(wt, "N/S-CSharp.ipynb", "N/S-Python.ipynb")
        assert raw.decode("utf-8") == card.replace(nbci.GENERIC_ENGINE_SENTENCE, s)


def test_batch_rewrite_takes_the_first_wording_too_and_leaves_a_lanes_own_prose():
    """Measured 27/12 on CoursIA main: beside the 58 pair files with the current sentence,
    1 carries its first wording (same claim, written by this organ), and 2 carry the claim
    in a lane's own delivery prose -- those are listed, never rewritten."""
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        wt = Path(td)
        reg = wt / "scripts" / "notebook_tools" / "twin_pairs.d"
        reg.mkdir(parents=True)
        _port_and_twin(wt, ['#r "nuget: MathNet.Numerics, 5.0.0"\nvar m = 2 * 2;'])
        (reg / "l-legacy.yaml").write_text(_card("L C#", "N/S-CSharp.ipynb", "N/S-Python.ipynb",
                                                 generic="legacy"), encoding="utf-8", newline="")
        own = ("- name: \"O C#\"\n  family: N\n  python: N/S-Python.ipynb\n  csharp: N/S-CSharp.ipynb\n"
               "  parity_level: semantic\n  known_differences:\n"
               "    - \"Enregistrement de livraison (une autre lane, portage ecrit a la main, sans "
               "harnais nb_coder) : le portage est ecrit a la main, sans moteur externe nommable.\"\n")
        (reg / "o-own.yaml").write_text(own, encoding="utf-8", newline="")
        out = nbci.rewrite_generic_engine_sentences(wt)
        assert out["with_generic"] == 1 and len(out["rewritten"]) == 1
        assert out["rewritten"][0]["file"].endswith("l-legacy.yaml")
        assert "MathNet.Numerics 5.0.0" in out["rewritten"][0]["sentence"]
        assert out["loose"] == ["scripts/notebook_tools/twin_pairs.d/o-own.yaml"]
        assert (reg / "o-own.yaml").read_bytes() == own.encode("utf-8")
        again = nbci.rewrite_generic_engine_sentences(wt)
        assert again["with_generic"] == 0 and again["rewritten"] == []
        assert again["loose"] == ["scripts/notebook_tools/twin_pairs.d/o-own.yaml"]


def test_batch_rewrite_refuses_a_file_that_carries_the_sentence_twice(tmp_path):
    _port_and_twin(tmp_path, ['#r "nuget: MathNet.Numerics, 5.0.0"\nvar m = 2 * 2;'])
    reg = tmp_path / "scripts" / "notebook_tools" / "twin_pairs.d"
    reg.mkdir(parents=True)
    card = _card("T C#", "N/S-CSharp.ipynb", "N/S-Python.ipynb")
    twice = card.replace(" laisse a la review.",
                         f" laisse a la review. {nbci.GENERIC_ENGINE_SENTENCE} Fin.")
    (reg / "t.yaml").write_text(twice, encoding="utf-8", newline="")
    import pytest
    with pytest.raises(RuntimeError, match="more than once"):
        nbci.rewrite_generic_engine_sentences(tmp_path)
    assert (reg / "t.yaml").read_text(encoding="utf-8") == twice


def test_cli_rewrites_the_engine_sentences(capsys):
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        wt = Path(td)
        reg = wt / "scripts" / "notebook_tools" / "twin_pairs.d"
        reg.mkdir(parents=True)
        _port_and_twin(wt, ['#r "nuget: MathNet.Numerics, 5.0.0"\nvar m = 2 * 2;'])
        (reg / "a.yaml").write_text(_card("A C#", "N/S-CSharp.ipynb", "N/S-Python.ipynb"),
                                    encoding="utf-8", newline="")
        rc = nbci.main(["--worktree", str(wt), "--rewrite-engine-sentences"])
        shown = json.loads(capsys.readouterr().out)
        assert rc == 0 and shown["with_generic"] == 1 and len(shown["rewritten"]) == 1
        # the other modes still need their two notebooks (argparse exits 2)
        import pytest
        with pytest.raises(SystemExit) as e:
            nbci.main(["--worktree", str(wt), "--check-only"])
        assert e.value.code == 2


def test_cli_check_only_plans_the_batch_and_writes_nothing(capsys):
    """Review of 27/12 on jsboige-mcp-servers#2484 (P2): the branch `--rewrite-engine-
    sentences` never looked at `--check-only`, whose help promises « plan only: report
    what would change, write nothing » -- on a lot of 60 pair files, the operator who
    asked for the plan wrote. The plan is printed (`planned`), nothing is written, and
    the exit code keeps its rule in both modes (1 when a pair file is skipped)."""
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        wt = Path(td)
        reg = wt / "scripts" / "notebook_tools" / "twin_pairs.d"
        reg.mkdir(parents=True)
        _port_and_twin(wt, [BRIDGE_HEAD + 'dynamic svc = Py.Import("sklearn.svm");'])
        (reg / "a.yaml").write_text(_card("A C#", "N/S-CSharp.ipynb", "N/S-Python.ipynb"),
                                    encoding="utf-8", newline="")
        (reg / "b-absent.yaml").write_text(_card("B C#", "N/Gone-CSharp.ipynb", "N/Gone-Python.ipynb"),
                                           encoding="utf-8", newline="")
        before = {f.name: f.read_bytes() for f in reg.iterdir()}
        rc = nbci.main(["--worktree", str(wt), "--rewrite-engine-sentences", "--check-only"])
        plan = json.loads(capsys.readouterr().out)
        assert rc == 1                                   # a pair file is skipped: said in both modes
        assert plan["check_only"] is True and plan["with_generic"] == 2
        assert [p["file"].rsplit("/", 1)[1] for p in plan["planned"]] == ["a.yaml"]
        assert plan["rewritten"] == [] and len(plan["skipped"]) == 1
        assert {f.name: f.read_bytes() for f in reg.iterdir()} == before
        # the same call without the flag writes exactly what the plan said
        rc = nbci.main(["--worktree", str(wt), "--rewrite-engine-sentences"])
        done = json.loads(capsys.readouterr().out)
        assert rc == 1 and done["check_only"] is False
        assert done["rewritten"] == plan["planned"] and done["planned"] == plan["planned"]
        assert (reg / "a.yaml").read_bytes() != before["a.yaml"]
        assert (reg / "b-absent.yaml").read_bytes() == before["b-absent.yaml"]


def test_the_batch_is_one_gesture_when_a_file_raises(tmp_path):
    """Same review (P3): every file is read and every sentence measured BEFORE the first
    write, so a file that raises leaves the files read before it untouched."""
    _port_and_twin(tmp_path, ['#r "nuget: MathNet.Numerics, 5.0.0"\nvar m = 2 * 2;'])
    reg = tmp_path / "scripts" / "notebook_tools" / "twin_pairs.d"
    reg.mkdir(parents=True)
    (reg / "a.yaml").write_text(_card("A C#", "N/S-CSharp.ipynb", "N/S-Python.ipynb"),
                                encoding="utf-8", newline="")
    twice = _card("T C#", "N/S-CSharp.ipynb", "N/S-Python.ipynb").replace(
        " laisse a la review.", f" laisse a la review. {nbci.GENERIC_ENGINE_SENTENCE} Fin.")
    (reg / "z.yaml").write_text(twice, encoding="utf-8", newline="")
    before = (reg / "a.yaml").read_bytes()
    import pytest
    with pytest.raises(RuntimeError, match="more than once"):
        nbci.rewrite_generic_engine_sentences(tmp_path)
    assert (reg / "a.yaml").read_bytes() == before
    assert (reg / "z.yaml").read_text(encoding="utf-8") == twice


def test_a_write_that_fails_puts_the_batch_back(tmp_path, monkeypatch):
    """Same review: the writes too are one gesture -- a write that fails puts the files
    written before it back to their text, and names what it could not put back."""
    _port_and_twin(tmp_path, ['#r "nuget: MathNet.Numerics, 5.0.0"\nvar m = 2 * 2;'])
    reg = tmp_path / "scripts" / "notebook_tools" / "twin_pairs.d"
    reg.mkdir(parents=True)
    for name in ("a", "b"):
        (reg / f"{name}.yaml").write_text(_card(f"{name.upper()} C#", "N/S-CSharp.ipynb",
                                                "N/S-Python.ipynb"), encoding="utf-8", newline="")
    before = {f.name: f.read_bytes() for f in reg.iterdir()}
    real = nbci._write_as_read

    def no_space(path, text):
        # the second replacement only: the texts of the batch (the sentence still in them)
        # go through, as the putting back does
        if Path(path).name == "b.yaml" and nbci.GENERIC_ENGINE_SENTENCE not in text:
            raise OSError(28, "No space left on device")
        real(path, text)
    monkeypatch.setattr(nbci, "_write_as_read", no_space)
    import pytest
    with pytest.raises(RuntimeError, match=r"batch stopped at .*b\.yaml .*; 2 file\(s\) put back"):
        nbci.rewrite_generic_engine_sentences(tmp_path)
    assert {f.name: f.read_bytes() for f in reg.iterdir()} == before


# ---------------------------------------------------------------- sync-main

def _git_repo(td: Path) -> Path:
    def g(*args):
        subprocess.run(["git", "-C", str(td), *args], check=True,
                       capture_output=True, text=True, encoding="utf-8")
    g("init", "-q", "-b", "main")
    g("config", "user.name", "t")
    g("config", "user.email", "t@t.invalid")
    return td


def _commit_all(td: Path):
    subprocess.run(["git", "-C", str(td), "add", "-A"], check=True,
                   capture_output=True)
    subprocess.run(["git", "-C", str(td), "-c", "user.name=t",
                    "-c", "user.email=t@t.invalid", "commit", "-q", "-m", "c"],
                   check=True, capture_output=True)


def test_sync_main_resolves_owned_conflicts_from_main():
    """Two grains edit adjacent README lines: the second PR to merge conflicts.
    --sync-main takes origin/main's side of the OWNED files (README, twin,
    registry) and leaves the merge ready for the caller to re-integrate."""
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        wt = _git_repo(Path(td))
        readme = wt / "MyIA.AI.Notebooks" / "Serie" / "README.md"
        readme.parent.mkdir(parents=True)
        base = "| 01 | A — [C#](A-CSharp.ipynb) · [Python](A-Python.ipynb) |\n" \
               "| 02 | B — [C#](B-CSharp.ipynb) · [Python](B-Python.ipynb) |\n"
        readme.write_text(base, encoding="utf-8")
        _commit_all(wt)
        # origin/main moves ahead: another grain's Rust row landed on line 02
        readme.write_text(base.replace(
            "[Python](B-Python.ipynb) |",
            "[Python](B-Python.ipynb) · [Rust](B-Rust.ipynb) |"), encoding="utf-8")
        _commit_all(wt)
        subprocess.run(["git", "-C", str(wt), "update-ref",
                        "refs/remotes/origin/main", "main"], check=True,
                       capture_output=True)
        # our branch started BEFORE that merge and edited the same region
        subprocess.run(["git", "-C", str(wt), "checkout", "-q", "-b", "pr",
                        "HEAD~1"], check=True, capture_output=True)
        readme.write_text(base.replace(
            "[Python](A-Python.ipynb) |",
            "[Python](A-Python.ipynb) · [Rust](A-Rust.ipynb) |"), encoding="utf-8")
        _commit_all(wt)
        owned = ["MyIA.AI.Notebooks/Serie/README.md"]
        result = nbci.merge_owned_conflicts(wt, owned)
        assert result["merged"] and result.get("resolved_theirs") == owned
        # origin/main's line won; ours is gone until the (idempotent) re-run
        text = readme.read_text(encoding="utf-8")
        assert "[Rust](B-Rust.ipynb)" in text and "[Rust](A-Rust.ipynb)" not in text


def test_sync_main_aborts_on_foreign_conflict():
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        wt = _git_repo(Path(td))
        f = wt / "code.py"
        f.write_text("base\n", encoding="utf-8")
        _commit_all(wt)
        f.write_text("main side\n", encoding="utf-8")
        _commit_all(wt)
        subprocess.run(["git", "-C", str(wt), "update-ref",
                        "refs/remotes/origin/main", "main"], check=True,
                       capture_output=True)
        subprocess.run(["git", "-C", str(wt), "checkout", "-q", "-b", "pr",
                        "HEAD~1"], check=True, capture_output=True)
        f.write_text("pr side\n", encoding="utf-8")
        _commit_all(wt)
        result = nbci.merge_owned_conflicts(wt, ["MyIA.AI.Notebooks/Serie/README.md"])
        assert not result["merged"] and result["aborted"]
        assert result["conflicts"] == ["code.py"]
        # abort left no merge in progress and our side intact
        p = subprocess.run(["git", "-C", str(wt), "rev-parse", "-q",
                            "--verify", "MERGE_HEAD"],
                           capture_output=True, text=True, encoding="utf-8", errors="replace")
        assert p.returncode != 0
        assert f.read_text(encoding="utf-8") == "pr side\n"


def test_sync_main_clean_merge():
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        wt = _git_repo(Path(td))
        (wt / "a.txt").write_text("base\n", encoding="utf-8")
        _commit_all(wt)
        (wt / "b.txt").write_text("main\n", encoding="utf-8")
        _commit_all(wt)
        subprocess.run(["git", "-C", str(wt), "update-ref",
                        "refs/remotes/origin/main", "main"], check=True,
                       capture_output=True)
        subprocess.run(["git", "-C", str(wt), "checkout", "-q", "-b", "pr",
                        "HEAD~1"], check=True, capture_output=True)
        (wt / "a.txt").write_text("pr\n", encoding="utf-8")
        _commit_all(wt)
        result = nbci.merge_owned_conflicts(wt, ["MyIA.AI.Notebooks/Serie/README.md"])
        assert result["merged"] and not result.get("resolved_theirs")
        assert (wt / "a.txt").read_text(encoding="utf-8") == "pr\n"
        assert (wt / "b.txt").read_text(encoding="utf-8") == "main\n"


# ---------------------------------------------------------------- integrate

def test_integrate_idempotent_second_run_writes_nothing():
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        repo = Path(td)
        _readme(repo / "MyIA.AI.Notebooks/Serie/README.md",
                "| 02 | [Titre](Serie-02-Python.ipynb) · "
                "[jumeau C#](Serie-02-CSharp.ipynb) | desc |\n")
        _nb(repo / "MyIA.AI.Notebooks/Serie/Serie-02-Python.ipynb",
            [_md(NAV_BAR.replace("Serie-07", "Serie-02")), _code("x=1\n")])
        first = nbci.integrate(repo, "MyIA.AI.Notebooks/Serie/Serie-02-Rust.ipynb",
                               "MyIA.AI.Notebooks/Serie/Serie-02-Python.ipynb")
        assert first["touched"] == ["MyIA.AI.Notebooks/Serie/Serie-02-Python.ipynb",
                                    "MyIA.AI.Notebooks/Serie/README.md"]
        snapshot = {p: p.read_bytes() for p in repo.rglob("*") if p.is_file()}
        second = nbci.integrate(repo, "MyIA.AI.Notebooks/Serie/Serie-02-Rust.ipynb",
                                "MyIA.AI.Notebooks/Serie/Serie-02-Python.ipynb")
        assert second["touched"] == []
        assert {p: p.read_bytes() for p in repo.rglob("*") if p.is_file()} == snapshot


# ------------------------------------------------------------- back link

ARG_BAR = ("[← Dung_AF_Semantics](Argumentation-03-Dung-AF-Semantics-Python.ipynb) | "
           "[↑ ArgumentAnalysis](README.md) | "
           "[Ranking_Semantics →](Argumentation-03c-Ranking-Semantics-Python.ipynb)\n")
SERIE = "MyIA.AI.Notebooks/Serie"


def _pair(repo: Path, rust_cell0: str, python_cell0: str = ARG_BAR,
          stem: str = "Serie-03b") -> tuple[str, str]:
    """A source twin and the port the driver built from it (cell 0 copied)."""
    src = f"{SERIE}/{stem}-Python.ipynb"
    new = f"{SERIE}/{stem}-Rust.ipynb"
    _nb(repo / src, [_md(python_cell0), _code("x = 1\n")])
    _nb(repo / new, [_md(rust_cell0), _code("let x = 1;\n")])
    return new, src


def test_back_link_extends_the_copied_bar_with_the_python_twin():
    """CoursIA#27905 (22/11): the Rust port copied the twin's bar
    `← | ↑ | →`, which cannot name the twin itself; the coordinator's review
    asked for the link back. The integration extends the port's bar, writes
    markdown only, reports the notebook as touched, and is idempotent."""
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        repo = Path(td)
        new, src = _pair(repo, ARG_BAR)
        before = json.loads((repo / new).read_text(encoding="utf-8"))
        first = nbci.integrate(repo, new, src)
        assert first["back"]["todo"] and first["back"]["how"] == "extended-nav-bar"
        assert new in first["touched"]
        after = json.loads((repo / new).read_text(encoding="utf-8"))
        assert after["cells"][0]["source"][0] == (
            ARG_BAR.rstrip("\n") + " | [jumeau Python](Serie-03b-Python.ipynb)\n")
        assert after["cells"][1] == before["cells"][1]       # code cell untouched
        assert "lien retour" in nbci.integration_commit_message(first, "l:w")
        second = nbci.integrate(repo, new, src)
        assert not second["back"]["todo"] and new not in second["touched"]


def test_back_link_on_a_crlf_port_keeps_its_line_endings():
    """CoursIA#28003/#28004/#28018 (22/11): the driver writes the built port
    with Path.write_text, CRLF on Windows. The round-trip check compared it
    with an LF re-dump, failed at byte 1, and the PR shipped without the back
    link, the README row nor the nav edge. A CRLF port now round-trips, gets
    its back link, and stays CRLF (git's eol=lf normalises it at add)."""
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        repo = Path(td)
        new, src = _pair(repo, ARG_BAR)
        lf = (repo / new).read_bytes()
        assert b"\r\n" not in lf
        (repo / new).write_bytes(lf.replace(b"\n", b"\r\n"))
        raw = (repo / new).read_bytes().decode("utf-8")
        fmt = nbci.detect_nb_format(raw)
        assert fmt["newline"] == "\r\n"
        assert nbci.dump_nb(json.loads(raw), fmt) == raw
        first = nbci.integrate(repo, new, src)
        assert first["back"]["todo"] and new in first["touched"]
        after = (repo / new).read_bytes()
        assert b"Serie-03b-Python.ipynb" in after
        assert after.count(b"\n") == after.count(b"\r\n")   # no bare LF left
        assert (repo / src).read_bytes().count(b"\r\n") == 0  # LF twin stays LF


def test_a_whitespace_only_reformat_is_normalised_and_declared():
    """CoursIA#28242 (23/11): the built port carried ONE model-emitted
    ``"outputs": [`` + ``]`` where the dumper writes ``[]``; the round-trip
    refused, the README row and the nav edges were never applied, and the
    PR's guards went red. A difference that is ONLY insignificant whitespace
    keeps the data byte-exact, so it is normalised and reported instead."""
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        repo = Path(td)
        new, src = _pair(repo, ARG_BAR)
        raw = (repo / new).read_bytes().decode("utf-8")
        expanded = raw.replace('   "outputs": [],',
                               '   "outputs": [\n   ],', 1)
        assert expanded != raw                       # the fixture really carries it
        (repo / new).write_bytes(expanded.encode("utf-8"))
        first = nbci.integrate(repo, new, src)
        assert first["back"]["todo"] and new in first["touched"]
        assert first["back"].get("normalized") is True
        after = (repo / new).read_bytes().decode("utf-8")
        assert '"outputs": [\n   ]' not in after     # canonical shape restored
        assert "Serie-03b-Python.ipynb" in after     # the link did land
        second = nbci.integrate(repo, new, src)
        assert not second["back"].get("normalized")  # byte-exact now, nothing to say


def test_a_non_whitespace_serialisation_difference_still_refuses():
    """The tolerance above is whitespace ONLY. The dumper cannot reproduce an
    escaped solidus (`\\/` parses to `/`, which json re-emits bare), and that
    is a real serialisation choice -- not ours to silently rewrite. The loud
    refusal stays for everything the whitespace test does not explain."""
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        repo = Path(td)
        new, src = _pair(repo, ARG_BAR)
        raw = (repo / new).read_bytes().decode("utf-8")
        escaped = raw.replace("let x = 1;", "let x = 1; \\/\\/ c", 1)
        assert escaped != raw
        (repo / new).write_bytes(escaped.encode("utf-8"))
        try:
            nbci.integrate(repo, new, src)
        except ValueError as exc:
            assert "byte-faithful round-trip failed" in str(exc)
        else:                                        # pragma: no cover
            raise AssertionError("a non-whitespace difference must keep the refusal")


def test_back_link_mirrors_the_bar_twin_label():
    """po-2028 folders: the copied bar carries `[Version C#](…)` -> the link
    back reads `Version Python`, the folder's word."""
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        repo = Path(td)
        bar = ("**Navigation** : [<< Prev](Serie-02-Python.ipynb) | "
               "[Version C#](Serie-03b-CSharp.ipynb)\n")
        new, src = _pair(repo, bar, bar)
        plan = nbci.plan_back_link(repo, new, src)
        assert plan["todo"] and plan["label"] == "Version Python"


def test_back_link_to_an_unsuffixed_original_names_python():
    """ANALYSE shape: the original carries no suffix (`ANALYSE-08-X.ipynb`);
    a port that already names it `[ANALYSE-08 (Python)](…)` in its
    `| Index | … |` row is left alone, one without gets `jumeau Python`."""
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        repo = Path(td)
        src = f"{SERIE}/ANALYSE-08-X.ipynb"
        new = f"{SERIE}/ANALYSE-08-X-Rust.ipynb"
        _nb(repo / src, [_md("# Titre\n"), _code("x = 1\n")])
        _nb(repo / new, [_md("| Index | [ANALYSE-08 (Python)](ANALYSE-08-X.ipynb) |\n"),
                         _code("let x = 1;\n")])
        plan = nbci.plan_back_link(repo, new, src)
        assert not plan["todo"] and "by its language" in plan["why"]
        _nb(repo / new, [_md("**Navigation** : [<< Prev](ANALYSE-07.ipynb)\n"),
                         _code("let x = 1;\n")])
        plan = nbci.plan_back_link(repo, new, src)
        assert plan["todo"] and plan["label"] == "jumeau Python"


def test_back_link_list_item_says_origin_not_port():
    """A prose list host gets `— le carnet d'origine, en Python.`: the source
    twin is the original, not a port."""
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        repo = Path(td)
        cell = "## Pour aller plus loin\n\n- [Suite](Serie-04-Python.ipynb) — la suite.\n"
        new, src = _pair(repo, cell, cell)
        nbci.apply_nav_link(nbci.plan_back_link(repo, new, src))
        text = "".join(json.loads((repo / new).read_text(encoding="utf-8"))
                       ["cells"][0]["source"])
        assert "[Serie-03b-Python](Serie-03b-Python.ipynb) — le carnet d'origine, en Python." in text
        assert "porté en" not in text


def test_a_prose_paragraph_with_an_arrow_is_not_a_bar():
    """CoursIA#27905 cell 18 (22/11): « **Agrégation d'audiences → choix
    social** : … [Tweety-9](…) … » holds an arrow and a notebook link; the
    inbound edge glued ` | [jumeau Rust](…)` onto its last sentence. Only the
    real bar of cell 0 is extended, in both directions."""
    import tempfile
    prose = ("**Agrégation d'audiences → choix social** : si chaque individu a sa "
             "propre audience, comment décider ? C'est le pont vers "
             "[Tweety-9 (préférences)](../Tweety/Tweety-09-Preferences-Python.ipynb).\n")
    with tempfile.TemporaryDirectory() as td:
        repo = Path(td)
        src = f"{SERIE}/Serie-03b-Python.ipynb"
        new = f"{SERIE}/Serie-03b-Rust.ipynb"
        for rel in (src, new):
            _nb(repo / rel, [_md(ARG_BAR), _code("x = 1\n"), _md(prose)])
        inbound = nbci.plan_nav_link(repo / src, new)
        back = nbci.plan_back_link(repo, new, src)
        assert inbound["cells"] == [0] and back["cells"] == [0]
        nbci.apply_nav_link(inbound)
        nbci.apply_nav_link(back)
        for rel in (src, new):
            cells = json.loads((repo / rel).read_text(encoding="utf-8"))["cells"]
            assert "".join(cells[2]["source"]) == prose


def test_a_long_headed_nav_line_gets_a_sibling_line_not_a_tail():
    """Repo measure (22/11): the word bound alone dropped GameTheory-09c's
    « **Navigation** : [..] — engagement crédible · [..] » bar. A long line
    that opens on a nav label stays a bar; its twin goes on a sibling
    paragraph (same blockquote), never glued onto its last sentence."""
    import tempfile
    head = ("> **Carnet suivant** : [Serie-04-Python](Serie-04-Python.ipynb) — "
            "la même construction, appliquée cette fois aux préférences partielles.")
    with tempfile.TemporaryDirectory() as td:
        repo = Path(td)
        src = f"{SERIE}/Serie-03b-Python.ipynb"
        new = f"{SERIE}/Serie-03b-Rust.ipynb"
        _nb(repo / src, [_md("# T\n"), _md(head)])
        plan = nbci.plan_nav_link(repo / src, new)
        assert plan["how"] == "added-nav-sibling-line" and plan["cells"] == [1]
        nbci.apply_nav_link(plan)
        text = "".join(json.loads((repo / src).read_text(encoding="utf-8"))["cells"][1]["source"])
        assert text.startswith(head + "\n>\n> **")
        assert "→ [Serie-03b-Rust](Serie-03b-Rust.ipynb) — le même carnet, porté en Rust." in text
        assert not nbci.plan_nav_link(repo / src, new)["todo"]   # idempotent
    assert not nbci._is_prose_line("**Navigation** : [Version C#](a.ipynb) | "
                                   "[b](b.ipynb) — engagement crédible · [c](c.ipynb) — "
                                   "sécurité, patrouilles et défense en profondeur")
    assert nbci._is_prose_line("> **Acquis et parenté** : expérience B — suppose A, la "
                               "convention donnée de [x](x.ipynb) → dont le répertoire")


def test_back_link_skipped_when_the_twin_lives_elsewhere():
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        repo = Path(td)
        _nb(repo / "A/X-Python.ipynb", [_md("# T\n")])
        _nb(repo / "B/X-Rust.ipynb", [_md(ARG_BAR)])
        plan = nbci.plan_back_link(repo, "B/X-Rust.ipynb", "A/X-Python.ipynb")
        assert not plan["todo"] and "another folder" in plan["why"]
        assert not nbci.plan_back_link(repo, "B/Y-Rust.ipynb", "B/Y-Python.ipynb")["todo"]
        # a source name that does not resolve gets no (dead) link
        plan = nbci.plan_back_link(repo, "B/X-Rust.ipynb", "B/X-Python.ipynb")
        assert not plan["todo"] and "dead" in plan["why"]


# ------------------------------------------------------------- format detection

BS = chr(92)   # a literal backslash, spelled out: no escape-sequence ambiguity
LATEX_UP = BS + "uparrow"            # the LaTeX command, one backslash
JSON_UP = BS + BS + "uparrow"        # how json.dumps stores it


def test_latex_backslash_u_is_not_an_ascii_escape():
    """CoursIA#27900 (22/11): a LaTeX up-arrow in a markdown cell is an escaped
    backslash + 'uparrow' in the JSON text. The old substring test read it as
    an ensure_ascii file, the round-trip check refused, and the port PR
    shipped with no README row and no nav edge."""
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        path = Path(td) / "Serie-02-Python.ipynb"
        cells = [_md(NAV_BAR.replace("Serie-07", "Serie-02")),
                 _md("Croissance $f(n) " + LATEX_UP + "$ très rapide.\n"),
                 _code("x = 1\n"),
                 _md("## Navigation\n\n| [a](a.ipynb) |\n")]
        _nb(path, cells)
        raw = path.read_bytes().decode("utf-8")
        assert BS + "u" in raw and JSON_UP in raw   # the trap itself
        assert nbci.detect_nb_format(raw)["ensure_ascii"] is False
        action = nbci.plan_nav_link(path, "Serie-02-Rust.ipynb")
        nbci.apply_nav_link(action)                 # raised before the fix
        after = path.read_bytes().decode("utf-8")
        assert "Serie-02-Rust.ipynb" in after
        assert "très" in after and JSON_UP in after


def test_apply_nb_accepts_a_whitespace_only_difference(tmp_path):
    """CoursIA#28242 (23/11, fournée o15): a model-emitted ``"outputs": [\\n   ]``
    where the dumper writes ``[]`` carries the SAME parsed object, yet the old
    round-trip guard refused it — and the refusal cost the README row and the nav
    edge, i.e. the guards the integration exists to satisfy. A difference that
    survives whitespace stripping is real and keeps the refusal."""
    nb = {"cells": [_md("t\n"), _code("print(1)\n")], "metadata": {},
          "nbformat": 4, "nbformat_minor": 5}
    canonical = json.dumps(nb, ensure_ascii=False, indent=1)
    fmt = nbci.detect_nb_format(canonical)
    assert nbci.dump_nb(json.loads(canonical), fmt) == canonical

    loose = canonical.replace('"outputs": []', '"outputs": [\n   ]', 1)
    assert loose != canonical
    path = tmp_path / "T.ipynb"
    path.write_text(loose, encoding="utf-8")
    assert nbci.apply_nb(path, nb, fmt, loose) is True       # normalised, declared
    assert path.read_text(encoding="utf-8") == nbci.dump_nb(nb, fmt)

    # a divergence that survives whitespace stripping: a duplicated key is
    # canonicalised away by the dump, so the text is NOT the same object.
    dup = canonical.replace('"metadata": {}', '"metadata": {"a": 1, "a": 2}', 1)
    assert dup != canonical
    path.write_text(dup, encoding="utf-8")
    try:
        nbci.apply_nb(path, nb, fmt, dup)
    except ValueError:
        pass
    else:
        raise AssertionError("a divergence that survives stripping must still refuse")


def test_format_detection_round_trips_both_encodings():
    """Raw non-ASCII + control-char escapes (ANSI colours in outputs) is
    ensure_ascii=False; a pure-ASCII file with real backslash-u escapes is
    True. Both must reproduce their own bytes, which is what apply_nb checks."""
    code = _code("print('x')\n")
    code["outputs"] = [{"output_type": "stream", "name": "stdout",
                        "text": [chr(27) + "[31mrouge" + chr(27) + "[0m é\n"]}]
    nb = {"cells": [_md("Été $" + LATEX_UP + "$\n"), code], "metadata": {},
          "nbformat": 4, "nbformat_minor": 5}
    for ensure_ascii in (False, True):
        raw = json.dumps(nb, ensure_ascii=ensure_ascii, indent=1)
        fmt = nbci.detect_nb_format(raw)
        assert fmt["ensure_ascii"] is ensure_ascii
        assert nbci.dump_nb(json.loads(raw), fmt) == raw


# ------------------------------------------------------------- sync-main commit

README_REL = "MyIA.AI.Notebooks/Serie/README.md"


def _fake_integration(monkeypatch, wt: Path, write: bool = True):
    def fake_integrate(worktree, notebook, source_nb):
        touched = []
        if write:
            p = Path(worktree) / README_REL
            p.write_text(p.read_text(encoding="utf-8") + "| X-Rust |\n",
                         encoding="utf-8", newline="")
            touched = [README_REL]
        return {"notebook": "MyIA.AI.Notebooks/Serie/X-Rust.ipynb",
                "source_nb": "MyIA.AI.Notebooks/Serie/X-Python.ipynb",
                "readme": {"todo": write, "file": README_REL}, "touched": touched}
    monkeypatch.setattr(nbci, "integrate", fake_integrate)
    monkeypatch.setattr(nbci, "owned_files", lambda *a: [README_REL])
    monkeypatch.setattr(nbci, "replay_guards", lambda *a, **k: [])
    seen = {}

    def fake_reseal(worktree, *a, **k):
        seen["head_readme"] = subprocess.run(
            ["git", "-C", str(worktree), "show", f"HEAD:{README_REL}"],
            capture_output=True, text=True, encoding="utf-8").stdout
        return {"reseal": {"skipped": "fake"}}
    monkeypatch.setattr(nbci, "_reseal_after", fake_reseal)
    return seen


def _pr_branch_behind_main(td: Path, conflict: bool) -> Path:
    wt = _git_repo(td)
    (wt / README_REL).parent.mkdir(parents=True)
    (wt / README_REL).write_text("| base |\n", encoding="utf-8", newline="")
    _commit_all(wt)
    if conflict:
        (wt / README_REL).write_text("| base |\n| main row |\n", encoding="utf-8", newline="")
    else:
        (wt / "other.txt").write_text("main\n", encoding="utf-8")
    _commit_all(wt)
    subprocess.run(["git", "-C", str(wt), "update-ref", "refs/remotes/origin/main", "main"],
                   check=True, capture_output=True)
    subprocess.run(["git", "-C", str(wt), "checkout", "-q", "-b", "pr", "HEAD~1"],
                   check=True, capture_output=True)
    if conflict:
        (wt / README_REL).write_text("| base |\n| pr row |\n", encoding="utf-8", newline="")
    else:
        (wt / "nb.txt").write_text("pr\n", encoding="utf-8")
    _commit_all(wt)
    return wt


def _status(wt: Path) -> str:
    return subprocess.run(["git", "-C", str(wt), "status", "--porcelain"],
                          capture_output=True, text=True, encoding="utf-8", errors="replace").stdout


def _head_subject(wt: Path) -> str:
    return subprocess.run(["git", "-C", str(wt), "log", "-1", "--format=%s"],
                          capture_output=True, text=True, encoding="utf-8").stdout.strip()


def test_sync_main_clean_merge_commits_the_integration(tmp_path, monkeypatch):
    """CoursIA#27900: on a CLEAN merge the old `commit --no-edit` failed (no
    message to reuse), the integration stayed staged and the reseal read a HEAD
    without it. The integration must be at HEAD before the reseal runs."""
    wt = _pr_branch_behind_main(tmp_path, conflict=False)
    seen = _fake_integration(monkeypatch, wt)
    out = nbci.sync_main(wt, "MyIA.AI.Notebooks/Serie/X-Rust.ipynb",
                         "MyIA.AI.Notebooks/Serie/X-Python.ipynb", "lane:x")
    assert out["merge"]["merged"] and not out.get("commit_error")
    assert _status(wt) == ""
    assert _head_subject(wt).startswith("Chore(integration): ligne README pour X-Rust")
    assert "| X-Rust |" in seen["head_readme"]          # reseal saw it at HEAD
    assert (wt / "other.txt").exists()                  # main's change folded in


def test_sync_main_conflict_merge_concludes_with_the_integration(tmp_path, monkeypatch):
    wt = _pr_branch_behind_main(tmp_path, conflict=True)
    seen = _fake_integration(monkeypatch, wt)
    out = nbci.sync_main(wt, "MyIA.AI.Notebooks/Serie/X-Rust.ipynb",
                         "MyIA.AI.Notebooks/Serie/X-Python.ipynb", "lane:x")
    assert out["merge"].get("resolved_theirs") == [README_REL]
    assert _status(wt) == ""
    parents = subprocess.run(["git", "-C", str(wt), "log", "-1", "--format=%P"],
                             capture_output=True, text=True, encoding="utf-8", errors="replace").stdout.split()
    assert len(parents) == 2                            # the merge commit itself
    assert "| main row |" in seen["head_readme"] and "| X-Rust |" in seen["head_readme"]


def test_sync_main_up_to_date_nothing_to_write_commits_nothing(tmp_path, monkeypatch):
    wt = _pr_branch_behind_main(tmp_path, conflict=False)
    subprocess.run(["git", "-C", str(wt), "merge", "-q", "--no-edit", "origin/main"],
                   check=True, capture_output=True)
    before = _head_subject(wt)
    _fake_integration(monkeypatch, wt, write=False)
    out = nbci.sync_main(wt, "MyIA.AI.Notebooks/Serie/X-Rust.ipynb",
                         "MyIA.AI.Notebooks/Serie/X-Python.ipynb", "lane:x")
    assert out["merge"]["already_up_to_date"] and not out.get("commit_error")
    assert _head_subject(wt) == before and _status(wt) == ""


# ------------------------------------------- one attestation per PR (#27855)

_FAKE_TWIN_TOOL = '''import sys, pathlib
a = sys.argv[1:]
if "--check" in a:
    sys.exit(1)
by = a[a.index("--by") + 1]
d = pathlib.Path("scripts/notebook_tools/twin_pairs.d/demo-pair")
n = max(int(p.name[:4]) for p in d.glob("*.yaml")) + 1
lines = ["date: '2026-11-22'", "by: " + by, "python_sha: head", ""]
(d / f"{n:04d}-2026-11-22-{by.replace(':', '-')}.yaml").write_text(
    chr(10).join(lines), encoding="utf-8")
'''


def _attest(wt: Path, name: str, by: str):
    p = wt / "scripts/notebook_tools/twin_pairs.d/demo-pair" / name
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(f"date: '2026-11-21'\nby: {by}\npython_sha: x\n", encoding="utf-8")


def _branch_with_attestations(td: Path) -> Path:
    wt = _git_repo(td)
    tool = wt / "scripts/notebook_tools/check_twin_parity.py"
    tool.parent.mkdir(parents=True)
    tool.write_text(_FAKE_TWIN_TOOL, encoding="utf-8")
    _attest(wt, "0001-2026-11-12-codex-cloud-marathon2.yaml", "codex-cloud:marathon2")
    _commit_all(wt)
    subprocess.run(["git", "-C", str(wt), "update-ref", "refs/remotes/origin/main", "main"],
                   check=True, capture_output=True)
    subprocess.run(["git", "-C", str(wt), "checkout", "-q", "-b", "pr"],
                   check=True, capture_output=True)
    _attest(wt, "0002-2026-11-21-myia-ai-01-vllm.yaml", "myia-ai-01:vllm")   # 1st reseal
    _attest(wt, "0003-2026-11-21-myia-po-2028-claudish.yaml", "'myia-po-2028:claudish'")
    _commit_all(wt)
    return wt


def test_reseal_drops_the_branch_own_earlier_attestation(tmp_path):
    """CoursIA#27855: two integrations on one branch left 0005 (intermediate
    python_sha) and 0006 (head, colliding with #27311). After the second reseal
    only the attestation just written may remain among the lane's own
    branch-added ones; main's and another lane's are untouched."""
    wt = _branch_with_attestations(tmp_path)
    res = nbci.reseal_pair(wt, "Demo Pair", "myia-ai-01:vllm")
    d = "scripts/notebook_tools/twin_pairs.d/demo-pair/"
    assert res["ok"], res
    assert res["superseded"] == [d + "0002-2026-11-21-myia-ai-01-vllm.yaml"]
    names = sorted(p.name for p in (wt / d).glob("*.yaml"))
    assert names == ["0001-2026-11-12-codex-cloud-marathon2.yaml",
                     "0003-2026-11-21-myia-po-2028-claudish.yaml",
                     "0004-2026-11-22-myia-ai-01-vllm.yaml"]
    st = _status(wt)
    assert f"D  {d}0002-2026-11-21-myia-ai-01-vllm.yaml" in st   # staged for the commit


def test_reseal_keeps_everything_without_an_integration_ref(tmp_path):
    """No origin/main to diff against: nothing is judged superseded."""
    wt = _branch_with_attestations(tmp_path)
    subprocess.run(["git", "-C", str(wt), "update-ref", "-d", "refs/remotes/origin/main"],
                   check=True, capture_output=True)
    res = nbci.reseal_pair(wt, "Demo Pair", "myia-ai-01:vllm")
    assert res["ok"] and res["superseded"] == []
    assert len(list((wt / "scripts/notebook_tools/twin_pairs.d/demo-pair").glob("*.yaml"))) == 4


def test_the_seal_keeps_its_own_budget(monkeypatch, tmp_path):
    """The seal is not a guard: a guard that times out is unmeasured (never red),
    a seal that times out refuses the delivery the critic had approved -- 28/12,
    po-2025: four runs ended `pr-integration-red:rust-side` after a 900 s seal
    timeout on a loaded host. The seal gets RESEAL_TIMEOUT_S; the guard replay
    keeps GUARD_TIMEOUT_S."""
    seen: list[tuple] = []

    class _P:
        returncode = 0
        stdout = ""
        stderr = ""
        timed_out = False

    def fake(cmd, **kw):
        seen.append((tuple(cmd[:1]), kw.get("timeout")))
        return _P()

    monkeypatch.setattr(nbci, "run_guard_bounded", fake)
    wt = _branch_with_attestations(tmp_path)
    nbci.reseal_pair(wt, "Demo Pair", "myia-po-2025:roo-extensions")
    assert seen, seen
    assert all(timeout == nbci.RESEAL_TIMEOUT_S for _, timeout in seen), seen
    assert nbci.RESEAL_TIMEOUT_S > nbci.GUARD_TIMEOUT_S

    guards: list[tuple] = []
    monkeypatch.setattr(nbci, "run_guard_bounded",
                        lambda cmd, **kw: (guards.append(kw.get("timeout")), _P())[1])
    nbci.replay_guards(wt)
    assert guards, guards
    assert all(timeout == nbci.GUARD_TIMEOUT_S for timeout in guards), guards


def test_attestation_by_reads_plain_and_quoted():
    assert nbci._attestation_by("date: x\nby: myia-ai-01:vllm\n") == "myia-ai-01:vllm"
    assert nbci._attestation_by("by: 'myia-po-2028:claudish'\n") == "myia-po-2028:claudish"
    assert nbci._attestation_by("date: x\n") is None


# ---------------- twin-link form and red guards (24/11, po-2028 measure on CoursIA)
#
# Five first deliveries opened with « Garde `check-nav-chain` : exit 1 (ÉCHEC) »
# printed in their own PR body (#28199: 1 NEW finding, #28282/#28288/#28291/
# #28293: 14 each): the integration wrote the twin links as navigation edges in
# series nobody navigates. The organ's own source states the convention -- a twin
# parity link (`| ↔ Python | [Search-03c — LDS (Python)](..)`) « n'est pas une
# arete, volontairement » -- so the link takes that form there.

SOLO = "MyIA.AI.Notebooks/Serie"
TWIN, PORT = f"{SOLO}/Solo-01-Python.ipynb", f"{SOLO}/Solo-01-Rust.ipynb"


class _Proc:
    def __init__(self, stdout="", rc=0):
        self.stdout, self.returncode = stdout, rc


def _organ_answers(monkeypatch, report, port_tracked=True):
    """`subprocess.run` faked: the organ prints `report` (a dict, or raw text),
    `git ls-files` answers for the port. Returns the calls seen."""
    calls = []

    def fake_run(argv, **kw):
        if argv[0] == "git":
            calls.append(("git", argv[-1], kw["cwd"]))
            return _Proc(rc=0 if port_tracked else 1)
        calls.append(("organ", tuple(argv[1:]), kw["cwd"]))
        return _Proc(report if isinstance(report, str) else json.dumps(report))

    monkeypatch.setattr(nbci.subprocess, "run", fake_run)
    return calls


def _state(nb, reason):
    return {"series": SOLO, "notebooks": nb, "reason": reason}


def _report(*not_judged, series=(), wrapped=()):
    return {"total_findings": 0, "findings": [], "wrapped": list(wrapped),
            "not_judged": list(not_judged), "series": list(series), "scanned": 2122}


def test_series_state_is_read_from_the_twin_own_series(tmp_path, monkeypatch):
    organ = tmp_path / nbci.GUARDS[0][1][0]
    organ.parent.mkdir(parents=True)
    organ.write_text("", encoding="utf-8")
    calls = _organ_answers(monkeypatch, _report(
        {"series": "MyIA.AI.Notebooks/Ailleurs", "notebooks": 9,
         "reason": "no_internal_nav_edge"}, _state(3, "no_internal_nav_edge")))
    assert nbci.series_without_internal_edge(tmp_path, TWIN, PORT) is True
    assert calls == [("organ", (nbci.GUARDS[0][1][0], "--json", TWIN), str(tmp_path)),
                     ("git", PORT, str(tmp_path))]


def test_series_state_follows_the_organ_verdict(tmp_path, monkeypatch):
    organ = tmp_path / nbci.GUARDS[0][1][0]
    organ.parent.mkdir(parents=True)
    organ.write_text("", encoding="utf-8")
    ask = nbci.series_without_internal_edge
    # measured on main: InfoQuant has 2 notebooks; with the port, 3
    _organ_answers(monkeypatch, _report(_state(3, "no_internal_nav_edge")))
    assert ask(tmp_path, TWIN, PORT) is True
    # the ICT-15 ports: 14 notebooks on the former base, 13 orphan entries
    _organ_answers(monkeypatch, _report(_state(15, "no_internal_nav_edge")))
    assert ask(tmp_path, TWIN, PORT) is True
    # a lone pair becomes a wrapped chain under marked links (measured): marked stays
    _organ_answers(monkeypatch, _report(_state(2, "no_internal_nav_edge")))
    assert ask(tmp_path, TWIN, PORT) is False
    _organ_answers(monkeypatch, _report(_state(1, "series_single_notebook")))
    assert ask(tmp_path, TWIN, PORT) is False
    # the twin alone, the port not in the index yet: the organ does not count it
    _organ_answers(monkeypatch, _report(_state(1, "series_single_notebook")), port_tracked=False)
    assert ask(tmp_path, TWIN, PORT) is False
    # two notebooks and a port the organ cannot see: three in the PR
    _organ_answers(monkeypatch, _report(_state(2, "no_internal_nav_edge")), port_tracked=False)
    assert ask(tmp_path, TWIN, PORT) is True
    # a judged series, or a wrapped one: the marked edge is the convention
    _organ_answers(monkeypatch, _report(series=[{"series": SOLO, "notebooks": 4}]))
    assert ask(tmp_path, TWIN, PORT) is False
    _organ_answers(monkeypatch, _report(wrapped=[{"series": SOLO, "notebooks": 4}]))
    assert ask(tmp_path, TWIN, PORT) is False


def test_series_state_is_unmeasured_when_the_organ_cannot_answer(tmp_path, monkeypatch):
    organ = tmp_path / nbci.GUARDS[0][1][0]
    organ.parent.mkdir(parents=True)
    organ.write_text("", encoding="utf-8")
    ask = nbci.series_without_internal_edge
    _organ_answers(monkeypatch, "FAIL: 1 NEW finding(s) vs baseline")   # not JSON
    assert ask(tmp_path, TWIN, PORT) is None
    _organ_answers(monkeypatch, _report({"series": "MyIA.AI.Notebooks/Ailleurs",
                                         "notebooks": 3, "reason": "no_internal_nav_edge"}))
    assert ask(tmp_path, TWIN, PORT) is None          # silent on that series
    _organ_answers(monkeypatch, _report({"series": SOLO, "notebooks": "trois",
                                         "reason": "no_internal_nav_edge"}))
    assert ask(tmp_path, TWIN, PORT) is None          # count of an unknown shape

    def hangs(argv, **kw):
        raise nbci.subprocess.TimeoutExpired(argv, kw["timeout"])

    monkeypatch.setattr(nbci.subprocess, "run", hangs)
    assert ask(tmp_path, TWIN, PORT) is None
    organ.unlink()
    assert ask(tmp_path, TWIN, PORT) is None          # no organ in this worktree


def test_twin_link_form_names_the_series_state(tmp_path, monkeypatch):
    for answer, form in ((True, {"form": "marker-free", "series": "no_internal_nav_edge"}),
                         (False, {"form": "marked", "series": "judged"}),
                         (None, {"form": "marked", "series": "unmeasured"})):
        monkeypatch.setattr(nbci, "series_without_internal_edge",
                            lambda *a, _a=answer: _a)
        assert nbci.twin_link_form(tmp_path, TWIN, PORT) == form


def _series_repo(repo: Path, twin_cells) -> None:
    _nb(repo / TWIN, twin_cells)
    _nb(repo / PORT, [_md("# Solo 01\n\nIntro.\n"), _code("fn main() {}\n")])
    _readme(repo / f"{SOLO}/README.md", "| 01 | [Solo 01](Solo-01-Python.ipynb) | desc |\n")


def _cells(path: Path) -> list[dict]:
    return json.loads(path.read_text(encoding="utf-8"))["cells"]


def test_twin_links_carry_no_nav_marker_in_a_series_nobody_navigates(tmp_path, monkeypatch):
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        repo = Path(td)
        _series_repo(repo, [_md("## Navigation\n\n| ← | [Index](README.md) |"),
                            _md("# Solo 01\n\nIntro."), _code("x=1\n")])
        monkeypatch.setattr(nbci, "series_without_internal_edge", lambda *a: True)
        res = nbci.integrate(repo, PORT, TWIN)
        assert res["nav_form"] == {"form": "marker-free",
                                   "series": "no_internal_nav_edge"}
        assert res["nav"]["how"] == "added-marker-free-link"
        assert res["nav"]["cells"] == [1]          # the Navigation cell is no host
        assert res["touched"] == [TWIN, PORT, f"{SOLO}/README.md"]
        cells = _cells(repo / TWIN)
        assert "".join(cells[0]["source"]) == "## Navigation\n\n| ← | [Index](README.md) |"
        assert "".join(cells[1]["source"]) == ("**Jumeau Rust** : "
                                               "[jumeau Rust](Solo-01-Rust.ipynb)\n\n"
                                               "# Solo 01\n\nIntro.")
        assert cells[2] == _code("x=1\n")          # markdown only
        assert nbci._nav_edge_exists(cells, "Solo-01-Rust.ipynb") is False
        assert nbci._link_exists(cells, "Solo-01-Rust.ipynb") is True
        assert res["back"]["how"] == "added-marker-free-link"
        back = _cells(repo / PORT)
        assert "".join(back[0]["source"]).startswith(
            "**Jumeau Python** : [jumeau Python](Solo-01-Python.ipynb)\n\n")
        assert nbci._nav_edge_exists(back, "Solo-01-Python.ipynb") is False
        # idempotent, on a link marked or not
        snapshot = {p: p.read_bytes() for p in repo.rglob("*") if p.is_file()}
        again = nbci.integrate(repo, PORT, TWIN)
        assert again["touched"] == [] and again["nav"]["todo"] is False
        assert again["back"]["todo"] is False
        assert {p: p.read_bytes() for p in repo.rglob("*") if p.is_file()} == snapshot
        msg = nbci.integration_commit_message(res, "myia-po-2028:claudish")
        assert "ligne README + lien de jumeau + lien retour" in msg
        assert "arête nav" not in msg


def test_twin_links_stay_marked_when_the_series_is_judged_or_unmeasured(tmp_path, monkeypatch):
    import tempfile
    marked = ("**Navigation** : [jumeau Rust](Solo-01-Rust.ipynb)\n\n# Solo 01\n\nIntro.")
    for answer, series in ((False, "judged"), (None, "unmeasured")):
        with tempfile.TemporaryDirectory() as td:
            repo = Path(td)
            _series_repo(repo, [_md("# Solo 01\n\nIntro."), _code("x=1\n")])
            monkeypatch.setattr(nbci, "series_without_internal_edge",
                                lambda *a, _a=answer: _a)
            res = nbci.integrate(repo, PORT, TWIN)
            assert res["nav_form"] == {"form": "marked", "series": series}
            assert res["nav"]["how"] == "added-minimal-nav-bar"
            assert "".join(_cells(repo / TWIN)[0]["source"]) == marked
            assert nbci._nav_edge_exists(_cells(repo / TWIN), "Solo-01-Rust.ipynb")
            msg = nbci.integration_commit_message(res, "myia-po-2028:claudish")
            assert "arête nav" in msg and "lien de jumeau + " not in msg


def test_marker_free_link_uses_a_plain_twin_paragraph_and_skips_exercises(tmp_path):
    """Percolation-03 before #34129: its header has an arrow on an unrelated
    series link; only the unrecognised `Jumeau de ce carnet` paragraph could
    anchor the Rust twin. Without it the first eligible host was Exercise 1."""
    for line in ("Jumeau de ce carnet : [Version C#](Solo-01-CSharp.ipynb)",
                 "**Jumeau de ce carnet** : [Version C#](Solo-01-CSharp.ipynb)"):
        header = ("# Solo 01\n\n[← Série](../README.md) · Python\n\n"
                  + line + "\n\nIntroduction.\n")
        cells = [_md(header),
                 _md("### Exercice 1 — À vous\n\nTexte.\n"),
                 _md("## Références\n\n- [Suite](Solo-02-Python.ipynb)\n")]
        twin = _nb(tmp_path / "T.ipynb", cells)
        plan = nbci.plan_nav_link(twin, "Solo-01-Rust.ipynb", set(), marked=False)
        assert plan["how"] == "added-marker-free-link" and plan["cells"] == [0]
        assert plan["label"] == "Version Rust"
        assert "".join(plan["_nb"]["cells"][0]["source"]) == header.replace(
            "ipynb)\n\nIntroduction.",
            "ipynb)\n\n**Jumeau Rust** : [Version Rust](Solo-01-Rust.ipynb)\n\nIntroduction.")
        assert plan["_nb"]["cells"][1]["source"] == cells[1]["source"]
    # A hot header is still never edited; the link goes to the next normal host.
    cells = [dict(_md(header), id="intro"),
             _md("### Exercice 1\n\nTexte.\n"), _md("## Conclusion\n\nBilan.\n")]
    twin = _nb(tmp_path / "Hot.ipynb", cells)
    plan = nbci.plan_nav_link(twin, "Solo-01-Rust.ipynb", {"intro"}, marked=False)
    assert plan["how"] == "added-marker-free-link" and plan["cells"] == [2]
    assert plan["_nb"]["cells"][0]["source"] == cells[0]["source"]
    assert "".join(plan["_nb"]["cells"][2]["source"]).startswith(
        "**Jumeau Rust** : [Version Rust](Solo-01-Rust.ipynb)\n\n")


def test_a_real_bar_is_extended_beside_an_exercise_or_a_bibliography(tmp_path):
    """77 of the 1,330 Python notebooks (23/12) carry their bar in a cell that also
    holds an exercise or a bibliography. Judged on the cell, 16 of them lost it and
    got a second bar at the top of the notebook."""
    bar = "**Navigation** : [<< Précédent](Solo-00-Python.ipynb) | [Suivant >>](Solo-02-Python.ipynb)"
    for text in (
            # KNOTS-01: the last exercise, a break, the closing bar
            f"### Exercice 5 — Extraire\n\nConsigne.\n\n***\n{bar}\n",
            # Security-05: the bibliography, a break, the closing bar
            f"## 7. Références\n\n- Engels et al.\n\n---\n{bar}\n",
            # SIG-03: no break, the label itself leaves the section
            f"## Références\n\n- Engels et al.\n\n{bar}\n",
            # FT-00d: the bar first, the bibliography below
            f"# Solo 01\n\n{bar}\n\n## Références\n\n- Engels et al.\n"):
        twin = _nb(tmp_path / "B.ipynb", [_md("# Titre\n\nTexte.\n"), _md(text)])
        plan = nbci.plan_nav_link(twin, "Solo-01-Rust.ipynb")
        assert plan["how"] == "extended-nav-bar" and plan["cells"] == [1]
        assert "".join(plan["_nb"]["cells"][1]["source"]) == text.replace(
            bar, bar + " | [jumeau Rust](Solo-01-Rust.ipynb)")
    # Both copies of the bar are still extended.
    twin = _nb(tmp_path / "Two.ipynb", [
        _md(f"{bar}\n\n# Solo 01\n"), _md(f"## Références\n\n- Engels.\n\n***\n{bar}\n")])
    plan = nbci.plan_nav_link(twin, "Solo-01-Rust.ipynb")
    assert plan["how"] == "extended-nav-bar" and plan["cells"] == [0, 1]
    # An arrowed list item of the bibliography is no bar (Structures-02 cell 51).
    twin = _nb(tmp_path / "Ref.ipynb", [
        _md(f"{bar}\n\n# Solo 01\n"),
        _md("## Références\n\n- Carnet source → [Solo 00](Solo-00-Python.ipynb)\n")])
    plan = nbci.plan_nav_link(twin, "Solo-01-Rust.ipynb")
    assert plan["how"] == "extended-nav-bar" and plan["cells"] == [0]
    # « À retenir » then « Références » in one cell: the list of another cell wins.
    twin = _nb(tmp_path / "Mix.ipynb", [
        _md("# Solo 01\n\nTexte.\n"),
        _md("## Pour aller plus loin\n\n- [Suite](Solo-02-Python.ipynb)\n\n"
            "## Références\n\n- [Source](Solo-00-Python.ipynb)\n")])
    plan = nbci.plan_nav_link(twin, "Solo-01-Rust.ipynb")
    out = "".join(plan["_nb"]["cells"][1]["source"])
    assert plan["how"] == "added-nav-list-item" and plan["cells"] == [1]
    assert out.index("Solo-01-Rust.ipynb") < out.index("## Références")


def test_marker_free_link_goes_above_a_cell_only_outside_exercises_and_references(tmp_path):
    """GameTheory-04 cell 2 (bibliography) and SemanticKernel-14 cell 5 (exercise)."""
    for text in ("## Références\n\n- Nash (1950).\n", "### Exercice : à vous\n\nConsigne.\n"):
        twin = _nb(tmp_path / "F.ipynb", [_md(text), _md("## 1. Définition\n\nTexte.\n")])
        plan = nbci.plan_nav_link(twin, "Solo-01-Rust.ipynb", set(), marked=False)
        assert plan["how"] == "added-marker-free-link" and plan["cells"] == [1]


def test_twin_link_never_uses_an_exercise_and_references_are_last_resort(tmp_path):
    for marker in ("Exercices", "À vous", "Solution"):
        twin = _nb(tmp_path / f"{marker}.ipynb", [
            _md(f"### {marker} — consigne\n\nÀ compléter.\n"),
            _md("## Pour aller plus loin\n\n- [Suite](Solo-02-Python.ipynb)\n")])
        plan = nbci.plan_nav_link(twin, "Solo-01-Rust.ipynb")
        assert plan["how"] == "added-nav-list-item" and plan["cells"] == [1]

    references = ("## Références\n\n- [Précédent](Solo-00-Python.ipynb)\n")
    for cells, expected, how in (
            ([_md(references),
              _md("## Pour aller plus loin\n\n- [Suite](Solo-09-Python.ipynb)\n")],
             1, "added-nav-list-item"),
            ([_md("### Exercice 1\n\nTexte.\n"), _md(references)],
             1, "added-nav-list-item")):
        twin = _nb(tmp_path / "R.ipynb", cells)
        plan = nbci.plan_nav_link(twin, "Solo-01-Rust.ipynb")
        assert plan["how"] == how and plan["cells"] == [expected]
    # Reference-only notebook with no navigation marker: the final fallback.
    ref_only = _nb(tmp_path / "Ref.ipynb", [
        _md("## Bibliographie\n\n- [Ouvrage](Ouvrage.ipynb)\n")])
    plan = nbci.plan_nav_link(ref_only, "Solo-01-Rust.ipynb")
    assert plan["how"] == "added-nav-list-item" and plan["cells"] == [0]
    # ... unless a twin link is already present in that passage.
    duplicate = _nb(tmp_path / "Dup.ipynb", [
        _md("## Références\n\n**Jumeau Rust** : [jumeau Rust](Solo-01-Rust.ipynb)\n")])
    plan = nbci.plan_nav_link(duplicate, "Solo-01-Rust.ipynb")
    assert plan == {"todo": False, "why": "twin link already present"}


def test_marker_free_link_never_lands_in_a_hot_cell_or_a_navigation_context(tmp_path):
    twin = _nb(tmp_path / "T.ipynb", [
        _md("## Navigation\n\n| ← | [Index](README.md) |"),
        dict(_md("# Titre\n\nIntro."), id="hot"),
        _md("## Suite\n\nTexte."), _code("x=1\n")])
    plan = nbci.plan_nav_link(twin, "Solo-01-Rust.ipynb", {"hot"}, marked=False)
    assert plan["todo"] and plan["how"] == "added-marker-free-link"
    assert plan["cells"] == [2]
    assert "".join(plan["_nb"]["cells"][2]["source"]) == (
        "**Jumeau Rust** : [jumeau Rust](Solo-01-Rust.ipynb)\n\n## Suite\n\nTexte.")
    # a twin whose every markdown cell is a navigation context: the marked
    # shapes plan it and the replayed guard judges
    nav_only = _nb(tmp_path / "N.ipynb", [_md("## Navigation\n\n| ← | [Index](README.md) |"),
                                          _code("x=1\n")])
    plan = nbci.plan_nav_link(nav_only, "Solo-01-Rust.ipynb", set(), marked=False)
    assert plan["how"] == "appended-under-navigation-cell"
    # the port's own name carries a nav word: the organ reads that link as an
    # edge however it is written
    plan = nbci.plan_nav_link(twin, "Solo-01-Next-Rust.ipynb", {"hot"}, marked=False)
    assert plan["how"] != "added-marker-free-link"
    # a MARKED link already in place is the twin link too: nothing is written
    already = _nb(tmp_path / "A.ipynb", [
        _md("**Navigation** : [jumeau Rust](Solo-01-Rust.ipynb)\n\n# Titre\n")])
    plan = nbci.plan_nav_link(already, "Solo-01-Rust.ipynb", set(), marked=False)
    assert plan == {"todo": False, "why": "twin link already present"}


def test_marker_free_link_follows_the_line_that_names_another_twin(tmp_path):
    """23/12, CoursIA#33924: on top of the cell the link stood above the title, away from
    `**Jumeau C#** : […](…)`. It goes after that paragraph, in the same form."""
    stem_line = "**Jumeau C#** : [Solo-01-CSharp](Solo-01-CSharp.ipynb) — en C#.\n"
    for line, label in ((stem_line, "Solo-01-Rust"),
                        ("**Jumeau C#** : [jumeau C#](Solo-01-CSharp.ipynb)\nsans NumPy.\n",
                         "jumeau Rust"),
                        # another notebook's twin is no host
                        ("**Jumeau C#** : [Autre](Autre-CSharp.ipynb)\n", None)):
        twin = _nb(tmp_path / "T.ipynb", [_md("Avant-propos.\n"),
                                          _md("# Solo 01\n\n" + line + "\nIntro.\n")])
        plan = nbci.plan_nav_link(twin, "Solo-01-Rust.ipynb", set(), marked=False)
        assert plan["how"] == "added-marker-free-link"
        if label is None:
            assert plan["cells"] == [0]
            continue
        assert plan["cells"] == [1] and plan["label"] == label
        assert "".join(plan["_nb"]["cells"][1]["source"]) == (
            "# Solo 01\n\n" + line + f"\n**Jumeau Rust** : [{label}](Solo-01-Rust.ipynb)\n"
            + "\nIntro.\n")


def test_red_guards_counts_only_a_measured_rc():
    guards = [{"guard": "check-nav-chain", "cmd": "python …", "rc": 1, "tail": "FAIL: 1 NEW"},
              {"guard": "readme-notebook-coverage", "cmd": "python …", "rc": 0, "tail": ""},
              {"guard": "translation-drift", "cmd": "python …", "rc": None,
               "tail": "TimeoutExpired: …"}]
    assert nbci.red_guards(guards) == ["check-nav-chain"]
    assert nbci.red_guards([guards[1], guards[2]]) == []
    assert nbci.red_guards([{"guard": "x", "rc": 2}, {"guard": "y", "rc": "1"}]) == ["x"]
    assert nbci.red_guards(None) == [] and nbci.red_guards([]) == []


# ------------------------------------------------------------------ stable id

# A real git repo per test: the git-grep corpus is read out of the index, and
# "already on origin/main" is decided by `ls-tree` -- both need real commits.


def _organ(repo: Path) -> Path:
    """The repo's stable-id organ, vendored next to this test
    (`organ_fixtures/notebook_ids.py.fixture`): byte copy of CoursIA
    scripts/notebook_tools/notebook_ids.py at blob 7c8ca58374cc (15/12). The
    real organ, not a miniature: these tests pin the insertion the PR gate
    reads, and it depends on the standard library only. A data extension, not
    `.py`: it is another repository's file mirrored as test data, not harness
    code (the copy-provenance guard reads every `.py` of this tree). When
    CoursIA moves its organ, re-copy it -- a stale fixture pins an old
    contract."""
    organ = repo / "scripts" / "notebook_tools"
    organ.mkdir(parents=True)
    source = (Path(__file__).resolve().parent / "organ_fixtures"
              / "notebook_ids.py.fixture")
    organ.joinpath("notebook_ids.py").write_bytes(source.read_bytes())
    return organ / "notebook_ids.py"


def _mint_repo(tmp_path: Path) -> Path:
    """A git worktree standing in for the repo: the organ, origin/main pinned
    at an empty tree (nothing of the port is on main), and two notebooks -- a
    twin and the port the driver built from it."""
    repo = _git_repo(tmp_path)
    _organ(repo)
    _nb(repo / TWIN2, [_code("x=1\n")])
    _nb(repo / PORT2, [_code("let x = 1;\n")])
    _commit_all(repo)
    subprocess.run(["git", "-C", str(repo), "checkout", "-q", "-b", "pr"],
                   check=True, capture_output=True)
    empty = subprocess.run(["git", "-C", str(repo), "mktree"], check=True,
                           capture_output=True, text=True, encoding="utf-8",
                           errors="replace", input="").stdout.strip()
    subprocess.run(["git", "-C", str(repo), "update-ref",
                    "refs/remotes/origin/main", empty], check=True,
                   capture_output=True)
    return repo


TWIN2 = "MyIA.AI.Notebooks/Serie/Serie-02-Python.ipynb"
PORT2 = "MyIA.AI.Notebooks/Serie/Serie-02-Rust.ipynb"


def _carried_id(repo: Path, rel: str) -> str | None:
    return json.loads((repo / rel).read_text(encoding="utf-8"))["metadata"] \
        .get("coursia", {}).get("id")


def _tree(repo: Path) -> dict:
    """Every file of the worktree outside `.git`."""
    return {p.relative_to(repo).as_posix(): p.read_bytes()
            for p in repo.rglob("*") if p.is_file() and ".git" not in p.parts}


def test_mint_stable_id_mints_a_new_notebook(tmp_path):
    repo = _mint_repo(tmp_path)
    res = nbci.mint_stable_id(repo, PORT2)
    assert res["todo"] is True and re.fullmatch(r"nb-[0-9a-f]{10}", res["id"])
    assert _carried_id(repo, PORT2) == res["id"]
    # the mint is a text-level insertion: the twin's bytes are untouched
    assert _carried_id(repo, TWIN2) is None


def test_mint_stable_id_is_a_noop_where_an_id_is_carried(tmp_path):
    repo = _mint_repo(tmp_path)
    first = nbci.mint_stable_id(repo, PORT2)
    snapshot = (repo / PORT2).read_bytes()
    second = nbci.mint_stable_id(repo, PORT2)
    assert first["todo"] is True
    assert second["todo"] is False and second["why"] == "id already carried"
    assert (repo / PORT2).read_bytes() == snapshot
    # the same id, not a new one
    assert _carried_id(repo, PORT2) == first["id"]


def test_mint_stable_id_is_a_noop_without_the_organ(tmp_path):
    repo = _git_repo(tmp_path)
    _nb(repo / PORT2, [_code("let x = 1;\n")])
    assert nbci.mint_stable_id(repo, PORT2) == {"todo": False, "why": "organ absent"}
    assert json.loads((repo / PORT2).read_text(encoding="utf-8"))["metadata"] == {}


def test_mint_stable_id_is_a_noop_on_a_notebook_of_main(tmp_path):
    repo = _mint_repo(tmp_path)
    subprocess.run(["git", "-C", str(repo), "update-ref",
                    "refs/remotes/origin/main", "HEAD"], check=True,
                   capture_output=True)
    res = nbci.mint_stable_id(repo, PORT2)
    assert res == {"todo": False, "why": "notebook already on origin/main"}
    assert _carried_id(repo, PORT2) is None


def test_mint_stable_id_plans_without_writing(tmp_path):
    repo = _mint_repo(tmp_path)
    snapshot = (repo / PORT2).read_bytes()
    res = nbci.mint_stable_id(repo, PORT2, apply=False)
    assert res == {"todo": True}
    assert (repo / PORT2).read_bytes() == snapshot


def test_mint_stable_id_integrated_and_idempotent(tmp_path):
    """The full pass: the new notebook leaves integrate() carrying the id and
    is listed in `touched` (the gate reads the PR content, not the disk), and
    a second integration writes nothing. Measured 15/12 on CoursIA: six port
    PRs of one wave blocked by Notebook-ids gate, the ids minted by hand."""
    repo = _mint_repo(tmp_path)
    _readme(repo / "MyIA.AI.Notebooks/Serie/README.md",
            "| 02 | [Titre](Serie-02-Python.ipynb) · "
            "[jumeau C#](Serie-02-CSharp.ipynb) | desc |\n")
    bar = NAV_BAR.replace("Serie-07", "Serie-02")
    _nb(repo / TWIN2, [_md(bar), _code("x=1\n")])
    _nb(repo / PORT2, [_md(bar), _code("let x = 1;\n")])  # the driver copies cell 0
    first = nbci.integrate(repo, PORT2, TWIN2)
    assert first["stable_id"]["todo"] is True
    assert _carried_id(repo, PORT2) == first["stable_id"]["id"]
    assert PORT2 in first["touched"]
    # written AFTER the back link, which re-serialises the notebook: the id
    # survived it, and the link is still there
    assert first["back"]["todo"] is True
    snapshot = _tree(repo)
    second = nbci.integrate(repo, PORT2, TWIN2)
    assert second["touched"] == [] and second["stable_id"]["todo"] is False
    assert _tree(repo) == snapshot
    msg = nbci.integration_commit_message(first, "myia-ai-01:vllm")
    assert "lien retour + identifiant stable" in msg
    assert f"`{first['stable_id']['id']}`" in msg
    assert "identifiant stable" not in nbci.integration_commit_message(
        second, "myia-ai-01:vllm")


def test_plan_only_reports_the_mint_without_writing(tmp_path):
    repo = _mint_repo(tmp_path)
    snapshot = _tree(repo)
    res = nbci.plan_only(repo, PORT2, TWIN2)
    assert res["stable_id"] == {"todo": True} and res["todo"] is True
    assert _tree(repo) == snapshot


def test_mint_stable_id_refuses_a_worn_id(tmp_path, monkeypatch):
    """Uniqueness is checked against the worktree corpus, not the organ's
    rejeu alone: a candidate another notebook already carries is redrawn."""
    repo = _mint_repo(tmp_path)
    organ = nbci._ids_organ(repo)
    assert organ is not None
    # the twin wears a stable id; the draw proposes it first
    organ.mint_into_file(repo / TWIN2, "nb-aaaaaaaaaa")
    calls = iter(["nb-aaaaaaaaaa", "nb-bbbbbbbbbb"])
    # `_ids_organ` loads the organ from the tree on each call: patch that seam
    # (the real loader, with the draw stubbed), not an instance it reloads.
    monkeypatch.setattr(organ, "generate_id", lambda existing: next(calls))
    monkeypatch.setattr(nbci, "_ids_organ", lambda wt: organ)
    res = nbci.mint_stable_id(repo, PORT2)
    assert res["id"] == "nb-bbbbbbbbbb"
    assert _carried_id(repo, TWIN2) == "nb-aaaaaaaaaa"

