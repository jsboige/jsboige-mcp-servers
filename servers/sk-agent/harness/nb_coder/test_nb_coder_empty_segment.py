#!/usr/bin/env python3
# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# NEW in this tree (29/11): no jsboige/vllm original. The four answers it pins verbatim were
# read from po-2028:claudish run records (`stage2_raw_tail`): CoursIA#29150 (batch o117b,
# 29/11), #28002 (batch w3n), #27740 (batches o8 and o16). This tree is the source of truth;
# the vllm copy of the sibling tests stays frozen at
# 7a09e1caec22441d9402ab25a222206c8905bfe1 — never re-copy it over this tree.
# -----------------------------------------------------------------------------
"""Offline tests for recovering a stage-2 build answer that PARSED with no cell.

Each of the four answers below parsed as JSON and carried no cell, and each grain died
`stage2-empty-segment:0` on that first answer: the loop re-asked a short segment and a cut
one, never an empty one. Two classes:
  - a pseudo tool call (the build tour has no tool, the model asked for one anyway);
  - a declared refusal `cells: []` with the reason in `notes`.
The driver now sends ONE corrective re-ask that quotes the answer back, then mints the honest
verdict. A re-ask that never answered keeps the call's own verdict (defer contract first)."""
import asyncio
import importlib.util
import json
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("nb_coder_driver", HERE / "nb_coder_driver.py")
D = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(D)
_sspec = importlib.util.spec_from_file_location("nb_coder_scheduler",
                                                HERE / "nb_coder_scheduler.py")
S = importlib.util.module_from_spec(_sspec)
_sspec.loader.exec_module(S)

# ---- the four measured answers, verbatim (`stage2_raw_tail`, whole: each is < 3000 chars)
BASH_CMD_29150 = ('```bash\n{"cmd":"which dotnet; dotnet --version; which python3; python3 -c '
                  '\'import numpy; print(numpy.__version__)\'"}\n```')
TOOL_CALL_28002 = (']<]minimax[>[<tool_call>\n{"tool_name": "jupyter_papermill-execute_on_kernel"'
                   ', "arguments": {"kernel_id": "a53723e0-1c59-4ade-a8d8-d87a412644fc"}}\n'
                   '</tool_call>')
REFUSAL_27740_O16 = (
    '```json\n{"cells":[],"notes":"Je ne peux pas fournir dans cette tranche un port complet '
    'et suffisamment fiable des simulations et des proxys, notamment de l’évolution '
    'Wright–Fisher et de ses tirages, sans risquer de substituer un calcul non équivalent. '
    'Les cellules demandées restent donc à produire ; aucune parité ni exécution n’est '
    'attestée."}\n```')
REFUSAL_27740_O8 = (
    '**Awaiting data input**```json\n{\n  "cells": [],\n  "notes": "Impossible de livrer '
    'fidèlement cette tranche : les tirages NumPy d’entrée nécessaires aux simulations ne '
    'sont pas fournis sous forme de tableaux littéraux, et l’outil de lecture locale est '
    'indisponible. Les seules sorties agrégées ne permettent pas de reconstruire les '
    'trajectoires ; les inventer ou les remplacer par les résultats de référence '
    'contreviendrait au contrat."\n}\n```')

MEASURED = [(BASH_CMD_29150, "pseudo-tool"), (TOOL_CALL_28002, "pseudo-tool"),
            (REFUSAL_27740_O16, "declared-refusal"), (REFUSAL_27740_O8, "declared-refusal")]

PROVIDER_WALL = ('("<class \'semantic_kernel.connectors.ai.open_ai.services.open_ai_chat_'
                 'completion.OpenAIChatCompletion\'> service failed to complete the prompt", '
                 'RateLimitError("Error code: 429 - {\'error\': {\'message\': \'Usage limit '
                 'reached for 5 hour. Your limit will reset at 2026-11-23 08:48:53\', '
                 '\'type\': \'rate_limit_error\', \'code\': None}}"))')


def plan(n: int) -> list:
    return [{"idx": i, "cell_type": "markdown", "titre": f"c{i}"} for i in range(n)]


def answer(idxs) -> str:
    return "```json\n" + json.dumps(
        {"cells": [{"idx": i, "cell_type": "markdown", "source": f"s{i}"} for i in idxs],
         "notes": ""}) + "\n```"


