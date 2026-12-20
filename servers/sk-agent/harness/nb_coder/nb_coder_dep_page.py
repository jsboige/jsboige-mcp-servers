#!/usr/bin/env python3
# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Authored here (19/12/2026, ":dep page kit", lane myia-ai-01:vllm) — no
# jsboige/vllm original. The prototype is the lane's SW-04 probe comparator
# (compare.py + build.sh): one reference program built under the kernelspec
# environment, run N times, its stdout split on frame lines and compared, cell
# by cell, with the committed stdout of the Python page (measured there:
# 23/23 code cells identical over 20 runs). This module is the generalisation:
# no seat path, page name or crate list is hard-coded, and every process call
# is injectable. This tree is the source of truth.
# Harness base is the vllm re-copy @ 7a09e1caec22441d9402ab25a222206c8905bfe1.
# -----------------------------------------------------------------------------
"""The ``:dep`` page kit: proves that a Rust reference program reproduces, cell by cell,
the committed stdout of a Python notebook.

Why: the SemanticWeb pages whose Rust twin needs the oxigraph crate family cannot be
verified with the std-only kit — evcxr needs a ``:dep`` head block and the twin has to
compile real crates. Before a model writes the twin, the kit measures the page's claim:
a reference program, built once under the kernel's environment with pinned crates,
prints the stdout of every code cell framed by a ``@@CELL <index>@@`` line (index =
position of the cell in the notebook), and the comparator checks each frame against the
committed ``stream`` / ``stdout`` output of that cell, over N runs.

Facts it rests on (triage of 19/12/2026, measured):
  1. Build under the kernelspec ``env`` block, not a toolchain pin (a GNU pin fails on ``dlltool``).
  2. All ``:dep`` lines once, at the top of the first code cell (a later one recompiles all).
  3. Exact requirements (``=x.y.z``): evcxr re-resolves its temporary project on every run.
  4. One build at a time: a production conveyor compiles Rust on the same host.
  5. stderr stays empty: the conformance gate compares every output stream.
  6. Budget: about 35 s cold for the oxigraph family; 300 s per cell for the reference run.

What it does NOT do: run evcxr, write a twin, or touch the driver and the conveyor. It is a
set of pure functions plus one CLI; ``build`` and ``run_reference`` take their ``runner``
(``subprocess.run`` by default), so the tests need neither cargo, nor a network, nor a kernel.
The CLI itself does build: ``build`` runs ``cargo build --release`` under the kernelspec
environment, and on a cold cache cargo fetches and compiles the crates — only the direct
requirements are exact (``=x.y.z``); the transitive set is resolved by the first build. When a
``Cargo.lock`` sits beside the manifest the build passes ``--locked`` (a lock that disagrees
with the manifest is an error, never a silent re-resolve), and the resolved set is recorded
either way: ``LOCK_SHA256_12=<12 hex>`` in the build log, ``lock_sha256_12`` in the JSON
report (``None`` when no lock was written).

    python -I nb_coder_dep_page.py --nb src.ipynb --manifest Cargo.toml --binary auto \
        [--runs 20] [--arg data/animals.ttl] [--kernelspec kernel.json] [--no-build] \
        [--json out.json]

Exit code: 0 PASS, 1 FAIL, 2 usage or instrument error. An instrument error (kernelspec,
manifest, notebook, binary, cargo) is never reported as a FAIL or a PASS: nothing was
compared, and no ``RESULT:`` line is printed.
"""
from __future__ import annotations

import argparse
import difflib
import hashlib
import json
import os
import re
import subprocess
import sys
import time
from datetime import datetime, timezone
from string import Template
from typing import Any, Iterable, NamedTuple

try:  # Python >= 3.11
    import tomllib
except ImportError:  # pragma: no cover
    tomllib = None

__all__ = [
    "DEFAULT_MARKER", "DEP_LINE_RE", "EXIT_PASS", "EXIT_FAIL", "EXIT_ERROR",
    "PinError", "InstrumentError", "BuildError", "Run", "Frames",
    "render_dep_head", "cargo_toml_deps", "dep_specs", "manifest_deps", "dep_differences",
    "head_matches_manifest", "dep_head", "kernel_env", "default_kernelspec_path",
    "committed_stdout", "split_frames", "first_diff", "compare", "build", "run_reference",
    "reference_binary", "render_report", "main",
]

DEFAULT_MARKER = "@@CELL {}@@"
EXIT_PASS, EXIT_FAIL, EXIT_ERROR = 0, 1, 2
# The probe's build.sh: probe every 5 s, wait at most 120 probes, then build anyway.
BUILD_WAIT_TRIES = 120
BUILD_WAIT_SECONDS = 5
BUILDER_IMAGES = ("cargo.exe", "rustc.exe")
DIFF_LINE_LIMIT = 40
STDERR_EXCERPT = 2000
KERNEL_NAME = "rust"


class PinError(ValueError):
    """A pin that cannot be written as an exact ``:dep`` requirement, or a ``:dep`` line
    outside the grammar the harness reads."""


class InstrumentError(Exception):
    """The kit cannot measure (kernelspec, manifest, notebook, binary, cargo): neither a
    PASS nor a FAIL of the page."""


class BuildError(InstrumentError):
    """``cargo build`` returned a non-zero code. Nothing was compared: a binary left by an
    earlier build must never be run in place of the one that failed."""

    def __init__(self, returncode: int, log_path: str):
        super().__init__(f"cargo build exited {returncode}; log: {log_path}")
        self.returncode = returncode
        self.log_path = log_path


def utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


# ---- pins: the :dep head block and the manifest's [dependencies] --------------------
# evcxr compiles its own temporary project and its own Cargo.lock on every run: a caret,
# tilde, range or wildcard requirement re-resolves each time. A page is reproducible only
# with exact requirements, and the reference project must carry the same ones as the head,
# or it proves another dependency set than the twin compiles.

# The crate-name class of nb_coder_driver._DEP_LINE_RE (cell_deps).
_CRATE_NAME_RE = re.compile(r"^[A-Za-z0-9_-]+$")
# x.y.z, with the pre-release and build suffixes cargo accepts.
_EXACT_VERSION_RE = re.compile(
    r"^\d+\.\d+\.\d+"
    r"(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?"
    r"(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$")
_FEATURE_RE = re.compile(r"^[A-Za-z0-9_+/.\-]+$")
_PIN_KEYS = ("version", "default_features", "features")


def _is_exact(req: Any) -> bool:
    return (isinstance(req, str) and req.startswith("=")
            and bool(_EXACT_VERSION_RE.match(req[1:])))


