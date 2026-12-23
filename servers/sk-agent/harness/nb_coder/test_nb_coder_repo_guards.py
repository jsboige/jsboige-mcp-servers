# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Copied verbatim from jsboige/vllm @ 7a09e1caec22441d9402ab25a222206c8905bfe1
# original path: myia_vllm/scripts/adoption/nb_coder/test_nb_coder_repo_guards.py
# Source of truth is THIS tree since the 22/11 cutover (#4781): fix bugs here. The
# jsboige/vllm copy is frozen at the SHA above: never re-copy it over this tree.
# -----------------------------------------------------------------------------
"""Regression pins for the stage-3 repo guards and the twin-comment injection (21/11).

The first three Swift Rust ports (CoursIA#27803/#27804/#27805) all came back
CHANGES_REQUESTED on defects the repo's CI names and the harness never looked at:
links to `-Rust` neighbours that do not exist, long code cells with no comment (the
twin's comments lost in the port), and prose counts copied verbatim from the twin.
These tests pin the harness side: the creation prompt carries the twin's code comments
and the delivery rules, and stage 3 replays the three guards in creation mode, each
failing cell becoming a finding for the constructive loop.

Skipped when `mcp` is not importable (the driver imports the MCP client at load).
"""
import importlib.util
import json
import sys
from pathlib import Path

import pytest

pytest.importorskip("mcp")

_DRV = Path(__file__).resolve().parent / "nb_coder_driver.py"
_spec = importlib.util.spec_from_file_location("nbcd_repo_guards", _DRV)
nbcd = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(nbcd)


def _nb(path: Path, cells: list) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"cells": cells, "metadata": {}, "nbformat": 4,
                                "nbformat_minor": 5}), encoding="utf-8")
    return path


def _md(src: str) -> dict:
    return {"cell_type": "markdown", "source": src, "metadata": {}}


def _code(src: str, outputs: list | None = None) -> dict:
    return {"cell_type": "code", "source": src, "outputs": outputs or [], "metadata": {},
            "execution_count": 1}


def _stdout(text: str) -> list:
    return [{"output_type": "stream", "name": "stdout", "text": [text]}]


def _tool(repo: Path, name: str, body: str) -> None:
    d = repo / "scripts" / "notebook_tools"
    d.mkdir(parents=True, exist_ok=True)
    (d / name).write_text(body, encoding="utf-8")


# ------------------------------------------------------------------ twin comments

def test_twin_comments_python_skips_strings_and_shebang():
    src = ('#!/usr/bin/env python\n'
           '# Terrain pondéré : chaque case a un coût\n'
           'x = "# pas un commentaire"\n'
           'y = 1  # f(n) = g(n) + W*h(n)\n')
    assert nbcd.twin_code_comments(src) == ["Terrain pondéré : chaque case a un coût",
                                            "f(n) = g(n) + W*h(n)"]


def test_twin_comments_csharp_fallback():
    src = "// reconstruire le chemin\nvar p = new List<int>();\n  // borne W\n"
    assert nbcd.twin_code_comments(src) == ["reconstruire le chemin", "borne W"]


def test_twin_comments_capped():
    src = "\n".join(f"# commentaire numéro {i:03d}" for i in range(200))
    out = nbcd.twin_code_comments(src, cap=100)
    assert out[-1].startswith("[…") and len(out) < 20


def test_creation_prompt_carries_twin_comments_and_rules():
    twin = [_md("# Titre\n\nUne solution compacte."),
            _code("# Terrain pondéré : chaque case a un coût\ngrid = []\n")]
    seg = [{"idx": 0, "cell_type": "markdown", "role": "titre"},
           {"idx": 1, "cell_type": "code", "role": "grille"}]
    p = nbcd.creation_json_prompt(seg, 2, src_cells=twin)
    assert "COMMENTAIRES DE LECTURE DU JUMEAU" in p
    assert "Terrain pondéré : chaque case a un coût" in p
    assert "Ne translittère JAMAIS" in p and "retire la mesure" in p
    assert "code .NET" not in p


def test_creation_prompt_without_code_comments_has_no_comment_block():
    twin = [_md("# Titre"), _code("grid = []\n")]
    seg = [{"idx": 1, "cell_type": "code", "role": "grille"}]
    assert "COMMENTAIRES DE LECTURE DU JUMEAU" not in nbcd.creation_json_prompt(
        seg, 2, src_cells=twin)


# ------------------------------------------------------------------ dead links

