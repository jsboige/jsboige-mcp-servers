"""The twin registry is read and written in both of its layouts.

CoursIA#31742 files `twin_pairs.d/<slug>.yaml` under `twin_pairs.d/<family>/`. A reader that lists
the root alone finds no pair there, says "source not registered", and the port ships without its
pair, or without the Rust side its issue asks for.
"""
import json
import subprocess
from pathlib import Path

import pytest

import nb_coder_integrate as nbci
import nb_coder_spec as spec

REG = "scripts/notebook_tools/twin_pairs.d"
PY = "MyIA.AI.Notebooks/Search/Part1/App-1-Python.ipynb"
CS = "MyIA.AI.Notebooks/Search/Part1/App-1-CSharp.ipynb"
RS = "MyIA.AI.Notebooks/Search/Part1/App-1-Rust.ipynb"
LANE = "myia-po-2025:roo-extensions"
FOLDERS = {"flat": "", "filed": "Search/Part1/"}


def _git(wt, *args):
    return subprocess.run(["git", "-C", str(wt), *args], check=True, capture_output=True,
                          text=True, encoding="utf-8").stdout


def _write(wt, rel, text):
    path = wt / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8", newline="")


def _fiche(name, python, csharp, note="x"):
    return (f'- name: "{name}"\n  family: Search/Part1\n  python: {python}\n  csharp: {csharp}\n'
            f"  parity_level: semantic\n  known_differences:\n    - \"{note}\"\n")


def _nb(language):
    return json.dumps({"cells": [], "metadata": {"kernelspec": {"language": language}},
                       "nbformat": 4, "nbformat_minor": 5})


@pytest.fixture(params=sorted(FOLDERS))
def layout(request):
    return request.param


@pytest.fixture
def where(layout):
    return f"{REG}/{FOLDERS[layout]}"


@pytest.fixture
def repo(tmp_path, layout, where):
    """One pair, `App-1`, sealed on main by another lane; and, in the filed layout, a second pair
    whose fiche lives in the attestation folder of the first."""
    _write(tmp_path, f"{where}app-1.yaml", _fiche("App-1", PY, CS))
    _write(tmp_path, f"{where}app-1/0001-2026-08-04-x.yaml", "by: other\npython_sha: old\n")
    if layout == "filed":
        _write(tmp_path, f"{where}app-1/nested.yaml",
               _fiche("Nested", "N/Nested-Python.ipynb", "N/Nested-CSharp.ipynb"))
    _write(tmp_path, f"{REG}/_schema.yaml", "- name: \"_schema\"\n  python: S-Python.ipynb\n")
    for rel, language in ((PY, "python"), (CS, "C#"), (RS, "rust")):
        _write(tmp_path, rel, _nb(language))
    _git(tmp_path, "init", "-q", "-b", "main")
    _git(tmp_path, "config", "user.name", "t")
    _git(tmp_path, "config", "user.email", "t@t.invalid")
    _git(tmp_path, "add", "-A")
    _git(tmp_path, "commit", "-qm", "base")
    _git(tmp_path, "update-ref", "refs/remotes/origin/main", "main")
    _git(tmp_path, "checkout", "-qb", "pr")
    return tmp_path


def test_the_pair_is_found_and_its_fiche_named(repo, where):
    assert nbci.find_twin_pair(repo, PY) == "App-1"
    assert nbci._csharp_member_exists(repo, CS)
    intent = nbci._pair_intent_fields(repo, "App-1")
    assert intent["file"] == f"{where}app-1.yaml" and intent["python"] == PY


def test_the_last_attestation_is_an_attestation(repo, where):
    """Never the fiche that shares the folder: `nested.yaml` sorts after every ordinal."""
    assert nbci._latest_attestation(repo, "App-1")["file"] == f"{where}app-1/0001-2026-08-04-x.yaml"


def test_an_attestation_still_added_flat_after_the_move_counts(repo):
    _write(repo, f"{REG}/app-1/0002-2026-12-22-y.yaml", "by: other\npython_sha: new\n")
    assert nbci._latest_attestation(repo, "App-1")["python_sha"] == "new"


def test_the_attestations_of_the_branch_are_listed(repo, layout, where):
    mine = f"{where}app-1/0002-2026-12-22-me.yaml"
    _write(repo, mine, f"by: {LANE}\n")
    if layout == "filed":
        _write(repo, f"{where}app-1/other.yaml", _fiche("Other", "O-Python.ipynb", "O-CSharp.ipynb"))
    assert nbci._attested(repo, "App-1") == [mine]
    _git(repo, "add", "-A")
    _git(repo, "commit", "-qm", "seal")
    assert nbci.branch_attestations(repo, "App-1", LANE) == [mine]


def test_the_rust_side_is_declared_in_the_pair_file(repo, where):
    side = nbci.register_rust_side(repo, "App-1", RS, PY, LANE)
    assert side["declared"] and side["file"] == f"{where}app-1.yaml"
    assert f"rust: {RS}" in (repo / side["file"]).read_text(encoding="utf-8")


def test_a_new_pair_joins_the_layout_in_place(repo, layout):
    new = nbci.register_pair(repo, "MyIA.AI.Notebooks/Search/Part2/B-Python.ipynb",
                             "MyIA.AI.Notebooks/Search/Part2/B-CSharp.ipynb", LANE)
    folder = "Search/Part2/" if layout == "filed" else ""
    assert new["registered"] and new["file"] == f"{REG}/{folder}b-c.yaml"
    again = nbci.register_pair(repo, "MyIA.AI.Notebooks/Other/B-Python.ipynb",
                               "MyIA.AI.Notebooks/Other/B-CSharp.ipynb", LANE)
    assert not again["registered"] and "b-c.yaml already exists" in again["why"]


@pytest.mark.parametrize("ref", [None, "HEAD"])
def test_the_enumeration_reads_the_same_pairs(repo, where, ref):
    files = spec.read_tree(repo, ref)
    pairs = spec.registry_pairs(files)
    assert pairs[PY] == f"{where}app-1.yaml"
    assert not [p for p in files if p.endswith("0001-2026-08-04-x.yaml")]


def test_a_paired_source_is_refused_as_a_grain(repo, where):
    entry = spec.DRAFT_REFERENCE["entry"] | {"source": PY, "target": CS.replace("App-1", "App-2")}
    with pytest.raises(spec.draft_composer().SpecError, match="registry fiche .*app-1.yaml"):
        spec.render_draft(repo, _git(repo, "rev-parse", "HEAD").strip(), entry)
