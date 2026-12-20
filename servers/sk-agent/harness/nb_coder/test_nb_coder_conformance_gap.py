# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Born in THIS tree (20/12, ai01-vllm): not a copy of any frozen file, and it has no
# counterpart under jsboige/vllm (that copy is frozen at the cutover SHA below).
# Cutover SHA carried as every file of this tree does (test_harness_portable):
# 7a09e1caec22441d9402ab25a222206c8905bfe1
# -----------------------------------------------------------------------------
"""Kind of a rust-conformance gap, said to the coder (CoursIA#33073, 20/12).

The gate compares each Rust cell's output to the Python twin's same-index cell
as strict text. Its repair finding told every coder to "align the println!" --
also when the two outputs shared their labels, their order and their line count
and differed only in COMPUTED numbers (an incomplete OWL-RL closure: 158
triplets against the twin's 270). That coder rightly contested the advice and
sent the cell back unchanged. These tests pin the kind read from the two
COMPLETE texts the gate compared (numbers / format / text / nothing), that the
gate writes it on its own finding, and that the repair finding says what a
numbers-only or a format gap is while every other finding stays byte for byte
what it was.
"""
import importlib.util
import json
from pathlib import Path

import pytest

_HERE = Path(__file__).resolve().parent


def _driver():
    pytest.importorskip("mcp")
    spec = importlib.util.spec_from_file_location("nbcd_cgap", _HERE / "nb_coder_driver.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _stream(text: str) -> dict:
    return {"output_type": "stream", "name": "stdout", "text": text}


def _code(outputs: list) -> dict:
    return {"cell_type": "code", "source": "x", "outputs": outputs, "metadata": {},
            "execution_count": 1}


def _nb(path: Path, cells: list, language: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"cells": cells, "nbformat": 4, "nbformat_minor": 5,
                                "metadata": {"kernelspec": {"language": language,
                                                            "name": language}}},
                               ensure_ascii=False, indent=1), encoding="utf-8")
    return path


# The shape of CoursIA#33073's cell 18: same labels, same order, same line
# count, four numbers that differ.
TWIN = ("cl(L_t)   : 270 triplets\n"
        "cl(L_t+1) : 305 triplets\n"
        "\n"
        "Delta d'inferences : 35 nouveaux triplets\n"
        "... et 23 de plus.\n")
PORT_INCOMPLETE = (TWIN.replace("270", "158").replace("305", "194")
                   .replace("35", "36").replace("23", "24"))
assert PORT_INCOMPLETE != TWIN

# A wall-clock line: the gate keeps its PRESENCE on both sides, never its value.
DUR_TWIN = "n = 3\nTemps : 1.72 ms\nx = 1.5\n"
DUR_PORT = "n = 3\nTemps : 42.10 ms\nx = 1,50\n"

SPEC_MASK = ("## Tolerances\n\n"
             "| Cellule (source) | Grandeur comparee | Tolerance | Compare a |\n"
             "|---|---|---|---|\n"
             "| 0 | nombre de triplets | non comparée | sortie Python cellule 0 |\n")


# --------------------------------------------------------- conformance_gap_kind

def test_numbers_only_gap_is_numbers():
    nbcd = _driver()
    assert nbcd.conformance_gap_kind(TWIN, PORT_INCOMPLETE) == "numbers"


def test_same_number_other_writing_is_format():
    nbcd = _driver()
    for twin, port in [("moyenne : 1.5\n", "moyenne : 1,50\n"),     # decimal separator
                       ("n = 12\n", "n = 12.0\n"),                 # a zero decimal part
                       ("n = 1000\n", "n = 1,000\n"),              # a thousands separator
                       ("n = 1e3\n", "n = 1000.0\n"),              # an exponent
                       ("n = 007\n", "n = 7\n"),                   # leading zeros
                       ("x 1.50 ; y 7\n", "x 1,5 ; y 07\n")]:      # several on one line
        assert nbcd.conformance_gap_kind(twin, port) == "format", (twin, port)