def test_dead_links_flags_only_absent_relative_targets(tmp_path):
    repo = tmp_path / "repo"
    rel = "MyIA.AI.Notebooks/Sudoku/Sudoku-07-Norvig-Rust.ipynb"
    folder = repo / "MyIA.AI.Notebooks" / "Sudoku"
    folder.mkdir(parents=True)
    (folder / "Sudoku-06-AIMA-CSP-Python.ipynb").write_text("{}", encoding="utf-8")
    (folder / "Sudoku 09.ipynb").write_text("{}", encoding="utf-8")
    cells = [
        _md("[prev](Sudoku-06-AIMA-CSP-Rust.ipynb) | [ok](Sudoku-06-AIMA-CSP-Python.ipynb)"),
        _md("[web](https://example.org/x) [ancre](#plan) [moi](Sudoku-07-Norvig-Rust.ipynb)"
            " [espace](Sudoku%2009.ipynb#top)"),
        _md('<a href="Sudoku-08-HumanStrategies-Rust.ipynb">suivant</a>'),
        _code("// [faux](absent.ipynb) dans du code : non jugé"),
    ]
    hits = nbcd.dead_link_hits(cells, repo, rel)
    assert [(h["cell"], h["target"]) for h in hits] == [
        (0, "Sudoku-06-AIMA-CSP-Rust.ipynb"), (2, "Sudoku-08-HumanStrategies-Rust.ipynb")]


def _lean19(tmp_path):
    """The CoursIA#27932 layout: four Lean-19 Python twins, the Rust port being built."""
    repo = tmp_path / "repo"
    folder = repo / "MyIA.AI.Notebooks" / "SymbolicAI" / "Lean"
    folder.mkdir(parents=True)
    for n in ("Lean-19-Detection-MIMO-Index-Python", "Lean-19b-Borne-Chernoff-Python",
              "Lean-19c-Borne-Bernstein-Python", "Lean-19d-Inference-Bayesian-Beta-Binomial-Python"):
        (folder / f"{n}.ipynb").write_text("{}", encoding="utf-8")
    (folder / "README.md").write_text("x", encoding="utf-8")
    src = _nb(tmp_path / "src.ipynb", [_md(
        "**Navigation** : [<< Lean-19 Hoeffding](Lean-19-Detection-MIMO-Index-Python.ipynb) · "
        "[Lean-19b Chernoff](Lean-19b-Borne-Chernoff-Python.ipynb) · "
        "[Lean-19d Bayésien](Lean-19d-Inference-Bayesian-Beta-Binomial-Python.ipynb) · "
        "[Sommaire série](README.md)")])
    return repo, "MyIA.AI.Notebooks/SymbolicAI/Lean/Lean-19c-Borne-Bernstein-Rust.ipynb", src


def test_resolve_dead_links_rewrites_onto_the_twins_existing_target(tmp_path):
    """22/11 CoursIA#27932: labels changed, file names rebuilt from them — both dead links
    land on the one twin target sharing their series id; live links stay byte-identical."""
    repo, rel, src = _lean19(tmp_path)
    built = _nb(tmp_path / "built.ipynb", [
        _md("**Navigation** : [Index](README.md) · [Lean-19](Lean-19-Borne-Hoeffding-Python.ipynb) · "
            "[Lean-19b](Lean-19b-Borne-Chernoff-Python.ipynb) · "
            "[Python](Lean-19c-Borne-Bernstein-Python.ipynb) · "
            "[Lean-19d](Lean-19d-Borne-Bennett-Python.ipynb)\nsuite"),
        _code("// [faux](absent.ipynb) dans du code : non touché")])
    out = nbcd.resolve_dead_links(built, src, repo, rel)
    assert out["ok"] and [(f["from"], f["to"]) for f in out["fixed"]] == [
        ("Lean-19-Borne-Hoeffding-Python.ipynb", "Lean-19-Detection-MIMO-Index-Python.ipynb"),
        ("Lean-19d-Borne-Bennett-Python.ipynb", "Lean-19d-Inference-Bayesian-Beta-Binomial-Python.ipynb")]
    cells = json.loads(built.read_text(encoding="utf-8"))["cells"]
    assert isinstance(cells[0]["source"], list)  # list-of-lines kept (CoursIA convention)
    assert "".join(cells[0]["source"]) == (
        "**Navigation** : [Index](README.md) · [Lean-19](Lean-19-Detection-MIMO-Index-Python.ipynb) · "
        "[Lean-19b](Lean-19b-Borne-Chernoff-Python.ipynb) · "
        "[Python](Lean-19c-Borne-Bernstein-Python.ipynb) · "
        "[Lean-19d](Lean-19d-Inference-Bayesian-Beta-Binomial-Python.ipynb)\nsuite")
    assert cells[1]["source"] == "// [faux](absent.ipynb) dans du code : non touché"
    assert nbcd.dead_link_hits(cells, repo, rel) == []


