# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Copied verbatim from jsboige/vllm @ 7a09e1caec22441d9402ab25a222206c8905bfe1
# original path: myia_vllm/scripts/adoption/nb_coder/test_nb_coder_verify.py
# Source of truth is THIS tree since the 22/11 cutover (#4781): fix bugs here. The
# jsboige/vllm copy is frozen at the SHA above: never re-copy it over this tree.
# -----------------------------------------------------------------------------
"""Regression pins for the per-cell outputs fingerprint (vllm#440, merged in #445).

The gate that rejected a correct deliverable was the INSTRUMENT, not the notebook: the
old `outputs_digest` hashed the raw outputs list, so a stream payload re-chunked by the
kernel (['a','b'] vs ['ab']) read as a content change. A verifier told "same sha =
untouched" then rejected an unedited cell. Measured on the 26789 pair (po-2028, 16/11):
the old digest flagged cells 14, 20 and 22 — 20 was purely a buffer split.

These pins also FIX the deliberate design choice of #445: the signed zero is NOT
normalised in the instrument. `+0.000000` and `-0.000000` stay different on purpose —
both texts are handed to the verifier so it can arbitrate, rather than being masked by
a normaliser. `test_signed_zero_is_deliberately_not_normalised` exists so nobody
"fixes" that silently.

Skipped when `mcp` is not importable (the module imports the MCP client at load).
"""
import hashlib
import json
import sys
from pathlib import Path

import pytest

pytest.importorskip("mcp")

sys.path.insert(0, str(Path(__file__).resolve().parent))
import nb_coder_verify as v  # noqa: E402


def _nb(tmp_path: Path, cells: list, name: str) -> Path:
    p = tmp_path / name
    p.write_text(json.dumps({"cells": cells, "nbformat": 4, "nbformat_minor": 5}), encoding="utf-8")
    return p


def _code(outputs: list, source: str = "x") -> dict:
    return {"cell_type": "code", "source": source, "outputs": outputs, "metadata": {},
            "execution_count": 1}


def _stream(text, name: str = "stdout") -> dict:
    return {"output_type": "stream", "name": name, "text": text}


# --------------------------------------------------------------- digest


def test_stream_chunking_is_not_a_change(tmp_path):
    """A stdout payload split differently by the kernel is the same text (cell 20 of 26789)."""
    a = _nb(tmp_path, [_code([_stream("abc\ndef\n")])], "a.ipynb")
    b = _nb(tmp_path, [_code([_stream("abc\ndef\n")])], "b.ipynb")
    b_cells = json.loads(b.read_text(encoding="utf-8"))
    b_cells["cells"][0]["outputs"] = [_stream("ab"), _stream("c\nde"), _stream("f\n")]
    b.write_text(json.dumps(b_cells), encoding="utf-8")
    da, db = v.outputs_digest(a)[0], v.outputs_digest(b)[0]
    assert da["sha"] == db["sha"], "the fingerprint must not move on a buffer boundary"
    assert da["bytes"] == db["bytes"]
    # `n` is the RAW block count, kept for information only — it legitimately differs, and
    # nothing may key a verdict on it (the sha is the fingerprint).
    assert (da["n"], db["n"]) == (1, 3)


def test_a_real_change_is_still_seen(tmp_path):
    """The fingerprint must never be constant."""
    a = _nb(tmp_path, [_code([_stream("value 0.100000\n")])], "a.ipynb")
    b = _nb(tmp_path, [_code([_stream("value 0.200000\n")])], "b.ipynb")
    assert v.outputs_digest(a) != v.outputs_digest(b)


def test_signed_zero_is_deliberately_not_normalised(tmp_path):
    """DECISION PIN (#445 comment: "ca se decide, ca ne se glisse pas").

    numpy prints +0.0 or -0.0 depending on the rounding path. The instrument keeps them
    DIFFERENT on purpose: the verifier receives both texts and arbitrates. If someone
    later normalises it, this test must fail so the choice is re-argued, not slipped in.
    """
    a = _nb(tmp_path, [_code([_stream("x  +0.000000\n")])], "a.ipynb")
    b = _nb(tmp_path, [_code([_stream("x  -0.000000\n")])], "b.ipynb")
    assert v.outputs_digest(a) != v.outputs_digest(b)


def test_digest_row_shape_is_stable(tmp_path):
    """The prompt annex and any consumer key on these four fields."""
    nb = _nb(tmp_path, [_code([_stream("a\n")])], "a.ipynb")
    row = v.outputs_digest(nb)[0]
    assert set(row) == {"cell", "n", "types", "bytes", "sha"}
    assert row["types"] == ["stream"]


# --------------------------------------------------------------- cell_diffs


def test_edited_cell_is_labelled_edited(tmp_path):
    """Cell 22 of 26789: the issue asked for the edit, so its output MUST change."""
    a = _nb(tmp_path, [_code([_stream("old\n")], source="print(1)")], "a.ipynb")
    b = _nb(tmp_path, [_code([_stream("new\n")], source="print(2)")], "b.ipynb")
    d = v.cell_diffs(a, b)
    assert [x["kind"] for x in d] == ["edited"]


def test_unchanged_code_with_changed_output_is_labelled_outputs_changed(tmp_path):
    """Cell 2 of 26820: same code, only `python 3.13.15` -> `3.13.16`. The verifier must
    see the text to judge it as an interpreter drift, not as an alteration."""
    a = _nb(tmp_path, [_code([_stream("python     : 3.13.15\n")], source="import sys")], "a.ipynb")
    b = _nb(tmp_path, [_code([_stream("python     : 3.13.16\n")], source="import sys")], "b.ipynb")
    d = v.cell_diffs(a, b)
    assert [x["kind"] for x in d] == ["outputs-changed"]
    assert "3.13.15" in d[0]["src_text"] and "3.13.16" in d[0]["built_text"]


def test_identical_cells_produce_no_diff(tmp_path):
    a = _nb(tmp_path, [_code([_stream("same\n")])], "a.ipynb")
    b = _nb(tmp_path, [_code([_stream("sa"), _stream("me\n")])], "b.ipynb")
    assert v.cell_diffs(a, b) == []


def test_added_and_removed_cells_are_labelled(tmp_path):
    keep = _code([_stream("k\n")])
    extra = _code([_stream("e\n")])
    a = _nb(tmp_path, [keep], "a.ipynb")
    b = _nb(tmp_path, [keep, extra], "b.ipynb")
    assert [x["kind"] for x in v.cell_diffs(a, b)] == ["added"]
    assert [x["kind"] for x in v.cell_diffs(b, a)] == ["removed"]


def test_diff_text_is_bounded(tmp_path):
    """A divergent cell must not inflate the verifier prompt without limit."""
    big = "x" * 5000
    a = _nb(tmp_path, [_code([_stream(big)])], "a.ipynb")
    b = _nb(tmp_path, [_code([_stream(big[:-1] + "y")])], "b.ipynb")
    d = v.cell_diffs(a, b)
    assert all(len(x["src_text"]) <= v.CELL_TEXT_CAP + 1 for x in d)
    assert all(len(x["built_text"]) <= v.CELL_TEXT_CAP + 1 for x in d)
    assert all("nontext" not in x for x in d), "no figure -> no witness field (shape stable)"


# ------------------------------------------------- non-text witness (CoursIA#28338, 24/11)
# Fournée o30, Jauge-01 C# port: the deliverable printed a 154 681-char stream and then a
# 152 039-char image/svg+xml. The SOURCE's own figure was a 41 280-char PNG, shown as
# `[image/png 41280b sha1:…]` because its cell was short. The diff annex cut the BUILT cell
# at CELL_TEXT_CAP — 14 lines of a table — and the SVG fingerprint came AFTER the stream,
# so the critic was handed a SOURCE figure and NO deliverable figure. Its finding was
# exactly what the instrument said: « l'annexe ne donne que le type général "display_data",
# sans son MIME ni son contenu ». Five revision rounds could not fix an instrument.


def _svg_cell(stream: str, labels=("trajectoire (plan)", "x", "y")):
    body = "".join(f"<text x='1' y='2'>{t}</text>" for t in labels)
    return _code([_stream(stream),
                  {"output_type": "display_data",
                   "data": {"image/svg+xml": "<svg xmlns='http://www.w3.org/2000/svg' "
                                             "width='800' height='410' viewBox='0 0 800 410'>"
                                             f"<polyline points='0,0 1,1'/>{body}</svg>"}}],
                 source="draw()")


