#!/usr/bin/env python3
"""Tests of the data-read rules of the blank-spec generator (ms#2132).

A page that ports a notebook reading a data file must name the file, say how the name resolves,
say where the file sits on the ref, and refuse the spec when the file is on no path of the ref.
Only a path PASSED TO A READER can refuse: the rules are read on the `ast` of each code cell, so
a comment is nothing, the mode of `open` is read, and a path the notebook writes is not a read.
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
TWIN = "Search-07-Demo-CSharp.ipynb"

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


def twin_tree(*paths, text="var dir = Path.Combine(root, \"traces\");") -> "FakeTree":
    """The tree of the target's folder, holding the jumeau of the source and the given paths."""
    return FakeTree(paths=[CS, *paths], blobs={CS: json.dumps({"cells": [code(text)]})})


# ---- rule 1: the bullet names the cells, the names and the rule that resolves them ----------------

def test_a_data_read_is_named_with_its_cell_and_its_resolution():
    nb = notebook(md("# Search-07"),
                  code("import pandas as pd"),
                  code("df = pd.read_csv(Path('data') / 'x.csv')"))
    reads = bs.detect_data_reads(nb)
    assert reads == [{"cell": 2, "name": "data/x.csv", "resolution": "relatif au répertoire courant",
                      "kind": "data", "via": "lecture"}]


def test_a_path_built_on_its_own_is_read_too():
    nb = notebook(code("p = Path('data') / 'x.csv'"), code("df = pd.read_csv(p)"))
    assert [(r["name"], r["cell"], r["via"]) for r in bs.detect_data_reads(nb)] == [("data/x.csv", 1, "lecture")]


@pytest.mark.parametrize("call", [
    "df = pd.read_csv('data/x.csv')",
    "arr = np.loadtxt('data/x.csv')",
    "arr = np.genfromtxt('data/x.csv')",
    "book = open_workbook('data/x.xls')",
    "arr = np.load('data/x.npy')",
    "obj = torch.load('data/x.pkl')",
    "obj = json.load(open('data/x.json'))",
    "store = h5py.File('data/x.h5', 'r')",
    "rows = list(csv.reader(gzip.open('data/x.csv', 'rt')))",
    "text = Path('data/x.json').read_text(encoding='utf-8')",
    "raw = Path('data/x.npy').read_bytes()",
    "store = HDFStore('data/store.h5')",
])
def test_a_reader_is_known_by_its_name(call):
    nb = notebook(code(call))
    reads = bs.detect_data_reads(nb)
    assert len(reads) == 1 and reads[0]["via"] == "lecture"


@pytest.mark.parametrize("opening", [
    "f = open('data/x.json')",
    "f = open('data/x.json', 'r', encoding='utf-8')",
    "f = open('data/x.json', 'rb')",
    "f = open('data/x.json', mode='r')",
    "with open('data/x.json') as f:\n    text = f.read()",
    "with gzip.open('data/x.json', 'rt') as f:\n    text = f.read()",
])
def test_open_in_read_mode_is_a_read(opening):
    """Review of 01/01: `open()` without a mode, with `'r'`, with `'rb'` — 0 of 4 were announced."""
    nb = notebook(code(opening))
    assert [(r["name"], r["via"]) for r in bs.detect_data_reads(nb)] == [("data/x.json", "lecture")]


def test_the_bullet_names_the_cell_the_name_and_the_resolution():
    nb = notebook(md("# Search-07"), code("df = pd.read_csv('data/x.csv')"))
    tree = FakeTree(paths=["Nb/Search/Part1/data/x.csv"])
    body = bs.render_body(SPEC, measure(nb, tree, names=[TWIN]), ctx())
    assert "Données lues (mesuré)" in body
    assert "`data/x.csv` (cellule 1, relatif au répertoire courant)" in body


def test_a_path_relative_to_the_notebook_folder_says_so():
    nb = notebook(code("p = Path(__file__).resolve().parent / 'traces' / 'x.csv'"))
    reads = bs.detect_data_reads(nb)
    assert (reads[0]["name"], reads[0]["resolution"]) == ("traces/x.csv", "relatif au dossier du carnet")


def test_a_parent_taken_by_index_is_the_notebook_folder():
    nb = notebook(code("df = pd.read_csv(Path(__file__).resolve().parents[1] / 'data' / 'x.csv')"))
    reads = bs.detect_data_reads(nb)
    assert (reads[0]["name"], reads[0]["resolution"]) == ("data/x.csv", "relatif au dossier du carnet")


def test_a_parent_step_is_read():
    nb = notebook(code("df = pd.read_csv(Path('data/raw').parent / 'x.csv')"))
    assert [(r["name"], r["via"]) for r in bs.detect_data_reads(nb)] == [("data/x.csv", "lecture")]


def test_a_read_whose_argument_carries_the_notebook_folder_says_so():
    nb = notebook(code("df = pd.read_csv(Path(__file__).parent / 'x.csv')"))
    reads = bs.detect_data_reads(nb)
    assert (reads[0]["name"], reads[0]["resolution"]) == ("x.csv", "relatif au dossier du carnet")


@pytest.mark.parametrize("built", ["Path.cwd() / 'x.csv'", "Path().resolve() / 'x.csv'",
                                   "os.path.join(os.getcwd(), 'x.csv')"])
def test_a_path_built_on_the_working_directory_says_so(built):
    nb = notebook(code(f"df = pd.read_csv({built})"))
    reads = bs.detect_data_reads(nb)
    assert (reads[0]["name"], reads[0]["resolution"]) == ("x.csv", "relatif au répertoire courant")


