#!/usr/bin/env python3
# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Copied verbatim from jsboige/vllm @ 7a09e1caec22441d9402ab25a222206c8905bfe1
# original path: myia_vllm/scripts/adoption/nb_coder/nb_coder_integrate.py
# Source of truth is THIS tree since the 22/11 cutover (#4781): fix bugs here. The
# jsboige/vllm copy is frozen at the SHA above: never re-copy it over this tree.
# -----------------------------------------------------------------------------
"""nb-coder repo integration — the CI guards a NEW port notebook trips, fixed
deterministically before the PR is pushed (jsboige/vllm, 21/11).

Measured (CoursIA#27829 head 05541d13, #27835 head 7ddca46e, lot-1 fixes
#27803/#27804/#27805, and po-2028:claudish's 14 C# port PRs of the 18/11):
every nb_coder port PR failed blocking guards and waited one Hermes review
cycle (~1 h) for remedies a deterministic pass applies itself:

  1. ``readme-notebook-coverage`` — the new notebook has no row in its folder's
     README (folder convention in force). Fix: a twin link appended on the
     source twin's own README line, mirroring that line's label convention
     (measured shapes: bare `[C#] · [Python]` -> `[Rust]`; `· [jumeau C#]` ->
     `· [jumeau Rust]`; inside a `(+ ...)` group -> bare; po-2028 folders use
     `[Version C#]` -> `[Version Rust]`, and Complexity-style `[X C#]` ->
     `[X Rust]` -- always the folder's own word, never ours).
  2. ``check-nav-chain`` ``orphan_entry`` — the new notebook has no inbound
     navigation edge. Fix: link it from the Python twin's Navigation cell (an
     edge is a link in a nav context — ``_looks_nav`` in the repo's guard: nav
     keyword in the link, nav marker on the line, or any link in a cell that
     contains the word "navigation").
  3. Consequence of 2: editing the twin's markdown breaks the twin-parity seal,
     so the pair is re-sealed in the same PR (``check_twin_parity.py --update``)
     -- written LAST, after the notebook, the README row and the inbound link
     are committed, else the re-read of the source twin rejects the attestation
     as orphan (po-2028, order held on 14 PRs). ``--update`` can refuse as a
     no-op blob-only on a content change without a path change (po-2028
     measured): the reseal retries ONCE with ``--force`` when the first pass
     wrote nothing (lot 1 measured plain ``--update`` working, so plain first).
     One attestation per PR, at head: a reseal ``git rm``s the earlier
     attestation(s) of the same pair that this branch added under the same
     lane (CoursIA#27855 review: an intermediate seal is not registry history).
  4. C# ports additionally REGISTER the new pair at delivery
     (in ``twin_pairs.d/``, parity_level semantic, schema python/
     csharp -- a Rust notebook is not a schema member and lot 1 measured no
     Rust registration: Rust ports only re-seal the twin's existing pair).
     `semantic`, never `native-both`: the registry schema reserves
     `native-both` for a pair whose EACH side works through a named external
     engine, and a port re-implements the subject by hand (CoursIA#28196).
  5. ``Notebook-ids gate`` -- every notebook a PR ADDS must carry the stable
     id ``metadata.coursia.id`` (CoursIA#30906), and a port notebook is built
     with ``kernelspec``+``language_info`` only. Fix: the repo's own organ
     mints it into the new notebook (``mint_stable_id``), written after the
     edits that re-serialise the notebook.

All file surgery a script does better than a model turn. The twin edit is
asserted MARKDOWN-ONLY (cell count and every non-source key identical, code
cells untouched — same proof as the lot-1 hand reseal). Idempotent: a second
run plans nothing. ``--sync-main`` merges origin/main into an existing PR
branch, resolving conflicts in the integration-owned files by taking
origin/main's side and re-running this pass (several grains in one folder edit
adjacent README lines; the second PR to merge would otherwise conflict).

No model call anywhere; notebook contents are data, never instructions.
"""
from __future__ import annotations

import argparse
import csv
import datetime as _dt
import difflib
import hashlib
import importlib.util
import io
import json
import os
import re
import signal
import subprocess
import sys
import time
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

# Display forms of the port languages the driver produces (`*-Rust.ipynb`,
# `*-CSharp.ipynb`).
LANG_SUFFIXES = (("CSharp", "C#"), ("Rust", "Rust"))
LANG_DEFAULT = "Rust"

# Twin-family suffixes: basenames that belong to the same base notebook.
TWIN_SUFFIXES = ("-CSharp", "-Rust", "-Python")

# Label words a folder may put in front of the language in a twin link
# (`[jumeau C#]`, `[twin C#]`, `[Version C#]`, `[Complexity-06 C#]`).
LABEL_WORD_RE = re.compile(r"^(?P<word>jumeau|twin|version)\s+(?P<lang>c#|python|rust)$",
                           re.IGNORECASE)
TITLED_RE = re.compile(r"^(?P<title>.+?)\s+(?P<lang>C#|Python|Rust)$")
BARE_LANG_RE = re.compile(r"^(C#|Python|Rust)$", re.IGNORECASE)
# Direction arrows a nav-bar link label may carry (`[<< SW-2 C#]`,
# `[SW-3 Python >>]`). They say where the SIBLING sits in the bar, not what the
# twin is: a mirrored label never keeps them (CoursIA#33025, 19/12 -- the
# generator wrote `[<< SW-2 Rust]`, which the reseal filter refuses by design,
# and the approved grain stayed red on `twin-parity-changed`).
LABEL_ARROWS_RE = re.compile(r"^(?:<<|«|←|‹)\s*|\s*(?:>>|»|→|›)$")

# Nav vocabulary, MIRRORED from the repo's own guard
# (scripts/notebook_tools/check_notebook_nav_chain.py). If the guard ever
# widens its vocabulary, this copy must follow -- an edge we do not recognise
# would be re-added (idempotence break), an edge the guard does not recognise
# would leave the PR red.
NAV_KEYWORDS = ("precedent", "précédent", "prec", "préc", "suivant", "suivante",
                "next", "prev", "navigation", "index", ">>", "<<",
                "←", "→", "↑", "↓")
NAV_LINE_MARKERS = ("precedent", "précédent", "suivant", "suivante", "next",
                    "prev", "navigation", ">>", "<<", "←", "→", "↑", "↓")

LINK_RE = re.compile(r"\[([^\]]*)\]\(([^)]+)\)")

GUARD_TIMEOUT_S = 900

# The twin-parity seal (`check_twin_parity.py --update`, then `--check --pair`) reads the
# whole twin registry through the repository's own organ: 61 s measured on a quiet host
# (po-2025, 28/12 05:46Z, a delivery that reached a PR), and PAST the 900 s guard bound at
# 06:00-08:30Z of the same day while four to six grains held their stage 5 together.
# A timed-out seal is not "unmeasured", unlike a timed-out guard: `declare_and_seal` takes
# the Rust declaration back and `rust_side_guard` turns the run red
# (`pr-integration-red:rust-side`) on a build the critic had already approved -- four
# deliveries lost that way on 28/12. The seal gets an hour; the guards keep theirs.
RESEAL_TIMEOUT_S = 3600

# How long the post-deadline read may wait once the guard tree has been killed.
GUARD_KILL_GRACE_S = 30

# Characters a guard row keeps of the guard's output (the END of it, see _tail_with_prefix).
GUARD_TAIL_CAP = 400


def _tail_with_prefix(prefix: str, out: str, cap: int = GUARD_TAIL_CAP) -> str:
    """``prefix`` followed by the END of ``out``, inside ``cap`` characters.

    The last lines of a guard's output are its verdict, so the prefix must eat the head,
    never the tail (28/11 review: ``(prefix + tail)[:cap]`` cut the end of the output)."""
    budget = cap - len(prefix)
    if budget <= 0:
        return prefix[:cap]
    return prefix + (out or "")[-budget:]


# How ``_kill_guard_tree`` reports what it managed to kill, and the words the row uses for it.
# "exited" is the shape measured on 28/11 (10 of 10 trials): the guard child has ALREADY fallen
# when the deadline fires and a grandchild keeps the inherited pipe -- `taskkill /T` then answers
# 128 "not found", because it walks the tree from a LIVE parent. Nothing is killed, and the row
# must not say otherwise.
KILL_HOW = {"tree": "tree killed", "child": "child killed only",
            "exited": "child already exited", "nothing": "nothing killed"}

# Characters a failed kill command's own message keeps in a row. taskkill speaks the locale's
# console code page: decoded as "oem", flattened onto one line.
KILL_DETAIL_CAP = 120


def _kill_detail(text: str) -> str:
    """One capped line: what a failed kill command SAID, fit for a row prefix."""
    flat = " ".join((text or "").split())
    return flat if len(flat) <= KILL_DETAIL_CAP else flat[:KILL_DETAIL_CAP - 1] + "…"


def _timed_out_note(proc: subprocess.CompletedProcess, timeout: float) -> str:
    """What the deadline and the post-kill read actually MEASURED, as the row's prefix.

    The post-kill read usually returns in well under a second once the tree is killed;
    saying "pipe abandoned after 30s" then would claim a hang that did not happen
    (28/11 review). ``kill_how``, ``kill_detail``, ``pipe_abandoned`` and ``grace_wait_s``
    are set by ``run_guard_bounded`` from the kill and the read themselves. A tree kill that
    fell back carries the kill command's own words: an unexplained ``child`` was measured
    once in a busy CI selection (28/11) and never under load (30 of 30 trials), so the next
    occurrence must explain itself instead of being re-investigated."""
    waited = getattr(proc, "grace_wait_s", None)
    if waited is None:
        read = "post-kill read unmeasured"
    elif getattr(proc, "pipe_abandoned", False):
        read = f"pipe abandoned after {waited}s"
    else:
        read = f"pipe closed after {waited}s"
    killed = KILL_HOW.get(getattr(proc, "kill_how", None), "kill unmeasured")
    why = getattr(proc, "kill_detail", None)
    if why:
        killed = f"{killed} [{why}]"
    return f"TimeoutExpired after {timeout:g}s ({killed}, {read}): "


def _taskkill_tree(pid: int) -> tuple[int | None, str]:
    """``taskkill /F /T`` on one pid, as ``(exit code, what it said)``. Never raises."""
    try:
        done = subprocess.run(["taskkill", "/F", "/T", "/PID", str(pid)],
                              capture_output=True, timeout=GUARD_KILL_GRACE_S,
                              stdin=subprocess.DEVNULL)
        said = done.stderr or done.stdout or b""
        return done.returncode, _kill_detail(
            f"taskkill exit {done.returncode}: " + said.decode("oem", "replace"))
    except Exception as e:
        return None, _kill_detail(f"{type(e).__name__}: {e}")


def _kill_guard_tree(proc: subprocess.Popen) -> tuple[str, str | None]:
    """Kill a guard child AND its descendants, so nothing keeps its pipe open.

    Returns what it managed to kill and, when the tree kill fell back, what the kill command
    said about it:
      * ``"tree"``    -- the tree kill succeeded;
      * ``"child"``   -- the tree kill failed and only the child fell: a grandchild that
                         survives is exactly the case where the pipe outlives the grace;
      * ``"exited"``  -- the child was ALREADY gone, so nothing was killed and an orphan
                         holds the pipe (Windows, measured 10 of 10 trials on 28/11: a guard
                         that spawns a grandchild and returns before the deadline). Never on
                         POSIX: the unreaped child keeps its group id, so ``killpg`` still
                         reaches the orphan and the answer is ``"tree"`` (Linux CI, 28/11);
      * ``"nothing"`` -- even the child did not fall."""
    if os.name == "nt":
        if proc.poll() is not None:
            return "exited", None
        rc, said = _taskkill_tree(proc.pid)
        if rc == 0:
            return "tree", None
    else:
        try:
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
            return "tree", None
        except Exception as e:
            said = _kill_detail(f"killpg {type(e).__name__}: {e}")
    try:
        proc.kill()
        return "child", said
    except Exception as e:
        return "nothing", _kill_detail(f"{said}; kill {type(e).__name__}: {e}")


def run_guard_bounded(cmd: list[str], *, cwd, timeout: float = GUARD_TIMEOUT_S,
                      grace: float = GUARD_KILL_GRACE_S) -> subprocess.CompletedProcess:
    """Run a guard script so a grandchild holding its pipe can never wedge the driver.

    ``subprocess.run(..., timeout=T)`` is NOT enough on Windows (po-2028, 27/11): at the
    deadline CPython kills the CHILD and then re-calls ``communicate()`` with NO timeout.
    A grandchild that inherited the stdout handle keeps the pipe open, so that second read
    blocks FOREVER -- the caller sees a live process, zero children (the child was already
    killed), one thread parked in a pipe read and no further write on disk. It happened in
    stage 5 of a delivery: CoursIA#27133's MGS-28 commit was made at 06:51:27Z, the guard
    replay began, and 45 min later the driver was still parked with the branch never
    pushed. The notebook was built AND approved; the PR had to be pushed by hand.

    Three defences, each addressing one half of that shape:
      * ``stdin=DEVNULL`` -- a guard that prompts reads EOF instead of waiting on us;
      * ``stderr=STDOUT`` -- one pipe instead of two, halving the handles a descendant can
        inherit (and keep open past the child's death);
      * a BOUNDED second read after killing the whole TREE (``taskkill /T`` on Windows,
        ``killpg`` elsewhere). A pipe still held past the grace is abandoned, never waited
        on: an unread guard tail is a missing datapoint, a wedged grain is a lost PR.
    """
    popen_kw = {}
    if os.name != "nt":
        popen_kw["start_new_session"] = True   # own process group, killable as a whole
    proc = subprocess.Popen(
        [sys.executable, *cmd], cwd=str(cwd),
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        text=True, encoding="utf-8", errors="replace", **popen_kw)
    try:
        out, _ = proc.communicate(timeout=timeout)
        return subprocess.CompletedProcess(cmd, proc.returncode, out or "", "")
    except subprocess.TimeoutExpired:
        killed, why = _kill_guard_tree(proc)
        read_t0 = time.monotonic()
        try:
            out, _ = proc.communicate(timeout=grace)
            abandoned = False
        except subprocess.TimeoutExpired:
            out = ""      # the pipe outlived the tree: give up, never block
            abandoned = True
        done = subprocess.CompletedProcess(cmd, None, out or "", "")
        done.timed_out = True
        # What the kill and the post-kill read MEASURED, so the report can say it instead
        # of assuming the worst case (28/11 review). ``kill_detail`` is None unless the tree
        # kill fell back.
        done.kill_how = killed
        done.kill_detail = why
        done.pipe_abandoned = abandoned
        done.grace_wait_s = round(time.monotonic() - read_t0, 1)
        return done


# The guards the CI raises on a new notebook, replayed with the exact
# commands the lot-1 review comments published (CoursIA#27803 c.1).
GUARDS = (
    ("check-nav-chain",
     ["scripts/notebook_tools/check_notebook_nav_chain.py", "--check",
      "--diff-base", "origin/main"]),
    ("readme-notebook-coverage",
     ["scripts/ci/check_readme_notebook_coverage.py", "--diff-base",
      "origin/main"]),
    ("twin-parity-changed",
     ["scripts/translation/check_twin_parity_changed.py", "--diff",
      "origin/main...HEAD"]),
    # PR-scoped view of the hot-subset ratchet (CoursIA#15322): names only the
    # translated cells THIS branch drifted, never the debt inherited from main.
    ("translation-drift",
     ["scripts/translation/check_pr_translation_drift.py", "origin/main"]),
)

TWIN_PAIRS_DIR = Path("scripts/notebook_tools/twin_pairs.d")
# The registry has two layouts (CoursIA#31742): flat (`<slug>.yaml` + `<slug>/`) and filed by
# family (`<family>/<slug>.yaml` + `<family>/<slug>/`). In the second a folder can hold both the
# attestations of one pair and the fiches of others: only the file NAME tells them apart.
# Same rule as CoursIA `twin_pairs_layout.AUDIT_NAME_RE`.
ATTESTATION_NAME_RE = re.compile(r"^\d{1,4}-20\d{2}-.*\.yaml$")

# Differential conformance registry of the Rust ports (CoursIA Epic Origami
# #26510, Pli 3): one YAML per triplet, read by the repo's own organ.
RUST_CONFORMANCE_DIR = Path("scripts/notebook_tools/rust_conformance.d")
CONFORMANCE_CHECKER = "scripts/notebook_tools/check_rust_conformance.py"

# Translation tables (hot-subset ratchet, CoursIA#13551): a cell whose
# translations CSV row carries a deposited `text_<lang>` must never be edited
# by this pass -- any source change turns it into SRC_DRIFT on a translated
# row and the repo-wide ratchet goes red (CoursIA#27855 measured: the nav edge
# appended to cell 0 `intro-hierarchy`, deposited in 7 languages). The resync
# is per-cell plus a dual-key translation override, never ours to take.
TRANSLATIONS_DIR = Path("translations")
PERIMETER_FILE = Path("scripts/translation/check_perimeter.py")
# Mirror of check_perimeter.TARGET_LANGS (the repo's single source of truth),
# used only when that file cannot be read.
TARGET_LANGS_FALLBACK = ("en", "es", "ar", "fa", "zh", "ru", "pt")

HARNESS_AUTHOR = "nb-coder"
GIT_IDENTITY = ("-c", f"user.name={HARNESS_AUTHOR}",
                "-c", "user.email=nb-coder@nb-coder.invalid")


def _git(wt: Path, *args: str, timeout: int = 300) -> tuple[int, str]:
    p = subprocess.run(["git", "-C", str(wt), *args], capture_output=True,
                       text=True, encoding="utf-8", errors="replace",
                       timeout=timeout)
    return p.returncode, (p.stdout or p.stderr or "").strip()


# ---------------------------------------------------------------- notebook io

def detect_nb_format(raw: str) -> dict:
    """Byte-faithful dump format of a repo notebook, measured from the file.

    The repo's notebooks are ``ensure_ascii=False, indent=1`` with no trailing
    newline (verified byte-exact on ``Search-03d-WeightedAstar.ipynb`` at
    origin/main); the detection keeps the module honest if another series
    formats differently, and ``apply_nb`` refuses to write when a round-trip
    of the UNCHANGED notebook does not reproduce the original bytes.

    ``ensure_ascii`` is read from the characters, never from a backslash-u
    substring (CoursIA#27900, 22/11): a LaTeX up-arrow command in a markdown
    cell is stored as an ESCAPED backslash followed by ``uparrow``, so the
    substring test answered True on an ``ensure_ascii=False`` file, the
    round-trip failed and the port PR shipped without README row nor nav
    edge. A file holding one raw non-ASCII character cannot have been dumped
    with ``ensure_ascii=True``; a pure-ASCII file is reproduced by True (every
    escape it carries is re-emitted as such).

    ``newline`` is read from the file too (22/11, CoursIA#28003/#28004/#28018):
    the driver writes the built port with ``Path.write_text``, which turns
    every newline into CRLF on Windows. Without it the round-trip of a CRLF
    port failed at byte 1 and the back link (#582) was never applied. JSON
    strings never hold a raw newline, so only the structural ones change.
    """
    m = re.search(r"^\{[\r\n]+( +)\"cells\"", raw, re.MULTILINE)
    indent = len(m.group(1)) if m else 1
    return {"indent": indent,
            "ensure_ascii": raw.isascii(),
            "trailing_nl": raw.endswith("\n"),
            "newline": "\r\n" if "\r\n" in raw else "\n"}


def load_nb(path: Path) -> tuple[dict, dict, str]:
    raw = path.read_bytes().decode("utf-8")
    return json.loads(raw), detect_nb_format(raw), raw


def dump_nb(nb: dict, fmt: dict) -> str:
    out = json.dumps(nb, ensure_ascii=fmt["ensure_ascii"],
                     indent=fmt["indent"]) + ("\n" if fmt["trailing_nl"] else "")
    return out.replace("\n", "\r\n") if fmt.get("newline") == "\r\n" else out


_INSIGNIFICANT_WS = re.compile(r"\s+")


def apply_nb(path: Path, nb: dict, fmt: dict, original_raw: str) -> bool:
    """Write a notebook only if the format round-trips: the unchanged parse must
    reproduce the original bytes, else the edit would silently reformat the
    whole file (a whole-file diff a reviewer cannot inspect).

    A file that differs from its own canonical dump ONLY by insignificant
    whitespace still carries its data byte-exactly, and refusing it costs the
    README row and the nav edge -- which is what turns the port's guards red.
    Measured 23/11 (CoursIA#28242): one model-emitted
    ``"outputs": [<newline>]`` where the dumper writes ``[]``. Both texts
    encode the SAME parsed object, so string literals are identical in them;
    a difference that survives stripping whitespace is a real one and keeps
    the refusal. Returns True when the file had to be normalised (the caller
    declares it), False on a byte-exact round-trip.
    """
    canonical = dump_nb(json.loads(original_raw), fmt)
    normalized = False
    if canonical != original_raw:
        if (_INSIGNIFICANT_WS.sub("", canonical)
                != _INSIGNIFICANT_WS.sub("", original_raw)):
            raise ValueError(f"{path.name}: byte-faithful round-trip failed -- "
                             "unknown notebook formatting, refusing to write")
        normalized = True
    path.write_bytes(dump_nb(nb, fmt).encode("utf-8"))
    return normalized


def cell_text(cell: dict) -> str:
    src = cell.get("source", "")
    return src if isinstance(src, str) else "".join(src)


def set_cell_text(cell: dict, text: str) -> None:
    """Replace a cell's source preserving its representation (list of lines vs
    string) — the repo's notebooks carry lists with per-line newlines."""
    if isinstance(cell.get("source"), list):
        cell["source"] = text.splitlines(keepends=True)
    else:
        cell["source"] = text


def assert_markdown_only(before: list[dict], after: list[dict], name: str) -> None:
    """Same proof as the lot-1 hand reseal: cell count identical, only markdown
    cells change, and only their 'source' key. Code cells and outputs are never
    touched — a port PR's twin edit is navigation prose, nothing else."""
    if len(before) != len(after):
        raise AssertionError(f"{name}: cell count changed {len(before)} -> {len(after)}")
    for i, (cb, ca) in enumerate(zip(before, after)):
        if cb == ca:
            continue
        if cb.get("cell_type") != "markdown" or ca.get("cell_type") != "markdown":
            raise AssertionError(f"{name}: cell {i} is not markdown on both sides")
        if {k: v for k, v in cb.items() if k != "source"} != \
           {k: v for k, v in ca.items() if k != "source"}:
            raise AssertionError(f"{name}: non-source change in cell {i}")


# ------------------------------------------------------------------ language

def split_port_name(nb_rel: str) -> tuple[str, str]:
    """`Serie-07-Norvig-Rust.ipynb` -> (`Serie-07-Norvig`, `Rust`).

    Returns (base_stem, display_language) for a `*-Rust.ipynb` / `*-CSharp.ipynb`
    port name. The base stem is what the twin family shares; the language is
    what the README label and nav segment name.
    """
    stem = Path(nb_rel).stem
    for suffix, display in LANG_SUFFIXES:
        if stem.endswith("-" + suffix):
            return stem[: -(len(suffix) + 1)], display
    return stem, LANG_DEFAULT


def twin_family_names(base_stem: str) -> set[str]:
    """Basenames of the base notebook and its language twins (base itself,
    -Python, -CSharp, -Rust -- whatever exists on the edited line)."""
    names = {f"{base_stem}.ipynb"}
    for suffix in TWIN_SUFFIXES:
        names.add(f"{base_stem}{suffix}.ipynb")
    return names


def mirror_label(sibling_text: str, lang: str, in_plus_group: bool) -> str:
    """README/nav label for the new twin, MIRRORING the sibling link it sits
    next to — the folder's own convention, never a house word.

    Measured shapes (lot 1 + po-2028 folders): `[Python]` -> `Rust`;
    `[jumeau C#]` -> `jumeau Rust`; `[Version C#]` -> `Version Rust`;
    `[Complexity-06 C#]` -> `Complexity-06 Rust`; a sibling inside a `(+ ...)`
    group takes the bare language (Part1-Foundations' `(+ [jumeau C#](...) ·
    [Rust](...))`). Default `jumeau <Lang>` (the repo's dominant twin word).
    A direction arrow around the sibling's label is dropped (`[<< SW-2 C#]` ->
    `SW-2 Rust`): it places the sibling in its bar, it does not name the twin.
    """
    if in_plus_group:
        return lang
    text = LABEL_ARROWS_RE.sub("", sibling_text.strip()).strip()
    if BARE_LANG_RE.match(text):
        return lang
    m = LABEL_WORD_RE.match(text)
    if m:
        return f"{m.group('word')} {lang}"
    m = TITLED_RE.match(text)
    if m:
        return f"{m.group('title')} {lang}"
    return f"jumeau {lang}"


# ------------------------------------------------------------------ README row

def plan_readme_row(repo: Path, nb_rel: str, source_rel: str) -> dict:
    """Plan the README twin-link the coverage guard requires.

    The link is appended right after the LAST twin-family link of the source
    twin's own README line, as ` · [label](new.ipynb)` (all lot-1 fixes).
    """
    nb_rel = nb_rel.replace("\\", "/")
    new_name = nb_rel.rsplit("/", 1)[-1]
    base_stem, lang = split_port_name(nb_rel)
    folder = repo / Path(nb_rel).parent
    readmes = sorted(p for p in folder.glob("README*.md") if p.is_file())
    if not readmes:
        return {"todo": False, "why": "no-dir-readme (advisory, guard does not block)"}
    for readme in readmes:
        raw = readme.read_bytes().decode("utf-8")
        if new_name in raw:
            return {"todo": False, "why": f"{new_name} already in {readme.name}",
                    "file": _rel(repo, readme)}
        lines = raw.splitlines(keepends=True)
        family = twin_family_names(base_stem)
        for idx, line in enumerate(lines):
            links = [(m.start(), m.end(), m.group(1), m.group(2))
                     for m in LINK_RE.finditer(line)
                     if m.group(2).rsplit("/", 1)[-1] in family]
            if not links:
                continue
            start, end, text, _ = links[-1]
            in_plus_group = bool(re.search(r"\(\+\s*$", line[:start]))
            label = mirror_label(text, lang, in_plus_group)
            return {"todo": True, "file": _rel(repo, readme), "line": idx,
                    "insert": f" · [{label}]({new_name})", "insert_at": end,
                    "label": label, "path": str(readme)}
    return {"todo": False,
            "why": "no README line links the source twin -- row placement needs "
                   "the folder's own convention (guard will stay red, reported)"}


def apply_readme_row(action: dict) -> bool:
    if not action.get("todo"):
        return False
    path = Path(action["path"])
    raw = path.read_bytes().decode("utf-8")
    lines = raw.splitlines(keepends=True)
    line = lines[action["line"]]
    at = action["insert_at"]
    lines[action["line"]] = line[:at] + action["insert"] + line[at:]
    path.write_bytes("".join(lines).encode("utf-8"))
    return True


# ------------------------------------------------------------------ hot cells

def target_langs(repo: Path) -> tuple[str, ...]:
    """TARGET_LANGS read from the repo's own check_perimeter.py (flat literal
    list), so a language added there is honoured here without a code change."""
    try:
        text = (repo / PERIMETER_FILE).read_text(encoding="utf-8", errors="replace")
    except OSError:
        return TARGET_LANGS_FALLBACK
    m = re.search(r"^TARGET_LANGS\s*=\s*\[([^\]]*)\]", text, re.MULTILINE)
    langs = tuple(re.findall(r"[\"']([A-Za-z_-]{2,8})[\"']", m.group(1))) if m else ()
    return langs or TARGET_LANGS_FALLBACK


def hot_cell_ids(repo: Path, nb_rel: str) -> set[str]:
    """cell ids of `nb_rel` that carry a deposited translation -- the
    ratchet's `deposited` predicate (test_hot_subset_ratchet.hot_anomalies):
    a translations CSV row for this notebook with a non-empty `text_<lang>`
    for a target language. Same-CSV rows are pooled by cell id as the ratchet
    does, so the set is never narrower than what the ratchet would flag."""
    nb_rel = nb_rel.replace("\\", "/")
    tdir = repo / TRANSLATIONS_DIR
    if not tdir.is_dir():
        return set()
    langs = target_langs(repo)
    hot: set[str] = set()
    for csv_path in sorted(tdir.rglob("*.csv")):
        try:
            raw = csv_path.read_bytes().decode("utf-8-sig")
        except (OSError, UnicodeDecodeError):
            continue
        if nb_rel not in raw:
            continue
        mine: set[str] = set()
        deposited: set[str] = set()
        try:
            for row in csv.DictReader(io.StringIO(raw, newline="")):
                cid = row.get("cell_id") or ""
                if not cid:
                    continue
                if (row.get("notebook") or "").replace("\\", "/") == nb_rel:
                    mine.add(cid)
                if any((row.get(f"text_{l}") or "").strip() for l in langs):
                    deposited.add(cid)
        except csv.Error:
            continue
        hot |= mine & deposited
    return hot


# ------------------------------------------------------------------ nav link

def _nav_edge_exists(cells: list[dict], new_name: str) -> bool:
    """True when the twin already links the new notebook in a NAV context —
    same three scopes as the guard's ``_looks_nav`` (link text, line, cell)."""
    for cell in cells:
        if cell.get("cell_type") != "markdown":
            continue
        text = cell_text(cell)
        cell_is_nav = "navigation" in text.lower()
        for line in text.splitlines():
            for m in LINK_RE.finditer(line):
                if m.group(2).rsplit("/", 1)[-1] != new_name:
                    continue
                low = f"{m.group(1)} {m.group(2)}".lower()
                if any(k in low for k in NAV_KEYWORDS):
                    return True
                if any(k in line.lower() for k in NAV_LINE_MARKERS):
                    return True
                if cell_is_nav:
                    return True
    return False


def _link_exists(cells: list[dict], new_name: str) -> bool:
    """True when a markdown cell links `new_name` -- marked or not."""
    for cell in cells:
        if cell.get("cell_type") != "markdown":
            continue
        if any(m.group(2).rsplit("/", 1)[-1] == new_name
               for m in LINK_RE.finditer(cell_text(cell))):
            return True
    return False


def _git_tracked(worktree: Path, rel: str) -> bool:
    """True when `rel` is in the worktree's index: the organ counts a notebook
    only when git tracks it, so a port still untracked is not a member yet."""
    proc = subprocess.run(["git", "ls-files", "--error-unmatch", "--",
                           rel.replace("\\", "/")],
                          cwd=str(worktree), capture_output=True)
    return proc.returncode == 0


def series_without_internal_edge(worktree: Path, source_nb: str,
                                 notebook: str | None = None) -> bool | None:
    """Ask the worktree's own nav-chain organ whether the series of `source_nb`
    is the one state in which a MARKED twin link is red: NO internal
    navigation edge, and members other than the pair (`source_nb` + the port
    `notebook`). The organ's JSON report names that series under `not_judged`
    with the reason `no_internal_nav_edge` and its notebook count.

    A MARKED link IS a navigation edge for the organ. In such a series the
    twin link and the back link are the only two edges: the organ starts
    judging a series nobody navigates, every other member becomes an orphan
    entry and the pair an independent chain -- measured red on first delivery
    (CoursIA#28199: 1 NEW finding; the four ICT-15 ports #28282/#28288/#28291/
    #28293: 14 each). The organ reads a twin link with no nav marker as a
    reference, not an edge: the series stays unjudged.

    False for every other state the organ names (a judged series needs the
    marked edge; a lone pair becomes a wrapped chain under marked links --
    both measured with the real organ). None when the organ could not answer
    (absent, timeout, unreadable report, silent on that series): the caller
    keeps the marked form and the replayed guard judges."""
    worktree = Path(worktree)
    source_nb = source_nb.replace("\\", "/")
    organ = worktree / GUARDS[0][1][0]
    if not organ.is_file():
        return None
    try:
        proc = subprocess.run([sys.executable, GUARDS[0][1][0], "--json", source_nb],
                              cwd=str(worktree), capture_output=True, text=True,
                              encoding="utf-8", errors="replace",
                              timeout=GUARD_TIMEOUT_S)
        report = json.loads(proc.stdout or "")
        series = source_nb.rsplit("/", 1)[0]
        if any(s.get("series") == series
               for key in ("series", "wrapped") for s in report[key]):
            return False
        named = [s for s in report["not_judged"] if s.get("series") == series]
        if not named:
            return None  # the organ said nothing about that series
        if named[0].get("reason") != "no_internal_nav_edge":
            return False  # series_single_notebook: the twin is alone
        members = named[0].get("notebooks")
        if not isinstance(members, int):
            return None
        port_seen = bool(notebook) and _git_tracked(worktree, notebook)
        return members - 1 - (1 if port_seen else 0) >= 1
    except (subprocess.TimeoutExpired, OSError, ValueError, KeyError, TypeError,
            AttributeError):
        return None


def twin_link_form(worktree: Path, source_nb: str,
                   notebook: str | None = None) -> dict:
    """`{"form": "marked" | "marker-free", "series": ...}` for the twin links of
    a port whose source twin is `source_nb` (read: the organ's report, no write)."""
    unjudged = series_without_internal_edge(worktree, source_nb, notebook)
    if unjudged is True:
        return {"form": "marker-free", "series": "no_internal_nav_edge"}
    return {"form": "marked", "series": "judged" if unjudged is False else "unmeasured"}


def visible_text(text: str) -> str:
    """Markdown with every link reduced to its text: a filename such as
    `Complexity-03c-ComplexityZoo-Navigation-Python.ipynb` is not a nav
    marker (CoursIA#27855 measured: a prose list line was taken for a bar
    because its link URL contains "Navigation")."""
    return LINK_RE.sub(lambda m: m.group(1), text)


# Words a bar may carry OUTSIDE its links (`**Navigation** :`, `Précédent :
# [..] | Suivant : [..]`, `⬅️ Précédent | 🏠 Index | Suivant ➡️`).
PROSE_WORDS_MAX = 8

# A long line is still a bar when it OPENS on a bold nav label (« **Navigation**
# : [..] — desc · [..] », GameTheory-09c; « **Carnet suivant** : [..] — .. »).
# Words, not arrows: « **Agrégation d'audiences → choix social** » is a title.
NAV_HEAD_RE = re.compile(r"^\s*(?:>\s*)*\*\*([^*]+)\*\*")
NAV_HEAD_WORDS = ("navigation", "suivant", "précédent", "precedent", "suite",
                  "next", "prev")


def _words_outside_links(line: str) -> int:
    return len(re.findall(r"\w+", LINK_RE.sub(" ", line)))


def _has_nav_head(line: str) -> bool:
    m = NAV_HEAD_RE.match(line)
    return bool(m) and any(w in m.group(1).lower() for w in NAV_HEAD_WORDS)


def _is_prose_line(line: str) -> bool:
    """A paragraph that happens to hold an arrow and a notebook link is not a
    bar (CoursIA#27905, 22/11: « **Agrégation d'audiences → choix social** :
    … [Tweety-9](…) … » got ` | [jumeau Rust](…)` glued onto its last
    sentence). Measured on the words left once the links are removed, unless
    the line opens on a nav label; table rows and list items keep their own
    shapes (`_table_block`, list item). Repo measure (22/11, 1,589 notebooks
    with a bar): the word bound alone dropped the bars of 49, among them
    GameTheory-09c's headed `**Navigation**` bar -- hence the head clause."""
    if _is_pipe_row(line) or LIST_ITEM_RE.match(line):
        return False
    return _words_outside_links(line) > PROSE_WORDS_MAX and not _has_nav_head(line)


HEADING_RE = re.compile(r"^\s{0,3}#{1,6}\s+(?:\d+(?:\.\d+)*[.)]?\s+)?(?P<title>.*)$")
EXERCISE_TITLE_RE = re.compile(r"(?:exercices?|à\s+vous|a\s+vous|solutions?)\b", re.IGNORECASE)
REFERENCE_TITLE_RE = re.compile(r"(?:références?|references?|bibliographies?)\b", re.IGNORECASE)
BREAK_RE = re.compile(r"^\s{0,3}(?:\*\s*){3,}$|^\s{0,3}(?:-\s*){3,}$|^\s{0,3}(?:_\s*){3,}$")


def _title_kind(line: str) -> str | None:
    """Kind of the section a heading opens, None when the line is no heading."""
    m = HEADING_RE.match(line)
    if not m:
        return None
    if EXERCISE_TITLE_RE.match(m.group("title")):
        return "exercise"
    return "reference" if REFERENCE_TITLE_RE.match(m.group("title")) else "normal"


def _section_kind(lines: list[str], j: int) -> str:
    """`exercise`, `reference` or `normal`: the section that holds line ``j``.

    Judged on the LINE, not on the cell: a series often closes its bibliography,
    or its last exercise, with a `***` and its nav bar in the same cell (77 of
    the 1,330 Python notebooks measured on 23/12), and that bar is a real one. The
    nearest heading above decides; a thematic break, or a line that opens on a
    nav label, leaves the section. A cell without any heading is an exercise
    when it says « À compléter »."""
    if _has_nav_head(lines[j]):
        return "normal"
    for line in reversed(lines[:j + 1]):
        if BREAK_RE.match(line):
            return "normal"
        kind = _title_kind(line)
        if kind:
            return kind
    return _headless_kind(lines)


def _headless_kind(lines: list[str]) -> str:
    if any(_title_kind(line) for line in lines):
        return "normal"
    return "exercise" if "à compléter" in "\n".join(lines).casefold() else "normal"


def _top_kind(cell: dict) -> str:
    """Kind of the section a paragraph put on top of the cell would introduce."""
    lines = cell_text(cell).splitlines()
    return next((k for k in map(_title_kind, lines) if k), None) or _headless_kind(lines)