def test_long_stream_never_hides_the_figure(tmp_path):
    """The exact #28338 shape: the witness must survive CELL_TEXT_CAP, with the cut said."""
    a = _nb(tmp_path, [_code([_stream("tiny\n")], source="draw()")], "a.ipynb")
    b = _nb(tmp_path, [_svg_cell("t x y\n" + "0 1.3 0.4\n" * 4000)], "b.ipynb")
    d = v.cell_diffs(a, b)[0]
    assert d["nontext"]["built"], "the deliverable's figure is declared beside the text"
    line = d["nontext"]["built"][0]
    assert line.startswith("[affichage non textuel image/svg+xml ")
    assert "sha1:" in line and "width=800 height=410" in line
    assert "polyline×1" in line and "«trajectoire (plan)»" in line
    assert "«x»" in line and "«y»" in line       # the labels are readable by the critic
    assert "affichage non textuel" not in d["built_text"], "the witness is NOT in the text"
    assert len(d["built_text"]) <= v.CELL_TEXT_CAP
    assert "[tronqué :" in d["built_text"], "the cut is declared, never silent"
    assert d["nontext"]["src"] == []             # no invention on the side without a figure


def test_nontext_witness_survives_the_total_budget(tmp_path, monkeypatch):
    """The OTHER starvation: TOTAL_TEXT_CAP exhausts on early cells and replaces a later
    cell's text. A budget-exhausted cell must still DECLARE its figure, not read as empty."""
    monkeypatch.setattr(v, "TOTAL_TEXT_CAP", 2 * v.CELL_TEXT_CAP)
    filler = "f" * (v.CELL_TEXT_CAP + 1)
    # Two differing cells eat the whole budget (1 200 + 1 200); the figure comes THIRD.
    src = _nb(tmp_path, [_code([_stream(filler)], source="print(1)"),
                        _code([_stream(filler)], source="print(2)")], "a.ipynb")
    built = _nb(tmp_path, [_code([_stream(filler[:-1] + "g")], source="print(1)"),
                          _code([_stream(filler[:-1] + "g")], source="print(2)"),
                          _svg_cell("0 1.3 0.4\n" * 4000)], "b.ipynb")
    d = v.cell_diffs(src, built)
    assert [x["kind"] for x in d] == ["outputs-changed", "outputs-changed", "added"]
    assert d[-1]["built_text"] == "[tronqué]", "the text is gone — the budget was spent"
    assert "image/svg+xml" in d[-1]["nontext"]["built"][0], \
        "the budget never reaches the witness"
    assert all(len(x[k] or "") <= v.CELL_TEXT_CAP for x in d for k in ("src_text", "built_text"))


def test_svg_structure_is_bounded_even_on_a_hostile_payload():
    """A figure with hundreds of labels must not become a new way to inflate the annex — and
    the bound must not be a cut by characters, which would drop the very count of what is
    not listed (measured on the first version of this fix: « +52 caractères » cut)."""
    blob = "<svg width='9' height='9'>" + "".join(
        f"<text>{i:05d} {'L' * 80}</text>" for i in range(500)) + "</svg>"
    line = v.nbcd.nontext_witness(
        {"outputs": [{"output_type": "display_data", "data": {"image/svg+xml": blob}}]})[0]
    head, _, structure = line.partition(" — ")
    assert len(structure) <= v.nbcd.NON_TEXT_STRUCTURE_CAP
    assert "caractères]" not in structure, "bounded by WHOLE labels, not by characters"
    quoted = structure.count("«")
    assert 5 <= quoted < v.nbcd.NON_TEXT_LABEL_MAX, "the ROOM stops it before the count limit"
    assert f"+{500 - quoted} étiquettes non listées" in structure   # every one is accounted for
    assert structure.endswith("étiquettes non listées")
    assert "text×500" in structure


def test_png_dimensions_are_read_without_decoding_the_whole_figure():
    """The PNG IHDR is 33 bytes: a multi-MB figure must cost 44 characters decoded."""
    import base64
    import struct
    raw = (b"\x89PNG\r\n\x1a\n" + struct.pack(">I", 13) + b"IHDR"
           + struct.pack(">IIBBBBB", 12, 7, 8, 2, 0, 0, 0))
    cell = {"outputs": [{"output_type": "display_data",
                         "data": {"image/png": base64.b64encode(raw).decode(),
                                  "text/plain": "<Figure size 1000x400 with 2 Axes>"}}]}
    line = v.nbcd.nontext_witness(cell)[0]
    assert "image/png" in line and "PNG 12x7" in line
    assert "<Figure" not in line, "the text stub is not duplicated in the witness"
    assert v.nbcd._png_structure("not base64 at all %%") == ""
    assert v.nbcd._png_structure("QUJDRA==") == ""      # decodes, but is not a PNG


def test_marker_is_invariant_to_base64_line_wrapping():
    """A figure payload stored as a list of wrapped lines is ONE payload, not several."""
    import base64
    raw = b"\x89PNG\r\n\x1a\n" + b"IHDR" + b"\x00" * 40
    blob = base64.b64encode(raw).decode()
    whole = {"outputs": [{"output_type": "display_data", "data": {"image/png": blob}}]}
    wrapped = {"outputs": [{"output_type": "display_data",
                            "data": {"image/png": [blob[:20], blob[20:]]}}]}
    assert v.nbcd.nontext_witness(whole) == v.nbcd.nontext_witness(wrapped)


def test_a_widget_view_object_is_no_payload_and_never_crashes_the_witness():
    """CoursIA App-19-WFC (grain #35241, 28/12): an ipywidgets view is a JSON OBJECT under a
    non-text mime — `application/vnd.jupyter.widget-view+json`, a model_id that changes per
    run. `_text` let the dict through to `nontext_marker`, whose `.encode()` raised
    AttributeError and killed the 2-build stage of the whole grain. A non-str payload is
    skipped; a figure beside it keeps its witness, and nothing of the widget is hashed."""
    widget = {"output_type": "display_data", "metadata": {},
              "data": {"application/vnd.jupyter.widget-view+json":
                       {"model_id": "8773b9a6ab3843f49b49038d3b9ac57a",
                        "version_major": 2, "version_minor": 0},
                       "text/plain": "IntSlider(value=0, description='t')"}}
    png = {"output_type": "display_data", "metadata": {},
           "data": {"image/png": "iVBORw0KGgo=", "text/plain": "<Figure size 640x480>"}}
    assert v.nbcd.nontext_payloads(_code([widget])) == []
    assert v.nbcd.nontext_witness(_code([widget])) == []
    assert v.nbcd.nontext_witness(_code([widget, png])) == v.nbcd.nontext_witness(_code([png]))


def test_the_verifier_text_never_hands_a_widget_object_to_the_marker(tmp_path):
    """Same grain, second copy of the loop (30/12): the mended witness above is the DRIVER's.
    `cell_output_text` here carries its own, and let the same dict through to
    `nontext_marker`: the verify stage of App-19-WFC ended `verify-error` again with
    `AttributeError: 'dict' object has no attribute 'encode'` (run issue-35241-06bec322,
    01:04Z, and again on its resume at 01:26Z). The text of the cell keeps the widget's
    repr and the figure's fingerprint; nothing of the widget is hashed, on either side
    of the digest."""
    widget = {"output_type": "display_data", "metadata": {},
              "data": {"application/vnd.jupyter.widget-view+json":
                       {"model_id": "8773b9a6ab3843f49b49038d3b9ac57a",
                        "version_major": 2, "version_minor": 0},
                       "text/plain": "IntSlider(value=0, description='t')"}}
    png = {"output_type": "display_data", "metadata": {},
           "data": {"image/png": "iVBORw0KGgo=", "text/plain": "<Figure size 640x480>"}}
    text = v.cell_output_text(_code([widget, png]))
    assert "IntSlider(value=0, description='t')" in text
    assert "image/png" in text and "sha1:" in text and "model_id" not in text
    rows = v.outputs_digest(_nb(tmp_path, [_code([widget, png])], "w.ipynb"))
    assert len(rows) == 1 and rows[0]["n"] == 2 and "model_id" not in json.dumps(rows)