@pytest.mark.parametrize("name", ["'/opt/data/x.csv'", "'~/data/x.csv'", "Path.home() / 'data' / 'x.csv'",
                                  "'C:/data/x.csv'"])
def test_an_absolute_path_is_known_by_its_name(name):
    nb = notebook(code(f"df = pd.read_csv({name})"))
    assert bs.detect_data_reads(nb)[0]["resolution"] == "chemin absolu"


def test_a_path_joined_by_the_os_module_is_read():
    nb = notebook(code("d = np.load(os.path.join('data', 'x.npy'))"))
    assert [(r["name"], r["resolution"], r["via"]) for r in bs.detect_data_reads(nb)] == [
        ("data/x.npy", "relatif au répertoire courant", "lecture")]


def test_a_path_joined_by_joinpath_is_read():
    nb = notebook(code("BASE = Path('data')"), code("d = np.load(BASE.joinpath('x.npy'))"))
    assert [(r["name"], r["resolution"], r["via"]) for r in bs.detect_data_reads(nb)] == [
        ("data/x.npy", "relatif au répertoire courant", "lecture")]


def test_a_path_joined_by_a_plus_is_read():
    nb = notebook(code("df = pd.read_csv('data/' + 'x.csv')"))
    assert [(r["name"], r["via"]) for r in bs.detect_data_reads(nb)] == [("data/x.csv", "lecture")]


def test_a_chain_with_an_unknown_piece_names_nothing():
    """Review of 01/01: a piece of the name that only the run knows makes the whole name
    unknowable — the reading names no half of it."""
    nb = notebook(code("dossier = 'data'\nfichier = names[0]\ndf = pd.read_csv(Path(dossier) / fichier)"))
    assert bs.detect_data_reads(nb) == []


def test_a_path_hanging_on_pieces_only_the_run_knows_says_what_it_hangs_on():
    nb = notebook(code("sub = names[1]\nd = np.load(os.path.join(ROOT, sub, 'x.csv'))"))
    assert [(r["name"], r["resolution"], r["via"]) for r in bs.detect_data_reads(nb)] == [
        ("x.csv", "relatif à `ROOT/sub` (construit à l'exécution)", "lecture")]


def test_the_pieces_of_a_read_the_reading_cannot_resolve_name_nothing():
    """Review of 01/01: `os.path.join("data", sub, "x.csv")` with a `sub` only the run knows listed
    `data` as a built folder, though it is a piece of one read."""
    nb = notebook(code("sub = names[1]\nd = np.load(os.path.join('data', sub, 'x.csv'))"))
    assert bs.detect_data_reads(nb) == []


def test_an_annotated_path_variable_is_followed():
    nb = notebook(code("p: Path = Path('data') / 'x.csv'"), code("df = pd.read_csv(p)"))
    assert [(r["name"], r["via"]) for r in bs.detect_data_reads(nb)] == [("data/x.csv", "lecture")]


def test_a_path_the_source_only_builds_is_named_even_when_nothing_uses_it():
    nb = notebook(code("p = Path('data') / 'x.csv'\nprint('ready')"), code("print('done')"))
    assert [(r["name"], r["via"]) for r in bs.detect_data_reads(nb)] == [("data/x.csv", "construction")]


def test_a_bare_literal_assigned_to_a_variable_is_not_a_path_until_a_call_takes_it():
    """A file name the source only stores is not a path: it is named when a reader or a lister
    takes it (`open(FICHIER)`), and not before."""
    nb = notebook(code("EXEMPLE = 'donnees.csv'"), code("print(EXEMPLE)"))
    assert bs.detect_data_reads(nb) == []


def test_a_folder_is_hidden_by_the_longer_name_built_or_read_under_it():
    nb = notebook(code("BASE = Path('data')"), code("f = BASE / 'x.csv'"), code("compute_into(f)"))
    assert [(r["name"], r["via"]) for r in bs.detect_data_reads(nb)] == [("data/x.csv", "construction")]


def test_a_name_that_is_not_data_is_not_named():
    nb = notebook(code("text = Path('README.md').read_text(encoding='utf-8')"), code("load_dotenv('.env')"))
    assert bs.detect_data_reads(nb) == []


def test_a_folder_of_data_listed_is_named():
    nb = notebook(code("print(os.listdir('traces'))"))
    assert [(r["name"], r["kind"], r["via"]) for r in bs.detect_data_reads(nb)] == [
        ("traces", "dossier", "construction")]


def test_a_cell_read_in_a_wrapped_form_is_read():
    """A cell that opens on the body of a block is no module (`ast.parse` refuses it as one): the
    reading wraps it under `if True:` and reads it."""
    nb = notebook(code("    df = pd.read_csv('data/x.csv')\n    print(df.head())"))
    assert [(r["name"], r["via"]) for r in bs.detect_data_reads(nb)] == [("data/x.csv", "lecture")]


def test_a_cell_no_form_reads_names_nothing():
    nb = notebook(code("def broken(:\n    df = pd.read_csv('data/x.csv')"), code("print('ok')"))
    assert bs.detect_data_reads(nb) == []


# ---- rule 2: the bullet says whether the file is on the ref, and under which folder ---------------

def test_a_read_whose_file_is_on_the_ref_names_the_folder_that_holds_it():
    nb = notebook(code("df = pd.read_csv('data/x.csv')"))
    tree = FakeTree(paths=["Nb/Search/Part1/data/x.csv"])
    body = bs.render_body(SPEC, measure(nb, tree), ctx())
    assert "sur le ref dans `Nb/Search/Part1/data/`" in body


