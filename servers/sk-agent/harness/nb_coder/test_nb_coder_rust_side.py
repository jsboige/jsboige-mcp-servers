"""The Rust side of a twin pair, from the pair file to the push (review of #2331, 22/12):
a declaration that alters nothing else, a refused seal that leaves nothing behind, and a
branch that is held when the pair ends without its Rust side."""
import importlib.util
import json
import re
import subprocess
from pathlib import Path

import pytest

yaml = pytest.importorskip("yaml")
HERE = Path(__file__).resolve().parent


def load(name):
    spec = importlib.util.spec_from_file_location(name, HERE / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


N = load("nb_coder_integrate")
H = load("nb_coder_rust_hygiene")

RS, PY = "MyIA.AI.Notebooks/S/S-01-Demo-Rust.ipynb", "MyIA.AI.Notebooks/S/S-01-Demo-Python.ipynb"
NOTE = "2026-12-22 (myia-ai-01:vllm, harnais nb_coder) : côté Rust ajouté, S-01-Demo-Rust.ipynb, 3 cellules : l'« a » # b"
HEAD = f"- name: \"Demo Pair\"\n  family: S\n  python: {PY}\n  csharp: MyIA.AI.Notebooks/S/S-01-Demo-CSharp.ipynb\n"


# ---------------------------------------------------------------- the text of the pair file

@pytest.mark.parametrize("tail", [
    pytest.param("  known_differences:\n    - 'une note\n    dont la suite tient à la colonne du tiret'\n",
                 id="app-10-portfolio: quoted item wrapped at the dash column"),
    pytest.param('  known_differences:\n    - "une note ;\n"\n', id="iit-01: closing quote alone at column 0"),
    pytest.param("  known_differences:\n  - une note nue\n    sur deux lignes\n", id="plain, dash at the key's column"),
    pytest.param("  known_differences:\n    - |\n      un bloc\n      littéral\n  parity_level: semantic\n", id="block scalar, not last"),
    pytest.param("  known_differences: [a, \"b, c\"]\n", id="flow list"),
    pytest.param("  known_differences: []\n", id="empty flow list"),
    pytest.param("  known_differences:\n", id="null"),
    pytest.param("  parity_level: semantic\n", id="absent"),
    pytest.param("  known_differences:\n    - a  # un commentaire", id="no final newline"),
])
@pytest.mark.parametrize("eol", ["\n", "\r\n"])
def test_the_declaration_adds_two_values_and_touches_nothing_else(tail, eol):
    text = (HEAD + tail).replace("\n", eol)
    new = N.with_rust_side(text, RS, NOTE)
    old, got = yaml.safe_load(text)[0], yaml.safe_load(new)[0]
    assert got.pop("rust") == RS
    assert got.pop("known_differences") == [*(old.pop("known_differences", None) or []), NOTE]
    assert got == old
    if "[" not in tail:                              # a flow list is the one line that is rewritten
        rest = iter(new.splitlines())
        assert all(line in rest for line in text.splitlines())        # every line, in order
    assert ("\r\n" in new) == (eol == "\r\n") and not re.search(r"(?<!\r)\n", new if eol == "\r\n" else "")
    assert re.search(r"csharp: \S+\r?\n  rust: ", new)


@pytest.mark.parametrize("text", [
    HEAD + "  rust: autre-Rust.ipynb\n",
    HEAD + "  family: deux-fois\n",                  # PyYAML keeps the last one without a word
    HEAD + "  known_differences: une phrase\n",
    HEAD + HEAD.replace("Demo", "Autre"),            # two pairs in one file
    "{name: x, python: y}\n",
    "- name: [\n",
])
def test_a_shape_that_cannot_be_extended_is_refused(text):
    assert N.with_rust_side(text, RS, NOTE) is None


def test_only_the_note_of_the_harness_is_refreshed():
    text = N.with_rust_side(HEAD + "  known_differences:\n    - \"relu à la main\"\n", RS, NOTE)
    name = Path(RS).name
    assert N.with_fresh_note(text, name, NOTE.replace("2026-12-22", "2027-01-02")) == text
    new = N.with_fresh_note(text, name, NOTE.replace("3 cellules", "4 cellules"))
    assert yaml.safe_load(new)[0]["known_differences"] == ["relu à la main", NOTE.replace("3 cellules", "4 cellules")]
    assert N.with_fresh_note(text, "S-02-Autre-Rust.ipynb", NOTE.replace("3 c", "4 c")) == text
    by_hand = text.replace("harnais nb_coder", "relecture")
    assert N.with_fresh_note(by_hand, name, NOTE.replace("3 c", "4 c")) == by_hand


@pytest.mark.parametrize("tail", ["  known_differences:\n    - une note\n  parity_level: semantic\n",
                                  "  known_differences: [une note]\n"])
def test_the_differences_of_an_operator_are_added_once(tail):
    items = ["SHA-256 réécrit en std ; l'« Option » rendue", "une note"]
    new = N.with_known_differences(HEAD + tail, items)
    assert yaml.safe_load(new)[0]["known_differences"] == ["une note", items[0]]
    assert N.with_known_differences(new, items) == new
    assert N.with_known_differences(HEAD, items) is None and N.with_known_differences(HEAD, ()) == HEAD


ENGINE = "Côté Rust (evcxr) : bibliothèque standard seule."


@pytest.mark.parametrize("reason, want", [
    pytest.param('"Les deux carnets simulent ; rien n\'est importé des deux côtés."',
                 "Les carnets Python et C# simulent ; rien n'est importé des côtés Python et C#.", id="double quotes"),
    pytest.param("'les DEUX jumeaux l''écrivent'", "les jumeaux Python et C# l'écrivent.", id="single quotes, no final stop"),
    pytest.param("aucun moteur a la place des deux\n    implementations",
                 "aucun moteur a la place des implementations Python et C#.", id="plain, cut inside the phrase"),
    pytest.param("|\n    Les deux versions simulent.\n    Deuxième ligne.", "Les versions Python et C# simulent. Deuxième ligne.", id="block"),
    pytest.param('"Python : PuLP. C# : OR-Tools"', "Python : PuLP. C# : OR-Tools.", id="nothing counted"),
])
@pytest.mark.parametrize("eol", ["\n", "\r\n"])
def test_the_reason_of_a_pair_counts_its_rust_side(reason, want, eol):
    """Six reviews of 22/12: three notebooks in the pair, « les deux carnets » in its reason."""
    text = (HEAD + f"  rust: {RS}\n  bridge_verdict_reason: {reason}\n  known_differences:\n    - une note\n").replace("\n", eol)
    new = N.with_rust_in_reason(text, ENGINE)
    old, got = yaml.safe_load(text)[0], yaml.safe_load(new)[0]
    assert " ".join(got.pop("bridge_verdict_reason").split()) == f"{want} {ENGINE}"
    old.pop("bridge_verdict_reason")
    assert got == old
    assert N.with_rust_in_reason(new, ENGINE) == new
    assert ("\r\n" in new) == (eol == "\r\n") and not re.search(r"(?<!\r)\n", new if eol == "\r\n" else "")


@pytest.mark.parametrize("tail", [
    f"  rust: {RS}\n  bridge_verdict_reason: \"Les deux carnets ; côté Rust, le noyau est réécrit.\"\n",   # already said
    '  bridge_verdict_reason: "Les deux carnets."\n',                                                       # no Rust side
    f"  rust: {RS}\n",                                                                                      # no reason
    f"  rust: {RS}\n  bridge_verdict_reason: null\n",
])
def test_a_reason_that_needs_nothing_is_left_alone(tail):
    assert N.with_rust_in_reason(HEAD + tail, ENGINE) == HEAD + tail


def test_a_pair_without_a_csharp_side_speaks_of_python_and_rust():
    text = f"- name: Demo\n  python: {PY}\n  rust: {RS}\n  bridge_verdict_reason: Les deux carnets.\n"
    assert N.with_rust_in_reason(text, ENGINE) == text


def test_the_engine_sentence_is_measured_on_the_two_notebooks(tmp_path):
    wt = _repo(tmp_path)
    def cells(rel, *codes):
        (wt / rel).write_text(json.dumps({"cells": [{"cell_type": "code", "source": c} for c in codes]}), encoding="utf-8")
    cells(PY, "import numpy as np\nimport math", "from scipy import stats")
    cells(RS, "fn main() {}")
    assert N.rust_engine_sentence(wt, RS, PY) == ("Côté Rust (evcxr) : bibliothèque standard seule, sans les bibliothèques "
                                                  "importées par le jumeau Python (numpy, scipy).")
    cells(PY, "import math")
    assert N.rust_engine_sentence(wt, RS, PY) == ENGINE
    cells(RS, ":dep plotters = \"0.3\"\n:dep rand")
    assert N.rust_engine_sentence(wt, RS, PY) == "Côté Rust (evcxr) : crates plotters, rand."


def _cells(wt, rel, *codes):
    (wt / rel).write_text(json.dumps({"cells": [{"cell_type": "code", "source": c} for c in codes]}),
                          encoding="utf-8")


def test_the_engine_of_a_rust_port_is_read_in_its_cells(tmp_path):
    wt = _repo(tmp_path)
    _cells(wt, RS, "fn main() {}", ':dep smartcore = { version = "0.7.0", features = ["datasets"] }',
           ":dep rand = \"0.8\"\nlet x = 1;")
    assert N.rust_side_engine(wt, RS) == {
        "engine": "rand et smartcore",
        "entry": "crates charges par :dep (cellules 1, 2) : smartcore 0.7.0, rand 0.8"}
    _cells(wt, RS, "fn main() {}")
    assert N.rust_side_engine(wt, RS) == {
        "engine": N.OWN_CODE,
        "entry": "bibliotheque standard seule (noyau evcxr), aucun :dep (1 cellule(s) de code)"}
    absent = N.rust_side_engine(wt, "MyIA.AI.Notebooks/S/S-09-Absent-Rust.ipynb")
    assert absent == {"engine": N.UNREAD,
                      "entry": "carnet absent de l'arbre a l'enregistrement, moteurs non lus"}


ENGINES = ('  engines:\n    python: {engine: "Z3", entry: "z3-solver, API Python"}\n'
           '    csharp: {engine: "Z3", entry: "NuGet Microsoft.Z3"}\n'
           '  implementation_independence: same-engine\n')
CRATE = {"engine": "smartcore", "entry": "crates charges par :dep (cellules 2) : smartcore 0.7.0"}


@pytest.mark.parametrize("tail", ["  known_differences:\n    - une note\n", ""])
@pytest.mark.parametrize("eol", ["\n", "\r\n"])
def test_the_rust_side_of_an_entry_with_engines_gets_its_own(tail, eol):
    """#34219: every declared side has an engine. `same-engine` beside a Rust port that loads
    another crate no longer holds: the value is read again, from the three names."""
    text = (HEAD + ENGINES + tail).replace("\n", eol)
    new = N.with_rust_side(text, RS, NOTE, CRATE)
    old, got = yaml.safe_load(text)[0], yaml.safe_load(new)[0]
    assert got.pop("rust") == RS
    assert got.pop("known_differences") == [*(old.pop("known_differences", None) or []), NOTE]
    assert got.pop("engines") == old.pop("engines") | {"rust": CRATE}
    assert got.pop("implementation_independence") == "distinct-engines"
    assert old.pop("implementation_independence") == "same-engine" and got == old
    # every line kept, in order, but the one whose value is read again
    kept = [line for line in text.splitlines() if not line.startswith("  implementation_independence:")]
    rest = iter(new.splitlines())
    assert all(line in rest for line in kept) and len(kept) == len(text.splitlines()) - 1
    assert re.search(r'csharp: \{engine: "Z3"[^\r\n]*\}\r?\n    rust: \{engine: "smartcore"', new)
    assert re.search(r"\}\r?\n  implementation_independence: distinct-engines(\r?\n|$)", new)
    assert ("\r\n" in new) == (eol == "\r\n") and not re.search(r"(?<!\r)\n", new if eol == "\r\n" else "")
    assert N.with_rust_engine(new, CRATE) == new                  # already named: nothing moves


def test_a_value_the_rule_still_accepts_is_not_read_again():
    """A judgment written by hand is not replaced by the reading of the names: the value moves
    only when the registry's rule refuses it beside the third name."""
    same = HEAD + ENGINES + "  known_differences:\n    - une note\n"
    z3 = {"engine": "Z3", "entry": "crate `z3`, liaisons libz3"}
    got = yaml.safe_load(N.with_rust_side(same, RS, NOTE, z3))[0]
    assert got["implementation_independence"] == "same-engine" and got["engines"]["rust"] == z3
    hand = (HEAD + ENGINES.replace("same-engine", "independent-rewrite")
            .replace('csharp: {engine: "Z3", entry: "NuGet Microsoft.Z3"}',
                     'csharp: {engine: ".NET BCL", entry: "ecrit dans le carnet"}')
            + "  known_differences: [a]\n")
    std = {"engine": N.OWN_CODE, "entry": "bibliotheque standard seule"}
    got = yaml.safe_load(N.with_rust_side(hand, RS, NOTE, std))[0]
    assert got["implementation_independence"] == "independent-rewrite" and got["engines"]["rust"] == std
    # without the rule's word on it: the entry has no value, the three names decide
    quiet = N.with_rust_side(HEAD + ENGINES.replace("  implementation_independence: same-engine\n", "")
                             + "  known_differences: [a]\n", RS, NOTE, std)
    assert yaml.safe_load(quiet)[0]["implementation_independence"] == "independent-rewrite"
    assert re.search(r'\}\n  implementation_independence: independent-rewrite\n', quiet)


def test_an_entry_written_before_the_field_is_never_completed():
    text = HEAD + "  parity_level: semantic\n  known_differences:\n    - une note\n"
    new = N.with_rust_side(text, RS, NOTE, CRATE)
    assert new is not None and "engines" not in new and "independence" not in new
    assert N.with_rust_engine(new, CRATE) == new
    # a caller that did not read the Rust port's engine declares the side and nothing else
    plain = N.with_rust_side(HEAD + ENGINES + "  known_differences: [a]\n", RS, NOTE)
    assert "rust" not in yaml.safe_load(plain)[0]["engines"]


def test_a_rust_side_declared_by_hand_receives_its_engine(tmp_path):
    """An entry that carries the engines of Python and C# and declares Rust without one is
    refused by the registry's rule; the declaration pass completes it."""
    pair = HEAD + f"  rust: {RS}\n" + ENGINES + "  known_differences:\n    - une note\n"
    wt = _repo(tmp_path, pair=pair)
    done = N.register_rust_side(wt, "Demo Pair", RS, PY, "myia-ai-01:vllm")
    assert done["held"] and done["file"]
    got = yaml.safe_load(_pair(wt).decode("utf-8"))[0]
    assert got["engines"]["rust"]["engine"] == N.OWN_CODE
    assert got["implementation_independence"] == "independent-rewrite"   # `same-engine` beside `code du carnet`
    again = N.register_rust_side(wt, "Demo Pair", RS, PY, "myia-ai-01:vllm")
    assert again["why"] == "already declared" and again["held"]


def test_the_first_delivery_and_a_revision_both_write_the_reason(tmp_path):
    pair = HEAD + '  bridge_verdict_reason: "Les deux carnets simulent."\n'
    wt = _repo(tmp_path, pair=pair)
    assert _seal(wt)["wrote"]
    said = yaml.safe_load(_pair(wt).decode("utf-8"))[0]["bridge_verdict_reason"]
    assert said == f"Les carnets Python et C# simulent. {ENGINE}"
    # A pair delivered before this rule: the revision writes it.
    (wt / "scripts/notebook_tools/twin_pairs.d/demo-pair.yaml").write_bytes(
        _pair(wt).decode("utf-8").replace(said, "Les deux carnets simulent.").encode("utf-8"))
    assert N.register_rust_side(wt, "Demo Pair", RS, PY, "myia-ai-01:vllm")["file"]
    assert yaml.safe_load(_pair(wt).decode("utf-8"))[0]["bridge_verdict_reason"] == said


def test_a_long_note_stops_after_a_whole_item_and_says_where_the_rest_is(tmp_path):
    wt = _repo(tmp_path)
    entry = wt / N.conformance_file(RS)
    entry.parent.mkdir(parents=True)
    entry.write_text("".join(f"#   - c{k}: sortie riche côté Python, non mesurée\n" for k in range(60)), encoding="utf-8")
    note = N.rust_side_note(wt, RS, PY, "myia-ai-01:vllm")
    assert len(note) <= N.RUST_SIDE_NOTE_MAX
    assert note.endswith(f"non mesurée ; suite dans rust_conformance.d/{entry.name}")


# ---------------------------------------------------------------- a repository and its organ

_ORGAN = r'''import pathlib, re, subprocess, sys
a = sys.argv[1:]
d = pathlib.Path("scripts/notebook_tools/twin_pairs.d")
if "--check" in a:                       # like the real one: blind to a Rust side never attested
    sys.exit(CHECK_RC)
if "--force" in a and not FORCE_OK or "--force" not in a and not UPDATE_OK:
    print("refus asymetrique"); sys.exit(1)
rust = re.search(r"(?m)^  rust: (\S+)", (d / "demo-pair.yaml").read_text(encoding="utf-8"))
if rust and "--force" not in a and NOOP:
    sys.exit(0)
sha = lambda p: subprocess.run(["git", "rev-parse", "HEAD:" + p], capture_output=True, text=True).stdout.strip()
n = max([int(p.name[:4]) for p in (d / "demo-pair").glob("*.yaml")] or [0]) + 1
(d / "demo-pair").mkdir(exist_ok=True)
(d / "demo-pair" / f"{n:04d}-2026-12-22-x.yaml").write_text(
    "by: " + a[a.index("--by") + 1] + "\npython_sha: x\n" + (f"rust_sha: {sha(rust.group(1))}\n" if rust else ""),
    encoding="utf-8")
'''


def _git(wt, *args):
    p = subprocess.run(["git", "-C", str(wt), *args], capture_output=True, text=True, encoding="utf-8")
    assert p.returncode == 0, p.stderr
    return p.stdout


def _repo(tmp_path, pair=HEAD, update_ok=True, force_ok=True, check_rc=0, noop=False):
    wt = tmp_path / "wt"
    (wt / "scripts/notebook_tools/twin_pairs.d/demo-pair").mkdir(parents=True)
    (wt / "scripts/notebook_tools/check_twin_parity.py").write_text(
        _ORGAN.replace("UPDATE_OK", str(update_ok)).replace("FORCE_OK", str(force_ok))
        .replace("CHECK_RC", str(check_rc)).replace("NOOP", str(noop)), encoding="utf-8")
    (wt / "scripts/notebook_tools/twin_pairs.d/demo-pair.yaml").write_bytes(pair.encode("utf-8"))
    (wt / "scripts/notebook_tools/twin_pairs.d/demo-pair/0001-2026-11-01-x.yaml").write_text(
        "by: autre:lane\npython_sha: x\n", encoding="utf-8")
    for rel in (PY, RS):
        (wt / rel).parent.mkdir(parents=True, exist_ok=True)
        (wt / rel).write_text(json.dumps({"cells": [{"cell_type": "markdown", "source": rel}]}), encoding="utf-8")
    _git(wt, "init", "-q", "-b", "main")
    _git(wt, "config", "user.email", "t@t.invalid")
    _git(wt, "config", "user.name", "t")
    _git(wt, "add", "-A")
    _git(wt, "commit", "-q", "-m", "base")
    return wt


def _pair(wt):
    return (wt / "scripts/notebook_tools/twin_pairs.d/demo-pair.yaml").read_bytes()


def _seal(wt):
    return N.declare_and_seal(wt, "Demo Pair", RS, PY, "myia-ai-01:vllm")


def test_declared_and_attested_then_the_second_run_writes_nothing(tmp_path):
    wt = _repo(tmp_path)
    first = _seal(wt)
    assert first["rust_side"]["declared"] and first["rust_held"] is True and first["wrote"]
    assert N.rust_side_guard(first) == []
    assert N.commit_registry(wt, "rescelle")["ok"]
    assert _git(wt, "status", "--porcelain") == ""
    before, head = _pair(wt), _git(wt, "rev-parse", "HEAD")
    N_update = _git(wt, "ls-files", "scripts/notebook_tools/twin_pairs.d/demo-pair")
    second = N.register_rust_side(wt, "Demo Pair", RS, PY, "myia-ai-01:vllm")
    assert second == {"declared": False, "held": True, "why": "already declared"}
    assert _pair(wt) == before and _git(wt, "rev-parse", "HEAD") == head
    assert _git(wt, "ls-files", "scripts/notebook_tools/twin_pairs.d/demo-pair") == N_update


def test_a_revision_adds_the_differences_of_its_operator_to_a_declared_pair(tmp_path):
    wt = _repo(tmp_path)
    assert _seal(wt)["wrote"] and N.commit_registry(wt, "rescelle")["ok"]
    res = N.declare_and_seal(wt, "Demo Pair", RS, PY, "myia-ai-01:vllm", ["exercices rendus en Option"])
    assert res["wrote"] and res["rust_held"] is True
    assert yaml.safe_load(_pair(wt).decode("utf-8"))[0]["known_differences"][-1] == "exercices rendus en Option"
    assert N.commit_registry(wt, "note")["ok"]
    before = _pair(wt)
    N.register_rust_side(wt, "Demo Pair", RS, PY, "myia-ai-01:vllm", ["exercices rendus en Option"])
    assert _pair(wt) == before


def test_a_refused_seal_puts_the_pair_file_back_and_holds_the_branch(tmp_path):
    wt = _repo(tmp_path, update_ok=False, force_ok=False, check_rc=1)
    sealed = _seal(wt)
    assert _pair(wt) == HEAD.encode("utf-8") and _git(wt, "status", "--porcelain") == ""
    assert sealed["rust_held"] is False and not sealed["wrote"]
    (guard,) = N.rust_side_guard(sealed)
    assert N.red_guards([guard]) == ["rust-side"] and "reseal refused" in guard["tail"]


def test_a_green_check_does_not_hide_a_rust_side_without_attestation(tmp_path):
    """`--update` answers no-op and `--check` green on a declared side nobody attested."""
    wt = _repo(tmp_path, noop=True)
    sealed = _seal(wt)
    assert sealed["reseal"]["forced"] and sealed["rust_held"] is True


def test_another_rust_notebook_is_left_alone_and_holds_the_branch(tmp_path):
    pair = HEAD + "  rust: MyIA.AI.Notebooks/S/S-01-Autre-Rust.ipynb  # posé par une autre lane\n"
    wt = _repo(tmp_path, pair=pair)
    sealed = _seal(wt)
    assert _pair(wt) == pair.encode("utf-8") and sealed["rust_held"] is False
    assert "another Rust notebook" in N.rust_side_guard(sealed)[0]["tail"]


def test_the_guard_says_nothing_outside_a_rust_port(tmp_path):
    wt = _repo(tmp_path)
    sealed = N.declare_and_seal(wt, "Demo Pair", PY.replace("-Python", "-CSharp"), PY, "myia-ai-01:vllm")
    assert sealed["rust_held"] is None and N.rust_side_guard(sealed) == []
    assert b"rust:" not in _pair(wt)


def test_a_registry_commit_that_fails_is_red(tmp_path):
    wt = _repo(tmp_path)
    done = N.commit_registry(wt, "rien à commettre")
    assert not done["ok"] and N.red_guards(N.registry_commit_guard(done)) == ["registry-commit"]
    assert N.registry_commit_guard(None) == [] and N.registry_commit_guard({"ok": True}) == []


def test_the_reseal_of_a_later_pass_goes_through_the_same_path(tmp_path):
    wt = _repo(tmp_path)
    res = N._reseal_after(wt, RS, PY, "myia-ai-01:vllm", None)
    assert res["rust_side"]["declared"] and res["red"] == [], res
    assert "Le côté `rust:` de la paire est déclaré" in _git(wt, "log", "-1", "--format=%B")
    wt2 = _repo(tmp_path / "two", update_ok=False, force_ok=False, check_rc=1)
    assert N.red_guards(N._reseal_after(wt2, RS, PY, "myia-ai-01:vllm", None)["red"]) == ["rust-side"]


# ---------------------------------------------------------------- one grammar, two gates

def _cell(text, svg=False):
    outs = [{"output_type": "stream", "name": "stdout", "text": text}]
    if svg:
        outs.append({"output_type": "display_data", "data": {"image/svg+xml": "<svg/>"}})
    return {"cell_type": "code", "source": "", "outputs": outs}


@pytest.mark.parametrize("line", ["Imports OK : numpy, matplotlib", "NumPy 2.5.2 | matplotlib 3.10.8",
                                  "Python 3.13.16, stdlib only", "Configuration : numpy 2.4.4, graine 42",
                                  "Environnement pret : numpy + matplotlib"])
def test_what_the_banner_gate_refuses_the_conformance_gate_does_not_compare(line):
    assert H.python_banners([_cell(line + "\nTotal : 3\n")])
    assert N.drop_leading_env_banner(line + "\nTotal : 3\n")[0] == "Total : 3\n"
    # the corrected Rust cell passes both, and its result line is still compared
    fixed = "Rust, bibliothèque standard seule\nTotal : 3\n"
    assert H.python_banners([_cell(fixed)]) == []
    assert N.drop_leading_env_banner(fixed)[0] == "Total : 3\n"


@pytest.mark.parametrize("line", ["numpy 2.4.4 : score=123", "numpy  12.34 ms", "numpy, scipy, pandas",
                                  "Rust 12.5 ms", "Total chargé : 3.10",
                                  "Environnement : numpy", "Environnement pret : numpy, 3 essais"])
def test_a_result_line_is_neither_refused_nor_dropped(line):
    text = line + "\nTotal : 3\n"
    assert H.python_banners([_cell(text), _cell(text, svg=True)]) == []
    assert N.drop_leading_env_banner(text)[0] == text


def test_below_the_head_a_banner_is_refused_in_a_figure_cell_only():
    text = "Total : 3\nnumpy 2.5.2 | matplotlib 3.10.8\n"
    assert H.python_banners([_cell(text)]) == []
    assert H.python_banners([_cell(text, svg=True)])
