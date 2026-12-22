"""Offline regressions for Rust hygiene gate isolation."""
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


def test_invalid_svg_viewbox_is_unreadable():
    assert H._frame('<svg viewBox="0 0 w 10"></svg>') is None


def test_gate_does_not_run_advisory_rules(tmp_path, monkeypatch):
    src, dst = tmp_path / "src.ipynb", tmp_path / "dst.ipynb"
    src.write_text(json.dumps({"cells": []}), encoding="utf-8")
    dst.write_text(json.dumps({"cells": []}), encoding="utf-8")
    monkeypatch.setattr(H, "figures_out_of_frame", lambda cells: 1 / 0)
    assert H.read_findings(src, dst, rules={"python-banner"}) == []
    assert D.rust_hygiene_gate(src, dst)["detail"]["measured"] is True


def test_gate_reports_measurement_error(tmp_path):
    result = D.rust_hygiene_gate(tmp_path / "missing", tmp_path / "missing-too")
    assert result["detail"]["measured"] is False


def test_literal_advisory_does_not_block(tmp_path):
    src, dst = tmp_path / "src.ipynb", tmp_path / "dst.ipynb"
    src.write_text(json.dumps({"cells": [{"cell_type": "code", "source": "",
        "outputs": [{"text": "8000\n254\n"}]}]}), encoding="utf-8")
    dst.write_text(json.dumps({"cells": [{"cell_type": "code",
        "source": "assert_eq!(50 * 160, 8000); assert_eq!(256 - 2, 254);",
        "outputs": []}]}), encoding="utf-8")
    assert any(f["rule"] == "twin-literal" for f in H.read_findings(src, dst))
    gate = D.rust_hygiene_gate(src, dst)
    assert gate["ok"] and gate["detail"]["measured"]


def test_a_macro_the_contract_refuses_is_named_before_the_push():
    """22/12, CoursIA#33745 cell 19: `panic!` on an incoherent transition passed every gate;
    the consuming repo's contract C.1 refuses it. The reading is the contract's: a comment
    does not count, a string does."""
    def code(src):
        return {"cell_type": "code", "source": src, "outputs": []}
    rs = {"cells": [
        {"cell_type": "markdown", "source": "`panic!` en prose"},
        code("if tau > n { panic!(\"transition incohérente\"); }"),
        code("// jamais de todo!() ici\n/* ni\nunimplemented!() */\nassert!(tau <= n, \"x\");"),
        code("fn f(k: u8) -> u8 { match k { 0 => 1, _ => unreachable!() } }\ntodo!()"),
        code("let s = std::panic::catch_unwind(|| 1);"),
    ]}
    found = H.hygiene_findings({"cells": []}, rs, rules={"failing-macro"})
    assert [(f["cell"], f["rule"]) for f in found] == [(1, "failing-macro"), (3, "failing-macro")]
    assert "assert!(condition" in found[0]["text"]
    assert "`todo!`, `unreachable!`" in found[1]["text"]