def test_a_dotted_path_is_read_from_the_notebook_folder():
    """Review of 01/01: `.` and `..` are resolved from the folder of the notebook. No path of the
    ref ENDS with `./x.csv`: only the resolution from the notebook's folder finds the file."""
    nb = notebook(code("df = pd.read_csv('./x.csv')"))
    reads = bs.detect_data_reads(nb)
    assert (reads[0]["name"], reads[0]["resolution"]) == ("./x.csv", "relatif au dossier du carnet")
    body = bs.render_body(SPEC, measure(nb, FakeTree(paths=[f"{FOLDER}/x.csv"])), ctx())
    assert "sur le ref dans `Nb/Search/Part1/`, sous le dossier de la cible" in body


def test_a_double_dotted_path_is_read_from_the_notebook_folder():
    """Review of 01/01: `../Lab4-DataWrangling/transactions.csv` was refused while its file was on
    the ref, in the sibling folder."""
    nb = notebook(code("df = pd.read_csv('../Part0/transactions.csv')"))
    reads = bs.detect_data_reads(nb)
    assert (reads[0]["name"], reads[0]["resolution"]) == ("../Part0/transactions.csv",
                                                          "relatif au dossier du carnet")
    tree = twin_tree("Nb/Search/Part0/transactions.csv",
                     text="var df = ReadCsv(\"../Part0/transactions.csv\");")
    body = bs.render_body(SPEC, measure(nb, tree, names=[TWIN]), ctx())
    assert "sur le ref dans `Nb/Search/Part0/`, HORS du dossier de la cible" in body
    assert "le jumeau `Search-07-Demo-CSharp.ipynb` le résout" in body


def test_a_folder_of_data_that_is_on_the_ref_names_the_folder_that_holds_it():
    """The acceptance case of ms#2132 (CoursIA #30925, ICT-49): the source reads the `traces`
    folder of its series, one level above the notebook. That folder IS on the ref: the page names
    it, says that it sits outside the folder of the target, and names the jumeau that reads it.

    The root of the series is walked at run time (`ICT_ROOT = ICT_ROOT.parent`) and the files are
    taken from a dictionary (`fn`): the reading cannot know either, and says what it hangs on.
    """
    nb = notebook(
        code("ICT_ROOT = Path.cwd()\nwhile not (ICT_ROOT / 'ict').exists():\n    ICT_ROOT = ICT_ROOT.parent"),
        code("TRACES_DIR = ICT_ROOT / 'traces'\nRUNS_DIR = ICT_ROOT / 'runs'\nSCRIPTS_DIR = ICT_ROOT / 'scripts'"),
        code("TRACES = TRACES_DIR\nfor scale, fn in SCALES.items():\n"
             "    d = np.load(os.path.join(TRACES, fn), allow_pickle=True)"),
        code("references = scan_jlens_traces(TRACES_DIR)\n"
             "sixieme = next(t for t in scan_jlens_traces(TRACES_DIR / 'nf4') if t['model'] == 'Qwen/Qwen3-14B')"))
    tree = twin_tree("Nb/Search/traces/nf4/calib_jlens_qwen3-1-7b.npz", text="var six = Scan(\"nf4\");")
    reads = bs.detect_data_reads(nb)
    assert [(r["name"], r["cell"], r["via"]) for r in reads] == [("traces/nf4", 3, "construction")]
    body = bs.render_body(SPEC, measure(nb, tree, names=[TWIN]), ctx())
    assert "`traces/nf4` (cellule 3, relatif à `ICT_ROOT` (construit à l'exécution), chemin construit)" in body
    assert "la source lit un fichier ou un dossier de données" in body
    assert "sur le ref dans `Nb/Search/traces/`, HORS du dossier de la cible `Nb/Search/Part1/`" in body
    assert "hors du ref" not in body
    assert "le jumeau `Search-07-Demo-CSharp.ipynb` le résout" in body


def test_a_folder_of_data_that_is_not_on_the_ref_is_named_and_never_refused():
    """A folder of data never refuses the spec: a series may build it at run time."""
    nb = notebook(code("root = Path(env_root)"), code("LOCAL_DATA = root / 'data'"), code("prepare(LOCAL_DATA)"))
    reads = bs.detect_data_reads(nb)
    assert [(r["name"], r["resolution"], r["via"]) for r in reads] == [
        ("data", "relatif à `root` (construit à l'exécution)", "construction")]
    body = bs.render_body(SPEC, measure(nb, FakeTree(paths=[CS])), ctx())
    assert "`data` : hors du ref : aucun chemin du ref ne porte ce nom" in body


def test_a_name_found_in_many_folders_shows_the_nearest_three_and_counts_the_others():
    nb = notebook(code("df = pd.read_csv('x.csv')"))
    tree = FakeTree(paths=[f"Aaa/Serie{i}/x.csv" for i in range(4)] + [f"{FOLDER}/x.csv"])
    body = bs.render_body(SPEC, measure(nb, tree), ctx())
    assert ("sur le ref dans `Nb/Search/Part1/`, `Aaa/Serie0/`, `Aaa/Serie1/` et 2 autres dossiers du ref, "
            "sous le dossier de la cible") in body
    assert "Serie2" not in body and "Serie3" not in body


# ---- rule 3: a file elsewhere than the target's folder says so and names the twin ----------------

