# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Copied verbatim from jsboige/vllm @ 7a09e1caec22441d9402ab25a222206c8905bfe1
# original path: myia_vllm/scripts/adoption/nb_coder/test_nb_coder_rust_conformance.py
# Source of truth is THIS tree since the 22/11 cutover (#4781): fix bugs here. The
# jsboige/vllm copy is frozen at the SHA above: never re-copy it over this tree.
# -----------------------------------------------------------------------------
"""Rust conformance entry written at delivery (CoursIA c0018, 21/11).

The coordinator's rule for the Rust ports: each one ships a
`scripts/notebook_tools/rust_conformance.d/<slug>.yaml` entry the repo checker
(`check_rust_conformance.py`) replays, else every PR comes back from review.
These tests pin what the generator writes (one strict-text measure per Python
cell that prints, duration lines matched by presence, C# compared or DECLARED
absent with the measured gap, three-sided `label : value` measures), that the
checker's own extraction reads every measure back, that an existing entry is
never rewritten, and the stage-3 gate that repairs a divergence before the PR.
"""
import importlib.util
import json
import re
import subprocess
from pathlib import Path

import pytest

_HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("nb_coder_integrate_rc",
                                               _HERE / "nb_coder_integrate.py")
nbci = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(nbci)

FAMILY = "MyIA.AI.Notebooks/Demo"
PY = f"{FAMILY}/Demo-01-Thing-Python.ipynb"
RS = f"{FAMILY}/Demo-01-Thing-Rust.ipynb"
CS = f"{FAMILY}/Demo-01-Thing-CSharp.ipynb"


def _stream(text: str) -> dict:
    return {"output_type": "stream", "name": "stdout", "text": text}


def _result(text: str, **extra) -> dict:
    return {"output_type": "execute_result", "execution_count": 1, "metadata": {},
            "data": {"text/plain": text, **extra}}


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


def _repo(tmp_path: Path, py: list, rs: list, cs: list | None = None) -> Path:
    (tmp_path / nbci.RUST_CONFORMANCE_DIR).mkdir(parents=True)
    _nb(tmp_path / PY, py)
    _nb(tmp_path / RS, rs, "rust")
    if cs is not None:
        _nb(tmp_path / CS, cs, "C#")
    return tmp_path


def _checker_read(text: str, pattern: str):
    """The repo checker's extraction: re.search DOTALL, first group, strip."""
    m = re.search(pattern, text, re.DOTALL)
    return None if not m else (m.group(1) if m.groups() else m.group(0)).strip()


def _assert_checker_reads_back(wt: Path, built: dict) -> None:
    files = {"python": wt / PY, "rust": wt / RS, "csharp": wt / CS}
    for m in built["entry"]["measures"]:
        ref = m["sides"]["python"]
        want = _checker_read(nbci.notebook_outputs(files["python"])[ref["cell"]], ref["pattern"])
        assert want is not None, m["id"]
        for side, spec in m["sides"].items():
            if "absent" in spec:
                continue
            got = _checker_read(nbci.notebook_outputs(files[side])[spec["cell"]], spec["pattern"])
            assert got == want, (m["id"], side, got, want)


# ------------------------------------------------------------- the entry

def test_conforming_port_one_measure_per_printing_cell(tmp_path):
    wt = _repo(tmp_path,
               [_md(), _code([_stream("a = 1\nb = 2\n")]), _code([]), _code([_stream("fin\n")])],
               [_md(), _code([_stream("a = 1\nb = 2\n")]), _code([]), _code([_stream("fin\n")])])
    b = nbci.build_conformance_entry(wt, RS, PY)
    assert [m["id"] for m in b["entry"]["measures"]] == ["c1_text", "c3_text"]
    assert b["divergences"] == [] and b["csharp"] is None
    assert "csharp" not in b["entry"]
    _assert_checker_reads_back(wt, b)


def test_stray_unit_is_a_divergence_never_smoothed(tmp_path):
    """#27803 cell 6: the Rust loop ends without `;`, evcxr prints `()`."""
    wt = _repo(tmp_path, [_code([_stream("W | coût\n1 | 3\n")])],
               [_code([_stream("W | coût\n1 | 3\n"), _result("()")])])
    b = nbci.build_conformance_entry(wt, RS, PY)
    assert [d["id"] for d in b["divergences"]] == ["c0_text"]
    assert "()" in b["divergences"][0]["text"]
    assert len(b["entry"]["measures"]) == 1      # written anyway: fail-closed


def test_a_throughput_floats_like_the_duration_it_comes_from():
    """22/12, CoursIA PRs 33707 and 33720: `0\\.10 Mo/s` was frozen in the entry."""
    line = "  encodeur :   0.10 Mo/s (construction seule : 0.13 s, 16384 suffixes)"
    template = nbci._duration_template(line)
    for same in ("  encodeur :  12.41 Mo/s (construction seule : 1.2 s, 16384 suffixes)", line):
        assert re.fullmatch(template, same)
    assert not re.fullmatch(template, line.replace("16384", "16385"))
    assert not re.fullmatch(template, line.replace("Mo/s", "Ko/s"))
    segs = nbci._segments(f"taille : 10767\n{line}\n  zlib  : 17.61 MB/s\ngain : 45.0 %")
    assert [s["text"] for s in segs] == ["taille : 10767", "gain : 45.0 %"]
    assert not nbci.DURATION_RE.search("4 Mo par bloc ; 3 octets/symbole ; 2 B/seuil")


def test_duration_lines_are_presence_anchors(tmp_path):
    """Sudoku-07: two `Temps moyen` lines share one template; the values float."""
    py = "Grille 1\nTemps moyen : 1.25 ms\nGrille 2\nTemps moyen : 0.8 ms\nTotal OK\n"
    rs = "Grille 1\nTemps moyen : 0.031 ms\nGrille 2\nTemps moyen : 12 ms\nTotal OK\n"
    wt = _repo(tmp_path, [_code([_stream(py)])], [_code([_stream(rs)])])
    b = nbci.build_conformance_entry(wt, RS, PY)
    assert [m["id"] for m in b["entry"]["measures"]] == ["c0_seg1", "c0_seg2", "c0_seg3"]
    assert b["divergences"] == []
    _assert_checker_reads_back(wt, b)
    # the second segment must not anchor on the FIRST `Temps moyen` line
    seg2 = b["entry"]["measures"][1]["sides"]["rust"]["pattern"]
    assert _checker_read(rs, seg2) == "Grille 2"


def test_csharp_crlf_declared_absent_with_the_measured_gap(tmp_path):
    wt = _repo(tmp_path, [_code([_stream("x = 1\n")])], [_code([_stream("x = 1\n")])],
               [_code([_stream("x = 1\r\n")])])
    b = nbci.build_conformance_entry(wt, RS, PY)
    cs = b["entry"]["measures"][0]["sides"]["csharp"]
    # `x = 1` alone reads the same on all sides once stripped: compared, not absent
    assert cs.get("cell") == 0
    wt2 = _repo(tmp_path / "two", [_code([_stream("x = 1\ny = 2\n")])],
                [_code([_stream("x = 1\ny = 2\n")])], [_code([_stream("x = 1\r\ny = 2\r\n")])])
    cs2 = nbci.build_conformance_entry(wt2, RS, PY)["entry"]["measures"][0]["sides"]["csharp"]
    assert "CRLF" in cs2["absent"]


def test_csharp_other_structure_and_text_gaps(tmp_path):
    wt = _repo(tmp_path, [_md(), _code([_stream("Stable ? True\n")])],
               [_md(), _code([_stream("Stable ? True\n")])],
               [_code([_stream("Stable ? true\n")])])
    sides = nbci.build_conformance_entry(wt, RS, PY)["entry"]["measures"][0]["sides"]
    assert "pas de cellule de code à l'index 1" in sides["csharp"]["absent"]
    wt2 = _repo(tmp_path / "t", [_code([_stream("Stable ? True\n")])],
                [_code([_stream("Stable ? True\n")])], [_code([_stream("Stable ? true\n")])])
    gap = nbci.build_conformance_entry(wt2, RS, PY)["entry"]["measures"][0]["sides"]["csharp"]
    assert "diffère du texte Python" in gap["absent"] and "true" in gap["absent"]


def test_a_port_whose_source_is_the_csharp_twin_names_it_once(tmp_path):
    """CoursIA#35281 (29/12): a series with no Python twin has the -CSharp notebook
    as its SOURCE; the entry named that file twice (`python:` and `csharp:`), so
    check_twin_execution_heritage compared the C# notebook with itself and the
    gate went red on a PR that only had to ship a Rust port. It is named once,
    under `csharp`, and every measure is anchored on it (sides {csharp, rust})."""
    cs = [_code([_stream("Sortie C# : 42\n")]), _code([_stream("fin\n")])]
    # a Python-named notebook exists with OTHER text: it must not be read as a side
    py = [_code([_stream("Sortie Python : 99\n")]), _code([_stream("autre python\n")])]
    wt = _repo(tmp_path, py, [_code([_stream("Sortie C# : 42\n")]), _code([_stream("autre\n")])], cs)
    b = nbci.build_conformance_entry(wt, RS, CS)
    e = b["entry"]
    assert "python" not in e and e["csharp"] == CS and e["rust"] == RS
    assert b["csharp_source"] is True and b["three_sided"] == 0
    assert b["entry"]["measures"] and all(
        set(m["sides"]) <= {"csharp", "rust"} and m["reference"] == "csharp"
        and "python" not in json.dumps(m, ensure_ascii=False).lower()
        for m in e["measures"])
    # a divergence is worded against the C# twin, whatever its id
    assert any("côté C#" in d["text"] for d in b["divergences"])
    assert not any("Python" in d["text"] for d in b["divergences"])
    text = nbci.render_conformance_yaml(b)
    assert "  python:" not in text and "reference: python" not in text
    assert "        python:" not in text
    assert "jumeau C#" in text and "côté C#" in text
    yaml = pytest.importorskip("yaml")
    doc = yaml.safe_load(text)
    assert doc[0]["csharp"] == CS and "python" not in doc[0]
    # the conforming measure reads back on both sides that remain
    first = e["measures"][0]
    ref = first["sides"]["csharp"]
    want = _checker_read(nbci.notebook_outputs(wt / CS)[ref["cell"]], ref["pattern"])
    assert want is not None, first["id"]
    rs_spec = first["sides"]["rust"]
    assert _checker_read(nbci.notebook_outputs(wt / RS)[rs_spec["cell"]], rs_spec["pattern"]) == want


