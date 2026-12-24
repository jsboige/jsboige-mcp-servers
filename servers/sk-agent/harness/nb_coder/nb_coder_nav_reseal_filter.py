#!/usr/bin/env python3
# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# NEW in this tree (17/12): no jsboige/vllm original. The failure it answers is
# MEASURED on the ai-01:vllm campaign (16 Rust-port grains of CoursIA, 15..17/12): a
# stage-5 integration that adds one navigation line to the Python twin leaves the
# twin-parity guard red because the reseal is refused as asymmetric. This tree is
# the source of truth; the vllm copy of the harness stays frozen at
# 7a09e1caec22441d9402ab25a222206c8905bfe1 -- never re-copy it over this tree.
# -----------------------------------------------------------------------------
"""Bounded automatic reseal filter — stage-5 twin-parity drift after a nav insertion.

Measured defect (step 5, 2026-12-15..17, 16 Rust-port grains of CoursIA): when
``nb_coder_integrate`` plans an inbound navigation edge in the Python twin of a
Rust port (``plan_nav_link``), the twin blob changes while no other registry
member of the pair does.  ``check_twin_parity.py --update`` then refuses the
reseal as an ``asymetrique`` variation (#22267, "python=non-structurel,
csharp=inchange") and ``--update --force`` refuses identically: the attestation
is never written, the commit has nothing to seal, and the guard
``twin-parity-changed`` stays red (``DRIFT_INTRODUCED``).

This module decides — purely on bytes, no model, no write — whether the ONLY
difference between the twin at HEAD and the blob of the pair's latest
attestation is one of the four canonical shapes the generator itself produces
for a Rust port, and nothing else:

  1. ``extended-nav-bar`` — one existing nav-bar line of a markdown cell has
     exactly `` | [<label>](<target>.ipynb)`` appended before its line ending
     (``plan_nav_link``: ``f"{body} | [{label}]({new_name}){tail}"``);
  2. ``added-final-pointer`` — one inserted pointer line (a list item
     ``- **<Cap(label)>** → [<stem>](<target>.ipynb) — le même carnet, porté en
     Rust.``, or the sibling paragraph with an optional blockquote prefix, as
     ``_insert_list_item`` / ``_insert_sibling_line`` write it), at most
     preceded by the blockquote-only blank line the sibling form inserts;
  3. ``added-nav-table-row`` — one table row inserted right after the LAST row
     of a real Markdown table (a pipe block holding a ``|---|`` separator),
     where the nav bar is a row of that table (Tweety-11-Causal-Python shape,
     measured 2026-12-21: the generator's ``_table_nav_row`` wrote
     ``| → Twin Rust | [Tweety-11-Causal-Rust](Tweety-11-Causal-Rust.ipynb) |``
     — or the marker-less ``| [→ <stem>](<target>.ipynb) | … |`` — and this
     filter refused it as non-canonical, leaving an approved grain red on
     ``twin-parity-changed``). The row must carry the exact generator layout:
     the ``.ipynb`` link in the column where the table's nav row has its own
     link, the ``→ <Cap(label)>`` marker (when the nav row has a marker
     column: ``Précédent``, ``Suivant``, …) in that row's marker column, the
     optional generator relation (``même carnet, porté en Rust`` /
     ``carnet d'origine, en Rust``) in the last free column, nothing else,
     and ``max(separator column count, link column + 1)`` cells;
  4. ``added-marker-free-link`` — the paragraph a series without internal nav
     edge gets instead of a nav edge (``_plan_marker_free_link``):
     ``**Jumeau Rust** : [<label>](<target>.ipynb)`` and the ONE blank line
     that separates it from its neighbour, where ``<label>`` is a Rust label
     or the target's own stem. Measured 2026-12-23 (CoursIA#33924): the
     generator wrote it, this filter did not know it, and an approved grain
     stayed red on ``twin-parity-changed``.

Bounds that make the filter narrower than the question "does the diff look
like a link?":

  * target = the Rust sister of THIS twin: basename only, same folder,
    ``<stem>-Rust.ipynb`` (or ``<base>-Rust.ipynb`` for a ``-Python`` twin);
  * label = a Rust label: bare ``Rust`` or ``<word> Rust`` (the generator
    mirrors a folder convention: ``jumeau Rust``, ``Version Rust``, …); no
    other language, no bracket/pipe/newline;
  * every non-source key of every cell is equal (id, metadata, outputs,
    execution_count, attachments), non-markdown cell sources are equal, the
    cell count and order are equal, top-level keys other than ``cells``
    (``metadata`` included) are equal;
  * any other added, removed or rewritten line — code, outputs, prose,
    order — is refused.

The base compared against is the pair's LAST ATTESTATION (its
``content_python_sha``), never the merge-base guessed from git: the caller
(``nb_coder_integrate.reseal_pair``) checks that the parent's twin carries
the attested content -- same git blob as the attestation, or the same
content after a notebook-metadata-only change of the twin (kernelspec fix
of a whole series, CoursIA#31140; the comparison base is then the parent's
twin, and ``build_reason`` names it) -- a stale attestation is refused as
``base périmée`` -- that the attested blob itself reads back with the
attested content (refused as ``blob attesté illisible`` /
``attestation incohérente``, #2265) -- and that the target exists at HEAD.

The caller writes nothing itself: on ``ok`` it hands the narrow machine reason
of ``build_reason`` to the repo's own organ (``check_twin_parity.py --update
--reason <reason> --audit-kind measured``) — provenance is automatic and says
so, it never poses as a human audit (``manual``) and never uses a general
reason.
"""
from __future__ import annotations