def test_prompt_says_what_the_nontext_field_is():
    """The critic reads a new field: the annex header must say it is the real output of the
    executed notebook, never cut — and nothing about how to judge it."""
    src = (Path(__file__).parent / "nb_coder_verify.py").read_text(encoding="utf-8")
    block = src.split("## Annexe différences", 1)[1]
    assert "[affichage non textuel" in block and "nontext" in block
    assert "ne jamais rejeter" not in block.lower(), "no verdict steering in the instrument"


def test_digest_changes_when_the_figure_changes(tmp_path):
    """Guard of the seam: `cell_output_text` must carry the marker INLINE (it is what
    outputs_digest hashes), not only the annex's own witness lines."""
    import base64
    a = _nb(tmp_path, [_code([{"output_type": "display_data",
                               "data": {"image/png": base64.b64encode(b"AAAA").decode()}}])], "a.ipynb")
    b = _nb(tmp_path, [_code([{"output_type": "display_data",
                               "data": {"image/png": base64.b64encode(b"BBBB").decode()}}])], "b.ipynb")
    ca = json.loads(a.read_text(encoding="utf-8"))["cells"][0]
    cb = json.loads(b.read_text(encoding="utf-8"))["cells"][0]
    assert v.cell_output_text(ca) != v.cell_output_text(cb)
    assert "[image/png " in v.cell_output_text(ca)
    assert v.outputs_digest(a)[0]["sha"] != v.outputs_digest(b)[0]["sha"]


def test_verify_output_budget_default_is_32768():
    """The default verifier (critic = GLM-5.3, thinking on) burns a small output
    budget entirely on reasoning and returns HTTP 200 with ZERO content — measured
    16/11 (vllm#446): 4 096 and 16 000 both die as error:unparsable, 32 000 renders
    the verdict. Re-confirmed 17/11 on the #27104 blank creation pass: the driver
    passes NO --max-tokens, so the CLI default IS the verify budget. This pin keeps
    it from sliding back to an unusable value in silence. (Pinned on the source line:
    argparse 3.13 prints no int defaults in --help, so the CLI surface can't show it.)"""
    src = (Path(__file__).parent / "nb_coder_verify.py").read_text(encoding="utf-8")
    line = [l for l in src.splitlines() if '"--max-tokens"' in l]
    assert len(line) == 1 and "default=32768" in line[0]


def test_empty_response_gets_one_retry():
    """18/11 wave-1c: critic (GLM-5.3) returned 200-empty TWICE (308 s and 609 s) at
    the 32 768 budget — cloud-side empties, not the token-budget case. The verifier
    must retry ONCE with the shorter-reasoning note before settling on
    error:unparsable; a retry that answers replaces the empty envelope."""
    src = (Path(__file__).parent / "nb_coder_verify.py").read_text(encoding="utf-8")
    assert "verify_retry" in src, "the retry marker must be recorded for the trace"
    assert src.count("asyncio.run(call_verifier(") == 2, \
        "exactly two call sites: first attempt + one empty-response retry"
    assert "RETRY_NOTE" in src, "the retry re-asks with the shorter-reasoning note"


# ------------------------------------------------- scope + binary payloads (pilot 16/11)


def test_image_swap_changes_the_digest(tmp_path):
    """Finding 26858 c.17: a display_data image is part of the output's content. Two
    notebooks whose text output is identical but whose PNG differs must NOT share a
    fingerprint — before the fix the image was invisible to every digest."""
    def png(data):
        return [{"output_type": "display_data",
                 "data": {"image/png": data, "text/plain": "<Figure>"}}]
    a = _nb(tmp_path, [_code(png("AAAA"))], "a.ipynb")
    b = _nb(tmp_path, [_code(png("BBBB"))], "b.ipynb")
    da, db = v.outputs_digest(a)[0], v.outputs_digest(b)[0]
    assert da["sha"] != db["sha"], "a swapped image must move the fingerprint"
    c = _nb(tmp_path, [_code(png("AAAA"))], "c.ipynb")
    assert v.outputs_digest(c)[0]["sha"] == da["sha"]


def test_the_verifier_reads_the_modules_the_builder_reads(tmp_path, monkeypatch):
    """Fournée o18 (23/11 soir), CoursIA#27742: the revision prompt had just been given
    the local modules, the builder produced a faithful reimplementation and argued it
    — and the verifier rejected with « le degré du graphe des transitions observées ne
    peut pas être vérifié, à partir de la SOURCE fournie ». Its own words named the
    gap: it read less than the builder. `local_sensitivity` counts exactly those
    neighbours. Material and rule must travel on BOTH sides of the parity."""
    pkg = tmp_path / "Series" / "ict"
    pkg.mkdir(parents=True)
    (pkg / "__init__.py").write_text("", encoding="utf-8")
    (pkg / "sensitivity.py").write_text(
        "def local_sensitivity(states, n, state_function):\n"
        "    return [sum(1 for y in range(n) if y != x) for x in range(n)]\n"
        "def sensitivity_distribution(states, n, f):\n"
        "    return {'mean': 1.0}\n", encoding="utf-8")
    nbdir = tmp_path / "Series" / "ICT-15l"
    nbdir.mkdir()
    src = nbdir / "T-Python.ipynb"
    src.write_text(json.dumps({"cells": [{"cell_type": "code", "metadata": {},
                                          "source": "from ict import sensitivity as SE\n"}],
                               "metadata": {}, "nbformat": 4, "nbformat_minor": 5}),
                  encoding="utf-8")
    monkeypatch.chdir(tmp_path)
    mods = v.nbcd.local_modules(str(src))
    assert mods, "the module must resolve before anything can reach the prompt"

    issue = {"title": "t", "body": "b"}
    bare = v.verify_prompt(issue, "SRC", "BUILT", {}, "", [], [], [])
    assert "def local_sensitivity" not in bare          # nothing is invented
    with_mods = v.verify_prompt(issue, "SRC", "BUILT", {}, "", [], [], [], modules=mods)
    assert "def local_sensitivity" in with_mods, \
        "the verifier must read the definition it is asked to compare against"
    # the definitions stand with the SOURCE, ahead of the deliverable they frame
    assert (with_mods.index("## SOURCE") < with_mods.index("def local_sensitivity")
            < with_mods.index("## LIVRABLE"))
    # the symmetric rule of the builder's « réimplémentation ≠ substitution »
    for p in (bare, with_mods):
        assert "RÉIMPLÉMENTATION fidèle d'un module local" in p
        assert "Compare la définition et le port ligne à ligne AVANT de trancher" in p
    assert "RÉIMPLÉMENTATION FIDÈLE" in with_mods
    assert "ne peut pas être vérifié à partir de la SOURCE fournie" in with_mods
    # a [SPEC] twin imports nothing local: the block never rides a spec verdict
    spec = v.verify_prompt(issue, "SRC", "BUILT", {}, "", [], [], [], mode="spec",
                           modules=mods)
    assert "def local_sensitivity" not in spec
    # the builder's own block is unchanged by the shared renderer
    assert "le port se fait À PARTIR" in v.nbcd.local_module_block(mods)
    assert "le port se fait À PARTIR" not in with_mods


def test_the_verifier_reads_the_reference_outputs_the_builder_reads(tmp_path):
    """Fournée o7 (23/11), CoursIA#28206: the builder quoted the Python twin's stored
    output verbatim (« mixture programmes L = [0. 0. 0. 0. 1.] », cellule 34) and the
    verifier rejected three rounds running with « la SOURCE fournie ne contient pas
    cette sortie ». Each was right about what it could see: the builder's prompt carries
    the twin's code AND real outputs (22/11); the verifier's carried the code alone, plus
    a 12 000-character diff annex that a port exhausts on its first cells. The reference
    must travel on both sides of the parity."""
    src = _nb(tmp_path, [_code([_stream("solution retenue : equilibre auxiliaire [12]\n"
                                        "  mixture programmes L = [0. 0. 0. 0. 1.]\n")])],
              "T-Python.ipynb")
    issue = {"title": "t", "body": "b"}
    bare = v.verify_prompt(issue, "SRC", "BUILT", {}, "", [], [], [])
    assert "mixture programmes L" not in bare                  # nothing is invented
    assert "## SOURCE — sorties de RÉFÉRENCE" not in bare     # no reference, no section
    view = v.nbcd.twin_reference_view(src)
    assert "mixture programmes L" in view, "the builder's renderer must carry the output first"
    with_ref = v.verify_prompt(issue, "SRC", "BUILT", {}, "", [], [], [], twin_view=view)
    # the reference stands with the SOURCE, ahead of the deliverable it frames
    assert (with_ref.index("## SOURCE — carnet d'origine")
            < with_ref.index("## SOURCE — sorties de RÉFÉRENCE")
            < with_ref.index("mixture programmes L")
            < with_ref.index("## LIVRABLE"))
    # the symmetric rule of the builder's TWIN_VALUES_RULE, present with or without a twin
    for p in (bare, with_ref):
        assert "valeur CITÉE par le LIVRABLE comme une référence de la SOURCE" in p
        assert "est VÉRIFIABLE" in p
        assert "absente de la SOURCE » sans l'y avoir cherchée est un faux constat" in p
    # a declared cut is never a licence: what is cut has been read by nobody
    assert "ce qui est coupé n'a été vu par personne" in with_ref
    # a [SPEC] twin displays nothing: the view never rides a spec verdict
    spec = v.verify_prompt(issue, "SRC", "BUILT", {}, "", [], [], [], mode="spec", twin_view=view)
    assert "mixture programmes L" not in spec
    assert "## SOURCE — sorties de RÉFÉRENCE" not in spec