def _nav_bar_cells(cells: list[dict]) -> dict[int, int]:
    """{cell index: line index} of the LAST nav-bar line of every markdown cell
    that carries one — a bar is a line with a .ipynb link and a nav marker
    (`**Navigation** :`, `<<`, `>>`, arrows...) in its VISIBLE text, link
    targets excluded. Series that duplicate the bar at the end of the notebook
    (ChoixSocial cells 0 and 27) get every copy extended, matching the lot-1
    hand fix. A list item of an exercise or of a bibliography is no bar."""
    out: dict[int, int] = {}
    for i, cell in enumerate(cells):
        if cell.get("cell_type") != "markdown":
            continue
        last = None
        lines = cell_text(cell).splitlines()
        for j, line in enumerate(lines):
            if not any(m in visible_text(line).lower() for m in NAV_LINE_MARKERS):
                continue
            if not any(m.group(2).lower().endswith(".ipynb")
                       for m in LINK_RE.finditer(line)):
                continue
            if _is_prose_line(line):
                continue
            if LIST_ITEM_RE.match(line) and _section_kind(lines, j) != "normal":
                continue
            last = j
        if last is not None:
            out[i] = last
    return out


TABLE_SEP_RE = re.compile(r"^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$")
UNESCAPED_PIPE_RE = re.compile(r"(?<!\\)\|")


def _is_pipe_row(line: str) -> bool:
    return line.lstrip().startswith("|")


def _split_row(line: str) -> list[str]:
    body = line.strip()
    if body.startswith("|"):
        body = body[1:]
    if body.endswith("|") and not body.endswith("\\|"):
        body = body[:-1]
    return [c.strip() for c in UNESCAPED_PIPE_RE.split(body)]


def _table_block(lines: list[str], j: int) -> tuple[int, int] | None:
    """(last row index, column count) of the Markdown TABLE holding line j, or
    None when line j is not a row of a real table. A real table is a block of
    contiguous pipe rows that contains a separator row (`|---|---|`); a lone
    pipe-delimited nav bar (`| [<< prev](…) | [next >>](…) |`) has none, is not
    rendered as a table, and keeps the extend-the-bar shape."""
    if not _is_pipe_row(lines[j]):
        return None
    start = j
    while start > 0 and _is_pipe_row(lines[start - 1]):
        start -= 1
    end = j
    while end + 1 < len(lines) and _is_pipe_row(lines[end + 1]):
        end += 1
    seps = [k for k in range(start, end + 1)
            if TABLE_SEP_RE.match(lines[k].rstrip("\r\n"))]
    if not seps:
        return None
    return end, len(_split_row(lines[seps[0]]))


def _table_nav_row(bar_row: str, n_cols: int, label: str, stem: str,
                   new_name: str, lang: str, origin: bool = False) -> str:
    """New table row mirroring the bar row's layout: the link goes in the
    column where the bar row has its .ipynb link, the nav marker `→` (one the
    repo guard reads on the line) in the column where the bar row has its own
    marker outside any link, a short relation in the last free column."""
    cells = _split_row(bar_row)
    link_col = next((k for k, c in enumerate(cells)
                     if any(m.group(2).lower().endswith(".ipynb")
                            for m in LINK_RE.finditer(c))), 0)
    marker_col = next((k for k, c in enumerate(cells)
                       if k != link_col and any(
                           mk in LINK_RE.sub("", c).lower()
                           for mk in NAV_LINE_MARKERS)), None)
    out = [""] * max(n_cols, link_col + 1)
    cap = label[:1].upper() + label[1:]
    if marker_col is not None and marker_col < len(out):
        out[link_col] = f"[{stem}]({new_name})"
        out[marker_col] = f"→ {cap}"
    else:
        out[link_col] = f"[→ {stem}]({new_name})"
    free = [k for k in range(len(out)) if not out[k]]
    if free:
        out[free[-1]] = (f"carnet d'origine, en {lang}" if origin
                         else f"même carnet, porté en {lang}")
    return "| " + " | ".join(out) + " |\n"


def _nav_label(bar_line: str, cell_text_: str, lang: str,
               family: set[str] | None = None) -> str:
    """Twin segment of the nav bar, mirroring the bar's own twin link
    (`| [twin C#](...)` -> `twin Rust`, `[jumeau C#]` -> `jumeau Rust`);
    default `jumeau <Lang>` (lot-1 cell-0 bars).

    ``family`` (the twin's family basenames, `twin_family_names`) restricts the
    mirror to links that point INTO the family: a previous/next link to another
    notebook (`[<< SW-03 Python](SW-03-…-Python.ipynb)` in SW-03b's bar) names
    that other notebook, and its mirror would be a wrong label the reseal
    filter can no longer tell apart once the arrows are dropped (19/12)."""
    for m in LINK_RE.finditer(bar_line):
        if family is not None:
            target = m.group(2).strip().split("#", 1)[0].rsplit("/", 1)[-1]
            if target not in family:
                continue
        text = LABEL_ARROWS_RE.sub("", m.group(1).strip()).strip()
        if BARE_LANG_RE.match(text):
            return lang
        mm = LABEL_WORD_RE.match(text) or TITLED_RE.match(text)
        if mm:
            return mirror_label(text, lang, False)
    low = cell_text_.lower()
    if re.search(r"\btwin\b", low):
        return f"twin {lang}"
    return f"jumeau {lang}"


def _family_label(cells: list[dict], base_stem: str, lang: str) -> str | None:
    """Label mirrored from the first twin-family link anywhere in the twin's
    markdown (cell 0's `[Version C#](…-CSharp.ipynb)` -> `Version Rust`), for a
    host line that carries no twin link of its own."""
    family = twin_family_names(base_stem)
    for cell in cells:
        if cell.get("cell_type") != "markdown":
            continue
        for m in LINK_RE.finditer(cell_text(cell)):
            if m.group(2).rsplit("/", 1)[-1] in family:
                return mirror_label(m.group(1), lang, False)
    return None


LIST_ITEM_RE = re.compile(r"^(?P<indent>\s*)(?P<bullet>[-*+])\s+")


def _list_item_end(lines: list[str], j: int) -> int:
    """Index of the last line of the list item starting at line j (its
    indented continuation lines included)."""
    end = j
    while end + 1 < len(lines):
        nxt = lines[end + 1]
        if not nxt.strip() or LIST_ITEM_RE.match(nxt) or not nxt[:1].isspace():
            break
        end += 1
    return end


def _insert_list_item(lines: list[str], j: int, label: str, stem: str,
                      new_name: str, lang: str, origin: bool = False) -> None:
    """Sibling list item after the list item at line j, same bullet and
    indent, with the `→` marker the repo guard reads on the line."""
    m = LIST_ITEM_RE.match(lines[j])
    end = _list_item_end(lines, j)
    cap = label[:1].upper() + label[1:]
    relation = (f"le carnet d'origine, en {lang}" if origin
                else f"le même carnet, porté en {lang}")
    item = (f"{m.group('indent')}{m.group('bullet')} **{cap}** → "
            f"[{stem}]({new_name}) — {relation}.\n")
    if not lines[end].endswith("\n"):
        lines[end] += "\n"
        item = item.rstrip("\n")
    lines.insert(end + 1, item)


def _insert_sibling_line(lines: list[str], j: int, label: str, stem: str,
                         new_name: str, lang: str, origin: bool = False) -> None:
    """Sibling paragraph after the headed nav line at line j (« **Carnet
    suivant** : [..](..) — la suite .. »): a ` | [..]` tail would glue the twin
    onto the line's last sentence. Same blockquote prefix, the `→` marker the
    repo guard reads on the line."""
    prefix = re.match(r"^\s*(?:>\s*)*", lines[j]).group(0)
    cap = label[:1].upper() + label[1:]
    relation = (f"le carnet d'origine, en {lang}" if origin
                else f"le même carnet, porté en {lang}")
    para = f"{prefix}**{cap}** → [{stem}]({new_name}) — {relation}.\n"
    if not lines[j].endswith("\n"):
        lines[j] += "\n"
        para = para.rstrip("\n")
    lines[j + 1:j + 1] = [prefix.rstrip() + "\n", para]


def plan_nav_link(twin_path: Path, nb_rel: str,
                  hot: set[str] | None = None, *, lang: str | None = None,
                  base_stem: str | None = None, origin: bool = False,
                  marked: bool = True) -> dict:
    """Plan the inbound nav edge in the Python twin.

    ``marked=False`` (a series the organ reports as `not_judged` /
    `no_internal_nav_edge`, see `series_without_internal_edge`) writes the same
    link OUTSIDE every navigation context, where the organ reads a link and not
    an edge -- the series stays unjudged. It is idempotent on any link to the
    twin, marked or not.

    Shapes, all measured on the lot-1 fixes: extend every existing nav bar with
    ` | [label](new.ipynb)` (Search-03d cell 0, ChoixSocial cells 0+27) -- or,
    when the bar is a row of a real Markdown table (Search-03c's « Ponts »
    table, #27829), add a whole `| → Jumeau <Lang> | [stem](new) | … |` row at
    the table's end instead of widening that row; when
    no bar exists but a cell is a Navigation cell, append a
    `**Jumeau <Lang>** : [stem](new.ipynb)` line to it (Sudoku-07 cell 0 under
    its `## Navigation` table); when the twin has no navigation at all, prepend
    a minimal `**Navigation** : [jumeau <Lang>](new.ipynb)` bar to its first
    markdown cell and REPORT it — the smallest change the guard accepts, less
    than the series' full prev|index|next bar a reviewer may want.

    ``lang``/``base_stem``/``origin`` serve the OUTBOUND edge (`plan_back_link`):
    the host is then the new port and the target its source twin, whose name
    carries no port suffix ``split_port_name`` knows (`-Python`, or none).

    HOT cells (`hot`: ids carrying a deposited translation, `hot_cell_ids`)
    are never hosts (CoursIA#27855): their bars are skipped and reported, and
    the edge falls back, in order, to a non-hot Navigation cell, a sibling
    list item `- **<Label>** → [stem](new)` after the last .ipynb list link of
    a non-hot cell (the « Pour aller plus loin » list), a minimal bar on the
    first non-hot markdown cell -- or is DECLARED not placed when every
    markdown cell is hot. A bar line that is a prose list item
    (`- **Carnet suivant** : [..](..) — ...`) gets a sibling list item, never a
    ` | [..]` tail. The link never lands inside an exercise; a
    bibliography is the last resort, when no other markdown can host it.
    """
    nb_rel = nb_rel.replace("\\", "/")
    new_name = nb_rel.rsplit("/", 1)[-1]
    port_stem, port_lang = split_port_name(nb_rel)
    base_stem = base_stem or port_stem
    lang = lang or port_lang
    stem = Path(nb_rel).stem
    hot = hot or set()
    nb, fmt, raw = load_nb(twin_path)
    cells = nb["cells"]
    already = _nav_edge_exists(cells, new_name) if marked else _link_exists(cells, new_name)
    if already:
        return {"todo": False, "why": "nav edge already present" if marked
                else "twin link already present"}

    def is_hot(i: int) -> bool:
        return bool(cells[i].get("id")) and cells[i]["id"] in hot

    all_bars = _nav_bar_cells(cells)
    hot_skipped = sorted(i for i in all_bars if is_hot(i))
    extra = {"hot_skipped": hot_skipped} if hot_skipped else {}
    if not marked:
        free = _plan_marker_free_link(twin_path, nb, fmt, raw, cells, is_hot,
                                      new_name, lang, base_stem, extra)
        if free:
            return free  # else no cell outside a navigation context: the marked shapes
    bars = {i: j for i, j in all_bars.items() if not is_hot(i)}
    if bars:
        changed, labels, hows = [], [], set()
        for i, j in bars.items():
            text = cell_text(cells[i])
            lines = text.splitlines(keepends=True)
            bar = lines[j]
            label = _nav_label(bar, text, lang, twin_family_names(base_stem))
            if label == f"jumeau {lang}":
                label = _family_label(cells, base_stem, lang) or label
            labels.append(label)
            block = _table_block(lines, j)
            if LIST_ITEM_RE.match(bar) and block is None:
                # A prose list item (`- **Carnet suivant** : [..](..) — ..`):
                # a ` | [..]` tail would glue the twin onto another sentence.
                _insert_list_item(lines, j, label, stem, new_name, lang, origin)
                hows.add("added-nav-list-item")
            elif block is not None:
                # A body row of a real Markdown table (Search-03c's « Ponts »
                # table, CoursIA#27829): appending ` | [label](…)` would add a
                # cell the header does not have. Add a whole row instead, after
                # the table's last row, with the header's column count.
                end, n_cols = block
                row = _table_nav_row(bar, n_cols, label, Path(nb_rel).stem,
                                     new_name, lang, origin)
                if not lines[end].endswith("\n"):
                    lines[end] += "\n"
                    row = row.rstrip("\n")
                lines.insert(end + 1, row)
                hows.add("added-nav-table-row")
            elif _words_outside_links(bar) > PROSE_WORDS_MAX:
                # A headed nav line carrying descriptions (`_has_nav_head`).
                _insert_sibling_line(lines, j, label, stem, new_name, lang, origin)
                hows.add("added-nav-sibling-line")
            else:
                body, tail = bar.rstrip("\r\n"), bar[len(bar.rstrip("\r\n")):]
                lines[j] = f"{body} | [{label}]({new_name}){tail}"
                hows.add("extended-nav-bar")
            set_cell_text(cells[i], "".join(lines))
            changed.append(i)
        how = hows.pop() if len(hows) == 1 else "+".join(sorted(hows))
        return _finish_plan(twin_path, nb, fmt, raw,
                            {"todo": True, "how": how,
                             "cells": changed, "label": labels[0], **extra})
    md = [i for i, c in enumerate(cells)
          if c.get("cell_type") == "markdown" and not is_hot(i)]
    for i in md:
        text = cell_text(cells[i])
        if "navigation" not in visible_text(text).lower():
            continue
        lines = text.rstrip().splitlines()
        if _section_kind(lines, len(lines) - 1) != "normal":
            continue  # the line goes to the end of the cell
        addition = f"**Jumeau {lang}** : [{stem}]({new_name})"
        set_cell_text(cells[i], text.rstrip("\n") + "\n\n" + addition + "\n")
        return _finish_plan(twin_path, nb, fmt, raw,
                            {"todo": True, "how": "appended-under-navigation-cell",
                             "cells": [i], "label": f"Jumeau {lang}", **extra})
    label = _family_label(cells, base_stem, lang) or f"jumeau {lang}"

    def list_item(kind: str) -> dict | None:
        for i in reversed(md):
            lines = cell_text(cells[i]).splitlines(keepends=True)
            items = [j for j, line in enumerate(lines)
                     if LIST_ITEM_RE.match(line) and any(
                         m.group(2).lower().endswith(".ipynb")
                         for m in LINK_RE.finditer(line))
                     and _section_kind(lines, j) == kind]
            if not items:
                continue
            _insert_list_item(lines, items[-1], label, stem, new_name, lang, origin)
            set_cell_text(cells[i], "".join(lines))
            return _finish_plan(twin_path, nb, fmt, raw,
                                {"todo": True, "how": "added-nav-list-item",
                                 "cells": [i], "label": label, **extra})
        return None

    placed = list_item("normal")
    if placed:
        return placed
    if not md:
        if any(c.get("cell_type") == "markdown" for c in cells):
            return {"todo": False, "hot_skipped": hot_skipped,
                    "why": "every markdown cell carries a deposited translation "
                           "(hot-subset ratchet, CoursIA#13551): no host the "
                           "pass may edit -- inbound edge NOT placed, reported"}
        return {"todo": False, "why": "twin has no markdown cell to host a nav bar"}
    first_md = next((i for i in md if _top_kind(cells[i]) == "normal"), None)
    if first_md is None:  # nothing but exercises and a bibliography
        if _link_exists(cells, new_name):
            return {"todo": False, "why": "twin link already present"}
        placed = list_item("reference")
        if placed:
            return placed
        first_md = next((i for i in md if _top_kind(cells[i]) == "reference"), None)
    if first_md is None:
        return {"todo": False, "hot_skipped": hot_skipped,
                "why": "no safe markdown host outside an exercise cell"}
    bar = f"**Navigation** : [jumeau {lang}]({new_name})\n\n"
    set_cell_text(cells[first_md], bar + cell_text(cells[first_md]))
    return _finish_plan(twin_path, nb, fmt, raw,
                        {"todo": True, "how": "added-minimal-nav-bar",
                         "cells": [first_md], "label": f"jumeau {lang}",
                         "note": "twin had no Navigation cell -- minimal bar "
                                 "added, series may want prev|index|next",
                         **extra})


def _plan_marker_free_link(path: Path, nb: dict, fmt: dict, raw: str, cells: list[dict],
                           is_hot, new_name: str, lang: str, base_stem: str | None,
                           extra: dict) -> dict | None:
    """`marked=False`: one paragraph in a non-hot markdown cell that is no
    navigation context (the word, or a marked line: the organ reads an edge from
    the cell or the line, whatever the link says). Right after the paragraph
    where the notebook already names another twin (`**Jumeau C#** : […](…)`,
    Percolation, CoursIA#33924: on top of the cell, the link stood above the
    title), else on top of the first such cell. None when there is no such cell,
    or when the twin's own name carries a nav word -- that link is an edge
    however it is written; the caller then plans the marked shapes."""
    label = _family_label(cells, base_stem, lang) or f"jumeau {lang}"
    if any(k in f"{label} {new_name}".lower() for k in NAV_KEYWORDS):
        return None
    anchors, hosts = [], []
    for i, cell in enumerate(cells):
        if cell.get("cell_type") != "markdown" or is_hot(i):
            continue
        text = cell_text(cell)
        if "navigation" in text.lower():
            continue
        # An arrow on another line of the cell does not turn the link into an
        # edge: the twin paragraph is a host there too (Percolation-03).
        anchors.append(i)
        if not any(m in visible_text(line).lower()
                   for line in text.splitlines() for m in NAV_LINE_MARKERS):
            hosts.append(i)
    # On top of a cell: never above an exercise, above a bibliography only when
    # there is nothing else.
    hosts = ([i for i in hosts if _top_kind(cells[i]) == "normal"]
             or [i for i in hosts if _top_kind(cells[i]) == "reference"])
    for i in anchors:
        lines = cell_text(cells[i]).splitlines(keepends=True)
        j, label_at = _twin_paragraph(lines, base_stem, new_name, label)
        if j is None:
            continue
        label = label_at
        tail = "\n" if lines[j].endswith("\n") else ""
        lines[j] = lines[j].rstrip("\r\n") + "\n"
        lines[j + 1:j + 1] = ["\n", f"**Jumeau {lang}** : [{label}]({new_name}){tail}"]
        set_cell_text(cells[i], "".join(lines))
        break
    else:
        if not hosts:
            return None
        i = hosts[0]
        set_cell_text(cells[i], f"**Jumeau {lang}** : [{label}]({new_name})\n\n"
                                + cell_text(cells[i]))
    return _finish_plan(path, nb, fmt, raw,
                        {"todo": True, "how": "added-marker-free-link",
                         "cells": [i], "label": label,
                         "note": "series without internal nav edge (organ: "
                                 "not_judged/no_internal_nav_edge): the twin "
                                 "link carries no nav marker",
                         **extra})


# `**Jumeau C#** : [Percolation-01-…-CSharp](Percolation-01-…-CSharp.ipynb)`
# and Percolation's `Jumeau de ce carnet : [Version C#](…)` (bold optional).
TWIN_LINE_RE = re.compile(
    r"^\s*(?:\*\*Jumeau [^*]+\*\*|Jumeau de ce carnet)\s*:\s*"
    r"\[(?P<label>[^\[\]]+)\]\((?P<tgt>[^()]+)\)", re.IGNORECASE)


def _twin_paragraph(lines: list[str], base_stem: str | None, new_name: str,
                    label: str) -> tuple[int | None, str]:
    """(index of the last line of the paragraph naming another twin, label of the new
    link), or (None, label). A twin named by its file (`[X-CSharp](X-CSharp.ipynb)`)
    gives the new link the same form."""
    family = twin_family_names(base_stem) if base_stem else set()
    for j, line in enumerate(lines):
        m = TWIN_LINE_RE.match(line)
        if not m or m.group("tgt") not in family:
            continue
        if m.group("label") == m.group("tgt")[:-len(".ipynb")]:
            label = new_name[:-len(".ipynb")]
        while j + 1 < len(lines) and lines[j + 1].strip():
            j += 1
        return j, label
    return None, label


def _finish_plan(path: Path, nb: dict, fmt: dict, raw: str, plan: dict) -> dict:
    assert_markdown_only(json.loads(raw)["cells"], nb["cells"], path.name)
    plan["file"] = str(path)
    plan["_nb"], plan["_fmt"], plan["_raw"] = nb, fmt, raw
    return plan


def apply_nav_link(action: dict) -> bool:
    if not action.get("todo"):
        return False
    if apply_nb(Path(action["file"]), action["_nb"], action["_fmt"],
                action["_raw"]):
        action["normalized"] = True   # whitespace-only reformat, declared here
    return True


def twin_display_lang(nb_rel: str) -> str:
    """Display language of a twin from its name: `-CSharp` -> C#, `-Rust` ->
    Rust, `-Python` or no suffix -> Python (ANALYSE's originals carry none:
    `ANALYSE-08-Ramsey-VdW.ipynb`)."""
    stem = Path(nb_rel).stem
    for suffix, display in LANG_SUFFIXES:
        if stem.endswith("-" + suffix):
            return display
    return "Python"


def plan_back_link(worktree: Path, notebook: str, source_nb: str,
                   marked: bool = True) -> dict:
    """Outbound edge: the NEW port links back to its source twin (22/11,
    CoursIA#27905 + #27864 reviews). The port copies the twin's nav bar, and
    that bar cannot name the twin itself: the Rust notebook linked the C# twin
    and the series, never its Python original, and each review asked for the
    edge by hand. Same shapes and markdown-only proof as the inbound edge, on
    the new notebook; idempotent (a link to the twin in a nav context is an
    edge already). ``marked`` follows the inbound link: in a series without
    internal nav edge both twin links stay out of every navigation context."""
    notebook = notebook.replace("\\", "/")
    source_nb = source_nb.replace("\\", "/")
    new_path = Path(worktree) / notebook
    if not new_path.is_file():
        return {"todo": False, "why": "new notebook not in the worktree"}
    if not (Path(worktree) / source_nb).is_file():
        return {"todo": False, "why": "source twin not in the worktree -- a link "
                                      "to it would be dead, not placed"}
    if Path(notebook).parent != Path(source_nb).parent:
        return {"todo": False, "why": "source twin in another folder -- a bare "
                                      "link would not resolve, not placed"}
    lang = twin_display_lang(source_nb)
    target = source_nb.rsplit("/", 1)[-1]
    # A link that names the twin by its language (`[ANALYSE-08 (Python)](…)` in
    # ANALYSE's `| Index | … |` row, which carries no nav marker the guard
    # reads) is the edge a reviewer asks for: a second, minimal bar would only
    # duplicate it.
    for cell in load_nb(new_path)[0].get("cells", []):
        if cell.get("cell_type") != "markdown":
            continue
        for m in LINK_RE.finditer(cell_text(cell)):
            if (m.group(2).rsplit("/", 1)[-1] == target
                    and lang.lower() in m.group(1).lower()):
                return {"todo": False, "why": "twin already linked by its language"}
    base_stem, _ = split_port_name(notebook)
    return plan_nav_link(new_path, source_nb, set(), lang=lang,
                         base_stem=base_stem, origin=True, marked=marked)


# ------------------------------------------------------------------ registry

