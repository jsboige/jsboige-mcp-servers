# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# NEW in this tree (19/12): no jsboige/vllm original. It pins the reviser's output window
# shared between a cell's outputs (ms#2118, decision (a)) and the correction of its review
# (ms#2283): a fixed edge hid the middle of a many-output cell whatever the budget had left.
# This tree is the source of truth; the vllm copy of the sibling tests stays frozen at
# 7a09e1caec22441d9402ab25a222206c8905bfe1 — never re-copy it over this tree.
# -----------------------------------------------------------------------------
"""The reviser's output window is shared between a cell's outputs (ms#2118, decision (a)).

Cut as one text at REVISION_OUT_CAP, a long first output hid the decisive one after it
(measured on po-2028, 07/12: a JSON display of 1 466 characters, a 6 800-character log
stream). The reader (`_outputs_text`) is unchanged; only the reviser's view shares its window.

ms#2283 review, 19/12: a fixed edge of REVISION_OUT_EDGE hid the middle of a many-output cell
whatever the budget had left (10 of 300 outputs of 18 characters, where the old cut showed
79). The middle is now hidden only as far as the cap forces.
"""
import importlib.util
import random
import re
from pathlib import Path

import pytest

pytest.importorskip("mcp")

_DRV = Path(__file__).resolve().parent / "nb_coder_driver.py"
_spec = importlib.util.spec_from_file_location("nbcd_revwin", _DRV)
d = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(d)

CAP = d.REVISION_OUT_CAP
EDGE = d.REVISION_OUT_EDGE
MIN = d.REVISION_OUT_MIN
DECISIVE = "RESULTAT DECISIF: p-valeur = 0.0031"
_CUT = re.compile(r"^…\[sortie tronquée \((\d+)/(\d+)\) : (\d+) caractères non affichés\]$")
_RUN = re.compile(r"^…\[sorties? (\d+)(?: à (\d+))? sur (\d+) non affichées? : (\d+) caractères\]$")


def _cell(outputs: list) -> dict:
    return {"cell_type": "code", "source": "run()", "outputs": outputs, "metadata": {},
            "execution_count": 7}


def _stream(text: str, name: str = "stdout") -> dict:
    return {"output_type": "stream", "name": name, "text": text}


def _json(payload: dict) -> dict:
    return {"output_type": "display_data", "data": {"application/json": payload},
            "metadata": {}}


def _lines(n: int, length: int) -> list[str]:
    """`n` single-line outputs of `length` characters, each recognisable by its rank."""
    return [f"{k:03d} " + "x" * (length - 4) for k in range(n)]


def _old_window(out: str, cap: int) -> str:
    """The policy before ms#2118, verbatim: one cut over the cell's whole text."""
    shown = out[:cap]
    if len(out) > cap:
        shown += f"\n…[sortie tronquée : {len(out) - cap} caractères non affichés]"
    return shown


def _read(block: str) -> tuple[list[str], list[tuple], list[tuple]]:
    """A window over single-line outputs, read back: the lines shown (whole outputs, and the
    prefixes of the cut ones), the cut markers `(rank, n, hidden)`, the count lines
    `(first, last, n, hidden)`."""
    shown, cuts, runs = [], [], []
    for line in block.split("\n"):
        m = _CUT.match(line)
        if m:
            cuts.append(tuple(int(g) for g in m.groups()))
            continue
        m = _RUN.match(line)
        if m:
            runs.append((int(m[1]), int(m[2]) if m[2] else None, int(m[3]), int(m[4])))
            continue
        assert not line.startswith("…["), line          # an undeclared marker
        shown.append(line)
    return shown, cuts, runs


def _shown_whole(texts: list[str], shown: list[str]) -> list[int]:
    return [k for k, t in enumerate(texts) if t in shown]


# ---------------------------------------------------------------------------------------------- the reader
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


# --------------------------------------------------------------------------------- acceptance (the issue)
def test_acceptance_a_json_of_3_kb_then_the_decisive_stream():
    block = d._revision_block(2, _cell([_json({"blob": "x" * 3_000}), _stream(DECISIVE + "\n")]),
                              CAP)
    assert DECISIVE in block
    assert "sortie tronquée (1/2)" in block


