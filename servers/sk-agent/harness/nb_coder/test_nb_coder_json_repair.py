# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Copied verbatim from jsboige/vllm @ 7a09e1caec22441d9402ab25a222206c8905bfe1
# original path: myia_vllm/scripts/adoption/nb_coder/test_nb_coder_json_repair.py
# Source of truth is THIS tree since the 22/11 cutover (#4781): fix bugs here. The
# jsboige/vllm copy is frozen at the SHA above: never re-copy it over this tree.
# -----------------------------------------------------------------------------
"""Pins for the tolerant JSON reader and its one format-repair turn.

po-2028:claudish, 20/11: stage-2 answers came back unreadable on two malformations, raw
newlines inside a cell's source string and unescaped quotes, and on 32-unit builds the whole
answer was then lost as `unparsed`. A raw newline has one meaning, so the reader accepts it
(`strict=False`). An unescaped quote does not: where the string ends is a guess, so the
decoder's error goes back to the model ONCE, on the same conversation, and the harness never
rewrites a cell itself.

Skipped when `mcp` is not importable (the driver imports the MCP client at load).
"""
import asyncio
import sys
from pathlib import Path

import pytest

pytest.importorskip("mcp")

sys.path.insert(0, str(Path(__file__).resolve().parent))
import nb_coder_driver as d  # noqa: E402

FENCE = "```"
GOOD = FENCE + 'json\n{"cells": [{"idx": 0, "source": "print(1)"}]}\n' + FENCE
# A raw newline inside the source string: json.loads (strict) refuses it.
RAW_NEWLINE = FENCE + 'json\n{"cells": [{"idx": 0, "source": "a = 1\nb = 2"}]}\n' + FENCE
# An unescaped quote: no reader can know where the string was meant to end.
BAD_QUOTE = FENCE + 'json\n{"cells": [{"idx": 0, "source": "print("hi")"}]}\n' + FENCE
# CoursIA#29150, 29/11: the Jauge-05 build left a LaTeX `\;` single next to a doubled
# `\\in`. The JSON text exactly as the model wrote it (a raw string: one backslash = one).
LATEX = (FENCE + 'json\n{"cells": [{"idx": 0, "source": '
         + r'"$$(x_0 - ix_3,\; -ix_1 + x_2) \\in \\mathbb{C}^2 .$$"' + '}]}\n' + FENCE)


# ---------------------------------------------------------------- reader
def test_a_raw_newline_in_a_string_is_read():
    assert d.parse_json_block(RAW_NEWLINE)["cells"][0]["source"] == "a = 1\nb = 2"


def test_a_raw_tab_in_a_string_is_read():
    text = FENCE + 'json\n{"cells": [{"idx": 0, "source": "if x:\n\tpass"}]}\n' + FENCE
    assert d.parse_json_block(text)["cells"][0]["source"] == "if x:\n\tpass"


def test_a_fence_inside_a_cell_source_does_not_cut_the_answer():
    # The markdown cell carries its own ``` block after a brace: the non-greedy fence regex
    # stops there, and the outermost-brace candidate recovers the whole object.
    text = (FENCE + 'json\n{"cells": [{"idx": 0, "source": "Exemple :\n' + FENCE
            + 'python\nd = {}\n' + FENCE + '\nfin"}]}\n' + FENCE)
    src = d.parse_json_block(text)["cells"][0]["source"]
    assert src.endswith("fin") and "d = {}" in src


def test_an_unfenced_answer_after_a_preamble_is_read():
    text = 'Voici le plan.\n{"execute_cells": [1, 2], "edits": []}\nFin.'
    assert d.parse_json_block(text) == {"execute_cells": [1, 2], "edits": []}


def test_the_last_fenced_block_is_the_answer():
    text = (FENCE + 'json\n{"draft": true}\n' + FENCE + "\nCorrigé :\n"
            + FENCE + 'json\n{"draft": false}\n' + FENCE)
    assert d.parse_json_block(text) == {"draft": False}


