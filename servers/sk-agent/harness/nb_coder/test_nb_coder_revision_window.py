"""The reviser's output window is shared between a cell's outputs (ms#2118, decision (a)).

Cut as one text at REVISION_OUT_CAP, a long first output hid the decisive one after it
(measured on po-2028, 07/12: a JSON display of 1 466 characters, a 6 800-character log
stream). The reader (`_outputs_text`) is unchanged; only the reviser's view shares its window.
"""
import importlib.util
from pathlib import Path

import pytest

pytest.importorskip("mcp")

_DRV = Path(__file__).resolve().parent / "nb_coder_driver.py"
_spec = importlib.util.spec_from_file_location("nbcd_revwin", _DRV)
d = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(d)

CAP = d.REVISION_OUT_CAP
DECISIVE = "RESULTAT DECISIF: p-valeur = 0.0031"


def _cell(outputs: list) -> dict:
    return {"cell_type": "code", "source": "run()", "outputs": outputs, "metadata": {},
            "execution_count": 7}


def _stream(text: str, name: str = "stdout") -> dict:
    return {"output_type": "stream", "name": name, "text": text}


def _json(payload: dict) -> dict:
    return {"output_type": "display_data", "data": {"application/json": payload},
            "metadata": {}}


def _old_window(out: str, cap: int) -> str:
    """The policy before ms#2118, verbatim: one cut over the cell's whole text."""
    shown = out[:cap]
    if len(out) > cap:
        shown += f"\n…[sortie tronquée : {len(out) - cap} caractères non affichés]"
    return shown


def test_the_reader_is_the_join_of_the_per_output_texts():
    cell = _cell([
        _stream("bonjour\n"),
        {"output_type": "display_data", "metadata": {},
         "data": {"text/plain": "<Figure>", "application/json": {"b": 2, "a": 1}}},
        {"output_type": "display_data", "metadata": {}, "data": {"image/png": "iVBOR"}},
        {"output_type": "error", "ename": "ValueError", "evalue": "boom",
         "traceback": ["Traceback", "ValueError: boom"]},
        _stream(""),
    ])
    texts = d._output_texts(cell)
    assert len(texts) == 3   # the picture-only and the empty outputs carry no text
    assert d._outputs_text(cell) == "\n".join(texts)


def test_acceptance_a_json_of_3_kb_then_the_decisive_stream():
    block = d._revision_block(2, _cell([_json({"blob": "x" * 3_000}), _stream(DECISIVE + "\n")]),
                              CAP)
    assert DECISIVE in block
    assert "sortie tronquée (1/2)" in block


def test_acceptance_a_long_log_stream_then_the_decisive_stream():
    block = d._revision_block(2, _cell([_stream("ligne de journal\n" * 400),
                                        _stream(DECISIVE + "\n", name="stdout")]), CAP)
    assert DECISIVE in block


def test_under_the_cap_the_view_is_the_reader_unchanged():
    cell = _cell([_stream("a\n" * 50), _json({"k": 1}), _stream("fin\n")])
    assert d._shared_window(d._output_texts(cell), CAP) == d._outputs_text(cell)


def test_a_single_long_output_reads_exactly_as_before():
    cell = _cell([_stream("x" * 5_000)])
    out = d._outputs_text(cell)
    assert d._shared_window(d._output_texts(cell), CAP) == _old_window(out, CAP)


def test_the_short_outputs_are_whole_and_the_long_ones_split_the_rest():
    texts = ["court", "A" * 4_000, "B" * 4_000]
    shown = d._shared_window(texts, CAP)
    assert "court" in shown
    # what is left after the short one is split equally between the two long ones
    share = (CAP - len("court")) // 2
    assert "A" * share in shown and "A" * (share + 1) not in shown
    assert "B" * share in shown
    assert f"sortie tronquée (2/3) : {4_000 - share} caractères" in shown


def test_content_never_exceeds_the_cap_and_every_cut_is_declared():
    texts = ["J" * 3_000, "K" * 6_800, DECISIVE]
    shown = d._shared_window(texts, CAP)
    content = sum(shown.count(ch) for ch in "JK") + len(DECISIVE)
    assert content <= CAP
    assert shown.count("sortie tronquée") == 2
    assert shown.endswith(DECISIVE)


def test_many_outputs_keep_the_first_and_last_and_count_the_middle():
    # interleaved stdout/stderr: one output per line, hundreds of them
    texts = [f"ligne {k:03d} " + "." * 40 for k in range(300)]
    shown = d._shared_window(texts, CAP)
    edge = d.REVISION_OUT_EDGE
    assert texts[0][:20] in shown and texts[-1][:20] in shown
    assert "ligne 150" not in shown
    assert f"…[sorties {edge + 1} à {300 - edge} sur 300 non affichées :" in shown
    # bounded: the content cap plus a handful of declared markers, never one per output
    assert len(shown) < CAP + 2 * edge * 80 + 200