def test_same_digits_another_value_is_numbers():
    """The digits alone do not make one number: a misplaced separator is a value."""
    nbcd = _driver()
    for twin, port in [("n = 12\n", "n = 1.2\n"), ("n = 1.5\n", "n = 15\n"),
                       ("a 1\nb 2\n", "a 2\nb 1\n"), ("x 1e400\n", "x 2e400\n")]:
        assert nbcd.conformance_gap_kind(twin, port) == "numbers", (twin, port)


def test_the_wider_kind_decides_for_the_cell():
    """One line whose numbers changed value decides against lines that only changed
    writing."""
    nbcd = _driver()
    assert nbcd.conformance_gap_kind("x = 1.50\nn = 7\n", "x = 1.5\nn = 9\n") == "numbers"


def test_label_blank_order_or_line_count_is_text():
    nbcd = _driver()
    for twin, port in [("cl(L_t) : 270\n", "cl(Lt) : 270\n"),      # a label
                       ("cl(L_t)   : 270\n", "cl(L_t) : 270\n"),   # column padding
                       ("a 1\nb 2\n", "b 2\na 1\n"),              # an order
                       ("a 1\n", "a 1\nb 2\n"),                   # a line count
                       ("a 1\n", "a 1 2\n"),                      # a number more
                       ("a 1\n", "a 1 \n"),                       # a trailing blank
                       ("x = -1.5\n", "x = 1.5\n"),               # a sign
                       ("a 1\n", "")]:                            # nothing printed
        assert nbcd.conformance_gap_kind(twin, port) == "text", (twin, port)


def test_a_line_more_or_fewer_is_text_even_where_a_common_line_moves_a_number():
    """The line-count guard on its own. The `a line count` case above passes without
    it too: `zip` then reads only the common line, which is identical. Here the port
    adds a line AND moves a number on a common one -- without the guard the kinds read
    on the zipped lines are {same, numbers}, and the coder would be sent "recompute"
    where the line in excess is a println! affair. Same guard, one line fewer."""
    nbcd = _driver()
    for twin, port in [("a 1\nb 2\n", "a 1\nb 3\nc 4\n"),
                       ("a 1\nb 2\nc 4\n", "a 1\nb 3\n"),
                       ("a 1\n", "a 1\nb 2\nc 3\n")]:
        assert nbcd.conformance_gap_kind(twin, port) == "text", (twin, port)


def test_identical_outputs_carry_no_kind():
    nbcd = _driver()
    assert nbcd.conformance_gap_kind(TWIN, TWIN) == ""
    assert nbcd.conformance_gap_kind("", "") == ""


def test_version_tokens_are_compared_without_an_exception():
    """`1.2.3` is not a number: it is its own value, and one that moves is a numbers
    gap (the same decision, without a crash)."""
    nbcd = _driver()
    assert nbcd.conformance_gap_kind("pile : v1.2.3\n", "pile : v1.3.0\n") == "numbers"
    assert nbcd.conformance_gap_kind("pile : v1.2.3 (build 7)\n", "pile : v1.2.3 (build 7)\n") == ""


# --------------------------------------------------- the gate writes the kind

def _gate(tmp_path: Path, twin: str, port: str, spec_body: str | None = None) -> dict:
    nbcd = _driver()
    src = _nb(tmp_path / "twin.ipynb", [_code([_stream(twin)])], "python")
    built = _nb(tmp_path / "built.ipynb", [_code([_stream(port)])], "rust")
    return nbcd.rust_conformance_gate(src, built, spec_body=spec_body)


def test_gate_writes_the_kind_on_its_finding(tmp_path):
    g = _gate(tmp_path, TWIN, PORT_INCOMPLETE)
    assert g["ok"] is False and g["detail"]["measured"] is True and g["detail"]["cells"] == [0]
    f = g["detail"]["findings"]
    assert len(f) == 1 and f[0]["cell"] == 0 and f[0]["gap"] == "numbers"
    # the finding still opens with the gate's own excerpt (a tree that lists every
    # differing line goes on past the first one)
    assert f[0]["text"].startswith(
        "cellule 0 (c0_text) : ligne 1 : « cl(L_t)   : 158 triplets » contre "
        "« cl(L_t)   : 270 triplets » côté Python")


def test_gate_kinds_a_text_gap(tmp_path):
    assert _gate(tmp_path, "cl(L_t) : 270\n", "cl(Lt) : 270\n")["detail"]["findings"][0]["gap"] == "text"