def test_an_unescaped_quote_is_not_guessed_and_the_error_says_where():
    obj, err = d.parse_json_report(BAD_QUOTE)
    assert obj is None
    assert "ligne" in err and "colonne" in err and "hi" in err


def test_a_lone_latex_backslash_is_read_as_a_literal_backslash():
    obj, err = d.parse_json_report(LATEX)
    assert err == ""
    assert obj["cells"][0]["source"] == r"$$(x_0 - ix_3,\; -ix_1 + x_2) \in \mathbb{C}^2 .$$"


@pytest.mark.parametrize("raw", [
    r"a\,b",           # thin space
    r"\{x\}",          # escaped braces
    r"\underline{u}",  # \u without four hex digits
    r"\mathsf T",
])
def test_each_illegal_escape_keeps_its_backslash(raw):
    assert d.parse_json_block('{"source": "' + raw + '"}') == {"source": raw}


def test_a_legal_escape_is_left_to_the_decoder():
    # \t \n \" \\ é are JSON escapes: the second read keeps them as written, and only
    # the lone `\;` gains a backslash.
    obj = d.parse_json_block(r'{"source": "a\tb\nc \"q\" \\d é \;"}')
    assert obj == {"source": 'a\tb\nc "q" \\d é \\;'}


def test_an_answer_the_decoder_accepts_is_never_rewritten(monkeypatch):
    def boom(s):
        raise AssertionError("a readable answer went through the rewrite")

    monkeypatch.setattr(d, "_escape_lone_backslashes", boom)
    assert d.parse_json_block(GOOD) == {"cells": [{"idx": 0, "source": "print(1)"}]}
    assert d.parse_json_block(RAW_NEWLINE)["cells"][0]["source"] == "a = 1\nb = 2"


def test_when_the_second_read_fails_too_the_first_error_is_reported():
    # A lone backslash AND an unescaped quote: the rewrite cannot save the answer, and the
    # error the format repair sends back names the escape the model wrote, where it wrote it.
    text = (FENCE + 'json\n{"cells": [{"idx": 0, "source": "' + r"a\;"
            + ' print("hi")"}]}\n' + FENCE)
    obj, err = d.parse_json_report(text)
    assert obj is None
    assert err.startswith("Invalid \\escape") and "colonne" in err


def test_surplus_closers_after_the_cells_object_are_dropped():
    # CoursIA#34725, 25/12: the SERRE-26 build closed its answer object, then wrote `]}`.
    text = (FENCE + 'json\n{\n  "cells": [\n    {"idx": 0, "source": "print(1)"}\n  ],\n'
            '  "notes": "tables {:>N}"\n    }\n  ]\n}\n' + FENCE)
    assert d.parse_json_report(text) == (
        {"cells": [{"idx": 0, "source": "print(1)"}], "notes": "tables {:>N}"}, "")
    # A lone backslash on top of the surplus closers is still read.
    latex = FENCE + 'json\n{"cells": [{"idx": 0, "source": "' + r"a\;" + '"}]}\n]}\n' + FENCE
    assert d.parse_json_block(latex)["cells"][0]["source"] == r"a\;"


@pytest.mark.parametrize("body", [
    '{"cells": [{"idx": 0}]}\n{"cells": [{"idx": 1}]}',  # a second object would be lost
    '{"cells": [{"idx": 0}]}, {"idx": 1}]}',  # closed early, with a cell still to come
    '{"notes": "n"}\n]}',  # not the cells contract
])
def test_anything_else_after_the_object_stays_refused(body):
    obj, err = d.parse_json_report(FENCE + "json\n" + body + "\n" + FENCE)
    assert obj is None and err.startswith("Extra data")


def test_a_json_list_is_not_an_answer():
    obj, err = d.parse_json_report('[{"idx": 0}]')
    assert obj is None and "list" in err


def test_no_json_at_all_says_so():
    assert d.parse_json_report("Je n'ai pas pu.") == (None, "aucun objet JSON dans la réponse")