def run(monkeypatch, plan_cells, script, src_cells=None):
    """Drive create_segments with a scripted model: script(stage, prompt) -> env."""
    calls, prompts = [], {}

    async def fake(session, args, rec, stage, prompt, conv, max_tokens=None, **kw):
        calls.append(stage)
        prompts[stage] = prompt
        return script(stage, prompt)

    monkeypatch.setattr(D, "sk_call_retry", fake)
    rec: dict = {}
    out = asyncio.run(D.create_segments(None, None, rec, None, plan_cells, len(plan_cells),
                                        "", src_cells=src_cells))
    return out, rec, calls, prompts


# ---- the classifier ---------------------------------------------------------------------
@pytest.mark.parametrize("text,cls", MEASURED)
def test_the_measured_answers_parse_and_are_classified(text, cls):
    part, err = D.parse_json_report(text)
    assert part is not None and not (part.get("cells") or []), err   # parsed, no cell
    assert D.empty_build_class(part, text) == cls


def test_nothing_to_recover_is_not_classified():
    assert D.empty_build_class(None, "garbage") == ""                 # unparsed: not ours
    assert D.empty_build_class({"cells": [{"idx": 0, "source": "x"}]}, "") == ""
    assert D.empty_build_class({"stage": "build"}, '{"stage":"build"}') == "off-schema"


# ---- the re-ask prompt ------------------------------------------------------------------
def test_reask_quotes_the_answer_and_keeps_the_build_contract():
    part, _ = D.parse_json_report(BASH_CMD_29150)
    p = D.empty_build_reask_prompt("pseudo-tool", part, BASH_CMD_29150, plan(3), 3)
    assert "APPEL D'OUTIL" in p and "which dotnet" in p and "AUCUN outil" in p
    assert "idx 0, 1, 2" in p
    assert '{"cells":[{"idx":<index du plan>' in p                     # same build contract


def test_refusal_reask_quotes_the_notes_and_names_rules_that_exist():
    part, _ = D.parse_json_report(REFUSAL_27740_O8)
    p = D.empty_build_reask_prompt("declared-refusal", part, REFUSAL_27740_O8, plan(2), 2)
    head, contract = p.split("TOUR 2 — CRÉATION", 1)   # the corrective head, then the ask
    assert "NE LIVRE AUCUNE CELLULE" in head and "tirages NumPy" in head
    # the head points at rules of the prompt's own: a renamed rule would leave the pointer
    # dangling, so each name must also be one PORT_CONTENT_RULES carries (sent below it)
    for rule in ("BIBLIOTHÈQUE PYTHON SANS ÉQUIVALENT C#", "ALÉA NUMPY"):
        assert rule in head and rule in D.PORT_CONTENT_RULES and rule in contract


# ---- the build loop ---------------------------------------------------------------------
@pytest.mark.parametrize("text,cls", MEASURED)
def test_an_empty_answer_gets_one_reask_and_the_grain_lives(monkeypatch, text, cls):
    def script(stage, prompt):
        r = text if stage == "2-build+0" else answer(range(8))
        return {"response": r, "conversation_id": "cx"}

    out, rec, calls, _ = run(monkeypatch, plan(8), script)
    assert calls == ["2-build+0", "2-build+0+recover"]
    assert [c["idx"] for c in out["cells"]] == list(range(8))
    assert "verdict" not in rec
    assert rec["stage2_empty_recover"] == [
        {"stage": "2-build+0+recover", "class": cls, "ok": True, "kept": 8,
         "chars": len(answer(range(8)))}]


def test_a_second_empty_answer_is_the_honest_verdict_after_one_reask(monkeypatch):
    def script(stage, prompt):
        return {"response": REFUSAL_27740_O16 if stage == "2-build+0" else REFUSAL_27740_O8,
                "conversation_id": "cx"}

    out, rec, calls, _ = run(monkeypatch, plan(8), script)
    assert out == {} and calls == ["2-build+0", "2-build+0+recover"]   # bounded: ONE re-ask
    assert rec["verdict"] == "stage2-empty-segment:0"
    assert rec["stage2_raw_tail"] == REFUSAL_27740_O16                  # the answer that broke
    assert rec["stage2_recover_tail"] == REFUSAL_27740_O8
    assert rec["stage2_empty_recover"][0]["ok"] is False
    assert S.failure_class(rec["verdict"]) == "run"                     # unchanged class


def test_a_short_recovered_answer_still_gets_its_missing_idx_repair(monkeypatch):
    def script(stage, prompt):
        if stage == "2-build+0":
            return {"response": BASH_CMD_29150, "conversation_id": "cx"}
        if stage == "2-build+0+recover":
            return {"response": answer([0, 1, 2, 4, 5, 6, 7]), "conversation_id": "cx"}
        return {"response": answer([3]), "conversation_id": "cx"}

    out, rec, calls, _ = run(monkeypatch, plan(8), script)
    assert calls == ["2-build+0", "2-build+0+recover", "2-build+0+repair"]
    assert [c["idx"] for c in out["cells"]] == list(range(8))
    assert rec["segments"][0]["repair"]["filled"] == [3]