def test_acceptance_a_long_log_stream_then_the_decisive_stream():
    block = d._revision_block(2, _cell([_stream("ligne de journal\n" * 400),
                                        _stream(DECISIVE + "\n", name="stdout")]), CAP)
    assert DECISIVE in block


# ------------------------------------------------------------------------------- what never changes
def test_under_the_cap_the_view_is_the_reader_unchanged():
    cell = _cell([_stream("a\n" * 50), _json({"k": 1}), _stream("fin\n")])
    assert d._shared_window(d._output_texts(cell), CAP) == d._outputs_text(cell)


def test_a_single_long_output_reads_exactly_as_before():
    cell = _cell([_stream("x" * 5_000)])
    out = d._outputs_text(cell)
    assert d._shared_window(d._output_texts(cell), CAP) == _old_window(out, CAP)


# -------------------------------------------------------------------------------- the window is shared
def test_the_short_outputs_are_whole_and_the_long_ones_split_the_rest():
    texts = ["court", "A" * 4_000, "B" * 4_000]
    shown = d._shared_window(texts, CAP)
    assert "court" in shown
    # the cap minus the short output and the two newlines is split between the two long ones
    left = CAP - (len(texts) - 1) - len("court")
    first, second = left // 2, left - left // 2
    assert "A" * first in shown and "A" * (first + 1) not in shown
    assert "B" * second in shown and "B" * (second + 1) not in shown
    assert f"sortie tronquée (2/3) : {4_000 - first} caractères" in shown


def test_content_never_exceeds_the_cap_and_every_cut_is_declared():
    texts = ["J" * 3_000, "K" * 6_800, DECISIVE]
    shown = d._shared_window(texts, CAP)
    content = sum(shown.count(ch) for ch in "JK") + len(DECISIVE)
    assert content + (len(texts) - 1) <= CAP              # the newlines between the outputs count
    assert shown.count("sortie tronquée") == 2
    assert shown.endswith(DECISIVE)


def test_many_outputs_keep_the_first_and_last_and_count_the_middle():
    # interleaved stdout/stderr: one output per line, hundreds of them
    texts = _lines(300, 50)
    shown = d._shared_window(texts, CAP)
    whole = _shown_whole(texts, shown.split("\n"))
    assert whole[:14] == list(range(14)) and whole[-15:] == list(range(285, 300))
    assert len(whole) == 29                                 # 29 x 50 + 28 newlines = 1 478
    assert "…[sorties 15 à 285 sur 300 non affichées : 13550 caractères]" in shown
    # bounded: the text cap plus a handful of declared markers, never one per output
    assert shown.count("…[") == 1


# ------------------------------------------------- ms#2283 review: the budget decides
def test_outputs_that_fit_whole_are_all_shown_whatever_their_number():
    for texts in (_lines(70, 18), _lines(79, 18), _lines(300, 4)):     # 79 and 300 reach the cap's edge
        assert len("\n".join(texts)) <= CAP
        assert d._shared_window(texts, CAP) == "\n".join(texts)


def test_many_outputs_show_as_many_whole_as_the_cap_holds_like_the_old_cut():
    """The coordinator's measurement: a fixed edge of 5 showed 10 of these 300 outputs (180
    characters of 1 500); the old cut showed 79. The window shows 79 again, from both ends."""
    texts = _lines(300, 18)
    block = d._shared_window(texts, CAP)
    shown, cuts, runs = _read(block)
    whole = _shown_whole(texts, shown)
    fits = max(k for k in range(1, 301) if k * 18 + (k - 1) <= CAP)
    old = _old_window("\n".join(texts), CAP).split("\n")[:-1]   # the outputs the old cut showed
    assert fits == 79 == len(old) and old == texts[:79]
    assert len(whole) == fits                              # nothing is hidden that would fit
    assert whole[:39] == list(range(39)) and whole[-40:] == list(range(260, 300))
    assert cuts == []                                      # whole outputs carry no marker
    assert runs == [(40, 260, 300, 221 * 18)]
    assert sum(len(s) for s in shown) + (len(shown) - 1) == CAP   # the text shown fills the cap


