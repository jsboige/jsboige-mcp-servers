#!/usr/bin/env python3
"""Rust prompt hygiene: reference outputs are material, never notebook scaffolding.

Offline tests only: synthetic cells, no engine, no MCP, no GitHub. The C# prompts keep
their existing contracts (creation, build segments and revision)."""

import asyncio
import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("nb_coder_driver", HERE / "nb_coder_driver.py")
D = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(D)

ISSUE = {"title": "T", "body": "B", "comments": ""}
SEG = [{"idx": 0, "cell_type": "code", "titre": "calcul"}]
SRC = [{"cell_type": "code", "source": "import numpy as np\nprint(3.97)",
        "outputs": [{"output_type": "stream", "name": "stdout", "text": ["3.97\n"]}],
        "execution_count": 1, "metadata": {}}]


def _revision(rust=False):
    return D.revision_prompt(ISSUE, "vue", [{"cell": 0, "severity": "major", "detail": "x"}],
                             twin_view="référence", rust=rust)


def test_rust_creation_plans_carry_the_hygiene_and_csharp_is_unchanged():
    rust = D.creation_prompt(7, ISSUE, "Ser/T-Rust.ipynb", "Ser/T-Python.ipynb",
                             {"kernel_name": "rust"}, "", "")
    assert "CRÉATION COMPLÈTE du jumeau Rust" in rust
    assert "jumeau C#" not in rust
    assert D.RUST_NOTEBOOK_RULES in rust
    rust_with_cs = D.creation_prompt(7, ISSUE, "Ser/T-Rust.ipynb", "Ser/T-Python.ipynb",
                                     {"kernel_name": "rust"}, "", "", cs_view="vue C#")
    assert "sans bannière d'environnement recopiée" in rust_with_cs
    csharp = D.creation_prompt(7, ISSUE, "Ser/T-CSharp.ipynb", "Ser/T-Python.ipynb",
                               {"kernel_name": ".net-csharp"}, "", "")
    assert "CRÉATION COMPLÈTE du jumeau C#" in csharp
    assert D.RUST_NOTEBOOK_RULES not in csharp

    rust_spec = D.spec_creation_prompt(7, ISSUE, "Ser/T-Rust.ipynb", {"kernel_name": "rust"}, "", "")
    csharp_spec = D.spec_creation_prompt(7, ISSUE, "Ser/T-CSharp.ipynb",
                                        {"kernel_name": ".net-csharp"}, "", "")
    assert D.RUST_NOTEBOOK_RULES in rust_spec
    assert D.RUST_NOTEBOOK_RULES not in csharp_spec


def test_rust_build_keeps_the_reference_but_drops_copied_output_assertions():
    out = D.creation_json_prompt(SEG, 1, rust=True, src_cells=SRC)
    assert "SORTIE RÉELLE du jumeau" in out and "3.97" in out
    assert D.RUST_NOTEBOOK_RULES in out and D.RUST_TWIN_VALUES_RULE in out
    assert D.RUST_PORT_CONTENT_RULES in out
    assert D.PORT_CONTENT_RULES not in out and D.TWIN_VALUES_RULE not in out
    assert "valeurs de référence FIGÉES" not in out
    assert "ET COMPARE ces résultats recalculés" not in out
    assert "compare au jumeau" not in out
    assert "puis compare à tolérance déclarée" not in out
    assert "compare les valeurs\nque tu recalculeras" not in out
    cs_cells = [{"cell_type": "code", "source": "// choix du porteur\nint x = 1;",
                 "outputs": [], "metadata": {}}]
    with_cs = D.creation_json_prompt(SEG, 1, rust=True, src_cells=SRC, cs_cells=cs_cells)
    assert "aucune bannière d'environnement Python ne se recopie" in with_cs
    md_src = [{"cell_type": "markdown", "source": "# T\n\nEnvironnement : numpy 2.1.0"},
              {"cell_type": "code", "source": "x = 1", "outputs": [], "metadata": {}}]
    with_prose = D.creation_json_prompt([{"idx": 0, "cell_type": "markdown"}], 2,
                                        rust=True, src_cells=md_src)
    assert "une annonce d'environnement Python devient celle du carnet Rust" in with_prose


def test_csharp_build_and_revision_keep_their_existing_rules():
    build = D.creation_json_prompt(SEG, 1, src_cells=SRC)
    assert D.PORT_CONTENT_RULES in build and D.TWIN_VALUES_RULE in build
    assert D.RUST_NOTEBOOK_RULES not in build
    revision = _revision()
    assert D.PORT_CONTENT_RULES.split("\n", 1)[1] in revision and D.TWIN_VALUES_RULE in revision
    assert D.RUST_NOTEBOOK_RULES not in revision


def test_rust_revision_replaces_the_comparison_directives_everywhere():
    out = _revision(rust=True)
    assert D.RUST_NOTEBOOK_RULES in out and D.RUST_TWIN_VALUES_RULE in out
    assert D.RUST_PORT_CONTENT_RULES.split("\n", 1)[1] in out
    assert D.TWIN_VALUES_RULE not in out
    assert "valeurs de référence FIGÉES" not in out
    assert "ET COMPARE ces résultats recalculés" not in out
    assert "compare au jumeau" not in out
    assert "puis compare à tolérance déclarée" not in out
    assert "compare les valeurs\nque tu recalculeras" not in out
    assert "les valeurs à reproduire" not in out


def test_the_conventions_state_the_evcxr_closure_rule_and_no_lone_semicolon_line():
    text = D.read_conventions(str(D.CONVENTIONS))
    assert "Une fermeture rangée dans une variable de premier niveau" in text
    assert "Box<dyn Fn(f64) -> f64>" in text
    assert "jamais de ligne `;` seule en fin de cellule" in text
    built = D.creation_json_prompt(SEG, 1, text, src_cells=SRC, rust=True)
    assert "Box<dyn Fn(f64) -> f64>" in built
    assert "jamais de ligne `;` seule en fin de cellule" in built


def test_rust_conformance_reference_does_not_ask_to_copy_python_banners():
    block = D.conformance_full_block([
        {"cell": 0, "python": "numpy 2.1.0\nImports OK : numpy\n", "rust": "Rust\n"}])
    assert "numpy 2.1.0" in block and "Imports OK" in block
    assert "Reproduis la référence caractère pour caractère" not in block
    assert "marques d'environnement propres au Python" in block


def test_create_segments_propagates_the_target_language(monkeypatch):
    for rel, rust in (("Ser/T-Rust.ipynb", True), ("Ser/T-CSharp.ipynb", False)):
        asked = []

        async def fake_call(session, args, rec, stage, prompt, conv, **kw):
            asked.append(prompt)
            return {"response": "```json\n" + json.dumps({"cells": [
                {"idx": 0, "cell_type": "code", "source": "let x = 1;"}]}) + "\n```"}

        async def fake_parse(session, args, rec, stage, env, conv, **kw):
            return json.loads(env["response"].split("```json\n", 1)[1].split("\n```", 1)[0]), env

        monkeypatch.setattr(D, "sk_call_retry", fake_call)
        monkeypatch.setattr(D, "parse_or_repair", fake_parse)
        args = SimpleNamespace(source_nb=None, notebook=rel)
        out = asyncio.run(D.create_segments(None, args, {}, None, SEG, 1, ""))
        assert out["cells"] and len(asked) == 1
        assert (D.RUST_NOTEBOOK_RULES in asked[0]) is rust