def test_resolve_dead_links_label_match_wins_and_ambiguity_is_left_to_the_gate(tmp_path):
    repo, rel, _ = _lean19(tmp_path)
    folder = repo / "MyIA.AI.Notebooks" / "SymbolicAI" / "Lean"
    (folder / "Lean-19-Autre-Python.ipynb").write_text("{}", encoding="utf-8")
    src = _nb(tmp_path / "src2.ipynb", [_md(
        "[Hoeffding](Lean-19-Detection-MIMO-Index-Python.ipynb) [autre](Lean-19-Autre-Python.ipynb) "
        "[Bennett](Lean-19d-Inference-Bayesian-Beta-Binomial-Python.ipynb)")])
    built = _nb(tmp_path / "built2.ipynb", [_md(
        "[Hoeffding](Lean-19-X-Python.ipynb) [suite](Lean-19-Y-Python.ipynb) "
        "[Sans série](Introuvable.ipynb) [Rust](Lean-19d-Borne-Bennett-Rust.ipynb)")])
    out = nbcd.resolve_dead_links(built, src, repo, rel)
    # same label → its target; two twin targets share `Lean-19` → no guess; no series id → no
    # guess; `Lean-19d` has ONE twin target (the Python twin), the advice the gate itself gives
    assert [(f["from"], f["to"]) for f in out["fixed"]] == [
        ("Lean-19-X-Python.ipynb", "Lean-19-Detection-MIMO-Index-Python.ipynb"),
        ("Lean-19d-Borne-Bennett-Rust.ipynb", "Lean-19d-Inference-Bayesian-Beta-Binomial-Python.ipynb")]
    left = nbcd.dead_link_hits(json.loads(built.read_text(encoding="utf-8"))["cells"], repo, rel)
    assert [h["target"] for h in left] == ["Lean-19-Y-Python.ipynb", "Introuvable.ipynb"]


def test_resolve_dead_links_without_dead_links_leaves_the_file_untouched(tmp_path):
    repo, rel, src = _lean19(tmp_path)
    built = _nb(tmp_path / "built3.ipynb", [_md("[Python](Lean-19c-Borne-Bernstein-Python.ipynb)")])
    before = built.read_bytes()
    assert nbcd.resolve_dead_links(built, src, repo, rel) == {"ok": True, "fixed": []}
    assert built.read_bytes() == before


# ------------------------------------------------------------------ uncommented code

_UC_FAKE = r'''
import json, sys
args = sys.argv[1:]
nb = json.load(open(args[args.index("--file") + 1], encoding="utf-8"))
cells = [{"cell": i, "code_lines": len(c["source"].splitlines()), "comments": 0}
         for i, c in enumerate(nb["cells"])
         if c["cell_type"] == "code" and len(c["source"].splitlines()) >= 8
         and "//" not in c["source"]]
rows = [{"path": "x", "cells": cells}] if cells else []
print(json.dumps({"rows": rows}))
sys.exit(1 if rows else 0)
'''


def test_uncommented_code_gate_maps_cells(tmp_path):
    repo = tmp_path / "repo"
    _tool(repo, "check_uncommented_code.py", _UC_FAKE)
    built = _nb(tmp_path / "b.ipynb", [_md("t"), _code("let a = 1;\n" * 9),
                                       _code("// commenté\n" + "let b = 2;\n" * 9)])
    g = nbcd.uncommented_code_gate(repo, built)
    assert g["ok"] is False and g["detail"]["measured"] is True
    assert g["detail"]["cells"] == [1]
    assert "9 lignes de code" in g["detail"]["findings"][0]["text"]


def test_uncommented_code_gate_absent_tool_is_declared_not_failed(tmp_path):
    built = _nb(tmp_path / "b.ipynb", [_code("x\n" * 9)])
    g = nbcd.uncommented_code_gate(tmp_path / "repo", built)
    assert g["ok"] is True and g["detail"]["measured"] is False


def test_uncommented_code_gate_tool_crash_is_declared(tmp_path):
    repo = tmp_path / "repo"
    _tool(repo, "check_uncommented_code.py", "import sys\nsys.exit(3)\n")
    g = nbcd.uncommented_code_gate(repo, _nb(tmp_path / "b.ipynb", [_code("x")]))
    assert g["ok"] is True and g["detail"]["measured"] is False and g["detail"]["rc"] == 3