# ---------------------------------------------------------------- format repair
def _fake(monkeypatch, responses):
    calls = []

    async def fake_sk(session, args, rec, stage, prompt, conv, max_tokens=None, model=None):
        calls.append({"stage": stage, "prompt": prompt, "conv": conv, "max_tokens": max_tokens})
        return responses[len(calls) - 1]

    monkeypatch.setattr(d, "sk_call_retry", fake_sk)
    return calls


def _repair(env, conv="c-1", max_tokens=None):
    rec = {"calls": []}
    obj, env_out = asyncio.run(d.parse_or_repair(None, None, rec, "2-build", env, conv,
                                                 max_tokens=max_tokens))
    return obj, env_out, rec


def test_an_unreadable_answer_gets_one_repair_on_the_same_conversation(monkeypatch):
    fixed = {"response": GOOD, "conversation_id": "c-1"}
    calls = _fake(monkeypatch, [fixed])
    obj, env, rec = _repair({"response": BAD_QUOTE, "conversation_id": "c-1"},
                            max_tokens=32768)
    assert obj == {"cells": [{"idx": 0, "source": "print(1)"}]}
    assert env is fixed
    (c,) = calls
    assert c["stage"] == "2-build-format" and c["conv"] == "c-1" and c["max_tokens"] == 32768
    assert "colonne" in c["prompt"] and "Réponse à reprendre" not in c["prompt"]
    assert rec["format_repairs"][0]["ok"] is True


def test_a_failed_repair_gives_up_after_one_turn_and_keeps_the_original(monkeypatch):
    original = {"response": BAD_QUOTE, "conversation_id": "c-1"}
    calls = _fake(monkeypatch, [{"response": BAD_QUOTE, "conversation_id": "c-1"}])
    obj, env, rec = _repair(original)
    assert obj is None and env is original and len(calls) == 1
    fr = rec["format_repairs"][0]
    assert fr["ok"] is False and "colonne" in fr["error_after"]


def test_without_a_conversation_the_answer_travels_in_the_prompt(monkeypatch):
    calls = _fake(monkeypatch, [{"response": GOOD}])
    obj, _, _ = _repair({"response": BAD_QUOTE}, conv=None)
    assert obj is not None
    assert calls[0]["conv"] is None and BAD_QUOTE in calls[0]["prompt"]


def test_a_gate_refusal_on_the_repair_is_returned_so_the_caller_defers(monkeypatch):
    refused = {"error": "capacity gate refused dispatch (verdict yellow); retry after 3600s"}
    _fake(monkeypatch, [refused])
    obj, env, _ = _repair({"response": BAD_QUOTE, "conversation_id": "c-1"})
    assert obj is None and d.gate_refusal(env).startswith("deferred-by-capacity-gate")


# ---------------------------------------------------------------- tool call written as text
# The two shapes measured on 22/12 (CoursIA#33493 and #32531), the engine's framing included.
CELLS = ('[{"idx": 0, "cell_type": "markdown", "source": "# Titre\\n{a}"}, '
         '{"idx": 1, "cell_type": "code", "source": "if x < 3 { println!(\\"sol\\"); }"}]')


def _call(name, **params):
    body = "\n".join(f'<atem:parameter name="{k}">{v}</atem:parameter>'
                     for k, v in params.items())
    return (f"<|start|>assistant to={name}<|message|><atem:function_calls>\n"
            f'<atem:invoke name="{name}">\n{body}\n</atem:invoke>\n</atem:function_calls>')


READ_CALL = (" <|start|>assistant to=commentary<|message|>Je vérifie un voisin.<|eom|>"
             + _call("GitHubPlugin-read_file", path="a/b-Rust.ipynb", repo="x/y", ref="main"))


@pytest.mark.parametrize("text", [
    _call("jupyter_papermill-write", cells=CELLS),
    _call("jupyter_papermill-write", cells=CELLS) + "<|eot|>",
    _call("jupyter_papermill-write", path="n.ipynb", contenu='{"cells": ' + CELLS + "}"),
])
def test_cells_carried_by_a_text_tool_call_are_the_answer(text):
    cells = d.parse_json_block(text)["cells"]
    assert [c["idx"] for c in cells] == [0, 1]
    assert cells[1]["source"] == 'if x < 3 { println!("sol"); }'
    assert not d.looks_truncated({"response": text})