def test_a_walled_reask_defers_never_fails(monkeypatch):
    """The 5 h wall met on the re-ask is a deferral, like on any build call: a content or
    run verdict here would burn a grain the provider merely asked to retry."""
    def script(stage, prompt):
        if stage == "2-build+0":
            return {"response": BASH_CMD_29150, "conversation_id": "cx"}
        return {"response": "", "error": PROVIDER_WALL, "conversation_id": "cx"}

    out, rec, calls, _ = run(monkeypatch, plan(8), script)
    assert out == {} and calls == ["2-build+0", "2-build+0+recover"]
    assert rec["verdict"] == D.defer_refusal({"error": PROVIDER_WALL})
    assert rec["verdict"].startswith("deferred-by-provider-rate-limit"), rec["verdict"]


def test_a_failed_reask_call_names_the_call(monkeypatch):
    err = ("Error code: 400 - {'error': {'message': \"invalid params, tool result's tool "
           "id(call_01a2) not found (2013)\"}}")

    def script(stage, prompt):
        if stage == "2-build+0":
            return {"response": TOOL_CALL_28002, "conversation_id": "cx"}
        return {"response": "", "error": err, "conversation_id": "cx"}

    out, rec, _, _ = run(monkeypatch, plan(8), script)
    assert rec["verdict"].startswith("stage2-call-failed:"), rec["verdict"]
    assert rec["verdict"].endswith(":0+recover") and "2013" in rec["verdict"]
    assert S.failure_class(rec["verdict"]) == "run"


def test_an_empty_half_after_a_bisect_is_recovered_too(monkeypatch):
    """Before this fix a half that parsed with no cell was named `stage2-unparsed` (or
    `stage2-truncated` for the `</tool_call>` shape, which does not end on a fence)."""
    def script(stage, prompt):
        if stage == "2-build+0":   # cut mid-string: the wave-1c shape, bisected
            return {"response": '```json\n{"cells":[{"idx":0,"source": "coupé',
                    "conversation_id": "cx"}
        if stage == "2-build+0+h0":
            return {"response": TOOL_CALL_28002, "conversation_id": "cx"}
        if stage == "2-build+0+h0+recover":
            return {"response": answer(range(4)), "conversation_id": "cx"}
        return {"response": answer(range(4, 8)), "conversation_id": "cx"}

    out, rec, calls, _ = run(monkeypatch, plan(8), script)
    assert calls == ["2-build+0", "2-build+0+h0", "2-build+0+h0+recover", "2-build+0+h1"]
    assert [c["idx"] for c in out["cells"]] == list(range(8))
    assert rec["bisected"] == [0] and "verdict" not in rec


def test_an_empty_half_that_stays_empty_is_named_by_its_half(monkeypatch):
    def script(stage, prompt):
        if stage == "2-build+0":
            return {"response": '```json\n{"cells":[{"idx":0,"source": "coupé',
                    "conversation_id": "cx"}
        if stage == "2-build+0+h0":
            return {"response": answer(range(4)), "conversation_id": "cx"}
        return {"response": REFUSAL_27740_O16, "conversation_id": "cx"}

    out, rec, calls, _ = run(monkeypatch, plan(8), script)
    assert out == {} and calls[-2:] == ["2-build+0+h1", "2-build+0+h1+recover"]
    assert rec["verdict"] == "stage2-empty-segment:0+h1"


def test_the_twin_material_is_resent_only_without_a_conversation(monkeypatch):
    """With a conversation the first ask (twin prose, code, outputs) is already in it:
    re-sending it would double the prompt. Without one the model would not see it."""
    src = [{"cell_type": "markdown", "source": "PROSE-SOURCE-UNIQUE"} for _ in range(2)]
    for conv, resent in (("cx", False), (None, True)):
        def script(stage, prompt, _c=conv):
            r = BASH_CMD_29150 if stage == "2-build+0" else answer(range(2))
            return {"response": r, "conversation_id": _c} if _c else {"response": r}

        out, rec, calls, prompts = run(monkeypatch, plan(2), script, src_cells=src)
        assert "PROSE-SOURCE-UNIQUE" in prompts["2-build+0"]
        assert ("PROSE-SOURCE-UNIQUE" in prompts["2-build+0+recover"]) is resent, conv
        assert [c["idx"] for c in out["cells"]] == [0, 1]