# ------------------------------------------------------------------ prose counts

_PQC_FAKE = r'''
import sys
print("[REFUS] 3 compteur(s) quantitatif(s) en prose, 1 fichier(s) :\n")
print("  MyIA.AI.Notebooks/Sudoku/S-Rust.ipynb  (3)  9 lignes, ~80 lignes")
print("\nSupprimer la mesure, garder le predicat.")
print("\n[ALLOWLIST] 1 exemption(s) motivee(s) de la classe artifact, 2 compteur(s) couvert(s) :")
print("  Other/README.md  (2)  ^pattern$")
sys.exit(1)
'''


def test_prose_counts_gate_locates_snippets(tmp_path):
    repo = tmp_path / "repo"
    _tool(repo, "check_prose_quantitative_claims.py", _PQC_FAKE)
    rel = "MyIA.AI.Notebooks/Sudoku/S-Rust.ipynb"
    built = _nb(tmp_path / "b.ipynb", [_md("Une solution (~80 lignes)."), _code("x"),
                                       _md("Le cœur tient en 9 lignes.")])
    g = nbcd.prose_counts_gate(repo, rel, built, tmp_path / "out")
    assert g["ok"] is False
    texts = [f["text"] for f in g["detail"]["findings"]]
    assert texts == ["compteur « 9 lignes » (cellule 2)", "compteur « ~80 lignes » (cellule 0)"]
    assert "^pattern$" not in json.dumps(g)
    assert list((tmp_path / "out").iterdir()) == []      # temporary tree cleaned


_PQC_TREE = r'''
import sys
from pathlib import Path
root = Path(sys.argv[sys.argv.index("--root") + 1])
hits = sorted(p.name for p in root.rglob("*.ipynb"))
print("[OK]" if not hits else "\n".join(f"  {h}  (1)  {h}-count" for h in hits))
sys.exit(1 if hits else 0)
'''


def test_prose_counts_gate_judges_only_this_notebook(tmp_path):
    # measured 21/11 on the three real ports: a scratch tree shared across calls made the
    # second notebook inherit the first one's counts
    repo = tmp_path / "repo"
    _tool(repo, "check_prose_quantitative_claims.py", _PQC_TREE)
    out = tmp_path / "out"
    nbcd.prose_counts_gate(repo, "a/first.ipynb", _nb(tmp_path / "1.ipynb", [_md("x")]), out)
    g = nbcd.prose_counts_gate(repo, "b/second.ipynb", _nb(tmp_path / "2.ipynb", [_md("y")]),
                               out)
    assert [f["text"] for f in g["detail"]["findings"]] == ["compteur « second.ipynb-count »"]


def test_prose_counts_gate_clean(tmp_path):
    repo = tmp_path / "repo"
    _tool(repo, "check_prose_quantitative_claims.py",
          'print("[OK] aucun compteur quantitatif en prose.")\n')
    g = nbcd.prose_counts_gate(repo, "a/b.ipynb", _nb(tmp_path / "b.ipynb", [_md("ok")]),
                               tmp_path / "out")
    assert g == {"gate": "prose-counts", "ok": True, "detail": {"measured": True}}


# 26/11, batch o40 (#28644, #28645): the real checker's exemption audit prints a rationale
# holding U+2192. Under the Windows default code page print() raised UnicodeEncodeError,
# the process exited 1 with its stdout cut inside [ALLOWLIST], and two notebooks that held
# no count were rejected on the tail of that report (two revision rounds each, the second
# one lost its bibliography). The fake below reproduces it on any platform.

_PQC_REPORT_CRASH = r'''
import sys
if not sys.flags.utf8_mode:
    sys.stdout.reconfigure(encoding="cp1252")       # the console encoding of the seat
print("[OK] aucun compteur quantitatif en prose.")
print("")
print("[ALLOWLIST] 2 exemption(s) motivee(s) de la classe artifact, 2 compteur(s) couvert(s) :")
print("    pourquoi : la mesure est historique (audit c.1252 → CSV).")
print("  B/README.md  (1)  24 cellules")
'''