def _exact_requirement(crate: str, version: Any) -> str:
    """``"=x.y.z"`` from ``"x.y.z"`` or ``"=x.y.z"``; anything else is a PinError."""
    text = version.strip() if isinstance(version, str) else ""
    if text.startswith("="):
        text = text[1:].strip()
    if not _EXACT_VERSION_RE.match(text):
        raise PinError(
            f"{crate}: {version!r} is not an exact version: pin \"x.y.z\" (rendered "
            f"\"=x.y.z\"); a caret, tilde, range, wildcard or partial version "
            f"re-resolves on every kernel run")
    return "=" + text


def _normalise_pins(pins: dict) -> list[tuple[str, str, list[str], bool]]:
    """``{crate: {version, default_features, features}}`` -> ``[(crate, "=x.y.z", features,
    default_features)]`` in dict order. Anything but an exact registry pin raises
    PinError."""
    if not isinstance(pins, dict) or not pins:
        raise PinError("pins must be a non-empty mapping: crate -> options")
    out = []
    for crate, opts in pins.items():
        if not isinstance(crate, str) or not _CRATE_NAME_RE.match(crate):
            raise PinError(f"invalid crate name {crate!r}")
        opts = {} if opts is None else opts
        if not isinstance(opts, dict):
            raise PinError(f"{crate}: options must be a mapping, not {type(opts).__name__}")
        unknown = sorted(set(opts) - set(_PIN_KEYS))
        if unknown:
            raise PinError(f"{crate}: unknown option(s) {unknown}: a registry pin carries "
                           f"{', '.join(_PIN_KEYS)} only")
        if "version" not in opts:
            raise PinError(f"{crate}: no version")
        default = opts.get("default_features", True)
        if not isinstance(default, bool):
            raise PinError(f"{crate}: default_features must be True or False, not {default!r}")
        features = opts.get("features", [])
        if isinstance(features, str) or not isinstance(features, (list, tuple)):
            raise PinError(f"{crate}: features must be a list of names, not {features!r}")
        for feature in features:
            if not isinstance(feature, str) or not _FEATURE_RE.match(feature):
                raise PinError(f"{crate}: invalid feature name {feature!r}")
        out.append((crate, _exact_requirement(crate, opts["version"]), list(features), default))
    return out


def _requirement(crate: str, req: str, features: list[str], default: bool) -> str:
    """``crate = "=x.y.z"`` or ``crate = { version = "=x.y.z", default-features = false,
    features = ["a"] }`` — the two forms nb_coder_driver.cell_deps reads."""
    if default and not features:
        return f'{crate} = "{req}"'
    parts = [f'version = "{req}"']
    if not default:
        parts.append("default-features = false")
    if features:
        parts.append("features = [" + ", ".join(f'"{feature}"' for feature in features) + "]")
    return crate + " = { " + ", ".join(parts) + " }"


def render_dep_head(pins: dict) -> str:
    """The ``:dep`` head block: one line per pin, in dict order, LF-terminated —
    ``:dep oxigraph = { version = "=0.5.14", default-features = false }``, or the plain
    ``:dep oxrdf = "=0.3.6"`` when the pin has no option. PinError on a requirement that
    is not exact."""
    return "".join(":dep " + _requirement(*pin) + "\n" for pin in _normalise_pins(pins))


def cargo_toml_deps(pins: dict) -> str:
    """The same pins as a ``[dependencies]`` block for the reference project's Cargo.toml:
    the head and the manifest carry the same numbers."""
    return "[dependencies]\n" + "".join(_requirement(*pin) + "\n" for pin in _normalise_pins(pins))


# Same grammar as nb_coder_driver._DEP_LINE_RE (cell_deps).
DEP_LINE_RE = re.compile(r"^\s*:dep\s+([A-Za-z0-9_-]+)\s*=\s*(.+?)\s*$", re.M)
_QUOTED_REQ_RE = re.compile(r'^"([^"\n]*)"$')
_INLINE_PAIR_RE = re.compile(r'([A-Za-z0-9_-]+)\s*=\s*("[^"\n]*"|true|false|\[[^\]\n]*\])')


def _parse_dep_spec(crate: str, spec: str) -> dict:
    """One ``:dep`` requirement -> ``{"req", "features", "default_features", "extra"}``
    (``extra``: keys outside a registry pin, such as ``git`` or ``path``). Raises PinError
    on anything else: a requirement that cannot be read is never taken for a match."""
    quoted = _QUOTED_REQ_RE.match(spec)
    if quoted:
        return {"req": quoted.group(1), "features": [], "default_features": True, "extra": []}
    if not (spec.startswith("{") and spec.endswith("}")):
        raise PinError(f"{crate}: cannot read the requirement {spec!r}")
    inner = spec[1:-1].strip()
    out = {"req": None, "features": [], "default_features": True, "extra": []}
    rest = inner
    for match in _INLINE_PAIR_RE.finditer(inner):
        key, value = match.group(1), match.group(2)
        rest = rest.replace(match.group(0), "", 1)
        if key == "version":
            if not value.startswith('"'):
                raise PinError(f"{crate}: version must be a quoted string in {spec!r}")
            out["req"] = value[1:-1]
        elif key in ("default-features", "default_features"):
            out["default_features"] = value == "true"
        elif key == "features":
            out["features"] = re.findall(r'"([^"\n]*)"', value)
        else:
            out["extra"].append(key)
    if re.sub(r"[\s,]", "", rest):
        raise PinError(f"{crate}: cannot read the requirement {spec!r}")
    return out


def dep_specs(text: str) -> dict[str, dict]:
    """The ``:dep`` lines of a notebook source: crate -> the record ``manifest_deps``
    returns (the first declaration wins, as in nb_coder_driver.cell_deps). PinError when a
    line cannot be read."""
    out: dict[str, dict] = {}
    for match in DEP_LINE_RE.finditer(text):
        out.setdefault(match.group(1), _parse_dep_spec(match.group(1), match.group(2)))
    return out


def _skip_string(text: str, start: int) -> int:
    """Index just past the TOML string that opens at ``start``."""
    for quote in ('"""', "'''", '"', "'"):
        if text.startswith(quote, start):
            break
    else:
        return start + 1
    if len(quote) == 3:
        closing = text.find(quote, start + 3)
        while closing > 0 and text[closing - 1] == "\\":        # an escaped quote inside
            closing = text.find(quote, closing + 1)
        return len(text) if closing < 0 else closing + 3
    end = start + 1
    while end < len(text) and text[end] not in "\n" + quote:
        end += 2 if quote == '"' and text[end] == "\\" else 1
    return min(end + 1, len(text))


def _join_inline_tables(text: str) -> str:
    """Newlines inside an inline table become spaces. TOML 1.0 and cargo accept them (and
    formatters wrap long dependency lines that way); the stdlib reader stops at the first."""
    out: list[str] = []
    depth, i = 0, 0
    while i < len(text):
        char = text[i]
        if char == "#":                                   # a comment runs to the end of its line
            end = text.find("\n", i)
            end = len(text) if end < 0 else end
        elif char in "\"'":
            end = _skip_string(text, i)
        else:
            depth += char == "{"
            depth -= char == "}" and depth > 0
            if depth and char in "\r\n":
                out.append(" " if char == "\n" else "")
            else:
                out.append(char)
            i += 1
            continue
        out.append(text[i:end])
        i = end
    return "".join(out)


