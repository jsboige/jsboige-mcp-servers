#!/usr/bin/env python3
"""The Quarto front-matter cell a course notebook may open with, and its effect on indices.

22/12, CoursIA#33150: a campaign puts a `raw` cell (`image: assets/vignettes/...`) at the
HEAD of the Python notebooks, series by series, and leaves their C# and Rust twins alone.
Every index of the Python side moves by one. Read as content, that cell made the drift
guard refuse an approved port (`structure`), would be ported by the next build, and moved
each `cell:` of the conformance registry onto the wrong cell.

The harness numbers cells without it -- the numbering of the port, of the specs and of the
measure ids (`rust_conformance.d/_schema.yaml`: the narrative one) -- and adds the shift
back only where a raw index is written: the `cell:` keys of the registry.
Stdlib only: the modules of the harness load it by path.
"""
from __future__ import annotations

FRONT_MATTER_MAX = 3


def _text(value) -> str:
    return "".join(value) if isinstance(value, list) else str(value or "")


def front_matter_count(nb: dict | None) -> int:
    """How many leading `raw` cells hold a YAML front matter (`---` ... `---`)."""
    n = 0
    for cell in ((nb or {}).get("cells") or [])[:FRONT_MATTER_MAX]:
        lines = _text(cell.get("source")).strip().splitlines()
        if cell.get("cell_type") != "raw" or len(lines) < 2 \
                or lines[0].strip() != "---" or lines[-1].strip() != "---":
            break
        n += 1
    return n


def without_front_matter(nb: dict | None) -> dict | None:
    """The notebook as the port numbers it; the object itself when it has no such cell."""
    n = front_matter_count(nb)
    return {**nb, "cells": nb["cells"][n:]} if n else nb