def test_prose_counts_guard_runs_in_utf8_mode(tmp_path, monkeypatch):
    repo = tmp_path / "repo"
    _tool(repo, "check_prose_quantitative_claims.py", _PQC_REPORT_CRASH)
    for name in ("PYTHONUTF8", "PYTHONIOENCODING"):
        monkeypatch.delenv(name, raising=False)      # the seat of the incident: neither set
    g = nbcd.prose_counts_gate(repo, "a/b.ipynb", _nb(tmp_path / "b.ipynb", [_md("ok")]),
                               tmp_path / "out")
    assert g == {"gate": "prose-counts", "ok": True, "detail": {"measured": True}}


_PQC_UNSITED = r'''
import sys
print("[OK] aucun compteur quantitatif en prose.")
print("")
print("[ALLOWLIST] 1 exemption(s) motivee(s) de la classe artifact, 1 compteur(s) couvert(s) :")
print("  Other/README.md  (1)  40 lignes")
sys.stderr.write("Traceback (most recent call last):\nUnicodeEncodeError: 'charmap' codec\n")
sys.exit(1)
'''


def test_prose_counts_gate_rc1_without_a_row_is_declared_not_rejected(tmp_path):
    # rc 1 names a counter only through its rows. No row before [ALLOWLIST] = the
    # instrument failed, and a finding the reviser cannot locate only burns rounds.
    repo = tmp_path / "repo"
    _tool(repo, "check_prose_quantitative_claims.py", _PQC_UNSITED)
    g = nbcd.prose_counts_gate(repo, "a/b.ipynb", _nb(tmp_path / "b.ipynb", [_md("ok")]),
                               tmp_path / "out")
    assert g["gate"] == "prose-counts" and g["ok"] is True
    assert g["detail"]["measured"] is False and g["detail"]["rc"] == 1
    assert g["detail"]["refus_header"] is False
    assert "UnicodeEncodeError" in g["detail"]["error"]


def test_prose_counts_gate_refus_header_without_a_row_is_declared(tmp_path):
    # a [REFUS] header whose rows the driver cannot read is a format that moved: declared
    # with the header named, never passed off as measured and never turned into a finding
    repo = tmp_path / "repo"
    _tool(repo, "check_prose_quantitative_claims.py",
          'import sys\nprint("[REFUS] 2 compteur(s) quantitatif(s) en prose, 1 fichier(s) :")\n'
          'print("  elsewhere:12  2 mesures")\nsys.exit(1)\n')
    g = nbcd.prose_counts_gate(repo, "a/b.ipynb", _nb(tmp_path / "b.ipynb", [_md("ok")]),
                               tmp_path / "out")
    assert g["ok"] is True and g["detail"]["measured"] is False
    assert g["detail"]["refus_header"] is True and g["detail"]["rc"] == 1


# ------------------------------------------------------------------ wiring

def test_run_gates_adds_repo_guards_in_create_mode_only(tmp_path):
    repo = tmp_path / "repo"
    _tool(repo, "check_uncommented_code.py", _UC_FAKE)
    _tool(repo, "check_prose_quantitative_claims.py", 'print("[OK]")\n')
    src = _nb(tmp_path / "src.ipynb", [_md("# T")])
    built = _nb(tmp_path / "built.ipynb", [_md("# T [x](absent.ipynb)")])
    names = {g["gate"] for g in nbcd.run_gates(src, built, create_mode=True, repo=repo,
                                               rel="d/n.ipynb", scratch=tmp_path / "o")}
    assert {"dead-links", "uncommented-code", "prose-counts"} <= names
    names = {g["gate"] for g in nbcd.run_gates(src, built, create_mode=False, repo=repo,
                                               rel="d/n.ipynb", scratch=tmp_path / "o")}
    assert not names & {"dead-links", "uncommented-code", "prose-counts"}


def test_gate_repair_findings_one_per_entry():
    rec = {"gates": [
        {"gate": "dead-links", "ok": False,
         "detail": {"cells": [0, 2], "findings": [
             {"cell": 0, "text": "cellule 0 : lien vers `a-Rust.ipynb`, absent du dépôt"},
             {"cell": 2, "text": "cellule 2 : lien vers `b-Rust.ipynb`, absent du dépôt"}]}},
        {"gate": "machine-path", "ok": False, "detail": {"cells": [4]}},
        {"gate": "prose-counts", "ok": True, "detail": {"measured": True}},
    ]}
    out = nbcd.gate_repair_findings(rec)
    assert [f["cell"] for f in out] == [0, 2, 4]
    assert "translittère" in out[0]["detail"] and "a-Rust.ipynb" in out[0]["detail"]


