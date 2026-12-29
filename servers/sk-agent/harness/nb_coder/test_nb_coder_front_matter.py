"""The Quarto front-matter cell at the head of a Python notebook (22/12, CoursIA#33150).

46 Python notebooks gained a `raw` cell at index 0, their C# and Rust twins none. An approved
port of one of them was refused as `source-drifted:structure`, and every `cell:` of the
registry pointed one cell too early. The harness numbers cells without that cell and writes
the raw index in the registry only.
"""
import importlib.util
import json
import subprocess
from pathlib import Path

import pytest

_HERE = Path(__file__).resolve().parent


def _load(name):
    spec = importlib.util.spec_from_file_location(f"{name}_fm", _HERE / f"{name}.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


fm = _load("nb_coder_front_matter")
nbdr = _load("nb_coder_drift")
nbci = _load("nb_coder_integrate")

FAMILY = "MyIA.AI.Notebooks/Demo"
PY = f"{FAMILY}/Demo-01-Thing-Python.ipynb"
RS = f"{FAMILY}/Demo-01-Thing-Rust.ipynb"
CS = f"{FAMILY}/Demo-01-Thing-CSharp.ipynb"
VIGNETTE = {"cell_type": "raw", "id": "quarto-vignette", "metadata": {},
            "source": ["---\n", "image: assets/vignettes/Demo-01-Thing-Python.png\n", "---"]}


def _md(text="# t"):
    return {"cell_type": "markdown", "source": text, "metadata": {}}


def _code(out, src="x"):
    return {"cell_type": "code", "source": src, "metadata": {}, "execution_count": 1,
            "outputs": [{"output_type": "stream", "name": "stdout", "text": out}] if out else []}


def _nb(cells, language="python"):
    return {"cells": cells, "nbformat": 4, "nbformat_minor": 5,
            "metadata": {"kernelspec": {"language": language, "name": language}}}


def _write(path: Path, nb: dict) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(nb, ensure_ascii=False, indent=1), encoding="utf-8")
    return path


BASE = [_md(), _code("a 1\n"), _md("## Suite"), _code("b 2\n")]


def test_only_a_leading_yaml_raw_cell_is_front_matter():
    assert fm.front_matter_count(_nb([VIGNETTE, *BASE])) == 1
    assert fm.front_matter_count(_nb(BASE)) == 0
    assert fm.front_matter_count(_nb([_md(), VIGNETTE])) == 0
    latex = {"cell_type": "raw", "metadata": {}, "source": "\\newpage"}
    assert fm.front_matter_count(_nb([latex, *BASE])) == 0
    assert fm.front_matter_count(None) == 0
    nb = _nb(BASE)
    assert fm.without_front_matter(nb) is nb
    assert fm.without_front_matter(_nb([VIGNETTE, *BASE]))["cells"] == BASE


def _sh(*argv, cwd):
    return subprocess.run(argv, cwd=str(cwd), capture_output=True, text=True, encoding="utf-8",
                          errors="replace", check=True).stdout.strip()


def _repo(tmp_path, old, new):
    r = tmp_path / "repo"
    r.mkdir()
    _sh("git", "init", "-q", cwd=r)
    _sh("git", "config", "user.email", "t@t.invalid", cwd=r)
    _sh("git", "config", "user.name", "t", cwd=r)
    shas = []
    for nb in (old, new):
        _write(r / PY, nb)
        _sh("git", "add", "-A", cwd=r)
        _sh("git", "commit", "-qm", "x", cwd=r)
        shas.append(_sh("git", "rev-parse", "HEAD", cwd=r))
    _sh("git", "update-ref", "refs/remotes/origin/main", shas[1], cwd=r)
    return r, shas[0]


def test_a_vignette_on_main_does_not_make_the_port_stale(tmp_path):
    r, base = _repo(tmp_path, _nb(BASE), _nb([VIGNETTE, *BASE]))
    rec = nbdr.source_drift(r, base, PY)
    assert rec["drift"] == "markdown-only" and "inserted" not in rec


def test_a_real_change_under_the_vignette_is_still_seen(tmp_path):
    changed = [*BASE[:3], _code("b 3\n")]
    r, base = _repo(tmp_path, _nb(BASE), _nb([VIGNETTE, *changed]))
    assert nbdr.source_drift(r, base, PY)["drift"] == "code"


