"""The parity-talk rule, C# direction: a C# port names its conformance check, or
cites a cell number of the source (CoursIA#30919, PyDS-02, 22/12).

The Rust direction had this rule (nb_coder_rust_hygiene.parity_talk) and the C#
direction had none: `rust_hygiene_gate` was only wired on `-Rust.ipynb`, so a C# port
could reintroduce the motif the spec forbids in `_port_acceptance()`.
"""
import importlib.util
import json
from pathlib import Path


HERE = Path(__file__).resolve().parent


def load(name):
    spec = importlib.util.spec_from_file_location(name, HERE / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


H = load("nb_coder_rust_hygiene")
D = load("nb_coder_driver")


def _nb(cells):
    return {"cells": cells, "metadata": {}, "nbformat": 4, "nbformat_minor": 5}


def _code(src):
    return {"cell_type": "code", "source": src, "outputs": []}


def _md(src):
    return {"cell_type": "markdown", "source": src}


PY_TWIN = _nb([
    _code("x = 1\n"),
    _md("Un titre\n"),
])
PY_TWIN["metadata"] = {"kernelspec": {"name": "python3", "language": "python"},
                        "language_info": {"name": "python", "version": "3.11.0"}}


def test_csharp_port_that_names_its_conformance_check_is_flagged():
    """The motif of PyDS-02: a comment that speaks of the conformance registry."""
    cs = _nb([
        _code("// conforme au registre de conformité\nvar x = 1;\n"),
        _md("Un titre\n"),
    ])
    found = H.csharp_hygiene_findings(PY_TWIN, cs, rules={"parity-talk"})
    assert [(f["cell"], f["rule"]) for f in found] == [(0, "parity-talk")]
    assert "registre de conformit" in found[0]["text"]


def test_csharp_port_that_cites_a_cell_number_is_flagged():
    cs = _nb([
        _code("var x = 1;\n"),
        _md("On reprend la cellule 12 de la source.\n"),
    ])
    found = H.csharp_hygiene_findings(PY_TWIN, cs, rules={"parity-talk"})
    assert [(f["cell"], f["rule"]) for f in found] == [(1, "parity-talk")]
    assert "cellule 12" in found[0]["text"]


def test_a_clean_csharp_port_is_silent():
    cs = _nb([
        _code("// calcule la moyenne\nvar xs = new[] {1, 2, 3};\n"),
        _md("Moyenne des trois valeurs.\n"),
    ])
    assert H.csharp_hygiene_findings(PY_TWIN, cs, rules={"parity-talk"}) == []


def test_the_motif_is_read_in_a_csharp_string_too():
    """Not only in a comment: a string literal carries the same prose."""
    cs = _nb([
        _code('Console.WriteLine("identique au python");\n'),
    ])
    found = H.csharp_hygiene_findings(PY_TWIN, cs, rules={"parity-talk"})
    assert [f["cell"] for f in found] == [0]
    assert "identique au python" in found[0]["text"]


def test_the_rust_direction_is_unchanged():
    """The Rust rule keeps its own words: the Rust registry is still named."""
    rs = _nb([
        _code("// rust_conformance.d/compare\nfn f() {}\n"),
        _md("Un titre\n"),
    ])
    found = H.hygiene_findings(PY_TWIN, rs, rules={"parity-talk"})
    assert [(f["cell"], f["rule"]) for f in found] == [(0, "parity-talk")]
    assert "rust_conformance" in found[0]["text"]


def test_split_csharp_tells_comments_strings_and_code_apart():
    src = ('// a comment\n'
           'var a = "une chaine";\n'
           '/* un bloc\n   de commentaire */\n'
           'var b = @"une verbatim";\n'
           'var c = $"interpolee {a}";\n'
           "var d = 'x';\n")
    code, comm, strs = H.split_csharp(src)
    assert code.count("var ") == 4
    assert "a comment" in comm and "de commentaire" in comm
    assert "une chaine" in strs and "une verbatim" in strs and "interpolee" in strs
    # the code keeps its length and its line breaks
    assert len(code) == len(src) == len(comm) == len(strs)
    assert code.count("\n") == src.count("\n")


def test_split_csharp_ends_each_string_where_the_language_does():
    """After the literal, the comment is a comment and `tail` is code again."""
    for literal in (r'@"C:\dir\"', '@"dit ""oui"" ici"', '$"{d["k"]} fin"', r'$@"C:\{a}\"',
                    r'@$"C:\{a}\"', r'"une \" chaine"', '""', '"""a "b" c"""',
                    '""""a """ b""""', '$$"""a {{b}} c"""'):
        src = f"var x = {literal}; // suite\nvar tail = 1;\n"
        code, comm, strs = H.split_csharp(src)
        assert strs.strip() == literal
        assert comm.strip() == "// suite", literal
        assert "var tail = 1;" in code, literal


def test_the_gate_measures_and_publishes_its_findings(tmp_path):
    src = tmp_path / "src.ipynb"
    dst = tmp_path / "dst.ipynb"
    src.write_text(json.dumps(PY_TWIN), encoding="utf-8")
    dst.write_text(json.dumps(_nb([
        _code("// conforme au registre de conformité\nvar x = 1;\n"),
        _md("Un titre\n"),
    ])), encoding="utf-8")
    gate = D.csharp_hygiene_gate(src, dst)
    assert gate["gate"] == "csharp-hygiene"
    assert gate["ok"] is True                      # consultative: it never blocks
    assert gate["detail"]["measured"] is True
    assert gate["detail"]["advisory"] is True
    assert gate["detail"]["findings"], "the motif must be published in the detail"
    assert gate["detail"]["cells"] == [0]


def test_the_gate_declares_an_instrument_failure(tmp_path):
    gate = D.csharp_hygiene_gate(tmp_path / "missing", tmp_path / "missing-too")
    assert gate["ok"] is True
    assert gate["detail"]["measured"] is False
    assert "error" in gate["detail"]


def test_run_gates_wires_the_csharp_gate(tmp_path):
    """The gate is reached on a `-CSharp.ipynb` target whose source is the Python twin."""
    src = tmp_path / "src.ipynb"
    dst = tmp_path / "dst.ipynb"
    src.write_text(json.dumps(PY_TWIN), encoding="utf-8")
    dst.write_text(json.dumps(_nb([
        _code("// conforme au registre de conformité\nvar x = 1;\n"),
    ])), encoding="utf-8")
    gates = D.run_gates(src, dst, create_mode=True, rel="Series/X-CSharp.ipynb")
    names = [g["gate"] for g in gates]
    assert "csharp-hygiene" in names
    gate = next(g for g in gates if g["gate"] == "csharp-hygiene")
    assert gate["detail"]["measured"] is True
    assert gate["detail"]["findings"]


def test_the_consultative_findings_reach_the_pr_body():
    """A consultative gate keeps ok: True, so without an explicit publication the PR body
    would claim it "OK" and the motif would vanish from the report (the grain report)."""
    gates = [D.csharp_hygiene_gate(Path(__file__).parent / "nope", Path(__file__).parent / "nope2")]
    assert gates[0]["detail"]["measured"] is False   # an instrument failure publishes nothing
    gate = {"gate": "csharp-hygiene", "ok": True,
            "detail": {"measured": True, "advisory": True, "blocking": False,
                       "findings": [{"cell": 0, "rule": "parity-talk",
                                     "text": "conforme au registre de conformite"}]}}
    lines = D.advisory_gate_lines([gate])
    assert len(lines) == 1
    assert "csharp-hygiene" in lines[0]
    assert "non bloquant" in lines[0]
    assert "cellule 0" in lines[0]
    # a blocking gate (or a clean one) publishes nothing in this section
    assert D.advisory_gate_lines([{"gate": "x", "ok": True, "detail": {"measured": True}}]) == []
    assert D.advisory_gate_lines([{"gate": "x", "ok": True,
                                   "detail": {"measured": True, "advisory": True,
                                              "findings": []}}]) == []


def test_the_gate_is_consultative_by_default(tmp_path, monkeypatch):
    """Consultative: the delivery is never blocked, and the finding is not a silent pass."""
    src = tmp_path / "src.ipynb"
    dst = tmp_path / "dst.ipynb"
    src.write_text(json.dumps(PY_TWIN), encoding="utf-8")
    dst.write_text(json.dumps(_nb([
        _code("// conforme au registre de conformité\nvar x = 1;\n"),
    ])), encoding="utf-8")
    assert D.CSHARP_HYGIENE_BLOCKING is False
    gate = D.csharp_hygiene_gate(src, dst)
    assert gate["ok"] is True and gate["detail"]["findings"]


def test_one_line_makes_the_gate_blocking(tmp_path, monkeypatch):
    """The switch exists: the same findings, but the gate then fails the delivery and the
    constructive loop knows how to phrase the remedy."""
    src = tmp_path / "src.ipynb"
    dst = tmp_path / "dst.ipynb"
    src.write_text(json.dumps(PY_TWIN), encoding="utf-8")
    dst.write_text(json.dumps(_nb([
        _code("// conforme au registre de conformité\nvar x = 1;\n"),
    ])), encoding="utf-8")
    monkeypatch.setattr(D, "CSHARP_HYGIENE_BLOCKING", True)
    gate = D.csharp_hygiene_gate(src, dst)
    assert gate["ok"] is False
    assert gate["detail"]["blocking"] is True
    assert gate["detail"]["advisory"] is False
    assert "csharp-hygiene" in D._GATE_FIX_TEXT
    findings = D.gate_repair_findings({"gates": [gate]})
    assert findings and findings[0]["cell"] == 0
    assert "twin_pairs" in findings[0]["detail"]