def test_prose_counts_repair_keeps_a_data_count_and_renames_its_noun():
    # CoursIA#27929 (22/11): « 10 cellules sur 24 » counted the cases of a matrix; with only
    # "drop the measure" to go on, three revisions kept the number and the grain failed.
    rec = {"gates": [{"gate": "prose-counts", "ok": False, "detail": {"measured": True,
            "cells": [3], "findings": [{"cell": 3, "text": "compteur « 10 cellules » (cellule 3)"}]}}]}
    fix, = nbcd.gate_repair_findings(rec)
    assert fix["cell"] == 3 and "10 cellules" in fix["detail"]
    assert "retire la mesure" in fix["detail"]                 # artifact/duration case kept
    assert "« 10 cases sur 24 »" in fix["detail"]               # data case: rename the noun
    p = nbcd.creation_json_prompt([{"idx": 0, "cell_type": "markdown", "role": "t"}], 1,
                                  src_cells=[_md("# T")])
    assert "« 10 cases sur 24 »" in p and "DONNÉES du calcul" in p


# ------------------------------------------------------------------ prose anchored on outputs

# Fake claims organ: one finding per « NUM ms » in a markdown cell, carrying the cell's
# text as context (the real organ excerpts the sentence) — enough to pin the delta rule.
_ANCHOR_FAKE = r'''import json, re, sys
nb = json.load(open(sys.argv[-1], encoding="utf-8"))
out = []
for i, c in enumerate(nb["cells"]):
    if c["cell_type"] != "markdown":
        continue
    for m in re.finditer(r"(\d+,\d+) ms", c["source"]):
        out.append({"markdown_cell": i, "code_cell": i - 1, "raw": m.group(0),
                    "normalized": m.group(1).replace(",", "."), "context": c["source"]})
print(json.dumps([{"notebook": sys.argv[-1], "findings": out}]))
sys.exit(1 if out else 0)
'''


# Fake claims organ WITH the real one's window: it scans the three code cells that precede
# the markdown cell and reports the ones it scanned (`window`). The real organ
# (scripts/check_markdown_claims_output.py, `WINDOW = 3`) behaves so, and its `--window`
# flag is parsed and never read.
_ANCHOR_WINDOW_FAKE = r'''import json, re, sys
nb = json.load(open(sys.argv[-1], encoding="utf-8"))
cells = nb["cells"]
WINDOW = 3


def out_text(cell):
    parts = []
    for o in cell.get("outputs") or []:
        t = o.get("text") or (o.get("data") or {}).get("text/plain") or ""
        parts.append("".join(t) if isinstance(t, list) else str(t))
    return "\n".join(parts)


out = []
for i, c in enumerate(cells):
    if c["cell_type"] != "markdown":
        continue
    prev = []
    for j in range(i - 1, -1, -1):
        if cells[j]["cell_type"] == "code":
            prev.append(j)
            if len(prev) >= WINDOW:
                break
    if not prev:
        continue
    text = "\n".join(out_text(cells[j]) for j in prev)
    for m in re.finditer(r"(\d+,\d+) ms", c["source"]):
        norm = m.group(1).replace(",", ".")
        if norm not in text:
            out.append({"markdown_cell": i, "code_cell": prev[0], "window": list(prev),
                        "raw": m.group(0), "normalized": norm, "context": c["source"]})
print(json.dumps([{"notebook": sys.argv[-1], "findings": out}]))
sys.exit(1 if out else 0)
'''


def _anchor_repo(tmp_path: Path, body: str = _ANCHOR_FAKE) -> Path:
    repo = tmp_path / "repo"
    (repo / "scripts").mkdir(parents=True, exist_ok=True)
    (repo / "scripts" / "check_markdown_claims_output.py").write_text(body, encoding="utf-8")
    return repo


def test_prose_anchor_flags_a_number_new_to_the_port(tmp_path):
    # CoursIA#27864: the Rust port kept the Python run's timing in its prose
    repo = _anchor_repo(tmp_path)
    src = _nb(tmp_path / "src.ipynb", [_code("t()"), _md("De 1,5 ms à 77,1 ms.")])
    built = _nb(tmp_path / "built.ipynb", [_code("t();"), _md("De 42,7 ms à 77,1 ms.")])
    g = nbcd.prose_anchor_gate(repo, src, built)
    assert g["gate"] == "prose-anchor" and g["ok"] is False
    assert g["detail"]["measured"] is True and g["detail"]["cells"] == [1]
    texts = [f["text"] for f in g["detail"]["findings"]]
    # 77,1 ms sits unanchored in the twin's same cell: stock, only the changed number fails
    assert len(texts) == 1 and "42,7 ms" in texts[0]