def _toml(text: str) -> dict:
    if tomllib is None:
        raise InstrumentError("reading a Cargo.toml needs Python 3.11 or later (tomllib)")
    try:
        return tomllib.loads(text)
    except tomllib.TOMLDecodeError as first:
        try:
            return tomllib.loads(_join_inline_tables(text))
        except tomllib.TOMLDecodeError:
            raise InstrumentError(f"Cargo.toml is not valid TOML: {first}") from None


def manifest_deps(cargo_toml_text: str) -> dict[str, dict]:
    """The ``[dependencies]`` of a Cargo.toml text (the normal table only: ``dev-``,
    ``build-`` and target-specific dependencies are not the twin's): crate ->
    ``{"req", "features", "default_features", "extra"}``."""
    deps = _toml(cargo_toml_text).get("dependencies", {})
    if not isinstance(deps, dict):
        raise InstrumentError("Cargo.toml: [dependencies] is not a table")
    out: dict[str, dict] = {}
    for crate, spec in deps.items():
        if isinstance(spec, str):
            out[crate] = {"req": spec, "features": [], "default_features": True, "extra": []}
        elif isinstance(spec, dict):
            features = spec.get("features", [])
            not_pin = ("version", "features", "default-features")
            out[crate] = {
                "req": spec.get("version"),
                "features": [str(f) for f in features] if isinstance(features, list) else [],
                "default_features": bool(spec.get("default-features", True)),
                "extra": sorted(k for k in spec if k not in not_pin)}
        else:
            raise InstrumentError(f"Cargo.toml: dependency {crate} is neither a string nor a table")
    return out


def dep_differences(head_text: str, cargo_toml_text: str) -> list[str]:
    """Why the ``:dep`` head and the manifest's ``[dependencies]`` do not carry the same
    pins: one string per difference, none when they agree. Agreement = the same crates,
    each declared once in the head, each with the same exact requirement, the same
    features and the same default-features."""
    names = [match.group(1) for match in DEP_LINE_RE.finditer(head_text)]
    try:
        head = dep_specs(head_text)
    except PinError as exc:
        return [f"head: {exc}"]
    try:
        manifest = manifest_deps(cargo_toml_text)
    except InstrumentError as exc:
        return [f"manifest: {exc}"]
    diffs = []
    for crate in sorted(set(names)):
        if names.count(crate) > 1:
            diffs.append(f"{crate}: declared {names.count(crate)} times in the head")
    for crate in sorted(set(head) | set(manifest)):
        if crate not in head:
            diffs.append(f"{crate}: in the manifest, not in the head")
            continue
        if crate not in manifest:
            diffs.append(f"{crate}: in the head, not in the manifest")
            continue
        h, m = head[crate], manifest[crate]
        if h["extra"] or m["extra"]:
            diffs.append(f"{crate}: keys outside a registry pin (head {h['extra']}, "
                         f"manifest {m['extra']})")
        if h["req"] is None or m["req"] is None:
            diffs.append(f"{crate}: no registry version (head {h['req']!r}, manifest {m['req']!r})")
        else:
            if h["req"] != m["req"]:
                diffs.append(f"{crate}: head {h['req']!r} vs manifest {m['req']!r}")
            if not (_is_exact(h["req"]) and _is_exact(m["req"])):
                diffs.append(f"{crate}: {h['req']!r} is not an exact requirement (\"=x.y.z\")")
        if sorted(h["features"]) != sorted(m["features"]):
            diffs.append(f"{crate}: features {h['features']} vs {m['features']}")
        if h["default_features"] != m["default_features"]:
            diffs.append(f"{crate}: default-features {h['default_features']} vs "
                         f"{m['default_features']}")
    return diffs


def head_matches_manifest(head_text: str, cargo_toml_text: str) -> bool:
    """True when ``dep_differences`` is empty. Two empty sides agree (nothing pinned on
    either side); the CLI does not ask when the notebook has no ``:dep`` line at all."""
    return not dep_differences(head_text, cargo_toml_text)


# ---- the notebook ---------------------------------------------------------------------

def _text(value: Any) -> str:
    """A notebook field nbformat stores as a string or as a list of lines."""
    if isinstance(value, list):
        return "".join(str(item) for item in value)
    return "" if value is None else str(value)


def _read_notebook(nb_path: Any) -> list[dict]:
    try:
        with open(nb_path, "rb") as handle:
            notebook = json.loads(handle.read().decode("utf-8"))
    except OSError as exc:
        raise InstrumentError(f"notebook unreadable: {nb_path}: {exc.strerror or exc}") from None
    except (UnicodeDecodeError, ValueError) as exc:
        raise InstrumentError(f"notebook is not JSON (UTF-8): {nb_path}: {exc}") from None
    cells = notebook.get("cells") if isinstance(notebook, dict) else None
    if not isinstance(cells, list) or not all(isinstance(cell, dict) for cell in cells):
        raise InstrumentError(f"not a notebook (no cells list): {nb_path}")
    return cells


def _describe_output(output: dict) -> str:
    kind = output.get("output_type")
    if kind == "stream":
        return f"stream/{output.get('name')}: {_text(output.get('text'))[:200]!r}"
    if kind in ("execute_result", "display_data"):
        data = output.get("data")
        mimes = sorted(data) if isinstance(data, dict) else []
        return f"{kind} mime={mimes}"
    if kind == "error":
        return f"error {output.get('ename', '')}: {str(output.get('evalue', ''))[:200]}"
    return str(kind)


def _committed(cells: list[dict]) -> list[tuple[int, str, list[str]]]:
    out = []
    for index, cell in enumerate(cells):
        if cell.get("cell_type") != "code":
            continue
        outputs = cell.get("outputs") or []
        if not isinstance(outputs, list) or not all(isinstance(o, dict) for o in outputs):
            raise InstrumentError(f"cell {index}: outputs is not a list of output objects")
        stdout = "".join(_text(o.get("text")) for o in outputs
                         if o.get("output_type") == "stream" and o.get("name") == "stdout")
        others = [_describe_output(o) for o in outputs
                  if not (o.get("output_type") == "stream" and o.get("name") == "stdout")]
        out.append((index, stdout, others))
    return out


