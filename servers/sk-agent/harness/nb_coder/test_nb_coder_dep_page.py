#!/usr/bin/env python3
# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Authored here (19/12/2026, ":dep page kit", lane myia-ai-01:vllm) — no
# jsboige/vllm original. Offline pins of nb_coder_dep_page.py: no cargo, no
# kernel, no network; every process call is a fake, except one run of the test
# interpreter standing in for the reference binary. This tree is the source of
# truth.
# Harness base is the vllm re-copy @ 7a09e1caec22441d9402ab25a222206c8905bfe1.
# -----------------------------------------------------------------------------
"""Offline pins for the ``:dep`` page kit (nb_coder_dep_page.py).

No cargo, no kernel, no network: ``build`` and ``run_reference`` get a fake runner that
answers the host probe, the ``--version`` calls, ``cargo build`` and the runs of the
"binary"; one test runs the test interpreter itself as the reference. The pins follow the
kit's contract: an exact ``:dep`` requirement or a refusal; the head and the manifest
agreeing on the same numbers; the frames compared byte for byte, the missing, duplicated,
out-of-order and unknown ones reported; a difference anywhere is a FAIL — never a silent
PASS — and an instrument error is never a verdict.
"""
import hashlib
import importlib.util
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("nb_coder_dep_page", HERE / "nb_coder_dep_page.py")
K = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(K)

PIN = {"oxigraph": {"version": "0.5.14", "default_features": False, "features": []},
       "oxrdf": {"version": "0.3.6"}}
KERNEL = {"argv": ["evcxr_jupyter", "--control_file", "{connection_file}"],
          "display_name": "Rust", "language": "rust",
          "env": {"PATH": "C:\\cargo\\bin;${PATH}",
                  "RUSTUP_TOOLCHAIN": "stable-x86_64-pc-windows-gnullvm",
                  "Z3_LIBRARY_PATH_OVERRIDE": "C:/z3/bin", "CXXSTDLIB": ""}}


# ---- the :dep head block and the manifest ---------------------------------------------

def test_the_head_block_carries_exact_requirements():
    assert K.render_dep_head(PIN) == (
        ':dep oxigraph = { version = "=0.5.14", default-features = false }\n'
        ':dep oxrdf = "=0.3.6"\n')


@pytest.mark.parametrize("options, line", [
    ({}, ':dep x = "=1.2.3"'),
    ({"version": "1.2.3"}, ':dep x = "=1.2.3"'),
    ({"version": "=1.2.3"}, ':dep x = "=1.2.3"'),
    ({"default_features": True}, ':dep x = "=1.2.3"'),
    ({"default_features": False}, ':dep x = { version = "=1.2.3", default-features = false }'),
    ({"features": ["io"]}, ':dep x = { version = "=1.2.3", features = ["io"] }'),
    ({"default_features": False, "features": ("a", "b")},
     ':dep x = { version = "=1.2.3", default-features = false, features = ["a", "b"] }'),
])
def test_the_form_of_a_line_follows_its_options(options, line):
    assert K.render_dep_head({"x": {"version": "1.2.3", **options}}) == line + "\n"


def test_a_prerelease_suffix_stays_an_exact_version():
    assert K.render_dep_head({"reasonable": {"version": "0.5.0-alpha.2"}}) == \
        ':dep reasonable = "=0.5.0-alpha.2"\n'


@pytest.mark.parametrize("version", ["^0.5", "0.5", "*", ">=1.0", "~1.2", "1", "=0.5", "=1.2.*",
                                     "", "latest", "0.5.14-beta..1", 3, None])
def test_a_requirement_that_can_resolve_again_is_refused(version):
    with pytest.raises(K.PinError, match="not an exact version"):
        K.render_dep_head({"oxigraph": {"version": version}})


@pytest.mark.parametrize("pins, message", [
    ({}, "non-empty"),
    ({"oxigraph": {}}, "no version"),
    ({"oxigraph": {"version": "0.5.14", "git": "https://example.invalid/x"}},
     "unknown option"),
    ({"oxigraph": {"version": "0.5.14", "default_features": "no"}}, "default_features"),
    ({"oxigraph": {"version": "0.5.14", "features": "io"}}, "features"),
    ({"oxigraph": {"version": "0.5.14", "features": ['a"b']}}, "feature name"),
    ({"oxi graph": {"version": "0.5.14"}}, "crate name"),
])
def test_a_pin_outside_a_registry_pin_is_refused(pins, message):
    with pytest.raises(K.PinError, match=message):
        K.render_dep_head(pins)


def test_every_head_line_follows_the_harness_dep_grammar():
    pins = {**PIN, "serde": {"version": "1.0.219", "features": ["derive"]}}
    text = K.render_dep_head(pins)
    assert [m.group(1) for m in K.DEP_LINE_RE.finditer(text)] == list(pins)
    assert K.dep_specs(text) == {
        "oxigraph": {"req": "=0.5.14", "features": [], "default_features": False, "extra": []},
        "oxrdf": {"req": "=0.3.6", "features": [], "default_features": True, "extra": []},
        "serde": {"req": "=1.0.219", "features": ["derive"], "default_features": True, "extra": []}}
    assert K.cargo_toml_deps(pins) == (
        "[dependencies]\n"
        'oxigraph = { version = "=0.5.14", default-features = false }\n'
        'oxrdf = "=0.3.6"\n'
        'serde = { version = "=1.0.219", features = ["derive"] }\n')


@pytest.mark.parametrize("pins", [
    {"oxigraph": {"version": "0.5.14", "default_features": False, "features": []}},
    {"oxrdf": {"version": "0.3.6"}},
    {"serde": {"version": "1.0.219", "features": ["derive"]}},
    {"rand": {"version": "0.10.0", "default_features": False, "features": ["std", "small_rng"]}},
])
def test_the_head_and_the_manifest_block_of_the_same_pins_agree(pins):
    assert K.head_matches_manifest(K.render_dep_head(pins), K.cargo_toml_deps(pins))


HEAD = K.render_dep_head(PIN)
MANIFEST = K.cargo_toml_deps(PIN)
H2 = ':dep serde = { version = "=1.0.219", features = ["derive"] }\n'
M2 = '[dependencies]\nserde = { version = "=1.0.219", features = ["derive"] }\n'


