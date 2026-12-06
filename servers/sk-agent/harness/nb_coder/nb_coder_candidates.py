#!/usr/bin/env python3
# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Authored here (#2094 candidate selection). The lane-local originals it replaces
# were hand-kept ISSUE lists (D:/vllm/.tmp/nbcoder/feed_*_2026120*.py) — the vivier
# went empty on 04/12 and nothing rebuilt it.
# -----------------------------------------------------------------------------
"""Pick the next C#/Rust parity grains from the tree: measured, read-only, no GitHub call.

The pipeline this feeds already exists and is not duplicated here:

* ``nb_coder_blank_spec.py`` renders a grain's issue body from an entry and REFUSES the
  ineligible ones itself (target already on the ref, Rust without its C# prerequisite);
* ``nb_coder_driver.py`` ports, the verifier and the feeder do the rest.

What was missing is the step BEFORE: which source notebooks are worth a grain. This tool
answers it from the tree alone, so a cycle costs no search quota and no model tokens. It
emits the ``specs.json`` that ``blank_spec`` consumes (``--specs`` + ``--parent``), or a
report alone when the lane only wants the list.

Eligibility is ``blank_spec.check_refusals`` itself, called on a measured ``Measure`` —
never re-implemented here, so the two cannot disagree. This tool only adds what
``blank_spec`` does not judge: whether a grain is a GOOD one.

Measured per candidate (all on the source blob at the ref):
* ``code_cells``      — a notebook with none is not a grain;
* ``bytes``/``cells`` — a source too large to port as one grain is dropped, not ranked;
* ``network_cells``   — code cells that install, download or call out (``!``/``%`` lines,
  ``urlopen``, ``requests``, ``gdown``, ``kaggle``...). The port is BCL/std only, so a
  source that fetches its data cannot be reproduced: penalised, and dropped entirely with
  ``--exclude-network``;
* ``no_equivalent``   — the library families of ``blank_spec.NO_EQUIVALENT`` the source
  uses (they must be re-implemented faithfully): penalised.

Tiers, in the order the lane should work them: ``a`` = neither penalty, ``b`` = one,
``c`` = both. Within a tier, more code cells first (more value per grain), then path.

``--known FILE`` (one source path per line, ``#`` comments ignored) is how a cycle stays
idempotent: what the lane has already turned into an issue is skipped, with its own
``known`` reason, instead of resurfacing as a fresh candidate.

Exit codes: 0 report written; 2 a refusal (no ``--parent`` with ``--specs``, unreadable
known file, nothing eligible); 1 a live read failed (the ref does not resolve, git cannot
list it) — never an empty selection by accident, same rule as ``nb_coder_reserve``.
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Callable

_HERE = Path(__file__).resolve().parent
if str(_HERE) not in sys.path:                     # import the sibling by name, tests included
    sys.path.insert(0, str(_HERE))
import nb_coder_blank_spec as blank  # noqa: E402

LANGS = tuple(sorted(blank.LANGS))
TWIN_NAMES = tuple(lang.suffix for lang in blank.LANGS.values())
NETWORK_RE = re.compile(
    r"(?m)^\s*[!%]|\burlopen\b|\brequests\.|\bhttpx\.|\bgdown\b|\bkaggle\b|\bwget\b"
    r"|\bcurl\s+http|\bs3://|\bgs://|\bdownload\(",
)
TIER_OF = {(False, False): "a", (True, False): "b", (False, True): "b", (True, True): "c"}


class TreeUnavailable(RuntimeError):
    """A live read of the ref failed: the selection is unmeasured, never empty-by-accident."""


class Refusal(SystemExit):
    """A caller error, exit 2 (documented), with the sentence on stderr."""

    def __init__(self, message: str) -> None:
        print(message, file=sys.stderr)
        super().__init__(2)


@dataclass(frozen=True)
class Limits:
    langs: tuple[str, ...] = ("csharp",)
    limit: int = 10                                  # 0 = every eligible candidate
    max_cells: int = 200
    max_bytes: int = 2_000_000
    exclude_network: bool = False


def is_source(path: str) -> bool:
    """A notebook that is not already a port: the twins are outputs, never sources."""
    return path.endswith(".ipynb") and not path.endswith(TWIN_NAMES)


def grain_names(source: str, lang_key: str) -> tuple[str, str]:
    """``(grain, title)``: the source's stem, and the issue title convention in use
    (CoursIA#30321 « Parité C# : ICT-02-PhiTrajectories »)."""
    stem = blank.twin_of(source, lang_key)
    stem = PurePosixPath(stem).name[:-len(blank.LANGS[lang_key].suffix)]
    return stem, f"Parité {blank.LANGS[lang_key].label} : {stem}"


def measure(nb: dict, size: int) -> dict:
    """What a grain would cost and how cleanly it ports — measured, nothing asserted."""
    cells = [cell for _, cell in blank.code_cells(nb)]
    network = [i for i, cell in blank.code_cells(nb)
               if NETWORK_RE.search(blank.cell_source(cell))]
    gaps = [label for label, _ in blank.detect_no_equivalent(nb)]
    network, gaps = (bool(network), bool(gaps))
    return {
        "code_cells": len(cells),
        "bytes": size,
        "network_cells": network,
        "no_equivalent": gaps,
        "tier": TIER_OF[(network, gaps)],
    }


def entry(source: str, lang_key: str, parent: int | None, metrics: dict) -> dict:
    grain, title = grain_names(source, lang_key)
    spec = {"file": PurePosixPath(source).name, "title": title, "grain": grain,
            "parent": parent, "source": source, "target": blank.twin_of(source, lang_key),
            "lang": lang_key}
    spec.update(metrics)
    return spec


def select(paths: list[str], read: Callable[[str], str], limits: Limits,
           known: frozenset[str] = frozenset(), parent: int | None = None) -> dict:
    """The whole decision, as a pure function over an already-listed tree and a blob reader.

    ``paths`` are every path of the ref under the root (non-notebooks included: twin
    existence is a set membership, not another git call); ``read`` returns a blob's text.
    """
    present = set(paths)
    sources = sorted(p for p in paths if is_source(p))
    counts = {"sources": len(sources)}
    excluded: list[dict] = []
    entries: list[dict] = []

    def drop(source: str, reason: str) -> None:
        excluded.append({"source": source, "reason": reason})
        counts[reason] = counts.get(reason, 0) + 1

    for source in sources:
        if source in known:
            drop(source, "known")
            continue
        try:
            raw = read(source)
            nb = json.loads(raw)
        except (ValueError, blank.SpecError):
            drop(source, "not-notebook")             # unreadable or invalid JSON alike
            continue
        if not isinstance(nb, dict) or not isinstance(nb.get("cells"), list):
            drop(source, "not-notebook")
            continue
        for lang_key in limits.langs:
            proposed = entry(source, lang_key, parent, {})
            m = blank.Measure(sha="", nb=nb,
                              target_on_ref=proposed["target"] in present,
                              rust_on_ref=blank.twin_of(source, "rust") in present,
                              csharp_on_ref=blank.twin_of(source, "csharp") in present)
            try:
                blank.check_refusals(proposed, m, blank.LANGS[lang_key])
            except blank.SpecError as exc:           # the eligibility authority, not a copy
                drop(source, str(exc).split(" -- ")[0].split(" (set ")[0])
                continue
            metrics = measure(nb, len(raw.encode("utf-8")))
            if metrics["code_cells"] == 0:
                drop(source, "no-code-cell")
                continue
            if metrics["bytes"] > limits.max_bytes:
                drop(source, "too-large")
                continue
            if metrics["code_cells"] > limits.max_cells:
                drop(source, "too-many-cells")
                continue
            if limits.exclude_network and metrics["network_cells"]:
                drop(source, "network-dependency")
                continue
            entries.append(entry(source, lang_key, parent, metrics))

    entries.sort(key=lambda e: (e["tier"], -e["code_cells"], e["source"]))
    if limits.limit:
        entries = entries[:limits.limit]
    return {"counts": counts, "eligible": len(entries), "entries": entries,
            "excluded": excluded}


def read_known(path: Path) -> frozenset[str]:
    try:
        text = path.read_text(encoding="utf-8-sig")
    except OSError as exc:
        raise Refusal(f"--known {path}: {exc}") from None
    return frozenset(line.strip() for line in text.splitlines()
                     if line.strip() and not line.lstrip().startswith("#"))


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--repo", required=True, help="checkout of the notebook repository (read-only use)")
    ap.add_argument("--ref", default="origin/main")
    ap.add_argument("--root", default="MyIA.AI.Notebooks")
    ap.add_argument("--lang", choices=LANGS + ("both",), default="csharp")
    ap.add_argument("--limit", type=int, default=10, help="candidates kept, best first (0 = all)")
    ap.add_argument("--max-cells", type=int, default=Limits.max_cells)
    ap.add_argument("--max-bytes", type=int, default=Limits.max_bytes)
    ap.add_argument("--exclude-network", action="store_true",
                    help="drop a source whose code downloads/installs instead of penalising it")
    ap.add_argument("--known", type=Path, default=None, help="already-used sources, one path per line")
    ap.add_argument("--parent", type=int, default=None, help="lot issue number for --specs")
    ap.add_argument("--report", type=Path, default=None, help="write the JSON report here (default stdout)")
    ap.add_argument("--specs", type=Path, default=None, help="write the blank_spec specs file here")
    args = ap.parse_args(argv)

    if args.specs and args.parent is None:
        print("--specs needs --parent (a grain's body cites « Parent : #N »)", file=sys.stderr)
        return 2
    langs = LANGS if args.lang == "both" else (args.lang,)
    limits = Limits(langs=langs, limit=args.limit, max_cells=args.max_cells,
                    max_bytes=args.max_bytes, exclude_network=args.exclude_network)
    tree = blank.GitTree(args.repo, args.ref)
    try:
        sha = tree._git("rev-parse", args.ref).stdout.decode("utf-8").strip()
        if not sha:
            raise TreeUnavailable(f"{args.ref} does not resolve in {args.repo}")
        paths = tree.list_tree(args.root)
    except TreeUnavailable as exc:
        raise SystemExit(f"live read failed: {exc}") from None
    except (OSError, subprocess.SubprocessError) as exc:
        raise SystemExit(f"live read failed: {exc}") from None
    try:
        known = read_known(args.known) if args.known else frozenset()
    except Refusal as exc:
        return exc.code
    report = select(paths, lambda p: tree.blob(p)[1], limits, known, args.parent)
    report["ref"] = args.ref
    report["ref_sha"] = sha[:10]
    report["repo"] = args.repo
    text = json.dumps(report, ensure_ascii=False, indent=1)
    if args.report:
        args.report.write_text(text + "\n", encoding="utf-8")
    else:
        print(text)
    if args.specs:
        specs = {"defaults": {"parent": args.parent},
                 "specs": [{k: e[k] for k in ("file", "title", "grain", "parent", "source", "target", "lang")}
                           for e in report["entries"]]}
        args.specs.write_text(json.dumps(specs, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    return 0 if report["eligible"] else 2


if __name__ == "__main__":
    sys.exit(main())