def test_the_hidden_run_is_as_small_as_the_cap_forces():
    texts = _lines(80, 18)                                 # 80 x 18 + 79 newlines = 1 519: 19 over
    shown, cuts, runs = _read(d._shared_window(texts, CAP))
    assert _shown_whole(texts, shown) == list(range(39)) + list(range(40, 80))
    assert cuts == [] and runs == [(40, None, 80, 18)]     # ONE output hidden, named in the singular
    assert "…[sortie 40 sur 80 non affichée : 18 caractères]" in d._shared_window(texts, CAP)
    # one output fewer reaches the cap exactly: nothing is hidden
    assert len("\n".join(_lines(79, 18))) == CAP
    assert d._shared_window(_lines(79, 18), CAP) == "\n".join(_lines(79, 18))


def test_cut_ends_are_declared_where_they_fall_and_the_middle_counted_once():
    texts = _lines(12, 4_000)
    block = d._shared_window(texts, CAP)
    shown, cuts, runs = _read(block)
    assert [c[:2] for c in cuts] == [(k, 12) for k in (1, 2, 3, 4, 5, 8, 9, 10, 11, 12)]
    assert all(c[2] == 4_000 - len(s) for c, s in zip(cuts, shown))   # each cut is exact
    assert runs == [(6, 7, 12, 8_000)]
    assert "005 " not in block and "006 " not in block   # the outputs 6 and 7, hidden
    assert len(shown) == 10 and sum(len(s) for s in shown) + 9 == CAP   # 149 x 9 + 150, newlines included
    assert all(s.startswith(f"{k:03d} ") for s, k in zip(shown, (0, 1, 2, 3, 4, 7, 8, 9, 10, 11)))


def test_a_long_output_of_the_middle_is_shown_cut_when_the_cap_can_afford_it():
    texts = _lines(10, 18)[:5] + ["journal " + "L" * 1_592] + _lines(10, 18)[5:] + [DECISIVE]
    assert len(texts) == 12 and len(texts[5]) == 1_600
    shown, cuts, runs = _read(d._shared_window(texts, CAP))
    assert len(shown) == 12 and runs == []                # nothing hidden, the twelve are shown
    assert cuts == [(6, 12, 1_600 - len(shown[5]))]
    assert len(shown[5]) >= MIN and shown[5].startswith("journal L")
    assert shown[-1] == DECISIVE and shown[:5] == _lines(10, 18)[:5]


def test_the_ends_are_cut_below_the_minimum_only_when_the_cap_leaves_no_choice():
    # 20 outputs of 250: the 10 ends alone would need 2 009 -- they are shown cut at what is left
    shown, cuts, runs = _read(d._shared_window(_lines(20, 250), CAP))
    assert [c[:2] for c in cuts] == [(k, 20) for k in (1, 2, 3, 4, 5, 16, 17, 18, 19, 20)]
    assert all(0 < len(s) < MIN and c[2] == 250 - len(s) for s, c in zip(shown, cuts))
    assert runs == [(6, 15, 20, 2_500)]
    # with short ends the cap affords two long middle outputs: shown cut, at least the minimum
    texts = _lines(10, 18)[:5] + ["A" * 1_600, "B" * 1_600] + _lines(10, 18)[5:]
    shown, cuts, runs = _read(d._shared_window(texts, CAP))
    assert runs == [] and [c[:2] for c in cuts] == [(6, 12), (7, 12)]
    assert all(len(s) >= MIN for s in shown[5:7]) and shown[5] == "A" * len(shown[5])


def test_a_tiny_cap_never_shows_a_negative_share():
    texts = _lines(12, 18)
    shown, cuts, runs = _read(d._shared_window(texts, 3))
    assert shown == [""] * 10 and runs == [(6, 7, 12, 36)]
    assert [c[:2] for c in cuts] == [(k, 12) for k in (1, 2, 3, 4, 5, 8, 9, 10, 11, 12)]
    assert all(c[2] == 18 for c in cuts)                  # nothing shown, all of it declared hidden