def test_a_one_cell_parameter_is_a_cells_answer_not_the_cell_itself():
    one = _call("w", cells='[{"idx": 4, "cell_type": "code", "source": "1"}]')
    assert d.parse_json_block(one) == {"cells": [{"idx": 4, "cell_type": "code", "source": "1"}]}


def test_a_fenced_answer_beside_the_call_wins():
    assert d.parse_json_block(READ_CALL + "\n" + GOOD) == d.parse_json_block(GOOD)


def test_a_fenced_answer_that_quotes_the_markup_is_left_whole():
    src = "avant " + _call("t", a="1").replace('"', "'").replace("\n", " ") + " après"
    text = FENCE + 'json\n{"cells": [{"idx": 0, "source": "' + src + '"}]}\n' + FENCE
    assert d.parse_json_block(text)["cells"][0]["source"] == src


@pytest.mark.parametrize("text", [
    READ_CALL,
    _call("add_cell", path="n.ipynb", cell_type="code", source="fn main() { let a = [1]; }"),
    _call("w", cells="[]"), _call("w", cells='[{"idx": 0, "source": "cut'),
])
def test_a_genuine_call_is_never_mistaken_for_an_answer(text):
    assert d.parse_json_report(text) == (None, d.ATEM_CALL_ERROR)


def test_a_genuine_call_asks_for_the_answer_once(monkeypatch):
    calls = _fake(monkeypatch, [{"response": GOOD, "conversation_id": "c-1"}])
    obj, _, rec = _repair({"response": READ_CALL, "conversation_id": "c-1"})
    assert obj is not None and len(calls) == 1 and rec["format_repairs"][0]["ok"] is True
    assert "AUCUN outil" in calls[0]["prompt"] and "même contenu" not in calls[0]["prompt"]


def test_a_call_cut_before_its_closing_tag_is_still_truncated():
    cut = _call("w", cells=CELLS).split("</atem:parameter>")[0]
    assert d.looks_truncated({"response": cut}) and d.parse_json_block(cut) is None


@pytest.mark.parametrize("env", [
    {"response": GOOD},                                           # parsed: nothing to do
    {"response": RAW_NEWLINE},                                    # read by strict=False
    {"response": LATEX},                                          # lone `\;` read literally
    {"error": "ServiceResponseException: 500", "response": ""},   # no answer to repair
    {"response": "   "},                                          # empty answer
    # cut by max_tokens inside a string: re-emitting under the same budget cuts it again
    {"response": FENCE + 'json\n{"cells": [{"idx": 0, "source": "a = '},
])
def test_no_repair_turn_when_there_is_nothing_to_repair(monkeypatch, env):
    calls = _fake(monkeypatch, [])
    _, out, rec = _repair(env)
    assert calls == [] and out is env and "format_repairs" not in rec


# ---------------------------------------------------------------- closers missing at the end
# CoursIA#35258 (RL-03), 29/12: the cells 32-39 came back whole, twice, with the list closed
# as if it were a tool parameter and the last `}` never written.
TWO = ('{"idx": 32, "source": "print(\\"{a}]\\")"}, '
       '{"idx": 33, "source": "comparez les récompenses."}')
AS_A_PARAMETER = ('{"cells": [' + TWO + ']</atem:parameter>\n'
                  '<atem:parameter name="notes">Cellules 32-33 livrées.</atem:parameter>\n'
                  '</atem:invoke>\n</atem:function_calls>')


