#!/usr/bin/env python3
"""Offline tests: a trailing lone `;` line after a `;`-ending statement hid the real
evcxr error (measured 23/12, CoursIA#33971 cell 13: evcxr reported only
`unnecessary trailing semicolon` and the repair loop spent four rounds on that warning)."""
import importlib.util
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("nb_coder_driver", HERE / "nb_coder_driver.py")
D = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(D)
H = D._rust_hygiene()

MEASURED = ('let k = 3;\n'
            'let f = move |x: i32| x + k;\n'
            'println!("{}", f(2));\n'
            ';')


def test_the_measured_lone_semicolon_line_is_dropped():
    assert H.drop_stray_semicolons(MEASURED) == MEASURED[:-1]
    assert H.drop_stray_semicolons("let x = 1;\n;\n") == "let x = 1;\n"
    assert H.drop_stray_semicolons("let x = 1;\n;\n;\n") == "let x = 1;\n"
    out = H.drop_stray_semicolons(MEASURED)
    assert H.drop_stray_semicolons(out) == out          # idempotent


def test_a_lone_semicolon_after_a_closing_brace_is_kept():
    for src in ("for x in 0..2 { f(x); }\n;", "if a { 1 } else { 2 }\n;\n",
                "{\n    let y = 2;\n}\n;"):
        assert H.drop_stray_semicolons(src) == src, src


def test_a_semicolon_line_inside_a_string_or_raw_string_is_kept():
    for src in ('let x = 1;\nlet s = "\n;\n";\n',
                'let x = 1;\nlet s = r#"\n;\n"#;\n',
                'let x = 1;\n// ;\n'):
        assert H.drop_stray_semicolons(src) == src, src
    # a comment after the semicolon line is not a code line: the `;` line still goes
    assert H.drop_stray_semicolons("let x = 1;\n// note\n;\n") == "let x = 1;\n// note\n"
    # an inline comment makes the line not "made only of `;`"
    assert H.drop_stray_semicolons("let x = 1;\n; // fin\n") == "let x = 1;\n; // fin\n"


def test_a_semicolon_after_other_code_is_kept():
    for src in ('println!("x")\n;', 'let x = 1 +\n;\n', ";\n"):
        assert H.drop_stray_semicolons(src) == src, src


def _rust_nb(p: Path, sources: list, language="rust") -> Path:
    cells = [{"cell_type": "code", "source": s, "outputs": [], "metadata": {},
              "execution_count": 1} for s in sources]
    p.write_text(json.dumps({"cells": cells, "nbformat": 4, "nbformat_minor": 5,
                             "metadata": {"kernelspec": {"name": language,
                                                         "language": language,
                                                         "display_name": language}}}),
                 encoding="utf-8")
    return p


def test_seal_rust_tails_drops_and_records_the_stray_cells(tmp_path):
    nb = _rust_nb(tmp_path / "b.ipynb", [MEASURED, "x + 1"])
    rec = {"create_mode": {"target": "a/B-Rust.ipynb"}}
    assert D.seal_rust_tails(nb, rec, "3-execute") == []
    cells = json.loads(nb.read_text(encoding="utf-8"))["cells"]
    assert "".join(cells[0]["source"]) == MEASURED[:-1]
    assert cells[1]["source"] == "x + 1"
    assert rec["stray_semicolons"] == [{"stage": "3-execute", "cells": [0]}]
    assert "unit_tails" not in rec
    assert D.seal_rust_tails(nb, rec, "again") == []
    assert len(rec["stray_semicolons"]) == 1            # nothing changed, nothing recorded


def test_a_markdown_cell_is_untouched_and_list_source_kept(tmp_path):
    nb = _rust_nb(tmp_path / "b.ipynb", [["let x = 1;\n", ";"], "x"])
    rec = {"create_mode": {"target": "a/B-Rust.ipynb"}}
    D.seal_rust_tails(nb, rec, "repair+0")
    cells = json.loads(nb.read_text(encoding="utf-8"))["cells"]
    assert cells[0]["source"] == ["let x = 1;\n"]
    assert rec["stray_semicolons"] == [{"stage": "repair+0", "cells": [0]}]