def test_first_diff_excerpt_shows_the_differing_columns():
    """ChoixSocial-02 c2: the lines part after column 60, so a `[:60]` excerpt
    showed two identical prefixes and the absent motif read as nonsense."""
    py = "Configuration OK : SocialChoice 02 - Mariage Stable (Gale-Shapley)"
    cs = "Configuration OK : SocialChoice 02 - Mariage Stable (Gale-Shapley, twin C# .NET 9)"
    d = nbci._first_diff(py, cs)
    assert ", twin C#" in d and "Shapley)" in d
    a, b = re.findall(r"« (.*?) »", d)
    assert a != b and a.startswith("…") and b.startswith("…")
    assert nbci._first_diff("x = 1", "x = 2") == "ligne 1 : « x = 2 » contre « x = 1 » côté Python"
    assert nbci._first_diff("a\nb", "a") == "ligne 2 : « <fin> » contre « b » côté Python"


def test_label_lines_identical_on_three_sides_become_three_sided(tmp_path):
    """#27804: `Couplage … : {…}` lines agree on all sides while the cell's full
    text does not (C# drops accents elsewhere)."""
    py = "Résultat détaillé\nCouplage femmes : {A: 1, B: 2}\nIdentiques : True\n"
    cs = "Resultat detaille\r\nCouplage femmes : {A: 1, B: 2}\r\nIdentiques : True\r\n"
    wt = _repo(tmp_path, [_code([_stream(py)])], [_code([_stream(py)])], [_code([_stream(cs)])])
    b = nbci.build_conformance_entry(wt, RS, PY)
    ids = [m["id"] for m in b["entry"]["measures"]]
    assert ids[0] == "c0_text" and "absent" in b["entry"]["measures"][0]["sides"]["csharp"]
    assert {"c0_couplage_femmes", "c0_identiques"} <= set(ids)
    assert b["three_sided"] == 2
    _assert_checker_reads_back(wt, b)


def test_rich_display_measures_stream_but_not_repr_or_addresses(tmp_path):
    wt = _repo(tmp_path,
               [_code([_stream("n = 3\n"), {"output_type": "display_data", "metadata": {},
                                           "data": {"text/plain": "<Figure size 640x480>",
                                                    "image/png": "iVBOR"}}]),
                _code([_result("<Node object at 0x7f3a2b1c9d00>")])],
               [_code([_stream("n = 3\n")]), _code([_stream("Node\n")])])
    b = nbci.build_conformance_entry(wt, RS, PY)
    assert [m["id"] for m in b["entry"]["measures"]] == ["c0_fig1"]
    assert b["divergences"] == []
    assert len(b["skipped"]) == 2


def test_environment_banners_are_not_measured(tmp_path):
    """#27853 c3 (« Python 3.13.16, stdlib only » vs « Rust, std only ») and
    #27818 c1 (« Z3 version : 4.16.0 »): the runtime, not a result."""
    wt = _repo(tmp_path,
               [_code([_stream("Python 3.13.16, stdlib only\n")]),
                _code([_stream("Dépendances prêtes.\nZ3 version : 4.16.0\n")]),
                _code([_stream("numpy = 2.1.3\n")]),
                _code([_stream("Grille résolue en 3 coups\n")])],
               [_code([_stream("Rust, std only\n")]), _code([]), _code([]),
                _code([_stream("Grille résolue en 3 coups\n")])])
    b = nbci.build_conformance_entry(wt, RS, PY)
    assert [m["id"] for m in b["entry"]["measures"]] == ["c3_text"]
    assert b["divergences"] == []
    assert sum("bannière d'environnement" in s for s in b["skipped"]) == 3


def test_unmeasured_cells_are_written_with_their_motive(tmp_path):
    """CoursIA#27818 review (22/11): the entry must SAY why c1/c13 carry no
    measure -- the generator knew (`skipped`) and wrote nothing. The motives
    go in header comments, and the YAML still loads to the same measures."""
    yaml = pytest.importorskip("yaml")
    wt = _repo(tmp_path,
               [_code([_stream("Dépendances prêtes.\nZ3 version : 4.16.0\n")]),
                _code([_stream("n = 3\n"), {"output_type": "display_data", "metadata": {},
                                           "data": {"text/plain": "<Figure size 640x480>",
                                                    "image/png": "iVBOR"}}]),
                _code([_stream("Grille résolue en 3 coups\n")])],
               [_code([]), _code([_stream("n = 3\n")]),
                _code([_stream("Grille résolue en 3 coups\n")])])
    b = nbci.build_conformance_entry(wt, RS, PY)
    text = nbci.render_conformance_yaml(b)
    assert "# Cellules non mesurées (motif relevé à la génération) :" in text
    assert "#   - c0: bannière d'environnement (versions) côté Python, non mesurée" in text
    assert "#   - c1: figure côté Python, 1 ligne(s) de son texte mesurée(s)" in text
    assert "c1_fig1" in [m["id"] for m in b["entry"]["measures"]]
    assert yaml.safe_load(text)[0]["measures"] == b["entry"]["measures"]


@pytest.mark.parametrize("figure_first", [True, False])
def test_the_text_beside_a_figure_is_read_on_either_side_of_its_repr(tmp_path, figure_first):
    """22/12, CoursIA#33741 c16: the figure comes before the prints, its repr is glued to the
    first line. The checker of the consuming repo joins the outputs the same way."""
    figure = {"output_type": "display_data", "metadata": {},
              "data": {"text/plain": "<Figure size 800x450 with 1 Axes>", "image/png": "iVBOR"}}
    prints = _stream("gain moyen 0.571\nécart 0.02")
    py = [figure, prints] if figure_first else [prints, figure]
    wt = _repo(tmp_path, [_code(py)], [_code([_stream("gain moyen 0.571\nécart 0.02\nmax 0.9\n")])])
    b = nbci.build_conformance_entry(wt, RS, PY)
    assert [m["id"] for m in b["entry"]["measures"]] == ["c0_fig1", "c0_fig2"]
    assert b["divergences"] == []
    # and a line that differs is still one
    wt = _repo(tmp_path / "other", [_code(py)], [_code([_stream("gain moyen 0.571\nécart 0.03\n")])])
    b = nbci.build_conformance_entry(wt, RS, PY)
    assert [m["id"] for m in b["entry"]["measures"]] == ["c0_fig1"]
    assert [d["id"] for d in b["divergences"]] == ["c0_figure"]


def test_no_unmeasured_block_when_every_cell_is_measured(tmp_path):
    wt = _repo(tmp_path, [_code([_stream("ok\n")])], [_code([_stream("ok\n")])])
    b = nbci.build_conformance_entry(wt, RS, PY)
    assert b["skipped"] == []
    assert "Cellules non mesurées" not in nbci.render_conformance_yaml(b)


@pytest.mark.parametrize("text,banner", [
    ("Python 3.13.16, stdlib only\n", True),
    ("Z3 version : 4.16.0\n", True),
    ("x = 1.5\ny = 2\n", False),                   # a result, not a version
    ("Score : 3.25\n", False),
    ("\n".join(f"ligne {k}" for k in range(8)) + "\nversion 1.2\n", False),  # long cell
])
def test_env_banner_detector(text, banner):
    assert nbci.is_env_banner(text) is banner


@pytest.mark.parametrize("name,ok", [("Demo-01-Thing-Rust.ipynb", True),
                                     ("Demo-01-Thing-CSharp.ipynb", False)])
def test_only_rust_ports_get_an_entry(name, ok):
    assert nbci.is_rust_port(f"{FAMILY}/{name}") is ok


def test_slug_and_file():
    assert nbci.conformance_file("x/Sudoku-07-Norvig-Rust.ipynb").as_posix() == \
        "scripts/notebook_tools/rust_conformance.d/sudoku-07-norvig.yaml"


# ------------------------------------------------------------- render / plan

def test_yaml_roundtrip_is_exact(tmp_path):
    yaml = pytest.importorskip("yaml")
    py = "Grille 1\nTemps : 1.5 ms\nCoût « total » : 7\n"
    wt = _repo(tmp_path, [_code([_stream(py)])], [_code([_stream(py)])],
               [_code([_stream(py.replace("\n", "\r\n"))])])
    b = nbci.build_conformance_entry(wt, RS, PY)
    doc = yaml.safe_load(nbci.render_conformance_yaml(b))
    assert doc[0]["measures"] == b["entry"]["measures"]
    assert doc[0]["python"] == PY and doc[0]["rust"] == RS and doc[0]["csharp"] == CS