def committed_stdout(nb_path: Any) -> list[tuple[int, str, list[str]]]:
    """The code cells of a notebook, in order: ``(cell_index, stdout, other_outputs)``.
    ``cell_index`` is the position of the cell in the notebook, markdown cells counted,
    base 0. ``stdout`` concatenates its ``stream`` outputs named ``stdout``, in order.
    ``other_outputs`` describes everything else it committed — a stderr stream, an
    ``execute_result``, a ``display_data``, an ``error``: such a page is not comparable
    on stdout alone. InstrumentError when the notebook cannot be read."""
    return _committed(_read_notebook(nb_path))


def _dep_head(cells: list[dict]) -> tuple[str | None, list[int]]:
    """``(the :dep lines of the notebook in order, None when it has none; the code cells
    that carry one outside the first code cell)`` — every ``:dep`` goes at the top of the
    first code cell, once."""
    first_code = next((i for i, c in enumerate(cells) if c.get("cell_type") == "code"), None)
    lines: list[str] = []
    misplaced: list[int] = []
    for index, cell in enumerate(cells):
        if cell.get("cell_type") != "code":
            continue
        source = _text(cell.get("source"))
        found = [match.group(0).strip() for match in DEP_LINE_RE.finditer(source)]
        if found and index != first_code:
            misplaced.append(index)
        lines.extend(found)
    return ("\n".join(lines) + "\n") if lines else None, misplaced


def dep_head(nb_path: Any) -> tuple[str | None, list[int]]:
    """``_dep_head`` of the notebook at ``nb_path`` (see it)."""
    return _dep_head(_read_notebook(nb_path))


# ---- the frames of the reference's stdout ---------------------------------------------

def _marker_regex(marker: str) -> re.Pattern[str]:
    if not isinstance(marker, str) or marker.count("{}") != 1:
        raise ValueError("marker must be a template with exactly one {} placeholder")
    return re.compile("^" + re.escape(marker).replace(re.escape("{}"), r"(\d+)") + r"(?:\r?\n|\Z)",
                      re.M)


class Frames(dict):
    """``index -> text`` plus what the scan found. ``order``: the frame indices as the
    reference printed them. ``problems``: ``(kind, message)`` pairs, kind ``out-of-order``,
    ``duplicated``, ``unknown`` (an index outside ``known``), ``unframed`` (stdout before
    the first frame) or ``none`` (no frame at all). ``unframed``: that leading text."""
    order: list[int]
    problems: list[tuple[str, str]]
    unframed: str

    def __init__(self, frames: dict[int, str], order: list[int],
                 problems: list[tuple[str, str]], unframed: str):
        super().__init__(frames)
        self.order = order
        self.problems = problems
        self.unframed = unframed


def split_frames(stdout: str, marker: str = DEFAULT_MARKER,
                 known: Iterable[int] | None = None) -> Frames:
    """Split the reference's stdout on its frame lines: ``{index: text}``, the text being
    that cell's stdout byte for byte. Frame lines are excluded and never normalised — a
    frame line may end with CRLF; the content may not differ from the committed text by so
    much as a line ending. A line outside the frame grammar stays content: a marker glued
    to the text before it is a missing newline in the reference, not a frame. The returned
    dict also carries ``order``, ``problems`` and ``unframed`` (see Frames); a duplicated
    frame keeps its first text and is reported, never merged. With ``known`` (the code
    cells of the notebook) a frame outside it is reported as ``unknown``."""
    regex = _marker_regex(marker)
    marks = list(regex.finditer(stdout))
    frames: dict[int, str] = {}
    order: list[int] = []
    problems: list[tuple[str, str]] = []
    unframed = stdout[:marks[0].start()] if marks else stdout
    if unframed:
        problems.append(("unframed", f"{len(unframed)} chars of stdout outside any frame, "
                                     f"before the first marker"))
    if not marks:
        problems.append(("none", "no frame in stdout"))
    counts: dict[int, int] = {}
    for k, match in enumerate(marks):
        index = int(match.group(1))
        end = marks[k + 1].start() if k + 1 < len(marks) else len(stdout)
        order.append(index)
        counts[index] = counts.get(index, 0) + 1
        if index not in frames:
            frames[index] = stdout[match.end():end]
    for index in sorted(counts):
        if counts[index] > 1:
            problems.append(("duplicated", f"frame {index} printed {counts[index]} times "
                                            f"(the first text is compared)"))
    if order != sorted(order):
        problems.append(("out-of-order", "frames out of order: " + ", ".join(map(str, order))))
    if known is not None:
        for index in sorted(set(order) - set(known)):
            problems.append(("unknown", f"frame {index} matches no code cell"))
    return Frames(frames, order, problems, unframed)


# ---- the comparison -------------------------------------------------------------------

class Run(NamedTuple):
    """One execution of the reference: its exit code (None = it exceeded its time budget),
    its stdout and stderr decoded as UTF-8 (an invalid byte becomes U+FFFD, so it shows
    in a difference instead of aborting the comparison), its duration in seconds."""
    returncode: int | None
    stdout: str
    stderr: str
    seconds: float


def first_diff(expected: str, got: str) -> dict | None:
    """``{"line", "expected", "got"}`` for the first line that differs (1-based; a side
    that has no such line reads None), or None when the texts are equal."""
    e, g = expected.split("\n"), got.split("\n")
    for k in range(max(len(e), len(g))):
        a = e[k] if k < len(e) else None
        b = g[k] if k < len(g) else None
        if a != b:
            return {"line": k + 1, "expected": a, "got": b}
    return None


def repr_diff(expected: str, got: str, limit: int = DIFF_LINE_LIMIT) -> list[str]:
    """A unified diff, one ``repr`` per line so that trailing spaces show (the SW-04 probe
    report's form), cut to ``limit`` lines."""
    e, g = expected.split("\n"), got.split("\n")
    out: list[str] = []
    lines = difflib.unified_diff([repr(x) for x in e], [repr(x) for x in g],
                                 "committed", "reference", lineterm="", n=1)
    for k, line in enumerate(lines):
        if k >= limit:
            out.append(f"... ({k} diff lines shown of more)")
            break
        out.append(line)
    return out