def test_gate_kinds_a_format_gap(tmp_path):
    g = _gate(tmp_path, "moyenne : 1.5\n", "moyenne : 1,50\n")
    if g["ok"]:
        pytest.skip("this tree's integrate module gives way to a soft measure for a respelled "
                    "number of a single-segment cell: no finding, so no kind to write")
    assert g["detail"]["findings"][0]["gap"] == "format"


def test_a_conforming_port_writes_no_finding(tmp_path):
    g = _gate(tmp_path, TWIN, TWIN)
    assert g["ok"] is True and g["detail"]["findings"] == []


def test_a_duration_value_is_never_counted(tmp_path):
    """The gate compares durations by presence only: the kind is read from the same
    two texts, so a duration that floats says nothing (the gap below is the writing
    of `x`, and would read "numbers" if the duration were counted)."""
    assert _gate(tmp_path, DUR_TWIN, DUR_TWIN.replace("1.5", "1,50"))["ok"] is False
    assert _gate(tmp_path, DUR_TWIN, DUR_TWIN.replace("1.72", "42.10"))["ok"] is True   # durations alone
    assert _gate(tmp_path, DUR_TWIN, DUR_PORT)["detail"]["findings"][0]["gap"] == "format"
    assert _gate(tmp_path, DUR_TWIN, DUR_PORT.replace("x = 1,50", "x = 1.5"))["ok"] is True
    port = DUR_PORT.replace("n = 3", "n = 4").replace("x = 1,50", "x = 1.5")
    assert _gate(tmp_path, DUR_TWIN, port)["detail"]["findings"][0]["gap"] == "numbers"


def test_several_segments_decide_together(tmp_path):
    """A cell split by a duration line gives one divergence per segment; the cell's
    kind is the wider one, written on each of its findings."""
    port = "n = 4\nTemps : 42.10 ms\nx = 1.5 y\n"
    f = _gate(tmp_path, DUR_TWIN, port)["detail"]["findings"]
    assert [x["text"].split(" : ")[0] for x in f] == ["cellule 0 (c0_seg1)", "cellule 0 (c0_seg2)"]
    assert [x["gap"] for x in f] == ["text", "text"]


def test_a_cell_that_cannot_be_read_gets_no_kind(tmp_path, monkeypatch):
    """The kind is a bonus: a notebook the reader cannot open leaves the finding
    unkinded, and the gate still measures."""
    nbcd = _driver()
    src = _nb(tmp_path / "twin.ipynb", [_code([_stream(TWIN)])], "python")
    built = _nb(tmp_path / "built.ipynb", [_code([_stream(PORT_INCOMPLETE)])], "rust")

    class Flaky:
        def __init__(self, inner):
            self._inner = inner

        def __getattr__(self, name):
            return getattr(self._inner, name)

        def notebook_outputs(self, path):
            if Path(path).name == "built.ipynb":
                raise OSError("locked")
            return self._inner.notebook_outputs(path)

    real = nbcd._load_integrate_module
    monkeypatch.setattr(nbcd, "_load_integrate_module", lambda: Flaky(real()))
    g = nbcd.rust_conformance_gate(src, built)
    assert g["ok"] is False and g["detail"]["measured"] is True
    assert g["detail"]["findings"][0]["gap"] is None


def test_a_divergence_under_a_spec_mask_gets_no_kind(tmp_path):
    """A spec row that declares a value non-compared: what differs may be that value,
    so the finding keeps the generic advice. A strict row is no mask."""
    twin, port = "n = 270 triplets\nlabel A\n", "n = 158 triplets\nlabel B\n"
    strict = SPEC_MASK.replace("non comparée", "égalité stricte")
    assert _gate(tmp_path, twin, port, spec_body=SPEC_MASK)["detail"]["findings"][0]["gap"] is None
    assert _gate(tmp_path, twin, port, spec_body=strict)["detail"]["findings"][0]["gap"] == "text"


# ------------------------------------------------- the repair finding says it

def _findings(tmp_path: Path, twin: str, port: str) -> list:
    nbcd = _driver()
    return nbcd.gate_repair_findings({"gates": [_gate(tmp_path, twin, port)]})


