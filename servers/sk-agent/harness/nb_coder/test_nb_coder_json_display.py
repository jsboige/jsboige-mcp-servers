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


def test_named_limit_a_long_json_display_starves_the_stream_after_it():
    """NAMED, not fixed (review P1 of #2082). The reviser's view cuts a cell's WHOLE text at
    REVISION_OUT_CAP, outputs in notebook order: a JSON display of 1,465 characters or more of
    canonical JSON fills the window before a decisive stream that follows it (1,464 still shows
    it; `{"blob": "x"*n}`: n = 1,453 shows, n = 1,454 hides). The same
    cut hides that stream after a long log stream, with no JSON at all -- the policy is older
    than this PR. The reader keeps everything: a value past the window stays findable. A
    change of the window policy flips the lines marked `limit`, on purpose."""
    marker = "RESULTAT DECISIF: p-valeur = 0.0031"

    def block(outputs: list) -> str:
        return nbcd._revision_block(3, _cell(outputs), nbcd.REVISION_OUT_CAP)

    assert marker in block([*_display({"blob": "x" * 1_400}), _stream(marker + "\n")])
    hidden = block([*_display({"blob": "x" * 1_500}), _stream(marker + "\n")])   # limit
    assert marker not in hidden and "sortie tronquée" in hidden
    # the cut is the view's, not the reader's
    late = nbcd._outputs_text(_cell(_display({"a": "x" * 3_000, "montant": 1250})))
    assert len(late) > nbcd.REVISION_OUT_CAP and nbcd._value_in_output(late, "1250")
    # older than JSON: a long log stream starves the decisive stream the same way
    assert marker not in block([_stream("ligne de journal\n" * 400), _stream(marker + "\n")])   # limit