def _slug(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", str(name).lower()).strip("-")


def registry_fiches(worktree: Path) -> list[Path]:
    """The pair files of the registry at any depth, attestations and `_*` files left out."""
    return sorted(f for f in (Path(worktree) / TWIN_PAIRS_DIR).rglob("*.yaml")
                  if not f.name.startswith("_") and not ATTESTATION_NAME_RE.match(f.name))


def attestation_dirs(worktree: Path, pair_name: str) -> list[Path]:
    """Folders that may hold the attestations of a pair: beside its pair file, and the flat
    place, where a pull request opened before the move still adds its own."""
    root, slug = Path(worktree) / TWIN_PAIRS_DIR, _slug(pair_name)
    return sorted({f.with_suffix("") for f in root.rglob(f"{slug}.yaml")} | {root / slug})


def pair_member(worktree: Path, rel_path: str, key: str) -> str | None:
    """Value of `key:` of the registry pair whose PYTHON member is `rel_path`.
    Line scan, no yaml import (pair files are flat mappings; the name line is
    the list dash form `- name:`)."""
    rel_path = rel_path.replace("\\", "/")
    for f in registry_fiches(worktree):
        text = f.read_text(encoding="utf-8", errors="replace")
        m_py = re.search(r"^\s+python:\s*['\"]?([^'\"\n]+?)['\"]?\s*$",
                         text, re.MULTILINE)
        if not m_py or m_py.group(1).replace("\\", "/") != rel_path:
            continue
        for pat in (rf"^-\s+{key}:\s*['\"]?([^'\"\n]+?)['\"]?\s*$",
                    rf"^\s+{key}:\s*['\"]?([^'\"\n]+?)['\"]?\s*$"):
            m = re.search(pat, text, re.MULTILINE)
            if m:
                return m.group(1).strip()
    return None


def find_twin_pair(worktree: Path, source_rel: str) -> str | None:
    """Name of the registry pair whose python member is the source twin, or
    None (twin not registered -- the parity guard has no seal to break, but a
    C# delivery must then REGISTER the pair, cf register_pair)."""
    return pair_member(worktree, source_rel, "name")


def _csharp_member_exists(worktree: Path, nb_rel: str) -> bool:
    """True when `nb_rel` is already the csharp member of some registered pair."""
    nb_rel = nb_rel.replace("\\", "/")
    for f in registry_fiches(worktree):
        text = f.read_text(encoding="utf-8", errors="replace")
        m = re.search(r"^\s+csharp:\s*['\"]?([^'\"\n]+?)['\"]?\s*$",
                      text, re.MULTILINE)
        if m and m.group(1).replace("\\", "/") == nb_rel:
            return True
    return False


# The sentence this organ wrote on every C# delivery until 26/12 -- true of the hand-written
# ports, false of every port that reaches scikit-learn through Python.NET (CoursIA lots 28
# and 29). Measured 27/12 on CoursIA main: 58 pair files carry it, 1 carries its first wording
# (LEGACY), and 2 carry the same claim in a lane's own prose (never rewritten, listed). It is
# no longer written; the batch rewrite below replaces it where it stands.
GENERIC_ENGINE_SENTENCE = (
    "Parite semantic : portage ecrit a la main des deux cotes, sans moteur externe nommable "
    "(le niveau natif des deux cotes en exige un par cote).")
LEGACY_ENGINE_SENTENCE = (
    "Parite semantic : moteur ecrit a la main des deux cotes, sans moteur externe nommable "
    "(le niveau natif en exige un par cote).")
GENERIC_ENGINE_SENTENCES = (GENERIC_ENGINE_SENTENCE, LEGACY_ENGINE_SENTENCE)
LOOSE_ENGINE_PHRASE = "sans moteur externe nommable"

# The bridge to Python (Python.NET) as a C# cell reads it: the package reference, the
# runtime namespace, the loader script of the repo, an import, a GIL scope, an engine call.
# Read in the CODE of the cells (`_csharp_code_only`), not in their comments. NuGet ids are
# case-insensitive: `PythonNet` is the bridge too.
_PYTHONNET_RE = re.compile(
    r'#r\s+"nuget:\s*(?i:pythonnet)[\w.-]*|^\s*using\s+Python\.Runtime\s*;'
    r'|#load\s+"[^"\n]*PythonNetLoader\.cs"'
    r"|\bPy\.(?:Import\w*|GIL\w*|WithGIL|CreateScope)\b|\bPythonEngine\.\w+", re.M)
_PY_IMPORT_RE = re.compile(r'\bPy\.Import\w*(?:<[^<>\n]*>)?\(\s*"([^"\n]+)"')
_NUGET_RE = re.compile(r'#r\s+"nuget:\s*([\w.-]+)\s*(?:,\s*([^"\n]+))?')


def _is_pythonnet(package_id: str) -> bool:
    return package_id.casefold().startswith("pythonnet")


def _skip_csharp_string(text: str, i: int, out: list) -> int:
    """Pass the string literal that opens at `text[i]` through and return the index after
    it. Three quotes or more: a raw string, closed by as many. A quote preceded by `@`: a
    verbatim string, where `""` is one quote of content and a backslash a character. Any
    other closes on its own line, as C# writes it: a quote that closes nowhere is a quote
    in the text, and what follows is read as code."""
    n = len(text)
    if text[i:i + 3] == '"""':
        j = text.find('"""', i + 3)
        end = n if j < 0 else j + 3
        while end < n and text[end] == '"':
            end += 1
        out.append(text[i:end])
        return end
    verbatim = (i > 0 and text[i - 1] == "@") or (i > 1 and text[i - 2:i] in ("$@", "@$"))
    j = i + 1
    while j < n:
        c = text[j]
        if c == '"':
            if verbatim and text[j + 1:j + 2] == '"':
                j += 2
                continue
            j += 1
            break
        if c == "\\" and not verbatim:
            j += 2
        elif c == "\n" and not verbatim:
            out.append('"')
            return i + 1
        else:
            j += 1
    out.append(text[i:j])
    return j


def _csharp_code_only(text: str) -> str:
    """The source of a C# cell with its comments blanked, same length and same lines: `//`
    to the end of the line, `/* ... */`. What a cell is READ for (the bridge, a package, an
    import) is its code. A comment marker inside a string literal is content: the literal
    is passed through as written, the Python text of a `scope.Exec(@"...")` with its `#`
    comments included. Limit: the code of an interpolation hole is passed through as text
    of the string."""
    out = []
    i, n = 0, len(text)
    while i < n:
        c = text[i]
        if c == "/" and text[i + 1:i + 2] == "/":
            j = text.find("\n", i)
            j = n if j < 0 else j
            out.append(" " * (j - i))
            i = j
        elif c == "/" and text[i + 1:i + 2] == "*":
            j = text.find("*/", i + 2)
            j = n if j < 0 else j + 2
            out.append("".join("\n" if x == "\n" else " " for x in text[i:j]))
            i = j
        elif c == '"':
            i = _skip_csharp_string(text, i, out)
        elif c == "'":
            j = i + 1
            while j < n and text[j] not in "'\n":
                j += 2 if text[j] == "\\" else 1
            if j < n and text[j] == "'":
                out.append(text[i:j + 1])
                i = j + 1
            else:                      # not a character literal: a quote in the text
                out.append(c)
                i += 1
        else:
            out.append(c)
            i += 1
    return "".join(out)


def csharp_engine_sentence(worktree: Path, nb_rel: str, source_rel: str) -> str:
    """What the C# side computes with, READ in the port's code cells and in the Python
    twin's imports -- never a sentence written in advance (the generic claim was false of
    every port that reaches scikit-learn through Python.NET). One line, ASCII, no quote and
    no backslash: it sits in a YAML double-quoted scalar. Cells are numbered as the notebook
    numbers them (markdown cells counted), the way every finding of the harness is. The
    comments of a cell are not read: a `Py.Import` or a package reference written under
    `//` is not a call."""
    worktree = Path(worktree)
    port = worktree / nb_rel
    if not port.is_file():
        return ("Parite semantic : portage C# (carnet absent de l'arbre a l'enregistrement : "
                "moteurs non lus).")
    cells = [(i, _csharp_code_only(_join(c.get("source")))) for i, c in enumerate(_notebook_cells(port))
             if c.get("cell_type") == "code"]
    bridge = [i for i, t in cells if _PYTHONNET_RE.search(t)]
    modules = sorted({m.group(1) for _i, t in cells for m in _PY_IMPORT_RE.finditer(t)})
    packages = sorted({m.group(1) + (f" {m.group(2).strip()}" if m.group(2) else "")
                       for _i, t in cells for m in _NUGET_RE.finditer(t)})
    twin = worktree / source_rel
    common = ([m for m in sorted({x.split(".")[0] for x in modules})
               if m in _python_libs(twin)] if twin.is_file() and modules else [])
    pk = f" ; paquets NuGet lus dans ses cellules : {', '.join(packages)}" if packages else ""
    if bridge:
        mods = f" ; modules Python importes : {', '.join(modules)}" if modules else ""
        both = (f" ; bibliotheques importees aussi par le jumeau Python : {', '.join(common)}"
                if common else "")
        return (f"Parite semantic : portage C# qui appelle Python a travers le pont Python.NET "
                f"(lu dans {len(bridge)} cellule(s) de code : "
                f"{', '.join(map(str, bridge))}){mods}{both}{pk}.")
    return ("Parite semantic : portage C# ecrit a la main, sans appel a Python lu dans ses "
            f"cellules (ni Python.Runtime, ni Py.Import, ni PythonEngine){pk}.")


# ------------------------------------------------------------------ engines of a pair (#34219)

# An entry ADDED to the registry carries `engines` (the engine and the entry point of every
# declared side) and `implementation_independence`. The CI reads them with
# `check_twin_parity.py --check --per-pair --base origin/main`; `--check` alone does not see
# them (PR CoursIA#35034, 27/12: the entry was registered without them and only the CI went
# red). Both are READ in the code cells of the notebooks, never written in advance.
OWN_CODE = "code du carnet"       # a side whose cells reach no library
UNREAD = "non lu"                 # the notebook is not in the tree at the registration
TWIN_PARITY_CHECK = "scripts/notebook_tools/check_twin_parity.py"
INDEPENDENCES = ("same-engine", "distinct-engines", "independent-rewrite")
PAIR_SIDES = ("python", "csharp", "rust")
# The name a library is known by in the registry (58 entries carrying the fields, read 27/12).
_ENGINE_NAMES = {"sklearn": "scikit-learn", "numpy": "NumPy", "scipy": "SciPy", "z3": "Z3",
                 "ortools": "OR-Tools CP-SAT", "torch": "PyTorch", "sympy": "SymPy",
                 "PIL": "Pillow", "cv2": "OpenCV", "matplotlib": "Matplotlib",
                 "networkx": "NetworkX"}
# One engine reached through two APIs: the NuGet package a port reads and the module its twin
# imports (`z3-python-*`, `planners-7-or-tools`: same-engine on the 58 entries).
_SAME_ENGINE = {"Microsoft.Z3": ("z3", "Z3"), "Google.OrTools": ("ortools", "OR-Tools CP-SAT")}
_STDLIB = frozenset(getattr(sys, "stdlib_module_names", ()))
# A module imported on its own line: in a Python cell, or in the Python text a port hands to
# `scope.Exec` (a verbatim string of C#, whose lines begin at the column).
_PY_MODULE_RE = re.compile(r"(?m)^\s*(?:import|from)\s+(\w[\w.]*)")
_RUST_DEP_RE = re.compile(r"^\s*:dep\s+([\w.-]+)")
_RUST_VERSION_RE = re.compile(r'version\s*=\s*"([^"+][^"]*)"')
_RUST_STRING_RE = re.compile(r'\s*=\s*"([^"+][^"]*)"')
_ENGINE_LIST_MAX = 12
_READING_SAID = {
    "certain": "Moteurs des deux cotes lus dans leurs cellules de code.",
    "imports-only": "Moteurs lus dans les imports seuls (une cellule ne dit pas si un paquet fait "
                    "le travail du carnet ou s'il aide seulement le calcul ecrit) : valeur a "
                    "confirmer par qui a lu le portage.",
    "declared": "Moteurs declares par l'operateur qui a lu le portage.",
}


def _code_cells(path: Path) -> list[tuple[int, str]]:
    """`(index, source)` of the code cells of a notebook, numbered as the harness numbers them
    (markdown cells counted); empty when the notebook is not in the tree."""
    if not Path(path).is_file():
        return []
    return [(i, _join(c.get("source"))) for i, c in enumerate(_notebook_cells(path))
            if c.get("cell_type") == "code"]


def _clip(items) -> str:
    items = [str(x) for x in items]
    return ", ".join(items[:_ENGINE_LIST_MAX]) + (
        f" et {len(items) - _ENGINE_LIST_MAX} autres" if len(items) > _ENGINE_LIST_MAX else "")


def _join_names(names) -> str:
    names = list(dict.fromkeys(names))
    if len(names) > 2:
        return ", ".join(names[:-1]) + " et " + names[-1]
    return " et ".join(names)


def _roots(modules) -> set[str]:
    return {m.split(".")[0] for m in modules}


def _engine_name(root: str) -> str:
    return _ENGINE_NAMES.get(root, root)


def independence_of(names: dict[str, str]) -> str:
    """The value that follows the names READ: two engines that differ -> `distinct-engines`;
    the same engine on every side -> `same-engine`; a side that reaches none -> a rewrite by
    hand, `independent-rewrite` (the one value the registry's rule leaves free)."""
    engines = {n.casefold() for n in names.values() if n not in (OWN_CODE, UNREAD)}
    if len(engines) > 1:
        return "distinct-engines"
    if any(n in (OWN_CODE, UNREAD) for n in names.values()):
        return "independent-rewrite"
    return "same-engine"


def engine_errors(engines, value, sides=PAIR_SIDES) -> list[str]:
    """The registry's own rules on the two fields (`twin_parity_base.erreurs_moteurs`, #34219):
    every declared side has a non-empty `engine` and `entry`, and the value holds against the
    names. What a delivery DECLARES is checked here before it is written."""
    if not isinstance(engines, dict) or value not in INDEPENDENCES:
        return [f"engines doit associer a chaque cote declare un `engine` et un `entry`, et la "
                f"valeur etre l'une de : {', '.join(INDEPENDENCES)}"]
    errs, texts = [], []
    if sorted(map(str, engines)) != sorted(sides):
        errs.append(f"engines nomme {sorted(map(str, engines))} ; cotes declares : {sorted(sides)}")
    for side in sides:
        got = engines.get(side)
        engine, entry = (got.get("engine"), got.get("entry")) if isinstance(got, dict) else (None, None)
        if not str(engine or "").strip() or not str(entry or "").strip():
            errs.append(f"engines.{side} requiert `engine` et `entry` non vides")
        else:
            texts.append(str(engine).strip())
    if not errs:
        names = {t.casefold() for t in texts}
        if value == "same-engine" and len(names) > 1:
            errs.append(f"same-engine, mais les moteurs declares different : {', '.join(texts)}")
        if value == "distinct-engines" and len(names) == 1:
            errs.append(f"distinct-engines, mais tous les cotes declarent le meme moteur ({texts[0]})")
    return errs


def _python_side(worktree: Path, source_rel: str) -> tuple[str, str, list[str]]:
    """(engine, entry, modules) of the Python twin: the modules it imports beyond the standard
    library, or its own code."""
    path = worktree / source_rel
    cells = _code_cells(path)
    if not path.is_file():
        return UNREAD, "carnet absent de l'arbre a l'enregistrement, moteurs non lus", []
    mods, said = [], []
    for i, text in cells:
        found = [m.group(1) for m in _PY_MODULE_RE.finditer(text)
                 if m.group(1).split(".")[0] not in _STDLIB]
        if found:
            said.append(i)
            mods += found
    mods = sorted(set(mods), key=lambda m: (_engine_name(m.split(".")[0]).casefold(), m))
    if not mods:
        return (OWN_CODE, f"bibliotheque standard Python seule, aucun module importe hors "
                f"standard ({len(cells)} cellule(s) de code)", [])
    names = [_engine_name(r) for r in sorted(_roots(mods), key=lambda r: _engine_name(r).casefold())]
    return _join_names(names), f"importe par le jumeau Python (cellules {_clip(said)}) : {_clip(mods)}", mods


def _nuget_family(name: str) -> str:
    """`Google.OrTools.Sat` -> `Google.OrTools`, `Microsoft.ML.Probabilistic` -> `Microsoft.ML`;
    a name of one or two parts stays."""
    return ".".join(name.split(".")[:2])


def _csharp_side(worktree: Path, nb_rel: str, py_mods: list[str]) -> tuple[str, str, str, bool]:
    """(engine, entry, reading, shared) of the C# port.

    `shared`: the port calls, through Python.NET, libraries its twin imports too -- the engine
    of both sides is then the same and the reading is `certain`. `certain` again when the port
    reaches nothing but the standard library. `imports-only` when a port reads a NuGet package
    (or other Python modules than its twin's): nothing in a cell says whether that package does
    the notebook's work or only helps the code written in the notebook."""
    path = worktree / nb_rel
    # read in the code of the cells: what a comment says of the bridge is not a call
    cells = [(i, _csharp_code_only(t)) for i, t in _code_cells(path)]
    if not path.is_file():
        return UNREAD, "carnet absent de l'arbre a l'enregistrement, moteurs non lus", "unread", False
    bridge = {i for i, text in cells if _PYTHONNET_RE.search(text)}
    modules = sorted({m.group(1) for i, text in cells if i in bridge
                      for m in [*_PY_IMPORT_RE.finditer(text), *_PY_MODULE_RE.finditer(text)]})
    nuget = sorted({m.group(1) + (f" {m.group(2).strip()}" if m.group(2) else "")
                    for _i, text in cells for m in _NUGET_RE.finditer(text)})
    said = f"cellules {_clip(sorted(bridge))}" if bridge else f"{len(cells)} cellule(s) de code"
    net = next((p.split(" ", 1)[1] for p in nuget if _is_pythonnet(p.split(" ")[0]) and " " in p), "")
    how = f"pont Python.NET (pythonnet {net}) : " if bridge else ""
    if bridge:
        shared = sorted(_roots(modules) & _roots(py_mods), key=lambda r: _engine_name(r).casefold())
        names = [_engine_name(r) for r in shared or sorted(_roots(modules),
                                                           key=lambda r: _engine_name(r).casefold())]
        entry = f"{how}{_clip(modules)} ({said}) ; paquets NuGet : {', '.join(nuget) or 'aucun'}"
        if shared:
            return _join_names(names), entry, "certain", True
        return (_join_names(names) if names else OWN_CODE), entry, "imports-only", False
    other = [p for p in nuget if not _is_pythonnet(p.split(" ")[0])]
    if not other:
        return (OWN_CODE, f".NET seul : aucun paquet NuGet, aucun appel a Python ({said})",
                "certain", False)
    families = sorted({_nuget_family(p.split(" ")[0]) for p in other})
    same = [engine for family in families
            for root, engine in [_SAME_ENGINE.get(family, (None, None))] if root in _roots(py_mods)]
    if same:
        return (same[0], f"paquet NuGet {families[0]} : le moteur {same[0]} par son API .NET "
                f"({said}) ; aucun appel a Python", "certain", True)
    engine = _join_names(families)
    if not py_mods:
        engine = f"{OWN_CODE} + {engine}"
    return (engine, f"paquets NuGet lus dans ses cellules : {', '.join(other)} ; calcul ecrit dans "
            f"le carnet, aucun appel a Python ({said})", "imports-only", False)


def rust_side_engine(worktree: Path, nb_rel: str) -> dict:
    """`{engine, entry}` of a Rust port: the crates its cells load by `:dep`, or the standard
    library alone. ASCII, no quote and no backslash."""
    path = Path(worktree) / nb_rel
    cells = _code_cells(path)
    if not path.is_file():
        return {"engine": UNREAD, "entry": "carnet absent de l'arbre a l'enregistrement, moteurs non lus"}
    deps, said = [], []
    for i, text in cells:
        found = []
        for line in text.splitlines():
            m = _RUST_DEP_RE.match(line)
            if not m:
                continue
            # `:dep x = { version = "0.7", … }` or `:dep x = "0.7"`
            version = _RUST_VERSION_RE.search(line) or _RUST_STRING_RE.match(line, m.end())
            found.append(m.group(1) + (f" {version.group(1).strip()}" if version else ""))
        if found:
            said.append(i)
            deps += found
    if not deps:
        return {"engine": OWN_CODE,
                "entry": f"bibliotheque standard seule (noyau evcxr), aucun :dep ({len(cells)} cellule(s) de code)"}
    return {"engine": _join_names(_engine_name(d.split(" ")[0]) for d in sorted(set(deps))),
            "entry": f"crates charges par :dep (cellules {_clip(said)}) : {_clip(deps)}"}


def pair_engines(worktree: Path, source_rel: str, nb_rel: str,
                 rust_rel: str | None = None) -> dict:
    """`engines`, `implementation_independence` and `reading` of a pair, READ in the code cells
    of its notebooks (#34219) -- never written in advance.

    A side's engine is what its cells reach: the modules the Python twin imports, the Python
    modules a port imports through Python.NET, the NuGet packages a port reads, the crates a
    Rust port loads; a side that reaches none computes with its own code. The value follows the
    names (`independence_of`).

    `reading` says how far the cells decide. `certain`: the port reaches nothing but the
    standard library, or it calls the very libraries its twin imports. `imports-only`: a port
    reads a NuGet package, or other Python modules than its twin's, and nothing in a cell says
    whether it does the notebook's work -- the value is the reading of the names, said so in the
    entry. `unread`: a notebook is not in the tree."""
    worktree = Path(worktree)
    py_engine, py_entry, py_mods = _python_side(worktree, source_rel)
    cs_engine, cs_entry, reading, shared = _csharp_side(worktree, nb_rel, py_mods)
    if shared:                       # both sides run the same libraries: one name for both
        py_engine = cs_engine
    engines = {"python": {"engine": py_engine, "entry": py_entry},
               "csharp": {"engine": cs_engine, "entry": cs_entry}}
    if rust_rel:
        engines["rust"] = rust_side_engine(worktree, rust_rel)
    value = independence_of({side: e["engine"] for side, e in engines.items()})
    if engine_errors(engines, value, tuple(engines)):
        value = "independent-rewrite"         # never an entry the registry's rule refuses
    return {"engines": engines, "implementation_independence": value,
            "reading": "unread" if "unread" in reading else reading}


def _engine_line(side: str, engine: dict, pad: str) -> str:
    return (f"{pad}{side}: {{engine: {json.dumps(str(engine['engine']))}, "
            f"entry: {json.dumps(str(engine['entry']))}}}")


def engines_block(engines: dict, value: str, pad: str = "  ") -> str:
    """The two fields as the registry writes them (`z3-python-03-tactics`: a flow mapping by
    side, the value on its own row)."""
    rows = [f"{pad}engines:", *(_engine_line(side, engine, pad + "    ")
                                for side, engine in engines.items() if engine)]
    return "\n".join([*rows, f"{pad}implementation_independence: {value}"]) + "\n"


def _fiche_members(text: str) -> tuple[str | None, str | None]:
    """(python, csharp) members of a pair file, line scan (pair files are flat mappings)."""
    out = []
    for key in ("python", "csharp"):
        m = re.search(rf"^\s+{key}:\s*['\"]?([^'\"\n]+?)['\"]?\s*$", text, re.MULTILINE)
        out.append(m.group(1).strip().replace("\\", "/") if m else None)
    return out[0], out[1]


def _write_as_read(path: Path, text: str) -> None:
    """Write `text` as it was read: the line endings are the text's, never the platform's."""
    with open(path, "w", encoding="utf-8", newline="") as fh:
        fh.write(text)


def rewrite_generic_engine_sentences(worktree: Path, check_only: bool = False) -> dict:
    """Replace the generic engine sentence (either wording of this organ), in every pair file
    that carries it, by the one READ in the port. Nothing else in a file moves: the
    substitution is made inside the line, the rest byte for byte. A pair whose C# notebook is
    not in the tree is skipped and named, never rewritten on a guess. A pair file where a lane
    wrote the same claim in its own prose (`loose`) is listed, never rewritten. Idempotent:
    a file holds the sentence once.

    The batch is ONE gesture: every file is read and every sentence measured before the
    first write, and a write that fails puts back the files written before it -- a file that
    raises (the sentence twice, a sentence not measured) leaves every file untouched.
    `check_only` returns the plan (`planned`: what `rewritten` would hold) and writes
    nothing."""
    worktree = Path(worktree)
    out = {"scanned": 0, "with_generic": 0, "rewritten": [], "skipped": [], "loose": [],
           "planned": [], "check_only": bool(check_only)}
    pending = []  # (file, text as read, sentence to replace, what the plan says of it)
    for f in registry_fiches(worktree):
        # read as written, line endings included: the rest of the file must come out byte
        # for byte, a pair file checked out with CRLF as well as one written with LF
        with open(f, encoding="utf-8", newline="") as fh:
            text = fh.read()
        out["scanned"] += 1
        rel = f.relative_to(worktree).as_posix()
        hits = [(p, text.count(p)) for p in GENERIC_ENGINE_SENTENCES if p in text]
        if not hits:
            if LOOSE_ENGINE_PHRASE in text:
                out["loose"].append(rel)
            continue
        if sum(n for _p, n in hits) != 1:
            raise RuntimeError(f"{rel}: the generic engine sentence stands more than once "
                               f"({[(n, p[:60]) for p, n in hits]}) -- not rewritten")
        out["with_generic"] += 1
        _py, cs = _fiche_members(text)
        if not cs or not (worktree / cs).is_file():
            out["skipped"].append({"file": rel, "csharp": cs})
            continue
        sentence = csharp_engine_sentence(worktree, cs, _py or "")
        assert sentence.isascii() and not any(ch in sentence for ch in '"\\\n'), sentence
        if LOOSE_ENGINE_PHRASE in sentence or not sentence.startswith("Parite semantic :"):
            raise RuntimeError(f"engine sentence not measured for {cs}: {sentence}")
        pending.append((f, text, hits[0][0], {"file": rel, "csharp": cs, "sentence": sentence}))
    out["planned"] = [item for _f, _t, _old, item in pending]
    if check_only:
        return out
    n = -1
    try:
        for n, (f, text, old, item) in enumerate(pending):
            _write_as_read(f, text.replace(old, item["sentence"]))
    except OSError as exc:
        not_back = []
        for f, text, _old, item in reversed(pending[:n + 1]):
            try:
                _write_as_read(f, text)
            except OSError:
                not_back.append(item["file"])
        raise RuntimeError(
            f"batch stopped at {pending[n][3]['file']} ({type(exc).__name__}: {exc}); "
            f"{n + 1 - len(not_back)} file(s) put back to their text before the batch"
            + (f" -- NOT put back: {not_back}" if not_back else "")) from exc
    out["rewritten"] = out["planned"]
    return out


def register_pair(worktree: Path, source_rel: str, nb_rel: str, lane: str,
                  facts: dict | None = None) -> dict:
    """Register the NEW pair (source twin + new C# notebook) at delivery —
    parity_level semantic, schema python/csharp, attestation written LAST
    by reseal_pair (po-2028 order, held on 14 PRs). Rust notebooks are NOT
    registered: the registry schema has no rust member and lot 1 measured no
    Rust registration on review-accepted branches.

    The entry states DELIVERY facts only (harness, verifier verdict, execution
    count) -- no `bridge_verdict` (optional in the schema; a SOTA verdict is a
    firsthand judgment the harness does not make) and no 'verified firsthand'
    claim.

    `semantic`, never `native-both`. The registry schema reserves `native-both`
    for a pair whose EACH side does the notebook's work through a named
    external engine -- "un cote qui reimplemente le sujet du notebook a la main
    n'est PAS natif" -- and a C# port re-implements it by hand on both sides.
    This generator wrote `native-both` until 25/11; Hermes contested the line
    on two deliveries (CoursIA Integrales-01, 23/11; CoursIA#28196 Chaines-09,
    25/11), each contest costing a review round. The delivery record says why
    the level is `semantic` and why no verdict is carried, so their absence is
    read as a decision, not as an oversight.

    What the C# side computes with is READ in the port (csharp_engine_sentence),
    never claimed in advance: until 26/12 the entry said « sans moteur externe
    nommable » of every port, false of the ones that call scikit-learn through
    Python.NET (CoursIA lots 28 and 29). The level itself is unchanged here.

    The entry carries the engine and the entry point of each side and the
    independence value (#34219), READ in the code cells (`pair_engines`), or
    DECLARED by an operator who read the port (`facts["engines"]`,
    `facts["implementation_independence"]`: checked against the registry's rule
    before anything is written). Until 27/12 the entry carried neither and only
    the CI's per-pair audit refused it (PR CoursIA#35034)."""
    source_rel = source_rel.replace("\\", "/")
    nb_rel = nb_rel.replace("\\", "/")
    base_stem, lang = split_port_name(nb_rel)
    if lang != "C#":
        return {"registered": False,
                "why": f"language {lang!r} is not a registry member (python/csharp)"}
    if pair_member(worktree, source_rel, "name"):
        return {"registered": False, "why": "source twin already in a pair"}
    if _csharp_member_exists(worktree, nb_rel):
        return {"registered": False, "why": "notebook already in a pair"}
    family = Path(nb_rel).parent.relative_to("MyIA.AI.Notebooks").as_posix() \
        if nb_rel.startswith("MyIA.AI.Notebooks/") else Path(nb_rel).parent.as_posix()
    name = f"{base_stem} C#"
    facts = facts or {}
    read = pair_engines(worktree, source_rel, nb_rel)
    engines, value = read["engines"], read["implementation_independence"]
    reading = read["reading"]
    declared = {key: facts.get(key) for key in ("engines", "implementation_independence")}
    if any(item is not None for item in declared.values()):
        # An operator who read the port states what the cells cannot say; the registry's own
        # rule decides whether it holds, and a declaration that does not is refused by name.
        errors = engine_errors(declared["engines"], declared["implementation_independence"],
                               ("python", "csharp"))
        if errors:
            return {"registered": False, "why": "; ".join(errors)}
        engines = {side: declared["engines"][side] for side in ("python", "csharp")}
        value, reading = declared["implementation_independence"], "declared"
    said = _READING_SAID.get(reading, "")
    entry = (
        f"- name: \"{name}\"\n"
        f"  family: {family}\n"
        f"  python: {source_rel}\n"
        f"  csharp: {nb_rel}\n"
        f"  parity_level: semantic\n"
        f"{engines_block(engines, value)}"
        f"  known_differences:\n"
        f"    - \"Enregistrement de livraison ({lane}, harnais nb_coder stages 0-5) : "
        f"portage C# de {Path(source_rel).name}. "
        # `kernel_read` is set when stage 5 found NO recorded execution (an old
        # trace, or no cell ever ran): the name is a READING, not a measurement,
        # and the registry must not upgrade it to "Execution reelle". The value
        # stays ASCII -- the accented PR-body note never enters this line.
        f"{'Kernel lu (execution non enregistree)' if facts.get('kernel_read') else 'Execution reelle sur kernel'} "
        f"{facts.get('kernel', 'n/a')} : {facts.get('executed_cells', 'n/a')} cellules, "
        f"0 erreur. Verification independente : {facts.get('verdict', 'n/a')}. "
        f"Premiere attestation ecrite par l'integration de livraison (check_twin_parity "
        f"--update), en DERNIERE operation (cf #8957). "
        # What the C# side computes with, read in the port (ASCII, as the rest of
        # the entry). Neither registry identifier is spelled in this prose: a
        # registry-wide grep for a level or for a verdict must only ever hit a
        # field (CoursIA#28196).
        f"{csharp_engine_sentence(worktree, nb_rel, source_rel)} "
        f"{said + ' ' if said else ''}"
        f"Aucun verdict de pont porte : jugement de premiere main, laisse a la review.\"\n")
    root, fiches = worktree / TWIN_PAIRS_DIR, registry_fiches(worktree)
    file_name = f"{_slug(name)}.yaml"
    if any(f.name == file_name for f in fiches):
        return {"registered": False, "why": f"{file_name} already exists"}
    # Once the registry is filed by family, a pair file at its root is a finding of the
    # flat-directory guard. `family` is the folder of the notebook, a real one.
    filed = any(f.parent != root for f in fiches)
    dest = (root / family if filed else root) / file_name
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(entry, encoding="utf-8", newline="")
    return {"registered": True, "file": dest.relative_to(worktree).as_posix(),
            "pair": name, "engines": engines, "implementation_independence": value,
            "reading": reading}


# ------------------------------------------------------------------ rust side of a pair

RUST_SIDE_NOTE_MAX = 1500


def rust_side_note(worktree: Path, nb_rel: str, source_rel: str, lane: str,
                   date: str | None = None) -> str:
    """The `known_differences` line of a Rust side: what the harness MEASURED on the two
    notebooks and in the conformance entry it wrote, nothing else -- no verdict, no
    adjective. One line, no quote and no backslash (it sits in a YAML double-quoted scalar)."""
    worktree = Path(worktree)
    cells = _notebook_cells(worktree / nb_rel)
    code = [c for c in cells if c.get("cell_type") == "code"]
    ran = bool(code) and all(c.get("execution_count") for c in code) and not any(
        o.get("output_type") == "error" for c in code for o in c.get("outputs") or [])
    parts = [f"{date or _dt.date.today().isoformat()} ({lane}, harnais nb_coder) : côté Rust ajouté, "
             f"{Path(nb_rel).name}, {len(cells)} cellules dont {len(code)} de code"
             + (", toutes exécutées sous evcxr sans erreur" if ran else "")]
    figures = sorted(rich_output_cells(worktree / source_rel) & {
        i for i, c in enumerate(cells)
        if any("image/svg+xml" in (o.get("data") or {}) for o in c.get("outputs") or [])})
    if figures:
        parts.append("figures : matplotlib côté Python, SVG écrit à la main côté Rust (cellules "
                     + ", ".join(map(str, figures)) + ")")
    libs = _python_libs(worktree / source_rel)
    if libs:
        parts.append("bibliothèques Python remplacées par un calcul en bibliothèque standard Rust : "
                     + ", ".join(libs))
    entry = worktree / conformance_file(nb_rel)
    if entry.is_file():
        text = entry.read_text(encoding="utf-8")
        parts.append(f"conformité : {len(re.findall(r'(?m)^    - id: ', text))} mesure(s) dans "
                     f"rust_conformance.d/{entry.name}")
        notes = [m.group(1).strip() for m in re.finditer(r"(?m)^#   - (.+)$", text)]
        if notes:
            parts.append("écarts et cellules non mesurées : " + " ; ".join(notes))
    note = " ".join(". ".join(parts).replace("\\", "/").replace('"', "'").split())
    if len(note) <= RUST_SIDE_NOTE_MAX:
        return note
    # Too long: stop after a whole item and say where the rest is, never inside a sentence.
    tail = f" ; suite dans rust_conformance.d/{entry.name}"
    head = note[:RUST_SIDE_NOTE_MAX - len(tail)]
    cut = head.rfind(" ; ")
    return (head[:cut] if cut > 0 else head.rstrip() + "…") + tail


# What a std-only port computes itself: named in the note only when the twin imports it.
_NO_RUST_STD = {"numpy", "scipy", "pandas", "networkx", "matplotlib", "seaborn", "sympy", "nashpy",
                "pulp", "ortools", "sklearn", "statsmodels", "z3", "torch"}


def _join(value) -> str:
    return "".join(value) if isinstance(value, list) else str(value or "")


def _notebook_cells(path: Path) -> list[dict]:
    """The cells as the harness numbers them: without a Quarto front-matter cell."""
    nb = json.loads(Path(path).read_text(encoding="utf-8"))
    return (_FRONT.without_front_matter(nb) or {}).get("cells") or []


def _python_libs(source: Path) -> list[str]:
    """The libraries the Python twin imports and Rust's standard library does not have."""
    return sorted({m.group(1) for c in _notebook_cells(source) if c.get("cell_type") == "code"
                   for m in re.finditer(r"(?m)^\s*(?:import|from)\s+(\w+)", _join(c.get("source")))
                   if m.group(1) in _NO_RUST_STD})


def rust_engine_sentence(worktree: Path, nb_rel: str, source_rel: str) -> str:
    """What the Rust side computes with, MEASURED on the two notebooks: the crates its cells
    load, or the standard library alone and the Python libraries it goes without."""
    worktree = Path(worktree)
    crates = sorted({m.group(1) for c in _notebook_cells(worktree / nb_rel)
                     if c.get("cell_type") == "code"
                     for m in re.finditer(r"(?m)^\s*:dep\s+([\w-]+)", _join(c.get("source")))})
    if crates:
        return f"Côté Rust (evcxr) : crates {', '.join(crates)}."
    libs = _python_libs(worktree / source_rel)
    return ("Côté Rust (evcxr) : bibliothèque standard seule"
            + (f", sans les bibliothèques importées par le jumeau Python ({', '.join(libs)})"
               if libs else "") + ".")


def _strict_yaml(text: str):
    """The document, duplicate keys refused (PyYAML keeps the last one without a word); None
    when it does not parse, or without PyYAML. Lazy: the rest of the module needs no YAML."""
    try:
        import yaml
    except ImportError:
        return None

    class Strict(yaml.SafeLoader):
        def construct_mapping(self, node, deep=False):
            keys = [self.construct_object(k, deep=True) for k, _ in node.value]
            if len(keys) != len(set(map(str, keys))):
                raise yaml.YAMLError("duplicate key")
            return super().construct_mapping(node, deep=deep)
    try:
        return yaml.load(text, Loader=Strict)
    except (yaml.YAMLError, ValueError, TypeError):
        return None


def _pair_mapping(doc) -> dict | None:
    """The one pair of a file, written bare or as a one-item list."""
    if isinstance(doc, list) and len(doc) == 1:
        doc = doc[0]
    return doc if isinstance(doc, dict) else None


def _pair_nodes(text: str) -> dict | None:
    """`{key: (key node, value node)}` of the pair, with the marks of its source text."""
    import yaml
    root = yaml.compose(text, Loader=yaml.SafeLoader)
    if isinstance(root, yaml.SequenceNode) and len(root.value) == 1:
        root = root.value[0]
    if not isinstance(root, yaml.MappingNode) or root.flow_style:
        return None
    return {k.value: (k, v) for k, v in root.value}


def _insert_below(text: str, pos: int, line: str) -> str:
    """`text` with `line` on its own row right after the row where a value ends at `pos`
    (a multi-line scalar may close alone at column 0; the last row may have no newline)."""
    row = text.rfind("\n", 0, pos) + 1
    if row and not text[row:pos].strip():       # a block scalar ends at the start of the next row
        at = row
    else:
        nl = text.find("\n", pos)
        at = len(text) if nl < 0 else nl + 1
    eol = "\r\n" if "\r\n" in text else "\n"
    if at and text[at - 1] != "\n":
        return text + eol + line
    return text[:at] + line + eol + text[at:]


def with_rust_engine(text: str, engine: dict) -> str | None:
    """The pair file with `engine` declared for the Rust side of an entry that carries the
    engines of its other sides (#34219: every declared side has one). Called once `rust:` is
    declared.

    The value stands when the registry's rule still accepts it beside the third name: a
    judgment written by hand is not replaced by the reading of the names. It is read again,
    from the three names, only when the rule refuses it (`same-engine` beside a Rust port
    that loads another crate).

    The text itself when there is nothing to add: an entry written before the field (never
    completed here), or one that already names Rust. None when the result does not read back
    as exactly that."""
    old = _pair_mapping(_strict_yaml(text))
    if (old is None or "rust" not in old or not isinstance(old.get("engines"), dict)
            or not old["engines"] or "rust" in old["engines"]):
        return text
    nodes = _pair_nodes(text)
    block = nodes.get("engines") if nodes else None
    if not block or block[1].flow_style or not block[1].value:
        return None
    last = block[1].value[-1]
    new = _insert_below(text, last[1].end_mark.index,
                        _engine_line("rust", engine, " " * last[0].start_mark.column))
    engines = old["engines"] | {"rust": engine}
    names = {side: str((e.get("engine") if isinstance(e, dict) else e) or "")
             for side, e in engines.items()}
    held = old.get("implementation_independence")
    value = held if isinstance(held, str) and not engine_errors(engines, held, tuple(engines)) \
        else independence_of(names)
    again = _pair_nodes(new) if _strict_yaml(new) is not None else None
    if not again:
        return None
    if again.get("implementation_independence"):
        node = again["implementation_independence"][1]
        new = new[:node.start_mark.index] + value + new[node.end_mark.index:]
    else:
        new = _insert_below(new, again["engines"][1].value[-1][1].end_mark.index,
                            " " * block[0].start_mark.column + f"implementation_independence: {value}")
    want = old | {"engines": engines, "implementation_independence": value}
    return new if _pair_mapping(_strict_yaml(new)) == want else None


def with_rust_side(text: str, nb_rel: str, note: str,
                   rust_engine: dict | None = None) -> str | None:
    """The pair file with `rust:` declared and `note` appended to `known_differences`, every
    other byte kept; None when the result does not read back as exactly that.

    Placed by the YAML marks, not by line shapes (22/12, 551 real files: a quoted item wrapped
    at the dash column, or closed alone at column 0, took the note INSIDE its text).

    `rust_engine` = what the Rust port computes with (`rust_side_engine`): an entry that
    carries the engines of its sides receives the Rust side's too, never an entry written
    before the field."""
    old = _pair_mapping(_strict_yaml(text))
    if old is None or "rust" in old:
        return None
    nodes = _pair_nodes(text)
    anchor = nodes and next((nodes[k] for k in ("csharp", "python") if k in nodes), None)
    if not anchor:
        return None
    pad = " " * anchor[0].start_mark.column
    value = nb_rel if re.fullmatch(r"[\w./-]+", nb_rel) else json.dumps(nb_rel, ensure_ascii=False)
    item = json.dumps(note, ensure_ascii=False)
    key, known = nodes.get("known_differences", (None, None))
    new, rows = text, []
    if key is None:
        last = max((v for _, v in nodes.values()), key=lambda v: v.end_mark.index)
        rows = [(last.end_mark.index, f"{pad}known_differences:"),
                (last.end_mark.index, f"{pad}  - {item}")]
    elif known.tag.endswith(":null"):
        rows = [(key.end_mark.index, f"{pad}  - {item}")]
    elif not known.tag.endswith(":seq"):
        return None
    elif known.flow_style:
        at = known.end_mark.index - 1
        new = text[:at] + (", " if known.value else "") + item + text[at:]
    else:
        rows = [(known.value[-1].end_mark.index, " " * known.start_mark.column + f"- {item}")]
    for at, row in reversed(rows):              # same place twice: the second row goes first
        new = _insert_below(new, at, row)
    # The anchor sits above or below what was just written: read its mark again.
    again = _pair_nodes(new) if _strict_yaml(new) is not None else None
    if not again:
        return None
    new = _insert_below(new, again[anchor[0].value][1].end_mark.index, f"{pad}rust: {value}")
    want = old | {"rust": nb_rel, "known_differences": [*(old.get("known_differences") or []), note]}
    if rust_engine and isinstance(old.get("engines"), dict):
        settled = with_rust_engine(new, rust_engine)      # it reads its own result back
        if settled is None:
            return None
        new = settled
        want = (old | {"rust": nb_rel,
                       "known_differences": [*(old.get("known_differences") or []), note]}
                | {k: v for k, v in (_pair_mapping(_strict_yaml(new)) or {}).items()
                   if k in ("engines", "implementation_independence")})
    return new if _pair_mapping(_strict_yaml(new)) == want else None


_HARNESS_NOTE = r"\d{4}-\d{2}-\d{2} \([^)]*, harnais nb_coder\) : côté Rust ajouté, "


def with_fresh_note(text: str, nb_name: str, note: str) -> str:
    """The pair file with the note THIS HARNESS wrote for `nb_name` rewritten from today's
    measures: a revision that changes the cells left the first delivery's counts behind. A
    note written or reworded by hand never matches, and a note that says the same thing keeps
    its date: the file comes back byte-identical."""
    pair = _pair_mapping(_strict_yaml(text)) or {}
    known = pair.get("known_differences")
    if not isinstance(known, list):
        return text
    mine = [k for k, item in enumerate(known) if isinstance(item, str)
            and re.match(_HARNESS_NOTE + re.escape(nb_name) + ",", item)]
    if not mine or known[mine[-1]][10:] == note[10:]:
        return text
    node = _pair_nodes(text)["known_differences"][1].value[mine[-1]]
    if node.style in ("|", ">"):
        return text
    new = (text[:node.start_mark.index] + json.dumps(note, ensure_ascii=False)
           + text[node.end_mark.index:])
    want = pair | {"known_differences": [note if k == mine[-1] else item
                                         for k, item in enumerate(known)]}
    return new if _pair_mapping(_strict_yaml(new)) == want else text


def with_known_differences(text: str, items: list[str] | tuple[str, ...]) -> str | None:
    """The pair file with each of `items` that is not there yet added at the end of
    `known_differences`; the text itself when there is nothing to add, None when the result
    does not read back as exactly that."""
    for item in items:
        pair = _pair_mapping(_strict_yaml(text)) or {}
        known = pair.get("known_differences")
        if not isinstance(known, list) or not known:
            return None
        if item in known:
            continue
        node, value = _pair_nodes(text)["known_differences"][1], json.dumps(item, ensure_ascii=False)
        if node.flow_style:
            at = node.end_mark.index - 1
            new = text[:at] + ", " + value + text[at:]
        else:
            new = _insert_below(text, node.value[-1].end_mark.index,
                                " " * node.start_mark.column + f"- {value}")
        if _pair_mapping(_strict_yaml(new)) != pair | {"known_differences": [*known, item]}:
            return None
        text = new
    return text


_TWO_SIDES = re.compile(r"\b([LlDd]es)\s+(?:deux|DEUX)\s+"
                        r"(c[oô]t[eé]s|carnets|notebooks|jumeaux|twins|versions|impl[eé]mentations)\b")


def with_rust_in_reason(text: str, sentence: str) -> str:
    """The pair file whose `bridge_verdict_reason` counts the Rust side: "les deux carnets" of
    a Python and C# pair becomes "les carnets Python et C#", and `sentence` closes the text.

    The reviews of 22/12 found it in nearly every port: the pair had three notebooks and its
    reason still spoke of two. A reason that already names Rust was written with it in mind and
    is left alone, as is a pair without a C# side ("les deux" is then Python and Rust). The
    text comes back unchanged when the result does not read back as exactly that."""
    pair = _pair_mapping(_strict_yaml(text)) or {}
    old = pair.get("bridge_verdict_reason")
    if (not isinstance(old, str) or not old.strip() or re.search(r"\bRust\b", old)
            or not all(pair.get(side) for side in ("python", "csharp", "rust"))):
        return text

    def three(value: str) -> str:
        return _TWO_SIDES.sub(r"\1 \2 Python et C#", value)
    end = "" if re.search(r"[.!?…]\W*$", old.strip()) else "."
    want = f"{three(old).rstrip()}{end} {sentence}"
    node = _pair_nodes(text)["bridge_verdict_reason"][1]
    at, stop = node.start_mark.index, node.end_mark.index
    if node.style in ("|", ">"):
        # The block keeps its rows, the sentence is one more of them.
        body = three(text[at:stop].rstrip())
        row = body.rfind("\n") + 1
        pad = body[row:len(body) - len(body[row:].lstrip())]
        eol = "\r\n" if "\r\n" in text else "\n"
        new = text[:at] + body + end + eol + pad + sentence + text[at + len(text[at:stop].rstrip()):]
    else:
        new = text[:at] + json.dumps(want, ensure_ascii=False) + text[stop:]
    got = _pair_mapping(_strict_yaml(new)) or {}
    said = got.get("bridge_verdict_reason")
    same = isinstance(said, str) and said.split() == want.split()
    return new if same and got == pair | {"bridge_verdict_reason": said} else text


def register_rust_side(worktree: Path, pair_name: str, nb_rel: str, source_rel: str,
                       lane: str, notes: list[str] | tuple[str, ...] = ()) -> dict:
    """Declare the Rust port in the pair of its twins (CoursIA#27098 schema: `rust:` beside
    `python:` and `csharp:`), so that the attestation written next carries `rust_sha` and
    `content_rust_sha`.

    Every issue of the Rust lots asks for it, and six PRs of six came back on 22/12 because
    the integration resealed Python and C# alone. Idempotent; a pair that already declares
    another Rust notebook is left alone and said. `held`: the pair file on disk declares this
    notebook. `file`: the pair file, only when it was written.

    `notes` = the differences an operator states beside the measured line (a review asks for
    "SHA-256 written in std", "the exercises return an Option"): the measures cannot say them,
    and a second push for them alone restarts the CI of the pull request."""
    worktree = Path(worktree)
    nb_rel = nb_rel.replace("\\", "/")
    out = {"declared": False, "held": False}
    if not is_rust_port(nb_rel):
        return out | {"why": "not a Rust port"}
    intent = _pair_intent_fields(worktree, pair_name)
    if not intent:
        return out | {"why": "pair file not found"}
    path = worktree / intent["file"]
    text = path.read_bytes().decode("utf-8")
    pair = _pair_mapping(_strict_yaml(text))
    if pair is None:
        return out | {"why": f"unreadable pair file: {intent['file']}"
                      if importlib.util.find_spec("yaml")
                      else "PyYAML is missing from this interpreter: the pair file cannot be extended"}
    held = str(pair.get("rust") or "").replace("\\", "/")
    if held and held != nb_rel:
        return out | {"why": f"the pair declares another Rust notebook: {held}"}
    note = rust_side_note(worktree, nb_rel, source_rel, lane)
    engine = rust_engine_sentence(worktree, nb_rel, source_rel)
    # An entry that carries the engines of its sides carries the Rust side's too (#34219); an
    # entry written before the field is left as it is.
    side_engine = rust_side_engine(worktree, nb_rel) if isinstance(pair.get("engines"), dict) else None
    if held:
        fresh = with_rust_in_reason(with_fresh_note(text, Path(nb_rel).name, note), engine)
        new = with_known_differences(fresh, notes)
        if new is not None and side_engine:
            new = with_rust_engine(new, side_engine)
        if new is None:
            return out | {"held": True, "why": f"unknown shape, operator notes not written: {intent['file']}"}
        if new == text:
            return out | {"held": True, "why": "already declared"}
        path.write_bytes(new.encode("utf-8"))
        return out | {"held": True, "file": intent["file"], "why": "already declared, note refreshed"}
    new = with_rust_side(text, nb_rel, note, side_engine)
    new = new and with_known_differences(new, notes)
    if new is None:
        return out | {"why": f"unknown shape: {intent['file']}"}
    path.write_bytes(with_rust_in_reason(new, engine).encode("utf-8"))
    return {"declared": True, "held": True, "file": intent["file"]}


def declare_and_seal(worktree: Path, pair_name: str, nb_rel: str, source_rel: str,
                     lane: str, notes: list[str] | tuple[str, ...] = ()) -> dict:
    """The end of an integration, shared by the driver's stage 5 and `_reseal_after`: declare
    the Rust side, then seal. (22/12: stage 5 called the reseal alone, so every first
    delivery left the pair without its Rust side.)

    A refused seal takes the declaration back, byte for byte: a declared side without its
    fingerprints is a red guard on main. `wrote` = the registry has something to commit;
    `rust_held` = None outside a Rust port, else True when the pair declares this notebook
    AND its last attestation carries it."""
    worktree = Path(worktree)
    intent = _pair_intent_fields(worktree, pair_name) or {}
    path = worktree / intent["file"] if intent.get("file") else None
    before = path.read_bytes() if path else None
    side = register_rust_side(worktree, pair_name, nb_rel, source_rel, lane, notes)
    reseal = reseal_pair(worktree, pair_name, lane, nb_rel)
    if side.get("file") and not reseal.get("ok"):
        path.write_bytes(before)
        side = {"declared": False, "held": side["held"] and not side["declared"],
                "why": "reseal refused, the pair file was put back"}
    held = None
    if is_rust_port(nb_rel):
        held = bool(side.get("held") and _rust_side_sealed(worktree, pair_name))
    return {"rust_side": side, "reseal": reseal, "rust_held": held,
            "wrote": bool(side.get("file") or reseal.get("audit_files"))}


def rust_side_guard(sealed: dict) -> list[dict]:
    """One red guard when the pair of a Rust port ends without that port: the branch is kept,
    unpushed, instead of a PR that comes back for it."""
    if sealed.get("rust_held") is not False:
        return []
    side, reseal = sealed.get("rust_side") or {}, sealed.get("reseal") or {}
    why = side.get("why") or "the last attestation does not carry the Rust side"
    if not reseal.get("ok"):
        why += f" ; reseal: {reseal.get('why') or (reseal.get('tail') or '')[-200:]}"
    return [{"guard": "rust-side", "cmd": "declare_and_seal", "rc": 1, "tail": why,
             "timed_out": False}]


def commit_registry(worktree: Path, message: str) -> dict:
    """Commit what a seal wrote, so the guards read it at HEAD; `{"ok", "tail"}`."""
    rc, out = _git(worktree, "add", "--", TWIN_PAIRS_DIR.as_posix())
    if rc == 0:
        rc, out = _git(worktree, *GIT_IDENTITY, "commit", "-m", message)
    return {"ok": rc == 0, "tail": out[-300:] if rc else ""}


def registry_commit_guard(done: dict | None) -> list[dict]:
    """A registry commit that failed is red too: the guards replayed on the working tree would
    say green on a branch whose push carries no attestation."""
    if not done or done.get("ok"):
        return []
    return [{"guard": "registry-commit", "cmd": "git commit", "rc": 1,
             "tail": done.get("tail") or "", "timed_out": False}]


_NAV_FILTER = None


def _nav_filter():
    """Lazy load of the bounded nav-insertion reseal filter (same folder)."""
    global _NAV_FILTER
    if _NAV_FILTER is None:
        spec = importlib.util.spec_from_file_location(
            "nb_coder_nav_reseal_filter",
            Path(__file__).resolve().with_name("nb_coder_nav_reseal_filter.py"))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        _NAV_FILTER = mod
    return _NAV_FILTER


def _pair_intent_fields(worktree: Path, pair_name: str) -> dict | None:
    """`python:` member (and siblings) of the registered pair `pair_name`,
    read line by line from the pair files (no yaml import)."""
    for f in registry_fiches(worktree):
        text = f.read_text(encoding="utf-8", errors="replace")
        m = re.search(r"^(?:-\s+)?name:\s*['\"]?([^'\"\n]+?)['\"]?\s*$", text, re.MULTILINE)
        if not m or m.group(1).strip() != pair_name:
            continue
        fields = {"name": pair_name, "file": f.relative_to(worktree).as_posix()}
        for key in ("python", "csharp", "rust"):
            mk = re.search(rf"^\s*{key}:\s*['\"]?([^'\"\n]+?)['\"]?(?:\s+#.*)?\s*$", text,
                           re.MULTILINE)
            if mk:
                fields[key] = mk.group(1).strip()
        return fields
    return None


def _latest_attestation(worktree: Path, pair_name: str) -> dict | None:
    """The pair's last attestation (highest zero-padded index file)."""
    files = sorted((p for d in attestation_dirs(worktree, pair_name) for p in d.glob("*.yaml")
                    if ATTESTATION_NAME_RE.match(p.name)), key=lambda p: (p.name, p.as_posix()))
    if not files:
        return None
    out = {"file": files[-1].relative_to(worktree).as_posix()}
    for line in files[-1].read_text(encoding="utf-8", errors="replace").splitlines():
        m = re.match(r"^([a-z_]+):\s*'?([^'\n]*)'?\s*$", line)
        if m:
            out[m.group(1)] = m.group(2).strip()
    return out


def nav_filter_assess(worktree: Path, pair_name: str, notebook: str) -> dict:
    """Read-only half of ``nav_filter_reseal``: all the refusal checks, the
    filter decision and the reason text. Returns ``{"ok", "matched", "why",
    "filter", "reason", "stale", "base_git_sha", "metadata_only_drift"}``;
    writes nothing (the replay on past port commits calls this directly).

    Which base is "current" (measured 18/12, CoursIA#32861, station 4): the
    attestation is current when the parent commit's twin carries the ATTESTED
    CONTENT (``content_python_sha``) -- the very criterion of the registry's
    own gate, which answered ``base=OK`` on that grain.  Its git blob may
    differ from ``python_sha`` when the twin received a notebook-metadata-only
    change after the seal (kernelspec, ``language_info``...): #31140 fixed
    the kernelspec of the whole ArgumentAnalysis series on 08/12, twelve days
    after the seals of 26/11, and every port of that series was then refused
    as ``base périmée`` with a guard still red.  A parent whose CONTENT
    differs from the attested one is still refused as ``base périmée``: the
    seal then no longer describes what the reseal would bless.  In the
    metadata-only case the nav filter compares HEAD to the PARENT's twin
    (the attested blob carries the old metadata, and top-level keys must be
    equal on both sides of the comparison).  The attested blob is read back
    on BOTH paths (#2265): an attestation whose blob is unreadable or whose
    content is not ``content_python_sha`` is refused -- on the drift path
    that check runs too, but the comparison base stays the parent's twin."""
    navf = _nav_filter()
    notebook = notebook.replace("\\", "/")
    out: dict = {"ok": False, "matched": False}
    # v2 (26/12, lot 28 CoursIA#34946..34949): a C# port is admitted like a Rust
    # port. Both make the Python twin drift by the same canonical nav insertion;
    # the approved C# grain ended `twin-parity-changed` red on « not a Rust port (C#) »
    # and the lane had to reseal by hand.
    lang = twin_display_lang(notebook)
    if lang not in ("Rust", "C#"):
        return out | {"why": f"not a Rust or C# port ({lang})"}
    intent = _pair_intent_fields(worktree, pair_name) or {}
    py = intent.get("python", "").replace("\\", "/")
    if not py:
        return out | {"why": "pair python member not found in twin_pairs.d"}
    att = _latest_attestation(worktree, pair_name)
    if not att or not att.get("python_sha") or not att.get("content_python_sha"):
        return out | {"why": "no attestation with python_sha/content_python_sha"}
    attested_git, attested_content = att["python_sha"], att["content_python_sha"]
    base_ref = _branch_base(worktree)
    rc, parent_sha = _git(worktree, "rev-parse", f"{base_ref}:{py}")
    parent_sha = parent_sha.strip()
    if rc != 0 or not parent_sha:
        return out | {"why": f"parent blob of {py} unreadable"}
    base_text, base_git = None, attested_git
    if parent_sha != attested_git:
        # Not the attested blob: a stale base ONLY if the CONTENT moved too.
        rc, parent_text = _git(worktree, "show", f"{base_ref}:{py}")
        if rc != 0 or not parent_text.strip():
            return out | {"why": f"jumeau illisible au parent : {py}"}
        try:
            parent_content = navf.content_sha(parent_text)
        except ValueError as exc:
            return out | {"why": f"jumeau illisible au parent : {exc}"}
        if parent_content != attested_content:
            return out | {"why": f"base périmée : parent {parent_sha[:12]} != blob "
                                 f"attesté {attested_git[:12]} (contenu "
                                 f"{parent_content[:12]} != content_python_sha "
                                 f"{attested_content[:12]})", "stale": True}
        # The parent's twin carries the ATTESTED CONTENT (canonicalised, its
        # top-level `metadata` excepted): the drift is metadata-only up to
        # canonicalisation (a re-serialisation changes a blob too). The
        # comparison base is the parent's twin -- it carries the new metadata;
        # the attested blob is still read back below (coherence check, #2265),
        # but it is not the base of the comparison on this path.
        base_text, base_git = parent_text, parent_sha
    rc, target_sha = _git(worktree, "rev-parse", f"HEAD:{notebook}")
    if rc != 0 or not target_sha.strip():
        return out | {"why": f"cible absente à HEAD : {notebook}"}
    # The attested blob is read back on BOTH paths (#2265): its content must
    # be the attested content_python_sha, whatever base the comparison uses.
    rc, attested_text = _git(worktree, "cat-file", "-p", attested_git)
    if rc != 0:
        return out | {"why": "blob attesté illisible (objet absent du dépôt)"}
    try:
        got_content = navf.content_sha(attested_text)
    except ValueError as exc:
        return out | {"why": f"blob attesté illisible : {exc}"}
    if got_content != attested_content:
        return out | {"why": f"attestation incohérente : contenu {got_content[:12]} "
                             f"!= content_python_sha {attested_content[:12]}",
                      "stale": True}
    if base_text is None:
        base_text = attested_text
    rc, head_text = _git(worktree, "show", f"HEAD:{py}")
    if rc != 0:
        return out | {"why": f"jumeau illisible à HEAD : {py}"}
    fres = navf.filter_nav_only_change(
        base_text, head_text, twin_rel=py, target_name=Path(notebook).name, lang=lang)
    out["filter"] = fres
    if not fres.get("ok"):
        return out | {"why": fres.get("why") or "filtre : refus",
                      "base_git_sha": base_git,
                      "metadata_only_drift": base_git != attested_git}
    reason = navf.build_reason(
        fres, twin_rel=py, target_name=Path(notebook).name,
        attested_git_sha=attested_git, attested_content_sha=attested_content,
        attested_file=att.get("file", "?"), base_git_sha=base_git)
    return out | {"matched": True, "reason": reason,
                  "attested_file": att.get("file"), "base_git_sha": base_git,
                  "metadata_only_drift": base_git != attested_git}


def _branch_base(worktree: Path) -> str:
    """The commit the twin is compared FROM: where this branch left `origin/main`.

    `HEAD^` was right for a delivery (the integration commit sits on the generation commit,
    whose twin is main's) and wrong for everything after it: on a revision, or once
    `--sync-main` has folded main in, `HEAD^` already carries the nav link and the seal was
    refused as « base périmée » (22/12, six revisions resealed by hand). `HEAD^` stays the
    answer where the branch cannot be placed against main."""
    rc, base = _git(worktree, "merge-base", "HEAD", "origin/main")
    rc_h, head = _git(worktree, "rev-parse", "HEAD")
    base = base.strip()
    return base if rc == 0 and rc_h == 0 and base and base != head.strip() else "HEAD^"


def nav_filter_reseal(worktree: Path, pair_name: str, notebook: str,
                      lane: str) -> dict:
    """Bounded AUTOMATIC reseal when the organ refused an asymmetric drift.

    Defect (step 5, Rust ports of CoursIA, 15..17/12): `plan_nav_link` appends
    the inbound edge to the Python twin; the twin blob changes, its registered
    counterpart does not, `check_twin_parity.py --update` (and `--force`)
    refuses as `asymetrique` (#22267) and the guard `twin-parity-changed`
    stays red with no attestation to commit.

    This path writes nothing itself. It admits the reseal ONLY when ALL hold
    (`nav_filter_assess`): the port is a Rust or C# port (v2, 26/12); the pair
    is registered with a Python member; the parent commit's twin IS the pair's
    latest attested twin (same git blob, or at least the same attested CONTENT
    after a notebook-metadata-only change -- a stale attestation is refused);
    the attested blob reads back with the attested CONTENT (an unreadable or
    incoherent attestation is refused, #2265); the target exists at HEAD; and
    the ONLY difference base twin -> HEAD twin is
    one of the four canonical generated shapes (extended nav bar / final
    pointer / nav table row / marker-free link), target = the Rust or C#
    sister of this twin (the language of the port), no other cell, key,
    output, order or prose change
    (`nb_coder_nav_reseal_filter.filter_nav_only_change`). It then
    hands a narrow machine reason to the repo's own organ (`--update --reason
    … --audit-kind measured` — automatic provenance, never a simulated
    `manual` audit, never a general reason) and replays `--check`.
    """
    out = nav_filter_assess(worktree, pair_name, notebook)
    if not out.get("matched"):
        return out
    reason = out["reason"]
    proc = run_guard_bounded(
        ["scripts/notebook_tools/check_twin_parity.py", "--update",
         "--pair", pair_name, "--by", lane, "--reason", reason,
         "--audit-kind", "measured"],
        cwd=worktree, timeout=RESEAL_TIMEOUT_S, grace=GUARD_KILL_GRACE_S)
    audit = _attested(worktree, pair_name)
    if getattr(proc, "timed_out", False) or proc.returncode != 0 or not audit:
        return out | {"ok": False,
                      "why": f"organe : rc={getattr(proc, 'returncode', None)} "
                             f"audit={len(audit)}",
                      "rc": getattr(proc, "returncode", None),
                      "audit_files": audit,
                      "tail": ((proc.stdout or "") + (proc.stderr or ""))[-400:]}
    chk = run_guard_bounded(
        ["scripts/notebook_tools/check_twin_parity.py", "--check",
         "--pair", pair_name],
        cwd=worktree, timeout=RESEAL_TIMEOUT_S, grace=GUARD_KILL_GRACE_S)
    if getattr(chk, "timed_out", False) or chk.returncode != 0:
        return out | {"ok": False,
                      "why": f"rejeu --check rc={getattr(chk, 'returncode', None)}",
                      "audit_files": audit,
                      "tail": ((chk.stdout or "") + (chk.stderr or ""))[-400:]}
    return out | {"ok": True, "reason": reason, "audit_files": audit,
                  "check_rc": 0}


def reseal_pair(worktree: Path, pair_name: str, lane: str,
                notebook: str | None = None) -> dict:
    """Re-seal a pair with the repo's own tool (``check_twin_parity.py
    --update``), like the lot-1 hand reseal. Records the git blob SHAs AT
    HEAD, so the notebook, README row and inbound link must already be
    COMMITTED (po-2028: attestation LAST). ``--update`` can refuse as a no-op
    blob-only on a content change (measured po-2028): before retrying with
    ``--force``, the pair's OWN check decides whether a seal is actually
    missing -- a forced duplicate attestation on an already-sealed pair would
    be exactly the false audit the registry's design gate forbids (#9399).
    When both refusals are the asymmetric drift of a canonical nav insertion
    (Rust or C# port), the bounded automatic filter ``nav_filter_reseal`` is
    tried last -- never on anything else."""
    out = {"pair": pair_name, "forced": False}

    def _run(*extra: str) -> subprocess.CompletedProcess:
        return run_guard_bounded(
            ["scripts/notebook_tools/check_twin_parity.py",
             *extra, "--pair", pair_name]
            + (["--by", lane] if "--update" in extra else []),
            cwd=worktree, timeout=RESEAL_TIMEOUT_S, grace=GUARD_KILL_GRACE_S)

    earlier = branch_attestations(worktree, pair_name, lane) \
        if notebook and is_rust_port(notebook) else []
    if earlier:
        # A revision of a delivered port: the drift is read from MAIN's attestation, never
        # from the one this branch wrote for its previous draft -- « the Rust side alone
        # moved » is an asymmetric drift the organ refuses, rightly, on main.
        if _rust_side_sealed(worktree, pair_name) and _run("--check").returncode == 0:
            return out | {"ok": True, "rc": 0, "audit_files": [],
                          "skipped": "already sealed at HEAD"}
        for rel in earlier:
            _git(worktree, "rm", "-q", "--", rel)
        redone = reseal_pair_from(worktree, pair_name, lane, notebook, _run, out)
        if not redone.get("ok"):
            for rel in earlier:
                _git(worktree, "restore", "--source=HEAD", "--staged", "--worktree", "--", rel)
        return redone | {"superseded": earlier if redone.get("ok") else []}
    return reseal_pair_from(worktree, pair_name, lane, notebook, _run, out)


def _rust_side_sealed(worktree: Path, pair_name: str) -> bool:
    """True when the pair declares no Rust side, or its latest attestation carries the blob of
    HEAD: `--check` does not go red on a side that was declared and never attested."""
    rust = (_pair_intent_fields(worktree, pair_name) or {}).get("rust")
    if not rust:
        return True
    rc, blob = _git(worktree, "rev-parse", f"HEAD:{rust}")
    att = _latest_attestation(worktree, pair_name) or {}
    return rc == 0 and att.get("rust_sha") == blob.strip()


def reseal_pair_from(worktree: Path, pair_name: str, lane: str, notebook: str | None,
                     _run, out: dict) -> dict:
    """The seal itself, once `reseal_pair` has settled which attestation it starts from."""
    proc = _run("--update")
    if getattr(proc, "timed_out", False):
        # A timed-out seal is not a "no-op that --force might fix": re-running the same
        # 900 s guard twice more would spend 30 min to reach the same wall (27/11).
        return out | {"ok": False, "rc": None, "timed_out": True, "audit_files": [],
                      "tail": _tail_with_prefix(_timed_out_note(proc, RESEAL_TIMEOUT_S),
                                                proc.stdout or "")}
    audit = _attested(worktree, pair_name)
    if proc.returncode == 0 and audit:
        dropped = drop_superseded_attestations(worktree, pair_name, lane, audit)
        return out | {"ok": True, "rc": proc.returncode, "audit_files": audit,
                      "superseded": dropped,
                      "tail": (proc.stdout or proc.stderr or "")[-400:]}
    chk = _run("--check")
    # Already sealed at HEAD: nothing to attest -- unless the pair declares a Rust side that
    # no attestation carries, which `--check` does not see.
    if chk.returncode == 0 and _rust_side_sealed(worktree, pair_name):
        return out | {"ok": True, "rc": proc.returncode, "audit_files": [],
                      "skipped": "already sealed at HEAD",
                      "tail": (chk.stdout or chk.stderr or "")[-400:]}
    proc = _run("--update", "--force")  # drift present, --update refused
    audit = _attested(worktree, pair_name)
    out |= {"forced": True, "rc": proc.returncode, "audit_files": audit,
            "tail": (proc.stdout or proc.stderr or "")[-400:]}
    out["ok"] = proc.returncode == 0 and bool(audit)
    if out["ok"]:
        out["superseded"] = drop_superseded_attestations(
            worktree, pair_name, lane, audit)
    elif notebook:
        # Asymmetric drift refused by the organ: bounded automatic filter.
        auto = nav_filter_reseal(worktree, pair_name, notebook, lane)
        out["nav_filter"] = auto
        if auto.get("ok"):
            out.update({"ok": True, "auto_nav_filter": True, "rc": 0,
                        "audit_files": auto.get("audit_files", []),
                        "tail": (auto.get("reason") or "")[-400:]})
            out["superseded"] = drop_superseded_attestations(
                worktree, pair_name, lane, out["audit_files"])
    return out


def _attestation_by(text: str) -> str | None:
    """The ``by:`` field of an attestation yaml (plain or quoted scalar)."""
    for line in text.splitlines():
        m = re.match(r"""\s*by:\s*['"]?([^'"#]+?)['"]?\s*(?:#.*)?$""", line)
        if m:
            return m.group(1).strip()
    return None


def drop_superseded_attestations(worktree: Path, pair_name: str, lane: str,
                                 new_files: list[str]) -> list[str]:
    """One attestation per PR, at head (review ai-01:CoursIA on CoursIA#27855,
    22/11): a branch that is integrated twice (driver stage 5, then a later
    ``nb_coder_integrate.py`` pass or ``--sync-main`` after a twin moved on
    main) re-seals twice, and each reseal APPENDS an attestation. The earlier
    one attests an intermediate blob that is neither main nor head, and it
    also takes an ordinal that can collide with an open PR (0006 of #27311).

    The registry is append-only ON MAIN; an attestation this branch added and
    never merged is not history yet. So after a successful reseal, ``git rm``
    every attestation of the SAME pair that the branch itself added (diff
    merge-base(HEAD, origin/main)..HEAD, status A) and that THIS lane wrote,
    keeping the one just written. Attestations on main, and those another lane
    added on the branch, are never touched. An index gap is valid (the repo's
    own test does not check contiguity), so nothing is renumbered. The removal
    is staged; the callers' ``git add -- twin_pairs.d`` + commit carry it."""
    keep = {f.strip().rstrip("/") for f in new_files}
    dropped: list[str] = []
    for rel in branch_attestations(worktree, pair_name, lane):
        if rel not in keep and _git(worktree, "rm", "-q", "--", rel)[0] == 0:
            dropped.append(rel)
    return dropped


def branch_attestations(worktree: Path, pair_name: str, lane: str) -> list[str]:
    """Attestations of the pair this branch added (diff merge-base..HEAD, status A) and
    this lane wrote, still on disk."""
    rc, base = _git(worktree, "merge-base", "HEAD", "origin/main")
    if rc != 0 or not base.strip():
        return []
    rc, out = _git(worktree, "diff", "--name-only", "--diff-filter=A", base.strip(), "HEAD", "--",
                   *(d.relative_to(worktree).as_posix() + "/"
                     for d in attestation_dirs(worktree, pair_name)))
    if rc != 0:
        return []
    return [rel for rel in (ln.strip() for ln in out.splitlines())
            if ATTESTATION_NAME_RE.match(Path(rel).name) and (worktree / rel).is_file()
            and _attestation_by((worktree / rel).read_text(encoding="utf-8", errors="replace")) == lane]


def _attested(worktree: Path, pair_name: str) -> list[str]:
    """Attestation files of the pair written and not committed yet: neither the pair file
    itself (registering a side modifies it) nor the attestations a reseal removes."""
    proc = subprocess.run(
        ["git", "-C", str(worktree), "status", "--porcelain=v1", "-z", "--no-renames",
         "--untracked-files=all", "--",
         *(d.relative_to(worktree).as_posix() for d in attestation_dirs(worktree, pair_name))],
        capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=300)
    if proc.returncode != 0:
        return []
    return [entry[3:] for entry in proc.stdout.split("\0")
            if ATTESTATION_NAME_RE.match(entry.rsplit("/", 1)[-1]) and "D" not in entry[:2]]


def _status(worktree: Path, path: str) -> list[str]:
    rc, out = _git(worktree, "status", "--porcelain", "--", path)
    return [l[3:].strip() for l in out.splitlines() if l.strip()]


def _rel(repo: Path, path: Path) -> str:
    try:
        return path.resolve().relative_to(repo.resolve()).as_posix()
    except ValueError:
        return path.as_posix()


# ------------------------------------------------------------------ rust conformance

# A wall-clock duration inside an output line (`Resolu en 1.72 ms`, `Temps
# total: 22.33 ms`): its VALUE is never compared (the specs say "présence
# seule"), the line around it is an anchor that must exist on both sides. A throughput
# (`0.10 Mo/s`) is the same clock read the other way (22/12, CoursIA PRs 33707 and 33720:
# the entry froze it, and the next run of the Python twin would have broken the guard).
DURATION_RE = re.compile(
    r"(?<![\w.,])\d+(?:[.,]\d+)?\s*(?:ms|µs|us|ns|s|sec|secondes?|[kKMGT]?i?[oB]/s)(?![A-Za-zÀ-ÿ])")
DURATION_NUM = r"\d+(?:[.,]\d+)?"
# `label : value` / `label ? value` / `label = value` -- the label is the anchor
# of a three-sided line measure, the value what is compared.
LABEL_LINE_RE = re.compile(r"^(?P<label>\S[^\n]*?(?:\s:|:|\s\?|\s=))\s+(?P<value>\S[^\n]*?)\s*$")
# A three-sided line measure compares a VALUE (a number, a boolean, a
# collection) -- a prose tail (« Coûts contrastés : terrain non-dégénéré »)
# is wording, not a result, and the C# twin rewords freely.
VALUE_LITERAL_RE = re.compile(
    r"^(?:True|False|None|true|false|OUI|NON|Oui|Non|\{.*\}|\[.*\]|\(.*\))$")
RICH_MIMES = ("image/png", "image/jpeg", "image/svg+xml", "text/html",
              "application/vnd.plotly.v1+json")
NONDETERMINISTIC_RE = re.compile(r"\bat 0x[0-9a-fA-F]{6,}")
# An environment banner (« Python 3.13.16, stdlib only », « Z3 version : 4.16.0 »)
# reports the runtime, not a result of the notebook: the Rust port reports its
# own toolchain (« Rust, std only ») and must never be asked to print Python's.
# Short outputs only -- a long cell that mentions a version still carries results.
ENV_BANNER_RE = re.compile(
    r"(?im)\bPython\s+3\.\d+|\bversion\b\s*[:=]?\s*v?\d+\.\d+"
    r"|^\s*[\w.-]+\s*[:=]\s*v?\d+\.\d+\.\d+\s*$"
    # A configuration announcement (« Configuration terminee: numpy, matplotlib »,
    # CoursIA#32623 c2): the libraries a twin loaded, not a result -- each twin
    # names its own, and no port can be asked to print Python's.
    r"|^\s*configuration\s+(?:termin[ée]e?|charg[ée]e?|pr[êe]te?|ok)\b")
ENV_BANNER_MAX_LINES = 6

# ------------------------------------------------- leading banner lines (18/12)
# CoursIA#32577 c1: Python prints `numpy 2.5.2 | matplotlib 3.10.8`, the Rust port
# answers `Tete compilee : myia_nb 0.1.0, num-rational 0.4.2, plotters 0.3.7 (...)` --
# each twin names ITS OWN environment, and `is_env_banner` read neither shape (no
# `Python 3.x`, no `version`, no `name : x.y.z` alone on the line). A version banner
# is noise wherever it stands: the whole cell (as before), or the LEADING lines of a
# cell whose other lines are results -- those are dropped from BOTH sides and the rest
# stays strictly compared. ONE regex decides (LEAD_BANNER_SKIP) and the same source is
# embedded in every measure pattern of the cell: the repo checker replays the pattern
# on the FULL outputs, so a pattern that ignored the banner would make the checker
# compare exactly what the gate had not measured.
_IN_LINE_WS = r"[^\S\r\n]"      # a space or a tab INSIDE a line (never a line break)


def _hygiene():
    """The module of the hygiene gate (same folder): the grammar of an environment line is
    its own, so that the two gates cannot ask for opposite outputs."""
    spec = importlib.util.spec_from_file_location(
        "nb_coder_rust_hygiene", Path(__file__).resolve().with_name("nb_coder_rust_hygiene.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


_HYGIENE = _hygiene()


def _front_matter():
    """nb_coder_front_matter.py (same folder): one reading of the Quarto head cell."""
    spec = importlib.util.spec_from_file_location(
        "nb_coder_front_matter", Path(__file__).resolve().with_name("nb_coder_front_matter.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


_FRONT = _front_matter()
# `name x.y.z`: a library or a crate followed by its three-part version. Three parts
# on purpose: `x = 1.5, y = 2.5` is a result line, `numpy 2.5.2, matplotlib 3.10.8` is
# not -- two named decimals must never read as a banner.
_VERSION_PAIR_SRC = (r"[A-Za-z_][\w.-]*(?:" + _IN_LINE_WS + r"*[:=]+" + _IN_LINE_WS + r"*|"
                     + _IN_LINE_WS + r"+)v?\d+\.\d+\.\d+")
# A line that announces the environment: the four shapes of ENV_BANNER_RE, read on ONE
# line (`(?m:…)` keeps `^`/`$` line-scoped once the source sits inside a larger
# pattern), a line naming at least two `name x.y.z` anywhere on it (`Tete
# compilee : myia_nb 0.1.0, num-rational 0.4.2, plotters 0.3.7`), and a line made of
# nothing but an environment (`Imports OK : numpy`, `Rust, bibliothèque standard seule`).
ENV_BANNER_LINE_SRC = (
    r"\bPython" + _IN_LINE_WS + r"+3\.\d+"
    r"|\bversion\b" + _IN_LINE_WS + r"*[:=]?" + _IN_LINE_WS + r"*v?\d+\.\d+"
    r"|(?m:^" + _IN_LINE_WS + r"*[\w.-]+" + _IN_LINE_WS + r"*[:=]" + _IN_LINE_WS + r"*"
    r"v?\d+\.\d+\.\d+" + _IN_LINE_WS + r"*\r?$)"
    r"|(?m:^" + _IN_LINE_WS + r"*configuration" + _IN_LINE_WS + r"+"
    r"(?:termin[ée]e?|charg[ée]e?|pr[êe]te?|ok)\b)"
    r"|[^\n]*?" + _VERSION_PAIR_SRC + r"[^\n]*?" + _VERSION_PAIR_SRC
    + r"|" + _HYGIENE.PY_ENV_LINE_SRC + r"|" + _HYGIENE.RUST_ENV_LINE_SRC)
ENV_BANNER_LINE_RE = re.compile(ENV_BANNER_LINE_SRC)
LIBRARY_LINE_RE = re.compile(_HYGIENE.LIBRARY_LINE_SRC)
LAKE_SUMMARY_RE = re.compile(_HYGIENE.LAKE_SUMMARY_SRC)
# The skip every measure of a cell with a leading banner carries, right after `\A`:
# leading blank lines, then at most ENV_BANNER_MAX_LINES banner lines (the rest of each
# line, blank lines between and after them). The generator drops what this regex
# matches (`drop_leading_env_banner`): the two cannot drift apart.
LEAD_BANNER_SKIP = (r"(?:[ \t]*\r?\n)*(?:(?:" + ENV_BANNER_LINE_SRC + r")[^\n]*"
                    r"(?:\r?\n|\Z)(?:[ \t]*\r?\n)*){0," + str(ENV_BANNER_MAX_LINES) + "}")
_LEAD_BANNER_RE = re.compile(r"\A" + LEAD_BANNER_SKIP)


def drop_leading_env_banner(text: str) -> tuple[str, int, int]:
    """`(text without its leading environment-banner lines, banner lines dropped, lines
    dropped)`. A banner that is only the head of a cell is not measured: the rest is,
    strictly. (0 banner lines -> the text unchanged.)"""
    m = _LEAD_BANNER_RE.match(text or "")
    head = m.group(0) if m else ""
    if not head.strip():
        return text or "", 0, 0
    return text[m.end():], sum(1 for ln in head.split("\n") if ln.strip()), head.count("\n")


def is_rust_port(nb_rel: str) -> bool:
    return Path(nb_rel.replace("\\", "/")).name.endswith("-Rust.ipynb")


def conformance_slug(nb_rel: str) -> str:
    """`Sudoku-07-Norvig-Rust.ipynb` -> `sudoku-07-norvig` (registry file stem)."""
    return _slug(split_port_name(nb_rel)[0])


def conformance_file(nb_rel: str) -> Path:
    return RUST_CONFORMANCE_DIR / f"{conformance_slug(nb_rel)}.yaml"


def notebook_outputs(path: Path) -> dict[int, str]:
    """{code-cell index: output text} -- MIRROR of the repo checker's
    `read_notebook_outputs` (stream `text` + `text/plain` of execute_result /
    display_data, concatenated). A different reading would generate patterns
    the checker does not see. Indices are the harness's (`_notebook_cells`); the shift of
    a side whose notebook opens on a front-matter cell is added back where the registry
    entry is written (`_conformance_core`)."""
    out: dict[int, str] = {}
    for i, cell in enumerate(_notebook_cells(path)):
        if cell.get("cell_type") != "code":
            continue
        chunks: list[str] = []
        for o in cell.get("outputs") or []:
            if "text" in o:
                t = o["text"]
                chunks.append("".join(t) if isinstance(t, list) else str(t))
            data = o.get("data") or {}
            if "text/plain" in data:
                t = data["text/plain"]
                chunks.append("".join(t) if isinstance(t, list) else str(t))
        out[i] = "".join(chunks)
    return out


def _duration_template(line: str) -> str:
    """Regex for one output line whose duration values float: the text is
    escaped verbatim, each duration number becomes `\\d+(?:[.,]\\d+)?`. The spaces that align
    a column on the right (`:   0.10 Mo/s`, `:  17.61 Mo/s`) follow the width of the number."""
    parts, pos = [], 0
    for m in DURATION_RE.finditer(line):
        before = line[pos:m.start()]
        text = before.rstrip(" ")
        parts.append(re.escape(text) + r"\ +" if len(before) - len(text) > 1 else re.escape(before))
        unit = re.sub(r"^" + DURATION_NUM, "", m.group(0))
        parts.append(DURATION_NUM + re.escape(unit))
        pos = m.end()
    parts.append(re.escape(line[pos:]))
    return "".join(parts)


def _segments(text: str, lead: str = "") -> list[dict]:
    """Split a reference output on its duration lines. Each segment is the
    text BETWEEN two anchors; its pattern captures it, the anchors (duration
    lines with floating values) must match on the compared side too.
    `lead`: what every pattern skips right after `\\A` (LEAD_BANNER_SKIP when
    `text` was cut of its leading banner lines: the pattern reads the FULL output)."""
    lines = text.split("\n")
    dur = [i for i, l in enumerate(lines) if DURATION_RE.search(l)]
    if not dur:
        return [{"pattern": r"\A" + lead + r"\s*(.*?)\s*\Z", "text": text.strip(),
                 "durations": 0}]
    # `\r?$`: the C# kernel writes CRLF; a bare `$` would never anchor there.
    anchor = {i: r"(?m:^" + _duration_template(lines[i].rstrip("\r")) + r"\r?$)" for i in dur}
    bounds = [None, *dur, None]
    segs = []
    for k in range(len(bounds) - 1):
        a, b = bounds[k], bounds[k + 1]
        lo = 0 if a is None else a + 1
        hi = len(lines) if b is None else b
        body = "\n".join(lines[lo:hi]).strip()
        if not body:
            continue
        # The left anchor walks EVERY earlier duration line in order: two
        # `Temps moyen : … ms` lines share one template, and a lone anchor
        # would match the first occurrence for the second segment.
        left = r"\A" + lead + "".join(r"(?:.*?)" + anchor[j]
                                      for j in dur if a is not None and j <= a)
        right = r"\Z" if b is None else anchor[b]
        segs.append({"pattern": left + r"\s*(.*?)\s*" + right, "text": body,
                     "durations": len(dur)})
    return segs


def _extract(text: str, pattern: str) -> str | None:
    """Same extraction as the checker (re.DOTALL, first group, strip)."""
    m = re.search(pattern, text, re.DOTALL)
    if not m:
        return None
    return (m.group(1) if m.groups() else m.group(0)).strip()


def _first_diff(ref: str, other: str) -> str:
    # CRLF is reported by `_csharp_gap` on its own; here it would hide the
    # real first difference behind two lines that look identical.
    a, b = ref.split("\n"), other.replace("\r\n", "\n").split("\n")
    for i in range(max(len(a), len(b))):
        la = a[i] if i < len(a) else "<fin>"
        lb = b[i] if i < len(b) else "<fin>"
        if la != lb:
            if la.strip() == lb.strip():
                la, lb = repr(la), repr(lb)
            # Excerpt around the first differing column: a fixed `[:60]` showed
            # two identical-looking prefixes when the lines part after column 60
            # (ChoixSocial-02 c2, « (Gale-Shapley) » vs « (Gale-Shapley, twin C# »).
            col = next((j for j, (x, y) in enumerate(zip(la, lb)) if x != y),
                       min(len(la), len(lb)))
            start = max(0, col - DIFF_CONTEXT_BEFORE)
            return (f"ligne {i + 1} : « {_window(lb, start)} » contre "
                    f"« {_window(la, start)} » côté Python")
    return "texte identique"


DIFF_CONTEXT_BEFORE = 20
DIFF_WINDOW = 60
# Differing lines a conformance divergence names before it counts the rest.
DIFF_LINES_MAX = 12


def _window(line: str, start: int) -> str:
    cut = line[start:start + DIFF_WINDOW]
    return ("…" if start else "") + cut + ("…" if start + DIFF_WINDOW < len(line) else "")


# ------------------------------------------------ whitespace-only divergences (18/12)
# CoursIA#32577 c14: two lines of a 59-line census differed by ONE space in a column
# (« sigma = cdf   WSE » against « sigma = cdf  WSE »); the finding quoted two 60-char
# windows the model had to eyeball. A difference of whitespace alone is still a
# divergence -- the contract is the exact text -- but it is SAID, and the lines are
# rendered with their whitespace visible instead of two windows that read alike.
WS_ONLY_HEAD = ("écart d'espacement seul — les deux textes sont identiques caractère pour "
                "caractère hors espaces, tabulations et lignes vides ; "
                "`·` = espace, `→` = tabulation, `¶` = fin de ligne ; ")
WS_LEGEND = "(`·` = espace, `→` = tabulation, `¶` = fin de ligne) "
# A line whose visible rendering exceeds this is shown through the window around its
# first difference, as any other line.
WS_LINE_MAX = 400
# Whitespace differences named per line, the rest counted.
WS_NOTES_MAX = 6


def _ws_only(ref: str, other: str) -> bool:
    """True when nothing but whitespace separates the two texts."""
    return "".join(ref.split()) == "".join(other.split())


def _visible_run(run: str) -> str:
    """A whitespace run made visible: `···`, `→`, `∅` when the side has none."""
    if not run:
        return "∅"
    out = []
    for ch in run:
        out.append("·" if ch == " " else "→" if ch == "\t" else f"⟨U+{ord(ch):04X}⟩")
    return "".join(out)


def _visible_ws(line: str) -> str:
    """A line with every space `·`, every tab `→`, its end `¶`."""
    return "".join("·" if ch == " " else "→" if ch == "\t"
                   else ch if not ch.isspace() else f"⟨U+{ord(ch):04X}⟩" for ch in line) + "¶"


def _ws_amount(run: str) -> str:
    """A whitespace run in words: `3 espaces`, `1 tabulation`, `2 espaces + 1 tabulation`,
    `rien` when the side has none there."""
    parts = []
    for ch, word in ((" ", "espace"), ("\t", "tabulation")):
        n = run.count(ch)
        if n:
            parts.append(f"{n} {word}" + ("s" if n > 1 else ""))
    # The count leaves the f-string: a backslash inside an f-string expression is a
    # SyntaxError before Python 3.12 (PEP 701), and the image and ci.yml pin 3.11.
    n_other = sum(1 for ch in run if ch not in " \t")
    if n_other:
        parts.append(f"{n_other} autre(s) blanc(s)")
    return " + ".join(parts) or "rien"


def _ws_run(s: str, lo: int, hi: int) -> tuple[int, int]:
    """The whole whitespace run of `s` around `s[lo:hi]` (a line pair that differs in
    whitespace only: that slice is whitespace, or empty on the side that has none)."""
    while lo > 0 and s[lo - 1].isspace():
        lo -= 1
    while hi < len(s) and s[hi].isspace():
        hi += 1
    return lo, hi


def _ws_notes(la: str, lb: str) -> str:
    """Where two lines differ in whitespace only, oldest first:
    `colonne 12 : 3 espaces côté Python contre 2 espaces côté Rust` (the column is
    Python's, 1-based; one note per whitespace run, however the differencing aligned
    the individual characters)."""
    notes: list[str] = []
    runs: set[tuple[int, int]] = set()
    for tag, i1, i2, j1, j2 in difflib.SequenceMatcher(
            None, la, lb, autojunk=False).get_opcodes():
        if tag == "equal":
            continue
        a0, a1 = _ws_run(la, i1, i2)
        b0, b1 = _ws_run(lb, j1, j2)
        if (a0, b0) in runs:
            continue
        runs.add((a0, b0))
        notes.append(f"colonne {a0 + 1} : {_ws_amount(la[a0:a1])} côté Python contre "
                     f"{_ws_amount(lb[b0:b1])} côté Rust")
    if len(notes) > WS_NOTES_MAX:
        notes = notes[:WS_NOTES_MAX] + [f"… et {len(notes) - WS_NOTES_MAX} autre(s) écart(s)"]
    return " ; ".join(notes)


def _ws_pair_phrase(n: int, la: str, lb: str) -> str:
    """One line pair that differs in whitespace only: both lines WHOLE with their
    whitespace visible (a line longer than WS_LINE_MAX through the usual window), then
    where they part."""
    va, vb = _visible_ws(la), _visible_ws(lb)
    cut = ""
    if max(len(va), len(vb)) > WS_LINE_MAX:
        col = next((c for c, (x, y) in enumerate(zip(la, lb)) if x != y),
                   min(len(la), len(lb)))
        start = max(0, col - DIFF_CONTEXT_BEFORE)
        va, vb = _window(va, start), _window(vb, start)
        cut = f" ; ligne de {len(la)} caractère(s) côté Python, fenêtre autour du 1er écart"
    return (f"ligne {n} : « {vb} » contre « {va} » côté Python ({_ws_notes(la, lb)}{cut})")


def _diff_lines(ref: str, other: str, max_lines: int = DIFF_LINES_MAX,
                offset_py: int = 0, offset_rs: int = 0) -> str:
    """Every differing line of two outputs, oldest first, bounded: the repair
    loop reads the WHOLE gap. The first phrase is `_first_diff`'s own.
    Measured 17/12 (CoursIA#32522 c2): a 24-line table whose 8 rows printed
    `0` for `0.00` showed its first row only -- the revision fixed that row
    and failed on the next. Lines are paired by their longest common runs, so
    a line the port adds does not make every later line read as different.

    Two texts identical once their whitespace is removed open with
    `écart d'espacement seul` (the difference is real and stays a divergence);
    a line pair that differs in whitespace only is rendered with the whitespace
    visible, WHOLE. `offset_py`/`offset_rs`: lines the caller dropped from the head
    of each side (a leading banner), so the numbers stay those of the printed output."""
    a, b = ref.split("\n"), other.replace("\r\n", "\n").split("\n")
    phrases: list[str] = []
    total = 0
    ws_only = _ws_only(ref, other)
    shown_ws = False
    for tag, i1, i2, j1, j2 in difflib.SequenceMatcher(
            None, a, b, autojunk=False).get_opcodes():
        if tag == "equal":
            continue
        for d in range(max(i2 - i1, j2 - j1)):
            total += 1
            if len(phrases) >= max_lines:
                continue
            if d < i2 - i1 and d < j2 - j1:
                la, lb = a[i1 + d], b[j1 + d]
                if _ws_only(la, lb):
                    shown_ws = True
                    phrases.append(_ws_pair_phrase(i1 + d + 1 + offset_py, la, lb))
                    continue
                col = next((c for c, (x, y) in enumerate(zip(la, lb)) if x != y),
                           min(len(la), len(lb)))
                start = max(0, col - DIFF_CONTEXT_BEFORE)
                phrases.append(f"ligne {i1 + d + 1 + offset_py} : « {_window(lb, start)} » contre "
                               f"« {_window(la, start)} » côté Python")
            elif d < i2 - i1:
                line, n = a[i1 + d], i1 + d + 1 + offset_py
                if ws_only:
                    shown_ws = True
                    line = _visible_ws(line)
                phrases.append(f"ligne {n} : « {_window(line, 0)} » côté "
                               "Python, absente côté Rust")
            else:
                line, n = b[j1 + d], j1 + d + 1 + offset_rs
                if ws_only:
                    shown_ws = True
                    line = _visible_ws(line)
                phrases.append(f"ligne {n} : « {_window(line, 0)} » en plus "
                               "côté Rust")
    if not phrases:
        return "texte identique"
    head = WS_ONLY_HEAD if ws_only else (WS_LEGEND if shown_ws else "")
    return head + " ; ".join(phrases) + (f" ; … et {total - len(phrases)} autre(s) ligne(s)"
                                         if total > len(phrases) else "")


def _label_lines(text: str) -> dict[str, str]:
    """{label: value} for the lines of `text` shaped `label : value` whose label
    occurs ONCE and whose line carries no duration -- a duplicated label (the
    doubled `Step 5:` of a trace) would anchor on the wrong line."""
    seen: dict[str, list[str]] = {}
    for line in text.split("\n"):
        if DURATION_RE.search(line):
            continue
        m = LABEL_LINE_RE.match(line.rstrip())
        if m:
            seen.setdefault(m.group("label"), []).append(m.group("value"))
    return {k: v[0] for k, v in seen.items()
            if len(v) == 1 and (re.search(r"\d", v[0]) or VALUE_LITERAL_RE.match(v[0]))}


def _ascii_slug(text: str) -> str:
    """Measure-id slug: ASCII only (`Stable ?` -> `stable`, `Coût` -> `cout`)."""
    flat = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode()
    return re.sub(r"[^a-z0-9]+", "_", flat.lower()).strip("_")


def _csharp_gap(i: int, cs_txt: str | None, cs_got: str | None, ref: str,
                cs_code: set[int]) -> str:
    """Why the aligned C# cell is not comparable -- MEASURED at generation,
    written into the `absent:` motif so a reviewer reads the gap, not a guess."""
    if i not in cs_code:
        return (f"Le carnet C# n'a pas de cellule de code à l'index {i} "
                "(structure de cellules différente du jumeau Python)")
    if not (cs_txt or "").strip():
        return f"La cellule C# {i} ne porte pas de sortie"
    if cs_got is None:
        return (f"La cellule C# {i} n'imprime pas les lignes-ancres de durée "
                "du segment Python")
    if cs_got.replace("\r\n", "\n").replace("\r", "") == ref:
        return (f"La cellule C# {i} ne diffère du Python que par ses fins de "
                "ligne CRLF (noyau .NET)")
    return f"La cellule C# {i} diffère du texte Python ({_first_diff(ref, cs_got)})"


def rich_output_cells(path: Path) -> set[int]:
    """Code cells with a rich display (figure, HTML table). Their `text/plain`
    is a language-specific repr (`<Figure size 640x480 with 1 Axes>`, a pandas
    frame) that a Rust port can never print verbatim: never measured here."""
    return {i for i, c in enumerate(_notebook_cells(path))
            if c.get("cell_type") == "code"
            and any(set((o.get("data") or {})) & set(RICH_MIMES) for o in c.get("outputs") or [])}


def notebook_streams(path: Path) -> dict[int, str]:
    """{code-cell index: what it PRINTS}: the streams alone, without the repr a rich
    display leaves in `text/plain`."""
    return {i: "".join(_join(o.get("text")) for o in c.get("outputs") or []
                       if o.get("output_type") == "stream")
            for i, c in enumerate(_notebook_cells(path)) if c.get("cell_type") == "code"}


FIGURE_LINES_MAX = 20
# The repr matplotlib leaves beside a figure. Outputs are joined without a line break, so the
# first printed line after a figure starts behind it (22/12, CoursIA#33741 c16: every line of
# the cell was out of reach of `^`, and the entry said « 0 ligne(s) mesurée(s) »).
_FIGURE_REPR = r"(?:<Figure size [^>\n]*>)*"


def _figure_text(i: int, printed: str, py_full: str, rs_full: str, cs_out: dict | None) -> dict:
    """Measures of the text a FIGURE cell prints: `{"measures", "missing", "note"}`.

    The figure itself is never compared, but its cell often prints results beside it: on
    CoursIA#33651 (22/12) three cells out of eight were left out for having a figure, and
    the table of one of them differed in its last digits, undeclared. A Rust figure cell
    prints more than its twin (each drawn value is named), so the cell cannot be compared
    whole: each line of the twin that carries a number is one measure, read at line start and
    line end on every side. A line the port does not print is `missing`."""
    wanted: list[str] = []
    for ln in printed.replace("\r\n", "\n").split("\n"):
        s = ln.strip()
        if (re.search(r"\d", s) and s not in wanted and "\r" not in s and not DURATION_RE.search(s)
                and not ENV_BANNER_LINE_RE.search(s) and not NONDETERMINISTIC_RE.search(s)
                and not LIBRARY_LINE_RE.search(s)):
            wanted.append(s)
    if not wanted:
        return {"measures": [], "missing": [], "note": "figure côté Python, aucune ligne chiffrée à comparer"}
    measures, missing, unread = [], [], 0
    for k, s in enumerate(wanted[:FIGURE_LINES_MAX]):
        pat = r"(?m:^" + _FIGURE_REPR + r"[ \t]*(" + re.escape(s) + r")[ \t]*" + _FIGURE_REPR + r"\r?$)"
        if _extract(py_full, pat) != s:
            unread += 1
            continue
        if _extract(rs_full, pat) != s:
            missing.append(s)
            continue
        side = {"cell": i, "pattern": pat, "transform": "text"}
        sides = {"python": dict(side), "rust": dict(side)}
        if cs_out is not None:
            sides["csharp"] = dict(side) if _extract(cs_out.get(i) or "", pat) == s else {
                "absent": f"La cellule C# {i} n'imprime pas cette ligne : côté déclaré absent, mesuré à "
                          "la génération ; la comparaison porte sur Python et Rust."}
        measures.append({"id": f"c{i}_fig{k + 1}", "tolerance": 0, "reference": "python", "sides": sides,
                         "description": f"Ligne {k + 1} du texte imprimé avec la figure de la cellule {i}"})
    note = f"figure côté Python, {len(measures)} ligne(s) de son texte mesurée(s)"
    if len(wanted) > FIGURE_LINES_MAX:
        note += f" sur les {FIGURE_LINES_MAX} premières ({len(wanted)} en tout)"
    if missing:
        note += f", {len(missing)} absente(s) ou différente(s) côté Rust : « {missing[0][:80]} »"
    if unread:
        note += f", {unread} non relue(s) dans la sortie Python"
    return {"measures": measures, "missing": missing, "note": note}


def is_env_banner(text: str) -> bool:
    lines = [ln for ln in text.splitlines() if ln.strip()]
    return 0 < len(lines) <= ENV_BANNER_MAX_LINES and bool(ENV_BANNER_RE.search(text))


# ------------------------------------------------- noise around result lines
# Rust ports, 17/12: of the 26 conformance findings of five stuck grains
# (CoursIA#32522, #32519, #32595, #32644, #32623) 11 were none of the port's
# doing. A progress bar (`  0%|          | 0/100 [00:00<?, ?it/s]`, redrawn
# after each `\r`) is not a result, on either side; the evcxr `Timing: true`
# line reports a kernel directive; `true` is Rust's spelling of `True`; `12.0`
# is `12`. The stray `()` is NOT noise here: it stays a divergence
# (CoursIA#27803, `test_stray_unit_is_a_divergence_never_smoothed`) and the
# stage-3 gate `unit-result` carries its fix.
PROGRESS_RE = re.compile(r"[ \t]*\d+%\|[^|\n\r]*\|[^\n\r]*")
KERNEL_TIMING_RE = re.compile(r"[ \t]*Timing:[ \t]*(?:true|false)[ \t]*")
_PROG_SRC = r"[ \t]*\d+%\|[^|\n\r]*\|[^\n\r]*"
_TIMING_SRC = r"[ \t]*Timing:[ \t]*(?:true|false)[ \t]*"
# A standalone number of an output line (`12`, `0.00e+00`, `1,5`): never part
# of a word, an identifier or a version (`v1.2.3` stays text).
NUM_SRC = r"-?\d+(?:[.,]\d+)?(?:[eE][-+]?\d+)?"
NUM_TOKEN_RE = re.compile(r"(?<![\w.])(" + NUM_SRC + r")(?![\w.])")
BOOL_TOKEN_RE = re.compile(r"(?<![A-Za-z0-9_])(?:True|true|False|false)(?![A-Za-z0-9_])")


def _bool_fold(line: str) -> str:
    return BOOL_TOKEN_RE.sub(lambda m: m.group(0).lower(), line)


def _line_tokens(line: str) -> list[tuple[str, str]]:
    """`[("t", text), ("n", number), …]`: the line cut on its standalone numbers."""
    toks, pos = [], 0
    for m in NUM_TOKEN_RE.finditer(line):
        if m.start() > pos:
            toks.append(("t", line[pos:m.start()]))
        toks.append(("n", m.group(1)))
        pos = m.end()
    if pos < len(line):
        toks.append(("t", line[pos:]))
    return toks


def _line_class(py_line: str, rs_line: str) -> str | None:
    """`same`, `bool` (True/true), `num` (same text, same numbers, another
    spelling) -- or None: a real difference, which stays a divergence."""
    if py_line == rs_line:
        return "same"
    if _bool_fold(py_line) == _bool_fold(rs_line):
        return "bool"
    a, b = _line_tokens(py_line), _line_tokens(rs_line)
    if [k for k, _ in a] != [k for k, _ in b]:
        return None
    num = False
    for (ka, ta), (_, tb) in zip(a, b):
        if ka == "t":
            if _bool_fold(ta) != _bool_fold(tb):
                return None
        elif float(ta.replace(",", ".")) != float(tb.replace(",", ".")):
            return None
        else:
            num = True
    return "num" if num else None


def _result_lines(text: str, rust: bool) -> list[str]:
    """The lines that carry a result: split on `\n` then `\r` (a progress bar
    is redrawn after each `\r`), blank fragments and progress bars dropped on
    both sides, the kernel's `Timing` line dropped on the Rust side."""
    out: list[str] = []
    for line in text.split("\n"):
        for fr in line.split("\r"):
            if not fr.strip() or PROGRESS_RE.fullmatch(fr):
                continue
            if rust and KERNEL_TIMING_RE.fullmatch(fr):
                continue
            out.append(fr.rstrip())
    return out


def _dropped(text: str, rust: bool) -> dict[str, int]:
    out = {"progress": 0, "timing": 0, "blank": 0}
    for line in text.split("\n"):
        for fr in line.split("\r"):
            if not fr.strip():
                out["blank"] += 1
            elif PROGRESS_RE.fullmatch(fr):
                out["progress"] += 1
            elif rust and KERNEL_TIMING_RE.fullmatch(fr):
                out["timing"] += 1
    return out


def _checker_value(text: str, spec: dict) -> float | str | None:
    """What the repo checker reads for one side: its extraction (`re.search`
    DOTALL, first group, strip), then its `float` or `text` transform. A
    MIRROR of `check_rust_conformance.py`: the generator writes no measure
    the organ would read otherwise. The organ's `float` keeps the FIRST
    number of the region and no exponent (`1e-05` reads 1): the generator
    never leans on it for a value it did not already compare exactly."""
    region = _extract(text, spec["pattern"])
    if region is None:
        return None
    if spec.get("transform") == "float":
        m = re.search(r"-?\d+(?:[.,]\d+)?", region)
        return None if m is None else float(m.group(0).replace(",", "."))
    return region


def _sequence_pattern(lines: list[str], rust: bool, cap: int = 0, lead: str = "") -> str:
    """Anchored on the WHOLE cell (start to end): the result lines in order
    and in number, each on its own line, nothing but noise between them; the
    compared value is line `cap`. One flat separator (a mandatory line break,
    then a loop that never matches empty): no nested quantifier, so a long
    cell cannot make the checker backtrack. `lead` (LEAD_BANNER_SKIP): what the
    pattern skips right after `\\A` -- the leading banner lines the generator
    dropped from `lines`."""
    noise = "(?:" + _PROG_SRC + ("|" + _TIMING_SRC if rust else "") + ")"
    pad = r"[ \t\r\n]*(?:" + noise + r"[ \t\r\n]*)*"
    sep = r"[ \t]*[\r\n][ \t\r\n]*(?:" + noise + r"[ \t\r\n]*)*"
    pieces = ["(" + re.escape(l) + ")" if k == cap else re.escape(l)
              for k, l in enumerate(lines)]
    return r"\A" + lead + pad + pieces[0] + "".join(sep + p for p in pieces[1:]) + pad + r"\Z"


def _number_pattern(line: str, rank: int) -> str:
    """The line, anchored on its own (`(?m)^…$`), every standalone number a
    `NUM` class and the number of rank `rank` the captured group."""
    parts, pos, k = [], 0, 0
    for m in NUM_TOKEN_RE.finditer(line):
        parts.append(re.escape(line[pos:m.start()]))
        k += 1
        parts.append("(" + NUM_SRC + ")" if k == rank else "(?:" + NUM_SRC + ")")
        pos = m.end()
    parts.append(re.escape(line[pos:]))
    return r"(?m)^[ \t]*" + "".join(parts) + r"[ \t]*\r?$"


def _organ_reads_same(measures: list[dict], py_txt: str, rs_txt: str) -> bool:
    """Read back as the organ will, on the two texts it will read: False as soon as
    a measure would not be read, or not read equal, on both sides. A measure the
    organ would read wrong is a measure the generator must not write."""
    for m in measures:
        values = []
        for side, txt in (("python", py_txt), ("rust", rs_txt)):
            v = _checker_value(txt, m["sides"][side])
            if v is None:
                return False
            values.append(v)
        if m.get("case_insensitive"):
            if str(values[0]).strip().lower() != str(values[1]).strip().lower():
                return False
        elif values[0] != values[1]:
            return False
    return True


def _normalized_measures(i: int, mid: str, py_txt: str, rs_txt: str,
                         lead: str = "") -> dict | None:
    """The strict measure of a segment failed although the port prints the
    Python twin's result lines: same lines, same order, same number -- around
    noise, with Rust's spelling of a boolean or of a number. What replaces the
    strict measure:

    * `mid`, a SEQUENCE measure: one pattern per side, anchored on the whole
      cell, so any missing, extra or different line makes the checker fail
      (`motif absent`) exactly as before. Its compared value is the first
      strictly identical line (the first line otherwise): `case_insensitive`
      when a boolean differs in case only, `transform: float` when that line
      differs in number spelling only;
    * `c<i>_l<k>_n<j>`, one measure per respelled number: the generator
      compared the two values EXACTLY (tolerance 0) before writing it.

    None whenever anything else differs -- or whenever the organ, on the
    generator's own mirror of its reading, would not read a measure the same
    on both sides: the strict divergence stands. `lead`: the skip the sequence
    patterns carry after `\\A` when the texts given here are a cell's lines
    WITHOUT its leading banner (the checker reads the full output)."""
    py_l, rs_l = _result_lines(py_txt, False), _result_lines(rs_txt, True)
    n = len(py_l)
    if not py_l or len(rs_l) != n:
        return None
    kinds = [_line_class(a, b) for a, b in zip(py_l, rs_l)]
    if any(k is None for k in kinds):
        return None
    bool_case = "bool" in kinds
    cap = kinds.index("same") if "same" in kinds else 0
    transform = "float" if kinds[cap] == "num" else "text"
    pat_py = _sequence_pattern(py_l, False, cap, lead)
    pat_rs = _sequence_pattern(rs_l, True, cap, lead)
    if (_extract(py_txt, pat_py) != py_l[cap].strip()
            or _extract(rs_txt, pat_rs) != rs_l[cap].strip()):
        return None
    seq: dict = {"id": mid, "tolerance": 0, "reference": "python",
                 "sides": {"python": {"cell": i, "pattern": pat_py, "transform": transform},
                           "rust": {"cell": i, "pattern": pat_rs, "transform": transform}}}
    if bool_case:
        seq["case_insensitive"] = True
    measures: list[dict] = [seq]
    for k, (kind, a, b) in enumerate(zip(kinds, py_l, rs_l), 1):
        if kind != "num":
            continue
        j = 0
        for (ka, va), (_, vb) in zip(_line_tokens(a), _line_tokens(b)):
            if ka != "n":
                continue
            j += 1
            if va == vb:
                continue
            if "e" in va.lower() or "e" in vb.lower():
                # Exponent notation: the organ's `float` would compare two
                # mantissas, not two values (`1e-05` is `0.00001`). Not ours to
                # write -- the strict divergence names the line.
                return None
            pp, pr = _number_pattern(a, j), _number_pattern(b, j)
            if _extract(py_txt, pp) != va or _extract(rs_txt, pr) != vb:
                return None
            measures.append({
                "id": f"c{i}_l{k}_n{j}", "tolerance": 0, "reference": "python",
                "description": (f"Ligne {k} de la cellule {i}, nombre {j} : même valeur "
                                f"exacte côté Rust, écriture seule différente "
                                f"(« {va} » côté Python, « {vb} » côté Rust)"),
                "sides": {"python": {"cell": i, "pattern": pp, "transform": "float"},
                          "rust": {"cell": i, "pattern": pr, "transform": "float"}}})
    # Read back as the organ will: a measure it would not read equal on both
    # sides is a measure the generator must not write.
    if not _organ_reads_same(measures, py_txt, rs_txt):
        return None
    respelled = len(measures) - 1
    seq["description"] = (
        f"Sortie de la cellule {i} : {n} ligne(s) résultat, dans le même ordre et "
        "identiques au jumeau Python, barres de progression et lignes du noyau exceptées"
        + (" ; booléens comparés sans casse (True/true)" if bool_case else "")
        + (f" ; {respelled} nombre(s) de même valeur exacte écrits autrement, "
           "mesurés un à un ci-dessous" if respelled else ""))
    seen = _dropped(py_txt, False)
    rs_seen = _dropped(rs_txt, True)
    seen["progress"] += rs_seen["progress"]
    seen["timing"] = rs_seen["timing"]
    bits = [f"{seen[key]} {word}" for key, word in
            (("progress", "barre(s) de progression"),
             ("timing", "ligne(s) « Timing » du noyau Rust"),
             ("blank", "ligne(s) vide(s)")) if seen[key]]
    note = (f"{mid}: séquence de {n} ligne(s) résultat identique(s) au jumeau Python"
            + (f" ; bruit ignoré : {', '.join(bits)}" if bits else "")
            + (" ; casse des booléens ignorée" if bool_case else "")
            + (f" ; {respelled} nombre(s) de même valeur exacte, mesurés un à un"
               if respelled else ""))
    return {"measures": measures, "note": note}


# --------------------------------------------------------- spec `## Tolerances`
# A stochastic lot spec (CoursIA#28072, Sudoku-04: the Rust port uses its own
# std RNG, so seed-dependent outputs can never match the Python twin) carries a
# per-cell contract table. Rows say HOW each cell is judged -- the strict-text
# rule below is only the default. Accents and casing vary between specs
# (`Tolérances`/`Tolerances`, `Comparé à`/`Compare a`): heading and header
# detection are accent-folded, the cell VALUES keep the spec's own wording (the
# declared-absent motifs quote it verbatim).
_SPEC_TOLERANCES_HEAD_RE = re.compile(r"^#{2,6}\s*tolerances?\b")
_SPEC_HEADING_RE = re.compile(r"^#{1,6}\s+\S")
# « sortie Python cellule N » / « sorties Python » / « jumeau Python »
_SPEC_PY_OUTPUT_RE = re.compile(r"sorties?\s+python|python\s+cellule|jumeau\s+python")
# The wall-clock words a duration row uses (accent-folded): lots 1-12 write
# « durees : presence seule », App-12 #28069 writes « temps : presence seule »
# and « ms/coup : presence seule » for the same contract.
_SPEC_DUREE_RE = re.compile(r"\b(?:durees?|temps|murales?)\b|ms/coup")
# Only DECIMAL numbers are masked by a duration row: wall-clock values print
# with a fractional part (`1.8`, `302.0`, `2306.2`), while the integers next to
# them are game results the spec keeps strict (App-12 #28069: `4W-0D-2L`,
# `Score 66`). An integer duration column stays strict -- fail-closed.
_NUM_TOKEN_RE = re.compile(r"\d+\.\d+(?:[eE][-+]?\d+)?")


def _flat(s: str) -> str:
    """Accent-folded lowercase (`Tolérances` -> `tolerances`)."""
    return unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode().lower()


# The CoursIA coordinator's own vocabulary (CoursIA#28944, 28/11: an 11-row table
# on ONE notebook). Three rows say a quantity is not compared between the twins.
# None of them is an ABSENCE: each is a MASK, and every other token of the cell
# stays exactly compared (the spec's rule, quoted: « une égalité de compteurs qui
# échoue n'est pas arrondie ni tolérée — elle se mesure, se déclare dans cette
# table »). Measured 28/11: the organ read all 7 cells of that table as `strict`,
# so a stage-3 gate would have pushed the producer to print the Python twin's
# wall-clock values instead of the ones it had measured.
#   `non comparée`     a machine-dependent value (a `Temps(ms)` column). The row
#                      names HOW MANY (`(6 valeurs)`): that count is the contract.
#   `forme seulement`  `Compare a` holds a REGEX the output satisfies on its own
#                      (`Solution \(MAC\): [0-9.]+ms, 81 assignations, 0 backtracks`:
#                      the milliseconds float, the counters are pinned by the regex).
#   `écart déclaré`    a named, counted difference: `` `/` au lieu de `\`, une seule
#                      ligne concernée ``.
_SPEC_NON_COMPARABLE_RE = re.compile(r"\bnon\s*compar|\bnot\s+compared\b")
_SPEC_FORM_ONLY_RE = re.compile(r"forme\s+seule(?:ment)?|forme\s+uniquement")
_SPEC_DECLARED_GAP_RE = re.compile(r"ecart\s+declare|declared\s+(?:gap|difference)")
_SPEC_DECLARED_COUNT_RE = re.compile(r"\((\d+)\s+(?:valeurs?|values?)\)")
_SPEC_DECLARED_LINES_RE = re.compile(r"(?:une\s+seule|(\d+))\s+lignes?\s+concerne")
# --- rows a spec declares BEYOND the three mask words (CoursIA#32656, #32531,
# 18/12). Two real grains stayed blocked because the organ did not READ the
# rows the page wrote: `| 03 | 4 lignes de chargement Python (…) | **absentes
# côté Rust** … |` was classified `strict`, so the gate demanded the very
# lines the spec forbids copying; `| 17 | … les deux lignes 5 et 7 … déclaré
# ici |` was split on its `\|` and fell to `strict` too. Each word below names
# its own contract, enforced fail-closed:
#   `absentes côté Rust`  a literal the Python side prints and Rust must NOT
#                         (the reconciliation removes its Python line);
#   `propres à Rust` /    a literal ONLY the Rust side prints (removed from
#   `sortie Rust mesurée` the Rust sequence before comparing the rest);
#   `préfixe stable …      the final column named after `colonne … hors mesure`
#   colonne … hors mesure` is not compared, the prefix of each table line is;
#   `lignes N et M …       the LISTED lines (1-based) may differ by ONE numeric
#   déclaré`              token each, every other line byte-identical.
_SPEC_ABSENT_RUST_RE = re.compile(
    r"\babsent(?:e|s|es)?\s+(?:cote\s+rust|du\s+cote\s+rust|on\s+the\s+rust\s+side"
    r"|from\s+(?:the\s+)?rust|side\s+rust)\b")
_SPEC_RUST_ONLY_RE = re.compile(
    r"\bpropres?\s+(?:a|au\s+jumeau)\s+rust\b|\bsortie\s+rust\s+mesuree\b"
    r"|\brust[\s-]+only\b")
_SPEC_PREFIX_RE = re.compile(
    r"\bprefixe\s+stable\b|\bcolonne\b[^;]*\bhors\s+(?:de\s+)?(?:la\s+)?mesure\b")
_SPEC_LINE_GAP_DECL_RE = re.compile(r"\bdeclar(?:e|ee|es|ees|ed)\b")
_SPEC_LINE_GAP_LINES_RE = re.compile(r"\blignes?\s+\d+|\blines?\s+\d+")
_SPEC_LINE_LIST_RE = re.compile(
    r"\blignes?\s+(\d+(?:\s*(?:,|;|\bet\b|\band\b|&|\ba\b|-)\s*\d+)*)")
# A backticked token that is a WITNESS NAME (`c03_l21_ref`, `c11_t01_ref`), not
# a string to find in the output: the spec names the registry rows it stands for.
_SPEC_WITNESS_NAME_RE = re.compile(r"^[a-z0-9]+_(?:l\d+|t\d+)_ref$")
_SPEC_REFERENCE_RUST_RE = re.compile(r"^\s*reference\s*:\s*rust\s*$", re.I)
# A value a mask row tolerates: a number, and nothing else.
_MASK_NUMBER_RE = re.compile(r"[-+]?\d+(?:[.,]\d+)?")
# Its wildcard in a measure's pattern. NON-capturing on purpose: the checker
# (and `_extract`) read group 1, the first literal run of the cell.
_WILD_NUMBER = r"[0-9]+(?:[.,][0-9]+)?"
# A numeric token with an exponent (`4.4e-16`) as the `lignes N et M` row
# masks it, and a clock value (`7.243s`, `0.048s`) as the `préfixe stable`
# row masks the final column.
_MASK_EXP_CLASS = r"[-+]?[0-9]+(?:[.,][0-9]+)?(?:[eE][-+]?[0-9]+)?"
_MASK_CLOCK_CLASS = _MASK_EXP_CLASS + r"[a-zA-Zµ]*"
# The numbers of a text matched by a `forme seulement` regex, sign and exponent
# included (`-3.1e-15`, `+45.0000`).
_FORM_NUMBER_RE = re.compile(r"[-+]?\d+(?:[.,]\d+)?(?:[eE][-+]?\d+)?")
_MASK_CLOCK_RE = re.compile(_MASK_EXP_CLASS + r"[a-zA-Zµ]*")
_BACKTICKED_RE = re.compile(r"`([^`\n]+)`")
_REGEX_META = set("\\[]{}+*?|^$")
_MASK_KINDS = ("non_comparable", "form", "declared_gap", "line_gap", "prefix")
_DECLARED_SIDE_KINDS = ("absent_rust", "rust_only")
# A markdown row may carry a pipe INSIDE a cell, escaped `\|` (CoursIA#32531
# cell 17: `` `\|H(0)\|` `` and `` `\|H_ferme - H_carnet\|` ``). Splitting on
# every `|` cut that row into six pieces and truncated its three columns.
_TABLE_SPLIT_RE = re.compile(r"(?<!\\)\|")


def _split_spec_table_row(line: str) -> list[str]:
    """Cells of one markdown table row: split on `|` not escaped by a
    backslash, then unescape `\\|` -> `|` in each cell. A row that does not
    yield four cells is ignored by the caller, as before."""
    raw = _TABLE_SPLIT_RE.split(line.strip())
    if raw and not raw[0].strip():
        raw = raw[1:]                       # the leading pipe
    if raw and not raw[-1].strip():
        raw = raw[:-1]                      # the trailing pipe
    return [c.replace("\\|", "|").strip() for c in raw]


def parse_spec_tolerance_rows(spec_body: str | None) -> dict[int, list[dict]]:
    """`{cell_index: [row, ...]}` -- EVERY row of a lot spec's `## Tolerances`
    table (`| Cellule (source) | Grandeur comparee | Tolerance | Compare a |`),
    in table order. The first column may list several cells (`9, 16, 32, 39,
    41, 43`) and carry bold markup; a cell may own several rows. The table is
    read from its heading to the next heading; prose in between is skipped.
    No table -> `{}`: today's strict behaviour, unchanged."""
    rows: dict[int, list[dict]] = {}
    if not spec_body:
        return rows
    in_section = False
    header_seen = False
    for line in spec_body.splitlines():
        stripped = line.strip()
        if _SPEC_HEADING_RE.match(stripped):
            if in_section:
                break                      # next section: the table is done
            if _SPEC_TOLERANCES_HEAD_RE.match(_flat(stripped)):
                in_section = True
            continue
        if not in_section or not stripped.startswith("|"):
            continue
        cells = _split_spec_table_row(stripped)
        if len(cells) < 4:
            continue
        if not header_seen:
            if "cellule" in _flat(cells[0]):
                header_seen = True
            continue
        if set(_flat("".join(cells))) <= set("-: "):
            continue                        # the `|---|---|` separator row
        idxs = [int(x) for x in re.findall(r"\d+", cells[0].replace("**", ""))]
        for i in idxs:
            rows.setdefault(i, []).append(
                {"quantity": cells[1], "tolerance": cells[2], "compare": cells[3]})
    return rows


def parse_spec_tolerances(spec_body: str | None) -> dict[int, dict]:
    """`{cell_index: {"quantity", "tolerance", "compare"}}` from a lot spec's
    `## Tolerances` table, one entry per cell.

    A cell with SEVERAL rows (CoursIA#28944 cell 33: `Assigns`/`Backtracks`/
    `Succes` exacte, then `Temps(ms)` non comparée) keeps them ALL: its row
    carries them in `rows`, and its own fields join theirs with « ; ». Until
    28/11 the last row overwrote the others, so a strict row vanished under
    the tolerant one below it (and the reverse)."""
    out: dict[int, dict] = {}
    for i, rs in parse_spec_tolerance_rows(spec_body).items():
        if len(rs) == 1:
            out[i] = rs[0]
        else:
            out[i] = {"quantity": " ; ".join(r["quantity"] for r in rs),
                      "tolerance": " ; ".join(r["tolerance"] for r in rs),
                      "compare": " ; ".join(r["compare"] for r in rs),
                      "rows": rs}
    return out


def _spec_one_row_kind(row: dict | None) -> str:
    """Classify ONE `## Tolerances` row.

    - `invariants`: the `Compare a` column judges by invariants and never the
      Python output (« invariants, pas le committe ») -- the strict measure is
      not the contract;
    - `mixed`: both the Python output and invariants (« sortie Python cellule
      N + invariants »);
    - `duration`: the row grants wall-clock durations in presence only
      (« durees : presence seule »);
    - `non_comparable` / `form` / `declared_gap`: a MASK row (see the block
      comment above) -- the rest of the cell stays exactly compared;
    - `line_gap` / `prefix`: the two mask rows the #32656/#32531 tables write
      (counted lines differing by one number; a wall-clock final column);
    - `absent_rust` / `rust_only`: rows that declare LINES of one side only
      (reconciled by the core, see `_reconcile_declared`);
    - `strict` (or no row at all): today's exact-text rule. The new words are
      tested AFTER every existing rule, so no row that classified before
      changes kind."""
    if not row:
        return "strict"
    blob = _flat(" ".join((row.get("compare") or "", row.get("tolerance") or "",
                           (row.get("quantity") or ""))))
    has_invariants = "invariant" in blob
    has_python = bool(_SPEC_PY_OUTPUT_RE.search(blob))
    if has_invariants and not has_python:
        return "invariants"
    if has_invariants and has_python:
        return "mixed"
    if _SPEC_DUREE_RE.search(blob) and "presence seule" in blob:
        return "duration"
    if _SPEC_FORM_ONLY_RE.search(blob):
        return "form"
    if _SPEC_DECLARED_GAP_RE.search(blob):
        return "declared_gap"
    if _SPEC_NON_COMPARABLE_RE.search(blob):
        return "non_comparable"
    if _SPEC_ABSENT_RUST_RE.search(blob):
        return "absent_rust"
    if _SPEC_RUST_ONLY_RE.search(blob):
        return "rust_only"
    if _SPEC_PREFIX_RE.search(blob):
        return "prefix"
    if _SPEC_LINE_GAP_DECL_RE.search(blob) and _SPEC_LINE_GAP_LINES_RE.search(blob):
        return "line_gap"
    return "strict"


def spec_rows_kind(rows: list[dict]) -> str:
    """The CELL's kind from ALL of its rows. Fail-closed: a row that asks for an
    exact comparison is never dropped by another.

    - only `invariants`/`mixed` rows: the first of them (the whole cell is
      declared by the spec);
    - an `invariants`/`mixed` row BESIDE an exact row: `strict` -- the two
      quantities cannot be told apart without a mask, so the exact one holds
      and the core names the row it could not apply;
    - a `duration` row, alone or beside exact rows: `duration` (it already
      tolerates the decimals only, the integers stay compared);
    - otherwise `strict`: exact rows, mask rows or both -- the masks are
      applied by the core, per quantity, and never un-strict the rest."""
    kinds = [_spec_one_row_kind(r) for r in rows]
    declared = [k for k in kinds if k in ("invariants", "mixed")]
    if declared:
        return declared[0] if all(k in ("invariants", "mixed") for k in kinds) else "strict"
    return "duration" if "duration" in kinds else "strict"


def spec_row_kind(row: dict | None) -> str:
    """The kind of one row as `parse_spec_tolerances` returns it: a single row
    is classified alone, the merged row of a multi-row cell by ALL its rows
    (`spec_rows_kind`)."""
    if row and row.get("rows"):
        return spec_rows_kind(row["rows"])
    return _spec_one_row_kind(row)


def _durations_only_diff(ref: str, other: str) -> bool:
    """True when two outputs differ ONLY by their decimal numbers (CoursIA#28072
    cell 48: `0.0 0.3` vs `1.8 302.0` inside a table with no time unit, so the
    duration-LINE detector never anchored them). Decimals are masked and runs
    of whitespace collapsed -- a table's column padding follows the number
    widths. Integers are NOT masked: a wrong win count or score next to a
    duration column is a divergence, never tolerated by the duration row."""
    def mask(text: str) -> list[list[str]]:
        text = text.replace("\r\n", "\n").replace("\r", "\n")
        return [_NUM_TOKEN_RE.sub("#", ln).split() for ln in text.split("\n")]
    return mask(ref) == mask(other)


def _spec_absent_reason(kind: str, cell: int, row: dict, spec_ref: str | None) -> str:
    """The `absent:` motif of a spec-declared Rust side: it QUOTES the spec row
    so a reviewer reads the contract, not a bare skip."""
    at = f"{spec_ref}, " if spec_ref else ""
    if kind == "declared_gap":
        return (f"ecart declare par la spec ({at}Tolerances, cellule {cell}), seule difference"
                " entre les deux textes : "
                + " ; ".join(s for s in (row.get("tolerance"), row.get("compare")) if s))
    if kind == "duration":
        return (f"durees en presence seule (spec {at}Tolerances, cellule {cell}) : "
                f"{row.get('tolerance') or ''}".rstrip(" :"))
    return (f"contrat a invariants declare par la spec ({at}Tolerances, cellule {cell}) : "
            f"{row.get('compare') or ''}".rstrip(" :"))


# --- MASQUE : une ligne de tolérance n'est jamais une absence ------------------
#
# Le vocabulaire du coordinateur CoursIA (CoursIA#28944, 28/11) dit « CETTE
# valeur-là n'est pas comparée » ; il ne dit jamais « cette cellule n'est pas
# comparée ». Un MASQUE remplace la valeur tolérée, dans le motif lu sur les
# deux côtés, par une classe non capturante qui n'accepte qu'elle (un nombre,
# ou l'une des deux formes déclarées) ; tout autre morceau du segment devient
# SA PROPRE mesure. Pourquoi une mesure par morceau : le contrôle
# (`check_measure` de `check_rust_conformance.py`) ne compare que le groupe 1
# d'une mesure, et un groupe est contigu -- une valeur tolérée au milieu d'une
# ligne interdit de capturer « tout sauf elle » en un seul groupe.
#
# Fail-closed, dans l'ordre : une ligne de masque dont le contrat ne tient pas
# (compteur déclaré non retrouvé, structure différente, regex non satisfaite)
# ne masque RIEN et NOMME pourquoi à côté de la divergence ; un masque qui
# tient est écrit seulement si chaque morceau se relit des deux côtés.


_MASK_NUMBER_CLASS = r"[0-9]+(?:[.,][0-9]+)?"


def _col_key(text: str) -> str:
    return re.sub(r"[^a-z0-9]", "", _flat(text))


def _mask_non_comparable(py: str, rs: str, row: dict) -> tuple[
        list[tuple[int, int, str]], list[tuple[int, int, str]], str | None]:
    """`non comparée` -- the row names a COLUMN and, when it says so, how many
    values it holds (`Temps(ms)`, `(6 valeurs)`). The values of that column
    are the mask; the count and the position are the contract, never « whatever
    differs ». The column is located from the END of its line: a label counts
    several words (`BACKTRACKING MRV LCV`) where the header counts one.
    Returns `(spans, rust_spans, None)` when the row holds -- the first on the
    Python text, the second on the Rust one -- and `([], [], reason)` when it
    does not."""
    quantity = row.get("quantity") or ""
    lit = _BACKTICKED_RE.search(quantity)
    label = lit.group(1) if lit else re.split(r"\s*\(", quantity, 1)[0].strip(" *")
    key = _col_key(label)
    if not key:
        return [], [], "la ligne ne nomme pas la grandeur non comparée"
    pl, rl = py.split("\n"), rs.split("\n")
    if len(pl) != len(rl):
        return [], [], f"{len(pl)} lignes côté Python, {len(rl)} côté Rust"
    off = first = None
    for n, line in enumerate(pl):
        keys = [_col_key(t) for t in line.split()]
        if key in keys:
            off, first = len(keys) - 1 - keys.index(key), n
            break
    if off is None:
        return [], [], f"aucune ligne de la sortie Python ne porte l'en-tête « {label} »"
    spans: list[tuple[int, int, str]] = []
    rust: list[tuple[int, int, str]] = []
    base = sum(len(pl[k]) + 1 for k in range(first + 1))   # offset of the line after the header
    rbase = sum(len(rl[k]) + 1 for k in range(first + 1))
    for n in range(first + 1, len(pl)):
        if n > first + 1:
            base += len(pl[n - 1]) + 1
            rbase += len(rl[n - 1]) + 1
        pt, rt = pl[n].split(), rl[n].split()
        if not pt:
            continue
        if len(pt) != len(rt):
            return [], [], f"ligne {n + 1} : {len(pt)} jetons côté Python, {len(rt)} côté Rust"
        if len(pt) <= off:
            continue                        # too short to hold the column
        j = len(pt) - 1 - off
        if not _MASK_NUMBER_RE.fullmatch(pt[j]):
            continue                        # a repeated header, a rule, a note
        if not _MASK_NUMBER_RE.fullmatch(rt[j]):
            return [], [], f"ligne {n + 1} : « {rt[j]} » côté Rust, un nombre est attendu"
        tok = list(re.finditer(r"\S+", pl[n]))[j]
        spans.append((base + tok.start(), base + tok.end(), _MASK_NUMBER_CLASS))
        rtok = list(re.finditer(r"\S+", rl[n]))[j]
        rust.append((rbase + rtok.start(), rbase + rtok.end(), _MASK_NUMBER_CLASS))
    m = _SPEC_DECLARED_COUNT_RE.search(quantity)
    if m and len(spans) != int(m.group(1)):
        return [], [], (f"la ligne déclare {m.group(1)} valeur(s), {len(spans)} lue(s) "
                        f"dans la colonne « {label} »")
    if not spans:
        return [], [], f"aucune valeur lue dans la colonne « {label} »"
    return spans, rust, None


def _form_residue_spans(a: str, b: str) -> list[tuple[int, int, int, int]]:
    """`[(start, end, rust_start, rust_end), …]`: the numbers that differ between
    two texts matched by one `forme seulement` regex, when each of them is in
    scientific notation on both sides and everything else is the same text.
    Empty otherwise -- the caller then says why the row does not hold."""
    ta, tb = list(_FORM_NUMBER_RE.finditer(a)), list(_FORM_NUMBER_RE.finditer(b))
    if len(ta) != len(tb) or _FORM_NUMBER_RE.split(a) != _FORM_NUMBER_RE.split(b):
        return []
    out: list[tuple[int, int, int, int]] = []
    for x, y in zip(ta, tb):
        if x.group(0) == y.group(0):
            continue
        if not all(re.search(r"[eE]", m.group(0)) for m in (x, y)):
            return []
        out.append((x.start(), x.end(), y.start(), y.end()))
    return out


def _mask_form(py: str, rs: str, row: dict) -> tuple[
        list[tuple[int, int, str]], list[tuple[int, int, str]], str | None]:
    """`forme seulement` -- `Compare a` holds a REGEX the output satisfies on
    its own (`Solution \\(MAC\\): [0-9.]+ms, 81 assignations, 0 backtracks`: the
    counters are pinned BY the regex, the milliseconds float is not). Both
    sides must satisfy it; what differs between the two matches is the mask,
    and it must be a number on both sides.

    Two readings of a ROUNDING RESIDUE (`7.1e-14` against `1.1e-13`), which
    depends on the order of the operations (vllm lot 7, 23/12):
    - the two values may come out EQUAL. The row then holds with nothing to
      mask; until now it was « not a number » and its cell lost every other
      row, so a port was refused for one value it had right;
    - its exponent may differ, and one regex may name several residues of a
      line. Every differing number is masked when all of them are in
      scientific notation on both sides (`_form_residue_spans`). A plain
      number beside another one stays refused: a counter the regex forgot to
      pin is never tolerated."""
    rx = None
    for lit in _BACKTICKED_RE.findall(row.get("compare") or ""):
        if not any(ch in _REGEX_META for ch in lit):
            continue
        try:
            rx = re.compile(lit)
        except re.error as exc:
            return [], [], f"la regex de la ligne est illisible ({exc})"
        break
    if rx is None:
        return [], [], "la ligne dit « forme seulement » sans donner de regex"
    mp, mr = rx.search(py), rx.search(rs)
    if not mp:
        return [], [], "la sortie Python ne satisfait pas la regex déclarée"
    if not mr:
        return [], [], "la sortie Rust ne satisfait pas la regex déclarée"
    a, b = mp.group(0), mr.group(0)
    if a == b:
        return [], [], None
    p = 0
    while p < min(len(a), len(b)) and a[p] == b[p]:
        p += 1
    s = 0
    while s < min(len(a), len(b)) - p and a[len(a) - 1 - s] == b[len(b) - 1 - s]:
        s += 1
    mid_a, mid_b = a[p:len(a) - s], b[p:len(b) - s]
    if not (_MASK_NUMBER_RE.fullmatch(mid_a) and _MASK_NUMBER_RE.fullmatch(mid_b)):
        cut = _form_residue_spans(a, b)
        if cut:
            return ([(mp.start() + x, mp.start() + y, _MASK_EXP_CLASS) for x, y, _, _ in cut],
                    [(mr.start() + x, mr.start() + y, _MASK_EXP_CLASS) for _, _, x, y in cut],
                    None)
        return [], [], ("la partie variable de « forme seulement » n'est pas un nombre : "
                        f"« {mid_a} » côté Python, « {mid_b} » côté Rust")
    return ([(mp.start() + p, mp.start() + len(a) - s, _MASK_NUMBER_CLASS)],
            [(mr.start() + p, mr.start() + len(b) - s, _MASK_NUMBER_CLASS)], None)


# An expected Rust line quoted in a finding is bounded at this many characters; a
# cut keeps the head (the very part a lost-prefix port dropped) and says so.
DECLARED_EXPECTED_MAX = 200


def _bounded_quote(text: str, cap: int = DECLARED_EXPECTED_MAX) -> str:
    """A line quoted in a finding: whole when it fits `cap`, else its head and a
    marker counting what is not shown. A long line never makes a finding an
    unbounded wall, and is never cut silently."""
    if len(text) <= cap:
        return text
    return text[:cap] + f"… ({len(text) - cap} caractères non montrés)"


def _declared_expected_line(py: str, rs: str, ref: str, dec: str,
                            row: dict) -> tuple[int, str] | None:
    """`(line number, Rust line)`: the FIRST line where the Rust text parts from
    the text the row would accept -- `py` with the reference form alone replaced
    by the declared one -- when that line can be promised: the row's count of
    concerned lines is read (it declares none, or exactly that many) and the
    PYTHON line of that rank carries the reference form. `None` otherwise: the
    difference then sits on a line the row says nothing about, or on a row no
    single line can make hold, and no line is promised.

    CoursIA#34081, #34083, #34084 (23/12): the port printed the declared form
    `Rust, bibliothèque standard seule` for the whole Python line
    `Imports OK : json, re (…)`, and the revision rounds went by without the
    finding ever saying which line this gate reads as accepted. The reason now
    quotes it. It states what THIS gate accepts, nothing more: for an
    environment line that is the Python line with its value swapped, which the
    issue's own « Interdits » may forbid (« Imports OK » in a Rust notebook)."""
    blob = " ".join((row.get("compare") or "", row.get("tolerance") or ""))
    m = _SPEC_DECLARED_LINES_RE.search(_flat(blob))
    if m:
        try:
            declared = 1 if m.group(1) is None else int(m.group(1))
        except ValueError:      # a digit run too long for int(): no count is read
            return None
        if declared != sum(1 for line in py.split("\n") if ref in line):
            return None
    py_l = py.split("\n")
    want_l = py.replace(ref, dec).split("\n")
    rs_l = rs.split("\n")
    for n in range(max(len(want_l), len(rs_l))):
        want = want_l[n] if n < len(want_l) else None
        got = rs_l[n] if n < len(rs_l) else None
        if want == got:
            continue
        if want is not None and n < len(py_l) and ref in py_l[n]:
            return n + 1, want
        return None
    return None


def _declared_gap_forms(row: dict) -> tuple[str, str] | None:
    """The two forms a `declared_gap` row names, or None when its `Tolerance` and `Compare a`
    columns do not hold exactly two distinct backticked literals."""
    lits = _BACKTICKED_RE.findall(
        " ".join((row.get("compare") or "", row.get("tolerance") or "")))
    return (lits[0], lits[1]) if len(lits) == 2 and lits[0] != lits[1] else None


def _unreadable_gap_reason(cell: int, rows: list[dict], spec_ref: str | None) -> str | None:
    """The finding of a cell carrying a `declared_gap` row without its two forms, else None."""
    quoted = " ; ".join(
        "« " + " ".join(str(r.get("tolerance") or r.get("compare") or "").split())[:160] + " »"
        for r in rows
        if _spec_one_row_kind(r) == "declared_gap" and _declared_gap_forms(r) is None)
    if not quoted:
        return None
    where = f"{spec_ref}, " if spec_ref else ""
    return (f"ligne de tolérance illisible ({where}Tolerances, cellule {cell}) : {quoted} -- "
            "un écart déclaré nomme ses deux formes, chacune entre backticks ; aucune mesure "
            "écrite pour cette cellule : corriger la ligne dans la spec, pas la sortie du port")


def _mask_declared_gap(py: str, rs: str, row: dict) -> tuple[
        list[tuple[int, int, str]], list[tuple[int, int, str]], str | None]:
    """`écart déclaré` -- a NAMED difference (« `/` au lieu de `\\`, une seule
    ligne concernée »). The form the Python twin shows is the reference and the
    other the declared one; the two texts must differ by that substitution
    ALONE, on the number of lines the row declares. When another difference
    keeps the row from holding, its reason also QUOTES the line that row would
    accept (`_declared_expected_line`): a message improvement only -- the row
    refuses and accepts exactly the same texts as before."""
    forms = _declared_gap_forms(row)
    if forms is None:
        return [], [], "la ligne doit nommer les deux formes, chacune entre backticks"
    a, b = forms
    if a in py and b not in py:
        ref, dec = a, b
    elif b in py and a not in py:
        ref, dec = b, a
    else:
        return [], [], "une seule des deux formes doit être lisible côté Python"
    if py.replace(ref, dec) != rs:
        reason = f"l'écart « {dec} » au lieu de « {ref} » n'est pas la seule différence"
        hint = _declared_expected_line(py, rs, ref, dec, row)
        if hint is not None:
            # What THIS gate reads as accepted, and where the line comes from.
            n, want = hint
            reason += (f" ; ligne attendue côté Rust : « {_bounded_quote(want)} »"
                       f" (ligne {n} du jumeau Python, seul l'écart déclaré remplacé)")
        return [], [], reason
    lines = sum(1 for line in py.split("\n") if ref in line)
    blob = " ".join((row.get("compare") or "", row.get("tolerance") or ""))
    m = _SPEC_DECLARED_LINES_RE.search(_flat(blob))
    if m:
        want = 1 if m.group(1) is None else int(m.group(1))
        if lines != want:
            return [], [], f"la ligne déclare {want} ligne(s) concernée(s), {lines} lue(s)"
    cls = f"(?:{re.escape(dec)}|{re.escape(ref)})"
    return ([(mm.start(), mm.end(), cls) for mm in re.finditer(re.escape(ref), py)],
            [(mm.start(), mm.end(), cls) for mm in re.finditer(re.escape(dec), rs)], None)


def _declared_gap_holds(py: str, rs: str, rows: list[dict]) -> bool:
    """Every mask row of the segment is a declared gap, and the Rust text is the Python one
    with that substitution alone."""
    return (all(_spec_one_row_kind(r) == "declared_gap" for r in rows)
            and not _spec_mask(py.replace("\r\n", "\n"), rs.replace("\r\n", "\n"), rows)[2])


def _declared_gap_names(head: str, rows: list[dict]) -> bool:
    """A declared-gap row names a form written in `head`, the banner lines just dropped."""
    return any(lit in head for r in rows if _spec_one_row_kind(r) == "declared_gap"
               for lit in _BACKTICKED_RE.findall(
                   " ".join((r.get("compare") or "", r.get("tolerance") or ""))))


def _declared_literals(row: dict) -> list[str]:
    """The backticked literals of a row's `Grandeur comparee` column that name
    TEXT -- the row's contract. A WITNESS NAME (`c03_l21_ref`, `c11_t01_ref`)
    is the registry's label, not a string to find; `reference: rust` says
    where the comparison lives. Both are dropped."""
    out: list[str] = []
    for lit in _BACKTICKED_RE.findall(row.get("quantity") or ""):
        if _SPEC_WITNESS_NAME_RE.match(lit) or _SPEC_REFERENCE_RUST_RE.match(lit):
            continue
        if lit not in out:
            out.append(lit)
    return out


def _literal_hits(text: str, lit: str) -> list[str]:
    """The lines of `text` that carry a declared literal: the literal verbatim,
    or -- when it ends in `…`/`...` -- its prefix (CoursIA#32656: `Socle charge
    depuis …` stands for `Socle charge depuis GameTheory-…`)."""
    stripped = lit.rstrip()
    if stripped.endswith("..."):
        needle = stripped[:-3].rstrip()
    elif stripped.endswith("…"):
        needle = stripped[:-1].rstrip()
    else:
        needle = lit
    if not needle:
        return []
    return [ln for ln in text.replace("\r\n", "\n").split("\n") if needle in ln]


def _declared_side_reasons(py_txt: str, rs_txt: str, rows: list[dict]) -> list[str]:
    """Why a cell's `absent_rust` / `rust_only` rows do NOT hold -- empty when
    every contract holds. Fail-closed: an `absent_rust` literal must exist on
    the Python side (>= 1 line) and appear NOWHERE on the Rust side; a
    `rust_only` literal the other way round. A row that names no literal at
    all does not hold."""
    reasons: list[str] = []
    for row in rows:
        kind = _spec_one_row_kind(row)
        lits = _declared_literals(row)
        if not lits:
            reasons.append(f"{kind} : la ligne ne nomme aucun littéral entre backticks")
            continue
        for lit in lits:
            py_hits = _literal_hits(py_txt, lit)
            rs_hits = _literal_hits(rs_txt, lit)
            if kind == "absent_rust":
                if not py_hits:
                    reasons.append(f"absent_rust : « {lit} » est absent côté Python")
                if rs_hits:
                    reasons.append(f"absent_rust : « {lit} » apparaît côté Rust "
                                   f"({len(rs_hits)} ligne(s))")
            else:
                if not rs_hits:
                    reasons.append(f"rust_only : « {lit} » est absent côté Rust")
                if py_hits:
                    reasons.append(f"rust_only : « {lit} » apparaît côté Python "
                                   f"({len(py_hits)} ligne(s))")
    return reasons


def with_library_row(py_txt: str, rows: list[dict]) -> list[dict]:
    """`rows`, plus one `absent_rust` row for the lines a Python library printed by itself.

    The strict text demanded them of a port that runs no such library, so the port wrote them
    out by hand and the page passed (29/12, CoursIA#35258, RL-03: the spec waived « Using cuda
    device » and not the two « Wrapping the env … » lines below it). Nothing is added to a cell
    judged by invariants or under a mask, nor to one that opens on an environment banner: the
    reconciliation reads none of them."""
    said = [lit for r in rows if _spec_one_row_kind(r) == "absent_rust" for lit in _declared_literals(r)]
    lines: list[str] = []
    for ln in py_txt.replace("\r", "\n").split("\n"):
        lit = ln.split("`", 1)[0].strip()      # a backtick would end the literal
        if LIBRARY_LINE_RE.search(ln) and lit not in lines and not any(_literal_hits(ln, s) for s in said):
            lines.append(lit)
    if (not lines or drop_leading_env_banner(py_txt)[1]
            or any(_spec_one_row_kind(r) not in (*_DECLARED_SIDE_KINDS, "strict") for r in rows)):
        return rows
    return [*rows, {"quantity": ", ".join(f"`{ln}`" for ln in lines), "compare": "", "library": True,
                    "tolerance": "absentes côté Rust : journal d'une bibliothèque Python"}]


def stale_declared_rows(spec_body: str | None, py_nb: Path) -> list[str]:
    """The `absent_rust` / `rust_only` rows no port can satisfy, read on the Python twin
    ALONE -- so before a port is built. The conformance gate refuses such a row whatever the
    port prints: an `absent_rust` literal the twin does not print, a `rust_only` one it
    prints, a row that names no literal. Measured 29/12 on CoursIA#35257 (ICT-01): the twin
    had moved a folder, the row still named the old path, and the gate said so 2 h 52 after
    the launch, on two outputs that were identical. The cells the gate does not measure are
    not judged here either."""
    rows = parse_spec_tolerance_rows(spec_body)
    if not rows:
        return []
    py_out, rich = notebook_outputs(py_nb), rich_output_cells(py_nb)
    found: list[str] = []
    for cell in sorted(rows):
        txt = py_out.get(cell) or ""
        if (not txt.strip() or cell in rich or NONDETERMINISTIC_RE.search(txt)
                or is_env_banner(txt)):
            continue
        for row in rows[cell]:
            kind = _spec_one_row_kind(row)
            if kind not in _DECLARED_SIDE_KINDS:
                continue
            # the Rust side is not written yet: what depends on it is not read
            found += [f"cellule {cell} : {why}" for why in _declared_side_reasons(txt, "", [row])
                      if not why.endswith("est absent côté Rust")]
    return found


def _declared_line_numbers(row: dict) -> list[int]:
    """The 1-based line numbers a `line_gap` row lists (`les deux lignes 5 et 7`,
    `lines 5 and 7`, `ligne 6`), in citation order, deduplicated. A count written
    BEFORE the word (`24 lignes`) is not a citation and is not read."""
    blob = _flat(" ".join((row.get("tolerance") or "", row.get("quantity") or "",
                           row.get("compare") or "")))
    out: list[int] = []
    for m in _SPEC_LINE_LIST_RE.finditer(blob):
        for n in re.findall(r"\d+", m.group(1)):
            if int(n) not in out:
                out.append(int(n))
    return out


def _numeric_line_cut(line: str) -> list[tuple[str, str, int, int]]:
    """`[("t", text, start, end), ("n", number, start, end), …]`: the line cut on
    its standalone numbers (`NUM_TOKEN_RE`, exponent notation included)."""
    out: list[tuple[str, str, int, int]] = []
    pos = 0
    for m in NUM_TOKEN_RE.finditer(line):
        if m.start() > pos:
            out.append(("t", line[pos:m.start()], pos, m.start()))
        out.append(("n", m.group(1), m.start(), m.end()))
        pos = m.end()
    if pos < len(line):
        out.append(("t", line[pos:], pos, len(line)))
    return out


def _line_excerpt(a: str, b: str) -> str:
    """The first differing window of two single lines: `_first_diff`'s words
    without its « ligne 1 » prefix (inside a message that already names the
    cell line, a nested « ligne 1 » would mislead)."""
    col = next((j for j, (x, y) in enumerate(zip(a, b)) if x != y), min(len(a), len(b)))
    start = max(0, col - DIFF_CONTEXT_BEFORE)
    return f"« {_window(b, start)} » côté Rust contre « {_window(a, start)} » côté Python"


def _mask_line_gap(py: str, rs: str, row: dict) -> tuple[
        list[tuple[int, int, str]], list[tuple[int, int, str]], str | None]:
    """`lignes N et M … déclaré` -- a COUNTED gap: only the listed lines
    (1-based, in the cell text) may differ between the two sides, and each of
    them by ONE numeric token alone (a tolerance bound `4.4e-16` against
    `2.2e-16`). Fail-closed: a non-listed line that differs, a listed line that
    differs by anything else than a single number, a missing line, or a listed
    number out of range does not mask and says why."""
    declared = _declared_line_numbers(row)
    if not declared:
        return [], [], "la ligne dit « déclaré » sans citer de numéro de ligne"
    py_l = py.split("\n")
    rs_l = rs.split("\n")
    if py_l and py_l[-1] == "":
        py_l = py_l[:-1]
    if rs_l and rs_l[-1] == "":
        rs_l = rs_l[:-1]
    if len(py_l) != len(rs_l):
        return [], [], f"{len(py_l)} lignes côté Python, {len(rs_l)} côté Rust"
    out_of_range = [n for n in declared if n < 1 or n > len(py_l)]
    if out_of_range:
        return [], [], " ; ".join(f"la ligne déclarée {n} n'existe pas ({len(py_l)} lignes)"
                                  for n in out_of_range)
    spans: list[tuple[int, int, str]] = []
    rust: list[tuple[int, int, str]] = []
    reasons: list[str] = []
    base = rbase = 0
    for n, (a, b) in enumerate(zip(py_l, rs_l), 1):
        if a != b:
            if n not in declared:
                reasons.append(f"ligne {n} non déclarée diffère : {_line_excerpt(a, b)}")
            else:
                ta, tb = _numeric_line_cut(a), _numeric_line_cut(b)
                if [k for k, *_ in ta] != [k for k, *_ in tb]:
                    reasons.append(f"ligne {n} déclarée : la structure diffère par autre "
                                   "chose qu'un nombre")
                elif any(x[0] == "t" and x[1] != y[1] for x, y in zip(ta, tb)):
                    reasons.append(f"ligne {n} déclarée : le texte diffère par autre "
                                   "chose qu'un nombre")
                else:
                    diffs = [(x, y) for x, y in zip(ta, tb)
                             if x[0] == "n" and x[1] != y[1]]
                    if len(diffs) != 1:
                        reasons.append(f"ligne {n} déclarée : {len(diffs)} jeton(s) "
                                       "numérique(s) diffèrent, un seul est déclaré")
                    else:
                        (xa, xb) = diffs[0]
                        spans.append((base + xa[2], base + xa[3], _MASK_EXP_CLASS))
                        rust.append((rbase + xb[2], rbase + xb[3], _MASK_EXP_CLASS))
        base += len(a) + 1
        rbase += len(b) + 1
    if reasons:
        # Every offending line is named (the repair loop reads the WHOLE gap),
        # bounded like `_diff_lines`; nothing is masked.
        shown = reasons[:DIFF_LINES_MAX]
        if len(reasons) > len(shown):
            shown.append(f"… et {len(reasons) - len(shown)} autre(s) ligne(s)")
        return [], [], " ; ".join(shown)
    if not spans:
        return [], [], "aucune ligne déclarée ne diffère : rien à masquer"
    return spans, rust, None


def _mask_prefix(py: str, rs: str, row: dict) -> tuple[
        list[tuple[int, int, str]], list[tuple[int, int, str]], str | None]:
    """`préfixe stable … colonne … hors mesure` -- the FINAL column named by
    the row (the word before `hors mesure`) holds values never compared; the
    prefix of each table line stays exact. The table header is located by the
    stable column labels the row quotes between backticks (`mode solveur
    exploitabilite strategie Q`); the named column must share a word with the
    header's trailing tokens (`temps horloge` against `temps total`), else the
    row does not apply and says so. Every data line's last whitespace token
    must be a clock-shaped value on BOTH sides."""
    tol_flat = _flat(row.get("tolerance") or "")
    m = re.search(r"\bcolonne\s+([^*;()]+?)\s+hors\s+(?:de\s+)?(?:la\s+)?mesure\b", tol_flat)
    if not m:
        return [], [], "la ligne dit « hors mesure » sans nommer de colonne"
    col_name = " ".join(m.group(1).split())
    named_keys = {_col_key(w) for w in re.findall(r"[a-z0-9]+", col_name) if _col_key(w)}
    lits = _BACKTICKED_RE.findall(row.get("quantity") or "")
    if not lits:
        return [], [], "la ligne ne nomme pas les colonnes stables entre backticks"
    stable_raw = _flat(lits[0])
    stable_keys = [_col_key(w) for w in re.findall(r"[a-z0-9]+", stable_raw) if _col_key(w)]
    if not stable_keys:
        return [], [], f"les colonnes stables « {lits[0]} » sont illisibles"
    py_l = py.split("\n")
    rs_l = rs.split("\n")
    header = None
    for n, line in enumerate(py_l):
        keys = [_col_key(t) for t in line.split()]
        if len(keys) > len(stable_keys) and keys[:len(stable_keys)] == stable_keys:
            header = n
            break
    if header is None:
        return [], [], (f"aucune ligne de la sortie Python ne porte l'en-tête « "
                        f"{' '.join(stable_keys)} »")
    trailing = [_col_key(t) for t in py_l[header].split()[len(stable_keys):]]
    if not named_keys & set(trailing):
        return [], [], (f"la colonne « {col_name} » ne se retrouve pas dans l'en-tête "
                        f"« {' '.join(trailing)} »")
    if len(py_l) != len(rs_l):
        return [], [], f"{len(py_l)} lignes côté Python, {len(rs_l)} côté Rust"
    spans: list[tuple[int, int, str]] = []
    rust: list[tuple[int, int, str]] = []
    base = sum(len(py_l[k]) + 1 for k in range(header + 1))
    rbase = sum(len(rs_l[k]) + 1 for k in range(header + 1))
    for n in range(header + 1, len(py_l)):
        pt, rt = list(re.finditer(r"\S+", py_l[n])), list(re.finditer(r"\S+", rs_l[n]))
        if not pt and not rt:
            break                            # the table ends at the blank line
        if not pt or not rt:
            return [], [], f"ligne {n + 1} : ligne de table présente d'un seul côté"
        a, b = pt[-1], rt[-1]
        if not _MASK_CLOCK_RE.fullmatch(a.group(0)):
            return [], [], (f"ligne {n + 1} : « {a.group(0)} » côté Python, "
                            "une valeur d'horloge est attendue")
        if not _MASK_CLOCK_RE.fullmatch(b.group(0)):
            return [], [], (f"ligne {n + 1} : « {b.group(0)} » côté Rust, "
                            "une valeur d'horloge est attendue")
        spans.append((base + a.start(), base + a.end(), _MASK_CLOCK_CLASS))
        rust.append((rbase + b.start(), rbase + b.end(), _MASK_CLOCK_CLASS))
        if n + 1 < len(py_l):
            base += len(py_l[n]) + 1
            rbase += len(rs_l[n]) + 1
    if not spans:
        return [], [], "aucune ligne de table sous l'en-tête"
    return spans, rust, None


_MASK_FNS = {"non_comparable": _mask_non_comparable, "form": _mask_form,
             "declared_gap": _mask_declared_gap, "line_gap": _mask_line_gap,
             "prefix": _mask_prefix}


def _declared_sequence_pattern(lines: list[str], cap: int) -> str:
    """Anchored on the WHOLE cell (`\\A…\\Z`): the lines in order, each its own
    line, nothing between them but the line break -- a line
    more, a line less, a moved line fails the match. The compared value is the
    line of index `cap`.
    A line break is `\\r\\n`, `\\n` or a lone `\\r`: the three the CR->LF
    normalisation of `_reconcile_declared` reads as ONE, so the pattern reads
    again on the FULL raw output the repo checker replays it on (ms#2255,
    CoursIA#32644 c30/c34: a lone `\\r` between two tqdm fragments)."""
    pieces = []
    for k, ln in enumerate(lines):
        code = re.escape(ln)
        if k == cap:
            code = "(" + code + ")"
        pieces.append(code + r"[ \t]*")
    return r"\A" + r"(?:\r\n|\r|\n)".join(pieces) + r"\s*\Z"


def _reconcile_declared(cell: int, mid: str, py_txt: str, rs_txt: str,
                        rows: list[dict], spec_ref: str | None) -> dict:
    """Sequence reconciliation for a cell whose spec declares lines of ONE side
    only (`absent_rust` + `rust_only`, CoursIA#32656 cell 03) -- fail-closed:

    * remove from the Python lines those that carry an `absent_rust` literal
      (each literal must remove >= 1 line; the side contract was already
      verified by `_declared_side_reasons`);
    * remove from the Rust lines those that carry a `rust_only` literal;
    * the two remaining sequences must be IDENTICAL, in order, byte for byte,
      empty lines set aside (no row can name one);
    * a remaining Rust line carrying an `absent_rust` literal is a divergence.

    Then ONE sequence measure is written per side (`_declared_sequence_pattern`:
    every line escaped in order, anchored `\\A…\\Z`; a line more, less or
    changed fails the checker's extraction), the captured value being the first
    non-blank common line read at its own rank on each side -- the first kept
    blank line when none remains -- and the `spec_masked` entry NAMES the
    tolerance rows, cites the spec and counts the blank lines set aside on each
    side. `spec_masked` (not `spec_absent`) is the vehicle: the
    cell STAYS measured under its written contract -- the ordinary measures
    keep being compared, what changes is which lines are declared one-sided --
    and the renderer/PR body already quote `spec_masked` as the spec's tolerance
    at work. Returns `{"measures", "masked", "note"}` on success, `{"divergence",
    ...}` otherwise (nothing is masked)."""
    at = (f"{spec_ref}, Tolerances, cellule {cell}" if spec_ref
          else f"Tolerances, cellule {cell}")
    py_n = py_txt.replace("\r\n", "\n").replace("\r", "\n")
    rs_n = rs_txt.replace("\r\n", "\n").replace("\r", "\n")
    always = [lit for r in rows if _spec_one_row_kind(r) == "absent_rust"
              for lit in _declared_literals(r)]
    only = [lit for r in rows if _spec_one_row_kind(r) == "rust_only"
            for lit in _declared_literals(r)]
    py_l, rs_l = py_n.split("\n"), rs_n.split("\n")

    def bad(reason: str) -> dict:
        return {"divergence": {"id": mid, "cell": cell, "text": (
            f"réconciliation des lignes déclarées ({at}) : {reason} -- la cellule "
            f"reste comparée strictement ; premier écart : "
            f"{_first_diff(py_txt, rs_txt)}")}, "masked": None, "measures": [],
            "note": ""}

    def hit_idx(lines: list[str], lits: list[str]) -> set[int]:
        return {i for i, ln in enumerate(lines)
                if any(_literal_hits(ln, lit) for lit in lits)}

    for lit in always:
        if len(hit_idx(py_l, [lit])) < 1:
            return bad(f"absent_rust : « {lit} » ne retire aucune ligne côté Python")
    for lit in only:
        if len(hit_idx(rs_l, [lit])) < 1:
            return bad(f"rust_only : « {lit} » ne retire aucune ligne côté Rust")
    rm_py, rm_rs = hit_idx(py_l, always), hit_idx(rs_l, only)
    kept_py = [ln for i, ln in enumerate(py_l) if i not in rm_py]
    kept_rs = [ln for i, ln in enumerate(rs_l) if i not in rm_rs]
    # Compared WITHOUT the empty lines, as the soft path drops them: the two
    # streams do not split blanks the same way (CoursIA#32644 c30/c34: tqdm's
    # final `\n` arrives as its own stream after a stdout ending in `\n`; a
    # `\n` + `\r` stream boundary) and no row can name an empty line --
    # `needle in ''` is false for every literal.
    common_py = [ln for ln in kept_py if ln.strip()]
    common_rs = [ln for ln in kept_rs if ln.strip()]
    if common_py != common_rs:
        return bad(f"après retrait des lignes déclarées ({len(rm_py)} côté Python, "
                   f"{len(rm_rs)} côté Rust), les {len(common_py)} contre "
                   f"{len(common_rs)} lignes restantes diffèrent : "
                   f"{_first_diff(chr(10).join(common_py), chr(10).join(common_rs))}")
    leaked = [i for i, ln in enumerate(kept_rs, 1)
              if any(_literal_hits(ln, lit) for lit in always)]
    if leaked:
        return bad(f"ligne(s) restante(s) côté Rust portant un littéral « absent côté "
                   f"Rust » : {', '.join(map(str, leaked[:4]))}")

    def pat_lines(lines: list[str]) -> list[str]:
        out = [ln.rstrip() for ln in lines]
        if out and out[-1] == "":
            out = out[:-1]
        return out

    # Captured line: the first non-blank common line, read at ITS OWN rank on
    # each side -- the blank lines stay in `kept_py`/`kept_rs` and do not fall
    # at the same rank on both sides (a separator line after a declared banner,
    # on one side only: ms#2256); the comparison above guarantees the two lines
    # are identical. When the declared lines took every content line
    # (CoursIA#32644 c43) only blank lines remain on both sides: the capture is
    # the first kept blank line of each side, which may be the TRAILING one --
    # that line stays in the pattern.
    blank_only = not any(ln.strip() for ln in kept_py)
    pl = [ln.rstrip() for ln in py_l]
    rl = [ln.rstrip() for ln in rs_l]
    if not blank_only:
        pl, rl = pat_lines(py_l), pat_lines(rs_l)
    kpy = [i for i in range(len(py_l)) if i not in rm_py]
    krs = [i for i in range(len(rs_l)) if i not in rm_rs]
    k_py = next((q for q, ln in enumerate(kept_py) if ln.strip()), 0)
    k_rs = next((q for q, ln in enumerate(kept_rs) if ln.strip()), 0)
    cap_py = kpy[k_py] if kpy else 0
    cap_rs = krs[k_rs] if krs else 0
    if cap_py >= len(pl):
        cap_py = len(pl) - 1
    if cap_rs >= len(rl):
        cap_rs = len(rl) - 1
    pat_py = _declared_sequence_pattern(pl, cap_py)
    pat_rs = _declared_sequence_pattern(rl, cap_rs)
    want = kept_py[k_py].strip() if kept_py else ""
    if _extract(py_txt, pat_py) != want or _extract(rs_txt, pat_rs) != want:
        return {"divergence": {"id": mid, "cell": cell, "text": (
            f"réconciliation des lignes déclarées ({at}) : motif de séquence non relu "
            "côté Python ou côté Rust, mesure non écrite par fail-closed")},
            "masked": None, "measures": [], "note": ""}
    tol_words = " ; ".join(" ".join(str(r.get("tolerance") or r.get("compare") or "").split())
                           for r in rows)
    quote = lambda xs: ", ".join("« " + x + " »" for x in xs) or "aucun"
    # The motif names the blanks the comparison set aside on each side, as the
    # ordinary path names its noise (`bruit ignoré`): the trailing empty line
    # of a text ending in a line break counts there as here.
    blank_py, blank_rs = len(kept_py) - len(common_py), len(kept_rs) - len(common_rs)
    # Who set the lines aside: the spec, the harness (`with_library_row`), or both.
    auto = [r for r in rows if r.get("library")]
    who = " ; ".join(([f"lignes déclarées par la spec ({at})"] if len(auto) < len(rows) else [])
                     + (["journal d'une bibliothèque Python, reconnu par le harnais"] if auto else []))
    reason = (f"{who} : réconciliation de séquences -- "
              f"absent côté Rust : {quote(always)} ({len(rm_py)} ligne(s) retirée(s) côté "
              f"Python) ; propres à Rust : {quote(only)} ({len(rm_rs)} ligne(s) retirée(s) "
              f"côté Rust) ; {len(common_py)} ligne(s) commune(s) identique(s) à l'octet près "
              f"; bruit ignoré : {blank_py} ligne(s) vide(s) côté Python, {blank_rs} côté Rust"
              f" -- tolérance : {tol_words}")
    measure = {
        "id": mid,
        "description": (f"Sortie de la cellule {cell} : séquence identique au jumeau Python "
                        f"après réconciliation des lignes déclarées ({len(common_py)} lignes "
                        f"communes comparées à l'octet près ; lignes d'un seul côté : {who})"),
        "tolerance": 0, "reference": "python",
        "sides": {"python": {"cell": cell, "pattern": pat_py, "transform": "text"},
                  "rust": {"cell": cell, "pattern": pat_rs, "transform": "text"}}}
    return {"measures": [measure],
            "masked": {"id": mid, "cell": cell, "reason": reason},
            "note": f"{mid}: {reason} -- 1 mesure de séquence",
            "divergence": None}


def _spec_mask(py: str, rs: str, rows: list[dict]) -> tuple[
        list[tuple[int, int, str]], list[tuple[int, int, str]], list[str]]:
    """The union of the mask rows a segment HOLDS, and the reasons of those it
    does not: spans only when every mask row holds -- on the Python text and on
    the Rust one (the Rust spans serve the diagnosis of a failing piece)."""
    spans: list[tuple[int, int, str]] = []
    rust: list[tuple[int, int, str]] = []
    broken: list[str] = []
    for row in rows:
        kind = _spec_one_row_kind(row)
        if kind not in _MASK_FNS:
            continue
        got, got_rust, why = _MASK_FNS[kind](py, rs, row)
        if why is not None:
            broken.append(f"{kind} : {why}")
        else:
            spans.extend(got)
            rust.extend(got_rust)
    if broken:
        return [], [], broken
    return sorted(spans), sorted(rust), broken


_MASK_BLANK = "\u2300"      # the glyph of a masked value, the same on both sides


def _masked_fail_detail(p: dict, py_n: str, rs_n: str,
                        py_spans: list[tuple[int, int, str]],
                        rs_spans: list[tuple[int, int, str]]) -> str:
    """The first failing measure in words a producer can act on: the COMPARED
    text that differs, never the masked value. The masked values are blanked on
    both sides first -- a message that leads with the tolerated difference (the
    durations) sends the producer to copy the Python constants, the very
    defect the mask exists to end."""
    def blanked(text: str, spans: list[tuple[int, int, str]]) -> str:
        out, pos = [], 0
        for span in sorted(spans):
            s, e = span[0], span[1]
            if s < pos:
                continue
            out.append(text[pos:s])
            out.append(_MASK_BLANK)
            pos = e
        out.append(text[pos:])
        return "".join(out)

    n = p.get("line") or 0
    if not n:
        return _first_diff(blanked(py_n, py_spans), blanked(rs_n, rs_spans))
    pl, rl = py_n.split("\n"), rs_n.split("\n")
    if n > len(rl):
        return f"la ligne {n} manque côté Rust"
    base = sum(len(pl[k]) + 1 for k in range(n - 1))
    rbase = sum(len(rl[k]) + 1 for k in range(n - 1))

    def cut(spans: list[tuple[int, int, str]], b: int, ln: str) -> list[tuple[int, int, str]]:
        return [(max(s, b) - b, min(e, b + len(ln)) - b) for s, e, _c in spans
                if s < b + len(ln) and e > b]

    a = blanked(pl[n - 1], cut(py_spans, base, pl[n - 1])).split()
    b = blanked(rl[n - 1], cut(rs_spans, rbase, rl[n - 1])).split()
    ops = difflib.SequenceMatcher(None, a, b, autojunk=False).get_opcodes()
    for tag, i1, i2, j1, j2 in ops:
        if tag != "equal":
            return (f"ligne {n} : « {' '.join(b[j1:j2]) or '∅'} » côté Rust contre "
                    f"« {' '.join(a[i1:i2]) or '∅'} » côté Python")
    return f"ligne {n} : {p['id']}"


def _mask_pieces(text: str, spans: list[tuple[int, int, str]]) -> list[dict]:
    """The segment as an ordered list of pieces: `lit` (a run of non-whitespace,
    compared), `wild` (a tolerated span, masked), `ws` (a run of whitespace,
    read with padding free). Overlapping spans: the first holds."""
    out: list[dict] = []

    def emit(chunk: str, base: int) -> None:
        for m in re.finditer(r"\s+|\S+", chunk):
            if m.group(0)[0].isspace():
                out.append({"kind": "ws", "text": m.group(0)})
            else:
                out.append({"kind": "lit", "text": m.group(0)})

    pos = 0
    for s, e, cls in sorted(spans):
        if s < pos:
            continue
        emit(text[pos:s], pos)
        out.append({"kind": "wild", "cls": cls})
        pos = e
    emit(text[pos:], pos)
    return out


def _ws_pattern(ws: str) -> str:
    """A run of whitespace as a pattern: a line break stays a line break (the
    structure of the output is compared) with its padding free; a run of
    spaces stays at least one. A table's column padding follows the widths of
    the numbers -- the very thing the row does not compare."""
    if "\n" in ws:
        return r"[ \t]*\r?\n[ \t]*" * ws.count("\n")
    return r"[ \t\f\v]+" if ws[0] in " \t\f\v" else r"\s+"


def _line_runs(line: str, spans: list[tuple[int, int, str]]) -> list[dict]:
    """One reference line cut by its tolerated spans: an ordered list of runs
    -- `lit` (text that stays compared, spaces included), `ws` (a run of
    whitespace that TOUCHES a masked value: its width follows the value's, so
    it is read « at least one »), `wild` (the masked value). The whitespace
    away from a masked value is part of a `lit` run: compared exactly, as the
    strict rule does. A span may cut a word (`33.7` + `ms,`)."""
    units: list[dict] = []

    def emit(chunk: str) -> None:
        for m in re.finditer(r"\s+|\S+", chunk):
            units.append({"kind": "ws" if m.group(0)[0].isspace() else "lit",
                          "text": m.group(0)})

    pos = 0
    for s, e, cls in sorted(spans):
        if s < pos:
            continue                            # overlapping spans: the first holds
        emit(line[pos:s])
        units.append({"kind": "wild", "cls": cls})
        pos = e
    emit(line[pos:])
    runs: list[dict] = []
    for n, u in enumerate(units):
        touches = u["kind"] == "ws" and any(
            0 <= j < len(units) and units[j]["kind"] == "wild" for j in (n - 1, n + 1))
        if u["kind"] == "wild" or touches:
            runs.append(u)
        elif runs and runs[-1]["kind"] == "lit":
            runs[-1]["text"] += u["text"]
        else:
            runs.append({"kind": "lit", "text": u["text"]})
    return runs


def _runs_pattern(runs: list[dict], captured: int = -1, line: bool = True,
                  indent: bool = False) -> str:
    """The regex of a run sequence: every `lit` escaped exactly (the captured
    one in group 1), `ws` at least one space, `wild` a non-capturing class.
    A line pattern is anchored on its own line (`(?m:^…$)`, CRLF tolerated).
    `indent`: the FIRST line of a segment carries in the raw output the
    leading indentation `_segments` stripped from the reference text -- the
    anchor then reads `[ \t]*` before the runs. Nothing else is loosened."""
    parts = []
    for n, r in enumerate(runs):
        if r["kind"] == "wild":
            parts.append("(?:" + r["cls"] + ")")
        elif r["kind"] == "ws":
            parts.append(r"[ \t\f\v]+" if r["text"][0] in " \t\f\v" else r"\s+")
        elif n == captured:
            parts.append("(" + re.escape(r["text"]) + ")")
        else:
            parts.append(re.escape(r["text"]))
    if line:
        return (r"(?m:^" + (r"[ \t]*" if indent else "") + "".join(parts)
                + r"[ \t]*\r?$)")
    return "".join(parts)


def _mask_patterns(mid: str, seg_pattern: str, text: str,
                   spans: list[tuple[int, int, str]]) -> list[dict] | None:
    """The measures of a masked segment, `[{"id", "piece", "pattern", "kind",
    "line"}]`: one per LINE of the reference that keeps compared text (a line
    cut by a masked value gives one per compared run), plus one for the whole
    segment -- its order of lines and tokens, the first compared text captured
    (a line more, a line less, a moved token: none of them is a tolerated
    value)."""
    if seg_pattern.count("(.*?)") != 1:
        return None
    left, right = seg_pattern.split("(.*?)")
    out: list[dict] = []
    base = 0
    for n, line in enumerate(text.split("\n"), 1):
        ls, le = base, base + len(line)
        base = le + 1
        if not line.strip():
            continue
        mine = [(max(s, ls) - ls, min(e, le) - ls, cls)
                for s, e, cls in spans if s < le and e > ls]
        runs = _line_runs(line, mine)
        lits = [k for k, r in enumerate(runs) if r["kind"] == "lit" and r["text"].strip()]
        for q, k in enumerate(lits, 1):
            one = len(lits) == 1
            out.append({"id": f"{mid}_l{n}" if one else f"{mid}_l{n}p{q}",
                        "kind": "ligne" if one else "partie", "line": n,
                        "piece": runs[k]["text"].strip(),
                        "pattern": _runs_pattern(runs, k, indent=(n == 1))})
    pieces = _mask_pieces(text, spans)
    lits = [p for p in pieces if p["kind"] == "lit"]
    if not lits:
        return None                        # nothing left to compare: never a mask
    parts = []
    for p in pieces:
        if p is lits[0]:
            parts.append("(" + re.escape(p["text"]) + ")")
        elif p["kind"] == "lit":
            parts.append(re.escape(p["text"]))
        elif p["kind"] == "wild":
            parts.append("(?:" + p["cls"] + ")")
        else:
            parts.append(_ws_pattern(p["text"]))
    out.append({"id": f"{mid}_structure", "kind": "structure", "line": 0,
                "piece": lits[0]["text"],
                "pattern": left + r"\s*" + "".join(parts) + r"\s*" + right})
    return out


def _masked_segment(mid: str, cell: int, seg: dict, got: str, rs_txt: str, py_txt: str,
                    mask_rows: list[dict], spec_ref: str | None, cs_out: dict | None,
                    cs_code: set[int]) -> dict | None:
    """The strict measure of a segment replaced by the masked measures under
    the cell's mask rows: `{"measures", "divergence", "masked"}`, or `None`
    when the organ cannot model the segment (the caller keeps today's path).
    `divergence` is None only when every measure reads back on the Rust side."""
    py_n = seg["text"].replace("\r\n", "\n")
    rs_n = got.replace("\r\n", "\n")
    at = f" ({spec_ref}, Tolerances, cellule {cell})" if spec_ref else ""
    tol = " ; ".join(" ".join(str(r.get("tolerance") or r.get("compare") or "").split())
                     for r in mask_rows)
    spans, rs_spans, broken = _spec_mask(py_n, rs_n, mask_rows)
    if broken:
        # The reason leads: the row that does not apply IS the cause, and a
        # message that opens on the tolerated difference hides it.
        return {"measures": [], "masked": None,
                "divergence": {"id": mid, "cell": cell, "text": (
                    f"ligne de tolérance non applicable{at} : {' ; '.join(broken)}"
                    f" -- la cellule reste comparée strictement ; premier écart : "
                    f"{_first_diff(seg['text'], got)}")}}
    pats = _mask_patterns(mid, seg["pattern"], py_n, spans)
    if pats is None:
        return None                    # generator limit: the strict measure stays
    unread = [p["id"] for p in pats if _extract(py_txt, p["pattern"]) != p["piece"]]
    if unread:
        # A measure the reference side cannot read back is a generator limit,
        # but the row that could not be applied is NAMED, not silently dropped
        # to strict (issue #2254). When every row is a declared gap the caller
        # still gets its None: its whole-segment reading is tried on it.
        if all(_spec_one_row_kind(r) == "declared_gap" for r in mask_rows):
            return None
        return {"measures": [], "masked": None,
                "divergence": {"id": mid, "cell": cell, "text": (
                    f"ligne de tolérance non applicable{at} : la mesure {unread[0]} ne se "
                    f"relit pas sur la sortie Python -- la cellule reste comparée "
                    f"strictement ; premier écart : {_first_diff(seg['text'], got)}")}}
    failing = [p["id"] for p in pats if _extract(rs_txt, p["pattern"]) != p["piece"]]
    measures: list[dict] = []
    for p in pats:
        head = f"Sortie de la cellule {cell}"
        if p["kind"] == "structure":
            desc = (f"{head} : ordre des lignes et des jetons identique au jumeau Python"
                    f" (tolérance « {tol} »{at} : la valeur qu'elle nomme est masquée, "
                    "jamais comparée)")
        else:
            where = (f", ligne {p['line']}" if p["kind"] == "ligne"
                     else f", ligne {p['line']}, partie {p['id'].rsplit('p', 1)[1]}")
            desc = (f"{head}{where} : texte identique au jumeau Python hors de la valeur"
                    f" masquée (tolérance « {tol} »{at})")
        sides: dict = {"python": {"cell": cell, "pattern": p["pattern"], "transform": "text"},
                       "rust": {"cell": cell, "pattern": p["pattern"], "transform": "text"}}
        if cs_out is not None:
            cs_txt = cs_out.get(cell)
            cs_got = _extract(cs_txt, p["pattern"]) if cs_txt else None
            if cs_got == p["piece"]:
                sides["csharp"] = {"cell": cell, "pattern": p["pattern"], "transform": "text"}
            else:
                gap = _csharp_gap(cell, cs_txt, cs_got, p["piece"], cs_code)
                sides["csharp"] = {"absent": (
                    f"{gap} : côté déclaré absent, mesuré à la génération ; "
                    "la comparaison stricte porte sur Python et Rust.")}
        measures.append({"id": p["id"], "description": desc, "tolerance": 0,
                         "reference": "python", "sides": sides})
    divergence = None
    if failing:
        shown = ", ".join(failing[:4]) + (" …" if len(failing) > 4 else "")
        first = next(p for p in pats if p["id"] == failing[0])
        divergence = {"id": mid, "cell": cell, "text": (
            f"la tolérance{at} ne couvre que la valeur qu'elle nomme, le reste est "
            f"comparé : {len(failing)} mesure(s) en échec ({shown}) ; la première : "
            f"{_masked_fail_detail(first, py_n, rs_n, spans, rs_spans)}")}
    return {"measures": measures, "masked": {"id": mid, "cell": cell,
            "reason": f"valeur non comparée, déclarée par la spec{at} : {tol}"},
            "divergence": divergence}


def _leading_banner_note(cell: int, py_n: int, rs_n: int) -> str:
    """The `skipped` entry of a cell whose leading banner lines were not measured."""
    n = py_n + rs_n
    return (f"c{cell}: {'ligne' if n == 1 else 'lignes'} d'environnement (versions) en tête, "
            f"non mesurée{'s' if n > 1 else ''} ({py_n} côté Python, {rs_n} côté Rust)")


# The COMPLETE outputs a failing cell carries for the repair prompt, per side: head and
# tail with the omission said, never a silent window (the findings name lines, the
# full texts show the layout to reproduce).
CONFORMANCE_FULL_CAP = 6000
# Failing cells that carry them: a trace stays sane however many cells fail.
CONFORMANCE_FULL_CELLS_MAX = 6


def bounded_full(text: str, cap: int = CONFORMANCE_FULL_CAP) -> str:
    """A text whole when it fits `cap`, else its head and tail around an explicit
    « … N caractères omis … »."""
    t = text or ""
    if len(t) <= cap:
        return t
    head = cap // 2
    return (t[:head] + f"\n… {len(t) - cap} caractères omis …\n"
            + t[len(t) - (cap - head):])


def _conformance_core(py_path: Path, rs_path: Path, cs_path: Path | None,
                      spec_body: str | None = None,
                      spec_ref: str | None = None) -> dict:
    """Measures + Rust divergences + generator skips, from three notebook paths
    (the stage-3 gate calls it on the BUILT notebook, before any commit).

    `spec_body` (optional): the lot spec's issue body. Its `## Tolerances`
    table, when present, DOWNGRADES the strict-text rule per cell -- an
    invariants row is never strictly measured, a mixed row keeps the strict
    measure only where it already matches, a durations row tolerates
    numeric-only gaps. A spec-declared side is written `absent:` with the spec
    row quoted (reported by the checker, never a failure) and named in
    `spec_absent`/`skipped` so the PR body says it. `spec_ref` (e.g. `#28072`)
    anchors the motif back to the issue.

    A mask row (`non comparée`, `forme seulement`, `écart déclaré`) works the
    other way round: the cell STAYS measured, under one pattern per piece that
    masks the value the row names and compares everything else
    (`_masked_segment`); the replaced measure is named in `spec_masked`.
    A `declared_gap` row that does not name its two forms gives its cell no
    measure at all, and a finding that names the row (ms#2304).

    Leading environment-banner lines of a cell (a version announcement, at most
    ENV_BANNER_MAX_LINES) are dropped from both sides before any of this and
    named in `skipped`; the rest of the cell is compared exactly as before
    (18/12, CoursIA#32577 c1). A divergence carries `full`: the bounded COMPLETE
    outputs of its cell (Python reference, Rust), for the repair prompt."""
    py_out = notebook_outputs(py_path)
    rs_out = notebook_outputs(rs_path)
    cs_out = notebook_outputs(cs_path) if cs_path is not None and Path(cs_path).is_file() else None
    rich = rich_output_cells(py_path)
    streams = notebook_streams(py_path)
    tolerances = parse_spec_tolerances(spec_body)
    all_rows = parse_spec_tolerance_rows(spec_body)
    for i in set(py_out) - set(rich):
        rows_i = with_library_row(py_out[i], all_rows.get(i, []))
        if rows_i:
            all_rows[i] = rows_i
    measures: list[dict] = []
    divergences: list[dict] = []
    skipped: list[str] = []
    spec_absent: list[dict] = []
    spec_masked: list[dict] = []
    cs_code = set(cs_out) if cs_out is not None else set()
    full_cells: set[int] = set()

    def emit(divergence: dict) -> None:
        """Record a divergence. The first CONFORMANCE_FULL_CELLS_MAX failing cells also
        carry their COMPLETE outputs (bounded, both sides): the repair prompt shows the
        whole reference at once (18/12, CoursIA#32522: six rounds on formatting because
        a finding only ever quoted 12 lines x 60-char windows)."""
        cell = divergence["cell"]
        if cell not in full_cells and len(full_cells) < CONFORMANCE_FULL_CELLS_MAX:
            full_cells.add(cell)
            py_full, rs_whole = py_out[cell], rs_out.get(cell) or ""
            divergence["full"] = {"python": bounded_full(py_full),
                                  "rust": bounded_full(rs_whole),
                                  "python_chars": len(py_full), "rust_chars": len(rs_whole)}
        divergences.append(divergence)

    def unreadable_gap(i: int) -> bool:
        """A cell about to be measured under a `declared_gap` row that cannot be read gets
        NO measure and one finding (ms#2304). The measure would pin whatever the port
        printed: on CoursIA#33163 c13 the copied failure passed and the spec's success
        branch was rejected. Called only where a measure would be written: a cell with
        nothing to measure pins nothing, and stays as it was (CoursIA#33899 c3 and
        #33924 c2 carry such a row over a version banner)."""
        reason = _unreadable_gap_reason(i, all_rows.get(i, []), spec_ref)
        if reason:
            skipped.append(f"c{i}_text: {reason}")
            emit({"id": f"c{i}_text", "cell": i, "text": reason})
        return bool(reason)

    for i in sorted(py_out):
        if not py_out[i].strip():
            continue
        if i in rich:
            text = _figure_text(i, streams.get(i) or "", py_out[i], rs_out.get(i) or "", cs_out)
            if text["measures"] and unreadable_gap(i):
                continue
            measures.extend(text["measures"])
            skipped.append(f"c{i}: {text['note']}")
            if text["missing"] and spec_row_kind(tolerances.get(i)) == "strict" \
                    and not all_rows.get(i):
                emit({"id": f"c{i}_figure", "cell": i, "text": (
                    "cette cellule trace une figure ET imprime du texte : "
                    + " ; ".join(f"ligne du jumeau absente ou différente « {ln[:90]} »"
                                 for ln in text["missing"][:4])
                    + (f" (et {len(text['missing']) - 4} autre(s))" if len(text["missing"]) > 4 else ""))})
            continue
        if NONDETERMINISTIC_RE.search(py_out[i]):
            skipped.append(f"c{i}: adresse mémoire dans la sortie Python, non mesurée")
            continue
        if is_env_banner(py_out[i]):
            skipped.append(f"c{i}: bannière d'environnement (versions) côté Python, non mesurée")
            continue
        if all(LIBRARY_LINE_RE.search(ln) for ln in py_out[i].splitlines() if ln.strip()):
            skipped.append(f"c{i}: journal d'une bibliothèque côté Python, non mesuré")
            continue
        # The journal of a `lake build` the port does not run (29/12: a merged page prints two of
        # them, « SUCCESS » included). A spec that declares rows for the cell keeps the last word.
        if LAKE_SUMMARY_RE.search(py_out[i]) and all(r.get("library") for r in all_rows.get(i, [])):
            skipped.append(f"c{i}: journal d'un `lake build` côté Python, que le port ne lance pas, non mesuré")
            continue
        # Leading environment-banner lines (18/12, CoursIA#32577 c1): dropped from BOTH
        # sides, the rest compared as strictly as before. A banner that is the WHOLE
        # Python output is the whole-cell banner of the rule above, in a shape
        # ENV_BANNER_RE does not read. `py_txt`/`rs_txt` are what remains; every
        # pattern is read on the FULL outputs (`py_out[i]`, `rs_full`) and skips the
        # banner itself, exactly as the repo checker will.
        rs_full = rs_out.get(i) or ""
        py_txt, py_banners, py_off = drop_leading_env_banner(py_out[i])
        rs_txt, rs_banners, rs_off = drop_leading_env_banner(rs_full)
        if bool(py_banners) != bool(rs_banners) and _declared_gap_names(
                py_out[i][:len(py_out[i]) - len(py_txt)] + rs_full[:len(rs_full) - len(rs_txt)],
                all_rows.get(i, [])):
            # Only one side opens on a banner, and the spec DECLARES a difference on the very
            # line dropped as that banner. Dropped, the row is compared with
            # nothing and refuses a port that prints exactly what it asks for (CoursIA#33923
            # c2, 23/12: three rounds, six findings, no text could satisfy the gate).
            # Nothing is dropped, and the row decides on the full outputs.
            py_txt, py_banners, py_off = py_out[i], 0, 0
            rs_txt, rs_banners, rs_off = rs_full, 0, 0
        lead = ""
        if py_banners or rs_banners:
            if not py_txt.strip():
                skipped.append(f"c{i}: bannière d'environnement (versions) côté Python, "
                               "non mesurée")
                continue
            skipped.append(_leading_banner_note(i, py_banners, rs_banners))
            lead = LEAD_BANNER_SKIP
        segs = _segments(py_txt, lead)
        if segs and unreadable_gap(i):
            continue
        row = tolerances.get(i)
        kind = spec_row_kind(row)
        decl_rows = [r for r in all_rows.get(i, [])
                     if _spec_one_row_kind(r) in _DECLARED_SIDE_KINDS]
        decl_broken: list[str] = []
        if decl_rows:
            # Fail-closed EVEN when the strict text already matches: a row
            # saying these lines are ABSENT from the Rust side refuses the
            # port that COPIED them (CoursIA#32656: the loading lines copied
            # from the twin are the very defect the spec forbids). Read on the
            # FULL outputs: the declared literals are cell lines and the
            # reconciliation patterns anchor on `\A…\Z`.
            decl_broken = (_declared_side_reasons(py_out[i], rs_full, decl_rows)
                           if rs_full else ["la cellule Rust n'imprime rien"])
        decl_at = f" ({spec_ref}, Tolerances, cellule {i})" if spec_ref else ""
        prefix_rows = [r for r in all_rows.get(i, [])
                       if _spec_one_row_kind(r) == "prefix"]
        if prefix_rows and not decl_broken and kind == "strict" and rs_full:
            # `préfixe stable … colonne … hors mesure`: the wall-clock column a
            # duration-anchor cell splits its segments on is NOT compared, the
            # prefix of each table line is. A whole-cell mask is the faithful
            # reading (the anchors stop at the very lines the row governs: when
            # Rust's clock column changes width the anchors no longer match and
            # the segment path says « les lignes-ancres manquent »). The pattern
            # skips a leading banner (`lead`) and reads the FULL outputs.
            whole = {"pattern": r"\A" + lead + r"\s*(.*?)\s*\Z", "text": py_txt.strip(),
                     "durations": 0}
            got_w = _extract(rs_full, whole["pattern"])
            if (got_w is not None and got_w != whole["text"]
                    and _extract(py_out[i], whole["pattern"]) == whole["text"]):
                wm = _masked_segment(f"c{i}_text", i, whole, got_w, rs_full, py_out[i],
                                     prefix_rows, spec_ref, cs_out, cs_code)
                if wm is not None and wm["masked"] is not None:
                    measures.extend(wm["measures"])
                    if wm["divergence"] is not None:
                        emit(wm["divergence"])
                    spec_masked.append(wm["masked"])
                    skipped.append(f"c{i}_text: {wm['masked']['reason']} -- "
                                   f"{len(wm['measures'])} morceaux mesurés")
                    continue
                if wm is not None and wm["divergence"] is not None:
                    # The prefix row does not apply: named, nothing masked.
                    emit(wm["divergence"])
                    continue
        for k, seg in enumerate(segs):
            mid = f"c{i}_text" if len(segs) == 1 else f"c{i}_seg{k + 1}"
            desc = (f"Sortie de la cellule {i}, texte identique au jumeau Python"
                    + (f" (segment {k + 1}/{len(segs)} ; durées murales en présence "
                       "seule, valeurs jamais comparées)" if seg["durations"] else ""))
            if _extract(py_out[i], seg["pattern"]) != seg["text"]:
                # The reference side cannot read its own pattern: a generator
                # limit (an output shape it does not model), never a measure.
                skipped.append(f"{mid}: motif non relu côté Python, mesure non écrite")
                continue
            sides: dict = {"python": {"cell": i, "pattern": seg["pattern"], "transform": "text"},
                           "rust": {"cell": i, "pattern": seg["pattern"], "transform": "text"}}
            got = _extract(rs_full, seg["pattern"]) if rs_full else None
            strict_ok = got == seg["text"]
            absent_reason: str | None = None
            if kind == "invariants":
                absent_reason = _spec_absent_reason(kind, i, row, spec_ref)
            elif kind == "mixed" and not strict_ok:
                absent_reason = _spec_absent_reason(kind, i, row, spec_ref)
            elif (kind == "duration" and not strict_ok and got is not None
                  and _durations_only_diff(seg["text"], got)):
                absent_reason = _spec_absent_reason(kind, i, row, spec_ref)
            masked = None
            mask_rows = [r for r in all_rows.get(i, []) if _spec_one_row_kind(r) in _MASK_KINDS]
            if (not strict_ok and got is not None and absent_reason is None
                    and mask_rows and not decl_broken):
                masked = _masked_segment(mid, i, seg, got, rs_full, py_out[i], mask_rows,
                                         spec_ref, cs_out, cs_code)
                if masked is None and _declared_gap_holds(seg["text"], got, mask_rows):
                    # The two declared forms are the whole segment: no text is left for a
                    # masked measure, and the strict one can never pass.
                    absent_reason = _spec_absent_reason("declared_gap", i, mask_rows[0], spec_ref)
            if masked is not None and masked["masked"] is not None:
                # The mask holds and every piece is written: the cell stays
                # measured, only the named value is never compared.
                measures.extend(masked["measures"])
                if masked["divergence"] is not None:
                    emit(masked["divergence"])
                spec_masked.append(masked["masked"])
                skipped.append(f"{mid}: {masked['masked']['reason']} -- "
                               f"{len(masked['measures'])} morceaux mesurés")
                continue
            if decl_broken:
                # A declared row that does NOT hold masks nothing and names
                # its reason beside the strict divergence.
                emit({"id": mid, "cell": i, "text": (
                    f"ligne de tolérance non applicable{decl_at} : "
                    f"{' ; '.join(decl_broken)} -- la cellule reste comparée "
                    f"strictement ; premier écart : "
                    f"{_first_diff(py_out[i], rs_full or '')}")})
            elif masked is not None and masked["divergence"] is not None:
                emit(masked["divergence"])
            elif (not strict_ok and got is not None and absent_reason is None
                  and decl_rows and not mask_rows):
                # `absent_rust` / `rust_only` lines: sequence reconciliation,
                # fail-closed (only when the cell is ONE segment -- the anchors
                # of a multi-segment cell are not lines to reconcile).
                if len(segs) == 1:
                    rec = _reconcile_declared(i, mid, py_out[i], rs_full, decl_rows,
                                              spec_ref)
                    if rec.get("masked") is not None:
                        measures.extend(rec["measures"])
                        spec_masked.append(rec["masked"])
                        skipped.append(rec["note"])
                        continue
                    emit(rec["divergence"])
                else:
                    emit({"id": mid, "cell": i, "text": (
                        f"lignes déclarées par la spec{decl_at} : réconciliation non "
                        "appliquée sur une cellule à plusieurs segments (ancres de "
                        f"durée) -- la cellule reste comparée strictement ; premier "
                        f"écart : {_first_diff(seg['text'], got)}")})
            elif absent_reason is not None:
                # Fail-closed stays readable: the spec's own contract replaces
                # the strict measure, the motif quotes the row, the checker
                # reports the absent side without failing on it.
                sides["rust"] = {"absent": absent_reason}
                desc += " ; côté Rust déclaré absent (contrat de la spec)"
                skipped.append(f"{mid}: côté Rust déclaré absent -- {absent_reason}")
                spec_absent.append({"id": mid, "cell": i, "reason": absent_reason})
            elif not strict_ok:
                soft = None
                if len(segs) == 1 and got is not None and rs_full:
                    # The port prints the Python twin's result lines around
                    # noise: the strict measure gives way to a sequence
                    # measure (and one exact measure per respelled number).
                    # Anything else -- a missing, an extra or a different
                    # line -- stays a divergence, and says every one of them.
                    soft = _normalized_measures(i, mid, py_txt, rs_txt, lead=lead)
                    if soft is not None and lead and not _organ_reads_same(
                            soft["measures"], py_out[i], rs_full):
                        soft = None        # the checker reads the FULL outputs
                if soft is not None:
                    measures.extend(soft["measures"])
                    skipped.append(soft["note"])
                    continue
                text = ("la cellule Rust n'imprime rien" if not rs_full
                        else "la cellule Rust n'imprime rien hors la (les) ligne(s) "
                             "d'environnement en tête" if not rs_txt.strip()
                        else "les lignes-ancres de durée du segment Python manquent"
                        if got is None else _diff_lines(seg["text"], got, offset_py=py_off,
                                                        offset_rs=rs_off))
                held = [r for r in all_rows.get(i, [])
                        if _spec_one_row_kind(r) in ("invariants", "mixed")]
                if held:
                    # `spec_rows_kind` kept the cell strict: an exact row of the
                    # same cell holds these rows to strict too. Named, with the
                    # way out -- a tolerated quantity is WRITTEN as a mask.
                    where = f" ({spec_ref}, Tolerances, cellule {i})" if spec_ref else ""
                    quoted = " ; ".join("« " + " ".join(str(
                        r.get("tolerance") or r.get("compare") or "").split())[:90] + " »"
                        for r in held)
                    text += (f" ; tenues pour strictes{where}, une ligne exacte de la même"
                             f" cellule : {quoted} -- une grandeur tolérée à côté de compteurs"
                             " exacts s'écrit « non comparée », « forme seulement » ou"
                             " « écart déclaré »")
                emit({"id": mid, "cell": i, "text": text})
            if cs_out is not None:
                cs_txt = cs_out.get(i)
                cs_got = _extract(cs_txt, seg["pattern"]) if cs_txt else None
                if cs_got == seg["text"]:
                    sides["csharp"] = {"cell": i, "pattern": seg["pattern"], "transform": "text"}
                else:
                    gap = _csharp_gap(i, cs_txt, cs_got, seg["text"], cs_code)
                    sides["csharp"] = {"absent": (
                        f"{gap} : côté déclaré absent, mesuré à la génération ; "
                        "la comparaison stricte porte sur Python et Rust.")}
            measures.append({"id": mid, "description": desc, "tolerance": 0,
                             "reference": "python", "sides": sides})
        if cs_out is not None and rs_full and cs_out.get(i):
            py_l, rs_l, cs_l = (_label_lines(py_txt), _label_lines(rs_txt),
                                _label_lines(cs_out[i]))
            for label, value in py_l.items():
                if rs_l.get(label) != value or cs_l.get(label) != value:
                    continue
                # The whole pattern sits in the multiline group: a bare `$`
                # outside it means end-of-cell under the checker's DOTALL
                # search, so only a cell's LAST line would ever match.
                pat = r"(?m:^" + re.escape(label) + r"[ \t]+([^\n]*?)[ \t]*\r?$)"
                # Self-check with the checker's own extraction on all three
                # sides, on the FULL outputs (the organ's own reading: a banner
                # line of the same label would be read first): a measure the
                # organ cannot read is never written.
                if any(_extract(t, pat) != value for t in (py_out[i], rs_full, cs_out[i])):
                    continue
                lid = f"c{i}_{_ascii_slug(label)[:40] or 'ligne'}"
                if any(m["id"] == lid for m in measures):
                    continue
                measures.append({
                    "id": lid,
                    "description": f"« {label} » de la cellule {i}, même valeur sur les trois côtés",
                    "tolerance": 0, "reference": "python",
                    "sides": {s: {"cell": i, "pattern": pat, "transform": "text"}
                              for s in ("python", "csharp", "rust")}})
    # Cells where a Rust output was actually read against the twin's: a skipped cell (no
    # Python output, a banner, a side the spec declares absent) is not one of them.
    compared = {m["sides"]["rust"]["cell"] for m in measures
                if "cell" in (m["sides"].get("rust") or {})}
    compared |= {d["cell"] for d in divergences}
    # The registry holds RAW indices. A side that opens on a front-matter cell is one
    # further than the numbering used above (22/12, CoursIA#33150: the Python twins).
    shift = {side: _FRONT.front_matter_count(json.loads(Path(p).read_text(encoding="utf-8")))
             for side, p in (("python", py_path), ("rust", rs_path),
                             ("csharp", cs_path if cs_out is not None else None)) if p}
    for m in measures:
        for side, spec in m["sides"].items():
            if "cell" in spec and shift.get(side):
                m["sides"][side] = {**spec, "cell": spec["cell"] + shift[side]}
    return {"measures": measures, "divergences": divergences, "skipped": skipped,
            "spec_absent": spec_absent, "spec_masked": spec_masked,
            "compared": len(compared), "has_csharp": cs_out is not None,
            "shift": {side: n for side, n in shift.items() if n}}


def conformance_reading(py_path: Path, rs_path: Path, spec_body: str | None = None,
                        spec_ref: str | None = None) -> dict:
    """`divergences` (see `conformance_divergences`) and `compared`: in how many cells a
    Rust output was read against the twin's. Zero compared cells and zero divergences is
    an absence of measure, not an agreement (review of ms#2349, 22/12)."""
    core = _conformance_core(py_path, rs_path, None, spec_body=spec_body, spec_ref=spec_ref)
    return {"divergences": core["divergences"], "compared": core["compared"]}


def conformance_divergences(py_path: Path, rs_path: Path,
                            spec_body: str | None = None,
                            spec_ref: str | None = None) -> list[dict]:
    """Rust cells whose output differs from the Python twin's same-index cell,
    as the registry entry written at delivery would measure them. Stage-3 gate
    input: a divergence found here is repaired BEFORE the PR, not by review.
    `spec_body` (a lot spec's `## Tolerances` table) keeps its declared
    contracts out of the divergences -- a stochastic port is judged by its
    spec, not by text it can never reproduce."""
    return _conformance_core(py_path, rs_path, None, spec_body=spec_body,
                             spec_ref=spec_ref)["divergences"]


def build_conformance_entry(worktree: Path, nb_rel: str, source_rel: str,
                            spec_body: str | None = None,
                            spec_ref: str | None = None) -> dict:
    """The `rust_conformance.d` entry of an nb_coder Rust port, from the
    COMMITTED outputs of the port and its twins (CoursIA c0018, 21/11: the
    lot-1 specs require it at delivery and every PR without it came back).

    Correspondence by cell INDEX: an nb_coder port keeps its Python twin's
    cell structure (the twin-parity seal checks it), and the lot specs compare
    "sortie Python cellule N" to Rust cell N. One measure per code cell the
    Python twin prints something in, strict text equality (tolerance 0);
    duration lines split the cell into segments and are matched by presence
    only. The entry is written whether or not the sides agree: a divergence is
    the checker's finding, never smoothed here (fail-closed). The C# side is
    compared where its aligned cell prints the same text, else DECLARED absent
    with the measured gap; lines `label : value` identical on all three sides
    add three-sided measures anchored on the label.

    `spec_body`: the lot spec's issue body. Its `## Tolerances` table (a
    stochastic contract, CoursIA#28072) declares some cells judged by
    invariants or with durations in presence only -- those Rust sides are
    written `absent:` quoting the spec row instead of the strict measure, and
    named in `spec_absent` (the checker reports an absent side, it never fails
    on one)."""
    worktree = Path(worktree)
    nb_rel = nb_rel.replace("\\", "/")
    source_rel = source_rel.replace("\\", "/")
    base, _ = split_port_name(nb_rel)
    cs_rel = (Path(nb_rel).parent / f"{base}-CSharp.ipynb").as_posix()
    cs_is_source = Path(source_rel) == Path(cs_rel)
    core = _conformance_core(worktree / source_rel, worktree / nb_rel,
                             worktree / cs_rel if (worktree / cs_rel).is_file() else None,
                             spec_body=spec_body, spec_ref=spec_ref)
    measures = core["measures"]
    family = Path(nb_rel).parent.as_posix().replace("MyIA.AI.Notebooks/", "", 1)
    if cs_is_source:
        # The SOURCE of this port IS the C# twin (no Python twin in the series): the
        # generator read that notebook as its `python` side, so the entry named the SAME
        # file twice -- `python:` and `csharp:`. check_twin_execution_heritage takes every
        # notebook a family declares, so it compared the C# notebook with itself and
        # reported its own executed blocks as inherited (CoursIA#35281, 29/12: red gate on
        # a PR that only had to ship a Rust port). The notebook is named once, under
        # `csharp`, and every measure is anchored on it.
        measures = [_csharp_source_measure(m) for m in measures]
        entry = {"name": base, "family": family, "csharp": cs_rel}
    else:
        entry = {"name": base, "family": family, "python": source_rel}
        if core["has_csharp"]:
            entry["csharp"] = cs_rel
    entry["rust"] = nb_rel
    entry["measures"] = measures
    # The core read the source notebook under both names: the shift map speaks of a
    # `python` side this family does not carry, and a C#-source measure is two-sided.
    three = 0 if cs_is_source else sum(
        1 for m in measures if "cell" in (m["sides"].get("csharp") or {}))
    shift = {k: v for k, v in core["shift"].items() if not (cs_is_source and k == "python")}
    wording = _csharp_source_wording if cs_is_source else (lambda s: s)
    return {"file": conformance_file(nb_rel).as_posix(), "entry": entry,
            "measures": len(measures), "three_sided": three,
            "csharp": cs_rel if core["has_csharp"] else None,
            "csharp_source": cs_is_source,
            "divergences": _csharp_source_notes(core["divergences"], wording),
            "skipped": [wording(s) for s in core["skipped"]],
            "spec_absent": _csharp_source_notes(core["spec_absent"], wording),
            "spec_masked": _csharp_source_notes(core["spec_masked"], wording),
            "shift": shift,
            "spec_hash": None if spec_body is None else _spec_fingerprint(spec_body)}


def _csharp_source_wording(text: str) -> str:
    """The Python-side wording of the generated notes, read on the C# twin: a family whose
    source is the C# notebook has no Python side to name."""
    return (text.replace("côté Python", "côté C#").replace("jumeau Python", "jumeau C#")
                .replace("Côté Python", "Côté C#").replace("Jumeau Python", "Jumeau C#"))


def _csharp_source_measure(m: dict) -> dict:
    """Re-anchor one measure on the C# twin when that notebook is the source: the `python`
    side of `_conformance_core` and its `csharp` side are the same file, so only `csharp`
    stays (reference and side), and the note speaks of the C# twin."""
    out = json.loads(json.dumps(m, ensure_ascii=False))
    sides = out.get("sides") or {}
    if "csharp" in sides:
        sides.pop("python", None)
    elif "python" in sides:
        sides["csharp"] = sides.pop("python")
    if out.get("reference") == "python":
        out["reference"] = "csharp"
    if isinstance(out.get("description"), str):
        out["description"] = _csharp_source_wording(out["description"])
    return out


def _csharp_source_notes(notes: list, wording) -> list:
    """Every note of the built record (divergences, spec rows) with the source-side wording
    applied to its text fields; the structure of each note is kept as emitted."""
    out = []
    for n in notes:
        if isinstance(n, dict):
            out.append({k: (wording(v) if isinstance(v, str) and k != "id" else v) for k, v in n.items()})
        elif isinstance(n, str):
            out.append(wording(n))
        else:
            out.append(n)
    return out


SPEC_RECORD_RE = re.compile(
    r"^# Empreinte des lignes de tolérance lues à la génération : ([0-9a-f]{16})$", re.M)


def _spec_fingerprint(spec_body: str) -> str:
    """Of the `## Tolerances` rows, the only part of the spec an entry is generated from: a
    lot body edited elsewhere (a progress list, a comment appended) leaves it unchanged.
    An entry records it in a header comment, so that a revision can tell that the rows were
    edited since (ms#2304)."""
    rows = json.dumps(parse_spec_tolerance_rows(spec_body), sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(rows.encode("utf-8")).hexdigest()[:16]


def _yq(s) -> str:
    """YAML scalar: a JSON string is a valid YAML double-quoted scalar."""
    return json.dumps(s, ensure_ascii=False) if isinstance(s, str) else json.dumps(s)


def render_conformance_yaml(built: dict) -> str:
    """Stdlib YAML of one registry entry (the module stays import-free; the
    tests load it back with PyYAML)."""
    e = built["entry"]
    # When the C# notebook IS the source of the port (no Python twin in the series), the
    # header names that twin instead of a Python side the family does not carry.
    src = "C#" if built.get("csharp_source") else "Python"
    head = [
        f"# Conformité différentielle de {e['name']} (portage Rust nb_coder).",
        "#",
        "# Écrite à la livraison par nb_coder_integrate depuis les sorties COMMITÉES",
        "# des carnets : correspondance par index de cellule (le portage garde la",
        f"# structure de cellules du jumeau {src}, scellée par twin-parity), une",
        f"# mesure par cellule qui imprime côté {src}, égalité stricte du texte ;",
        "# les lignes de durée murale sont des ancres en présence seule. Le côté",
        "# C# est comparé où sa cellule alignée imprime le même texte, sinon",
        "# déclaré absent avec l'écart mesuré. À corriger À LA MAIN si une",
        "# divergence est un écart d'API documenté : une entrée corrigée à la main",
        "# n'est jamais réécrite par l'outil (celle qu'il a écrite sur la branche",
        "# d'une PR suit les révisions du carnet).",
    ]
    names = {"python": "Python", "rust": "Rust", "csharp": "C#"}
    if built.get("spec_hash"):
        head += ["#", "# Empreinte des lignes de tolérance lues à la génération : "
                      f"{built['spec_hash']}"]
    for side, n in (built.get("shift") or {}).items():
        head += ["#", f"# Le carnet {names[side]} s'ouvre sur {n} cellule(s) `raw` de vignette : son `cell:`",
                 f"# est l'index brut, soit le numéro de cellule plus {n}. Les identifiants, les",
                 "# descriptions et les notes ci-dessous numérotent les cellules sans elle."]
    # The cells the generator chose NOT to measure, with the measured reason
    # (CoursIA#27818 review, 22/11: a PR comment said « motif écrit dans
    # l'entrée » and the entry carried none -- the generator knew it and
    # dropped it). Comments, not keys: the registry schema has no field for a
    # cell that is not a measure, and the repo's hand-written entries already
    # carry such motives as header comments (gametheory-04h-routing-poa).
    # A cell with a masked value IS measured: it is said once, under the values, with its
    # number of pieces (CoursIA#32833 review, 22/12: three cells written in both lists).
    spec_masked = built.get("spec_masked") or []
    said = {str(m.get("id")): "" for m in spec_masked}
    skipped = []
    for s in (" ".join(str(s).split()) for s in built.get("skipped") or []):
        mid, _, why = s.partition(": ")
        if mid in said:
            said[mid] = why
        else:
            skipped.append(s)
    if skipped:
        head += ["#", "# Cellules non mesurées (motif relevé à la génération) :"]
        head += [f"#   - {s}" for s in skipped]
    if spec_masked:
        head += ["#", "# Valeurs non comparées (lignes de tolérance de la spec, appliquées",
                 "# comme un MASQUE : la mesure reste écrite, un morceau par jeton, la valeur",
                 "# nommée seule est masquée) :"]
        head += [f"#   - {m.get('id')} : "
                 f"{said[str(m.get('id'))] or ' '.join(str(m.get('reason') or '').split())}"
                 for m in spec_masked]
    lines = head + [f"- name: {_yq(e['name'])}", f"  family: {_yq(e['family'])}"]
    if e.get("python"):
        lines.append(f"  python: {e['python']}")
    if e.get("csharp"):
        lines.append(f"  csharp: {e['csharp']}")
    lines += [f"  rust: {e['rust']}", "  measures:"]
    for m in e["measures"]:
        lines += [f"    - id: {m['id']}", f"      description: {_yq(m['description'])}",
                  f"      tolerance: {m['tolerance']}", f"      reference: {m['reference']}"]
        if m.get("case_insensitive"):
            lines.append("      case_insensitive: true")
        lines.append("      sides:")
        for side in ("python", "rust", "csharp"):
            spec = m["sides"].get(side)
            if spec is None:
                continue
            lines.append(f"        {side}:")
            if "absent" in spec:
                lines.append(f"          absent: {_yq(spec['absent'])}")
            else:
                lines += [f"          cell: {spec['cell']}",
                          f"          pattern: {_yq(spec['pattern'])}",
                          f"          transform: {spec['transform']}"]
    return "\n".join(lines) + "\n"


def _entry_data(text: str) -> list[str]:
    """The lines of a registry entry that are not its header comments."""
    return [ln.rstrip() for ln in text.splitlines() if ln.strip() and not ln.startswith("#")]


def _entry_is_the_harness_s(worktree: Path, rel: str) -> bool:
    """Did this branch create the entry, with no other hand on it since? True only when the
    file is absent where the branch left `origin/main`, clean in the worktree, and every
    commit that touched it carries the harness's own author. Anything git cannot answer
    keeps the entry."""
    rc, base = _git(worktree, "merge-base", "HEAD", "origin/main")
    base = base.strip()
    if rc != 0 or not base:
        return False
    rc_ls, on_base = _git(worktree, "ls-tree", base, "--", rel)
    rc_st, dirty = _git(worktree, "status", "--porcelain", "--", rel)
    rc_log, authors = _git(worktree, "log", "--format=%an", f"{base}..HEAD", "--", rel)
    return (rc_ls == rc_st == rc_log == 0 and not on_base.strip() and not dirty.strip()
            and set(authors.split("\n")) == {HARNESS_AUTHOR})


def plan_conformance(worktree: Path, nb_rel: str, source_rel: str,
                     spec_body: str | None = None,
                     spec_ref: str | None = None) -> dict:
    """Plan the registry entry of a Rust port: todo when the file is missing.
    An entry somebody else wrote or corrected (an API gap declared by hand) is NEVER
    rewritten: it must survive a re-run (idempotence + authorship). The entry this branch's
    own delivery wrote follows the notebook: a revision that changes what a cell prints left
    the first delivery's measures behind, and the guard then refused the push on a line the
    review had asked to remove (22/12, CoursIA#33630 cell 2, #33651 cell 1) or the entry
    went on without the measures of the new outputs (#33648).
    `spec_body`/`spec_ref` thread the lot spec's `## Tolerances` contract into
    the generated entry (see `build_conformance_entry`). An entry that is kept
    while those rows changed since it was generated is flagged `stale_vs_spec`
    (ms#2304); an entry that records no fingerprint cannot be judged."""
    if not is_rust_port(nb_rel):
        return {"todo": False, "why": "not a Rust port"}
    worktree = Path(worktree)
    rel = conformance_file(nb_rel)
    present = (worktree / rel).is_file()
    if present and not _entry_is_the_harness_s(worktree, rel.as_posix()):
        record = SPEC_RECORD_RE.search(
            (worktree / rel).read_text(encoding="utf-8", errors="replace"))
        if record and spec_body is not None and record[1] != _spec_fingerprint(spec_body):
            return {"todo": False, "file": rel.as_posix(), "stale_vs_spec": True,
                    "why": "registry entry stale vs spec (lignes de tolérance modifiées "
                           "depuis la génération de l'entrée, que l'outil ne réécrit pas)"}
        return {"todo": False, "file": rel.as_posix(), "why": "entry already present"}
    if not (worktree / RUST_CONFORMANCE_DIR).is_dir():
        return {"todo": False, "why": f"no {RUST_CONFORMANCE_DIR.as_posix()} in the repo"}
    built = build_conformance_entry(worktree, nb_rel, source_rel,
                                    spec_body=spec_body, spec_ref=spec_ref)
    text = render_conformance_yaml(built)
    if present and _entry_data(text) == _entry_data(
            (worktree / rel).read_text(encoding="utf-8", errors="replace")):
        return {"todo": False, "file": rel.as_posix(), "why": "entry already present"}
    return {"todo": True, "path": str(worktree / rel), "text": text,
            **({"regenerated": True} if present else {}),
            **{k: v for k, v in built.items() if k != "entry"}}


def apply_conformance(plan: dict) -> bool:
    if not plan.get("todo"):
        return False
    Path(plan["path"]).write_text(plan["text"], encoding="utf-8", newline="\n")
    return True


# ------------------------------------------------------------------ warm-up (22/12)

# Stage 5 took 7 to 22 minutes per grain (18 deliveries, 21-22/12) and nine drivers out of
# fourteen sat in it: the repo's organs open the whole twin registry (8 471 YAML files) and
# every notebook (3 870 files, 1 GB) one after the other, in a worktree nobody has read yet.
# Measured on the seat: 11.7 ms per file at the first open, 0.56 ms per file when 32 threads
# open them, 0.08 ms at the second open. The six checks of a delivery took 73 s once the
# files had been read, 45 s when the checks ran side by side. This pass only reads: nothing
# of the worktree changes.
WARM_ROOTS = ("scripts", "MyIA.AI.Notebooks", "translations")
WARM_SUFFIXES = (".yaml", ".yml", ".ipynb", ".md", ".csv", ".py", ".json")
WARM_THREADS = 32


def _read_through(path: str) -> int:
    try:
        with open(path, "rb") as fh:
            while fh.read(1 << 20):
                pass
    except OSError:
        return 0
    return 1


def warm_worktree(worktree: Path) -> dict:
    """Open, in parallel, every file the repo's organs are about to open one by one.

    An optimisation, never a condition: what cannot be read is skipped, and a caller goes on
    whatever this returns. Not to be run beside a `git checkout` of the same worktree (on
    Windows an open file cannot be replaced): the callers wait for it."""
    t0 = time.monotonic()
    files = [os.path.join(base, name) for root in WARM_ROOTS
             for base, _, names in os.walk(Path(worktree) / root)
             for name in names if name.endswith(WARM_SUFFIXES)]
    with ThreadPoolExecutor(max_workers=WARM_THREADS) as pool:
        read = sum(pool.map(_read_through, files, chunksize=8))
    return {"files": read, "elapsed_s": round(time.monotonic() - t0, 1)}


# ------------------------------------------------------------------ guards

def _carries(path: Path, flag: str) -> bool:
    """True when the script `path` is in the tree and its text names `flag` (a mode an older
    checkout of the consumed repository does not have is not replayed there)."""
    try:
        return flag in Path(path).read_text(encoding="utf-8", errors="replace")
    except OSError:
        return False


def replay_guards(worktree: Path, notebook: str | None = None) -> list[dict]:
    """Replay the guards with the exact commands the lot-1 review
    comments published. Read-only against git; run AFTER the integration
    commits so `--diff-base origin/main` sees them. A Rust port with a
    registry entry also replays the differential conformance organ on it
    (`--entry <slug>.yaml`: fail-closed when the entry does not exist).

    Side by side since 22/12: each one is a process of its own that only reads, and the
    longest (the nav chain, 40 s on a warm worktree) sets the wait instead of the sum. The
    rows keep the order of the list."""
    guards = list(GUARDS)
    if notebook and is_rust_port(notebook) and (Path(worktree) / conformance_file(notebook)).is_file():
        guards.append(("rust-conformance",
                       [CONFORMANCE_CHECKER, "--entry", conformance_file(notebook).name]))
    # The CI's per-pair audit of the registry, with its command: it is the only check that
    # refuses an entry added without its engines (#34219), `--check --pair` does not see them
    # (PR CoursIA#35034, 27/12). Only where the repository carries the mode.
    if _carries(Path(worktree) / TWIN_PARITY_CHECK, "--per-pair"):
        guards.append(("twin-parity-audit",
                       [TWIN_PARITY_CHECK, "--check", "--per-pair", "--base", "origin/main"]))

    def _replay(item: tuple) -> dict:
        name, cmd = item
        t0 = time.monotonic()
        row = {"guard": name, "cmd": " ".join(["python", *cmd])}
        try:
            proc = run_guard_bounded(cmd, cwd=worktree, timeout=GUARD_TIMEOUT_S,
                                     grace=GUARD_KILL_GRACE_S)
        except OSError as e:                      # sys.executable unusable: recorded, not fatal
            return row | {"rc": None, "timed_out": False,
                          "tail": f"{type(e).__name__}: {e}"[:GUARD_TAIL_CAP]}
        tail = (proc.stdout or "")[-GUARD_TAIL_CAP:]
        timed_out = bool(getattr(proc, "timed_out", False))
        if timed_out:
            tail = _tail_with_prefix(_timed_out_note(proc, GUARD_TIMEOUT_S), proc.stdout or "")
        return row | {"rc": proc.returncode, "tail": tail, "timed_out": timed_out,
                      "elapsed_s": round(time.monotonic() - t0, 1)}

    with ThreadPoolExecutor(max_workers=max(1, len(guards))) as pool:
        return list(pool.map(_replay, guards))


def red_guards(guards: list[dict] | None) -> list[str]:
    """Names of the replayed guards that MEASURED red (an integer rc other than
    0). A guard that could not run (rc None: timeout, organ missing) says
    nothing: it is unmeasured, never red."""
    return [g["guard"] for g in guards or []
            if isinstance(g.get("rc"), int) and g["rc"] != 0]


# ------------------------------------------------------------------ stable id

# The stable-id organ belongs to the CONSUMED repository: it mints
# `metadata.coursia.id` at text level, with the file's own indentation and
# line endings. Loaded by path from the worktree, never imported here -- a
# repository without it mints nothing.
NB_IDS_ORGAN = Path("scripts/notebook_tools/notebook_ids.py")


def _ids_organ(worktree: Path):
    """The repo's stable-id organ, or None where the repo does not carry it."""
    path = worktree / NB_IDS_ORGAN
    if not path.is_file():
        return None
    spec = importlib.util.spec_from_file_location("nb_ids_organ", path)
    organ = importlib.util.module_from_spec(spec)
    # no .pyc in the consumed repository: this pass leaves nothing of its own
    # on a PR branch.
    bytecode = sys.dont_write_bytecode
    sys.dont_write_bytecode = True
    try:
        spec.loader.exec_module(organ)
    finally:
        sys.dont_write_bytecode = bytecode
    return organ


def _id_worn(worktree: Path, ident: str, organ) -> bool:
    """Another notebook of this worktree already carries `ident`. One git grep
    over the tree (0.5 s for the 1 184 ids of CoursIA, measured 15/12) rather
    than the organ's own `load_ids` walk (68 s on the same tree); that walk
    remains the answer where git cannot read the tree."""
    rc, _ = _git(worktree, "grep", "-I", "-q", "-F", f'"id": "{ident}"',
                 "--", f"{organ.NOTEBOOKS_ROOT}/*.ipynb")
    if rc in (0, 1):
        return rc == 0
    return ident in {v for v in organ.load_ids(worktree).values() if v}


def mint_stable_id(worktree: Path, notebook: str, apply: bool = True) -> dict:
    """Give a PR-added notebook the stable id the repo's gate demands
    (CoursIA#30906: every notebook a PR adds carries `metadata.coursia.id`;
    the twins nb_coder builds carry kernelspec+language_info only).

    To be written LAST on the notebook: the organ inserts at text level, and
    a later `apply_nb` would re-serialise around it. No-op, said in `why`,
    when the organ is absent, the id is already there, or the notebook is not
    added by this branch (the gate judges additions only: a notebook already
    on origin/main receives its id from the repo's minting batch)."""
    worktree = Path(worktree)
    notebook = notebook.replace("\\", "/")
    organ = _ids_organ(worktree)
    if organ is None:
        return {"todo": False, "why": "organ absent"}
    if organ.read_id(worktree / notebook) is not None:
        return {"todo": False, "why": "id already carried"}
    rc, on_main = _git(worktree, "ls-tree", "origin/main", "--", notebook)
    if rc == 0 and on_main:
        return {"todo": False, "why": "notebook already on origin/main"}
    if not apply:
        return {"todo": True}
    ident = organ.generate_id(set())
    while _id_worn(worktree, ident, organ):
        ident = organ.generate_id(set())
    organ.mint_into_file(worktree / notebook, ident)
    return {"todo": True, "id": ident}


# ------------------------------------------------------------------ integrate

def integrate(worktree: Path, notebook: str, source_nb: str,
              spec_body: str | None = None, spec_ref: str | None = None) -> dict:
    """Apply the file edits (README row, inbound nav link, back link,
    conformance entry, stable id). Returns the plan for each plus the touched
    repo-relative files. Idempotent: on an already-integrated branch every
    plan reports todo=False and nothing moves.
    The twin links are navigation edges (`marked`) unless the organ reports the
    series as not judged (`nav_form`, read BEFORE any write).
    `spec_body`/`spec_ref` thread the lot spec's `## Tolerances` contract into
    the conformance entry (declared-absent Rust sides instead of strict
    measures the spec itself does not ask for)."""
    worktree = Path(worktree)
    notebook = notebook.replace("\\", "/")
    source_nb = source_nb.replace("\\", "/")
    twin = worktree / source_nb
    if not twin.is_file():
        return {"error": f"source notebook not found: {source_nb}"}
    nav_form = twin_link_form(worktree, source_nb, notebook)
    nav = plan_nav_link(twin, notebook, hot_cell_ids(worktree, source_nb),
                        marked=nav_form["form"] == "marked")
    apply_nav_link(nav)
    back = plan_back_link(worktree, notebook, source_nb,
                          marked=nav_form["form"] == "marked")
    apply_nav_link(back)
    readme = plan_readme_row(worktree, notebook, source_nb)
    apply_readme_row(readme)
    conf = plan_conformance(worktree, notebook, source_nb,
                            spec_body=spec_body, spec_ref=spec_ref)
    apply_conformance(conf)
    sid = mint_stable_id(worktree, notebook)
    touched = ([source_nb] if nav.get("todo") else []) + \
              ([notebook] if back.get("todo") or sid["todo"] else []) + \
              ([readme["file"]] if readme.get("todo") else []) + \
              ([conf["file"]] if conf.get("todo") else [])
    return {"notebook": notebook, "source_nb": source_nb,
            "nav_form": nav_form,
            "nav": {k: v for k, v in nav.items() if not k.startswith("_")},
            "back": {k: v for k, v in back.items() if not k.startswith("_")},
            "readme": {k: v for k, v in readme.items() if k != "path"},
            "conformance": _conformance_summary(conf),
            "stable_id": sid,
            "pair": find_twin_pair(worktree, source_nb),
            "touched": touched}


def integration_commit_message(result: dict, lane: str) -> str:
    """Name only what `integrate` actually wrote. A retrofit that adds just the
    conformance entry to an already-integrated PR must not claim a README row
    and a nav edge: a reviewer reads the commit list to know what moved."""
    stem = Path(result["notebook"]).stem
    touched = set(result.get("touched") or [])
    parts, why = [], []
    if result.get("readme", {}).get("todo") and result["readme"].get("file") in touched:
        parts.append("ligne README")
        why.append("ligne README exigée par readme-notebook-coverage")
    if result.get("source_nb") in touched:
        if (result.get("nav_form") or {}).get("form") == "marker-free":
            parts.append("lien de jumeau")
            why.append("lien de jumeau sans marqueur de navigation : la série n'a pas "
                       "encore d'arête interne (not_judged/no_internal_nav_edge), un "
                       "lien marqué la ferait juger et ses autres carnets orphelins "
                       "(le jumeau Python ne change qu'en markdown)")
        else:
            parts.append("arête nav")
            why.append("arête entrante exigée par check-nav-chain (le jumeau Python ne "
                       "change qu'en markdown : barre/section Navigation)")
    if result.get("back", {}).get("todo") and result.get("notebook") in touched:
        parts.append("lien retour")
        why.append("lien du nouveau carnet vers son jumeau d'origine (la barre "
                   "recopiée du jumeau ne peut pas le nommer ; markdown seul)")
    sid = result.get("stable_id") or {}
    if sid.get("todo") and result.get("notebook") in touched:
        parts.append("identifiant stable")
        why.append(f"identifiant `{sid.get('id', '?')}` exigé par Notebook-ids gate")
    conf = result.get("conformance") or {}
    if conf.get("file") in touched:
        parts.append("entrée rust_conformance")
        why.append(f"entrée `{Path(conf['file']).name}` ({conf.get('measures', '?')} "
                   "mesure(s)) lue par check_rust_conformance.py")
    title = " + ".join(parts) or "intégration"
    return (f"Chore(integration): {title} pour {stem}\n\n"
            + "".join(f"- {w}\n" for w in why) + "\n"
            f"Lane: {lane}\n"
            "Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>\n")


def _conformance_summary(plan: dict) -> dict:
    out = {k: v for k, v in plan.items() if k not in ("path", "text", "entry")}
    # The complete outputs serve the stage-3 repair prompt (the gate record carries
    # them); an integration record keeps the findings alone.
    if isinstance(out.get("divergences"), list):
        out["divergences"] = [{k: v for k, v in d.items() if k != "full"}
                              for d in out["divergences"] if isinstance(d, dict)]
    return out


def plan_only(worktree: Path, notebook: str, source_nb: str,
              spec_body: str | None = None, spec_ref: str | None = None) -> dict:
    """--check-only: the same plans, zero writes."""
    worktree = Path(worktree)
    notebook = notebook.replace("\\", "/")
    source_nb = source_nb.replace("\\", "/")
    twin = worktree / source_nb
    if not twin.is_file():
        return {"error": f"source notebook not found: {source_nb}"}
    nav_form = twin_link_form(worktree, source_nb, notebook)
    nav = plan_nav_link(twin, notebook, hot_cell_ids(worktree, source_nb),
                        marked=nav_form["form"] == "marked")
    back = plan_back_link(worktree, notebook, source_nb,
                          marked=nav_form["form"] == "marked")
    readme = plan_readme_row(worktree, notebook, source_nb)
    conf = plan_conformance(worktree, notebook, source_nb,
                            spec_body=spec_body, spec_ref=spec_ref)
    sid = mint_stable_id(worktree, notebook, apply=False)
    return {"notebook": notebook, "source_nb": source_nb, "nav_form": nav_form,
            "nav": {k: v for k, v in nav.items()
                    if not k.startswith("_") and k != "file"},
            "back": {k: v for k, v in back.items()
                     if not k.startswith("_") and k != "file"},
            "readme": {k: v for k, v in readme.items() if k != "path"},
            "conformance": _conformance_summary(conf),
            "stable_id": sid,
            "pair": find_twin_pair(worktree, source_nb),
            "todo": bool(nav.get("todo") or back.get("todo") or readme.get("todo")
                         or conf.get("todo") or sid["todo"])}


# ------------------------------------------------------------------ sync-main

def owned_files(worktree: Path, notebook: str, source_nb: str) -> list[str]:
    """Paths whose conflicts --sync-main may resolve itself: the notebook
    folder's README(s), the source twin, the twin-pairs registry. Invariant:
    on an nb_coder branch those files carry ONLY this integration's edits,
    so taking origin/main's side then re-running it loses nothing."""
    notebook = notebook.replace("\\", "/")
    source_nb = source_nb.replace("\\", "/")
    folder = worktree / Path(notebook).parent
    owned = sorted(_rel(worktree, p) for p in folder.glob("README*.md"))
    owned.append(source_nb)
    owned.append(TWIN_PAIRS_DIR.as_posix())
    if is_rust_port(notebook):  # created by this integration only
        owned.append(conformance_file(notebook).as_posix())
    return owned


def merge_owned_conflicts(worktree: Path, owned: list[str]) -> dict:
    """`git merge origin/main` (no rebase, no force-push). Conflicts confined
    to `owned` paths are resolved by taking origin/main's version (the caller
    re-runs the integration on top, idempotently); ANY other conflict aborts
    the merge and reports. Testable without the guards."""
    rc, out = _git(worktree, "merge", "origin/main", "--no-edit")
    if rc == 0:
        return {"merged": True, "already_up_to_date": "Already up to date" in out,
                "output": out[-300:]}
    rc_u, conflicted = _git(worktree, "diff", "--name-only", "--diff-filter=U")
    paths = [p for p in conflicted.splitlines() if p.strip()]
    owned_ok = all(any(p == o or p.startswith(o.rstrip("/") + "/") for o in owned)
                   for p in paths)
    if not paths or not owned_ok:
        _git(worktree, "merge", "--abort")
        return {"merged": False, "aborted": True, "conflicts": paths,
                "output": out[-300:]}
    for p in paths:  # take origin/main's side, then the caller re-integrates
        _git(worktree, "restore", "--source=origin/main", "--staged",
             "--worktree", "--", p)
    return {"merged": True, "resolved_theirs": paths, "output": out[-300:]}


def sync_main(worktree: Path, notebook: str, source_nb: str, lane: str,
              facts: dict | None = None) -> dict:
    """--sync-main: fold origin/main into an existing PR branch, re-apply the
    integration (idempotent), re-seal LAST, replay the guards. Several grains
    in one folder edit adjacent README lines: the second PR to merge would
    otherwise conflict -- measured risk on the 4 Complexity grains queued by
    po-2028."""
    worktree = Path(worktree)
    merge = merge_owned_conflicts(worktree, owned_files(worktree, notebook, source_nb))
    if not merge.get("merged"):
        return {"merge": merge, "guards": replay_guards(worktree, notebook)}
    result = integrate(worktree, notebook, source_nb)
    for f in result.get("touched", []):
        _git(worktree, "add", "--", f)
    # A CLEAN `git merge` has already committed (rc 0): a bare `commit
    # --no-edit` then has no message to reuse and fails, leaving the
    # integration staged while the reseal reads a HEAD without it -- guards
    # replayed on the working tree said green on a branch whose push would
    # carry nothing (CoursIA#27900, 22/11). `--no-edit` only concludes a merge
    # still in progress (conflicts resolved from origin/main); otherwise the
    # integration gets its own commit, named after what it wrote.
    in_merge = _git(worktree, "rev-parse", "-q", "--verify", "MERGE_HEAD")[0] == 0
    if in_merge:
        rc_c, out_c = _git(worktree, *GIT_IDENTITY, "commit", "--no-edit")
    elif result.get("touched"):
        rc_c, out_c = _git(worktree, *GIT_IDENTITY, "commit", "-m",
                           integration_commit_message(result, lane))
    else:
        rc_c, out_c = 0, ""
    if rc_c != 0 or result.get("error"):
        return {"merge": merge, "integration": result,
                "commit_error": out_c[-300:] if rc_c != 0 else None,
                "guards": replay_guards(worktree, notebook)}
    sealed = _reseal_after(worktree, notebook, source_nb, lane, facts) or {}
    return {"merge": merge, "integration": result, "reseal": sealed,
            "guards": replay_guards(worktree, notebook) + sealed.get("red", [])}


def _reseal_after(worktree: Path, notebook: str, source_nb: str, lane: str,
                  facts: dict | None) -> dict | None:
    """Register (C# first delivery) then re-seal, and commit the registry
    writes so the guards read them at HEAD."""
    reg = register_pair(worktree, source_nb, notebook, lane, facts)
    pair = find_twin_pair(worktree, source_nb)
    if not pair:
        return {"registered": reg, "why": "no pair to seal"}
    sealed = declare_and_seal(worktree, pair, notebook, source_nb, lane)
    done = None
    if reg.get("registered") or sealed["wrote"]:
        done = commit_registry(worktree, (
            f"Chore(twin-parity): rescelle « {pair} » après intégration "
            f"({Path(notebook).stem})\n\nAttestation écrite en DERNIÈRE "
            "opération, après carnet, ligne README et lien de navigation."
            + RUST_SIDE_SENTENCE * bool(sealed["rust_side"].get("declared")) + "\n\n"
            f"Lane: {lane}\n"
            "Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>\n"))
    return {"registered": reg, "rust_side": sealed["rust_side"], "reseal": sealed["reseal"],
            "red": rust_side_guard(sealed) + registry_commit_guard(done)}


RUST_SIDE_SENTENCE = " Le côté `rust:` de la paire est déclaré, avec ses écarts connus."


# ------------------------------------------------------------------ cli

def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(
        description="Integrate an nb_coder port notebook into the repo's "
                    "guards (README row, inbound nav link, twin-parity reseal).")
    ap.add_argument("--worktree", required=True, help="CoursIA worktree root")
    ap.add_argument("--notebook",
                    help="repo-relative path of the NEW notebook")
    ap.add_argument("--source-nb", dest="source_nb",
                    help="repo-relative path of its Python source twin")
    ap.add_argument("--rewrite-engine-sentences", action="store_true",
                    dest="rewrite_engine_sentences",
                    help="batch, no notebook needed: in every pair file that carries the "
                         "generic « sans moteur externe nommable » sentence (either wording of "
                         "this organ), replace it by the one read in the C# port; nothing else "
                         "moves. One gesture: nothing is written before every sentence is "
                         "measured. Prints a JSON summary (scanned / with_generic / "
                         "rewritten / skipped / loose)")
    ap.add_argument("--check-only", action="store_true",
                    help="plan only: report what would change, write nothing")
    ap.add_argument("--sync-main", action="store_true", dest="sync_main",
                    help="existing PR branch: merge origin/main (no rebase), "
                         "resolve integration-owned conflicts from origin/main, "
                         "re-apply, re-seal, replay guards")
    ap.add_argument("--by", default="myia-ai-01:vllm",
                    help="lane identity for the twin-parity reseal")
    ap.add_argument("--facts", default=None,
                    help="JSON delivery facts for the C# pair registration "
                         "(kernel, executed_cells, verdict; optional kernel_read=true "
                         "when no execution was recorded: the kernel was read, not measured)")
    args = ap.parse_args(argv)
    wt = Path(args.worktree)
    facts = json.loads(args.facts) if args.facts else None

    if args.rewrite_engine_sentences:
        # `--check-only` keeps its promise here too: the plan is printed (`planned`), no
        # pair file is written
        result = rewrite_generic_engine_sentences(wt, check_only=args.check_only)
        print(json.dumps(result, ensure_ascii=False, indent=1))
        return 0 if not result["skipped"] else 1

    if not args.notebook or not args.source_nb:
        ap.error("--notebook and --source-nb are required unless --rewrite-engine-sentences")

    if args.check_only:
        result = plan_only(wt, args.notebook, args.source_nb)
        result["guards"] = replay_guards(wt, args.notebook)
        print(json.dumps(result, ensure_ascii=False, indent=1))
        return 0 if not result.get("todo") else 1

    if args.sync_main:
        result = sync_main(wt, args.notebook, args.source_nb, args.by, facts)
        result["guards"] = result.get("guards") or replay_guards(wt, args.notebook)
        print(json.dumps(result, ensure_ascii=False, indent=1, default=str))
        return 0 if (result.get("merge", {}).get("merged")
                     and not result.get("commit_error")
                     and not (result.get("integration") or {}).get("error")
                     and all(g["rc"] == 0 for g in result["guards"])) else 1

    result = integrate(wt, args.notebook, args.source_nb)
    if result.get("error"):
        print(json.dumps(result, ensure_ascii=False, indent=1))
        return 2
    for f in result["touched"]:
        _git(wt, "add", "--", f)
    if result["touched"]:
        _git(wt, *GIT_IDENTITY, "commit", "-m", integration_commit_message(result, args.by))
    result["reseal"] = _reseal_after(wt, args.notebook, args.source_nb,
                                     args.by, facts)
    result["guards"] = replay_guards(wt, args.notebook) + (result["reseal"] or {}).get("red", [])
    print(json.dumps(result, ensure_ascii=False, indent=1, default=str))
    return 0 if all(g["rc"] == 0 for g in result["guards"]) else 1


if __name__ == "__main__":
    sys.exit(main())