import difflib
import hashlib
import json
import re
from pathlib import Path

FILTER_ID = "auto:nav_filter"
FILTER_VERSION = "v1"
RUST_LANG = "Rust"
TARGET_SUFFIX = "-Rust.ipynb"

# Mirrored from nb_coder_integrate (same harness): a nav bar line the generator
# extends, never a prose line, a list item or a table row (those get a sibling
# line, a sibling item or a table row instead, which this filter does not
# accept as an ``extended-nav-bar``).
LINK_RE = re.compile(r"\[([^\]]*)\]\(([^)]+)\)")
NAV_LINE_MARKERS = ("precedent", "précédent", "suivant", "suivante", "next",
                    "prev", "navigation", ">>", "<<", "←", "→", "↑", "↓")
NAV_HEAD_RE = re.compile(r"^\s*(?:>\s*)*\*\*([^*]+)\*\*")
NAV_HEAD_WORDS = ("navigation", "suivant", "précédent", "precedent", "suite",
                  "next", "prev")
PROSE_WORDS_MAX = 8
LIST_ITEM_RE = re.compile(r"^(?P<indent>\s*)(?P<bullet>[-*+])\s+")
BLOCKQUOTE_RE = re.compile(r"^\s*(?:>\s*)*")
POINTER_RE = re.compile(
    r"^\*\*(?P<cap>[^*]+)\*\* → \[(?P<stem>[^\]]+)\]\((?P<tgt>[^)]+)\) "
    r"— le même carnet, porté en Rust\.$")
MARKER_FREE_RE = re.compile(
    r"^\*\*Jumeau Rust\*\* : \[(?P<label>[^\[\]]+)\]\((?P<tgt>[^()]+)\)$")
FORBIDDEN_LABEL_RE = re.compile(r"[\[\]()|*`<>\n\r]")

# The nav-table-row shape (3): mirrored from nb_coder_integrate's _table_block /
# _table_nav_row (`TABLE_SEP_RE`, `UNESCAPED_PIPE_RE`, `_split_row`), and the two
# relation strings the generator writes in the last free column.
TABLE_SEP_RE = re.compile(r"^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$")
UNESCAPED_PIPE_RE = re.compile(r"(?<!\\)\|")
TABLE_RELATIONS = ("même carnet, porté en Rust", "carnet d'origine, en Rust")


# ------------------------------------------------------------------ names

def sister_names(twin_rel: str) -> list[str]:
    """Basenames the Rust sister of the Python twin may carry."""
    stem = Path(twin_rel.replace("\\", "/")).stem
    names = [f"{stem}{TARGET_SUFFIX}"]
    if stem.endswith("-Python"):
        names.append(f"{stem[:-len('-Python')]}{TARGET_SUFFIX}")
    return names


def is_rust_sister(twin_rel: str, target_name: str) -> bool:
    """True when ``target_name`` (a basename) is the Rust sister of the twin."""
    if not target_name or "/" in target_name or "\\" in target_name:
        return False
    return target_name in sister_names(twin_rel)


def label_ok(label: str) -> bool:
    """A Rust label the generator may mirror: ``Rust`` or ``<word> Rust``."""
    if not label or len(label) > 60 or FORBIDDEN_LABEL_RE.search(label):
        return False
    if label == RUST_LANG:
        return True
    if not label.endswith(" " + RUST_LANG):
        return False
    return bool(label[: -len(" " + RUST_LANG)].strip())