def test_plan_writes_once_and_never_rewrites(tmp_path):
    wt = _repo(tmp_path, [_code([_stream("ok\n")])], [_code([_stream("ok\n")])])
    plan = nbci.plan_conformance(wt, RS, PY)
    assert plan["todo"] and nbci.apply_conformance(plan)
    target = wt / nbci.conformance_file(RS)
    target.write_text("# corrigé à la main\n", encoding="utf-8")
    again = nbci.plan_conformance(wt, RS, PY)
    assert again == {"todo": False, "file": nbci.conformance_file(RS).as_posix(),
                     "why": "entry already present"}
    assert not nbci.apply_conformance(again)
    assert target.read_text(encoding="utf-8") == "# corrigé à la main\n"


def test_plan_needs_the_registry_dir_and_a_rust_port(tmp_path):
    _nb(tmp_path / PY, [_code([_stream("ok\n")])])
    _nb(tmp_path / RS, [_code([_stream("ok\n")])], "rust")
    assert nbci.plan_conformance(tmp_path, RS, PY)["todo"] is False
    assert nbci.plan_conformance(tmp_path, CS, PY) == {"todo": False, "why": "not a Rust port"}


def test_guard_replayed_only_when_the_entry_exists(tmp_path, monkeypatch):
    seen = []

    class _P:
        returncode, stdout, stderr = 0, "", ""

    # The guards go through the bounded runner (jsboige-mcp-servers#1950): it is the seam to
    # fake, and it receives the script argv WITHOUT the interpreter run_guard_bounded prepends.
    monkeypatch.setattr(nbci, "run_guard_bounded", lambda cmd, **kw: (seen.append(cmd), _P())[1])
    names = [g["guard"] for g in nbci.replay_guards(tmp_path, RS)]
    assert "rust-conformance" not in names
    (tmp_path / nbci.conformance_file(RS)).parent.mkdir(parents=True)
    (tmp_path / nbci.conformance_file(RS)).write_text("[]\n", encoding="utf-8")
    seen.clear()
    guards = nbci.replay_guards(tmp_path, RS)
    assert guards[-1]["guard"] == "rust-conformance"
    # side by side since 22/12: the calls may land in any order, the rows may not
    assert [nbci.CONFORMANCE_CHECKER, "--entry", "demo-01-thing.yaml"] in seen
    assert "rust-conformance" not in [g["guard"] for g in nbci.replay_guards(tmp_path)]


def test_entry_is_owned_by_sync_main(tmp_path):
    assert nbci.conformance_file(RS).as_posix() in nbci.owned_files(tmp_path, RS, PY)
    assert nbci.conformance_file(RS).as_posix() not in nbci.owned_files(tmp_path, CS, PY)


# ------------------------------------------------------------- driver gate