def compare(expected: list[tuple[int, str, list[str]]], runs: list,
            marker: str = DEFAULT_MARKER) -> dict:
    """The verdict, as a JSON-serialisable dict. ``expected`` is ``committed_stdout``'s
    list; ``runs`` the ``Run`` records of ``run_reference`` (plain 4-tuples are accepted).

    PASS iff every code cell's frame is IDENTICAL on the first run, the stdout is the same
    on every run, no frame is missing, duplicated, out of order or without a code cell,
    no stdout escapes the frames, the notebook committed nothing but stdout, the reference
    exited 0 and wrote nothing on stderr on every run. Each breach is a string in
    ``problems``; ``cells`` carries, per cell, ``IDENTICAL`` / ``DIFF`` (with the first
    differing line and a repr diff) / ``MISSING``. An empty expectation or no run is an
    InstrumentError: nothing was measured."""
    exp = [(int(index), str(text),
            list(others) if isinstance(others, (list, tuple)) else [str(others)])
           for index, text, others in expected]
    if not exp:
        raise InstrumentError("the notebook has no code cell to compare")
    try:
        rs = [run if isinstance(run, Run) else Run(*run) for run in runs]
    except (TypeError, ValueError):
        raise InstrumentError("each run is (returncode, stdout, stderr, seconds)") from None
    if not rs:
        raise InstrumentError("no run of the reference to compare")
    indices = [index for index, _, _ in exp]
    if len(set(indices)) != len(indices):
        raise InstrumentError("a cell index appears twice in the expectation")
    first = split_frames(rs[0].stdout, marker, known=indices)
    cells = []
    for index, text, cell_others in exp:
        cell = {"index": index, "status": "IDENTICAL", "expected_chars": len(text),
                "got_chars": None, "first_diff": None, "diff": [], "other_outputs": cell_others}
        if index not in first:
            cell["status"] = "MISSING"
        else:
            got = first[index]
            cell["got_chars"] = len(got)
            where = first_diff(text, got)
            if where is not None:
                cell["status"] = "DIFF"
                cell["first_diff"] = where
                cell["diff"] = repr_diff(text, got)
        cells.append(cell)
    missing = [c["index"] for c in cells if c["status"] == "MISSING"]
    differing = [c["index"] for c in cells if c["status"] == "DIFF"]
    identical = len(cells) - len(missing) - len(differing)
    extra = sorted(set(first) - set(indices))
    frame_problems = [p for p in first.problems if p[0] != "unknown"]
    stable = all(run.stdout == rs[0].stdout for run in rs)
    absent = object()
    per_run = [split_frames(run.stdout, marker) for run in rs]
    varying = sorted({index for frames in per_run[1:] for index in set(first) | set(frames)
                      if frames.get(index, absent) != first.get(index, absent)})
    others = [{"cell": index, "output": output} for index, _, cell_others in exp
              for output in cell_others]
    bad_runs = [k for k, run in enumerate(rs) if run.returncode != 0]
    stderr_runs = [k for k, run in enumerate(rs) if run.stderr]
    problems: list[str] = []
    if missing:
        problems.append(f"frames missing {missing}")
    if differing:
        problems.append(f"cells that differ {differing}")
    if extra:
        problems.append(f"frames without a code cell {extra}")
    problems.extend(message for _, message in frame_problems)
    if others:
        problems.append(f"{len(others)} committed output(s) that are not stdout "
                        f"(not comparable stdout-only)")
    if bad_runs:
        problems.append("reference exit code " + ", ".join(
            f"run {k}: {'timeout' if rs[k].returncode is None else rs[k].returncode}"
            for k in bad_runs))
    if stderr_runs:
        problems.append(f"runtime stderr not empty on runs {stderr_runs}")
    if not stable:
        problems.append("output varies between runs" + (f" (cells {varying})" if varying else ""))
    return {
        "pass": not problems and identical == len(cells),
        "problems": problems,
        "marker": marker,
        "identical": identical, "total": len(cells),
        "missing": missing, "differing": differing, "extra": extra,
        "markers_in_order": first.order == indices,
        "cells": cells,
        "runs": len(rs), "returncodes": [run.returncode for run in rs],
        "seconds": [round(run.seconds, 3) for run in rs],
        "stdout_chars": [len(run.stdout) for run in rs],
        "stable": stable, "varying_cells": varying,
        "stderr_runs": stderr_runs,
        "stderr_excerpt": next((run.stderr for run in rs if run.stderr), "")[:STDERR_EXCERPT],
        "other_outputs": others,
        "frame_problems": [{"kind": kind, "message": message} for kind, message in frame_problems],
    }


# ---- the environment of the kernel ----------------------------------------------------

def default_kernelspec_path() -> str | None:
    """The ``rust`` kernelspec Jupyter would start: the first ``kernel.json`` of its
    search path that exists (``JUPYTER_DATA_DIR``, the user's data dir, ``JUPYTER_PATH``,
    the interpreter's and the system data dirs). None when there is none."""
    rel = os.path.join("kernels", KERNEL_NAME, "kernel.json")
    candidates: list[str] = []
    data = os.environ.get("JUPYTER_DATA_DIR")
    if data:
        candidates.append(os.path.join(data, rel))
    if sys.platform == "win32":
        appdata = os.environ.get("APPDATA")
        user = os.path.join(appdata, "jupyter", rel) if appdata else None
    elif sys.platform == "darwin":
        user = os.path.join(os.path.expanduser("~"), "Library", "Jupyter", rel)
    else:
        xdg = (os.environ.get("XDG_DATA_HOME")
               or os.path.join(os.path.expanduser("~"), ".local", "share"))
        user = os.path.join(xdg, "jupyter", rel)
    if user:
        candidates.append(user)
    for root in os.environ.get("JUPYTER_PATH", "").split(os.pathsep):
        if root:
            candidates.append(os.path.join(root, rel))
    prefixes = (sys.prefix,) if sys.platform == "win32" else (sys.prefix, "/usr/local", "/usr")
    for prefix in prefixes:
        candidates.append(os.path.join(prefix, "share", "jupyter", rel))
    for candidate in candidates:
        if os.path.isfile(candidate):
            return candidate
    return None


def _read_kernelspec(kernelspec_path: Any) -> dict:
    try:
        with open(kernelspec_path, "rb") as handle:
            spec = json.loads(handle.read().decode("utf-8"))
    except OSError as exc:
        raise InstrumentError(f"kernelspec unreadable: {kernelspec_path}: "
                              f"{exc.strerror or exc}") from None
    except (UnicodeDecodeError, ValueError) as exc:
        raise InstrumentError(f"kernelspec is not JSON: {kernelspec_path}: {exc}") from None
    if not isinstance(spec, dict):
        raise InstrumentError(f"kernelspec is not an object: {kernelspec_path}")
    return spec


def _lookup_table(base: dict) -> dict:
    """The names a placeholder may address: the base environment (upper-cased keys on
    Windows, where ``Path`` and ``PATH`` are one variable)."""
    return {key.upper(): value for key, value in base.items()} if os.name == "nt" else base