@pytest.mark.parametrize("head, manifest, message", [
    (HEAD.replace('"=0.3.6"', '"0.3"'), MANIFEST, "head '0.3' vs manifest '=0.3.6'"),
    (HEAD.replace('"=0.5.14"', '"=0.5.13"'), MANIFEST, "head '=0.5.13' vs manifest '=0.5.14'"),
    (HEAD, MANIFEST.replace("default-features = false", "default-features = true"),
     "default-features False vs True"),
    (H2, M2.replace('["derive"]', '["std"]'), "features ['derive'] vs ['std']"),
    (HEAD, MANIFEST + 'serde = "=1.0.219"\n', "in the manifest, not in the head"),
    (HEAD + ':dep serde = "=1.0.219"\n', MANIFEST, "in the head, not in the manifest"),
    (HEAD + HEAD, MANIFEST, "declared 2 times in the head"),
    (HEAD + ':dep serde = { git = "https://example.invalid/serde" }\n',
     MANIFEST + 'serde = { git = "https://example.invalid/serde" }\n',
     "keys outside a registry pin"),
    (':dep oxigraph = { version "0.5" }\n', MANIFEST, "head: "),
    (HEAD, "not toml [", "manifest: "),
])
def test_a_head_and_a_manifest_that_disagree_never_agree(head, manifest, message):
    differences = K.dep_differences(head, manifest)
    assert differences and any(message in difference for difference in differences), differences
    assert not K.head_matches_manifest(head, manifest)


def test_equal_requirements_that_are_not_exact_do_not_agree():
    # "0.5" on both sides reads the same and still re-resolves on every kernel run
    drifting = (':dep oxigraph = "0.5"\n', '[dependencies]\noxigraph = "0.5"\n')
    assert K.dep_differences(*drifting) == [
        'oxigraph: \'0.5\' is not an exact requirement ("=x.y.z")']
    assert not K.head_matches_manifest(*drifting)


def test_two_sides_without_any_pin_agree():
    assert K.head_matches_manifest("", '[package]\nname = "ref"\n')


REAL_MANIFEST = """[package]
name = "sw04-probe"
version = "0.1.0"
edition = "2021"

[dependencies]
oxigraph = { version = "=0.5.14", default-features = false }
# the same numbers as the head of the twin
oxrdf = "=0.3.6"
serde = { version = "=1.0.219",
    default-features = false,
    features = ["derive", "alloc"] }

[dev-dependencies]
rand = "0.9"

[target.'cfg(windows)'.dependencies]
winapi = "0.3"
"""
REAL_HEAD = (':dep oxigraph = { version = "=0.5.14", default-features = false }\n'
             ':dep oxrdf = "=0.3.6"\n'
             ':dep serde = { version = "=1.0.219", features = ["alloc", "derive"], '
             'default-features = false }\n')


def test_a_manifest_in_cargo_layout_is_read_like_its_head():
    # features compare as sets; dev- and target-specific tables are not the twin's
    assert sorted(K.manifest_deps(REAL_MANIFEST)) == ["oxigraph", "oxrdf", "serde"]
    assert K.head_matches_manifest(REAL_HEAD, REAL_MANIFEST)
    assert not K.head_matches_manifest(REAL_HEAD + ':dep rand = "0.9"\n', REAL_MANIFEST)


# ---- notebooks: the committed stdout and the :dep head --------------------------------

def _nb(tmp_path, *cells) -> Path:
    path = tmp_path / "nb.ipynb"
    path.write_text(json.dumps({"cells": list(cells), "metadata": {}, "nbformat": 4,
                                "nbformat_minor": 5}), encoding="utf-8")
    return path


def _md(source) -> dict:
    return {"cell_type": "markdown", "metadata": {}, "source": source}


def _code(source, outputs=(), ec=1) -> dict:
    return {"cell_type": "code", "metadata": {}, "execution_count": ec,
            "outputs": list(outputs), "source": source}


def _stream(text, name="stdout") -> dict:
    return {"output_type": "stream", "name": name, "text": text}


def test_committed_stdout_follows_the_positions_of_the_notebook(tmp_path):
    nb = _nb(tmp_path,
             _md("# title"),
             _code("print('hello'); print('world')", [_stream(["hello\n"]), _stream("world\n")]),
             _md("text"),
             _code("import sys; sys.stderr.write('boom')", [_stream("boom\n", "stderr")], ec=2),
             _code("1 + 1", [{"output_type": "execute_result", "execution_count": 3, "metadata": {},
                              "data": {"text/plain": "2", "image/png": "AAAA"}}], ec=3),
             _code("display(HTML('<b>'))", [{"output_type": "display_data", "metadata": {},
                                             "data": {"text/html": "<b>"}}], ec=4),
             _code("raise ValueError('x')", [{"output_type": "error", "ename": "ValueError",
                                              "evalue": "x", "traceback": []}], ec=5),
             _code("y = 2"),                                     # no output at all
             _code("print('!')", [_stream("!\n")], ec=7))
    assert K.committed_stdout(nb) == [
        (1, "hello\nworld\n", []),
        (3, "", ["stream/stderr: 'boom\\n'"]),
        (4, "", ["execute_result mime=['image/png', 'text/plain']"]),
        (5, "", ["display_data mime=['text/html']"]),
        (6, "", ["error ValueError: x"]),
        (7, "", []),
        (8, "!\n", [])]


@pytest.mark.parametrize("content", [None, "{not json", '{"metadata": {}}', '{"cells": "x"}',
                                     b"\xff\xfe"])
def test_a_notebook_that_cannot_be_read_is_an_instrument_error(tmp_path, content):
    path = tmp_path / "bad.ipynb"
    if content is not None:
        path.write_bytes(content if isinstance(content, bytes) else content.encode("utf-8"))
    with pytest.raises(K.InstrumentError):
        K.committed_stdout(path)


def test_the_head_lists_the_dep_lines_and_names_a_cell_that_breaks_the_head_rule(tmp_path):
    nb = _nb(tmp_path,
             _md("# SPARQL"),
             _code([':dep oxigraph = { version = "=0.5.14", default-features = false }\n',
                    'println!("go");\n'], [_stream("go\n")]),
             _code("let q = 1;"),
             _code(':dep oxrdf = "=0.3.6"\n'))
    assert K.dep_head(nb) == (
        ':dep oxigraph = { version = "=0.5.14", default-features = false }\n'
        ':dep oxrdf = "=0.3.6"\n', [3])
    assert K.dep_head(_nb(tmp_path, _code('println!("x");'))) == (None, [])


# ---- the environment of the kernel ------------------------------------------------------

def _kernel(tmp_path, env=KERNEL["env"]) -> Path:
    path = tmp_path / "kernel.json"
    path.write_text(json.dumps({**KERNEL, "env": env}), encoding="utf-8")
    return path


def test_the_kernelspec_env_is_expanded_from_the_base_environment(tmp_path):
    env = K.kernel_env(_kernel(tmp_path), {"PATH": "C:\\base", "HOME": "C:\\home"})
    assert env["PATH"] == "C:\\cargo\\bin;C:\\base"
    assert env["RUSTUP_TOOLCHAIN"] == "stable-x86_64-pc-windows-gnullvm"
    assert env["CXXSTDLIB"] == ""                              # set, even to nothing
    assert env["HOME"] == "C:\\home"                           # the base is kept, not replaced
    assert not any("${" in value for value in env.values())


def test_the_base_environment_defaults_to_the_one_of_the_process(tmp_path):
    env = K.kernel_env(_kernel(tmp_path))
    assert len(env) >= len(os.environ) and env.get("HOME") == os.environ.get("HOME")


