"""The PR body's attribution line names the model that SERVED, or says it is unmeasured.

ai-01:CoursIA, orders c0466 and c0470 (30/12): every Vibe PR body carries
`Produit par Vibe (modèle X) ; relu par l'agent du harnais : oui|non`, and X is the model
that really served. `model_used` is the sk-agent ENTRY id -- what was asked for, not what
answered -- and the Vibe client publishes no `served_model`: the line then reads `non mesuré`
instead of recopying the requested id (the configured target `mistral-5-0-flash` included).

`relu par l'agent du harnais` is `non` by default: an autonomous delivery (stages 0-5) is not
re-read by the agent that runs the harness, and only a lane that says it did prints `oui`.
"""
import sys
from pathlib import Path

import pytest

pytest.importorskip("mcp")

sys.path.insert(0, str(Path(__file__).resolve().parent))
import nb_coder_driver as d  # noqa: E402
from test_nb_coder_pr_body_integration import _integrated, _stage5  # noqa: E402


def call(stage, served=None, chars=100, error=None, model_used="mistral-5-flash-vibe"):
    c = {"stage": stage, "model_used": model_used, "response_chars": chars, "error": error}
    if served:
        c["served_model"] = served
    return c


# ---------------------------------------------------------------- the line
def test_the_line_says_non_mesure_when_the_envelope_is_silent():
    idt = d.served_identity([call("1-plan"), call("2-build")], {"model_used": "glm-5.3"})
    assert d.attribution_line("notebook-coder-vibe", idt) == (
        "Produit par Vibe (modèle non mesuré) ; relu par l'agent du harnais : non.")


def test_the_requested_id_is_never_recopied():
    idt = d.served_identity([call("1-plan"), call("2-build")], {"model_used": "glm-5.3"})
    line = d.attribution_line("notebook-coder-vibe", idt)
    assert "mistral-5-flash-vibe" not in line and "glm-5.3" not in line


def test_one_silent_producer_call_makes_the_whole_production_unmeasured():
    calls = [call("1-plan", served="swift-1.5-27b"), call("2-build")]
    idt = d.served_identity(calls, {"served_model": "glm-5.3"})
    assert idt["status"] == "unknown" and idt["producer"] == ["swift-1.5-27b"]
    assert "modèle non mesuré" in d.attribution_line("notebook-coder-vibe", idt)


def test_a_same_status_that_hides_a_silent_call_is_not_a_measurement():
    calls = [call("1-plan", served="glm-5.3"), call("2-build")]
    idt = d.served_identity(calls, {"served_model": "glm-5.3"})
    assert idt["status"] == "same" and idt["producer_measured"] is False
    assert "modèle non mesuré" in d.attribution_line("notebook-coder-vibe", idt)


def test_every_answered_producer_call_named_gives_the_served_models():
    calls = [call("1-plan", served="swift-1.5-27b"), call("2-build", served="kimi")]
    idt = d.served_identity(calls, {"model_used": "glm-5.3"})     # the verifier is silent
    assert idt["status"] == "unknown" and idt["producer_measured"] is True
    assert d.attribution_line("notebook-coder-vibe", idt) == (
        "Produit par Vibe (modèle kimi, swift-1.5-27b) ; relu par l'agent du harnais : non.")


def test_failed_and_empty_calls_do_not_block_the_measurement():
    calls = [call("1-plan", served="swift-1.5-27b"),
             call("2-build", error="500"), call("2-build-retry", chars=0)]
    idt = d.served_identity(calls, {"served_model": "glm-5.3"})
    assert idt["producer_measured"] is True
    assert "(modèle swift-1.5-27b)" in d.attribution_line("notebook-coder-vibe", idt)


def test_no_producer_call_at_all_is_not_measured():
    idt = d.served_identity([], {"served_model": "glm-5.3"})
    assert "modèle non mesuré" in d.attribution_line("notebook-coder-vibe", idt)


def test_a_record_written_before_the_measurement_field_stays_unmeasured():
    old = {"status": "distinct", "producer": ["swift-1.5-27b"], "verifier": "glm-5.3",
           "failovers": []}
    assert "modèle non mesuré" in d.attribution_line("notebook-coder-vibe", old)


def test_the_served_model_wins_over_the_requested_id():
    idt = d.served_identity([call("2-build", served="glm-5.3")], {"served_model": "glm-5.4"})
    line = d.attribution_line("notebook-coder-vibe", idt)
    assert "(modèle glm-5.3)" in line and "mistral-5-flash-vibe" not in line


def test_another_agent_is_named_by_its_id():
    idt = d.served_identity([call("2-build", served="gpt-6.2-sol")], {"served_model": "glm-5.3"})
    assert d.attribution_line("notebook-coder-sol", idt).startswith(
        "Produit par `notebook-coder-sol` (modèle gpt-6.2-sol)")


def test_only_the_flag_prints_oui():
    idt = d.served_identity([call("2-build", served="glm-5.3")], {"served_model": "glm-5.4"})
    assert d.attribution_line("notebook-coder-vibe", idt).endswith(
        "relu par l'agent du harnais : non.")
    assert d.attribution_line("notebook-coder-vibe", idt, harness_review=True).endswith(
        "relu par l'agent du harnais : oui.")


def test_an_operator_notebook_is_not_attributed_to_a_coder():
    line = d.attribution_line("notebook-coder-vibe", None, operator_notebook=True)
    assert line.startswith("Produit par l'opérateur de la lane")
    assert "Vibe" not in line and "modèle" not in line


# ---------------------------------------------------------------- the body
def test_the_pr_body_carries_the_attribution_line(tmp_path, monkeypatch):
    rec, bodies, calls, origin = _stage5(tmp_path, monkeypatch, _integrated)
    assert rec["verdict"] == "pr-created"
    assert ("Produit par `producer` (modèle non mesuré) ; relu par l'agent du harnais : non."
            in bodies[0])


def test_a_held_branch_keeps_the_line_in_its_body_file(tmp_path, monkeypatch):
    rec, bodies, calls, origin = _stage5(tmp_path, monkeypatch, _integrated, hold_pr=True)
    body = Path(rec["pr"]["body_file"]).read_text(encoding="utf-8")
    assert "relu par l'agent du harnais : non." in body


def test_only_the_flag_makes_the_body_say_oui(tmp_path, monkeypatch):
    rec, bodies, calls, origin = _stage5(tmp_path, monkeypatch, _integrated, harness_review=True)
    assert "relu par l'agent du harnais : oui." in bodies[0]