def test_a_file_outside_the_target_folder_says_so_and_names_the_twin_that_resolves_it():
    nb = notebook(code("df = pd.read_csv('traces/x.csv')"))
    tree = twin_tree("Nb/Search/Traces/traces/x.csv", text="df = pd.read_csv('traces/x.csv')")
    body = bs.render_body(SPEC, measure(nb, tree, names=[TWIN]), ctx())
    assert "HORS du dossier de la cible `Nb/Search/Part1/`" in body
    assert "le jumeau `Search-07-Demo-CSharp.ipynb` le résout" in body


def test_a_file_inside_the_target_folder_says_nothing_about_the_twins():
    nb = notebook(code("df = pd.read_csv('data/x.csv')"))
    tree = FakeTree(paths=["Nb/Search/Part1/data/x.csv"])
    body = bs.render_body(SPEC, measure(nb, tree), ctx())
    assert "HORS du dossier de la cible" not in body
    assert "sous le dossier de la cible `Nb/Search/Part1/`" in body


# ---- rule 4: the refusal, and its witnesses -------------------------------------------------------

def test_a_read_whose_file_is_not_on_the_ref_is_refused_at_the_door():
    nb = notebook(code("df = pd.read_csv('data/x.csv')"))
    tree = FakeTree(paths=[CS])
    with pytest.raises(bs.SpecError, match="à qualifier d'abord"):
        bs.render_body(SPEC, measure(nb, tree), ctx())


def test_a_path_passed_to_a_reader_by_its_variable_may_refuse():
    nb = notebook(code("p = Path('data') / 'x.csv'"), code("df = pd.read_csv(p)"))
    with pytest.raises(bs.SpecError, match=r"la source lit `data/x.csv` \(relatif au répertoire courant, cellule 1\)"):
        bs.render_body(SPEC, measure(nb, FakeTree(paths=[CS])), ctx())


def test_a_path_only_built_is_named_and_never_refuses():
    """Review of 01/01: only a path PASSED TO A READER can refuse. A path the source builds and
    hands to a call the reading does not know is named, and the spec is not refused."""
    nb = notebook(code("OUT = Path('results')"), code("out = OUT / 'x.json'"),
                  code("if not out.exists():\n    compute_into(out)"))
    reads = bs.detect_data_reads(nb)
    assert [(r["name"], r["via"]) for r in reads] == [("results/x.json", "construction")]
    body = bs.render_body(SPEC, measure(nb, FakeTree(paths=[CS])), ctx())
    assert "`results/x.json` (cellule 1, relatif au répertoire courant, chemin construit)" in body
    assert "`results/x.json` : hors du ref : aucun chemin du ref ne porte ce nom" in body


def test_an_absolute_read_is_named_absolute_and_is_not_refused():
    nb = notebook(code("df = pd.read_csv('/opt/data/x.csv')"))
    body = bs.render_body(SPEC, measure(nb, FakeTree(paths=[CS])), ctx())
    assert "chemin ABSOLU, hors du dépôt" in body
    elsewhere = bs.resolve_data_reads(bs.detect_data_reads(nb), FakeTree(paths=["elsewhere/opt/data/x.csv"]),
                                      SPEC, FOLDER, [])
    assert (len(elsewhere[0]["hits"]), elsewhere[0]["outside"]) == (1, False)


def test_an_address_is_out_of_the_repository_and_never_refuses():
    """Review of 01/01: an `https://…/x.csv` address was refused."""
    nb = notebook(code("df = pd.read_csv('https://example.org/donnees/x.csv')"))
    reads = bs.detect_data_reads(nb)
    assert (reads[0]["resolution"], reads[0]["via"]) == ("adresse URL, hors du dépôt", "lecture")
    body = bs.render_body(SPEC, measure(nb, FakeTree(paths=[CS])), ctx())
    assert "`https://example.org/donnees/x.csv` : adresse URL, hors du dépôt" in body


def test_a_commented_line_is_not_a_read():
    """Review of 01/01: at least 2 of the 34 refused notebooks read their file in a comment."""
    nb = notebook(code("# df = pd.read_csv('data/x.csv')"),
                  code("'''Pour plus tard :\n\n    df = pd.read_csv('data/y.csv')\n    '''"),
                  code("df = pd.read_csv('data/x.csv')  # déjà lu : df = pd.read_csv('data/z.csv')"))
    assert [(r["name"], r["cell"]) for r in bs.detect_data_reads(nb)] == [("data/x.csv", 2)]


def test_a_write_is_not_a_read():
    """A name the notebook writes is not read: the write of another cell cancels the read."""
    nb = notebook(code("df = pd.read_csv('out.csv')"), code("df.to_csv('out.csv')"))
    assert bs.detect_data_reads(nb) == []


@pytest.mark.parametrize("mode", ["w", "wb", "a", "ab", "x", "w+", "r+"])
def test_open_in_write_mode_is_a_write(mode):
    nb = notebook(code(f"f = open('data/out.json', '{mode}')"), code("df = pd.read_json('data/out.json')"))
    assert bs.detect_data_reads(nb) == []


def test_a_file_the_notebook_writes_by_the_variable_of_its_path_is_not_a_read():
    """Review of 01/01: at least 14 of the 34 refused notebooks wrote the file themselves
    (`result_file = OUTPUT_DIR / "transcription_fr.json"`, then `open(result_file, 'w')`)."""
    nb = notebook(code("OUTPUT_DIR = Path('output')"),
                  code("result_file = OUTPUT_DIR / 'transcription_fr.json'"),
                  code("open(result_file, 'w', encoding='utf-8').write(json.dumps(rows, ensure_ascii=False))"),
                  code("rows = json.load(open(result_file, encoding='utf-8'))"))
    assert bs.detect_data_reads(nb) == []