def test_stage4_hands_the_twin_reference_to_the_verifier(monkeypatch, tmp_path):
    """The wire, not only the renderer: stage 4 builds the reference from the SOURCE file
    it is given, and the call carries it. A rule without its material is a promise."""
    ok = {"response": '```json\n{"verdict": "approve", "findings": []}\n```'}
    rc, t, prompts = _run_main_prompts(monkeypatch, tmp_path, [ok])
    assert rc == 0 and len(prompts) == 1
    assert "## SOURCE — sorties de RÉFÉRENCE" in prompts[0]
    assert "SORTIE RÉELLE du jumeau (référence)" in prompts[0]
    assert t["twin_view_chars"] > 0


def test_prompt_marks_the_issue_table_as_indicative():
    """Fournée o15 (23/11), two reject classes on the same material:
    - CoursIA#27741: 3 major findings demanding stubs for cells the SOURCE itself
      executes (`centre_m`, `predire_recolle`, `session_bookmaker`) — stubbing them
      destroys the numeric parity the acceptance also demands. The issue's own spec
      says the archetype column is a « classification voltron heuristique ».
    - CoursIA#27742: rejected for drawing SVG instead of ScottPlot — the .NET column
      is « indicative, à affiner par le producteur », and the merged ICT-15f/15i
      twins draw in SVG.
    Neither indicative column may carry a rejection."""
    issue = {"title": "t", "body": "b"}
    p = v.verify_prompt(issue, "SRC", "BUILT", {}, "", [], [], [])
    assert "INDICATIF" in p
    assert "classification voltron heuristique" in p
    assert "la stubber" in p and "parité numérique" in p
    assert "ScottPlot" in p
    assert "la colonne est indicative, la convention est binding" in p
    # a stub WITHOUT the source executing it stays a firm major (the rule is scoped)
    assert "quota d'exercices" in p


def test_prompt_reads_the_inventory_count_as_a_count():
    """Fournée o22 (23/11), CoursIA#27742: the acceptance line « Exercices répertoriés par
    l'inventaire : 5 (>= 3, OK) » is the COUNT of a mechanical inventory that classes
    `regime_r0` / `regime_r1` as exercises, while the issue's Objet asks for « au moins
    trois ». The deliverable carried the three real exercises; the verifier rejected, then
    MAINTAINED the rejection on the builder's correct contest (« le quota de cinq n'est
    donc pas atteint ») and the invocation stopped there. A count is not a quota."""
    p = v.verify_prompt({"title": "t", "body": "b"}, "SRC", "BUILT", {}, "", [], [], [])
    assert "COMPTE de l'inventaire mécanique, pas un quota de N" in p
    assert "ne l'écris jamais « quota non atteint »" in p
    assert ("ne compte jamais comme exercices manquants les cellules que la source "
            "exécute") in p


def test_prompt_scopes_the_verdict_to_the_deliverable():
    """4/4 rejects measured on the pilot grains (16/11) were rejecting on facts the
    verifier cannot observe: chain procedure (claims, MCP, coordinator approval) and
    convention defects PRE-EXISTING in the source. The prompt must fence those out, or
    no honest deliverable can ever pass and the verifier measures nothing."""
    issue = {"title": "t", "body": "b"}
    p = v.verify_prompt(issue, "SRC", "BUILT", {}, "", [], [], [])
    assert "Périmètre" in p
    assert "ne rejette jamais pour ce motif" in p
    assert "déjà présent à l'identique dans la SOURCE" in p
    assert "PAR LE LIVRABLE" in p


def test_prompt_teaches_the_stochastic_parity_convention():
    """Fournée o12 (23/11): the builder doctrine worked (cells computed for real) but
    the critic rejected the Monte-Carlo divergence itself — partials flipping sign at
    the same seed, simulation profits 1859 vs 1993 — demanding value parity that the
    repo's own merged twins (ICT-15h, #27734) declare impossible. The verifier prompt
    must judge PROTOCOL parity for drawn quantities, value parity only for
    deterministic ones, and keep rejecting placeholders. Also: the coord-refs gate
    strips Epic/see/part-of/lane from cells — that removal is harness-imposed, never
    'lost content'."""
    issue = {"title": "t", "body": "b"}
    p = v.verify_prompt(issue, "SRC", "BUILT", {}, "", [], [], [])
    assert "divergence de valeurs STOCHASTIQUES" in p
    assert "parité du PROTOCOLE" in p
    assert "xorshift64*" in p
    assert "n'est PAS un motif de rejet" in p
    assert "indisponible" in p                 # placeholder stays a firm reject
    assert "références de coordination retirées" in p
    assert "jamais comme contenu perdu" in p


def test_prompt_fences_out_pr_stage_repo_artifacts():
    """CoursIA#27440 (23/11): eight verify-rejects round after round on criteria the
    ISSUE body lists but the HARNESS only satisfies at PR stage -- twin_pairs.d
    registration with its first attestation, the twin's CATALOG-STATUS block. The
    reseal runs after the integration commit, i.e. after the verifier's own verdict,
    so no revision can ever clear those findings ("nothing-applied" rounds). The
    prompt must fence those artifacts out like chain procedure, or every port on an
    issue carrying them oscillates to death."""
    issue = {"title": "t", "body": "b"}
    p = v.verify_prompt(issue, "SRC", "BUILT", {}, "", [], [], [])
    assert "artefacts d'intégration du dépôt" in p
    assert "twin_pairs.d/" in p
    assert "CATALOG-STATUS" in p
    assert "APRÈS ton verdict" in p
    # 23/11: the fence named the pair registration but not the two edits
    # nb_coder_integrate also writes at stage PR — the inbound nav edge on the
    # source twin and the folder's README row. Three port grains (28206, 28211,
    # 28213) rejected round after round on "Le lien entrant [Version C#] est
    # absent du carnet Python de référence", i.e. on a criterion the harness
    # satisfies after the verdict; #28225 proves the integration writes it.
    assert "arête de navigation entrante" in p
    assert "Version C#" in p
    assert "README" in p
    assert "satisfait par le harnais" in p


def test_prompt_tells_the_verifier_the_cell_count_is_imposed():
    """roo-extensions #5114 (04/12), CoursIA#30168 (batch, Search-05d-TSP): in creation
    mode the gate `verify_structure_create` imposes the SOURCE's cell count and type
    signature, and a revision can only rewrite an EXISTING cell. The verifier nonetheless
    rejected for « placer l'attestation dans une nouvelle cellule finale distincte » --
    a cell that cannot exist -- and moved the demand between cells 11 and 13 from one
    round to the next. A finding that needs a cell added or removed is unexecutable: the
    prompt must say so where the non-reject reasons live, and name the executable form
    (the attestation in the foot of the existing last cell -- approved on CoursIA#29805,
    PR #30292, zero finding)."""
    issue = {"title": "t", "body": "b"}
    p = v.verify_prompt(issue, "SRC", "BUILT", {}, "", [], [], [])
    scope = p[p.index("## Périmètre — ce qui ne justifie PAS un rejet"):]
    scope = scope[:scope.index("Rends UNIQUEMENT")]
    assert "nombre et le type des cellules sont IMPOSÉS" in scope
    assert "`verify_structure_create`" in scope
    assert "cellule EN PLUS ou EN MOINS" in scope and "inexécutable" in scope
    assert "EXIGENCE DE CONTENU" in scope and "jamais comme une cellule à créer" in scope
    assert "CoursIA#29805" in scope and "CoursIA#30168" in scope