# ------------------------------------------------------------------ hashes

def git_blob_sha(data: bytes) -> str:
    """Git blob object name of ``data`` (sha1, what ``python_sha`` records)."""
    return hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()


def content_sha(text: str) -> str:
    """Canonical content sha (``content_python_sha``): sha256 of the notebook
    JSON without its top-level ``metadata``, sort_keys, compact separators —
    same recipe as ``check_twin_parity._content_sha``."""
    nb = json.loads(text)
    if not isinstance(nb, dict):
        raise ValueError("not a notebook object")
    stripped = {k: v for k, v in nb.items() if k != "metadata"}
    canonical = json.dumps(stripped, sort_keys=True, ensure_ascii=False,
                           separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


# ------------------------------------------------------------------ line shapes

def _visible(text: str) -> str:
    return LINK_RE.sub(lambda m: m.group(1), text)


def _is_nav_bar_line(line: str) -> bool:
    """The generator would EXTEND this line (never a prose line / list / row)."""
    if line.lstrip().startswith("|"):
        return False
    if LIST_ITEM_RE.match(line):
        return False
    low = _visible(line).lower()
    if not any(m in low for m in NAV_LINE_MARKERS):
        return False
    if not any(m.group(2).lower().endswith(".ipynb")
               for m in LINK_RE.finditer(line)):
        return False
    words = len(re.findall(r"\w+", LINK_RE.sub(" ", line)))
    if words > PROSE_WORDS_MAX:
        m = NAV_HEAD_RE.match(line)
        if not (m and any(w in m.group(1).lower() for w in NAV_HEAD_WORDS)):
            return False
    return True


def _extended_bar_ok(old_line: str, new_line: str, target_name: str) -> bool:
    old_eol = old_line[len(old_line.rstrip("\r\n")):]
    new_eol = new_line[len(new_line.rstrip("\r\n")):]
    if old_eol != new_eol:
        return False
    old_body = old_line[: len(old_line) - len(old_eol)]
    new_body = new_line[: len(new_line) - len(new_eol)]
    if not new_body.startswith(old_body):
        return False
    tail = new_body[len(old_body):]
    m = re.fullmatch(r" \| \[([^\[\]]+)\]\(([^()]+)\)", tail)
    if not m:
        return False
    label, tgt = m.group(1), m.group(2)
    return tgt == target_name and label_ok(label) and _is_nav_bar_line(old_line)


def _pointer_line_ok(line: str, target_name: str) -> str | None:
    """Label of a canonical final-pointer line, or None."""
    text = line.rstrip("\r\n")
    m = BLOCKQUOTE_RE.match(text)
    body = text[m.end():]
    m2 = LIST_ITEM_RE.match(body)
    if m2:
        body = body[m2.end():]
    pm = POINTER_RE.match(body)
    if not pm:
        return None
    if pm.group("tgt") != target_name:
        return None
    stem = target_name[:-len(".ipynb")] if target_name.endswith(".ipynb") else target_name
    if pm.group("stem") != stem:
        return None
    cap = pm.group("cap")
    # The generator capitalizes the first letter of its label: undone here, except when the
    # label is the language alone. « **Rust** » read back as `rust` was refused, so the twin
    # the harness had just linked could not be sealed (22/12, CoursIA#33574).
    label = cap if cap == RUST_LANG else cap[:1].lower() + cap[1:]
    if not label_ok(label):
        return None
    if label[:1].upper() + label[1:] != cap:
        return None
    return label


def _marker_free_line_ok(line: str, target_name: str) -> str | None:
    """Label of the marker-free twin link line, or None."""
    m = MARKER_FREE_RE.match(line.rstrip("\r\n"))
    if not m or m.group("tgt") != target_name:
        return None
    label = m.group("label")
    return label if label == target_name[:-len(".ipynb")] or label_ok(label) else None


def _marker_free_pair(new: list[str], target_name: str) -> dict | None:
    """Shape 4 decision for two inserted lines: the link and one empty line, in
    either order (a diff may credit the blank line on either side of the link)."""
    for blank, link in ((new[0], new[1]), (new[1], new[0])):
        if blank.strip("\r\n"):
            continue
        lab = _marker_free_line_ok(link, target_name)
        if lab is not None:
            return {"form": "added-marker-free-link", "label": lab}
    return None


def _blank_quote_line_ok(line: str) -> bool:
    """The blockquote-only blank line ``_insert_sibling_line`` inserts."""
    return bool(re.fullmatch(r"[ \t>]*\r?\n?", line))


# ------------------------------------------------- shape 3: added-nav-table-row

def _is_pipe_row(line: str) -> bool:
    return line.lstrip().startswith("|")


def _split_row(line: str) -> list[str]:
    """Cells of a pipe row, same split as nb_coder_integrate._split_row."""
    body = line.strip()
    if body.startswith("|"):
        body = body[1:]
    if body.endswith("|") and not body.endswith("\\|"):
        body = body[:-1]
    return [c.strip() for c in UNESCAPED_PIPE_RE.split(body)]


def _table_row_shape(row: str, target_name: str) -> dict | None:
    """Generator layout of ONE inserted nav-table row, or None.

    ``_table_nav_row`` writes ``| `` + `` | ``.join(out) + `` |\\n`` with the link
    ``[<stem>](<target>)`` in the nav row's link column; with a marker column
    (``→ <Cap(label)>``, label a Rust label); without one, the link label itself
    carries ``→ <stem>`` and no marker cell exists; the relation, when written,
    sits in the last free column (no other free column is filled)."""
    body = row.rstrip("\r\n")
    if not (body.startswith("| ") and body.endswith(" |")):
        return None
    cells = _split_row(body)
    if len(cells) < 1:
        return None
    stem = target_name[:-len(".ipynb")] if target_name.endswith(".ipynb") else target_name
    esc_s, esc_t = re.escape(stem), re.escape(target_name)
    plain = [k for k, c in enumerate(cells) if re.fullmatch(rf"\[{esc_s}\]\({esc_t}\)", c)]
    arrowed = [k for k, c in enumerate(cells) if re.fullmatch(rf"\[→ {esc_s}\]\({esc_t}\)", c)]
    if len(plain) == 1 and not arrowed:
        link_col = plain[0]
        markers = [k for k, c in enumerate(cells)
                   if k != link_col and re.fullmatch(r"→ [^|\[\]]+", c)]
        if len(markers) != 1:
            return None
        marker_col = markers[0]
        cap = cells[marker_col][len("→ "):]
        label = cap[:1].lower() + cap[1:]
        if not label_ok(label) or label[:1].upper() + label[1:] != cap:
            return None
    elif len(arrowed) == 1 and not plain:
        link_col, marker_col, label = arrowed[0], None, None
    else:
        return None
    # every other cell empty, except one generator relation in the LAST free column
    free = [k for k in range(len(cells)) if k not in (link_col, marker_col)]
    filled = [k for k in free if cells[k]]
    if filled:
        if len(filled) != 1 or filled[0] != free[-1] or cells[filled[0]] not in TABLE_RELATIONS:
            return None
    return {"form": "added-nav-table-row", "label": label, "link_col": link_col,
            "marker_col": marker_col, "n_cells": len(cells)}


def _table_context_ok(new_lines: list[str], j_prev: int, shape: dict) -> bool:
    """The row sits right after the last row of a REAL table (pipe block with a
    separator), with the generator's column count, and that table holds a nav row
    whose own link (and marker, when the row has one) sits in the columns the
    inserted row mirrors."""
    if j_prev < 0 or j_prev >= len(new_lines) or not _is_pipe_row(new_lines[j_prev]):
        return False
    start = j_prev
    while start > 0 and _is_pipe_row(new_lines[start - 1]):
        start -= 1
    block = new_lines[start:j_prev + 1]
    seps = [k for k, l in enumerate(block) if TABLE_SEP_RE.match(l.rstrip("\r\n"))]
    if not seps:
        return False
    n_cols = len(_split_row(block[seps[0]].rstrip("\r\n")))
    if shape["n_cells"] != max(n_cols, shape["link_col"] + 1):
        return False
    for l in block:
        cells = _split_row(l.rstrip("\r\n"))
        links = [k for k, c in enumerate(cells)
                 if any(m.group(2).lower().endswith(".ipynb") for m in LINK_RE.finditer(c))]
        if not links or links[0] != shape["link_col"]:
            continue
        link_col = links[0]
        markers = [k for k, c in enumerate(cells)
                   if k != link_col and any(mk in LINK_RE.sub("", c).lower()
                                            for mk in NAV_LINE_MARKERS)]
        if shape["marker_col"] is None:
            if not markers:
                return True
        elif markers[:1] == [shape["marker_col"]]:
            return True
    return False


def _table_row_region(new_lines, j_prev: int, j_row: int, new: list[str],
                      target_name: str) -> dict | None:
    """Shape 3 decision for one inserted row (new[-1]); j_prev = index in
    new_lines of the line just BEFORE the inserted row, j_row = index of the
    inserted row itself."""
    if new_lines is None:
        return None
    shape = _table_row_shape(new[-1], target_name)
    if shape is None or not _table_context_ok(new_lines, j_prev, shape):
        return None
    after = j_row + 1
    if after < len(new_lines) and _is_pipe_row(new_lines[after]):
        return None  # the row was inserted inside the table, not after its last row
    return {"form": "added-nav-table-row", "label": shape["label"]}


def _classify_region(old: list[str], new: list[str],
                     target_name: str, new_lines: list[str] | None = None,
                     j1: int = 0) -> dict | None:
    """Classify one diff region; None when it is not a canonical shape."""
    # A — one bar line rewritten: `<old> | [label](target)`
    if len(old) == 1 and len(new) == 1:
        if _extended_bar_ok(old[0], new[0], target_name):
            return {"form": "extended-nav-bar", "label": None}
        return None
    if len(old) == 0:
        # B — one pointer line inserted (list item)
        if len(new) == 1:
            lab = _pointer_line_ok(new[0], target_name)
            if lab is not None:
                return {"form": "added-final-pointer", "label": lab}
            # C — one nav table row inserted right after a real table's last row
            return _table_row_region(new_lines, j1 - 1, j1, new, target_name)
        # B — blank blockquote line + pointer paragraph (sibling line; the
        # observed 32559 shape is pointer then blank: both orders admitted)
        if len(new) == 2:
            for blank, ptr in ((new[0], new[1]), (new[1], new[0])):
                if not _blank_quote_line_ok(blank):
                    continue
                lab = _pointer_line_ok(ptr, target_name)
                if lab is not None:
                    return {"form": "added-final-pointer", "label": lab}
            return _marker_free_pair(new, target_name)
        return None
    # generator quirk: host line lacking its trailing newline gets one added
    # before the insertion (``_insert_list_item`` / ``_insert_sibling_line``,
    # and ``plan_nav_link`` before a table row)
    if len(old) == 1 and len(new) >= 2 and new[0] == old[0] + "\n":
        rest = new[1:]
        if len(rest) == 1:
            lab = _pointer_line_ok(rest[0], target_name)
            if lab is not None:
                return {"form": "added-final-pointer", "label": lab}
            return _table_row_region(new_lines, j1, j1 + 1, new, target_name)
        if len(rest) == 2:
            for blank, ptr in ((rest[0], rest[1]), (rest[1], rest[0])):
                if not _blank_quote_line_ok(blank):
                    continue
                lab = _pointer_line_ok(ptr, target_name)
                if lab is not None:
                    return {"form": "added-final-pointer", "label": lab}
            return _marker_free_pair(rest, target_name)
    return None


def _src_text(cell: dict) -> str:
    s = cell.get("source", "")
    return "".join(s) if isinstance(s, list) else (s or "")


def _regions(old_lines: list[str], new_lines: list[str]) -> list[tuple[list[str], list[str], int]]:
    """(old lines, new lines, start index of the new lines in new_lines)."""
    sm = difflib.SequenceMatcher(a=old_lines, b=new_lines, autojunk=False)
    out = []
    for tag, i1, i2, j1, j2 in sm.get_opcodes():
        if tag != "equal":
            out.append((old_lines[i1:i2], new_lines[j1:j2], j1))
    return out


# ------------------------------------------------------------------ filter

def filter_nav_only_change(base_text: str, head_text: str, *,
                           twin_rel: str, target_name: str) -> dict:
    """The whole decision: is head = base + canonical Rust-sister nav shapes?

    Returns ``{"ok", "why", "forms", "cells", "labels"}``.  Never raises on a
    malformed notebook: a parse failure is a refusal.
    """
    res = {"ok": False, "why": "", "forms": [], "cells": [], "labels": []}

    def no(why: str) -> dict:
        res["why"] = why
        return res

    if base_text == head_text:
        return no("aucune différence")
    if not is_rust_sister(twin_rel, target_name):
        return no(f"cible « {target_name} » n'est pas la sœur Rust de « {twin_rel} »")
    try:
        base = json.loads(base_text)
        head = json.loads(head_text)
    except (ValueError, TypeError) as exc:
        return no(f"carnet illisible : {exc}")
    if not isinstance(base, dict) or not isinstance(head, dict):
        return no("carnet illisible : objet JSON attendu")
    for k in sorted(set(base) | set(head)):
        if k == "cells":
            continue
        if base.get(k) != head.get(k):
            return no(f"différence hors cellules : « {k} »")
    bc, hc = base.get("cells"), head.get("cells")
    if not isinstance(bc, list) or not isinstance(hc, list):
        return no("carnet illisible : « cells » absent")
    if len(bc) != len(hc):
        return no(f"nombre de cellules différent : {len(bc)} -> {len(hc)}")
    forms: set[str] = set()
    labels: set[str] = set()
    cells: list[int] = []
    for i, (b, h) in enumerate(zip(bc, hc)):
        if not isinstance(b, dict) or not isinstance(h, dict):
            return no(f"cellule {i} illisible")
        if {k: v for k, v in b.items() if k != "source"} != \
           {k: v for k, v in h.items() if k != "source"}:
            return no(f"cellule {i} : métadonnée/type/sorties différents")
        bt, ht = _src_text(b), _src_text(h)
        if bt == ht:
            continue
        if b.get("cell_type") != "markdown":
            return no(f"cellule {i} ({b.get('cell_type')}) : source modifiée")
        ht_lines = ht.splitlines(keepends=True)
        regions = _regions(bt.splitlines(keepends=True), ht_lines)
        if not regions:
            return no(f"cellule {i} : différence de source non localisée")
        for old, new, j1 in regions:
            got = _classify_region(old, new, target_name, ht_lines, j1)
            if got is None:
                return no(f"cellule {i} : différence non canonique "
                          f"(ancien {len(old)} ligne(s) -> nouveau {len(new)})")
            forms.add(got["form"])
            if got.get("label"):
                labels.add(got["label"])
            elif got["form"] == "extended-nav-bar":
                # label of the bar tail is re-read from the new line
                m = re.search(r" \| \[([^\[\]]+)\]\(([^()]+)\)$", new[0].rstrip("\r\n"))
                if m:
                    labels.add(m.group(1))
        cells.append(i)
    if not cells:
        return no("aucune cellule modifiée")
    res |= {"ok": True, "why": "changement canonique unique (4 formes bornées)",
            "forms": sorted(forms), "cells": cells, "labels": sorted(labels)}
    return res


# ------------------------------------------------------------------ reason

def build_reason(result: dict, *, twin_rel: str, target_name: str,
                 attested_git_sha: str, attested_content_sha: str,
                 attested_file: str, base_git_sha: str | None = None) -> str:
    """Narrow machine reason handed to ``check_twin_parity.py --update
    --reason … --audit-kind measured``: says WHAT was compared and by WHAT,
    never poses as a human reading.

    ``base_git_sha`` = the twin blob HEAD was ACTUALLY compared with.  It is
    the attested blob, except after a drift of the twin since the seal whose
    parent's twin still carries the ATTESTED CONTENT (``content_python_sha``,
    canonicalised, its top-level ``metadata`` excepted): the reason then names
    the parent's blob and the content actually measured.  The attested blob is
    read back on that path too (its content must equal ``content_python_sha``,
    #2265) -- it is verified coherent, not compared against."""
    forms = "+".join(result.get("forms") or [])
    labels = ", ".join(result.get("labels") or [])
    cells = ",".join(str(c) for c in result.get("cells") or [])
    base_git_sha = base_git_sha or attested_git_sha
    if base_git_sha == attested_git_sha:
        base = f"au blob attesté {attested_git_sha[:12]}"
    else:
        base = (f"au jumeau du commit parent (blob {base_git_sha[:12]}, "
                f"contenu identique au content_python_sha attesté "
                f"{attested_content_sha[:12]} — hors métadonnées de premier niveau, "
                f"à canonicalisation près ; blob attesté {attested_git_sha[:12]} "
                "relu, contenu vérifié égal au content_python_sha)")
    return (
        f"{FILTER_ID} {FILTER_VERSION} — insertion canonique {forms} de "
        f"[{target_name}] dans le jumeau Python {twin_rel} "
        f"(libellé « {labels} », cellules {cells}) ; comparée exactement {base}"
        f" / contenu {attested_content_sha[:12]} "
        f"(attestation {attested_file}) : aucune autre différence (cellules, code, "
        "sorties, ordre, prose, métadonnées). Filtre automatique du harnais "
        "nb_coder (nb_coder_nav_reseal_filter), PAS une relecture humaine.")