def _driver():
    pytest.importorskip("mcp")
    spec = importlib.util.spec_from_file_location("nbcd_rconf", _HERE / "nb_coder_driver.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_gate_routes_a_divergence_to_the_repair_loop(tmp_path):
    nbcd = _driver()
    src = _nb(tmp_path / "twin.ipynb", [_code([_stream("a\nb\n")])])
    built = _nb(tmp_path / "built.ipynb", [_code([_stream("a\nB\n")])], "rust")
    g = nbcd.rust_conformance_gate(src, built)
    assert g["gate"] == "rust-conformance" and g["ok"] is False
    assert g["detail"]["cells"] == [0]
    rec = {"gates": [g]}
    f = nbcd.gate_repair_findings(rec)
    assert len(f) == 1 and f[0]["cell"] == 0 and "jumeau Python" in f[0]["detail"]
    assert "« B » contre « b »" in f[0]["detail"]


def test_gate_says_when_it_compared_nothing(tmp_path):
    """Review of ms#2349 (22/12): a twin without outputs gave `measured: true`, zero
    finding: a reader took an absence of measure for an agreement."""
    nbcd = _driver()
    src = _nb(tmp_path / "twin.ipynb", [_code([]), _code([_stream("  \n")])])
    built = _nb(tmp_path / "built.ipynb", [_code([_stream("a\n")]), _code([])], "rust")
    g = nbcd.rust_conformance_gate(src, built)
    assert g["ok"] is True
    assert g["detail"]["measured"] is False and g["detail"]["compared"] == 0
    assert "aucune cellule comparée" in g["detail"]["note"]


def test_gate_counts_the_cells_it_compared(tmp_path):
    nbcd = _driver()
    src = _nb(tmp_path / "twin.ipynb", [_code([_stream("a\n")]), _code([]),
                                        _code([_stream("b\n")])])
    built = _nb(tmp_path / "built.ipynb", [_code([_stream("a\n")]), _code([]),
                                           _code([_stream("B\n")])], "rust")
    g = nbcd.rust_conformance_gate(src, built)
    assert g["ok"] is False and g["detail"]["measured"] is True
    assert g["detail"]["compared"] == 2 and "note" not in g["detail"]


def test_gate_silent_without_a_python_twin(tmp_path):
    nbcd = _driver()
    cs = _nb(tmp_path / "twin.ipynb", [_code([_stream("a\n")])], "C#")
    built = _nb(tmp_path / "built.ipynb", [_code([_stream("b\n")])], "rust")
    assert nbcd.rust_conformance_gate(cs, built) is None


def test_run_gates_adds_it_for_a_rust_creation_only(tmp_path):
    nbcd = _driver()
    src = _nb(tmp_path / "twin.ipynb", [_code([_stream("a\n")])])
    built = _nb(tmp_path / "built.ipynb", [_code([_stream("a\n")])], "rust")
    names = [g["gate"] for g in nbcd.run_gates(src, built, create_mode=True, rel=RS)]
    assert names.count("rust-conformance") == 1
    assert "rust-conformance" not in [g["gate"] for g in
                                      nbcd.run_gates(src, built, create_mode=True, rel=CS)]
    assert "rust-conformance" not in [g["gate"] for g in nbcd.run_gates(src, built, rel=RS)]


def test_pr_body_says_the_entry_and_its_divergences():
    nbcd = _driver()
    body = nbcd.integration_pr_lines({
        "readme": "Rust", "nav": "list",
        "conformance": {"todo": True, "file": "scripts/notebook_tools/rust_conformance.d/x.yaml",
                        "measures": 7, "three_sided": 2, "csharp": CS,
                        "divergences": [{"id": "c6_text", "cell": 6, "text": "ligne 10"}]}})
    assert "`scripts/notebook_tools/rust_conformance.d/x.yaml` écrite : 7 mesures, dont 2" in body
    assert "Divergence mesurée c6_text" in body
    present = nbcd.integration_pr_lines({"conformance": {
        "todo": False, "file": "f.yaml", "why": "entry already present"}})
    assert "`f.yaml` : entry already present" in present


def test_a_revision_refreshes_the_count_of_the_pr_body():
    """22/12, CoursIA PR 33683: 8 measures announced, 17 in the registry after the revision."""
    nbcd = _driver()
    conf = {"todo": True, "file": "scripts/notebook_tools/rust_conformance.d/x.yaml", "measures": 8,
            "three_sided": 0, "csharp": None, "divergences": [{"id": "c6_text", "text": "ligne 10"}]}
    body = "Closes #1" + nbcd.integration_pr_lines({"readme": "R", "nav": "l", "conformance": conf}) + "\n- Garde `x` : exit 0 (OK)."
    now = conf | {"measures": 17, "divergences": [], "regenerated": True}
    new = nbcd.with_fresh_conformance(body, {"conformance": now})
    assert "17 mesures" in new and "8 mesures" not in new and "c6_text" not in new
    assert new.startswith("Closes #1") and new.endswith("- Garde `x` : exit 0 (OK).")
    assert nbcd.with_fresh_conformance(new, {"conformance": now}) == new
    crlf = body.replace("\n", "\r\n")                # a body edited on the web
    assert nbcd.with_fresh_conformance(crlf, {"conformance": now}).count("\r\n") == crlf.count("\r\n") - 1
    for integ in (None, {}, {"error": "x"}, {"conformance": conf | {"todo": False}},
                  {"conformance": now | {"file": "autre.yaml"}}):
        assert nbcd.with_fresh_conformance(body, integ) == body


def test_integration_commit_message_names_only_what_was_written():
    """A retrofit on an already-integrated PR writes only the conformance entry;
    its commit must not claim a README row and a nav edge (CoursIA#27858)."""
    nb = "D/X-Rust.ipynb"
    conf = {"todo": True, "file": "scripts/notebook_tools/rust_conformance.d/x.yaml", "measures": 22}
    only_conf = {"notebook": nb, "source_nb": "D/X-Python.ipynb",
                 "readme": {"todo": False}, "conformance": conf, "touched": [conf["file"]]}
    msg = nbci.integration_commit_message(only_conf, "lane:x")
    title = msg.splitlines()[0]
    assert title == "Chore(integration): entrée rust_conformance pour X-Rust"
    assert "README" not in msg and "check-nav-chain" not in msg and "22 mesure(s)" in msg
    full = dict(only_conf, readme={"todo": True, "file": "D/README.md"},
                touched=["D/X-Python.ipynb", "D/README.md", conf["file"]])
    title = nbci.integration_commit_message(full, "lane:x").splitlines()[0]
    assert title == "Chore(integration): ligne README + arête nav + entrée rust_conformance pour X-Rust"
    assert "Lane: lane:x" in nbci.integration_commit_message(full, "lane:x")


# ------------------------------------------- noise around the result lines


def _bar(state: int) -> str:
    return f"\r  {state}%|████      | {state}/100 [00:01<00:03, 33.1it/s]"


def test_kernel_and_progress_noise_yield_a_sequence_measure(tmp_path):
    """17/12, four stuck grains (CoursIA#32644 c13/c25, #32595 c3): the Python
    twin's tqdm bars, the evcxr `Timing: true` line and blank lines made 11 of
    26 conformance findings none of the port's doing."""
    py = "Entrainement..." + _bar(0) + _bar(50) + _bar(100) + "\n\nResultat : 0.3333\n\nConverge : True\n"
    rs = "Entrainement...\nResultat : 0.3333\nConverge : True\n"
    wt = _repo(tmp_path, [_code([_stream(py)])],
               [_code([_stream("Entrainement...\n"), _result("Timing: true\n"),
                       _stream("Resultat : 0.3333\nConverge : True\n")])])
    b = nbci.build_conformance_entry(wt, RS, PY)
    assert b["divergences"] == []
    assert [m["id"] for m in b["entry"]["measures"]] == ["c0_text"]
    m = b["entry"]["measures"][0]
    assert set(m["sides"]) == {"python", "rust"} and m["tolerance"] == 0
    assert "case_insensitive" not in m
    # one pattern per side: the Rust one knows the kernel's `Timing` line
    assert m["sides"]["python"]["pattern"] != m["sides"]["rust"]["pattern"]
    _assert_checker_reads_back(wt, b)
    note = next(s for s in b["skipped"] if s.startswith("c0_text:"))
    assert "séquence de 3 ligne(s)" in note and "3 barre(s) de progression" in note
    assert "1 ligne(s) « Timing » du noyau Rust" in note
    # the sequence is anchored on the WHOLE cell: a line the port adds is not read
    assert _checker_read("Entrainement...\nResultat : 0.3333\nx = 9\nConverge : True\n",
                         m["sides"]["rust"]["pattern"]) is None


def test_boolean_case_is_compared_case_insensitively(tmp_path):
    """17/12 (CoursIA#32519 c20/c45): Rust prints `true`/`false` where Python
    prints `True`/`False` -- the spelling of the language, not another result."""
    py = "Coherence : True\nStable : False\nx = 1\n"
    rs = "Coherence : true\nStable : false\nx = 1\n"
    wt = _repo(tmp_path, [_code([_stream(py)])], [_code([_stream(rs)])])
    b = nbci.build_conformance_entry(wt, RS, PY)
    assert b["divergences"] == []
    # the compared value is the first strictly identical line, wherever it sits
    assert _checker_read(rs, b["entry"]["measures"][0]["sides"]["rust"]["pattern"]) == "x = 1"
    # no strictly identical line: the first line, its boolean case aside
    py0, rs0 = "Coherence : True\nStable : False\n", "Coherence : true\nStable : false\n"
    wt0 = _repo(tmp_path / "zero", [_code([_stream(py0)])], [_code([_stream(rs0)])])
    b0 = nbci.build_conformance_entry(wt0, RS, PY)
    assert b0["divergences"] == [] and b0["entry"]["measures"][0]["case_insensitive"] is True
    wt, b = wt0, b0
    m = b["entry"]["measures"][0]
    assert m["id"] == "c0_text" and m["case_insensitive"] is True
    yaml = pytest.importorskip("yaml")
    doc = yaml.safe_load(nbci.render_conformance_yaml(b))
    assert doc[0]["measures"] == b["entry"]["measures"]
    assert "      case_insensitive: true" in nbci.render_conformance_yaml(b)
    for side, spec in m["sides"].items():
        got = _checker_read(nbci.notebook_outputs(wt / (PY if side == "python" else RS))
                            [spec["cell"]], spec["pattern"])
        assert got.lower() == "coherence : true"
    # a boolean that DIFFERS is a result: never smoothed
    wt2 = _repo(tmp_path / "two", [_code([_stream(py)])],
                [_code([_stream("Coherence : false\nStable : False\nx = 1\n")])])
    b2 = nbci.build_conformance_entry(wt2, RS, PY)
    assert [d["id"] for d in b2["divergences"]] == ["c0_text"]
    assert "case_insensitive" not in b2["entry"]["measures"][0]


def test_respelled_numbers_get_one_exact_measure_each(tmp_path):
    """17/12: `12.0` for `12` (CoursIA#32522 c12). The value is compared EXACTLY
    (tolerance 0): another number is another result."""
    py = "sigma = 0.50\nv(N) = 12\necart = 1.000\nprobabilite : 0.3330\n"
    rs = "sigma = 0.5\nv(N) = 12.0\necart = 1.0\nprobabilite : 0.3330\n"
    wt = _repo(tmp_path, [_code([_stream(py)])], [_code([_stream(rs)])])
    b = nbci.build_conformance_entry(wt, RS, PY)
    assert b["divergences"] == []
    measures = b["entry"]["measures"]
    assert [m["id"] for m in measures] == ["c0_text", "c0_l1_n1", "c0_l2_n1", "c0_l3_n1"]
    # the compared value is the first strictly identical line (line 4 here)
    assert measures[0]["sides"]["python"]["transform"] == "text"
    outs = {"python": nbci.notebook_outputs(wt / PY), "rust": nbci.notebook_outputs(wt / RS)}
    for m in measures:
        read = {s: _checker_read(outs[s][sp["cell"]], sp["pattern"])
                for s, sp in m["sides"].items()}
        assert None not in read.values(), m["id"]
        if m["sides"]["python"]["transform"] == "float":
            # the checker's own `float` transform: the first number of the region
            first = lambda region: float(re.search(r"-?\d+(?:[.,]\d+)?", region).group(0))
            assert m["tolerance"] == 0 and first(read["python"]) == first(read["rust"])
        else:
            assert read["python"] == read["rust"]
    assert "3 nombre(s) de même valeur exacte" in next(
        s for s in b["skipped"] if s.startswith("c0_text:"))
    # another number is another result, the strict divergence stands
    wt2 = _repo(tmp_path / "two", [_code([_stream(py)])],
                [_code([_stream(py.replace("= 12", "= 13"))])])
    b2 = nbci.build_conformance_entry(wt2, RS, PY)
    assert [d["id"] for d in b2["divergences"]] == ["c0_text"]
    assert len(b2["entry"]["measures"]) == 1
    # nor is a different TEXT around equal numbers
    wt3 = _repo(tmp_path / "three", [_code([_stream(py)])],
                [_code([_stream(py.replace("sigma", "sigma*"))])])
    assert "sigma*" in nbci.build_conformance_entry(wt3, RS, PY)["divergences"][0]["text"]
    assert [d["id"] for d in nbci.build_conformance_entry(wt3, RS, PY)["divergences"]] == ["c0_text"]


def test_exponent_notation_is_left_to_the_strict_divergence(tmp_path):
    """The organ's `float` keeps the mantissa and no exponent (`1e-05` reads
    1): the generator never writes a measure the organ would read wrong, even
    for two truly equal spellings. The line stays named, the port formats it."""
    py = "ecart = 1e-05\nverifie : True\n"
    wt = _repo(tmp_path, [_code([_stream(py)])],
               [_code([_stream("ecart = 0.00001\nverifie : True\n")])])
    b = nbci.build_conformance_entry(wt, RS, PY)
    assert [d["id"] for d in b["divergences"]] == ["c0_text"]
    assert "1e-05" in b["divergences"][0]["text"]
    assert not any(s.startswith("c0_text:") for s in b["skipped"])
    wt2 = _repo(tmp_path / "two", [_code([_stream("x = 0.00e+00\ny = 1\n")])],
                [_code([_stream("x = 0.00e0\ny = 1\n")])])
    assert [d["id"] for d in nbci.build_conformance_entry(wt2, RS, PY)["divergences"]] == ["c0_text"]
    # what the organ reads for a `float` side, mirrored
    assert nbci._checker_value("ecart = 1e-05\n", {"pattern": r"(1e-05)", "transform": "float"}) == 1.0
    assert nbci._checker_value("a = 12,5\n", {"pattern": r"a = (12,5)", "transform": "float"}) == 12.5
    assert nbci._checker_value(" a = 12 \n", {"pattern": r"(a = 12)", "transform": "text"}) == "a = 12"


def test_sequence_compares_a_float_when_no_line_is_strictly_identical(tmp_path):
    """No strictly identical line to anchor the compared value on: the first
    line's first number is compared as a float (12 = 12.0)."""
    py = "x = 12\ny = 7.0\n"
    rs = "x = 12.0\ny = 7\n"
    wt = _repo(tmp_path, [_code([_stream(py)])], [_code([_stream(rs)])])
    b = nbci.build_conformance_entry(wt, RS, PY)
    assert b["divergences"] == []
    assert [m["id"] for m in b["entry"]["measures"]] == ["c0_text", "c0_l1_n1", "c0_l2_n1"]
    assert b["entry"]["measures"][0]["sides"]["python"]["transform"] == "float"


def test_a_number_of_another_value_is_never_respelled(tmp_path):
    """Monte-Carlo and CFR cells (CoursIA#32595 c6, #32644 c30): 0.94431 is not
    0.94337. Only the spec's own `## Tolerances` row may leave it uncompared."""
    py = "  Monte-Carlo 0.94337  (10494 tirages autour de x)\n"
    rs = "  Monte-Carlo 0.94431  (10480 tirages autour de x)\n"
    b = nbci.build_conformance_entry(_repo(tmp_path, [_code([_stream(py)])],
                                          [_code([_stream(rs)])]), RS, PY)
    assert [d["id"] for d in b["divergences"]] == ["c0_text"]
    assert not any(s.startswith("c0_text:") for s in b["skipped"])


def test_an_extra_or_missing_result_line_stays_a_divergence(tmp_path):
    """Fail-closed: the noise rule never hides a line of the port's own."""
    b = nbci.build_conformance_entry(
        _repo(tmp_path, [_code([_stream("a = 1\nb = 2\n")])],
              [_code([_stream("a = 1\nb = 2\nc = 3\n")])]), RS, PY)
    assert [d["id"] for d in b["divergences"]] == ["c0_text"]
    assert "c = 3" in b["divergences"][0]["text"] and "en plus côté Rust" in b["divergences"][0]["text"]
    b2 = nbci.build_conformance_entry(
        _repo(tmp_path / "two", [_code([_stream("a = 1\nb = 2\n")])],
              [_code([_stream("a = 1\n")])]), RS, PY)
    assert "absente côté Rust" in b2["divergences"][0]["text"]


def test_divergence_names_every_differing_line():
    """17/12 (CoursIA#32522 c2): a 24-line table whose 8 rows printed `0` for
    `0.00` showed its first row only -- the revision fixed that row and failed
    on the next."""
    py = "\n".join(f"{k}  {k}.00  {k}.00" for k in range(20)) + "\n"
    rs = "\n".join(f"{k}  {k}  {k}.00" for k in range(20)) + "\n"
    text = nbci._diff_lines(py, rs)
    assert text.startswith("ligne 1 : « 0  0  0.00 » contre « 0  0.00  0.00 » côté Python")
    assert text.count("ligne ") == nbci.DIFF_LINES_MAX and "autre(s) ligne(s)" in text
    assert nbci._diff_lines(py, py) == "texte identique"
    assert nbci._first_diff(py, rs).startswith("ligne 1 : « 0  0  0.00 »")
    assert nbci._diff_lines("a\nb\n", "a\nx\nb\n") == "ligne 2 : « x » en plus côté Rust"
    assert nbci._diff_lines("a\nb\n", "a\n") == "ligne 2 : « b » côté Python, absente côté Rust"
    assert nbci._diff_lines("x = 1", "x = 2") == nbci._first_diff("x = 1", "x = 2")
    # after an inserted line, the common lines are not read as different
    assert nbci._diff_lines("a\nb\nc\n", "a\nx\nb\nc\n").count("ligne ") == 1


def test_sequence_keeps_the_lines_in_their_order(tmp_path):
    """The compared value is the first strictly identical line, wherever it
    sits: the pattern still walks the lines in order, nothing else between."""
    py = "Coherence : True\nx = 1\ny = 2\n"
    rs = "Coherence : true\nx = 1\ny = 2\n"
    wt = _repo(tmp_path, [_code([_stream(py)])], [_code([_stream(rs)])])
    assert nbci.build_conformance_entry(wt, RS, PY)["divergences"] == []
    pat = nbci.build_conformance_entry(wt, RS, PY)["entry"]["measures"][0]["sides"]["rust"]["pattern"]
    assert _checker_read(rs, pat) == "x = 1"
    # a line moved, added or dropped is not read
    assert _checker_read("Coherence : true\nx = 1\ny = 9\n", pat) is None
    assert _checker_read("x = 1\nCoherence : true\ny = 2\n", pat) is None
    assert _checker_read("Coherence : true\nx = 1\nz = 0\ny = 2\n", pat) is None
    # noise is read where it stands
    ok = "Coherence : true\n\r  0%|     | 0/10 [00:00<?, ?it/s]\rx = 1\nTiming: true\n\ny = 2\n"
    assert _checker_read(ok, pat) == "x = 1"


def test_stray_unit_stays_a_divergence_next_to_the_noise_rule(tmp_path):
    """The noise rule does not take over the `unit-result` gate's finding."""
    b = nbci.build_conformance_entry(
        _repo(tmp_path, [_code([_stream("W | coût\n1 | 3\n")])],
              [_code([_stream("W | coût\n1 | 3\n"), _result("()")])]), RS, PY)
    assert [d["id"] for d in b["divergences"]] == ["c0_text"]


def test_configuration_announcement_is_an_environment_banner(tmp_path):
    """CoursIA#32623 c2: each twin names the libraries it loaded -- the only
    finding left between an approved build and its PR."""
    assert nbci.is_env_banner("Configuration terminee: numpy, matplotlib, dataclasses, itertools\n")
    assert nbci.is_env_banner("Configuration terminée : pandas 2.2\n")
    assert nbci.is_env_banner("Configuration OK : SocialChoice 02 - Mariage Stable\n")
    assert not nbci.is_env_banner("Configuration valide : True\n")
    assert not nbci.is_env_banner("Configuration terminee: numpy\n" + "".join(f"l{k}\n" for k in range(7)))
    wt = _repo(tmp_path,
               [_code([_stream("Configuration terminee: numpy, matplotlib\n")]),
                _code([_stream("x = 1\n")])],
               [_code([_stream("Configuration terminee: myia_nb, rand, plotters\n")]),
                _code([_stream("x = 1\n")])])
    b = nbci.build_conformance_entry(wt, RS, PY)
    assert b["divergences"] == [] and [m["id"] for m in b["entry"]["measures"]] == ["c1_text"]


# ------------------------------------------ whitespace-only gaps (18/12)
# CoursIA#32577 c14: two lines of a 59-line census differed by ONE space in a column
# (« sigma = cdf   WSE » against « sigma = cdf  WSE ») and the finding quoted two
# 60-char windows the model had to eyeball. The contract does not move (exact text): a
# gap of whitespace alone is still a divergence -- it is SAID, and shown.


def test_a_whitespace_only_gap_is_said_and_stays_a_divergence(tmp_path):
    py = "Candidat  WSE   I1 fixe OK\n   sigma = cdf   WSE   I1 fixe OK\nTotal : 2\n"
    rs = "Candidat  WSE   I1 fixe OK\n   sigma = cdf  WSE   I1 fixe OK\nTotal : 2\n"
    wt = _repo(tmp_path, [_code([_stream(py)])], [_code([_stream(rs)])])
    b = nbci.build_conformance_entry(wt, RS, PY)
    assert [d["id"] for d in b["divergences"]] == ["c0_text"]
    text = b["divergences"][0]["text"]
    assert text.startswith(nbci.WS_ONLY_HEAD) and "écart d'espacement seul" in text
    assert ("ligne 2 : « ···sigma·=·cdf··WSE···I1·fixe·OK¶ » contre "
            "« ···sigma·=·cdf···WSE···I1·fixe·OK¶ » côté Python") in text
    assert "(colonne 15 : 3 espaces côté Python contre 2 espaces côté Rust)" in text
    # the contract: the strict measure is written and still reads two different texts
    assert [m["id"] for m in b["entry"]["measures"]] == ["c0_text"]
    pat = b["entry"]["measures"][0]["sides"]["rust"]["pattern"]
    assert _checker_read(py, pat) != _checker_read(rs, pat)
    assert not any(s.startswith("c0_text:") for s in b["skipped"])     # no noise measure


@pytest.mark.parametrize("py,rs,note", [
    ("a = 1\n  b = 2\n", "a = 1\nb = 2\n",
     "ligne 2 : « b·=·2¶ » contre « ··b·=·2¶ » côté Python "
     "(colonne 1 : 2 espaces côté Python contre rien côté Rust)"),
    ("a = 1\n\tb = 2\n", "a = 1\n  b = 2\n",
     "ligne 2 : « ··b·=·2¶ » contre « →b·=·2¶ » côté Python "
     "(colonne 1 : 1 tabulation côté Python contre 2 espaces côté Rust)"),
])
def test_an_indent_or_a_tab_is_a_whitespace_only_divergence(tmp_path, py, rs, note):
    b = nbci.build_conformance_entry(_repo(tmp_path, [_code([_stream(py)])],
                                          [_code([_stream(rs)])]), RS, PY)
    assert [d["id"] for d in b["divergences"]] == ["c0_text"]
    assert b["divergences"][0]["text"] == nbci.WS_ONLY_HEAD + note


def test_a_value_difference_is_never_read_as_whitespace(tmp_path):
    """CoursIA#32656 c3: -0.0555 is not -0.0556. A number is a result, never a blank."""
    py, rs = "Utilite finale: -0.0556\n", "Utilite finale: -0.0555\n"
    b = nbci.build_conformance_entry(_repo(tmp_path, [_code([_stream(py)])],
                                          [_code([_stream(rs)])]), RS, PY)
    assert [d["id"] for d in b["divergences"]] == ["c0_text"]
    assert b["divergences"][0]["text"] == \
        "ligne 1 : « …ilite finale: -0.0555 » contre « …ilite finale: -0.0556 » côté Python"
    assert nbci._ws_only(py, py.replace("5", "6")) is False


def test_a_blank_line_inside_a_measured_segment_is_said(tmp_path):
    """A blank line the port drops INSIDE a measured segment is whitespace alone: said,
    a divergence. Alone in a one-segment cell it is the 17/12 noise rule's (a sequence
    measure, not a divergence) -- pinned so the two rules are not conflated."""
    py = "Grille 1\nTemps moyen : 1.25 ms\na = 1\n\nb = 2\n"
    rs = "Grille 1\nTemps moyen : 0.031 ms\na = 1\nb = 2\n"
    b = nbci.build_conformance_entry(_repo(tmp_path, [_code([_stream(py)])],
                                          [_code([_stream(rs)])]), RS, PY)
    assert [d["id"] for d in b["divergences"]] == ["c0_seg2"]
    assert b["divergences"][0]["text"] == (nbci.WS_ONLY_HEAD
                                           + "ligne 2 : « ¶ » côté Python, absente côté Rust")
    one = nbci.build_conformance_entry(
        _repo(tmp_path / "one", [_code([_stream("a = 1\n\nb = 2\n")])],
              [_code([_stream("a = 1\nb = 2\n")])]), RS, PY)
    assert one["divergences"] == []
    # (the cell's own final newline counts as one blank line: the 17/12 wording)
    assert any("bruit ignoré : 2 ligne(s) vide(s)" in s for s in one["skipped"])


def test_whitespace_notes_name_whole_runs_whatever_the_alignment():
    """difflib may align the characters of a run any way; the note names the run."""
    assert nbci._ws_notes("sigma = cdf   WSE", "sigma = cdf  WSE") == \
        "colonne 12 : 3 espaces côté Python contre 2 espaces côté Rust"
    assert nbci._ws_notes("a\t b", "a  b") == \
        "colonne 2 : 1 espace + 1 tabulation côté Python contre 2 espaces côté Rust"
    assert nbci._ws_notes("a  b", "a  b") == ""
    many = nbci._ws_notes("".join(f"l{k}  " for k in range(9)), "".join(f"l{k} " for k in range(9)))
    assert many.count("colonne ") == nbci.WS_NOTES_MAX and "autre(s) écart(s)" in many


# ------------------------------------------ complete outputs of a failing cell
# CoursIA#32522: six revision rounds on formatting, each finding quoting 12 lines x
# 60-char windows of a cell the model never saw whole. A divergence now carries the
# COMPLETE outputs of its cell, bounded per side.


def test_a_divergence_carries_the_complete_outputs_of_its_cell(tmp_path):
    py = "En-tete\n" + "".join(f"ligne {k:02d} : {k}.00\n" for k in range(40))
    rs = py.replace("ligne 07 : 7.00", "ligne 07 : 7.01")
    wt = _repo(tmp_path, [_code([_stream(py)])], [_code([_stream(rs)])])
    (d,) = nbci.conformance_divergences(wt / PY, wt / RS)
    assert d["full"] == {"python": py, "rust": rs,
                         "python_chars": len(py), "rust_chars": len(rs)}
    # the integration entry carries them too (the gate reads it through the module)
    assert nbci.build_conformance_entry(wt, RS, PY)["divergences"] == [d]


def test_bounded_full_keeps_head_and_tail_and_says_the_cut():
    assert nbci.bounded_full("ab" * 3000) == "ab" * 3000                 # fits: whole
    assert nbci.bounded_full("a" * 3000 + "b" * 4001) == \
        "a" * 3000 + "\n… 1001 caractères omis …\n" + "b" * 3000
    assert nbci.bounded_full("") == "" and nbci.bounded_full(None) == ""


def test_a_long_cell_is_bounded_per_side_in_the_complete_outputs(tmp_path):
    py = "x = 1\n" * 1400 + "fin : 9\n"            # 8408 chars
    rs = "x = 1\n" * 1400 + "fin : 8\n"
    wt = _repo(tmp_path, [_code([_stream(py)])], [_code([_stream(rs)])])
    (d,) = nbci.conformance_divergences(wt / PY, wt / RS)
    full = d["full"]
    assert full["python_chars"] == len(py) and full["rust_chars"] == len(rs)
    assert full["python"] == "x = 1\n" * 500 + "\n… 2408 caractères omis …\n" + \
        py[len(py) - nbci.CONFORMANCE_FULL_CAP // 2:]
    assert "fin : 9" in full["python"] and "fin : 8" in full["rust"]


def test_the_complete_outputs_go_to_the_first_failing_cells_only(tmp_path):
    n = nbci.CONFORMANCE_FULL_CELLS_MAX + 2
    wt = _repo(tmp_path, [_code([_stream(f"v = {k}\n")]) for k in range(n)],
               [_code([_stream(f"v = {k + 1}\n")]) for k in range(n)])
    divs = nbci.conformance_divergences(wt / PY, wt / RS)
    assert len(divs) == n                        # every cell still fails
    assert [d["cell"] for d in divs if "full" in d] == list(range(nbci.CONFORMANCE_FULL_CELLS_MAX))


def test_an_empty_rust_cell_keeps_its_message_and_an_empty_complete_side(tmp_path):
    b = nbci.build_conformance_entry(_repo(tmp_path, [_code([_stream("a = 1\n")])],
                                          [_code([])]), RS, PY)
    (d,) = b["divergences"]
    assert d["text"] == "la cellule Rust n'imprime rien"
    assert d["full"]["rust"] == "" and d["full"]["rust_chars"] == 0
    assert d["full"]["python"] == "a = 1\n"


def test_an_integration_record_keeps_the_findings_not_the_texts(tmp_path):
    """The complete outputs serve the stage-3 repair prompt; a plan, a record or a
    trace summary keeps the finding alone."""
    wt = _repo(tmp_path, [_code([_stream("a = 1\nb = 2\n")])], [_code([_stream("a = 1\nb = 3\n")])])
    plan = nbci.plan_conformance(wt, RS, PY)
    assert "full" in plan["divergences"][0]
    slim = nbci._conformance_summary(plan)
    assert set(slim["divergences"][0]) == {"id", "cell", "text"}
    assert slim["divergences"][0]["text"] == plan["divergences"][0]["text"]
    assert "full" not in nbci.render_conformance_yaml(nbci.build_conformance_entry(wt, RS, PY))


def test_gate_record_carries_the_complete_outputs_of_the_failing_cells(tmp_path):
    nbcd = _driver()
    py, rs = "a = 1\nb = 2\n", "a = 1\nb = 3\n"
    src = _nb(tmp_path / "twin.ipynb", [_code([_stream(py)])])
    built = _nb(tmp_path / "built.ipynb", [_code([_stream(rs)])], "rust")
    g = nbcd.rust_conformance_gate(src, built)
    rows = [{"cell": 0, "python": py, "rust": rs, "python_chars": 12, "rust_chars": 12}]
    assert g["detail"]["full"] == rows and list(g["detail"])[-1] == "full"
    assert nbcd.conformance_full_outputs({"gates": [g]}) == rows
    assert nbcd.conformance_full_outputs({"gates": [g]}, cells=[0]) == rows
    assert nbcd.conformance_full_outputs({"gates": [g]}, cells=[3]) == []
    assert nbcd.conformance_full_outputs({"gates": [g | {"ok": True}]}) == []
    old = {"gates": [g | {"detail": {k: v for k, v in g["detail"].items() if k != "full"}}]}
    assert nbcd.conformance_full_outputs(old) == []           # a trace recorded before
    assert nbcd.CONFORMANCE_FULL_TITLE not in nbcd.revision_prompt(
        {"title": "T", "body": "B"}, "V", nbcd.gate_repair_findings(old),
        conformance_full=nbcd.conformance_full_outputs(old))
    assert nbcd.conformance_full_outputs({}) == []


def test_revision_prompt_shows_the_complete_outputs_under_the_findings(tmp_path):
    nbcd = _driver()
    py, rs = "a = 1\nb = 2\n", "a = 1\nb = 3\n"
    src = _nb(tmp_path / "twin.ipynb", [_code([_stream(py)])])
    built = _nb(tmp_path / "built.ipynb", [_code([_stream(rs)])], "rust")
    rec = {"gates": [nbcd.rust_conformance_gate(src, built)]}
    p = nbcd.revision_prompt({"title": "T", "body": "B"}, "VUE", nbcd.gate_repair_findings(rec),
                             conformance_full=nbcd.conformance_full_outputs(rec))
    constats, full, rules = (p.index("## Constats du vérificateur"),
                             p.index("## " + nbcd.CONFORMANCE_FULL_TITLE), p.index("## Règles"))
    assert constats < full < rules
    section = p[full:rules]
    assert "### Cellule 0 — référence Python (12 caractères)\n\n````text\na = 1\nb = 2\n````" in section
    assert "### Cellule 0 — sortie Rust actuelle (12 caractères)\n\n````text\na = 1\nb = 3\n````" in section
    assert "\n… " not in section                     # no cut inside a 12-character text
    bare = nbcd.revision_prompt({"title": "T", "body": "B"}, "VUE", [], conformance_full=[])
    assert nbcd.CONFORMANCE_FULL_TITLE not in bare


def test_the_complete_outputs_block_survives_backticks_and_says_an_empty_side():
    nbcd = _driver()
    block = nbcd.conformance_full_block([
        {"cell": 3, "python": "```\nx\n```\n", "rust": "", "python_chars": 10, "rust_chars": 0},
        {"cell": 4, "python": "`````\ny\n", "rust": "b\n", "python_chars": 8, "rust_chars": 2}])
    assert "### Cellule 3 — référence Python (10 caractères)\n\n````text\n```\nx\n```\n````" in block
    assert "### Cellule 3 — sortie Rust actuelle (0 caractères)\n\n(la cellule Rust n'imprime rien)" in block
    # one backtick more than the longest run of the text: the text cannot close its fence
    assert "``````text\n`````\ny\n``````" in block
    assert "### Cellule 4 — sortie Rust actuelle (2 caractères)\n\n````text\nb\n````" in block
    assert block.startswith("## " + nbcd.CONFORMANCE_FULL_TITLE + "\n\n") and block.endswith("\n\n")
    assert nbcd.conformance_full_block([]) == "" and nbcd.conformance_full_block(None) == ""
    assert nbcd.conformance_full_block(["junk"]) == ""


def test_a_whitespace_finding_names_the_gap_and_the_complete_outputs_section(tmp_path):
    nbcd = _driver()
    py = "WSE   I1 fixe OK\n   sigma = cdf   WSE   I1 fixe OK\n"
    rs = "WSE   I1 fixe OK\n   sigma = cdf  WSE   I1 fixe OK\n"
    src = _nb(tmp_path / "twin.ipynb", [_code([_stream(py)])])
    built = _nb(tmp_path / "built.ipynb", [_code([_stream(rs)])], "rust")
    (f,) = nbcd.gate_repair_findings({"gates": [nbcd.rust_conformance_gate(src, built)]})
    assert f["cell"] == 0 and f["severity"] == "major"
    assert "écart d'espacement seul" in f["detail"]
    assert "l'écart tient aux seuls blancs" in f["detail"]
    assert "section « Sorties complètes »" in f["detail"]
    # the finding SAYS the gap and the section, it does not quote the texts: they stay
    # in the gate's record
    assert "sigma = cdf" not in f["detail"]
    # a value gap gets the section pointer, never the whitespace clause
    src2 = _nb(tmp_path / "twin2.ipynb", [_code([_stream("Utilite finale: -0.0556\n")])])
    built2 = _nb(tmp_path / "built2.ipynb", [_code([_stream("Utilite finale: -0.0555\n")])], "rust")
    (f2,) = nbcd.gate_repair_findings({"gates": [nbcd.rust_conformance_gate(src2, built2)]})
    assert "écart d'espacement" not in f2["detail"] and "seuls blancs" not in f2["detail"]
    assert "section « Sorties complètes »" in f2["detail"]


# ------------------------------------------ leading version-banner lines (18/12)
# CoursIA#32577 c1: Python prints `numpy 2.5.2 | matplotlib 3.10.8`, the Rust port
# `Tete compilee : myia_nb 0.1.0, num-rational 0.4.2, plotters 0.3.7`. Each twin names
# ITS OWN environment; neither shape was read by `is_env_banner`. Leading banner lines
# are dropped from BOTH sides (at most ENV_BANNER_MAX_LINES), named in `skipped`, and
# the rest of the cell stays strictly compared -- the skip sits in the measure pattern
# itself, so the repo checker (which replays it on the FULL outputs) forgives exactly
# what the gate did not measure.

PY_BANNER = "numpy 2.5.2 | matplotlib 3.10.8\n"
RS_BANNER = ("Tete compilee : myia_nb 0.1.0, num-rational 0.4.2, plotters 0.3.7 "
             "(evcxr, line_series)\n")
BANNER_NOTE = ("c0: lignes d'environnement (versions) en tête, non mesurées "
               "(1 côté Python, 1 côté Rust)")


@pytest.mark.parametrize("line,banner", [
    ("numpy 2.5.2 | matplotlib 3.10.8", True),
    ("Tete compilee : myia_nb 0.1.0, num-rational 0.4.2, plotters 0.3.7 (evcxr, line_series)", True),
    ("Python 3.13.16, stdlib only", True),
    ("Z3 version : 4.16.0", True),
    ("Environnement pret : .NET=10.0.16, SDK 17.0.0", True),
    ("demo 1.26.4", False),                        # ONE version pair: a datum, not a banner
    ("numpy 1.26.4", True),                        # a KNOWN library alone on its line is one
    ("numpy 1.26.4 : score=123", False),           # ... and only alone: the rest is a result
    ("Tete compilee : myia_nb 0.1.0", False),
    ("Utilité finale: -0.0556", False),
    ("x = 1.5, y = 2.5", False),                   # two decimals, no name: a result
    ("Score : 3.25", False),
])
def test_banner_line_detector(line, banner):
    assert bool(nbci.ENV_BANNER_LINE_RE.search(line)) is banner


def test_leading_version_banners_are_dropped_from_both_sides_and_said(tmp_path):
    py = PY_BANNER + "Utilite finale: -0.0556\n"
    rs = RS_BANNER + "Utilite finale: -0.0556\n"
    wt = _repo(tmp_path, [_code([_stream(py)])], [_code([_stream(rs)])])
    b = nbci.build_conformance_entry(wt, RS, PY)
    assert b["divergences"] == []
    assert [m["id"] for m in b["entry"]["measures"]] == ["c0_text"]
    assert b["skipped"] == [BANNER_NOTE]
    # the skip is IN the measure, read on the FULL outputs: the checker reads the same
    # text on both sides without the banner
    _assert_checker_reads_back(wt, b)
    pat = b["entry"]["measures"][0]["sides"]["python"]["pattern"]
    assert pat.startswith(r"\A" + nbci.LEAD_BANNER_SKIP)
    assert _checker_read(py, pat) == _checker_read(rs, pat) == "Utilite finale: -0.0556"


def test_a_leading_banner_covers_no_result_line(tmp_path):
    py = PY_BANNER + "Utilite finale: -0.0556\n"
    rs = RS_BANNER + "Utilite finale: -0.0555\n"
    wt = _repo(tmp_path, [_code([_stream(py)])], [_code([_stream(rs)])])
    b = nbci.build_conformance_entry(wt, RS, PY)
    (d,) = b["divergences"]
    assert d["id"] == "c0_text"
    # line 2: the number of the PRINTED output, the banner counted
    assert d["text"] == ("ligne 2 : « …ilite finale: -0.0555 » contre "
                         "« …ilite finale: -0.0556 » côté Python")
    assert b["skipped"] == [BANNER_NOTE]
    assert "full" in d and d["full"]["python"] == py and d["full"]["rust"] == rs
    pat = b["entry"]["measures"][0]["sides"]["rust"]["pattern"]
    assert _checker_read(py, pat) == "Utilite finale: -0.0556"
    assert _checker_read(rs, pat) == "Utilite finale: -0.0555"
    # the banner itself is not what the measure compares: another banner on the Rust
    # side changes nothing
    rs2 = "Rust 1.90.0, plotters 0.3.7 (evcxr)\nUtilite finale: -0.0556\n"
    wt2 = _repo(tmp_path / "two", [_code([_stream(py)])], [_code([_stream(rs2)])])
    assert nbci.build_conformance_entry(wt2, RS, PY)["divergences"] == []


def test_rust_printing_only_its_banner_under_a_result_still_fails(tmp_path):
    wt = _repo(tmp_path, [_code([_stream(PY_BANNER + "Utilite finale: -0.0556\n")])],
               [_code([_stream(RS_BANNER)])])
    b = nbci.build_conformance_entry(wt, RS, PY)
    (d,) = b["divergences"]
    assert d["text"] == ("la cellule Rust n'imprime rien hors la (les) ligne(s) "
                         "d'environnement en tête")
    assert d["full"]["rust"] == RS_BANNER and b["skipped"] == [BANNER_NOTE]


def test_a_result_line_is_never_a_leading_banner():
    for first in ("Utilité finale: -0.0556", "Tete compilee : myia_nb 0.1.0",
                  "demo 1.26.4", "Monte-Carlo 0.94337  (10494 tirages autour de x)"):
        text = first + "\nTotal : 3\n"
        assert nbci.drop_leading_env_banner(text) == (text, 0, 0), first
    assert nbci.drop_leading_env_banner(PY_BANNER + "x = 1\n") == ("x = 1\n", 1, 1)
    # blank lines around the banner go with it: 5 printed lines before the result
    assert nbci.drop_leading_env_banner("\n\n" + PY_BANNER + "\n\nx = 1\n") == ("x = 1\n", 1, 5)


def test_the_leading_banner_is_bounded_by_env_banner_max_lines():
    libs = [f"lib{k} 1.0.{k}, tool{k} 2.0.{k}" for k in range(nbci.ENV_BANNER_MAX_LINES + 1)]
    text = "\n".join(libs) + "\nfin : 1\n"
    rest, banners, lines = nbci.drop_leading_env_banner(text)
    assert (banners, lines) == (nbci.ENV_BANNER_MAX_LINES, nbci.ENV_BANNER_MAX_LINES)
    assert rest == libs[nbci.ENV_BANNER_MAX_LINES] + "\nfin : 1\n"     # the 7th stays measured


def test_a_version_list_cell_is_a_whole_cell_banner_in_the_unread_shape(tmp_path):
    """CoursIA#32577 c1: the WHOLE Python output is `numpy 2.5.2 | matplotlib 3.10.8`."""
    wt = _repo(tmp_path, [_code([_stream(PY_BANNER)]), _code([_stream("x = 1\n")])],
               [_code([_stream(RS_BANNER)]), _code([_stream("x = 1\n")])])
    b = nbci.build_conformance_entry(wt, RS, PY)
    assert b["divergences"] == [] and [m["id"] for m in b["entry"]["measures"]] == ["c1_text"]
    assert b["skipped"] == ["c0: bannière d'environnement (versions) côté Python, non mesurée"]
    assert ("#   - c0: bannière d'environnement (versions) côté Python, non mesurée"
            in nbci.render_conformance_yaml(b))


def test_a_banner_then_noise_keeps_the_sequence_measure_readable_on_the_full_outputs(tmp_path):
    py = PY_BANNER + "Entrainement..." + _bar(0) + _bar(50) + "\n\nResultat : 0.3333\n\nConverge : True\n"
    rs = RS_BANNER + "Entrainement...\nResultat : 0.3333\nConverge : true\n"
    wt = _repo(tmp_path, [_code([_stream(py)])], [_code([_stream(rs)])])
    b = nbci.build_conformance_entry(wt, RS, PY)
    assert b["divergences"] == []
    assert [m["id"] for m in b["entry"]["measures"]] == ["c0_text"]
    _assert_checker_reads_back(wt, b)
    assert BANNER_NOTE in b["skipped"]
    note = next(s for s in b["skipped"] if s.startswith("c0_text:"))
    assert "séquence de 3 ligne(s)" in note and "2 barre(s) de progression" in note
    assert "casse des booléens ignorée" in note
    # the sequence is anchored after the skip: a line of the port's own is not read
    pat = b["entry"]["measures"][0]["sides"]["rust"]["pattern"]
    assert _checker_read(rs + "x = 9\n", pat) is None


def test_a_leading_banner_with_duration_segments_reads_back(tmp_path):
    py = PY_BANNER + "Grille 1\nTemps moyen : 1.25 ms\nTotal OK\n"
    rs = RS_BANNER + "Grille 1\nTemps moyen : 0.031 ms\nTotal OK\n"
    wt = _repo(tmp_path, [_code([_stream(py)])], [_code([_stream(rs)])])
    b = nbci.build_conformance_entry(wt, RS, PY)
    assert b["divergences"] == []
    assert [m["id"] for m in b["entry"]["measures"]] == ["c0_seg1", "c0_seg2"]
    _assert_checker_reads_back(wt, b)
    assert BANNER_NOTE in b["skipped"]
    assert _checker_read(rs, b["entry"]["measures"][1]["sides"]["rust"]["pattern"]) == "Total OK"


def test_rust_hygiene_rejects_replayed_python_banner(tmp_path):
    """CoursIA#33651, cell 1: the port printed the Python import banner verbatim."""
    rust_hygiene_gate = _driver().rust_hygiene_gate

    banner = "imports OK : numpy 2.4.4\n"
    wt = _repo(tmp_path, [_code([_stream(banner)])], [_code([_stream(banner)])])
    gate = rust_hygiene_gate(wt / PY, wt / RS)
    assert not gate["ok"]
    assert [(f["cell"], f["rule"]) for f in gate["detail"]["findings"]] == [(0, "python-banner")]
    _nb(wt / RS, [_code([_stream("Rust, bibliothèque standard seule\n")])], "rust")
    assert rust_hygiene_gate(wt / PY, wt / RS)["ok"]


def test_figure_stream_divergence_is_not_hidden_by_image(tmp_path):
    fig = {"output_type": "display_data", "metadata": {}, "data": {"image/png": "x"}}
    wt = _repo(tmp_path, [_code([_stream("n = 3\n"), fig])], [_code([_stream("n = 4\n")])])
    assert [d["id"] for d in nbci.conformance_divergences(wt / PY, wt / RS)] == ["c0_figure"]


# ------------------------------------------- the entry follows a revision (22/12)

def _g(wt, *args, author="nb-coder"):
    out = subprocess.run(["git", "-C", str(wt), "-c", f"user.name={author}", "-c", "user.email=a@a.invalid",
                          "-c", "core.autocrlf=false", *args], capture_output=True, text=True, encoding="utf-8")
    assert out.returncode == 0, out.stderr
    return out.stdout


def _delivered(tmp_path, entry_on_main=False, spec_body=None):
    """A delivered port: `origin/main` holds the Python twin, the branch the port and its entry."""
    py = "ok : 1\nlongueur : 2.5\n"
    wt = _repo(tmp_path, [_code([_stream(py)]), _code([_stream("b : 2\n")])],
               [_code([_stream(py)]), _code([_stream("b : 2\n")])])
    _g(wt, "init", "-q", "-b", "main")
    plan = nbci.plan_conformance(wt, RS, PY, spec_body=spec_body)
    if entry_on_main:
        nbci.apply_conformance(plan)
    _g(wt, "add", "--", *([PY] if not entry_on_main else ["."]))
    _g(wt, "commit", "-q", "-m", "base", author="somebody")
    _g(wt, "update-ref", "refs/remotes/origin/main", "HEAD")
    nbci.apply_conformance(plan)
    _g(wt, "add", "-A")
    if not entry_on_main:
        _g(wt, "commit", "-q", "-m", "S-01 — portage")
    return wt, wt / nbci.conformance_file(RS)


def _revise(wt):
    """The Python cell 1 now reads as an environment banner: a fresh entry drops its measure."""
    _nb(wt / PY, [_code([_stream("ok : 1\nlongueur : 2.5\n")]), _code([_stream("Python 3.13.1, numpy 2.4.4\n")])])


def test_a_revision_regenerates_the_entry_its_own_delivery_wrote(tmp_path):
    wt, entry = _delivered(tmp_path)
    assert nbci.plan_conformance(wt, RS, PY)["why"] == "entry already present"     # nothing moved
    _revise(wt)
    plan = nbci.plan_conformance(wt, RS, PY)
    assert plan["todo"] and plan["regenerated"] and nbci.apply_conformance(plan)
    text = entry.read_text(encoding="utf-8")
    assert "id: c0_text" in text and "id: c1_text" not in text
    assert "c1: bannière d'environnement" in text
    _g(wt, "add", "-A"), _g(wt, "commit", "-q", "-m", "S-01 — portage")            # a second revision
    assert nbci.plan_conformance(wt, RS, PY)["why"] == "entry already present"


@pytest.mark.parametrize("hand", ["committed", "uncommitted", "on-main"])
def test_an_entry_another_hand_touched_is_kept(tmp_path, hand):
    wt, entry = _delivered(tmp_path, entry_on_main=hand == "on-main")
    if hand != "on-main":
        entry.write_text(entry.read_text(encoding="utf-8").replace("tolerance: 0", "tolerance: 0.5"), encoding="utf-8")
    if hand == "committed":
        _g(wt, "commit", "-q", "-am", "API gap", author="reviewer")
    before = entry.read_bytes()
    _revise(wt)
    plan = nbci.plan_conformance(wt, RS, PY)
    assert plan == {"todo": False, "file": nbci.conformance_file(RS).as_posix(), "why": "entry already present"}
    assert not nbci.apply_conformance(plan) and entry.read_bytes() == before


# ------------------------------------------- a kept entry the spec has moved past (ms#2304)

_SPEC_READ = ("## Tolerances\n\n"
              "| Cellule (source) | Grandeur comparee | Tolerance | Compare a |\n"
              "|---|---|---|---|\n"
              "| 0 | resultat | egalite stricte | sortie Python cellule 0 |\n")
_SPEC_EDITED = _SPEC_READ.replace("egalite stricte", "forme seulement")


@pytest.mark.parametrize("hand", ["committed", "on-main"])
def test_a_kept_entry_is_said_stale_once_its_tolerance_rows_are_edited(tmp_path, hand):
    wt, entry = _delivered(tmp_path, entry_on_main=hand == "on-main", spec_body=_SPEC_READ)
    if hand == "committed":
        entry.write_text(entry.read_text(encoding="utf-8") + "# relu\n", encoding="utf-8")
        _g(wt, "commit", "-q", "-am", "relecture", author="reviewer")
    rel = nbci.conformance_file(RS).as_posix()
    kept = {"todo": False, "file": rel, "why": "entry already present"}
    # the same body, as GitHub may give it back (CRLF), edited outside the table (a
    # progress list, a comment appended), and a run that read no body
    elsewhere = "## Lot\n\n- [x] S-01\n\n" + _SPEC_READ + "\n## Contrat\n\nLe solveur aboutit.\n"
    for body in (_SPEC_READ, _SPEC_READ.replace("\n", "\r\n"), elsewhere, None):
        assert nbci.plan_conformance(wt, RS, PY, spec_body=body) == kept
    before = entry.read_bytes()
    plan = nbci.plan_conformance(wt, RS, PY, spec_body=_SPEC_EDITED)
    assert plan["stale_vs_spec"] is True and plan["file"] == rel
    assert plan["why"].startswith("registry entry stale vs spec")
    assert not nbci.apply_conformance(plan) and entry.read_bytes() == before


def test_an_entry_that_records_no_spec_is_never_said_stale(tmp_path):
    wt, entry = _delivered(tmp_path, entry_on_main=True)          # generated without a body
    assert "Empreinte des lignes de tolérance" not in entry.read_text(encoding="utf-8")
    plan = nbci.plan_conformance(wt, RS, PY, spec_body=_SPEC_EDITED)
    assert plan["why"] == "entry already present" and "stale_vs_spec" not in plan