def test_the_spec_twin_prompt_says_its_plan_imposes_the_cells():
    """Same rule for a creation from a spec: the plan fixes the cells, so a finding that
    needs one more is unexecutable there too."""
    p = v.verify_prompt({"title": "t", "body": "b"}, "SRC", "BUILT", {}, "", [], [], [],
                        mode="spec")
    assert "IMPOSÉS par le plan" in p and "cellule EN PLUS ou EN MOINS est inexécutable" in p


def test_the_prompt_names_the_operator_as_the_author_of_an_operator_round():
    """#5114 ask 2: on an operator resume the previous round's answer is the OPERATOR's,
    not the builder's. Left unnamed, the verifier read the operator's `contested` as the
    producer pleading again -- and its word carries a measured constraint the producer
    does not have (the real gate refused the cell the verifier demanded)."""
    issue = {"title": "t", "body": "b"}
    prior = {"round": "operator", "findings": [], "addressed": [],
             "contested": [{"cell": 11, "why": "le gate impose le nombre de cellules"}]}
    p = v.verify_prompt(issue, "SRC", "BUILT", {}, "", [], [], [], prior=prior)
    assert "réponse de l'OPÉRATEUR de la lane" in p
    assert "ce que l'OPÉRATEUR de la lane affirme" in p
    assert "Cette réponse vient de l'OPÉRATEUR, pas du producteur" in p
    assert "faits mécaniques" in p
    # a builder round keeps its own author, and never the operator's sentence
    b = v.verify_prompt(issue, "SRC", "BUILT", {}, "", [], [], [],
                        prior=prior | {"round": 1})
    assert "réponse du producteur" in b and "OPÉRATEUR" not in b


def test_prompt_does_not_demand_a_solved_exercise_and_judges_parity_against_the_twin():
    """CoursIA#28208 (23/11): the verifier rejected EIGHT revision rounds on a single
    major -- « la bisection sur les verdicts mesurés ne localise pas le mur w=l à
    ±0,01 ». Measured on the source: no executed bisection exists. Cell 18 is a
    five-row table of measured regimes, and cell 25 is « Exercice 3 -- bisection sur
    w » with `mur_exo3 = None  # TODO etudiant` printing « Exercice a completer ».
    The verifier was therefore demanding the resolution of a student exercise, and it
    compared a MEASURED finite-horizon detector threshold to the ANALYTIC wall. Both
    shapes are unsatisfiable by construction, so the prompt must fence them out."""
    issue = {"title": "t", "body": "b"}
    p = v.verify_prompt(issue, "SRC", "BUILT", {}, "", [], [], [])
    assert "exercice que la SOURCE laisse en TODO" in p
    assert "TODO etudiant" in p
    assert "stub compilable est le port" in p
    assert "ne demande pas " in p and "de résoudre l'exercice" in p
    assert "MESURÉE" in p and "seuil théorique" in p
    assert "Juge la parité contre le jumeau" in p


def test_prompt_does_not_invent_a_no_hints_exercise_criterion():
    """CoursIA#28208 (23/11), third rejection round: with the two fences above in place,
    the verifier rejected again on a phrase it fabricated itself -- the acceptance
    criteria demanded the port of a notebook « sans solution ni indice », a formula
    absent from the issue, from the conventions and from the source. The source's
    exercise cells carry step-by-step guidance comments and `indice :` lines, which
    the conventions explicitly allow (only the SOLVED result is banned), so demanding
    their removal makes a faithful port impossible and the grain oscillates. The prompt
    must name the fabricated criterion and what a faithful stub keeps."""
    issue = {"title": "t", "body": "b"}
    p = v.verify_prompt(issue, "SRC", "BUILT", {}, "", [], [], [])
    assert "commentaires de guidage" in p
    assert "reste le port FIDÈLE" in p
    assert "solution ou le " in p and "résultat révélé" in p
    assert "sans solution ni indice" in p
    assert "N'invente pas un critère plus strict" in p


# ------------------------------------------------- call errors reach the trace (21/11)


def _run_main(monkeypatch, tmp_path, envs):
    """Run v.main() with the GitHub fetch and the sk-agent call faked; `envs` are the
    successive envelopes call_verifier returns. Returns (rc, trace dict)."""
    src = _nb(tmp_path, [_code([_stream("a\n")])], "src.ipynb")
    built = _nb(tmp_path, [_code([_stream("b\n")])], "built.ipynb")
    monkeypatch.setattr(v.nbcd, "app_token", lambda _p: None)
    monkeypatch.setattr(v.nbcd, "fetch_issue",
                        lambda *a, **k: {"title": "t", "body": "b", "comments": ""})
    calls = iter(envs)

    async def fake_call(args, prompt):
        return next(calls), 1.0

    monkeypatch.setattr(v, "call_verifier", fake_call)
    out = tmp_path / "out"
    monkeypatch.setattr(sys, "argv", ["nb_coder_verify.py", "--issue", "7", "--source-nb",
                                      str(src), "--built-nb", str(built), "--out-dir",
                                      str(out)])
    rc = v.main()
    return rc, json.loads((out / "verify-7.json").read_text(encoding="utf-8"))


def test_call_error_names_the_verdict_and_is_kept(monkeypatch, tmp_path):
    """21/11 MGS-25: the critic call died at 610 s with no response and the trace said
    only `error:unparsable` -- sk-agent's error text was dropped. A failed call must
    name itself in the verdict and keep its error, never pass for an unreadable answer."""
    err = "call_agent: APITimeoutError('Request timed out.')"
    rc, t = _run_main(monkeypatch, tmp_path, [{"error": err}])
    assert rc == 2
    assert t["verdict"].startswith("error:call-failed: ") and "APITimeoutError" in t["verdict"]
    assert t["call_error"] == err
    assert "verify_retry" not in t, "an error envelope is not the cloud-empty case"


def test_cloud_empty_keeps_unparsable_after_its_retry(monkeypatch, tmp_path):
    """A 200 with zero content and no error is still the 18/11 cloud-empty case: one
    retry, then error:unparsable, with no invented call_error."""
    rc, t = _run_main(monkeypatch, tmp_path, [{"response": ""}, {"response": ""}])
    assert rc == 2 and t["verdict"] == "error:unparsable"
    assert t["verify_retry"] == "empty-response" and "call_error" not in t


def test_answer_without_verdict_stays_unparsable(monkeypatch, tmp_path):
    """Text came back but carries no verdict: that is unparsable, not a call failure."""
    rc, t = _run_main(monkeypatch, tmp_path, [{"response": "no json here"}])
    assert rc == 2 and t["verdict"] == "error:unparsable" and "call_error" not in t


# ------------------------------------------------- budget-cut answer gets one retry (21/11)

def _run_main_prompts(monkeypatch, tmp_path, envs):
    """Like _run_main, but also returns the prompts each call received."""
    prompts = []
    calls = iter(envs)

    async def fake_call(args, prompt):
        prompts.append(prompt)
        return next(calls), 1.0

    src = _nb(tmp_path, [_code([_stream("a\n")])], "src.ipynb")
    built = _nb(tmp_path, [_code([_stream("b\n")])], "built.ipynb")
    monkeypatch.setattr(v.nbcd, "app_token", lambda _p: None)
    monkeypatch.setattr(v.nbcd, "fetch_issue",
                        lambda *a, **k: {"title": "t", "body": "b", "comments": ""})
    monkeypatch.setattr(v, "call_verifier", fake_call)
    out = tmp_path / "out"
    monkeypatch.setattr(sys, "argv", ["nb_coder_verify.py", "--issue", "7", "--source-nb",
                                      str(src), "--built-nb", str(built), "--out-dir",
                                      str(out)])
    rc = v.main()
    return rc, json.loads((out / "verify-7.json").read_text(encoding="utf-8")), prompts


_CUT = {"response": '```json\n{"verdict": "reject", "findings": [{"cell": 9, "detail": "Sor',
        "usage": {"prompt_tokens": 28795, "completion_tokens": 32768}}


