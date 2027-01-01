#!/usr/bin/env python3
"""Tests of the data-read rules of the blank-spec generator (ms#2132).

A page that ports a notebook reading a data file must name the file, say how the name resolves,
say where the file sits on the ref, and refuse the spec when the file is on no path of the ref.
Synthetic notebooks and a fake tree: no git, no network.
"""
from __future__ import annotations

import importlib.util
import hashlib
import json
import sys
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

SPEC = {"file": "search-07", "title": "Parité C# : Search-07-Demo", "grain": "parite-csharp/search",
        "parent": 26070, "source": SRC, "target": CS, "objet": "Porter le carnet.",
        "notes": ["Note propre au carnet."]}


def code(src: str) -> dict:
    return {"cell_type": "code", "source": src, "outputs": [], "metadata": {}, "execution_count": 1}


def md(src: str) -> dict:
    return {"cell_type": "markdown", "source": src, "metadata": {}}


def notebook(*cells) -> dict:
    return {"cells": list(cells), "metadata": {}, "nbformat": 4, "nbformat_minor": 5}


class FakeTree:
    """The reader of the ref: the paths it holds, and the text of the notebooks it holds."""

    def __init__(self, paths=(), blobs=None) -> None:
        self.paths = list(paths)
        self.blobs = dict(blobs or {})

    def all_paths(self) -> list[str]:
        return self.paths

    def exists(self, path: str) -> bool:
        return path in self.paths or path in self.blobs

    def blob(self, path: str) -> tuple[str, str]:
        if path not in self.blobs:
            raise bs.SpecError(f"{path} is not on origin/main")
        return "b" * 40, self.blobs[path]

    def list_dir(self, folder: str) -> list[str]:
        return [p.rsplit("/", 1)[-1] for p in self.paths if p.startswith(folder.rstrip("/") + "/")]


def ctx(lang="csharp") -> "bs.Context":
    return bs.Context(lang=bs.LANGS[lang], ref="origin/main", ref_sha="abcdef1234", today="28/11")


def measure(nb, tree=None, names=()) -> "bs.Measure":
    return bs.Measure(sha="0123456789abcdef0123", nb=nb, target_on_ref=False, rust_on_ref=False,
                      csharp_on_ref=False, folder_names=list(names), tree=tree)


# ---- rule 1: the bullet names the cells, the names and the rule that resolves them ----------------

def test_a_data_read_is_named_with_its_cell_and_its_resolution():
    nb = notebook(md("# Search-07"),
                  code("import pandas as pd"),
                  code("df = pd.read_csv(Path('data') / 'x.csv')"))
    reads = bs.detect_data_reads(nb)
    assert reads == [{"cell": 2, "name": "data/x.csv", "resolution": "relatif au répertoire courant",
                      "kind": "data"}]


def test_a_path_built_on_its_own_is_read_too():
    nb = notebook(code("p = Path('data') / 'x.csv'"), code("df = pd.read_csv(p)"))
    assert [r["name"] for r in bs.detect_data_reads(nb)] == ["data/x.csv"]


def test_a_path_relative_to_the_notebook_folder_says_so():
    nb = notebook(code("p = Path(__file__).parent / 'traces' / 'x.csv'"))
    reads = bs.detect_data_reads(nb)
    assert reads[0]["name"] == "traces/x.csv"
    assert reads[0]["resolution"] == "relatif au dossier du carnet"


def test_the_bullet_names_the_cell_the_name_and_the_resolution():
    nb = notebook(md("# Search-07"), code("df = pd.read_csv('data/x.csv')"))
    tree = FakeTree(paths=["Nb/Search/Part1/data/x.csv"])
    body = bs.render_body(SPEC, measure(nb, tree, names=["Search-07-Demo-CSharp.ipynb"]), ctx())
    assert "Données lues (mesuré)" in body
    assert "`data/x.csv` (cellule 1, relatif au répertoire courant)" in body


# ---- rule 2: the bullet says whether the file is on the ref, and under which folder ---------------

def test_a_read_whose_file_is_on_the_ref_names_the_folder_that_holds_it():
    nb = notebook(code("df = pd.read_csv('data/x.csv')"))
    tree = FakeTree(paths=["Nb/Search/Part1/data/x.csv"])
    body = bs.render_body(SPEC, measure(nb, tree), ctx())
    assert "sur le ref dans `Nb/Search/Part1/data/`" in body


def test_a_read_whose_file_is_not_on_the_ref_is_refused_at_the_door():
    nb = notebook(code("df = pd.read_csv('data/x.csv')"))
    tree = FakeTree(paths=["Nb/Search/Part1/Search-07-Demo-CSharp.ipynb"])
    with pytest.raises(bs.SpecError, match="à qualifier d'abord"):
        bs.render_body(SPEC, measure(nb, tree), ctx())


# ---- rule 3: a file elsewhere than the target's folder says so and names the twin ----------------