def test_prose_anchor_excuses_the_twins_own_stock(tmp_path):
    # same unanchored number in the same markdown cell of the twin: the repo's stock
    repo = _anchor_repo(tmp_path)
    cells = [_code("t()"), _md("Environ 3,0 ms par appel.")]
    src = _nb(tmp_path / "src.ipynb", cells)
    built = _nb(tmp_path / "built.ipynb", [_code("t();"), _md("Environ 3,0 ms par appel.")])
    g = nbcd.prose_anchor_gate(repo, src, built)
    assert g["ok"] is True and g["detail"]["flagged"] == 0
    assert g["detail"]["source_flagged"] == 1
    assert len(g["detail"]["inherited"]) == 1 and "cellule 1" in g["detail"]["inherited"][0]     # said, not blocked


def test_prose_anchor_excuses_the_same_sentence_moved(tmp_path):
    # the port inserted a cell: same sentence, other index — still inherited stock
    repo = _anchor_repo(tmp_path)
    src = _nb(tmp_path / "src.ipynb", [_code("t()"), _md("Environ 3,0 ms par appel.")])
    built = _nb(tmp_path / "built.ipynb", [_md("# Note"), _code("t();"),
                                           _md("Environ 3,0 ms par appel.")])
    assert nbcd.prose_anchor_gate(repo, src, built)["ok"] is True


def test_prose_anchor_absent_tool_is_declared_not_failed(tmp_path):
    src = _nb(tmp_path / "src.ipynb", [_md("1,0 ms")])
    g = nbcd.prose_anchor_gate(tmp_path / "norepo", src, src)
    assert g["ok"] is True and g["detail"]["measured"] is False


def test_prose_anchor_tool_crash_is_declared(tmp_path):
    repo = _anchor_repo(tmp_path, "import sys\nsys.exit(2)\n")
    src = _nb(tmp_path / "src.ipynb", [_md("1,0 ms")])
    g = nbcd.prose_anchor_gate(repo, src, src)
    assert g["ok"] is True and g["detail"]["measured"] is False


def test_run_gates_adds_prose_anchor_in_create_mode_only(tmp_path):
    repo = _anchor_repo(tmp_path)
    src = _nb(tmp_path / "src.ipynb", [_code("t()"), _md("1,5 ms")])
    built = _nb(tmp_path / "built.ipynb", [_code("t();"), _md("42,7 ms")])
    on = {g["gate"]: g for g in nbcd.run_gates(src, built, create_mode=True, repo=repo,
                                               rel="d/n-Rust.ipynb")}
    assert on["prose-anchor"]["ok"] is False
    off = {g["gate"] for g in nbcd.run_gates(src, built, create_mode=False, repo=repo,
                                             rel="d/n-Rust.ipynb")}
    assert "prose-anchor" not in off
    rep = nbcd.gate_repair_findings({"gates": [on["prose-anchor"]]})
    assert rep and "recopié du jumeau" in rep[0]["detail"] and "42,7 ms" in rep[0]["detail"]


# --- the section anchor (CoursIA#29143, measured 29/11) -------------------------
# The organ binds a named SECTION to a code cell only when that cell's SOURCE says
# `section N`; a notebook declares its sections by their markdown headings
# (« ## §4 — … »). The citation then binds nothing, the fallback that accepts a value
# printed above the window is switched off, and a TRUE citation is reported as a
# fabrication. The gate honours that anchor only when the notebook proves it: one
# heading declares the section before the claim, and exactly ONE of its code cells
# prints the value. Nothing else is excused — a named CELL governs its own claim, and
# an anchor that does not prove the value keeps the finding, which then says where the
# value IS printed.


def _section_case(tmp_path: Path, section_output: str, prose: str,
                  outside_output: str = "bruit : 1,0 mW", twice: bool = False):
    """The #29143 shape: §4 is declared by a heading, its first code cell prints the
    value the prose cites, and the organ's window (the three code cells before the
    prose cell) never sees it."""
    repo = _anchor_repo(tmp_path, _ANCHOR_WINDOW_FAKE)
    src = _nb(tmp_path / "src.ipynb", [_code("t()"), _md("Durée : 1,5 ms.")])
    cells = [
        _md("## §2 — Puissance, bruit et rapport signal/bruit"),
        _code("t();", _stdout(outside_output)),
        _md("## §4 — D'où vient cette forme ? Le comptage de Hartley"),
        _code("s();", _stdout(section_output)),
        _md("### Lecture du résultat"),
        _code("u();", _stdout("77,1 ms")),
        _md("## §4 — Un second §4" if twice else "## Exercice 2 — La ligne téléphonique"),
        _code("v();", _stdout("11,0 ms")),
        _code("w();", _stdout("12,0 ms")),
        _code("x();", _stdout("13,0 ms")),
        _md("## À retenir\n\n" + prose),
    ]
    built = _nb(tmp_path / "built.ipynb", cells)
    return repo, src, built