def test_budget_cut_answer_is_retried_with_the_short_note(monkeypatch, tmp_path):
    """21/11 CoursIA#27848: completion_tokens == 32 768 and the JSON stops mid-findings.
    One retry with the truncation note; a retry that answers is the verdict."""
    ok = {"response": '```json\n{"verdict": "approve", "findings": []}\n```',
          "usage": {"prompt_tokens": 28795, "completion_tokens": 9000}}
    rc, t, prompts = _run_main_prompts(monkeypatch, tmp_path, [_CUT, ok])
    assert rc == 0 and t["verdict"] == "approve"
    assert t["verify_retry"] == "truncated"
    assert len(prompts) == 2 and prompts[1].endswith(v.TRUNCATED_NOTE)
    assert v.TRUNCATED_NOTE not in prompts[0]


def test_budget_cut_twice_names_the_verdict(monkeypatch, tmp_path):
    rc, t, prompts = _run_main_prompts(monkeypatch, tmp_path, [_CUT, _CUT])
    assert rc == 2 and t["verdict"] == "error:truncated" and len(prompts) == 2


def test_full_budget_with_a_readable_verdict_is_not_retried(monkeypatch, tmp_path):
    """Reaching the budget is not a defect when the verdict came through whole."""
    full = {"response": '```json\n{"verdict": "reject", "findings": []}\n```',
            "usage": {"prompt_tokens": 1, "completion_tokens": 32768}}
    rc, t, prompts = _run_main_prompts(monkeypatch, tmp_path, [full])
    assert rc == 1 and t["verdict"] == "reject" and "verify_retry" not in t
    assert len(prompts) == 1


def test_unparsable_under_budget_is_not_a_truncation(monkeypatch, tmp_path):
    """No usage, or usage below the budget: unreadable text stays error:unparsable."""
    short = {"response": "no json here", "usage": {"completion_tokens": 120}}
    rc, t, prompts = _run_main_prompts(monkeypatch, tmp_path, [short])
    assert rc == 2 and t["verdict"] == "error:unparsable" and len(prompts) == 1


# ------------------------------------- sk-agent's "empty model response" error (22/11)

_EMPTY_ERR = "empty model response — agent.invoke produced no output"


def test_empty_model_response_error_at_budget_is_retried_short(monkeypatch, tmp_path):
    """22/11 CoursIA#27893: sk-agent returns the empty answer as an ERROR envelope with
    completion_tokens at the budget (the critic thought until the cap). One retry with
    the truncation note; an answer on the retry is the verdict."""
    cut = {"error": _EMPTY_ERR, "usage": {"prompt_tokens": 48097, "completion_tokens": 32768}}
    ok = {"response": '```json\n{"verdict": "approve", "findings": []}\n```',
          "usage": {"prompt_tokens": 48097, "completion_tokens": 7000}}
    rc, t, prompts = _run_main_prompts(monkeypatch, tmp_path, [cut, ok])
    assert rc == 0 and t["verdict"] == "approve"
    assert t["verify_retry"] == "truncated"
    assert len(prompts) == 2 and prompts[1].endswith(v.TRUNCATED_NOTE)


def test_empty_model_response_error_without_usage_gets_the_empty_note(monkeypatch, tmp_path):
    """#27780/#27781: same error, zero usage -- the cloud-empty case, RETRY_NOTE."""
    empty = {"error": _EMPTY_ERR, "usage": {"prompt_tokens": 0, "completion_tokens": 0}}
    ok = {"response": '```json\n{"verdict": "reject", "findings": []}\n```'}
    rc, t, prompts = _run_main_prompts(monkeypatch, tmp_path, [empty, ok])
    assert rc == 1 and t["verdict"] == "reject"
    assert t["verify_retry"] == "empty-response"
    assert prompts[1].endswith(v.nbcd.RETRY_NOTE)


def test_empty_model_response_twice_still_names_the_call_failure(monkeypatch, tmp_path):
    empty = {"error": _EMPTY_ERR}
    rc, t, prompts = _run_main_prompts(monkeypatch, tmp_path, [empty, empty])
    assert rc == 2 and len(prompts) == 2
    assert t["verdict"].startswith("error:call-failed: empty model response")


# ------------------------------------------- the verifier sees what it judges (ms#1974)


def _old_build_view(nb_path: Path, max_chars: int = 120_000) -> str:
    """build_view as it was before ms#1974, verbatim: the `cited`-less path must stay it."""
    nb = json.loads(nb_path.read_text(encoding="utf-8"))
    cells = nb.get("cells", [])
    parts, used, shown = [], 0, 0
    for i, cell in enumerate(cells):
        block = f"=== cellule {i} | {cell.get('cell_type')} ===\n{v.nbcd._text(cell.get('source'))}"
        if used + len(block) > max_chars and shown:
            break
        parts.append(block)
        used += len(block)
        shown += 1
    head = f"[Vue : {len(cells)} cellules au total ; {shown} affichées en entier.]"
    if shown < len(cells):
        rest = [f"ATTENTION — vue TRONQUÉE : les cellules {shown}..{len(cells) - 1} ne sont pas "
                "affichées ; le carnet CONTINUE après la dernière cellule montrée "
                "(ce n'est pas le pied de carnet). Index du reste :"]
        for j in range(shown, len(cells)):
            first = next((ln.strip() for ln in v.nbcd._text(cells[j].get("source")).splitlines()
                          if ln.strip()), "")
            rest.append(f"- {j} | {cells[j].get('cell_type')} | {first[:120]}")
        rest.append("Si ton plan touche une cellule non affichée, dis-le explicitement et "
                    "n'invente pas son contenu.")
        parts.append("\n".join(rest))
    return head + "\n\n" + "\n\n".join(parts)


def _sized_nb(tmp_path, name, n, size):
    """n code cells, cell i's source = `# cellule-i` + filler up to `size` characters."""
    cells = [_code([], source=(f"# cellule-{i}\n" + "x" * size)[:size]) for i in range(n)]
    return _nb(tmp_path, cells, name)


@pytest.mark.parametrize("n,size,cap", [(10, 100, 350), (10, 100, 10**6), (3, 500, 100), (0, 1, 50)])
def test_build_view_without_cited_is_the_old_view_byte_for_byte(tmp_path, n, size, cap):
    p = _sized_nb(tmp_path, f"n{n}.ipynb", n, size)
    assert v.nbcd.build_view(p, cap) == _old_build_view(p, cap)
    for nothing in ((), [], None, [True], [-1], [n + 5], ["x"]):
        assert v.nbcd.build_view(p, cap, cited=nothing) == _old_build_view(p, cap)


def test_cited_cells_come_first_whole_and_the_hidden_ones_are_named(tmp_path):
    """The #28944 shape: the cell the spec pins sits past the cut. Named, it is shown whole
    and first; the rest fills the budget in notebook order; what is left is indexed."""
    p = _sized_nb(tmp_path, "c.ipynb", 10, 100)
    plain = v.nbcd.build_view(p, 400)     # a block = 25-char header + 100: three fit in 400
    assert "# cellule-8" not in plain.split("Index du reste")[0]       # the old blind spot
    view = v.nbcd.build_view(p, 400, cited=[8, 8, "8"])
    head, body = view.split("\n\n", 1)
    assert head.startswith("[Vue : 10 cellules au total ; 3 affichées en entier.]")
    assert "(8) sont affichées EN TÊTE et EN ENTIER" in head
    order = [body.index(f"=== cellule {i} |") for i in (8, 0, 1)]
    assert order == sorted(order), "the cited cell leads, then notebook order"
    assert ("x" * 80) in body.split("=== cellule 0 |")[0], "the cited cell is whole"
    assert "=== cellule 2 |" not in body
    assert "2 cellule(s)" not in body and "7 cellule(s) non affichée(s) (2, 3, 4, 5, 6, 7, 9)" in body
    assert "- 9 | code | # cellule-9" in body


def test_a_cited_cell_larger_than_the_budget_is_still_whole(tmp_path):
    p = _sized_nb(tmp_path, "big.ipynb", 3, 500)
    view = v.nbcd.build_view(p, 100, cited=[2])
    assert ("x" * 450) in view and "; 1 affichées en entier.]" in view
    assert "2 cellule(s) non affichée(s) (0, 1)" in view


def test_prior_cited_cells_reads_findings_and_the_builders_answers():
    prior = {"findings": [{"cell": 62}], "addressed": [{"cell": 64}, {"cell": 62}],
             "contested": [{"cell": "69"}, {"cell": None}, "junk"]}
    assert v.prior_cited_cells(prior) == [62, 64, 69]
    assert v.prior_cited_cells(None) == [] and v.prior_cited_cells({"findings": "x"}) == []


