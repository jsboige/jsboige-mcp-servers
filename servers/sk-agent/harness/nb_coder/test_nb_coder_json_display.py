# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# NEW in this tree (04/12): no jsboige/vllm original. The hole was measured on `main`
# `ade95cd68a` (`_outputs_text` read no `application/json`, `is_nontext_mime` excluded it),
# reproduced and fixed on the archive copy in jsboige/vllm#671 (`assert 'da39a3ee' !=
# 'da39a3ee'` on the base), and ported here where the harness actually serves. This tree is
# the source of truth; the vllm copy of the modules it touches stays frozen at
# 7a09e1caec22441d9402ab25a222206c8905bfe1 — never re-copy it over this tree.
# -----------------------------------------------------------------------------
"""A JSON display is a value, not a picture: nothing printed it, so a cell whose only output
is `application/json` contributed an empty string on both sides and every value change stayed
invisible -- the same empty-string fingerprint twice."""
import importlib.util
import json
from pathlib import Path

import pytest

pytest.importorskip("mcp")

_DRV = Path(__file__).resolve().parent / "nb_coder_driver.py"
_spec = importlib.util.spec_from_file_location("nbcd_jsondisp", _DRV)
nbcd = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(nbcd)


def _cell(outputs: list, source: str = "df.to_dict()") -> dict:
    return {"cell_type": "code", "source": source, "outputs": outputs, "metadata": {},
            "execution_count": 1}


def _display(payload: dict) -> list:
    return [{"output_type": "display_data", "data": {"application/json": payload},
             "metadata": {}}]


def _stream(text: str) -> dict:
    return {"output_type": "stream", "name": "stdout", "text": text}


def test_a_json_only_cell_shows_its_value_and_moves_when_it_changes():
    before = nbcd._outputs_text(_cell(_display({"montant": 1250, "devise": "EUR"})))
    after = nbcd._outputs_text(_cell(_display({"montant": 999, "devise": "EUR"})))
    assert before != after
    # The point of reading it: a value of the table is now findable in the view.
    assert nbcd._value_in_output(before, "1250")


def test_the_key_order_is_not_a_change():
    a = nbcd._outputs_text(_cell(_display({"a": 1, "b": 2})))
    b = nbcd._outputs_text(_cell(_display({"b": 2, "a": 1})))
    assert a == b


def test_a_json_display_leaves_the_stream_unchanged():
    cell = _cell([_stream("bonjour\n"), *_display({"a": 1})])
    text = nbcd._outputs_text(cell)
    assert text.splitlines()[0] == "bonjour"
    assert json.dumps({"a": 1}, sort_keys=True, separators=(",", ":")) in text


def test_a_long_json_display_no_longer_starves_the_stream_after_it():
    """Was the NAMED limit of #2082 (review P1): the reviser's view cut a cell's WHOLE text at
    REVISION_OUT_CAP, so a JSON display of 1,465 canonical characters or more hid a decisive
    stream that followed it, and so did a long log stream with no JSON at all. ms#2118,
    decision (a): the window is shared between the cell's outputs. The two lines once marked
    `limit` are flipped; the reader still keeps everything."""
    marker = "RESULTAT DECISIF: p-valeur = 0.0031"

    def block(outputs: list) -> str:
        return nbcd._revision_block(3, _cell(outputs), nbcd.REVISION_OUT_CAP)

    assert marker in block([*_display({"blob": "x" * 1_400}), _stream(marker + "\n")])
    shared = block([*_display({"blob": "x" * 3_000}), _stream(marker + "\n")])   # was `limit`
    assert marker in shared and "sortie tronquée (1/2)" in shared
    # the cut is the view's, not the reader's
    late = nbcd._outputs_text(_cell(_display({"a": "x" * 3_000, "montant": 1250})))
    assert len(late) > nbcd.REVISION_OUT_CAP and nbcd._value_in_output(late, "1250")
    # a long log stream no longer starves the decisive stream either
    assert marker in block([_stream("ligne de journal\n" * 400), _stream(marker + "\n")])   # was `limit`