def _expand(value: str, base: dict) -> str:
    """What Jupyter hands the kernel for one entry of the block: a ``string.Template``
    substitution over the BASE environment — ``${NAME}`` and ``$NAME``, ``$$`` a dollar,
    an ill-formed ``$`` left alone; the block cannot name another of its own entries
    (jupyter_client 8, provisioner_base). Stricter on one point: a placeholder the base
    cannot fill is an InstrumentError, where Jupyter leaves it literal — an unexpanded
    ``${PATH}`` would hand the kernel a broken toolchain without a word."""
    lookup = _lookup_table(base)
    windows = os.name == "nt"

    def filled(match) -> bool:
        name = match.group("braced") or match.group("named")
        return name is None or (name.upper() if windows else name) in lookup

    def fill(match) -> str:
        if match.group("escaped"):
            return "$"
        name = match.group("braced") or match.group("named")
        if name is None:                      # an ill-formed delimiter: unchanged
            return match.group(0)
        return str(lookup[name.upper() if windows else name])

    for match in Template.pattern.finditer(value):
        if not filled(match):
            name = match.group("braced") or match.group("named")
            raise InstrumentError(f"kernelspec env refers to ${{{name}}}, absent from the "
                                  f"base environment")
    return Template.pattern.sub(fill, value)


def kernel_env(kernelspec_path: Any = None, base_env: dict | None = None) -> dict[str, str]:
    """The environment evcxr gets: ``base_env`` (a copy of ``os.environ`` by default)
    under the ``env`` block of the kernelspec, each ``${NAME}`` placeholder expanded from
    that base — the way Jupyter starts the kernel (see ``_expand``). The kernelspec is
    ``kernelspec_path`` or the first on the kernel search path. No path of any seat is
    built in here: the block is read, never assumed. InstrumentError when the kernelspec
    is missing or broken, or when the base cannot fill a placeholder."""
    base = dict(os.environ if base_env is None else base_env)
    path = default_kernelspec_path() if kernelspec_path is None else os.fspath(kernelspec_path)
    if path is None:
        raise InstrumentError("no rust kernelspec on the kernel search path: pass kernelspec_path")
    env = _read_kernelspec(path).get("env") or {}
    if not isinstance(env, dict):
        raise InstrumentError(f"kernelspec {path}: `env` must be an object")
    out = dict(base)
    for key, value in env.items():
        if not isinstance(key, str) or not isinstance(value, str):
            raise InstrumentError(f"kernelspec {path}: env {key!r} must map a string to a string")
        if os.name == "nt":  # one entry per name: the block overrides, it does not duplicate
            for old in [k for k in out if k != key and k.lower() == key.lower()]:
                del out[old]
        out[key] = _expand(value, base)
    return out


# ---- the reference program: build and run ---------------------------------------------

def _decode(data: Any) -> str:
    if data is None:
        return ""
    if isinstance(data, bytes):
        return data.decode("utf-8", "replace")
    return str(data)


def _builders_running(runner) -> bool:
    """True when a ``cargo`` or ``rustc`` process runs on this host — and True as well when
    the probe itself fails: a host one cannot read is treated as busy, for a bounded
    time (``tasklist`` on Windows, ``ps`` elsewhere)."""
    if os.name == "nt":
        argv, images = ["tasklist", "/FO", "CSV", "/NH"], set(BUILDER_IMAGES)
    else:
        argv, images = ["ps", "-eo", "comm="], {name[:-4] for name in BUILDER_IMAGES}
    try:
        proc = runner(argv, capture_output=True, encoding="utf-8", errors="replace",
                      stdin=subprocess.DEVNULL)
    except OSError:
        return True
    if proc.returncode != 0:
        return True
    for line in _decode(proc.stdout).splitlines():
        # tasklist /FO CSV: "cargo.exe","1234",… ; ps -eo comm=: a name, at times a path
        if os.name == "nt":
            name = line.split(",", 1)[0].strip().strip('"')
        else:
            name = os.path.basename(line.strip())
        if name.lower() in images:
            return True
    return False


def _run_logged(runner, argv: list[str], env: dict, log, cwd=None):
    try:
        return runner(argv, env=env, cwd=cwd, stdin=subprocess.DEVNULL,
                      stdout=log, stderr=subprocess.STDOUT)
    except OSError as exc:
        raise InstrumentError(f"{argv[0]}: {exc.strerror or exc} — is it on the PATH of the "
                              f"kernelspec environment?") from None


def build(manifest_path: Any, log_path: Any, env: dict, target_dir: Any = None,
          wait_for_other_builds: bool = True, runner=subprocess.run, *,
          sleep=time.sleep, max_waits: int = BUILD_WAIT_TRIES,
          wait_seconds: float = BUILD_WAIT_SECONDS, cargo: str = "cargo",
          rustc: str = "rustc") -> subprocess.CompletedProcess:
    """Release-build the reference project with cargo under ``env`` (the kernelspec
    environment), one build at a time: while a cargo or rustc process runs on the host
    the build waits ``wait_seconds``, at most ``max_waits`` times, then builds anyway —
    the probe's build.sh. ``target_dir`` becomes ``CARGO_TARGET_DIR`` (a shared directory
    keeps the crates warm). When a ``Cargo.lock`` exists beside the manifest the build
    passes ``--locked``, so the resolved transitive set of an earlier build is frozen
    rather than re-resolved; without a lock the first build resolves it (fetching crates
    on a cold cache — only the direct requirements are pinned by the manifest). Everything
    cargo prints is appended to ``log_path``, closed by ``BUILD_EXIT=<code>
    BUILD_SECONDS=<n> TARGET_DIR=<dir>`` then ``LOCK_SHA256_12=<12 hex>`` (or ``<none>``
    when no ``Cargo.lock`` exists after the build). Returns cargo's result; a
    non-zero code raises BuildError, so the binary of an earlier build is never compared
    in place of this one."""
    manifest = os.fspath(manifest_path)
    if not os.path.isfile(manifest):
        raise InstrumentError(f"manifest not found: {manifest}")
    env = dict(env)
    target = os.fspath(target_dir) if target_dir else env.get("CARGO_TARGET_DIR")
    if target:
        env["CARGO_TARGET_DIR"] = target
    log_file = os.fspath(log_path)
    os.makedirs(os.path.dirname(os.path.abspath(log_file)), exist_ok=True)
    with open(log_file, "ab") as log:
        waited = 0
        while wait_for_other_builds and waited < max_waits and _builders_running(runner):
            waited += 1
            log.write(f"waiting: another cargo/rustc is running ({waited})\n".encode("utf-8"))
            log.flush()
            sleep(wait_seconds)
        if wait_for_other_builds and waited and waited >= max_waits:
            log.write(f"waited the full {max_waits} probes: building anyway\n".encode("utf-8"))
        for tool in (cargo, rustc):
            _run_logged(runner, [tool, "--version"], env, log)
        started = time.perf_counter()
        lock = os.path.join(os.path.dirname(os.path.abspath(manifest)), "Cargo.lock")
        argv = [cargo, "build", "--release"]
        if os.path.isfile(lock):
            argv.append("--locked")
        argv.append("--manifest-path")
        argv.append(manifest)
        proc = _run_logged(runner, argv, env, log)
        elapsed = time.perf_counter() - started
        log.write(f"BUILD_EXIT={proc.returncode} BUILD_SECONDS={elapsed:.0f} "
                  f"TARGET_DIR={target or '<cargo default>'}\n".encode("utf-8"))
        log.write(f"LOCK_SHA256_12={_sha256_12(lock) if os.path.isfile(lock) else '<none>'}\n"
                  .encode("utf-8"))
    if proc.returncode != 0:
        raise BuildError(proc.returncode, log_file)
    return proc