def test_repair_finding_says_a_numbers_gap_is_the_computation(tmp_path):
    f = _findings(tmp_path, TWIN, PORT_INCOMPLETE)
    assert len(f) == 1 and f[0]["cell"] == 0 and f[0]["severity"] == "major"
    d = f[0]["detail"]
    # the finding still opens with the gate's own contract and excerpt
    assert d.startswith("porte rust-conformance en échec — la sortie de cette cellule Rust doit être "
                        "le texte EXACT de la sortie de la même cellule du jumeau Python")
    assert "« cl(L_t)   : 158 triplets »" in d
    # ... and ends by saying what the gap is
    assert " ; écart de NOMBRES seuls : libellés, ordre et nombre de lignes sont ceux du jumeau" in d
    assert "réaligner les `println!` ne peut rien y faire" in d
    assert "reprends le calcul de la même cellule du jumeau Python pas à pas" in d
    assert d.endswith("ne recopie jamais un nombre attendu en dur")


def test_repair_finding_says_a_format_gap():
    """Read on a hand-made finding: a tree whose integrate module gives way to a soft
    measure for a respelled number never writes one from its own gate."""
    nbcd = _driver()
    finding = {"cell": 0, "gap": "format",
               "text": "cellule 0 (c0_text) : ligne 1 : « moyenne : 1,50 » contre "
                       "« moyenne : 1.5 » côté Python"}
    d = nbcd.gate_repair_findings({"gates": [{"gate": "rust-conformance", "ok": False,
                                              "detail": {"measured": True, "cells": [0],
                                                         "findings": [finding]}}]})[0]["detail"]
    assert " ; écart de FORMAT : les nombres ont les mêmes valeurs des deux côtés" in d
    assert d.endswith("reprends l'écriture du jumeau, la valeur calculée inchangée")
    assert "NOMBRES seuls" not in d


def test_text_gap_and_unkinded_findings_are_unchanged(tmp_path):
    nbcd = _driver()
    # a text gap: labels, order and line counts ARE the println! business
    d = _findings(tmp_path, "cl(L_t) : 270\n", "cl(Lt) : 270\n")[0]["detail"]
    assert "écart de " not in d and "« cl(Lt) : 270 » contre « cl(L_t) : 270 » côté Python" in d
    # a finding written before the kind existed (no `gap` key) keeps its exact text
    old = {"cell": 4, "text": "cellule 4 (c4_text) : ligne 1 : « b » contre « a » côté Python"}
    f = nbcd.gate_repair_findings({"gates": [{"gate": "rust-conformance", "ok": False,
                                              "detail": {"measured": True, "cells": [4],
                                                         "findings": [old]}}]})
    assert f == [{"cell": 4, "severity": "major",
                  "detail": "porte rust-conformance en échec — " + nbcd._GATE_FIX_TEXT["rust-conformance"]
                            + " ; " + old["text"]}]
    # another gate's finding never reads a `gap`
    other = {"cell": 5, "gap": "numbers", "text": "cellule 5 : affiche « () », que le jumeau n'affiche pas"}
    f = nbcd.gate_repair_findings({"gates": [{"gate": "unit-result", "ok": False,
                                              "detail": {"cells": [5], "findings": [other]}}]})
    assert f == [{"cell": 5, "severity": "major",
                  "detail": "porte unit-result en échec — " + nbcd._GATE_FIX_TEXT["unit-result"]
                            + " ; " + other["text"]}]


def test_tolerance_cause_stays_before_the_note(tmp_path):
    """A spec without a tolerance table keeps its cause and remedy; the note follows."""
    nbcd = _driver()
    g = _gate(tmp_path, TWIN, PORT_INCOMPLETE)
    assert g["detail"]["spec_tolerances"] == 0
    d = nbcd.gate_repair_findings({"gates": [g]})[0]["detail"]
    assert (" ; " + nbcd.EMPTY_TOLERANCES_CAUSE + " ; " + nbcd.EMPTY_TOLERANCES_REMEDY) in d
    assert d.index(nbcd.EMPTY_TOLERANCES_REMEDY) < d.index("écart de NOMBRES seuls")