# ------------------------------------------------------- remark 1: the cap bounds the text
def _marker_room(cap: int, n: int, longest: int) -> int:
    """The most the markers of a window can take: `cap // MIN` cut markers (10 when the ends
    alone are shown), the numbers as wide as `n` and `longest` make them, and one count line."""
    cut = f"\n…[sortie tronquée ({n}/{n}) : {longest} caractères non affichés]"
    run = f"\n…[sorties {n} à {n} sur {n} non affichées : {longest} caractères]"
    return max(2 * EDGE, cap // MIN) * len(cut) + len(run)


def test_the_cap_bounds_the_text_and_the_markers_are_a_bounded_margin():
    rng = random.Random(2118)
    e = EDGE
    worst = 0
    for n in (2, 3, 5, 10, 11, 12, 13, 20, 21, 50, 100, 300, 1000):
        for kind in ("18", "50", "250", "4000", "mixed-head", "mixed-mid", "mixed-tail",
                     "mixed-two", "random"):
            lens = {"18": [18] * n, "50": [50] * n, "250": [250] * n, "4000": [4000] * n}.get(kind)
            if lens is None:
                lens = [18] * n
                if kind == "mixed-head":
                    lens[min(e - 1, n - 1)] = 6_800
                elif kind == "mixed-mid":
                    lens[n // 2] = 1_600
                elif kind == "mixed-tail":
                    lens[n - 1] = 6_800
                elif kind == "mixed-two":
                    lens[0], lens[n - 1] = 6_800, 3_000
                else:
                    lens = [rng.randint(1, 9_000) for _ in range(n)]
            texts = [f"{k:03d} " + "x" * (l - 4) if l >= 4 else "x" * l for k, l in enumerate(lens)]
            for cap in (CAP, 60, 200, 300, 1_499, 1_501, 5_000):
                block = d._shared_window(texts, cap)
                if len("\n".join(texts)) <= cap:
                    continue                               # the join, nothing to bound
                shown, cuts, runs = _read(block)
                assert sum(map(len, shown)) + len(shown) - 1 <= cap, (n, kind, cap)
                assert len(cuts) <= max(2 * e, cap // MIN) and len(runs) <= 1, (n, kind, cap)
                assert len(block) - cap <= _marker_room(cap, n, max(lens) * n), (n, kind, cap)
                assert shown[0] and shown[-1], (n, kind, cap)   # the ends are never hidden
                assert (shown[0] == texts[0] or texts[0].startswith(shown[0]))
                assert (shown[-1] == texts[-1] or texts[-1].startswith(shown[-1]))
                if cap == CAP:
                    worst = max(worst, len(block) - cap)
    assert worst == 664                                   # measured 19/12 over this family, at the cap


def test_the_margin_of_the_cut_ends_is_the_measured_one():
    """1 500 characters of text whatever the cuts; the declared markers come on top: +571 with
    the ten ends cut, +629 with the hidden run counted (measured 19/12, 12 outputs of 4 000)."""
    assert len(d._shared_window(_lines(10, 4_000), CAP)) == CAP + 571
    assert len(d._shared_window(_lines(12, 4_000), CAP)) == CAP + 629
    assert len(d._shared_window(_lines(12, 4_000), CAP)) <= CAP + _marker_room(CAP, 12, 48_000)


# ------------------------------------------------------------- the choice of the shown outputs
def _brute_force_kept(lens: list[int], cap: int) -> list[int]:
    """The rule of `_window_kept`, without the two pointers: every pair (a, b) is tried."""
    n, e = len(lens), EDGE
    if n <= 2 * e:
        return list(range(n))
    need = [min(l, MIN) for l in lens]
    best, best_ab = (-1, 0, 0), (0, 0)
    for a in range(n - 2 * e + 1):
        for b in range(n - 2 * e - a + 1):
            kept = list(range(e)) + list(range(e, e + a)) + list(range(n - e - b, n))
            if sum(need[k] for k in kept) + len(kept) - 1 <= cap:
                cand = (a + b, -abs(a - b), b)
                if cand > best:
                    best, best_ab = cand, (a, b)
    a, b = best_ab
    return (list(range(e)) + list(range(e, e + a)) + list(range(n - e - b, n - e))
            + list(range(n - e, n)))


def test_the_shown_outputs_are_what_a_brute_force_of_the_rule_chooses():
    rng = random.Random(2_283)
    for _ in range(400):
        n = rng.randint(2 * EDGE + 1, 34)
        lens = [rng.choice((1, 18, 18, 50, 60, 250, 1_600, 4_000, rng.randint(1, 9_000)))
                for _ in range(n)]
        cap = rng.choice((60, 199, 200, 201, 499, 1_200, CAP, CAP + 1))
        assert d._window_kept(lens, cap) == _brute_force_kept(lens, cap), (lens, cap)