def run_reference(binary: Any, args: list[str], env: dict, runs: int,
                  runner=subprocess.run, *, cwd: Any = None,
                  timeout: float | None = None) -> list[Run]:
    """Run the reference ``runs`` times with ``args``, under ``env``, from ``cwd``, and
    decode each run (see Run). A run over ``timeout`` seconds is recorded with a None
    exit code instead of hanging the kit. InstrumentError when ``runs`` is below 1, when
    the binary is not there, or when it cannot be started."""
    if isinstance(runs, bool) or not isinstance(runs, int) or runs < 1:
        raise InstrumentError("runs must be an integer of at least 1")
    binary = os.fspath(binary)
    if not os.path.isfile(binary):
        raise InstrumentError(f"reference binary not found: {binary}")
    budget = timeout if (timeout and timeout > 0) else None
    out: list[Run] = []
    for _ in range(runs):
        started = time.perf_counter()
        try:
            proc = runner([binary, *args], env=env, cwd=cwd, stdin=subprocess.DEVNULL,
                          capture_output=True, timeout=budget)
            out.append(Run(proc.returncode, _decode(proc.stdout), _decode(proc.stderr),
                           time.perf_counter() - started))
        except subprocess.TimeoutExpired as exc:
            out.append(Run(None, _decode(exc.stdout),
                           f"[reference killed after {budget} s]\n" + _decode(exc.stderr),
                           time.perf_counter() - started))
        except OSError as exc:
            raise InstrumentError(f"{binary}: {exc.strerror or exc}") from None
    return out


def reference_binary(manifest_text: str, target_dir: Any, binary: Any = "auto") -> str:
    """``binary`` unless it is ``auto``: then ``<target-dir>/release/<name>[.exe]``, the
    name cargo gives the build of this manifest (its single ``[[bin]]``, else its package).
    InstrumentError when that file is not there."""
    if binary != "auto":
        return os.fspath(binary)
    doc = _toml(manifest_text)
    package = doc.get("package")
    name = package.get("name") if isinstance(package, dict) else None
    bins = doc.get("bin") or []
    if isinstance(bins, list) and len(bins) > 1:
        raise InstrumentError("the manifest declares several binaries: pass --binary")
    if isinstance(bins, list) and bins and isinstance(bins[0], dict):
        name = bins[0].get("name") or name
    if not name:
        raise InstrumentError("the manifest names neither a package nor a binary")
    suffix = ".exe" if os.name == "nt" else ""
    path = os.path.normpath(os.path.join(os.fspath(target_dir), "release", name + suffix))
    if not os.path.isfile(path):
        raise InstrumentError(f"reference binary not found: {path}")
    return path


# ---- the report and the CLI -----------------------------------------------------------

def _show(value: Any) -> str:
    return "<end of output>" if value is None else repr(value)


def render_report(result: dict) -> str:
    """The text report, the shape of the SW-04 probe report, closed by ONE ``RESULT:`` line
    (``PASS — …`` or ``FAIL — <the problems>``). Pure: everything it prints is in
    ``result``."""
    notebook = result.get("notebook") or "<notebook>"
    stem = os.path.splitext(os.path.basename(notebook))[0]
    when = result.get("generated_utc")
    lines = [f"{stem} reference comparison" + (f" - {when}" if when else "")]
    lines.append(f"notebook : {notebook}")
    if result.get("binary"):
        fingerprint = result.get("binary_sha256_12")
        lines.append(f"binary   : {result['binary']}" + (
            f" (mtime {result['binary_mtime_utc']}, sha256[:12] {fingerprint})"
            if fingerprint else ""))
    lock = result.get("lock_sha256_12")
    if lock is not None:
        lines.append(f"lock     : sha256[:12] {lock} (resolved transitive set)")
    head = result.get("head_check")
    if head is not None:
        if not head["applicable"]:
            lines.append("head/manifest: not applicable (no :dep line in the notebook)")
        elif head["agree"]:
            lines.append("head/manifest: AGREE (" + ", ".join(head["pins"]) + ")")
        else:
            lines.append("head/manifest: DIFFER: " + "; ".join(head["differences"]))
    runs = result["runs"]
    exit_code = "timeout" if result["returncodes"][0] is None else result["returncodes"][0]
    lines.append(f"runs={runs}; run 0: exit={exit_code}, "
                 f"{result['seconds'][0] * 1000:.0f} ms, stdout {result['stdout_chars'][0]} chars, "
                 f"markers in order {result['markers_in_order']}")
    others = result["other_outputs"]
    committed = "; ".join(f"cell {o['cell']}: {o['output']}" for o in others)
    lines.append("committed non-stdout outputs: " + ("none" if not others else committed))
    lines.append("--- per cell (index = notebook cell position)")
    for cell in result["cells"]:
        index = cell["index"]
        if cell["status"] == "MISSING":
            lines.append(f"cell {index:2d}: MISSING (no frame in the reference output)")
        elif cell["status"] == "IDENTICAL":
            note = "no output" if cell["expected_chars"] == 0 else f"{cell['expected_chars']} chars"
            lines.append(f"cell {index:2d}: IDENTICAL ({note})")
        else:
            where = cell["first_diff"]
            lines.append(f"cell {index:2d}: DIFFERS (committed {cell['expected_chars']} chars, "
                         f"reference {cell['got_chars']} chars); first differing line "
                         f"{where['line']}: committed {_show(where['expected'])} vs "
                         f"reference {_show(where['got'])}")
            lines.extend("    " + line for line in cell["diff"])
    if result["extra"]:
        lines.append(f"reference frames without a code cell: {result['extra']}")
    for problem in result["frame_problems"]:
        lines.append(f"frame problem ({problem['kind']}): {problem['message']}")
    if result["stderr_runs"]:
        lines.append("runtime stderr: NOT EMPTY on runs " + str(result["stderr_runs"]))
        lines.extend("    " + line for line in result["stderr_excerpt"].splitlines())
    else:
        lines.append("runtime stderr: empty on every run")
    lines.append(f"stability over {runs} runs: "
                 + ("every cell identical on each run" if result["stable"] else
                    "OUTPUT VARIES BETWEEN RUNS" + (f" (cells {result['varying_cells']})"
                                                    if result["varying_cells"] else "")))
    identical, total = result["identical"], result["total"]
    if result["pass"]:
        lines.append(f"RESULT: PASS — {identical}/{total} code cells IDENTICAL; exit code "
                     f"{result['returncodes'][0]}; stable over {runs} runs; stderr empty")
    else:
        lines.append(f"RESULT: FAIL — {identical}/{total} code cells IDENTICAL; "
                     + "; ".join(result["problems"]))
    return "\n".join(lines) + "\n"