def test_a_markdown_cell_added_with_the_vignette_keeps_the_port_numbering(tmp_path):
    grown = [*BASE[:2], _md("lecture"), *BASE[2:]]
    r, base = _repo(tmp_path, _nb(BASE), _nb([VIGNETTE, *grown]))
    rec = nbdr.source_drift(r, base, PY)
    assert rec["drift"] == "markdown-added" and rec["inserted"] == [2]
    port = nbdr.graft_markdown(_nb(BASE), nbdr.notebook_at(r, base, PY),
                               nbdr.notebook_at(r, "origin/main", PY))
    assert [c["cell_type"] for c in port["cells"]] == [c["cell_type"] for c in grown]


def _tree(tmp_path, py, rs, cs=None):
    _write(tmp_path / PY, _nb(py))
    _write(tmp_path / RS, _nb(rs, "rust"))
    if cs is not None:
        _write(tmp_path / CS, _nb(cs, "C#"))
    return tmp_path


def _cells(built, side):
    return [m["sides"][side]["cell"] for m in built["entry"]["measures"]
            if "cell" in m["sides"][side]]


def test_the_registry_holds_raw_indices_and_narrative_ids(tmp_path):
    wt = _tree(tmp_path, [VIGNETTE, *BASE], BASE)
    built = nbci.build_conformance_entry(wt, RS, PY)
    assert built["divergences"] == []
    assert [m["id"] for m in built["entry"]["measures"]] == ["c1_text", "c3_text"]
    assert _cells(built, "python") == [2, 4] and _cells(built, "rust") == [1, 3]
    text = nbci.render_conformance_yaml(built)
    assert "Le carnet Python s'ouvre sur 1 cellule(s) `raw` de vignette" in text
    yaml = pytest.importorskip("yaml")
    (entry,) = yaml.safe_load(text)
    assert entry["measures"][0]["sides"]["python"]["cell"] == 2


def test_without_a_vignette_nothing_moves(tmp_path):
    built = nbci.build_conformance_entry(_tree(tmp_path, BASE, BASE), RS, PY)
    assert _cells(built, "python") == _cells(built, "rust") == [1, 3]
    assert built["shift"] == {} and "vignette" not in nbci.render_conformance_yaml(built)


def test_each_side_has_its_own_shift(tmp_path):
    built = nbci.build_conformance_entry(
        _tree(tmp_path, BASE, BASE, [VIGNETTE, *BASE]), RS, PY)
    assert built["shift"] == {"csharp": 1}
    assert set(_cells(built, "csharp")) == {2, 4} and set(_cells(built, "python")) == {1, 3}


def _driver():
    pytest.importorskip("mcp")
    return _load("nb_coder_driver")


def test_the_build_reads_the_source_without_its_vignette(tmp_path):
    nbcd = _driver()
    src = _write(tmp_path / "wt" / PY, _nb([VIGNETTE, *BASE]))
    view = nbcd.source_view(src, tmp_path / "src-view-1.ipynb")
    assert view != src and json.loads(view.read_text(encoding="utf-8"))["cells"] == BASE
    rec = {"create_mode": {"source": PY}}
    assert nbcd.source_origin(rec, tmp_path / "wt", view) == tmp_path / "wt" / PY
    built = _write(tmp_path / "built.ipynb", _nb(BASE, "rust"))
    gate = nbcd.rust_conformance_gate(view, built)
    assert gate["ok"] is True and gate["detail"]["compared"] == 2


def test_a_source_without_a_vignette_is_read_in_place(tmp_path):
    nbcd = _driver()
    src = _write(tmp_path / PY, _nb(BASE))
    assert nbcd.source_view(src, tmp_path / "view.ipynb") == src
    assert not (tmp_path / "view.ipynb").exists()
    assert nbcd.source_origin({"create_mode": True}, tmp_path, src) == src


def test_a_spec_numbers_the_cells_of_a_vignetted_source_as_the_port_does():
    bs = importlib.util.module_from_spec(importlib.util.spec_from_file_location(
        "nb_coder_blank_spec_fm", _HERE / "nb_coder_blank_spec.py"))
    import sys
    sys.modules[bs.__name__] = bs            # its dataclasses look their module up
    bs.__spec__.loader.exec_module(bs)

    class Tree:
        def blob(self, path):
            return "0" * 40, json.dumps(_nb([VIGNETTE, *BASE])).encode()

        def exists(self, path):
            return False

        def list_dir(self, path):
            return []
    m = bs.measure(Tree(), {"file": "x", "source": PY, "target": RS})
    assert [i for i, _ in bs.code_cells(m.nb)] == [1, 3]