@pytest.mark.parametrize("writing", [
    "(OUTPUT_DIR / 'phonemes.json').write_text(json.dumps(p), encoding='utf-8')",
    "(OUTPUT_DIR / 'phonemes.json').write_bytes(data)",
    "p.to_csv(OUTPUT_DIR / 'phonemes.json')",
    "p.to_json(OUTPUT_DIR / 'phonemes.json')",
])
def test_a_path_written_by_a_method_is_not_a_read(writing):
    nb = notebook(code("OUTPUT_DIR = Path('output')"), code(writing),
                  code("df = pd.read_csv(OUTPUT_DIR / 'phonemes.json')"))
    assert bs.detect_data_reads(nb) == []


@pytest.mark.parametrize("making", ["Path(OUTPUT_DIR, 'data').mkdir()", "os.makedirs(OUTPUT_DIR / 'data')"])
def test_a_folder_the_notebook_creates_is_not_a_read(making):
    nb = notebook(code("OUTPUT_DIR = Path('output')"), code(making),
                  code("print(os.listdir(OUTPUT_DIR / 'data'))"))
    assert bs.detect_data_reads(nb) == []


@pytest.mark.parametrize("saving", ["np.save('data/arr.npy', a)\nb = np.load('data/arr.npy')",
                                    "torch.save(model, 'data/model.pkl')\nmodel = torch.load('data/model.pkl')"])
def test_a_file_a_writer_saves_is_not_a_read(saving):
    nb = notebook(code(saving))
    assert bs.detect_data_reads(nb) == []


def test_an_asset_is_named_and_never_refused():
    """An asset is not a file of data: the page names it, but its absence never refuses the spec
    (a missing logo does not block a port)."""
    nb = notebook(code("img = Image.open('assets/logo.png')"))
    tree = FakeTree(paths=[CS])
    assert [r["kind"] for r in bs.detect_data_reads(nb)] == ["asset"]
    body = bs.render_body(SPEC, measure(nb, tree), ctx())
    assert "`assets/logo.png`" in body


# ---- the shapes the corpus writes: one test per branch of the reading ----------------------------

def test_open_in_write_mode_given_by_keyword_is_a_write():
    nb = notebook(code("f = open('data/out.json', mode='w')"), code("df = pd.read_json('data/out.json')"))
    assert bs.detect_data_reads(nb) == []


def test_a_path_opens_itself_and_its_first_argument_is_its_mode():
    """`path.open(mode, …)`: the path is the object and the mode its first argument; `open(file,
    mode)`: the path comes first. A write read as a read would refuse a file the notebook writes."""
    nb = notebook(code("CSV = Path('out/rows.csv')"),
                  code("with CSV.open('w', encoding='utf-8') as f:\n    f.write(text)"),
                  code("with gzip.open('out/other.csv', 'wt', encoding='utf-8') as f:\n    f.write(text)"),
                  code("with CSV.open(encoding='utf-8') as f:\n    rows = list(csv.DictReader(f))"))
    assert bs.detect_data_reads(nb) == []


def test_a_folder_listed_by_its_path_method_is_named():
    nb = notebook(code("for f in Path('traces').iterdir():\n    print(f)"))
    assert [(r["name"], r["kind"], r["via"]) for r in bs.detect_data_reads(nb)] == [
        ("traces", "dossier", "construction")]


def test_a_folder_taken_by_dirname_is_the_folder():
    nb = notebook(code("f = 'data/raw/y.csv'"), code("df = pd.read_csv(os.path.dirname(f) / 'x.csv')"))
    assert [(r["name"], r["via"]) for r in bs.detect_data_reads(nb)] == [("data/raw/x.csv", "lecture")]


def test_a_windows_separator_is_read_as_a_separator():
    nb = notebook(code("df = pd.read_csv('data\\\\x.csv')"))
    assert [(r["name"], r["via"]) for r in bs.detect_data_reads(nb)] == [("data/x.csv", "lecture")]


def test_a_name_unpacked_from_a_tuple_is_not_the_whole_tuple():
    nb = notebook(code("p = 'traces'\ndossier, autre = p, 1\nprint(os.listdir(dossier))"))
    assert bs.detect_data_reads(nb) == []


def test_a_cell_no_form_can_compile_names_nothing(monkeypatch):
    """A cell no form can compile neither names nor refuses: the reading of a page never breaks
    on one cell. `ast.parse` raises `SyntaxError` for a NUL on Python 3.13; the reading takes a
    `ValueError` too, and the test stands in for it."""
    real_parse = bs._parse

    def parse(text):
        if "\x00" in text:
            raise ValueError("source code string cannot contain null bytes")
        return real_parse(text)

    monkeypatch.setattr(bs, "_parse", parse)
    nb = notebook(code("df = pd.read_csv('data/x.csv')\x00"), code("df = pd.read_csv('data/y.csv')"))
    assert [(r["name"], r["cell"]) for r in bs.detect_data_reads(nb)] == [("data/y.csv", 1)]


def test_an_alias_of_a_path_variable_is_not_a_second_path():
    nb = notebook(code("p = Path('data') / 'x.csv'"), code("q = p"), code("compute_into(q)"))
    assert [(r["name"], r["cell"], r["via"]) for r in bs.detect_data_reads(nb)] == [
        ("data/x.csv", 0, "construction")]