def test_a_placeholder_is_filled_from_the_base_environment_only(tmp_path):
    # jupyter_client 8 substitutes the block over the base environment: an entry of the
    # block cannot name another of the block
    path = _kernel(tmp_path, {"TOOLCHAIN": "stable", "RUSTUP_TOOLCHAIN": "${TOOLCHAIN}",
                              "PATH": "${PATH}"})
    with pytest.raises(K.InstrumentError, match="TOOLCHAIN"):
        K.kernel_env(path, {"PATH": "x"})
    env = K.kernel_env(path, {"PATH": "x", "TOOLCHAIN": "from-the-base"})
    assert env["RUSTUP_TOOLCHAIN"] == "from-the-base" and env["TOOLCHAIN"] == "stable"


def test_the_template_forms_jupyter_accepts_are_honoured(tmp_path):
    path = _kernel(tmp_path, {"A": "$HOME/x", "B": "$$", "C": "5 $", "D": "${HOME}",
                              "E": "C:\\tools;$PATH"})
    env = K.kernel_env(path, {"HOME": "C:\\home", "PATH": "C:\\base"})
    assert (env["A"], env["B"], env["C"], env["D"], env["E"]) == (
        "C:\\home/x", "$", "5 $", "C:\\home", "C:\\tools;C:\\base")