def test_a_file_outside_the_target_folder_says_so_and_names_the_twin_that_resolves_it():
    nb = notebook(code("df = pd.read_csv('traces/x.csv')"))
    twin = f"{FOLDER}/Search-07-Demo-CSharp.ipynb"
    tree = FakeTree(paths=[twin, "Nb/Search/Traces/traces/x.csv"],
                    blobs={twin: json.dumps({"cells": [{"cell_type": "code",
                                                        "source": "df = pd.read_csv('traces/x.csv')"}]})})
    body = bs.render_body(SPEC, measure(nb, tree, names=["Search-07-Demo-CSharp.ipynb"]), ctx())
    assert "HORS du dossier de la cible `Nb/Search/Part1/`" in body
    assert "le jumeau `Search-07-Demo-CSharp.ipynb` le résout" in body


def test_a_file_inside_the_target_folder_says_nothing_about_the_twins():
    nb = notebook(code("df = pd.read_csv('data/x.csv')"))
    tree = FakeTree(paths=["Nb/Search/Part1/data/x.csv"])
    body = bs.render_body(SPEC, measure(nb, tree), ctx())
    assert "HORS du dossier de la cible" not in body
    assert "sous le dossier de la cible `Nb/Search/Part1/`" in body


# ---- the folder of data: the series builds it at run time -----------------------------------------

def test_a_folder_of_data_built_on_a_variable_is_named_and_never_refused():
    """The case of CoursIA #30925 (ICT-49): the source reads the `traces` folder of its series.

    The folder is not on the ref (the series builds it with its scripts), so it is NOT a refusal:
    the page names the folder and the jumeau that already reads it.
    """
    nb = notebook(code("ICT_ROOT = Path.cwd()"), code("TRACES_DIR = ICT_ROOT / 'traces'"),
                 code("refs = scan_jlens_traces(TRACES_DIR)"))
    twin = f"{FOLDER}/Search-07-Demo-CSharp.ipynb"
    tree = FakeTree(paths=[twin], blobs={twin: json.dumps({"cells": [{"cell_type": "code",
                                                                      "source": "var dir = Path.Combine(root, \"traces\");"}]})})
    reads = bs.detect_data_reads(nb)
    assert [r["name"] for r in reads] == ["traces"]
    spec = {**SPEC, "lang": "rust", "target": RS, "allow_no_csharp": True}
    body = bs.render_body(spec, measure(nb, tree, names=["Search-07-Demo-CSharp.ipynb"]), ctx("rust"))
    assert "`traces` (cellule 1, relatif à `ICT_ROOT`" in body
    assert "hors du ref : aucun chemin du ref ne porte ce nom" in body
    assert "le jumeau `Search-07-Demo-CSharp.ipynb` le résout" in body


# ---- rule 4: the refusal is named, and the witnesses ------------------------------------------------------------------

def test_an_absolute_read_is_named_absolute_and_is_not_refused():
    nb = notebook(code("df = pd.read_csv('/opt/data/x.csv')"))
    tree = FakeTree(paths=["Nb/Search/Part1/Search-07-Demo-CSharp.ipynb"])
    body = bs.render_body(SPEC, measure(nb, tree), ctx())
    assert "chemin ABSOLU, hors du dépôt" in body


def test_a_write_is_not_a_read():
    """A name the notebook writes is not read: the write of another cell cancels the read."""
    nb = notebook(code("df = pd.read_csv('out.csv')"), code("df.to_csv('out.csv')"))
    assert bs.detect_data_reads(nb) == []


def test_a_read_whose_argument_carries_the_notebook_folder_says_so():
    nb = notebook(code("df = pd.read_csv(Path(__file__).parent / 'x.csv')"))
    reads = bs.detect_data_reads(nb)
    assert reads[0]["name"] == "x.csv"
    assert reads[0]["resolution"] == "relatif au dossier du carnet"


def test_an_asset_is_named_and_never_refused():
    """An asset is not a file of data: the page names it, but its absence never refuses the spec
    (a missing logo does not block a port)."""
    nb = notebook(code("img = Image.open('assets/logo.png')"))
    tree = FakeTree(paths=["Nb/Search/Part1/Search-07-Demo-CSharp.ipynb"])
    assert [r["kind"] for r in bs.detect_data_reads(nb)] == ["asset"]
    body = bs.render_body(SPEC, measure(nb, tree), ctx())
    assert "`assets/logo.png`" in body


def test_a_source_without_data_reads_keeps_a_byte_identical_body():
    """The control of ms#1927: a source that reads no file keeps the page it had.

    The pin below is the sha256 of the body the generator wrote BEFORE the data-read rules
    (measured on the same notebook, the same spec, the same ref): the rules add their bullet and
    nothing else.
    """
    nb = notebook(md("# Search-07"), code("print('ok')"))
    tree = FakeTree(paths=[f"{FOLDER}/Search-07-Demo-CSharp.ipynb"])
    body = bs.render_body(SPEC, measure(nb, tree, names=["Search-07-Demo-CSharp.ipynb"]), ctx())
    assert "Données lues" not in body
    assert hashlib.sha256(body.encode("utf-8")).hexdigest() == (
        "8cac3971ed4f27dc9258b9cfe3d39e8e1bfb1bc3ad569bea05b7294854571292")


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(pytest.main([__file__, "-q"]))