def test_a_path_read_in_the_cell_that_builds_it_is_a_read():
    """The same cell builds the path and hands it to a reader: it is a read, and it may refuse."""
    nb = notebook(code("f = Path('data') / 'x.csv'\ndf = pd.read_csv(f)"))
    assert [(r["name"], r["via"]) for r in bs.detect_data_reads(nb)] == [("data/x.csv", "lecture")]
    with pytest.raises(bs.SpecError, match="la source lit `data/x.csv`"):
        bs.render_body(SPEC, measure(nb, FakeTree(paths=[CS])), ctx())


def test_a_folder_of_data_read_as_one_path_is_never_refused():
    """Review of 01/01: a folder of data never refuses the spec, whoever reads it — a series may
    build it at run time."""
    nb = notebook(code("df = pd.read_parquet('data')"))
    reads = bs.detect_data_reads(nb)
    assert [(r["name"], r["kind"], r["via"]) for r in reads] == [("data", "dossier", "lecture")]
    body = bs.render_body(SPEC, measure(nb, FakeTree(paths=[CS])), ctx())
    assert "`data` (cellule 0, relatif au répertoire courant)" in body


def test_a_file_no_twin_reads_says_that_the_page_writes_the_path():
    nb = notebook(code("df = pd.read_csv('traces/x.csv')"))
    tree = twin_tree("Nb/Search/Traces/traces/x.csv", text="var autre = 1;")
    body = bs.render_body(SPEC, measure(nb, tree, names=[TWIN]), ctx())
    assert "HORS du dossier de la cible `Nb/Search/Part1/`" in body
    assert "aucun jumeau du dossier de la cible ne le lit — le chemin est écrit dans la page" in body


# ---- what the corpus of 01/01 showed (1 666 `-Python` notebooks of the CoursIA ref) -------------------

def test_a_text_no_file_system_takes_as_a_name_names_nothing():
    """A 59 000-sign prose (`CORPUS = ("Le Horla…")`, then `phrase = CORPUS[i0 : i0 + 64]`) was
    named as a folder of data: its text held the word « cache ». The prose here holds 5 200 signs
    and no dot: only its length keeps it from being taken for the name of a folder."""
    prose = "Le Horla, la cache et la trace du texte " * 130
    nb = notebook(code(f"CORPUS = {prose!r}"), code("phrase = CORPUS[10 : 74]"),
                  code("TEXTE = 'premiere ligne\\ndeuxieme ligne, trace'"), code("suite = TEXTE[2:]"))
    assert bs.detect_data_reads(nb) == []


def test_json_loads_reads_a_text_never_a_file():
    nb = notebook(code("SPECS = json.loads('{\"data\": [1, \"trace\": 2]}')"))
    assert bs.detect_data_reads(nb) == []


def test_a_dotted_name_built_by_a_chain_starts_from_the_notebook_folder():
    """`os.path.join('.', 'sudoku_models', …)` and `os.path.join('..', '..', 'Probas', 'voi',
    'comparison.json')` were said relative to the working directory; the second was refused while
    its file was on the ref."""
    nb = notebook(code("models_dir = os.path.join('.', 'sudoku_models')"),
                  code("p = os.path.join(models_dir, 'eval_all_results.json')\n"
                       "with open(p) as f:\n    d = json.load(f)"),
                  code("q = os.path.join('..', '..', 'Probas', 'voi', 'comparison.json')\n"
                       "m = json.loads(Path(q).read_text())"))
    assert [(r["name"], r["resolution"]) for r in bs.detect_data_reads(nb)] == [
        ("./sudoku_models/eval_all_results.json", "relatif au dossier du carnet"),
        ("../../Probas/voi/comparison.json", "relatif au dossier du carnet")]


def test_a_dotted_name_is_found_on_the_ref_by_where_it_ends():
    """No path of the ref ends with `/../../Probas/voi/comparison.json`: the dots say where the
    name starts, they are not a piece of it."""
    nb = notebook(code("q = os.path.join('..', '..', 'Probas', 'voi', 'comparison.json')\n"
                       "m = json.loads(Path(q).read_text())"))
    body = bs.render_body(SPEC, measure(nb, FakeTree(paths=[CS, "Elsewhere/Probas/voi/comparison.json"])), ctx())
    assert "sur le ref dans `Elsewhere/Probas/voi/`, HORS du dossier de la cible" in body


def test_a_file_under_a_submodule_of_the_ref_is_on_the_ref():
    """`…/Argumentum/Cards/Fallacies/Argumentum Fallacies - Taxonomy.csv` was refused: `Argumentum`
    is a submodule of the ref, and the submodule is one path of it."""
    nb = notebook(code("csv_canon = Path('vendor/Argumentum/Cards/Fallacies/Argumentum Fallacies - Taxonomy.csv')"),
                  code("rows = list(csv.DictReader(csv_canon.open(encoding='utf-8')))"))
    tree = FakeTree(paths=[CS, f"{FOLDER}/vendor/Argumentum"])
    body = bs.render_body(SPEC, measure(nb, tree), ctx())
    assert ("sur le ref dans `Nb/Search/Part1/vendor/Argumentum/Cards/Fallacies/` "
            "(par le sous-module `Argumentum/` du ref), sous le dossier de la cible") in body


def test_the_file_a_download_writes_is_written_by_the_notebook():
    """`urlretrieve(URL, CHEMIN)`, then `np.load(CHEMIN)`: the notebook writes the file it reads."""
    nb = notebook(code("CHEMIN = os.path.join('data', 'tiny_nerf_data.npz')"),
                  code("if not os.path.exists(CHEMIN):\n    urllib.request.urlretrieve(URL_LEGO, CHEMIN)"),
                  code("d = np.load(CHEMIN)"))
    assert bs.detect_data_reads(nb) == []