def test_the_deliverable_gets_its_own_budget_and_the_source_keeps_120k(tmp_path):
    """CoursIA#29181 (29/11): 73 cells, 144 825 characters whole, cut at 55 by the shared
    120 000 cap — the verifier wrote « Le contenu de la cellule 69 n'est pas affiché ».
    The judged side is now whole up to VERIFY_BUILT_VIEW_CAP; the source view is unchanged."""
    src = _sized_nb(tmp_path, "src.ipynb", 73, 2_000)
    built = _sized_nb(tmp_path, "built.ipynb", 73, 2_000)
    assert "; 73 affichées en entier.]" not in v.nbcd.build_view(built)
    sv, bv = v.verifier_views(src, built, None)
    assert sv == _old_build_view(src)
    assert bv.startswith("[Vue : 73 cellules au total ; 73 affichées en entier.]")
    assert v.VERIFY_BUILT_VIEW_CAP > 150_000
    # under 120 000 characters and no prior round: exactly the old views on both sides
    s2, b2 = _sized_nb(tmp_path, "s2.ipynb", 5, 100), _sized_nb(tmp_path, "b2.ipynb", 5, 100)
    assert v.verifier_views(s2, b2, None) == (_old_build_view(s2), _old_build_view(b2))


def test_main_hands_the_prior_rounds_cells_first_and_records_the_views(monkeypatch, tmp_path):
    prompts = []

    async def fake_call(args, prompt):
        prompts.append(prompt)
        return {"response": '```json\n{"verdict": "approve", "findings": []}\n```'}, 1.0

    src = _sized_nb(tmp_path, "src.ipynb", 4, 50)
    built = _sized_nb(tmp_path, "built.ipynb", 4, 50)
    prior = tmp_path / "prior-7.json"
    prior.write_text(json.dumps({"round": 1, "findings": [{"cell": 3, "detail": "d"}],
                                 "addressed": [], "contested": []}), encoding="utf-8")
    monkeypatch.setattr(v.nbcd, "app_token", lambda _p: None)
    monkeypatch.setattr(v.nbcd, "fetch_issue",
                        lambda *a, **k: {"title": "t", "body": "b", "comments": ""})
    monkeypatch.setattr(v, "call_verifier", fake_call)
    out = tmp_path / "out"
    monkeypatch.setattr(sys, "argv", ["nb_coder_verify.py", "--issue", "7", "--source-nb",
                                      str(src), "--built-nb", str(built), "--out-dir",
                                      str(out), "--prior", str(prior)])
    assert v.main() == 0
    t = json.loads((out / "verify-7.json").read_text(encoding="utf-8"))
    assert t["views"]["cited"] == [3]
    assert t["views"]["built"] == "[Vue : 4 cellules au total ; 4 affichées en entier.]"
    p = prompts[0]
    livrable = p[p.index("## LIVRABLE"):]
    assert livrable.index("=== cellule 3 |") < livrable.index("=== cellule 0 |")


_TOL_SPEC = """## Objet
Porter le carnet.

## Tolérances (une par cellule numérique)
| Cellule (source) | Grandeur comparée | Tolérance | Comparé à |
|---|---|---|---|
| **31**, 33 | Assigns | exacte | sortie Python cellule 31 |
| 38 | Backtracks | exacte | sortie Python cellule 38 |
| 36 | Succès | exacte | sortie Python cellule 36 |
| 99 | hors carnet | exacte | sortie Python |

## Suite
| Cellule 7 | ne fait pas partie de la table | x | y |
"""


def test_issue_tolerance_cells_reads_the_spec_table_and_fails_safe():
    """ms#1974 point 1: the cells the spec asks the grain to prove, sorted, deduplicated."""
    assert v.issue_tolerance_cells({"body": _TOL_SPEC}) == [31, 33, 36, 38, 99]
    for nothing in (None, {}, {"body": None}, {"body": ""}, {"body": "pas de table"}):
        assert v.issue_tolerance_cells(nothing) == []


def test_issue_tolerance_cells_never_crashes_on_a_parser_error(monkeypatch):
    class Boom:
        @staticmethod
        def parse_spec_tolerance_rows(_body):
            raise ValueError("malformed")
    monkeypatch.setattr(v.nbcd, "_load_integrate_module", lambda: Boom)
    assert v.issue_tolerance_cells({"body": _TOL_SPEC}) == []


def test_verifier_lead_puts_the_prior_round_first_then_the_tolerance_cells():
    prior = {"findings": [{"cell": 38}, {"cell": 5}]}
    lead, note = v.verifier_lead(prior, {"body": _TOL_SPEC})
    assert lead == [5, 38, 31, 33, 36, 99], "prior round first, union without duplicates"
    assert "rond précédent" in note and "Tolérances" in note
    lead, note = v.verifier_lead(None, {"body": _TOL_SPEC})
    assert lead == [31, 33, 36, 38, 99] and note == "nommées par la table Tolérances de la spec"
    assert v.verifier_lead(prior, None) == ([5, 38], None), "no table: the old header"
    assert v.verifier_lead(None, None) == ([], None)


def test_the_spec_tolerance_cells_lead_both_views_whole_past_the_budget(tmp_path):
    """CoursIA#28944: cells 36 and 38 (exact comparisons) sat in the range a capped view
    indexed without showing. Named by the table, they now come first and whole on both sides,
    and the header says why."""
    src = _sized_nb(tmp_path, "src.ipynb", 46, 4_000)
    built = _sized_nb(tmp_path, "built.ipynb", 46, 6_000)   # 276 000 chars: past 200 000
    plain = v.nbcd.build_view(built, max_chars=v.VERIFY_BUILT_VIEW_CAP)
    assert "# cellule-38" not in plain.split("Index du reste")[0], "the measured blind spot"
    sv, bv = v.verifier_views(src, built, None, {"body": _TOL_SPEC})
    for view, size in ((sv, 4_000), (bv, 6_000)):
        head, body = view.split("\n\n", 1)
        assert "nommées par la table Tolérances de la spec (31, 33, 36, 38)" in head
        order = [body.index(f"=== cellule {i} |") for i in (31, 33, 36, 38, 0)]
        assert order == sorted(order), "tolerance cells lead, then notebook order"
        block38 = body.split("=== cellule 38 |", 1)[1].split("=== cellule", 1)[0]
        assert ("x" * (size - 20)) in block38, "the tolerance cell is whole"


def test_without_a_table_or_a_prior_round_the_views_are_the_old_ones(tmp_path):
    s, b = _sized_nb(tmp_path, "s.ipynb", 5, 100), _sized_nb(tmp_path, "b.ipynb", 5, 100)
    old = (_old_build_view(s), _old_build_view(b))
    assert v.verifier_views(s, b, None) == old
    assert v.verifier_views(s, b, None, {"body": "## Objet\nrien"}) == old
    assert v.verifier_views(s, b, None, None) == old


def test_main_records_the_tolerance_cells_and_leads_with_them(monkeypatch, tmp_path):
    prompts = []

    async def fake_call(args, prompt):
        prompts.append(prompt)
        return {"response": '```json\n{"verdict": "approve", "findings": []}\n```'}, 1.0

    spec = "## Tolérances\n| Cellule (source) | G | T | C |\n|---|---|---|---|\n| 3 | x | exacte | y |\n"
    src = _sized_nb(tmp_path, "src.ipynb", 4, 50)
    built = _sized_nb(tmp_path, "built.ipynb", 4, 50)
    monkeypatch.setattr(v.nbcd, "app_token", lambda _p: None)
    monkeypatch.setattr(v.nbcd, "fetch_issue",
                        lambda *a, **k: {"title": "t", "body": spec, "comments": ""})
    monkeypatch.setattr(v, "call_verifier", fake_call)
    out = tmp_path / "out"
    monkeypatch.setattr(sys, "argv", ["nb_coder_verify.py", "--issue", "8", "--source-nb",
                                      str(src), "--built-nb", str(built), "--out-dir",
                                      str(out)])
    assert v.main() == 0
    t = json.loads((out / "verify-8.json").read_text(encoding="utf-8"))
    assert t["views"]["tolerance_cells"] == [3] and t["views"]["cited"] == []
    livrable = prompts[0][prompts[0].index("## LIVRABLE"):]
    assert livrable.index("=== cellule 3 |") < livrable.index("=== cellule 0 |")