def test_prose_anchor_honours_a_section_anchor_its_own_cells_print(tmp_path):
    repo, src, built = _section_case(tmp_path, "s : 3,332 niveaux",
                                     "`10418` bit/s pour s = 3,332 ms (§4).")
    g = nbcd.prose_anchor_gate(repo, src, built)
    assert g["ok"] is True, g
    assert g["detail"]["flagged"] == 0
    assert g["detail"]["anchored_by_section"] == 1


def test_prose_anchor_honours_a_section_anchor_with_the_dot_separator(tmp_path):
    repo, src, built = _section_case(tmp_path, "s : 3.332 niveaux",
                                     "`10418` bit/s pour s = 3,332 ms (§4).")
    assert nbcd.prose_anchor_gate(repo, src, built)["ok"] is True


def test_prose_anchor_keeps_a_section_anchor_another_section_prints(tmp_path):
    # §4 does not print it, §2 does: an anchor that does not prove the value keeps the
    # finding — which then says where the value IS printed
    repo, src, built = _section_case(tmp_path, "s : 2,5 niveaux",
                                     "`10418` bit/s pour s = 3,332 ms (§4).",
                                     outside_output="s : 3,332 niveaux")
    g = nbcd.prose_anchor_gate(repo, src, built)
    assert g["ok"] is False
    assert g["detail"]["flagged"] == 1
    assert g["detail"]["anchored_by_section"] == 0
    text = g["detail"]["findings"][0]["text"]
    assert "§4" in text and "cellule de code 1" in text


def test_prose_anchor_keeps_a_cell_anchor_another_cell_prints(tmp_path):
    # the review of 29/11: a named CELL governs its own claim — a value printed by
    # another cell is not proof, the finding stays
    repo, src, built = _section_case(tmp_path, "s : 2,5 niveaux",
                                     "la cellule [9] affiche 3,332 ms.",
                                     outside_output="s : 3,332 niveaux")
    g = nbcd.prose_anchor_gate(repo, src, built)
    assert g["ok"] is False
    assert g["detail"]["flagged"] == 1
    assert "cellule [9]" in g["detail"]["findings"][0]["text"]


def test_prose_anchor_keeps_an_ambiguous_section(tmp_path):
    # two headings declare §4 — an ambiguous anchor is not proof
    repo, src, built = _section_case(tmp_path, "s : 3,332 niveaux",
                                     "`10418` bit/s pour s = 3,332 ms (§4).", twice=True)
    g = nbcd.prose_anchor_gate(repo, src, built)
    assert g["ok"] is False and g["detail"]["flagged"] == 1
    assert g["detail"]["anchored_by_section"] == 0


def test_prose_anchor_substring_is_not_a_section_anchor(tmp_path):
    # « 3,332 » is not printed by « 13,332 »
    repo, src, built = _section_case(tmp_path, "s : 13,332 niveaux",
                                     "`10418` bit/s pour s = 3,332 ms (§4).")
    g = nbcd.prose_anchor_gate(repo, src, built)
    assert g["ok"] is False and g["detail"]["flagged"] == 1


def test_prose_anchor_keeps_a_value_printed_nowhere(tmp_path):
    repo, src, built = _section_case(tmp_path, "s : 2,5 niveaux",
                                     "`10418` bit/s pour s = 3,332 ms (§4).")
    g = nbcd.prose_anchor_gate(repo, src, built)
    assert g["ok"] is False and g["detail"]["flagged"] == 1
    assert "3,332 ms" in g["detail"]["findings"][0]["text"]


def test_prose_anchor_finding_names_the_cell_that_prints_the_value(tmp_path):
    # the finding names the cells that DO print the value, so the repair round can act
    repo, src, built = _section_case(tmp_path, "s : 2,5 niveaux",
                                     "`10418` bit/s pour s = 3,332 ms (§4).",
                                     outside_output="s : 3,332 niveaux")
    text = nbcd.prose_anchor_gate(repo, src, built)["detail"]["findings"][0]["text"]
    assert "cellule de code 1" in text