def test_a_name_hanging_on_a_variable_is_named_and_never_refused():
    """The door refuses what the source says in full. A name that hangs on a variable built at run
    time is named with what it hangs on: the reading cannot know the folder it lands in (corpus of
    01/01: such names were outputs of an earlier notebook, files of the temporary folder, a file of
    a submodule of the ref)."""
    nb = notebook(code("dossier = Path(rapport['repo'])"),
                  code("m = json.loads((dossier / 'metrics.json').read_text())"))
    reads = bs.detect_data_reads(nb)
    assert [(r["name"], r["resolution"], r["via"]) for r in reads] == [
        ("metrics.json", "relatif à `dossier` (construit à l'exécution)", "lecture")]
    body = bs.render_body(SPEC, measure(nb, FakeTree(paths=[CS])), ctx())
    assert "`metrics.json` : hors du ref : aucun chemin du ref ne porte ce nom" in body


def test_a_file_of_a_folder_the_run_builds_outside_the_repository_is_never_refused():
    """3 notebooks read a file of the temporary folder, 1 a model downloaded at run time: both are
    outside the repo."""
    nb = notebook(code("WORK = Path(tempfile.gettempdir())"), code("arr = np.load(WORK / 'seg_base.npy')"),
                  code("dossier = snapshot_download(MODEL_ID)"),
                  code("idx = os.path.join(dossier, 'model.safetensors.index.json')\n"
                       "with open(idx, 'rb') as f:\n    head = f.read(8)"))
    reads = bs.detect_data_reads(nb)
    assert [(r["name"], r["resolution"]) for r in reads] == [
        ("seg_base.npy", bs.OUT), ("model.safetensors.index.json", bs.OUT)]
    assert bs.resolve_data_reads(reads, FakeTree(paths=[CS]), SPEC, FOLDER, [])[0]["outside"] is False
    body = bs.render_body(SPEC, measure(nb, FakeTree(paths=[CS])), ctx())
    assert ("`seg_base.npy` : dossier temporaire ou téléchargé, hors du dépôt — le jumeau le produit "
            "de la même façon") in body
    assert "hors du ref" not in body
    assert "la source lit 2 fichiers ou dossiers de données" in body


# ---- the branches of the reading: one test per recipe of the mutation campaign ----------------------

def test_a_file_a_writer_takes_in_any_argument_is_not_named_as_built():
    """A writer takes its file in any argument (`torch.save(waveforms, OUT / 'stems.npy')`): the
    file is written, and is not named as a file the source only builds."""
    nb = notebook(code("OUT = Path('out')"), code("torch.save(waveforms, OUT / 'stems.npy')"))
    assert bs.detect_data_reads(nb) == []


def test_the_address_a_download_reads_from_is_still_a_read():
    nb = notebook(code("URL = 'https://example.org/donnees/x.csv'"),
                  code("urllib.request.urlretrieve(URL, 'data/x.csv')"), code("df = pd.read_csv(URL)"))
    assert [(r["name"], r["via"]) for r in bs.detect_data_reads(nb)] == [
        ("https://example.org/donnees/x.csv", "lecture")]


def test_a_folder_that_is_a_submodule_of_the_ref_is_on_the_ref():
    nb = notebook(code("print(os.listdir('vendor/ontology-data'))"))
    tree = FakeTree(paths=[CS, f"{FOLDER}/vendor/ontology-data"])
    body = bs.render_body(SPEC, measure(nb, tree), ctx())
    assert ("`vendor/ontology-data` : sur le ref dans `Nb/Search/Part1/vendor/` "
            "(par le sous-module `ontology-data/` du ref), sous le dossier de la cible") in body


def test_a_path_variable_built_on_itself_names_nothing():
    """`ROOT = ROOT.parent` in a loop: the variable hangs on itself, and the reading stops there."""
    nb = notebook(code("ROOT = Path.cwd()\nwhile not fini:\n    ROOT = ROOT.parent"),
                  code("df = pd.read_csv(ROOT / 'x.csv')"))
    assert [(r["name"], r["resolution"]) for r in bs.detect_data_reads(nb)] == [
        ("x.csv", "relatif à `ROOT` (construit à l'exécution)")]


def test_a_number_is_not_a_path():
    nb = notebook(code("arr = np.loadtxt(3.5)"))
    assert bs.detect_data_reads(nb) == []


def test_the_twin_of_the_same_grain_is_looked_at_first_among_the_neighbours():
    """Four neighbours come before the jumeau in the folder and read nothing: the jumeau is still
    read first."""
    nb = notebook(code("df = pd.read_csv('traces/x.csv')"))
    neighbours = [f"{FOLDER}/Search-07-{c}-Other.ipynb" for c in "ABCD"]
    tree = FakeTree(paths=[*neighbours, CS, "Nb/Search/Traces/traces/x.csv", SRC],
                    blobs={CS: json.dumps({"cells": [code('var df = ReadCsv("traces/x.csv");')]}),
                           **{n: "var a = 1;" for n in neighbours},
                           SRC: "df = pd.read_csv('traces/x.csv')"})
    body = bs.render_body(SPEC, measure(nb, tree, names=[Path(p).name for p in tree.paths]), ctx())
    assert "le jumeau `Search-07-Demo-CSharp.ipynb` le résout" in body