# ------------------------------- a CITED fingerprint was in the prompt (vllm#452, vllm#447)


def test_a_cited_fingerprint_absent_from_the_prompt_is_flagged():
    """Measured 16/11: the verifier cited `b9ce2ddb`/`f6794a99` while the prompt held
    `d2af8bec`/`2a3c17cf`. The finding was right, the evidence invented — and an invented
    citation decides a reader who does not redo the computation."""
    prompt = ("## Annexe\nSOURCE : [{\"cell\": 2, \"sha\": \"d2af8bec\"}]\n"
              "LIVRABLE : [{\"cell\": 2, \"sha\": \"2a3c17cf\"}]\n")
    ans = {"verdict": "reject", "findings": [
        {"cell": 2, "detail": "empreinte source d2af8bec contre livrable 2a3c17cf"},
        {"cell": 2, "detail": "empreinte source b9ce2ddb contre livrable f6794a99"},
    ]}
    chk = v.citation_check(ans, prompt)
    assert chk["unknown"] == ["b9ce2ddb", "f6794a99"]
    assert chk["status"] == "suspected-fabrication"
    assert chk["cited"] == 4
    assert "fabricated_citations" not in ans["findings"][0]      # the real citation is clean
    assert ans["findings"][1]["fabricated_citations"] == ["b9ce2ddb", "f6794a99"]


def test_the_citation_guard_does_not_change_the_verdict():
    """A fabricated citation on a real divergence must not launder itself into a pass,
    and a clean citation must not be promoted to a reject: the model's judgement stands,
    the harness records the doubt beside it."""
    prompt = "sha d2af8bec"
    ans = {"verdict": "reject", "findings": [{"cell": 1, "detail": "sha 00000000"}]}
    v.citation_check(ans, prompt)
    assert ans["verdict"] == "reject"
    assert v.citation_check({"verdict": "approve", "findings": []}, prompt)["status"] == "clean"


def _reject(detail: str) -> dict:
    """A well-formed reject envelope whose only finding says `detail`."""
    body = json.dumps({"verdict": "reject",
                       "findings": [{"cell": 0, "severity": "major", "detail": detail}]})
    return {"response": f"```json\n{body}\n```"}


# _run_main's SOURCE cell displays `a\n`: this is the digest its annex carries.
_REAL = hashlib.sha1(b"a\n").hexdigest()[:8]
_INVENTED = "b9ce2ddb"          # absent from every text _run_main builds a prompt from


def test_main_records_the_doubt_beside_the_verdict_and_keeps_the_answer(monkeypatch, tmp_path,
                                                                        capsys):
    """The doubt is in the trace and in the printed summary; the verdict is the model's.
    The STORED answer is the model's too: the driver copies `findings` out of this trace
    and hands them back to both models at the next round, so a harness mark on a finding
    would be read by them. `marked` keeps the tie an operator needs: which cell, which token."""
    detail = f"source {_REAL} contre livrable {_INVENTED}"
    rc, t = _run_main(monkeypatch, tmp_path, [_reject(detail)])
    assert rc == 1 and t["verdict"] == "reject"
    assert t["citation_check"] == {"cited": 2, "unknown": [_INVENTED],
                                   "status": "suspected-fabrication",
                                   "marked": [{"cell": 0, "fabricated_citations": [_INVENTED]}]}
    assert t["answer"]["findings"] == [{"cell": 0, "severity": "major", "detail": detail}]
    assert json.loads(capsys.readouterr().out)["citation_check"] == t["citation_check"]


def test_a_clean_citation_is_recorded_clean(monkeypatch, tmp_path):
    rc, t = _run_main(monkeypatch, tmp_path, [_reject(f"source {_REAL} contre livrable autre")])
    assert rc == 1 and t["verdict"] == "reject"
    assert t["citation_check"] == {"cited": 1, "unknown": [], "status": "clean", "marked": []}


def test_the_guard_judges_against_the_prompt_the_retry_received(monkeypatch, tmp_path):
    """The retry's prompt is the first one plus a note: a token that lives in the note was
    received, so citing it is not an invention."""
    monkeypatch.setattr(v, "TRUNCATED_NOTE", v.TRUNCATED_NOTE + " Référence : abcdef01.")
    rc, t, prompts = _run_main_prompts(monkeypatch, tmp_path, [_CUT, _reject("voir abcdef01")])
    assert rc == 1 and t["verdict"] == "reject" and t["verify_retry"] == "truncated"
    assert len(prompts) == 2 and prompts[1].endswith(v.TRUNCATED_NOTE)
    assert t["citation_check"] == {"cited": 1, "unknown": [], "status": "clean", "marked": []}


def test_an_answer_the_guard_cannot_read_never_loses_its_verdict(monkeypatch, tmp_path):
    """`findings` of a shape the guard cannot walk: the verdict is the one the model earned,
    exactly as without the guard, and the record names the instrument -- never `clean`."""
    bad = {"response": '```json\n{"verdict": "reject", "findings": 5}\n```'}
    rc, t = _run_main(monkeypatch, tmp_path, [bad])
    assert rc == 1 and t["verdict"] == "reject"
    assert t["citation_check"]["status"] == "instrument-error"
    assert "TypeError" in t["citation_check"]["error"]


@pytest.mark.parametrize("findings, unreadable", [
    (["sha b9ce2ddb"], "findings[0] is str, not an object"),
    ("b9ce2ddb", "findings is str, not a list"),
    ([{"cell": 3, "detail": ["b9ce2ddb"]}], "findings[0].detail is list, not a string"),
])
def test_a_finding_the_guard_cannot_read_is_never_clean(monkeypatch, tmp_path, findings,
                                                        unreadable):
    """ms#2055 review (02/12): three shapes the guard could not read and skipped with a
    silent `continue`, so the record read `clean` — the same record as "every cited
    fingerprint was found in the prompt". Each is now an instrument error that names the
    place it stopped; the verdict and the stored answer stay the model's."""
    body = json.dumps({"verdict": "reject", "findings": findings})
    rc, t = _run_main(monkeypatch, tmp_path, [{"response": f"```json\n{body}\n```"}])
    assert rc == 1 and t["verdict"] == "reject"
    assert t["citation_check"]["status"] == "instrument-error"
    assert t["citation_check"]["error"] == f"TypeError: {unreadable}"
    assert t["answer"]["findings"] == findings


def test_non_list_findings_are_unreadable():
    """Falsy values are not an empty findings list and must not silently read clean."""
    for other in (None, 0, "", False, {}, {"findings": 1}):
        with pytest.raises(TypeError):
            v.citation_check({"verdict": "approve", "findings": other}, "sha d2af8bec")


def test_an_unparsable_answer_carries_no_citation_record(monkeypatch, tmp_path):
    """No JSON object, nothing to read a citation from: no record, and the verdict is the
    one the unparsable path always wrote."""
    rc, t = _run_main(monkeypatch, tmp_path, [{"response": "no json here"}])
    assert rc == 2 and t["verdict"] == "error:unparsable" and "citation_check" not in t


# ---- 29/12, CoursIA#35257, ICT-08b: the critic asked Rust to print matplotlib's name for its picture

def _picture(text, mime="image/png"):
    return _code([{"output_type": "display_data", "data": {"text/plain": text, mime: "QUJDRA=="}}])


def test_the_text_that_only_names_a_picture_is_in_no_view(tmp_path):
    fig = "<Figure size 1210x396 with 2 Axes>"
    for view in (v.cell_output_text, v.nbcd._outputs_text):
        assert fig not in view(_picture(fig)) and fig not in view(_picture([fig, "\n"]))
        assert "r = 0.98" in view(_picture("r = 0.98"))
        assert fig in view(_code([_stream(fig + "\n")]))          # printed by the port: seen, and judged
        assert fig in view(_code([{"output_type": "execute_result", "data": {"text/plain": fig}}]))
    assert "[image/png" in v.cell_output_text(_picture(fig))       # the picture itself stays declared
    diffs = v.cell_diffs(_nb(tmp_path, [_picture(fig)], "s.ipynb"), _nb(tmp_path, [_code([])], "b.ipynb"))
    assert len(diffs) == 1 and "Figure size" not in diffs[0]["src_text"]
