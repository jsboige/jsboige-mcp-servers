"""29/12, CoursIA#35257/#35258: what a program reads at the first build reaches the reviser."""
import importlib.util
import json
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent


def load(name):
    spec = importlib.util.spec_from_file_location(name, HERE / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


H = load("nb_coder_rust_hygiene")
D = load("nb_coder_driver")
F = load("nb_coder_figures")


def code(src, svg=None):
    out = [{"output_type": "display_data", "data": {"image/svg+xml": svg}}] if svg else []
    return {"cell_type": "code", "source": src, "outputs": out}


def md(src):
    return {"cell_type": "markdown", "source": src}


def found(rs, rule, py=()):
    return [f["cell"] for f in H.hygiene_findings({"cells": list(py)}, {"cells": rs}, rules={rule})]


# ---- an assertion that tells nothing ---------------------------------------------------------------

def lessons(src):
    return [(f["rule"], f["blocking"]) for f in F.lesson_findings({"cells": []}, {"cells": [code(src)]})]


def test_a_name_read_back_is_a_reserve():
    """RL-03 (ee22fb11), cell 29: « the buffer » of a page that has none."""
    src = "let total: usize = 5000;\nlet apres: usize = total;\nassert_eq!(apres, total);"
    assert lessons(src) == [("assertion-recalcul", False)]
    assert lessons("let mut n = 5;\nlet avant = n;\nn += 1;\nassert_eq!(n, avant);") == []
    # a field read before and after a call stays a check
    assert lessons("let avant = jeu.r;\nresout(&jeu);\nassert_eq!(jeu.r, avant);") == []


def test_a_distance_is_not_a_signed_difference():
    """`06-surface-riemann-Rust`, cell 14: the one published hit of the rule was a false one."""
    assert found([code("assert!((w * w - z).module() < 1e-12);")], "assert-no-abs") == []
    assert found([code("assert!(a - b < 1e-9);"), code("assert!((a - b) < 1e-9);")], "assert-no-abs") == [0, 1]


# ---- figures and tickets -------------------------------------------------------------------------

BAR = "<svg viewBox='0 0 100 100'><rect x='10' y='{y}' width='10' height='{h}'/></svg>"


def test_a_bar_of_negative_height_blocks():
    """ICT-04b (8fe26d87), cell 23: 21 bars of negative height, three rounds long."""
    kinds = [[(f["rule"], f["blocking"]) for f in F.svg_findings(BAR.format(y=y, h=h), 0)]
             for y, h in ((80, -40), (40, 40))]
    assert kinds == [[("rectangle-negatif", True)], []]


def test_a_ticket_is_read_before_the_first_code_cell_only():
    page = [md("# Titre\nEpic **#4588** — tri"), md("Voir [Search-02](a.ipynb)"), code("let x = 1;"),
            md("La question reste ouverte (issue #12).")]
    assert found(page, "tracker-line") == [0]
    assert found([md("# T"), code("x"), md("> Carnet issu de l'EPIC #26534.")], "tracker-line") == [2]


def test_the_last_of_equal_maxima_is_named_where_the_twin_takes_the_first():
    """ICT-15c (0f4064b4), cell 5: six strategies start with equal shares, `max_by` named the last."""
    last = "let d = row.iter().enumerate().max_by(|x, y| x.1.partial_cmp(y.1).unwrap()).unwrap().0;"
    first = last.replace(".unwrap()).unwrap()", ".unwrap().then(y.0.cmp(&x.0))).unwrap()")
    by_index = "let d = (0..n).max_by(|&a, &b| v[a].partial_cmp(&v[b]).unwrap()).unwrap();"
    value = "let m = v.iter().cloned().max_by(|a, b| a.partial_cmp(b).unwrap()).unwrap();"

    def cells(src, twin="i = np.argmax(row)"):
        return [f["cell"] for f in H.hygiene_findings({"cells": [code(twin)]}, {"cells": [code(src)]},
                                                     rules={"argmax-last"})]
    assert cells(last) == cells(by_index) == [0] and cells("let a = 1;\nlet x = f(|| { " + last + " });") == [0]
    assert cells(first) == cells(value) == cells("// " + last) == []
    assert cells(last, "m = max(row)") == [] and cells(last, "i = max(range(3), key=row.get)") == [0]


# ---- the gate and the reviser --------------------------------------------------------------------

def pair(tmp_path, rs):
    src, dst = tmp_path / "src.ipynb", tmp_path / "dst.ipynb"
    src.write_text(json.dumps({"cells": [md("# Titre")]}), encoding="utf-8")
    dst.write_text(json.dumps({"cells": rs}), encoding="utf-8")
    return src, dst


def test_the_reading_gate_reports_and_never_blocks(tmp_path):
    src, dst = pair(tmp_path, [md("# T\nSee #9533"), code("// comme en Python\nassert!(a - b < 1e-9);")])
    assert D.rust_hygiene_gate(src, dst)["ok"]
    gate = D.rust_reading_gate(src, dst)
    assert gate["ok"] and gate["detail"]["total"] == 3
    assert sorted(f["rule"] for f in gate["detail"]["findings"]) == ["assert-no-abs", "parity-talk", "tracker-line"]
    assert "rust-reading" in D.advisory_gate_block([gate])
    # a gate that passed is not a repair: nothing to seed a round with
    assert D.gate_repair_findings({"gates": [gate]}) == []
    handed = D.reading_findings({"gates": [gate]})
    assert [f["severity"] for f in handed] == ["minor"] * 3
    assert all(f["detail"].startswith("relevé automatique (") for f in handed)
    reserve = {"rule": "textes-superposes", "text": "x", "cell": 4, "blocking": False}
    figures = {"gate": "rust-figures", "ok": True, "detail": {"reserves": [reserve] * 7}}
    assert len(D.reading_findings({"gates": [figures, gate]})) == 3 + D.READING_SAME_MAX
    missing = D.rust_reading_gate(tmp_path / "absent", dst)
    assert missing["ok"] and missing["detail"]["measured"] is False
    assert D.reading_findings({"gates": [missing]}) == [] == D.reading_findings({})


def test_no_rule_is_both_blocking_and_read():
    assert not H.BLOCKING_RULES & H.READING_RULES
    known = H.hygiene_findings.__code__.co_consts
    names = {c for t in known if isinstance(t, tuple) for c in t} | set(filter(lambda c: isinstance(c, str), known))
    assert H.BLOCKING_RULES | H.READING_RULES <= names


# ---- the footer note a Rust port does not carry --------------------------------------------------

NOTE = "`> Carnet issu de l'EPIC #N.`"


def test_no_prompt_offers_a_rust_port_the_provenance_note():
    """ICT-02 (6f3abaf8), cell 29: the producer added the note its conventions refuse, because
    three prompts named it as the one exception."""
    failing = [{"idx": 3, "coord_excerpt": "See #4", "current_source": "x"}]
    assert NOTE in D.md_repair_prompt(failing)
    assert NOTE not in D.md_repair_prompt(failing, rust=True)
    hit = {"gate": "coord-refs", "ok": False, "detail": {"hits": [{"cell": 2, "excerpt": "See #4"}]}}
    assert NOTE in D.gate_repair_findings({"gates": [hit]})[0]["detail"]
    rust = D.gate_repair_findings({"gates": [hit, {"gate": "rust-hygiene", "ok": True}]})[0]["detail"]
    assert NOTE not in rust and "See #4" in rust
    twin = [md("# T\nSee #4588"), md("Bilan du carnet.\n\n> Carnet issu de l'EPIC #26534.")]
    seg = [{"idx": 0, "cell_type": "markdown"}, {"idx": 1, "cell_type": "markdown"}]
    asked = D.creation_json_prompt(seg, 2, src_cells=twin, rust=True)
    assert "Bilan du carnet." in asked and "#26534" not in asked and NOTE not in asked
    other = D.creation_json_prompt(seg, 2, src_cells=twin)
    assert "#26534" in other and NOTE in other


# ---- where the notebook stops ---------------------------------------------------------------------

def picture(mime, blob, plain=None):
    data = {mime: blob} if plain is None else {mime: blob, "text/plain": plain}
    return {"output_type": "display_data", "data": data}


def diff_of(tmp_path, V, left, right):
    paths = []
    for name, outputs in (("src", left), ("built", right)):
        p = tmp_path / f"{name}.ipynb"
        cell = {"cell_type": "code", "source": name, "outputs": outputs, "metadata": {},
                "execution_count": 1}
        p.write_text(json.dumps({"cells": [cell], "nbformat": 4, "nbformat_minor": 5}),
                     encoding="utf-8")
        paths.append(p)
    return V.cell_diffs(*paths)


def test_equal_texts_beside_two_pictures_are_said_equal(tmp_path):
    """ICT-02 (6f3abaf8), cell 16: rejected for a blank line that neither text holds."""
    pytest.importorskip("mcp")
    V = load("nb_coder_verify")
    said = {"output_type": "stream", "name": "stdout", "text": "retour : True\n"}
    png = picture("image/png", "iVBORw0KGgo=", "<Figure size 1000x500 with 1 Axes>")
    svg = picture("image/svg+xml", "<svg viewBox='0 0 1 1'/>")
    row, = diff_of(tmp_path, V, [said, png], [said, svg])
    assert row["src_text"] != row["built_text"] and row["texte_identique"] is True
    blank = {"output_type": "stream", "name": "stdout", "text": "\n"}
    row, = diff_of(tmp_path, V, [said, png], [said, blank, svg])
    assert row["texte_identique"] is False


def test_the_prompt_says_where_the_notebook_stops():
    """ICT-15l (233c6524) and ICT-15-EnjeuBattery (a9e0d334): the harness's own annexes were
    rejected as cells of the page."""
    pytest.importorskip("mcp")
    V = load("nb_coder_verify")
    digest = [{"cell": 0, "n": 1, "types": ["stream"], "bytes": 1, "sha": "00000000"}]
    diffs = [{"cell": 0, "kind": "edited", "texte_identique": True, "src_text": "a", "built_text": "b"}]
    issue = {"title": "t", "body": "b"}
    source = V.verify_prompt(issue, "SRC", "LA-VUE", {}, "", digest, digest, diffs,
                             prior={"findings": []})
    spec = V.verify_prompt(issue, "SRC", "LA-VUE", {}, "", mode="spec", built_outputs={"cells": []})
    for prompt, annexes in ((source, ("## Annexe sorties — empreintes", "## Annexe différences",
                                      "## Tour précédent", "## Faits mécaniques")),
                            (spec, ("## Annexe sorties du LIVRABLE", "## Faits mécaniques"))):
        assert prompt.count("## FIN DU LIVRABLE") == 1
        end = prompt.index("## FIN DU LIVRABLE")
        assert prompt.index("LA-VUE") < end
        assert all(prompt.index(a) > end for a in annexes)


def test_the_prompt_asks_for_a_case_before_calling_an_algorithm_wrong():
    """ICT-15j (aae00a3d), three rounds: « la persistance n'est pas calculée » on a reduction that
    printed the twin's own numbers."""
    pytest.importorskip("mcp")
    V = load("nb_coder_verify")
    p = V.verify_prompt({"title": "t", "body": "b"}, "SRC", "BUILT", {}, "", [], [], [])
    assert "un petit cas, écrit dans `detail`" in p
    assert "la comparaison au jumeau est leur seconde voie" in p


def test_the_prompt_says_that_the_kernel_has_run_the_page():
    """MIMO-04 (7bf02bea): « `(s > 0.0) as usize` est interdit en Rust » on an executed cell."""
    pytest.importorskip("mcp")
    V = load("nb_coder_verify")
    issue = {"title": "t", "body": "b"}
    for p in (V.verify_prompt(issue, "SRC", "BUILT", {}, "", [], [], []),
              V.verify_prompt(issue, "SRC", "BUILT", {}, "", mode="spec", built_outputs={"cells": []})):
        assert "Une cellule à `ok: true` a compilé" in p