def _read_text(path: Any) -> str:
    try:
        with open(path, "rb") as handle:
            return handle.read().decode("utf-8")
    except OSError as exc:
        raise InstrumentError(f"unreadable file {path}: {exc.strerror or exc}") from None
    except UnicodeDecodeError:
        raise InstrumentError(f"not UTF-8 text: {path}") from None


def _tail(path: str, lines: int) -> str:
    try:
        with open(path, "rb") as handle:
            text = handle.read().decode("utf-8", "replace")
    except OSError:
        return ""
    return "\n".join(text.splitlines()[-lines:])


def _sha256_12(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        digest.update(handle.read())
    return digest.hexdigest()[:12]


def main(argv: list[str] | None = None, *, runner=subprocess.run, sleep=time.sleep) -> int:
    """The CLI (see the module docstring). Returns 0 PASS, 1 FAIL, 2 usage or instrument
    error. ``runner`` and ``sleep`` are injected by the tests."""
    for stream in (sys.stdout, sys.stderr):  # a pipe or a file gets UTF-8 and LF, never a crash
        if hasattr(stream, "reconfigure") and not stream.isatty():
            stream.reconfigure(encoding="utf-8", newline="\n")
    parser = argparse.ArgumentParser(
        prog="nb_coder_dep_page.py",
        description="Compare the stdout of a Rust reference program, cell by cell, with the "
                    "committed stdout of a Python notebook.")
    parser.add_argument("--nb", required=True,
                        help="the notebook whose committed stdout is expected")
    parser.add_argument("--manifest", required=True, help="the reference project's Cargo.toml")
    parser.add_argument("--binary", default="auto",
                        help="the reference binary, or 'auto' = <target-dir>/release/<name> "
                             "read from the manifest (default)")
    parser.add_argument("--runs", type=int, default=20, help="runs of the reference (default 20)")
    parser.add_argument("--arg", action="append", default=[], metavar="ARG",
                        help="an argument of the reference binary (repeatable); a value that "
                             "starts with a dash is written --arg=-x")
    parser.add_argument("--kernelspec",
                        help="the rust kernel.json (default: the kernel search path)")
    parser.add_argument("--target-dir", help="CARGO_TARGET_DIR of the build (default: the "
                                             "kernelspec env, else <manifest dir>/target)")
    parser.add_argument("--build-log", help="where cargo's output goes (default: "
                                            "<target-dir>/nb_coder_dep_page.build.log)")
    parser.add_argument("--cwd", help="working directory of the reference runs (default: the "
                                      "notebook's directory)")
    parser.add_argument("--timeout", type=float, default=600,
                        help="seconds allowed to each run of the reference "
                             "(default 600; 0 = no limit)")
    parser.add_argument("--no-build", action="store_true", help="do not build: the binary is there")
    parser.add_argument("--no-wait", action="store_true",
                        help="do not wait for another cargo/rustc build")
    parser.add_argument("--json", dest="json_path",
                        help="also write the structured result to this file")
    args = parser.parse_args(argv)
    if args.runs < 1:
        parser.error("--runs must be at least 1")

    try:
        cells = _read_notebook(args.nb)
        expected = _committed(cells)
        if not expected:
            raise InstrumentError(f"the notebook has no code cell: {args.nb}")
        manifest_text = _read_text(args.manifest)
        head, misplaced = _dep_head(cells)
        head_check: dict = {"applicable": head is not None, "agree": None,
                            "differences": [], "pins": []}
        if head is not None:
            differences = dep_differences(head, manifest_text)
            differences += [f"cell {index}: carries a :dep line — all of them go at the top of "
                            f"the first code cell, once" for index in misplaced]
            head_check.update(agree=not differences, differences=differences)
            if not differences:
                head_check["pins"] = [f"{crate} {spec['req']}"
                                      for crate, spec in dep_specs(head).items()]
        env = kernel_env(args.kernelspec)
        manifest_dir = os.path.dirname(os.path.abspath(args.manifest))
        target_dir = (args.target_dir or env.get("CARGO_TARGET_DIR")
                      or os.path.join(manifest_dir, "target"))
        build_log = args.build_log or os.path.join(target_dir, "nb_coder_dep_page.build.log")
        if not args.no_build:
            build(args.manifest, build_log, env, target_dir=target_dir,
                  wait_for_other_builds=not args.no_wait, runner=runner, sleep=sleep)
        binary = reference_binary(manifest_text, target_dir, args.binary)
        cwd = args.cwd or os.path.dirname(os.path.abspath(args.nb))
        if not os.path.isdir(cwd):
            raise InstrumentError(f"working directory not found: {cwd}")
        runs = run_reference(binary, args.arg, env, args.runs, runner=runner, cwd=cwd,
                             timeout=args.timeout)
        result = compare(expected, runs)
        result["head_check"] = head_check
        if head_check["applicable"] and not head_check["agree"]:
            result["pass"] = False
            result["problems"].insert(0, "head and manifest do not carry the same pins: "
                                       + "; ".join(head_check["differences"]))
        mtime = os.path.getmtime(binary)
        lock_path = os.path.join(manifest_dir, "Cargo.lock")
        result.update(
            notebook=os.path.abspath(args.nb), binary=binary,
            binary_mtime_utc=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(mtime)),
            binary_sha256_12=_sha256_12(binary), generated_utc=utc_now(),
            lock_path=lock_path,
            lock_sha256_12=_sha256_12(lock_path) if os.path.isfile(lock_path) else None)
        if args.json_path:
            with open(args.json_path, "w", encoding="utf-8", newline="\n") as handle:
                json.dump(result, handle, ensure_ascii=False, indent=1)
                handle.write("\n")
    except BuildError as exc:
        print(f"INSTRUMENT ERROR (exit 2): {exc}", file=sys.stderr)
        tail = _tail(exc.log_path, 15)
        if tail:
            print(f"--- build log, last 15 lines ({exc.log_path}) ---\n{tail}", file=sys.stderr)
        return EXIT_ERROR
    except InstrumentError as exc:
        print(f"INSTRUMENT ERROR (exit 2): {exc}", file=sys.stderr)
        return EXIT_ERROR
    except OSError as exc:  # the verdict could not be written or the binary read: none printed
        print(f"INSTRUMENT ERROR (exit 2): {exc.strerror or exc}: {getattr(exc, 'filename', '')}",
              file=sys.stderr)
        return EXIT_ERROR
    print(render_report(result), end="")
    return EXIT_PASS if result["pass"] else EXIT_FAIL


if __name__ == "__main__":
    sys.exit(main())