def test_a_list_closed_as_a_tool_parameter_is_read_without_a_second_call(monkeypatch):
    calls = _fake(monkeypatch, [])
    env = {"response": AS_A_PARAMETER, "conversation_id": "c-1",
           "usage": {"completion_tokens": 2700}}
    obj, out, rec = _repair(env, max_tokens=32768)
    assert calls == [] and out is env
    assert [c["idx"] for c in obj["cells"]] == [32, 33]
    assert obj["cells"][0]["source"] == 'print("{a}]")'
    assert obj["notes"] == "Cellules 32-33 livrées."
    (fr,) = rec["format_repairs"]
    assert fr["ok"] is True and fr["closed_by_reader"] is True and "colonne" in fr["error"]


@pytest.mark.parametrize("body", [
    '{"cells": [' + TWO + ']',            # the object is not closed
    '{"cells": [' + TWO,                  # neither the list nor the object
    '{"cells": [' + TWO[:-1] + ']}',      # the last cell is not closed, the rest is
])
def test_each_missing_closer_is_written(body):
    for text in (FENCE + "json\n" + body + "\n" + FENCE, body):
        assert [c["idx"] for c in d.close_answer(text)["cells"]] == [32, 33]


def test_the_accounting_of_a_revision_leaves_the_cell_that_swallowed_it():
    text = ('{"cells": [{"idx": 5, "source": "x = 1", "addressed": [{"cell": 5, "how": "y"}], '
            '"contested": []}')
    assert d.close_answer(text) == {"cells": [{"idx": 5, "source": "x = 1"}],
                                    "addressed": [{"cell": 5, "how": "y"}], "contested": []}


def test_a_list_parameter_after_the_cells_is_read_as_a_list():
    text = ('{"cells": [{"idx": 5, "source": "x"}]</atem:parameter>\n<atem:parameter '
            'name="addressed">[{"cell": 5, "how": "y"}]</atem:parameter>\n</atem:invoke>')
    assert d.close_answer(text)["addressed"] == [{"cell": 5, "how": "y"}]


@pytest.mark.parametrize("text", [
    GOOD,                                                 # nothing is missing
    '{"cells": [{"idx": 0, "source": "cut',               # inside a string
    '{"cells": [{"idx": 0, "source": "a"},',              # a next cell was coming
    '{"cells": [{"idx": 0, "source": "a"}] puis le reste',  # prose, not the end
    BAD_QUOTE,
    _call("read_file", path='{"path": "a/b"'),            # a genuine call, broken
])
def test_an_answer_that_lacks_more_than_closers_is_not_closed(text):
    assert d.close_answer(text) is None


def test_an_answer_at_its_cap_is_never_closed_by_the_reader(monkeypatch):
    # Cut right after the brace of a cell: the text looks complete, the usage says it is not.
    body = '{"cells": [{"idx": 0, "source": "a"}'
    calls = _fake(monkeypatch, [{"response": GOOD, "conversation_id": "c-1"}])
    _, _, rec = _repair({"response": body, "conversation_id": "c-1",
                         "usage": {"completion_tokens": 4096}}, max_tokens=4096)
    assert len(calls) == 1 and "closed_by_reader" not in rec["format_repairs"][0]


def test_an_answer_ending_on_its_list_needs_its_usage_to_be_closed(monkeypatch):
    body = '{"cells": [{"idx": 0, "source": "a"}]'
    calls = _fake(monkeypatch, [])
    obj, _, _ = _repair({"response": body}, max_tokens=4096)
    assert obj is None                                    # cut or not: unknown
    obj, _, _ = _repair({"response": body, "usage": {"completion_tokens": 30}}, max_tokens=4096)
    assert obj == {"cells": [{"idx": 0, "source": "a"}]} and calls == []


def test_the_repaired_answer_is_closed_too_and_the_first_one_is_kept_readable(monkeypatch):
    _fake(monkeypatch, [{"response": AS_A_PARAMETER, "conversation_id": "c-1"}])
    obj, _, rec = _repair({"response": BAD_QUOTE, "conversation_id": "c-1"})
    assert [c["idx"] for c in obj["cells"]] == [32, 33]
    (fr,) = rec["format_repairs"]
    assert fr["ok"] is True and fr["raw_tail"] == BAD_QUOTE[-400:]