def test_the_default_kernelspec_is_the_first_of_the_kernel_search_path(tmp_path, monkeypatch):
    good = tmp_path / "data" / "kernels" / "rust" / "kernel.json"
    good.parent.mkdir(parents=True)
    good.write_text(json.dumps({**KERNEL, "env": {"MARK": "data-dir"}}), encoding="utf-8")
    monkeypatch.setenv("JUPYTER_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("JUPYTER_PATH", str(tmp_path / "nope"))
    assert Path(K.default_kernelspec_path()) == good
    assert K.kernel_env()["MARK"] == "data-dir"
    monkeypatch.setenv("JUPYTER_DATA_DIR", str(tmp_path / "absent"))
    monkeypatch.setenv("JUPYTER_PATH", "")
    monkeypatch.setenv("APPDATA" if os.name == "nt" else "HOME", str(tmp_path / "nowhere"))
    assert K.default_kernelspec_path() is None
    with pytest.raises(K.InstrumentError, match="kernelspec_path"):
        K.kernel_env()


@pytest.mark.parametrize("broken", ["missing", "json", "env-type", "value-type"])
def test_a_kernelspec_that_cannot_start_a_kernel_is_an_instrument_error(tmp_path, broken):
    path = tmp_path / "kernel.json"
    if broken == "json":
        path.write_text("{not json", encoding="utf-8")
    elif broken == "env-type":
        path.write_text(json.dumps({"env": ["PATH"]}), encoding="utf-8")
    elif broken == "value-type":
        path.write_text(json.dumps({"env": {"PATH": 3}}), encoding="utf-8")
    with pytest.raises(K.InstrumentError):
        K.kernel_env(path, {})


def test_a_placeholder_the_base_cannot_fill_is_an_instrument_error(tmp_path):
    path = _kernel(tmp_path, {"PATH": "${NO_SUCH_VARIABLE_ON_ANY_SEAT}"})
    with pytest.raises(K.InstrumentError, match="NO_SUCH_VARIABLE_ON_ANY_SEAT"):
        K.kernel_env(path, {"PATH": "x"})


@pytest.mark.skipif(os.name != "nt", reason="the Windows environment is case-insensitive")
def test_windows_environment_names_match_case_insensitively(tmp_path):
    env = K.kernel_env(_kernel(tmp_path, {"Path": "${path}\\cargo\\bin"}), {"PATH": "C:\\base"})
    assert env == {"Path": "C:\\base\\cargo\\bin"}              # one entry: the block overrides


def test_the_kernelspec_of_the_seat_expands_when_it_is_there():
    path = K.default_kernelspec_path()
    if path is None:
        pytest.skip("no rust kernelspec on this seat")
    env = K.kernel_env(path)
    assert not any("${" in value for value in env.values())
    assert any(key.upper() == "PATH" for key in env)


# ---- the frames --------------------------------------------------------------------------

OUT = "@@CELL 2@@\nalpha\nbeta\n@@CELL 4@@\n@@CELL 7@@\ngamma"


def test_frames_are_split_byte_for_byte():
    frames = K.split_frames(OUT)
    assert frames == {2: "alpha\nbeta\n", 4: "", 7: "gamma"}    # a dict: index -> text
    assert isinstance(frames, dict) and frames.order == [2, 4, 7]
    assert frames.problems == [] and frames.unframed == ""
    # a frame line may end with CRLF; its content is kept exactly as printed
    assert K.split_frames("@@CELL 2@@\r\nx\r\n@@CELL 4@@\r\n") == {2: "x\r\n", 4: ""}


def test_a_marker_glued_to_the_text_is_a_missing_newline_not_a_frame():
    frames = K.split_frames("@@CELL 2@@\nalpha@@CELL 4@@\n")
    assert frames == {2: "alpha@@CELL 4@@" + "\n"} and frames.problems == []


def test_a_duplicated_frame_keeps_its_first_text_and_is_reported():
    frames = K.split_frames("@@CELL 2@@\nfirst\n@@CELL 2@@\nsecond\n")
    assert frames == {2: "first\n"}
    assert frames.problems == [("duplicated",
                                "frame 2 printed 2 times (the first text is compared)")]


def test_frames_out_of_order_are_reported():
    frames = K.split_frames("@@CELL 7@@\nc\n@@CELL 2@@\na\n@@CELL 4@@\nb\n")
    assert frames == {7: "c\n", 2: "a\n", 4: "b\n"}
    assert frames.problems == [("out-of-order", "frames out of order: 7, 2, 4")]


def test_a_frame_outside_the_code_cells_is_unknown():
    frames = K.split_frames(OUT + "\n@@CELL 99@@\nstray\n", known=[2, 4, 7])
    assert frames[99] == "stray\n"
    assert frames.problems == [("unknown", "frame 99 matches no code cell")]
    assert K.split_frames(OUT, known=[2, 4, 7]).problems == []
    assert K.split_frames(OUT).problems == []                  # nothing known: nothing unknown


def test_stdout_before_the_first_frame_is_unframed_and_an_empty_scan_is_named():
    frames = K.split_frames("banner\n@@CELL 2@@\na\n")
    assert frames == {2: "a\n"} and frames.unframed == "banner\n"
    assert frames.problems == [
        ("unframed", "7 chars of stdout outside any frame, before the first marker")]
    none = K.split_frames("@@CELL x@@\nnot a frame\n")
    assert none == {} and [kind for kind, _ in none.problems] == ["unframed", "none"]


def test_a_marker_needs_exactly_one_placeholder():
    with pytest.raises(ValueError):
        K.split_frames("", marker="@@CELL @@")
    with pytest.raises(ValueError):
        K.split_frames("", marker="@@CELL {} {}@@")
    assert K.split_frames("## 2 ##\na\n## 5 ##\nb\n", marker="## {} ##") == {2: "a\n", 5: "b\n"}


# ---- the comparison ----------------------------------------------------------------------

def _cells() -> list:
    return [_md("# page"),
            _code('println!("hello"); println!("world");', [_stream(["hello\n", "world\n"])]),
            _code("let x = 1;"),
            _code('println!("!");', [_stream("!\n")], ec=3)]


EXPECTED = [(1, "hello\nworld\n", []), (2, "", []), (3, "!\n", [])]
GOOD = "@@CELL 1@@\nhello\nworld\n@@CELL 2@@\n@@CELL 3@@\n!\n"


def _runs(text, n=3, returncode=0, stderr=""):
    return [K.Run(returncode, text, stderr, 0.012)] * n


def test_identical_over_three_runs_passes(tmp_path):
    result = K.compare(K.committed_stdout(_nb(tmp_path, *_cells())), _runs(GOOD))
    assert result["pass"] and result["problems"] == []
    assert (result["identical"], result["total"], result["runs"]) == (3, 3, 3)
    assert [cell["status"] for cell in result["cells"]] == ["IDENTICAL"] * 3
    assert result["stable"] and result["markers_in_order"]
    for key in ("missing", "differing", "extra", "varying_cells"):
        assert result[key] == []
    assert result["returncodes"] == [0, 0, 0]
    json.dumps(result)                                          # the verdict is JSON-serialisable


def test_one_differing_cell_fails_and_names_the_first_line():
    bad = GOOD.replace("world\n", "world \n")                   # one trailing space, invisible
    result = K.compare(EXPECTED, _runs(bad))
    assert not result["pass"] and result["identical"] == 2
    assert result["differing"] == [1] and result["problems"] == ["cells that differ [1]"]
    cell = result["cells"][0]
    assert cell["status"] == "DIFF"
    assert cell["first_diff"] == {"line": 2, "expected": "world", "got": "world "}
    assert any("+'world '" in line for line in cell["diff"])
    assert [cell["status"] for cell in result["cells"][1:]] == ["IDENTICAL", "IDENTICAL"]


def test_a_missing_trailing_newline_is_a_difference():
    result = K.compare(EXPECTED, _runs(GOOD.rstrip("\n")))
    assert not result["pass"] and result["differing"] == [3]
    assert result["cells"][2]["first_diff"] == {"line": 2, "expected": "", "got": None}


def test_a_missing_frame_fails():
    result = K.compare(EXPECTED, _runs(GOOD.replace("@@CELL 3@@\n!\n", "")))
    assert not result["pass"] and result["missing"] == [3]
    assert result["cells"][2]["status"] == "MISSING"
    assert "frames missing [3]" in result["problems"]


def test_an_extra_frame_fails():
    result = K.compare(EXPECTED, _runs(GOOD + "@@CELL 9@@\nstray\n"))
    assert not result["pass"] and result["extra"] == [9]
    assert result["problems"] == ["frames without a code cell [9]"]


@pytest.mark.parametrize("stdout, kind", [
    (GOOD + "@@CELL 3@@\n!\n", "duplicated"),
    ("@@CELL 3@@\n!\n" + GOOD.replace("@@CELL 3@@\n!\n", ""), "out-of-order"),
])
def test_a_duplicated_or_unordered_frame_set_fails_even_when_every_cell_matches(stdout, kind):
    result = K.compare(EXPECTED, _runs(stdout))
    assert result["identical"] == 3 and not result["pass"]
    assert [problem["kind"] for problem in result["frame_problems"]] == [kind]


def test_instability_between_runs_fails():
    runs = _runs(GOOD, 2) + [K.Run(0, GOOD.replace("@@CELL 3@@\n!\n", "@@CELL 3@@\n?\n"), "", 0.01)]
    result = K.compare(EXPECTED, runs)
    assert not result["pass"] and not result["stable"] and result["varying_cells"] == [3]
    assert "output varies between runs (cells [3])" in result["problems"]
    swapped = "@@CELL 3@@\n!\n" + GOOD.replace("@@CELL 3@@\n!\n", "")
    result = K.compare(EXPECTED, [K.Run(0, GOOD, "", 0), K.Run(0, swapped, "", 0)])
    assert not result["pass"] and not result["stable"] and result["varying_cells"] == []
    assert "output varies between runs" in result["problems"]


def test_a_committed_output_that_is_not_stdout_makes_the_page_not_comparable_stdout_only():
    expected = [(1, "hello\nworld\n", []), (2, "", ["stream/stderr: 'boom\\n'"]), (3, "!\n", [])]
    result = K.compare(expected, _runs(GOOD))
    assert not result["pass"] and result["identical"] == 3
    assert result["other_outputs"] == [{"cell": 2, "output": "stream/stderr: 'boom\\n'"}]
    assert result["problems"] == [
        "1 committed output(s) that are not stdout (not comparable stdout-only)"]


def test_runtime_stderr_fails_even_on_one_run():
    runs = _runs(GOOD, 2) + [K.Run(0, GOOD, "warning: use of deprecated method", 0.01)]
    result = K.compare(EXPECTED, runs)
    assert not result["pass"] and result["stderr_runs"] == [2]
    assert result["problems"] == ["runtime stderr not empty on runs [2]"]
    assert result["stderr_excerpt"] == "warning: use of deprecated method"


@pytest.mark.parametrize("code, word", [(101, "101"), (None, "timeout")])
def test_a_non_zero_exit_or_a_timeout_fails(code, word):
    result = K.compare(EXPECTED, _runs(GOOD, 1, returncode=code) + _runs(GOOD, 2))
    assert not result["pass"]
    assert result["problems"] == [f"reference exit code run 0: {word}"]


def test_stdout_outside_the_frames_fails():
    lead = "build finished\n"
    result = K.compare(EXPECTED, _runs(lead + GOOD))
    assert result["identical"] == 3 and not result["pass"]
    assert result["problems"] == [f"{len(lead)} chars of stdout outside any frame, "
                                  f"before the first marker"]


@pytest.mark.parametrize("expected, runs", [([], _runs(GOOD)), (EXPECTED, [])])
def test_nothing_to_compare_is_an_instrument_error_never_a_pass(expected, runs):
    with pytest.raises(K.InstrumentError):
        K.compare(expected, runs)


# ---- the reference program: build and run -----------------------------------------------

# The kit probes the host with ``tasklist`` on Windows and ``ps`` elsewhere: the pins name
# the probe of the host, so that they read the same on both.
PROBE = "tasklist" if os.name == "nt" else "ps"


class Proc:
    def __init__(self, returncode=0, stdout=b"", stderr=b""):
        self.returncode, self.stdout, self.stderr = returncode, stdout, stderr


class FakeRunner:
    """Answers as the host would. The probe (``PROBE``): busy for ``busy`` probes, then
    free. The ``--version`` calls write into the log they are given. ``cargo build`` exits
    ``build_rc`` and lets ``on_build`` play the compiler. A run of the "binary" returns
    ``outputs`` in turn (the last one repeats) with ``run_rc`` and ``run_err``. ``calls``
    and ``envs`` record every argv and the environment it was given."""

    def __init__(self, outputs=(b"",), busy=0, build_rc=0, on_build=None, run_rc=0, run_err=b""):
        self.outputs = [o if isinstance(o, bytes) else o.encode("utf-8") for o in outputs]
        self.busy, self.build_rc, self.on_build = busy, build_rc, on_build
        self.run_rc, self.run_err = run_rc, run_err
        self.calls, self.envs = [], []

    def __call__(self, argv, **kw):
        argv = [str(a) for a in argv]
        self.calls.append(argv)
        self.envs.append(kw.get("env"))
        tool = os.path.basename(argv[0]).lower()
        log = kw.get("stdout")                       # the build log for cargo, None when captured
        if tool in ("tasklist", "ps"):
            busy, self.busy = self.busy > 0, max(self.busy - 1, 0)
            if tool == "tasklist":                     # CSV rows: the image name first
                rows = (b'"cargo.exe","1234","Console","1","12 K"\r\n',
                        b'"explorer.exe","4","Console","1","1 K"\r\n')
            else:                                      # ps -eo comm=: one name a line
                rows = (b"cargo\n", b"explorer\n")
            return Proc(0, rows[0] if busy else rows[1], b"")
        if tool in ("cargo", "cargo.exe") and "--version" in argv:
            log.write(b"cargo 1.100.0\n")
            return Proc(0)
        if tool == "rustc":
            log.write(b"rustc 1.100.0\n")
            return Proc(0)
        if tool in ("cargo", "cargo.exe"):
            if self.on_build:
                self.on_build(argv)
            log.write(b"   Compiling ref v0.1.0\n    Finished `release`\n")
            return Proc(self.build_rc)
        text = self.outputs.pop(0) if len(self.outputs) > 1 else self.outputs[0]
        return Proc(self.run_rc, text, self.run_err)


def _project(tmp_path):
    manifest = tmp_path / "Cargo.toml"
    manifest.write_text(K.cargo_toml_deps(PIN), encoding="utf-8")
    return manifest, tmp_path / "target", tmp_path / "build.log"


def test_the_build_waits_for_the_other_build_then_builds_under_the_given_env(tmp_path):
    manifest, target, log = _project(tmp_path)
    fake, sleeps = FakeRunner(busy=2), []
    env = {"PATH": "C:\\cargo\\bin", "RUSTUP_TOOLCHAIN": "stable"}
    K.build(manifest, log, env, target_dir=target, runner=fake, sleep=sleeps.append, wait_seconds=5)
    assert [call[0] for call in fake.calls] == [PROBE] * 3 + ["cargo", "rustc", "cargo"]
    assert sleeps == [5, 5]
    assert fake.calls[-1] == ["cargo", "build", "--release", "--manifest-path", str(manifest)]
    assert fake.envs[-1] == {"PATH": "C:\\cargo\\bin", "RUSTUP_TOOLCHAIN": "stable",
                             "CARGO_TARGET_DIR": str(target)}
    assert env == {"PATH": "C:\\cargo\\bin", "RUSTUP_TOOLCHAIN": "stable"}   # not written in place
    text = log.read_bytes()
    assert b"waiting: another cargo/rustc is running (1)\n" in text
    assert b"waiting: another cargo/rustc is running (2)\n" in text
    assert b"cargo 1.100.0\n" in text and b"rustc 1.100.0\n" in text
    assert f"BUILD_EXIT=0 BUILD_SECONDS=0 TARGET_DIR={target}\n".encode() in text
    assert b"waited the full" not in text                   # the host freed before the bound


def test_a_lock_beside_the_manifest_freezes_the_build_and_is_fingerprinted(tmp_path):
    manifest, target, log = _project(tmp_path)
    lock = tmp_path / "Cargo.lock"
    lock.write_bytes(b"version = 3\n\n[[package]]\nname = \"oxrdf\"\n")
    fake = FakeRunner()
    K.build(manifest, log, {"PATH": "x"}, target_dir=target, runner=fake, sleep=None)
    assert fake.calls[-1] == ["cargo", "build", "--release", "--locked",
                             "--manifest-path", str(manifest)]
    expected = hashlib.sha256(lock.read_bytes()).hexdigest()[:12]
    assert f"LOCK_SHA256_12={expected}\n".encode() in log.read_bytes()


def test_without_a_lock_the_first_build_resolves_and_the_log_says_none(tmp_path):
    manifest, target, log = _project(tmp_path)            # no Cargo.lock in the project
    fake = FakeRunner()
    K.build(manifest, log, {"PATH": "x"}, target_dir=target, runner=fake, sleep=None)
    assert fake.calls[-1] == ["cargo", "build", "--release", "--manifest-path", str(manifest)]
    assert b"LOCK_SHA256_12=<none>\n" in log.read_bytes()


def test_a_lock_written_by_the_build_is_fingerprinted_afterwards(tmp_path):
    manifest, target, log = _project(tmp_path)
    body = b"version = 3\n\n[[package]]\nname = \"ref\"\n"

    def resolves(argv):                                   # cargo resolves and writes the lock
        (tmp_path / "Cargo.lock").write_bytes(body)
    fake = FakeRunner(on_build=resolves)
    K.build(manifest, log, {"PATH": "x"}, target_dir=target, runner=fake, sleep=None)
    assert fake.calls[-1] == ["cargo", "build", "--release", "--manifest-path", str(manifest)]
    expected = hashlib.sha256(body).hexdigest()[:12]
    assert f"LOCK_SHA256_12={expected}\n".encode() in log.read_bytes()


def test_the_wait_is_bounded_and_the_build_goes_on(tmp_path):
    manifest, target, log = _project(tmp_path)
    fake, sleeps = FakeRunner(busy=10 ** 6), []
    K.build(manifest, log, {"PATH": "x"}, target_dir=target, runner=fake, sleep=sleeps.append,
            max_waits=3, wait_seconds=1)
    assert len(sleeps) == 3 and fake.calls[-1][1] == "build"
    assert "waited the full 3 probes: building anyway" in log.read_text(encoding="utf-8")


def test_without_the_wait_nothing_is_probed(tmp_path):
    manifest, target, log = _project(tmp_path)
    fake = FakeRunner(busy=5)
    K.build(manifest, log, {"PATH": "x"}, target_dir=target, wait_for_other_builds=False,
            runner=fake, sleep=None)
    assert not any(call[0] == PROBE for call in fake.calls)


def test_a_probe_that_cannot_read_the_host_counts_as_busy(tmp_path):
    manifest, target, log = _project(tmp_path)
    sleeps = []

    def half_blind(argv, **kw):
        return Proc(1, b"", b"") if argv[0] == PROBE else Proc(0)
    K.build(manifest, log, {"PATH": "x"}, target_dir=target, runner=half_blind,
            sleep=sleeps.append, max_waits=2, wait_seconds=0)
    assert len(sleeps) == 2


def test_the_posix_probe_reads_process_names(tmp_path, monkeypatch):
    monkeypatch.setattr(K.os, "name", "posix")
    seen = []

    def building(argv, **kw):
        seen.append(argv)
        return Proc(0, b"bash\n/usr/bin/cargo\ncargo-fmt\n", b"")
    assert K._builders_running(building) is True

    def compiling(argv, **kw):
        seen.append(argv)
        return Proc(0, b"bash\nrustc\n", b"")
    assert K._builders_running(compiling) is True

    def quiet(argv, **kw):
        seen.append(argv)
        return Proc(0, b"bash\nevcxr\nrust-analyzer\n", b"")
    assert K._builders_running(quiet) is False
    assert seen == [["ps", "-eo", "comm="]] * 3


def test_the_windows_probe_reads_image_names(monkeypatch):
    """The twin of the pin above, pinned to the other host: a POSIX seat reads it too."""
    monkeypatch.setattr(K.os, "name", "nt")
    seen = []

    def probe(rows):
        def run(argv, **kw):
            seen.append(argv)
            return Proc(0, rows, b"")
        return run
    quiet = b'"explorer.exe","4","Console","1","1 K"\r\n'
    compiling = quiet + b'"Rustc.exe","77","Console","1","9 K"\r\n'
    assert K._builders_running(probe(compiling)) is True     # the name matches whatever the case
    assert K._builders_running(probe(quiet)) is False
    assert seen == [["tasklist", "/FO", "CSV", "/NH"]] * 2


def test_a_failed_build_is_an_instrument_error_and_no_earlier_binary_is_run(tmp_path):
    manifest, target, log = _project(tmp_path)
    stale = target / "release" / "ref.exe"
    stale.parent.mkdir(parents=True)
    stale.write_bytes(b"an earlier build")
    with pytest.raises(K.BuildError, match=r"cargo build exited 101") as caught:
        K.build(manifest, log, {"PATH": "x"}, target_dir=target, runner=FakeRunner(build_rc=101),
                sleep=None)
    assert caught.value.log_path == str(log) and caught.value.returncode == 101
    assert "BUILD_EXIT=101 " in log.read_text(encoding="utf-8")
    assert stale.read_bytes() == b"an earlier build"


@pytest.mark.parametrize("what", ["manifest", "cargo"])
def test_a_missing_manifest_or_a_missing_cargo_is_an_instrument_error(tmp_path, what):
    manifest, target, log = _project(tmp_path)
    runner, path = FakeRunner(), manifest
    if what == "manifest":
        path = tmp_path / "absent.toml"
    else:
        def runner(argv, **kw):
            raise FileNotFoundError(2, "No such file or directory")
    message = "manifest not found" if what == "manifest" else "cargo"
    with pytest.raises(K.InstrumentError, match=message):
        K.build(path, log, {"PATH": "x"}, target_dir=target, runner=runner, sleep=None,
                wait_for_other_builds=False)
    assert not log.exists() or b"BUILD_EXIT" not in log.read_bytes()   # nothing was built


def test_run_reference_decodes_each_run_under_the_env(tmp_path):
    binary = tmp_path / "ref.exe"
    binary.write_bytes(b"MZ")
    fake = FakeRunner(outputs=["@@CELL 1@@\ncaf\u00e9\n", "@@CELL 1@@\ncaf\u00e9\n"])
    runs = K.run_reference(binary, ["data/x.ttl"], {"PATH": "x"}, 2, runner=fake, cwd=tmp_path)
    assert [(r.returncode, r.stdout, r.stderr) for r in runs] == [
        (0, "@@CELL 1@@\ncaf\u00e9\n", "")] * 2
    assert all(r.seconds >= 0 for r in runs)
    assert fake.calls == [[str(binary), "data/x.ttl"]] * 2 and fake.envs == [{"PATH": "x"}] * 2


def test_an_undecodable_byte_shows_in_the_comparison_instead_of_aborting(tmp_path):
    binary = tmp_path / "ref.exe"
    binary.write_bytes(b"MZ")
    runs = K.run_reference(binary, [], {}, 1, runner=FakeRunner(outputs=[b"@@CELL 1@@\ncaf\xe9\n"]))
    assert runs[0].stdout == "@@CELL 1@@\ncaf\ufffd\n"
    assert not K.compare([(1, "caf\u00e9\n", [])], runs)["pass"]


def test_a_run_over_its_budget_is_recorded_not_hung(tmp_path):
    binary = tmp_path / "ref.exe"
    binary.write_bytes(b"MZ")

    def slow(argv, **kw):
        raise subprocess.TimeoutExpired(argv, kw.get("timeout"), output=b"partial")
    runs = K.run_reference(binary, [], {}, 1, runner=slow, timeout=5)
    assert (runs[0].returncode, runs[0].stdout) == (None, "partial")
    assert runs[0].stderr == "[reference killed after 5 s]\n"
    result = K.compare([(1, "partial\n", [])], runs)
    assert "reference exit code run 0: timeout" in result["problems"]


def test_a_missing_binary_or_no_run_is_an_instrument_error(tmp_path):
    with pytest.raises(K.InstrumentError, match="not found"):
        K.run_reference(tmp_path / "absent.exe", [], {}, 1, runner=FakeRunner())
    binary = tmp_path / "ref.exe"
    binary.write_bytes(b"MZ")
    with pytest.raises(K.InstrumentError, match="at least 1"):
        K.run_reference(binary, [], {}, 0, runner=FakeRunner())


def test_the_auto_binary_is_the_release_build_named_by_the_manifest(tmp_path):
    manifest = ('[package]\nname = "sw04-probe"\nversion = "0.1.0"\n\n'
                '[[bin]]\nname = "probe"\npath = "src/main.rs"\n')
    target = tmp_path / "target"
    with pytest.raises(K.InstrumentError, match="not found"):
        K.reference_binary(manifest, target, "auto")
    binary = target / "release" / ("probe" + (".exe" if os.name == "nt" else ""))
    binary.parent.mkdir(parents=True)
    binary.write_bytes(b"MZ")
    assert K.reference_binary(manifest, target, "auto") == str(binary)
    elsewhere = str(tmp_path / "elsewhere")
    assert K.reference_binary(manifest, target, elsewhere) == elsewhere
    with pytest.raises(K.InstrumentError, match="several binaries"):
        K.reference_binary(manifest + '[[bin]]\nname = "second"\npath = "src/bin/second.rs"\n',
                           target, "auto")


# ---- the report --------------------------------------------------------------------------

def _result(tmp_path, runs=None) -> dict:
    return K.compare(K.committed_stdout(_nb(tmp_path, *_cells())), runs or _runs(GOOD))


def test_a_pass_report_closes_with_one_result_line(tmp_path):
    lines = K.render_report(_result(tmp_path)).splitlines()
    assert sum(line.startswith("RESULT:") for line in lines) == 1
    assert lines[-1] == ("RESULT: PASS — 3/3 code cells IDENTICAL; exit code 0; stable over "
                         "3 runs; stderr empty")
    assert "cell  1: IDENTICAL (12 chars)" in lines and "cell  2: IDENTICAL (no output)" in lines
    assert "runtime stderr: empty on every run" in lines
    assert "stability over 3 runs: every cell identical on each run" in lines
    assert "committed non-stdout outputs: none" in lines
    assert any("runs=3; run 0: exit=0," in line and "markers in order True" in line
               for line in lines)


def test_a_fail_report_names_the_cell_and_the_first_differing_line(tmp_path):
    result = _result(tmp_path, _runs(GOOD.replace("world\n", "world \n")))
    result["notebook"] = str(tmp_path / "src_SW-04-SPARQL.ipynb")
    lines = K.render_report(result).splitlines()
    assert lines[0].startswith("src_SW-04-SPARQL reference comparison")
    assert lines[-1] == "RESULT: FAIL — 2/3 code cells IDENTICAL; cells that differ [1]"
    assert ("cell  1: DIFFERS (committed 12 chars, reference 13 chars); first differing line 2: "
            "committed 'world' vs reference 'world '") in lines
    assert any("+'world '" in line for line in lines)


# ---- the CLI ---------------------------------------------------------------------------

def _page(tmp_path, stdout=GOOD, cells=None, **fake_kw):
    nb = _nb(tmp_path, *(cells if cells is not None else _cells()))
    kernel = tmp_path / "kernel.json"
    kernel.write_text(json.dumps({**KERNEL, "env": {"PATH": "${PATH}",
                                                    "RUSTUP_TOOLCHAIN": "stable"}}),
                      encoding="utf-8")
    manifest = tmp_path / "Cargo.toml"
    manifest.write_text('[package]\nname = "ref"\nversion = "0.1.0"\n\n[dependencies]\n'
                        'oxrdf = "=0.3.6"\n', encoding="utf-8")

    def compile_it(argv):                        # cargo "builds": the binary appears
        exe = tmp_path / "target" / "release" / ("ref.exe" if os.name == "nt" else "ref")
        exe.parent.mkdir(parents=True, exist_ok=True)
        exe.write_bytes(b"MZ not a real binary: the fake runner answers for it")
    fake_kw.setdefault("on_build", compile_it)
    runner = FakeRunner(outputs=[stdout], **fake_kw)
    argv = ["--nb", str(nb), "--manifest", str(manifest), "--binary", "auto",
            "--kernelspec", str(kernel), "--runs", "3"]
    return runner, argv, nb


def test_the_cli_builds_then_passes_with_exit_0_and_writes_the_json(tmp_path, capsys):
    runner, argv, nb = _page(tmp_path)
    exe = str(tmp_path / "target" / "release" / ("ref.exe" if os.name == "nt" else "ref"))
    out = tmp_path / "out.json"
    assert K.main(argv + ["--json", str(out)], runner=runner, sleep=None) == 0
    report = capsys.readouterr().out
    assert report.splitlines()[-1].startswith("RESULT: PASS — 3/3 code cells IDENTICAL")
    assert "head/manifest: not applicable (no :dep line in the notebook)" in report
    assert f"notebook : {os.path.abspath(nb)}" in report
    assert "binary   : " + exe in report
    # the probe, the two versions, the build, then one call per run of the binary
    assert [call[0] for call in runner.calls] == [PROBE, "cargo", "rustc", "cargo"] + [exe] * 3
    recorded = json.loads(out.read_text(encoding="utf-8"))
    assert recorded["pass"] is True and (recorded["runs"], recorded["total"]) == (3, 3)
    assert recorded["head_check"]["applicable"] is False
    assert recorded["binary"] == exe
    assert (tmp_path / "target" / "nb_coder_dep_page.build.log").is_file()


def test_the_cli_records_the_resolved_lock_in_the_json_and_the_report(tmp_path, capsys):
    lock_body = b"version = 3\n\n[[package]]\nname = \"oxrdf\"\n"

    def compile_and_lock(argv):               # cargo builds AND resolves the transitive set
        exe = tmp_path / "target" / "release" / ("ref.exe" if os.name == "nt" else "ref")
        exe.parent.mkdir(parents=True, exist_ok=True)
        exe.write_bytes(b"MZ not a real binary: the fake runner answers for it")
        (tmp_path / "Cargo.lock").write_bytes(lock_body)
    runner, argv, _ = _page(tmp_path, on_build=compile_and_lock)
    out = tmp_path / "out.json"
    assert K.main(argv + ["--json", str(out)], runner=runner, sleep=None) == 0
    expected = hashlib.sha256(lock_body).hexdigest()[:12]
    recorded = json.loads(out.read_text(encoding="utf-8"))
    assert recorded["lock_path"] == str(tmp_path / "Cargo.lock")
    assert recorded["lock_sha256_12"] == expected
    assert ("lock     : sha256[:12] %s (resolved transitive set)" % expected
            in capsys.readouterr().out)


def test_the_cli_without_a_lock_records_none_not_a_missing_file(tmp_path, capsys):
    runner, argv, _ = _page(tmp_path)
    out = tmp_path / "out.json"
    assert K.main(argv + ["--json", str(out)], runner=runner, sleep=None) == 0
    recorded = json.loads(out.read_text(encoding="utf-8"))
    assert recorded["lock_sha256_12"] is None
    assert recorded["lock_path"] == str(tmp_path / "Cargo.lock")
    assert "lock     :" not in capsys.readouterr().out


def test_the_cli_fails_with_exit_1_on_one_differing_cell(tmp_path, capsys):
    runner, argv, _ = _page(tmp_path, stdout=GOOD.replace("@@CELL 3@@\n!\n", "@@CELL 3@@\n?\n"))
    assert K.main(argv, runner=runner, sleep=None) == 1
    assert capsys.readouterr().out.splitlines()[-1].startswith(
        "RESULT: FAIL — 2/3 code cells IDENTICAL; cells that differ [3]")


@pytest.mark.parametrize("case, message", [
    ("no notebook", "notebook unreadable"),
    ("no code cell", "no code cell"),
    ("build fails", "cargo build exited 101"),
    ("no binary", "reference binary not found"),
])
def test_an_instrument_error_exits_2_and_never_prints_a_verdict(tmp_path, capsys, case, message):
    runner, argv, _ = _page(tmp_path, build_rc=101 if case == "build fails" else 0)
    if case == "no notebook":
        argv[argv.index("--nb") + 1] = str(tmp_path / "absent.ipynb")
    if case == "no code cell":
        runner, argv, _ = _page(tmp_path, cells=[_md("# only prose")])
    if case == "no binary":
        runner.on_build = None                     # cargo "succeeds" and writes nothing
    assert K.main(argv, runner=runner, sleep=None) == 2
    captured = capsys.readouterr()
    assert "RESULT:" not in captured.out and "RESULT:" not in captured.err
    assert "INSTRUMENT ERROR (exit 2)" in captured.err and message in captured.err
    ran = [call for call in runner.calls if os.path.basename(call[0]).startswith("ref")]
    assert ran == []                                         # nothing was run


def test_a_usage_error_exits_2(tmp_path):
    with pytest.raises(SystemExit) as caught:
        K.main(["--nb", str(tmp_path / "nb.ipynb")])
    assert caught.value.code == 2
    with pytest.raises(SystemExit) as caught:
        K.main(["--nb", str(tmp_path / "nb.ipynb"), "--manifest", "x", "--runs", "0"])
    assert caught.value.code == 2


def test_a_verdict_that_cannot_be_written_exits_2_and_prints_none(tmp_path, capsys):
    runner, argv, _ = _page(tmp_path)
    nowhere = tmp_path / "absent-dir" / "out.json"
    assert K.main(argv + ["--json", str(nowhere)], runner=runner, sleep=None) == 2
    captured = capsys.readouterr()
    assert "RESULT:" not in captured.out
    assert "INSTRUMENT ERROR (exit 2)" in captured.err and str(nowhere) in captured.err


def test_the_cli_reads_the_head_of_a_twin_and_holds_it_to_the_manifest(tmp_path, capsys):
    cells = _cells()
    cells[1]["source"] = ':dep oxrdf = "=0.3.6"\n' + cells[1]["source"]
    runner, argv, _ = _page(tmp_path, cells=cells)
    assert K.main(argv, runner=runner, sleep=None) == 0
    assert "head/manifest: AGREE (oxrdf =0.3.6)" in capsys.readouterr().out

    drifted = tmp_path / "drifted"
    drifted.mkdir()
    cells[1]["source"] = ':dep oxrdf = "0.3"\nprintln!("hello");'
    runner, argv, _ = _page(drifted, cells=cells)
    assert K.main(argv, runner=runner, sleep=None) == 1
    last = capsys.readouterr().out.splitlines()[-1]
    assert last.startswith("RESULT: FAIL — 3/3 code cells IDENTICAL; head and manifest do not "
                           "carry the same pins")
    assert "oxrdf: head '0.3' vs manifest '=0.3.6'" in last
    assert "oxigraph: in the manifest, not in the head" not in last


def test_a_dep_line_outside_the_first_code_cell_fails(tmp_path, capsys):
    cells = _cells()
    cells[3]["source"] = ':dep oxrdf = "=0.3.6"\nprintln!("!");'
    runner, argv, _ = _page(tmp_path, cells=cells)
    assert K.main(argv, runner=runner, sleep=None) == 1
    last = capsys.readouterr().out.splitlines()[-1]
    assert "head and manifest do not carry the same pins" in last
    assert "cell 3: carries a :dep line" in last


def test_the_cli_runs_a_real_process_as_the_reference(tmp_path, capsys):
    nb = _nb(tmp_path, _md("# page"), _code("print('hi')", [_stream("hi\n")]),
             _code("print(MARK)", [_stream("à\n")]))
    # the stand-in writes bytes (a Rust println! does not translate line endings) and
    # prints what the kernelspec env hands it
    script = tmp_path / "ref.py"
    script.write_text("import os, sys\n"
                      "sys.stdout.buffer.write(('@@CELL 1@@\\nhi\\n@@CELL 2@@\\n'"
                      " + os.environ['REF_MARK'] + '\\n').encode('utf-8'))\n",
                      encoding="utf-8")
    kernel = tmp_path / "kernel.json"
    kernel.write_text(json.dumps({"argv": [], "env": {"REF_MARK": "à", "PATH": "${PATH}"}}),
                      encoding="utf-8")
    manifest = tmp_path / "Cargo.toml"
    manifest.write_text('[package]\nname = "ref"\n', encoding="utf-8")
    argv = ["--nb", str(nb), "--manifest", str(manifest), "--binary", sys.executable,
            "--arg=-I", "--arg", str(script), "--no-build", "--kernelspec", str(kernel),
            "--runs", "2"]
    assert K.main(argv) == 0
    lines = capsys.readouterr().out.splitlines()
    assert lines[-1] == ("RESULT: PASS — 2/2 code cells IDENTICAL; exit code 0; stable over "
                         "2 runs; stderr empty")
    assert "cell  2: IDENTICAL (2 chars)" in lines                 # "à\n"

    without = tmp_path / "without.json"                            # no REF_MARK handed over
    without.write_text(json.dumps({"argv": [], "env": {}}), encoding="utf-8")
    argv[argv.index(str(kernel))] = str(without)
    assert K.main(argv) == 1
    assert "runtime stderr not empty" in capsys.readouterr().out.splitlines()[-1]


def test_a_crlf_where_the_notebook_has_lf_is_a_difference():
    result = K.compare([(1, "hi\n", [])], [K.Run(0, "@@CELL 1@@\nhi\r\n", "", 0)])
    assert not result["pass"] and result["differing"] == [1]
    assert result["cells"][0]["first_diff"] == {"line": 1, "expected": "hi", "got": "hi\r"}


def test_a_manifest_that_wraps_an_inline_table_is_still_read():
    # TOML 1.0 and cargo accept newlines inside an inline table; the stdlib reader does not
    wrapped = ('note = "a } and a { in a string"\n'
               '# } a brace in a comment is not one\n'
               '[dependencies]\n'
               'serde = { version = "=1.0.219",\n'
               '    default-features = false,\n'
               '    features = [\n'
               '        "derive",\n'
               '    ] }\n')
    deps = K.manifest_deps(wrapped)
    assert deps == {"serde": {"req": "=1.0.219", "features": ["derive"],
                              "default_features": False, "extra": []}}
    assert K.head_matches_manifest(
        ':dep serde = { version = "=1.0.219", default-features = false, features = ["derive"] }\n',
        wrapped)
    with pytest.raises(K.InstrumentError, match="not valid TOML"):
        K.manifest_deps('[dependencies]\nserde = { version = "=1.0.219"\n')   # truly broken


def test_the_cli_stands_alone_in_isolated_mode():
    proc = subprocess.run([sys.executable, "-I", str(HERE / "nb_coder_dep_page.py"), "--help"],
                          capture_output=True, text=True, encoding="utf-8", errors="replace")
    assert proc.returncode == 0 and "--nb" in proc.stdout and "--no-build" in proc.stdout


def test_the_module_carries_no_path_of_a_seat():
    source = (HERE / "nb_coder_dep_page.py").read_text(encoding="utf-8")
    for needle in ("MYIA", "AppData", "C:\\\\", "C:/", "D:/", "D:\\\\", "/c/Users", "/d/vllm"):
        assert needle not in source, needle