def test_the_source_is_never_the_jumeau_that_resolves():
    """The source reads the file, of course: the page names another notebook of the folder, or says
    that none reads it."""
    nb = notebook(code("df = pd.read_csv('traces/x.csv')"))
    tree = FakeTree(paths=[CS, SRC, "Nb/Search/Traces/traces/x.csv"],
                    blobs={CS: "var a = 1;", SRC: "df = pd.read_csv('traces/x.csv')"})
    body = bs.render_body(SPEC, measure(nb, tree, names=[TWIN, Path(SRC).name]), ctx())
    assert "aucun jumeau du dossier de la cible ne le lit — le chemin est écrit dans la page" in body


def test_a_tree_that_cannot_read_the_ref_names_no_folder_and_no_twin():
    nb = notebook(code("p = Path('traces/x.csv')"), code("compute_into(p)"))
    body = bs.render_body(SPEC, measure(nb), ctx())
    assert "`traces/x.csv` : hors du ref : aucun chemin du ref ne porte ce nom" in body
    assert "aucun jumeau du dossier de la cible ne le lit — le chemin est écrit dans la page" in body
    # The names of the folder are known but the ref cannot be read: no jumeau is opened.
    assert bs.resolve_data_reads(bs.detect_data_reads(nb), None, SPEC, FOLDER, [TWIN])


def test_a_neighbour_the_tree_cannot_read_is_passed_over():
    nb = notebook(code("p = Path('traces/x.csv')"), code("compute_into(p)"))
    tree = FakeTree(paths=[CS, f"{FOLDER}/Search-99-A.ipynb"],
                    blobs={f"{FOLDER}/Search-99-A.ipynb": 'var df = ReadCsv("traces/x.csv");'})
    body = bs.render_body(SPEC, measure(nb, tree, names=[TWIN, "Search-99-A.ipynb"]), ctx())
    assert "le jumeau `Search-99-A.ipynb` le résout (il le lit déjà)" in body


def test_the_file_at_the_place_the_name_says_is_shown_first():
    nb = notebook(code("df = pd.read_csv('./data/x.csv')"))
    tree = FakeTree(paths=[CS, f"{FOLDER}/aaa/data/x.csv", f"{FOLDER}/data/x.csv"])
    body = bs.render_body(SPEC, measure(nb, tree), ctx())
    assert "sur le ref dans `Nb/Search/Part1/data/`, `Nb/Search/Part1/aaa/data/`, sous le dossier de la cible" in body


def test_a_name_at_the_root_of_the_ref_is_on_the_ref():
    nb = notebook(code("df = pd.read_csv('traces/x.csv')"), code("print(os.listdir('fixtures'))"))
    tree = FakeTree(paths=[CS, "traces/x.csv", "fixtures/a.npy"])
    body = bs.render_body(SPEC, measure(nb, tree), ctx())
    assert "`traces/x.csv` : sur le ref dans `traces/`, HORS du dossier de la cible" in body
    assert "`fixtures` : sur le ref dans `./`, HORS du dossier de la cible" in body


def test_a_folder_that_only_ends_with_the_name_is_not_that_folder():
    nb = notebook(code("print(os.listdir('traces'))"))
    body = bs.render_body(SPEC, measure(nb, FakeTree(paths=[CS, f"{FOLDER}/mytraces/x.npy"])), ctx())
    assert "`traces` : hors du ref : aucun chemin du ref ne porte ce nom" in body


def test_a_file_that_only_ends_with_the_name_is_not_that_file():
    nb = notebook(code("p = Path('traces/x.csv')"), code("compute_into(p)"))
    body = bs.render_body(SPEC, measure(nb, FakeTree(paths=[CS, f"{FOLDER}/mytraces/x.csv"])), ctx())
    assert "`traces/x.csv` : hors du ref : aucun chemin du ref ne porte ce nom" in body


def test_a_folder_whose_name_only_starts_like_the_target_folder_is_not_the_target_folder():
    nb = notebook(code("df = pd.read_csv('traces/x.csv')"))
    body = bs.render_body(SPEC, measure(nb, FakeTree(paths=[CS, f"{FOLDER}0/traces/x.csv"])), ctx())
    assert "sur le ref dans `Nb/Search/Part10/traces/`, HORS du dossier de la cible" in body


def test_a_name_every_piece_of_which_only_the_run_knows_names_nothing():
    nb = notebook(code("df = pd.read_csv(os.path.join(names[0], names[1]))"))
    assert bs.detect_data_reads(nb) == []


def test_a_path_built_on_an_empty_path_is_relative_to_the_working_directory():
    nb = notebook(code("df = pd.read_csv(Path() / 'x.csv')"))
    assert [(r["name"], r["resolution"], r["via"]) for r in bs.detect_data_reads(nb)] == [
        ("x.csv", "relatif au répertoire courant", "lecture")]


def test_a_source_without_data_reads_keeps_a_byte_identical_body():
    """The control of ms#1927: a source that reads no file keeps the page it had.

    The pin below is the sha256 of the body the generator wrote BEFORE the data-read rules
    (measured on the same notebook, the same spec, the same ref): the rules add their bullet and
    nothing else.
    """
    nb = notebook(md("# Search-07"), code("print('ok')"))
    tree = FakeTree(paths=[CS])
    body = bs.render_body(SPEC, measure(nb, tree, names=[TWIN]), ctx())
    assert "Données lues" not in body
    assert hashlib.sha256(body.encode("utf-8")).hexdigest() == (
        "8cac3971ed4f27dc9258b9cfe3d39e8e1bfb1bc3ad569bea05b7294854571292")


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(pytest.main([__file__, "-q"]))
