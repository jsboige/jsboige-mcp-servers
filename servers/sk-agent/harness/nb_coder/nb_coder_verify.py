#!/usr/bin/env python3
# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Copied verbatim from jsboige/vllm @ 7a09e1caec22441d9402ab25a222206c8905bfe1
# original path: myia_vllm/scripts/adoption/nb_coder/nb_coder_verify.py
# Source of truth is THIS tree since the 22/11 cutover (#4781): fix bugs here. The
# jsboige/vllm copy is frozen at the SHA above: never re-copy it over this tree.
# -----------------------------------------------------------------------------
"""nb-coder independent verifier (stage 4) — jsboige/vllm#431.

The verifier is a SEPARATE process and a SEPARATE agent from the builder (producer != verifier,
global rule). Its exit 2 is an INSTRUMENT error, never a reject.

WHAT IT RECEIVES, and why (vllm#440):
    A per-output-BLOCK fingerprint is not a content comparison. Two executions of the same code
    can split the same print differently (stdout buffer boundaries): an untouched cell then
    changes fingerprint although not one byte of content moved. Measured 16/11 (po-2028:claudish,
    CoursIA#26789): three differences flagged, NONE of them a content drift — a signed zero
    (+0.000000 vs -0.000000), a buffer boundary (90 bytes vs 89+1), and an EDITED cell whose
    fingerprint MUST change. No pass could ever be approved on such a notebook.

    So the instrument now gives the verifier what it claims to judge:
      1. a per-CELL text digest — the concatenated text of the cell's outputs, hashed — not a
         per-block digest, so a buffer boundary cannot fake a difference;
      2. the actual TEXT of every cell whose content differs, side by side, bounded — so an
         edited cell is judged on its text and not on the inevitability of its digest.
"""
from __future__ import annotations

import argparse
import asyncio
import copy
import hashlib
import importlib.util
import json
import os
import re
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

HERE = Path(__file__).resolve()
DRV = HERE.parent / "nb_coder_driver.py"
_spec = importlib.util.spec_from_file_location("nbcd", DRV)
nbcd = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(nbcd)

from mcp import ClientSession, StdioServerParameters          # noqa: E402
from mcp.client.stdio import stdio_client                      # noqa: E402

# How much of a differing cell's text is shown to the verifier, per cell and in total.
CELL_TEXT_CAP = 1200
TOTAL_TEXT_CAP = 12_000
CUT_TAG_ROOM = 64        # what a declared cut needs to SAY how much it hides (its tag is ≤ 46)


def utcnow() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _text(x) -> str:
    return "".join(x) if isinstance(x, list) else (x or "")


def cell_output_text(cell: dict) -> str:
    """The DISPLAYED text of a cell's outputs, concatenated, with the fingerprint of every
    non-text payload INLINE — at the payload's own position (shared with `outputs_digest`).

    Concatenation is the point: stdout buffer boundaries are an artefact of the print, not a
    content difference. What the reader sees is the concatenation.

    Consecutive STREAMS are joined with NO separator (the reader sees one continuous stream);
    a non-stream output (a result, an error) is separated from its neighbours by a newline so
    that two different outputs cannot silently merge into the same string.
    """
    chunks: list[tuple[bool, str]] = []
    for o in cell.get("outputs") or []:
        if not isinstance(o, dict):
            continue
        if o.get("output_type") == "stream":
            chunks.append((True, _text(o.get("text"))))
            continue
        data = o.get("data") or {}
        bits = [nbcd.plain_text(data), *(_text(data.get(mime)) for mime in ("text/html", "text/markdown"))]
        # A non-text payload (image, PDF) IS part of the output's content: without a
        # fingerprint of its bytes, a silent image swap leaves every digest unchanged
        # (finding 26858 c.17 — the display_data image was invisible to the annex).
        for mime in sorted(data):
            if not nbcd.is_nontext_mime(mime):
                continue
            blob = _text(data.get(mime))
            # A JSON OBJECT under a non-text mime (an ipywidgets view: a model_id that
            # changes per run) is not a payload to fingerprint. `nontext_marker` hashes a
            # string, and a dict raised AttributeError. 63f4c6d8a mended the driver's
            # `nontext_payloads` (App-19-WFC, 28/12); this second copy of the loop let the
            # same dict through, and the verify stage of that grain ended `verify-error`
            # twice on 30/12 (01:04Z, 01:26Z) after half an hour of plan, build and
            # execution. It skips a non-str payload like the driver's does.
            if isinstance(blob, str) and blob:
                bits.append(nbcd.nontext_marker(mime, blob))
        bits.append(_text(o.get("traceback")))
        bits.append(str(o.get("evalue") or ""))
        chunks.append((False, "\n".join(b for b in bits if b)))
    out: list[str] = []
    for is_stream, txt in chunks:
        if not txt:
            continue
        if out and not is_stream:
            out.append("\n")
        out.append(txt)
    return "".join(out)


def text_without_figures(cell: dict) -> str:
    """`cell_output_text` of the same cell with its images left out: what a reader can read.

    A figure's fingerprint never equals its twin's (one is a PNG, the other an SVG), so a cell
    whose text is right to the last character still arrives in the difference annex. Measured
    29/12, CoursIA#35258 (6f3abaf8), cell 16: the two texts were equal, the critic read an extra
    blank line before the figure and rejected the page on it.
    """
    outs = []
    for o in cell.get("outputs") or []:
        if isinstance(o, dict) and isinstance(o.get("data"), dict):
            data = {m: v for m, v in o["data"].items() if not nbcd.is_nontext_mime(m)}
            o = {**o, "data": {**data, "text/plain": nbcd.plain_text(o["data"])}}
        outs.append(o)
    return cell_output_text({"outputs": outs})


def outputs_digest(nb_path: Path) -> list[dict]:
    """Per-code-cell OUTPUT TEXT fingerprint (not per block).

    Kept the shape the verifier knows (cell, n, types, bytes, sha) but the sha now covers the
    CONCATENATED text: a buffer boundary can no longer change it. `text` is the exact string
    hashed, so the verifier can compare it with the source's byte for byte if it wants.
    """
    rows = []
    for i, c in enumerate(nbcd._cells(nb_path)):
        if c.get("cell_type") != "code":
            continue
        outs = [o for o in (c.get("outputs") or []) if isinstance(o, dict)]
        text = cell_output_text(c)
        rows.append({"cell": i, "n": len(outs),
                     "types": sorted({o.get("output_type") for o in outs}),
                     "bytes": len(text),
                     "sha": hashlib.sha1(text.encode()).hexdigest()[:8]})
    return rows


def _cut_declared(text: str, room: int) -> str:
    """At most `room` characters of `text`, the cut SAID inside that room."""
    if len(text) <= room:
        return text
    if room < CUT_TAG_ROOM:
        return "[tronqué]"[:room]
    shown = room - CUT_TAG_ROOM
    return text[:shown] + f"…[tronqué : {len(text) - shown} caractères non affichés]"


def _nontext_field(src: dict | None, built: dict | None) -> dict:
    """`nontext` for a diff row when either side displays a non-text payload.

    It sits BESIDE the texts, never inside them: no text cut and no budget reaches it.
    CoursIA#28338: a 154 KB stream pushed the deliverable's SVG fingerprint past
    CELL_TEXT_CAP; the annex showed the critic a SOURCE figure and no deliverable figure,
    and five revision rounds could not show what the instrument hid.
    """
    rows = {"src": nbcd.nontext_witness(src) if src else [],
            "built": nbcd.nontext_witness(built) if built else []}
    return {"nontext": rows} if rows["src"] or rows["built"] else {}


def cell_diffs(src_path: Path, built_path: Path) -> list[dict]:
    """Cells whose displayed output text differs, with the text of both sides.

    An edited cell is judged on its TEXT, not on the inevitability of its digest (vllm#440):
    the verifier sees what changed and decides whether the change is legitimate.
    """
    src_cells, built_cells = nbcd._cells(src_path), nbcd._cells(built_path)
    src_by_idx = {i: c for i, c in enumerate(src_cells)}
    built_by_idx = {i: c for i, c in enumerate(built_cells)}
    diffs = []
    for i in sorted(set(src_by_idx) | set(built_by_idx)):
        s, b = src_by_idx.get(i), built_by_idx.get(i)
        if s is None:
            diffs.append({"cell": i, "kind": "added", "src_text": None,
                          "built_text": _cut_declared(cell_output_text(b), CELL_TEXT_CAP),
                          **_nontext_field(None, b)})
            continue
        if b is None:
            diffs.append({"cell": i, "kind": "removed",
                          "src_text": _cut_declared(cell_output_text(s), CELL_TEXT_CAP),
                          "built_text": None, **_nontext_field(s, None)})
            continue
        st, bt = cell_output_text(s), cell_output_text(b)
        if st == bt:
            continue
        # A cell whose SOURCE code differs is an EDITED cell: its output is expected to change.
        # Say so, so the verifier does not read the change as an unexplained alteration.
        edited = _text(s.get("source")) != _text(b.get("source"))
        diffs.append({"cell": i, "kind": "edited" if edited else "outputs-changed",
                      "texte_identique": text_without_figures(s) == text_without_figures(b),
                      "src_text": _cut_declared(st, CELL_TEXT_CAP),
                      "built_text": _cut_declared(bt, CELL_TEXT_CAP),
                      **_nontext_field(s, b)})
    budget = TOTAL_TEXT_CAP
    for d in diffs:
        for k in ("src_text", "built_text"):
            if not d.get(k):
                continue
            if budget < CUT_TAG_ROOM:
                d[k] = "[tronqué]"          # the marker itself counts against the budget
                budget -= len(d[k])
                continue
            if len(d[k]) > budget:
                d[k] = _cut_declared(d[k], budget)
            budget -= len(d[k])
    return diffs


# 29/12, CoursIA#35257: the annexes follow the deliverable's view under headings of the same
# level, and the critic read them as cells of the notebook. ICT-15l (233c6524), cell 24, and
# ICT-15-EnjeuBattery (a9e0d334), cell 31, were rejected within the hour for « une annexe de
# contrôle absente de la SOURCE » that neither page holds. The end of the notebook is now said.
END_OF_DELIVERABLE = (
    "## FIN DU LIVRABLE — le carnet s'arrête ici\n"
    "Tout ce qui suit est écrit par le HARNAIS pour toi : annexes, empreintes, différences, "
    "tour précédent, faits mécaniques. Rien de cela n'est dans le carnet. Ne demande jamais "
    "de retirer une annexe : si tu ne trouves pas une phrase dans une cellule de la vue "
    "ci-dessus, elle n'est pas dans le livrable.\n\n")

# Our fingerprints are sha1[:8]; the same shape appears in the notebook views, so a token that
# a legitimate finding may cite is present in the prompt by construction.
_FP_RE = re.compile(r"\b[0-9a-f]{8}\b")


def citation_check(answer: dict, prompt: str) -> dict:
    """A CITED fingerprint must exist in the prompt (vllm#447).

    Measured 16/11 (po-2028:claudish, pair 26820, `notebook-coder-minimax`): the verifier
    cited `b9ce2ddb` / `f6794a99` while the prompt it had received held `d2af8bec` /
    `2a3c17cf`. The substantive finding was right — the cited EVIDENCE was invented.

    An invented citation is worse than no citation: it is checkable, plausible, and it
    decides a reader who does not redo the computation. The control is free (one `in` per
    token) and independent of the model, which is the whole point.

    The verdict is NOT changed: the model's judgement stays its own, and a fabricated
    citation on a real divergence must not launder itself into a pass. The harness records
    the doubt where an operator and the ledger can see it.

    Nothing is skipped in silence (ms#2055 review, 02/12): a `findings` that is not a
    list, a finding that is not an object or a `detail` that is not a string RAISES, and
    the caller records `instrument-error`. Skipped, each of the three read `clean` — the
    same record as "every cited fingerprint was found".
    """
    cited, unknown = [], []
    findings = answer.get("findings", [])
    if not isinstance(findings, list):
        raise TypeError(f"findings is {type(findings).__name__}, not a list")
    for i, f in enumerate(findings):
        if not isinstance(f, dict):
            raise TypeError(f"findings[{i}] is {type(f).__name__}, not an object")
        detail = f.get("detail")
        if not isinstance(detail, str):
            raise TypeError(f"findings[{i}].detail is {type(detail).__name__}, not a string")
        tokens = _FP_RE.findall(detail)
        cited.extend(tokens)
        bad = sorted({t for t in tokens if t not in prompt})
        if bad:
            f["fabricated_citations"] = bad
            unknown.extend(bad)
    return {"cited": len(cited), "unknown": sorted(set(unknown)),
            "status": "suspected-fabrication" if unknown else "clean"}


def recorded_citation_check(answer: dict, prompt: str) -> dict:
    """`citation_check` as stage 4 records it — on a COPY of the answer.

    `citation_check` marks the findings it is handed. The marked object is not the one
    kept: the driver copies `findings` out of this trace (nb_coder_driver.py, stage4_verify)
    and hands them back to both models at the next round, so a mark on the stored answer
    would be a harness note inside a model-facing prompt. The doubt stays beside the
    verdict (`marked` ties each invented token to its cell), and the models keep reading
    the verifier's own words.

    The guard never becomes the verdict: on an answer of a shape it cannot read, it says
    so (`instrument-error`) — never `clean`, and never an exception that would replace a
    verdict the model earned. The verdict is written by `main` from the stored answer,
    which this function never touches.
    """
    try:
        judged = copy.deepcopy(answer)
        chk = citation_check(judged, prompt)
        chk["marked"] = [{"cell": f.get("cell"), "fabricated_citations": f["fabricated_citations"]}
                         for f in judged.get("findings") or []
                         if isinstance(f, dict) and f.get("fabricated_citations")]
        return chk
    except Exception as exc:
        return {"status": "instrument-error", "error": f"{type(exc).__name__}: {exc}"[:200]}


def built_outputs_annex(nb_path: Path) -> dict:
    """Spec mode (20/11, IT08 CoursIA#27460): the DELIVERABLE's own displayed outputs.

    `build_view` shows cell SOURCES only, and spec mode drops the digest + diff annexes (a
    [SPEC] twin has no outputs to compare with). Without this annex the verifier judges
    "expected value DISPLAYED by a real output" on code alone. Measured: #27460 rejected with
    "no output, no execution count, no kernel metadata visible" on a notebook whose 10 code
    cells had all executed. Any cut is DECLARED in the text (a silent cut fabricates findings).
    """
    nb = json.loads(nb_path.read_text(encoding="utf-8"))
    meta = nb.get("metadata") or {}
    rows, budget = [], TOTAL_TEXT_CAP
    for i, c in enumerate(nb.get("cells") or []):
        if c.get("cell_type") != "code":
            continue
        outs = [o for o in (c.get("outputs") or []) if isinstance(o, dict)]
        text = cell_output_text(c)
        room = max(0, min(len(text), CELL_TEXT_CAP, budget))
        shown = text[:room]
        if room < len(text):
            shown += f"…[tronqué : {len(text) - room} caractères non affichés]"
        budget -= room
        row = {"cell": i, "execution_count": c.get("execution_count"),
               "types": sorted({o.get("output_type") for o in outs}),
               "bytes": len(text), "text": shown}
        witness = nbcd.nontext_witness(c)     # outside every cut, like the diff annex
        if witness:
            row["nontext"] = witness
        rows.append(row)
    return {"kernelspec": (meta.get("kernelspec") or {}).get("name"),
            "language_version": (meta.get("language_info") or {}).get("version"),
            "cells": rows}


SPEC_TASK = (
    "## Ta tâche — création depuis une spec\n"
    "Il n'existe AUCUN carnet d'origine : la SOURCE ci-dessus est le jumeau de spec généré "
    "par le harnais (une cellule `[SPEC cellule i — type]` par ligne du plan de l'issue). "
    "Tout le contenu du LIVRABLE est nouveau par construction : ne le rejette jamais pour "
    "cette seule raison.\n"
    "1. **Plan réalisé ?** La cellule i du LIVRABLE réalise-t-elle la cellule [SPEC] i "
    "(même type, rôle décrit tenu) ? Une cellule [SPEC] non réalisée est un `major`. "
    "Le nombre de cellules et leur type sont IMPOSÉS par le plan (le gate "
    "`verify_structure_create` les compare mécaniquement) : un constat qui exige une "
    "cellule EN PLUS ou EN MOINS est inexécutable — dis QUELLE cellule existante doit "
    "porter le contenu, jamais une cellule à créer.\n"
    "2. **Attendus affichés ?** Chaque valeur, statut ou propriété que l'issue déclare "
    "attendu est-il AFFICHÉ par une sortie réelle d'une cellule code du LIVRABLE, et "
    "exact ? Recalcule ce qui peut l'être à la main. Une valeur annoncée dans la prose sans "
    "sortie qui la montre, ou contredite par une sortie, est un `major`.\n"
    "3. **Exactitude** : aucune affirmation fausse dans la prose ; aucune source, citation "
    "ou numéro de page que l'issue ne fournit pas ; aucun code qui triche (valeur codée "
    "en dur présentée comme calculée, assertion qui ne teste rien).\n"
    "4. **Conventions** : en-tête sans référence de coordination, stubs d'exercice "
    "exécutables avec valeur neutre (pas d'exception levée), pied de provenance en "
    "dernière cellule markdown, prose en français sans caractère d'alphabet étranger.\n\n"
)


TWIN_REFERENCE_HEAD = (
    "## SOURCE — sorties de RÉFÉRENCE (code et TEXTE réellement affiché par le jumeau)\n"
    "La vue SOURCE ci-dessus ne montre que le CODE des cellules. Voici, pour chaque cellule "
    "code de la SOURCE, son code et le texte qu'elle affiche RÉELLEMENT : c'est la référence "
    "des valeurs à reproduire — la même que le producteur a lue. Une valeur que le LIVRABLE "
    "cite comme « référence Python » est VÉRIFIABLE dès que son texte figure ici : ne la "
    "rejette jamais comme « absente de la SOURCE » sans l'avoir cherchée dans cette "
    "section. À l'inverse, une valeur attribuée au jumeau et absente de ces sorties est un "
    "constat. Une coupe est toujours déclarée (« …[sortie coupée : N caractères] », « vue "
    "de référence coupée ») : le producteur a lu la même vue, donc ce qui est coupé n'a été "
    "vu par personne — une valeur attribuée au jumeau depuis une zone coupée n'a pas pu être "
    "lue, c'est un constat.\n\n")


# ms#1974: the DELIVERABLE is what the verdict judges, so its view gets its own, larger budget.
# Measured: CoursIA#28944 (46 cells) stopped at 36 cells whole at 120 000 characters, the exact-
# comparison cells 36 and 38 indexed, not shown; CoursIA#29181 (73 cells, 144 825 characters
# whole) stopped at 55, and the verifier wrote « Le contenu de la cellule 69 n'est pas affiché
# dans la vue du livrable ». The source view keeps build_view's default (120 000).
VERIFY_BUILT_VIEW_CAP = 200_000


def prior_cited_cells(prior: dict | None) -> list[int]:
    """The cells the previous round named: its findings AND the builder's addressed /
    contested answers (each one a claim about a cell this round must counter-check)."""
    if not isinstance(prior, dict):
        return []
    named = []
    for key in ("findings", "addressed", "contested"):
        items = prior.get(key)
        if isinstance(items, list):
            named.extend(items)
    return nbcd.cited_cells(named)


def issue_tolerance_cells(issue: dict | None) -> list[int]:
    """The cells the spec's `## Tolerances` table names (ms#1974 point 1): what the grain is
    asked to prove. Measured on CoursIA#28944: the exact comparisons of cells 36 and 38 sat in
    the range a 120 000-character view cut. No table, no body, or a body the parser chokes on
    -> [] (the view stays what it was)."""
    body = (issue or {}).get("body")
    if not body:
        return []
    try:
        rows = nbcd._load_integrate_module().parse_spec_tolerance_rows(body)
    except Exception:  # the view is a reading aid, it never crashes a verdict
        return []
    return sorted(i for i in rows if isinstance(i, int) and i >= 0)


def verifier_lead(prior: dict | None, issue: dict | None) -> tuple[list[int], str | None]:
    """The cells shown first and whole, and the header naming where they come from: the
    previous round's cells, then the spec's tolerance cells not already among them."""
    cited = prior_cited_cells(prior)
    extra = [i for i in issue_tolerance_cells(issue) if i not in cited]
    if not extra:
        return cited, None
    if not cited:
        return extra, "nommées par la table Tolérances de la spec"
    return cited + extra, ("citées au rond précédent, puis celles nommées par la table "
                           "Tolérances de la spec")


def verifier_views(src_p: Path, built_p: Path, prior: dict | None,
                   issue: dict | None = None) -> tuple[str, str]:
    """The verifier's two source views: the cells the previous round named and the cells the
    spec's tolerance table names, first and whole (both sides — a port keeps its source's cell
    indexes), and the deliverable on its own budget. With neither, and a deliverable under
    120 000 characters, both views are exactly the plain build_view."""
    lead, note = verifier_lead(prior, issue)
    return (nbcd.build_view(src_p, cited=lead, lead_note=note),
            nbcd.build_view(built_p, max_chars=VERIFY_BUILT_VIEW_CAP, cited=lead,
                            lead_note=note))


def verify_prompt(issue: dict, src_view: str, built_view: str, facts: dict,
                  conventions: str, src_digest: list[dict] | None = None,
                  built_digest: list[dict] | None = None,
                  diffs: list[dict] | None = None, mode: str = "source",
                  built_outputs: dict | None = None, prior: dict | None = None,
                  modules: list[dict] | None = None, twin_view: str = "") -> str:
    """``modules`` (23/11 soir): the SOURCE's local .py modules, the SAME renderings the
    builder's creation and revision prompts carry. Without them the verifier reads less
    than the builder and can only reject a faithful reimplementation as unverifiable
    (CoursIA#27742: « ne peut pas être vérifié, à partir de la SOURCE fournie »).

    ``twin_view`` (23/11 soir, fournée o7): the SOURCE's code cells with the text they
    really display — the reference the builder reads (`twin_reference_view`, 22/11). Before,
    the verifier's only source outputs were the diff annex: 12 000 characters shared by
    every differing cell, i.e. spent on the first few. A value the deliverable cited from
    a later cell was then « absent de la SOURCE » (CoursIA#28206: three rounds maintained
    on « mixture programmes L = [0. 0. 0. 0. 1.] », a stored output the builder quoted
    verbatim)."""
    spec = mode == "spec"
    annex = ""
    if spec:
        modules = None      # a [SPEC] twin imports nothing local
        twin_view = ""      # a [SPEC] twin displays nothing
        # 20/11 --from-spec: digests/diffs against a [SPEC] twin are noise (every cell
        # "edited", every source digest empty). The views show SOURCES only, so the
        # deliverable's outputs come in their own annex (IT08 #27460: rejected as
        # "no output visible" on a fully executed notebook).
        src_digest = built_digest = diffs = None
        if built_outputs is not None:
            annex += ("## Annexe sorties du LIVRABLE — texte affiché par cellule code\n"
                      "Les vues ci-dessus ne montrent que le CODE des cellules. Voici, pour "
                      "chaque cellule code du LIVRABLE, son compteur d'exécution, les types de "
                      "sortie et le TEXTE réellement affiché (images : le champ `nontext`, "
                      "jamais coupé, donne leur empreinte et, pour un SVG, ce qu'il dessine). "
                      "C'est sur ce texte que tu juges le point 2 (attendus affichés). Une "
                      "coupe est toujours signalée par `[tronqué : …]`.\n"
                      f"{json.dumps(built_outputs, ensure_ascii=False, indent=1)}\n\n")
    if src_digest is not None and built_digest is not None:
        annex += ("## Annexe sorties — empreintes par cellule code (source | livrable)\n"
                  "Chaque entrée : cell, n=nombre de blocs de sortie, types, bytes, "
                  "sha=empreinte du TEXTE CONCATÉNÉ de la cellule (pas de l'empreinte d'un "
                  "bloc : la frontière de tampon d'un print n'est pas une différence de "
                  "contenu). Une cellule code non éditée dont l'empreinte change entre SOURCE "
                  "et LIVRABLE = sorties réellement altérées. Une cellule code de la SOURCE "
                  "absente du LIVRABLE = contenu perdu.\n"
                  f"SOURCE :\n{json.dumps(src_digest, ensure_ascii=False)}\n\n"
                  f"LIVRABLE :\n{json.dumps(built_digest, ensure_ascii=False)}\n\n")
    if diffs:
        annex += ("## Annexe différences — texte de sortie, cellule par cellule\n"
                  "Pour chaque cellule dont le texte affiché diffère, les DEUX textes sont "
                  "donnés. `kind` : `edited` = le code source de la cellule a changé (l'issue "
                  "demandait cette édition, donc la sortie DOIT changer) ; `outputs-changed` = "
                  "le code est identique mais la sortie a changé (à justifier) ; `added` / "
                  "`removed` = cellule apparue ou disparue. **Juge sur le TEXTE, pas sur le "
                  "fait qu'il diffère** : un changement demandé par l'issue n'est pas une "
                  "altération.\n"
                  "`texte_identique: true` : le harnais a comparé les deux textes caractère par "
                  "caractère, figures mises à part, et ils sont ÉGAUX ; seule la figure diffère "
                  "(PNG d'un côté, SVG de l'autre). N'y relève aucun écart de texte, d'espace ou "
                  "de ligne vide.\n"
                  "Les lignes `[affichage non textuel …]` du champ `nontext` sont les sorties "
                  "non textuelles de la cellule (images), lues par le harnais dans le carnet "
                  "exécuté et jamais coupées : empreinte des octets, puis pour un SVG son "
                  "canvas, ses éléments et ses étiquettes.\n"
                  f"{json.dumps(diffs, ensure_ascii=False, indent=1)}\n\n")
    if prior:
        # 20/11 review loop: the deliverable was REVISED after a reject. Without its own
        # previous findings the verifier re-judges blind and can move the goalposts; with
        # them it checks each one was really fixed — the builder's answer stays a claim.
        operator_round = prior.get("round") == "operator"
        de = "de l'OPÉRATEUR de la lane" if operator_round else "du producteur"
        qui = "l'OPÉRATEUR de la lane" if operator_round else "le producteur"
        annex += (f"## Tour précédent — tes constats et la réponse {de}\n"
                  "Ce carnet a été RÉVISÉ après ton rejet précédent. Voici tes constats "
                  f"(`findings`) et ce que {qui} affirme en avoir fait (`addressed`) ou "
                  "conteste (`contested`). Ce sont des AFFIRMATIONS : vérifie chacune sur le "
                  "LIVRABLE et ses sorties. Un constat réellement traité ne se répète pas ; un "
                  "constat contesté à tort se maintient, preuve à l'appui ; un défaut introduit "
                  "par la révision est un constat comme un autre.\n"
                  # 03/12 (#5098): the contest was arbitrated by nobody — the producer
                  # contested the same major twice and each round cost a full re-execution
                  # and a verify. The verifier now RULES on each contested claim, against
                  # the conservation clauses of its own reference, and says the ruling out.
                  "**Arbitrage des contestations** : chaque entrée de `contested` affirme "
                  "qu'un constat est faux. Tranche chacune et dis-le dans `contests` : "
                  "`upheld` (tu ACCUEILLES la contestation — le constat était un faux "
                  "positif, ne le reproduis pas) ou `rejected` (tu la REFUSES — le constat "
                  "tient). Avant d'accueillir une contestation, confronte-la aux clauses de "
                  "CONSERVATION de ta référence (en mode SPEC : les clauses Objet et "
                  "Acceptation ; en mode SOURCE : le carnet d'origine et les critères "
                  "d'acceptation, ton point « contenu perdu ») : une contestation qui "
                  "contredit une clause de conservation est refusée, et tu cites la clause "
                  "dans `detail`. MAIS une clause de conservation ne peut jamais fonder un "
                  "`rejected` quand le seul placement qu'elle laisse est physiquement "
                  "impossible : le nombre de cellules et leur type sont imposés (en mode "
                  "SOURCE par le gate `verify_structure_create`, en mode SPEC par le plan), "
                  "donc « une nouvelle cellule finale » n'existe pas. Une contestation qui "
                  "nomme cette impossibilité s'accueille, ou se refuse en nommant dans "
                  "`detail` le placement EXÉCUTABLE qui satisfait la clause (le contenu en "
                  "pied d'une cellule EXISTANTE, la dernière, sous sa navigation) — et tu "
                  "exiges alors ce placement-là. Un constat contesté qui tient reste un "
                  "constat : il ne disparaît pas parce que le producteur a plaidé.\n"
                  # 04/12 (#5114 ask 2): the operator runs the grain and sees what the
                  # builder does not (the harness, the gates); its word is not proof, but its
                  # measured structural constraint outranks the verifier's reading.
                  + ("Cette réponse vient de l'OPÉRATEUR, pas du producteur : `addressed` "
                     "décrit sa retouche mécanique du carnet, et `contested` sa propre "
                     "contestation d'un constat. Arbitre-la sur les faits mécaniques "
                     "(structure, exécution), jamais sur l'autorité de son auteur.\n"
                     if operator_round else "")
                  + f"{nbcd._cut(json.dumps(prior, ensure_ascii=False, indent=1), 12000, 'tour précédent')}\n\n")
    return (
        "MODE VÉRIFICATION — tu es le vérificateur INDÉPENDENT d'un carnet produit par un autre "
        "agent. Tu n'as pas produit ce carnet et tu ne dois croire AUCUNE de ses affirmations : "
        + ("ta référence est la SPEC de l'issue (plan des cellules, attendus testables, "
           "interdits) ; le carnet est une CRÉATION, sans carnet d'origine.\n\n" if spec else
           "ta référence est la SOURCE (carnet d'origine) et les critères d'acceptation de "
           "l'issue.\n\n")
        + f"## Issue — critères d'acceptation\nTITRE : {issue['title']}\n\n"
        f"CORPS :\n{nbcd._cut(issue['body'], nbcd.ISSUE_BODY_CAP, 'corps de l issue')}\n\n"
        # The build prompts have carried the thread tail all along; this prompt did not, and
        # an acceptance amendment lives in the THREAD (24/11, CoursIA#28079: the 11:52Z
        # amendment struck the "arithmetic parity" ground the 12:29Z and 00:33Z rejects rested
        # on). The thread is filtered by WORD, not by account (fetch_issue voices="non-bot",
        # thread_voice_kept): an amendment, an [OVERRIDE] or an [ASK] is rendered whatever the
        # account, a lifecycle word never is. The prompt must say so — the text below described
        # the old account sort (review 6104883650, W1), and a model reading "[ASK]" without
        # this could weigh an agent's open question like an acceptance amendment.
        + (f"## Fil de l'issue — extrait récent (parole d'acceptation)\n"
           "Ce fil est trié par la parole, pas par le compte. Y figurent : un amendement "
           "d'acceptation ; une consigne marquée `[OVERRIDE]` ; une question marquée `[ASK]` ; "
           "et ce qu'écrit un compte humain. N'y figurent pas les mots de cycle d'un agent de "
           "production (`[CLAIMED]`, `[RELEASED]`, `[DELIVERED]`, `[INFO]`).\n"
           "- Un amendement d'acceptation ou une consigne `[OVERRIDE]` fait foi comme le "
           "corps : un motif qu'il déclare non recevable ne fonde pas un rejet.\n"
           "- Un `[ASK]` est une question OUVERTE, de la part de qui qu'elle vienne : il "
           "demande, il ne décide pas. Il ne modifie ni les critères ni l'acceptation, et tu "
           "n'as pas à y répondre.\n"
           "- Ce qu'un compte bot écrit hors de ces marqueurs n'atteint pas ce fil. Une "
           "affirmation de fait d'un agent de production reste à contre-vérifier comme les "
           "faits mécaniques, marqueur ou pas.\n"
           f"{nbcd._cut(issue['comments'], 8000, 'fil de l issue', tail=True)}\n\n"
           if issue.get("comments") else "")
        + (f"## Conventions de livraison (imposées)\n{conventions}\n\n" if conventions else "")
        + (f"## SOURCE — jumeau de spec (plan imposé, généré par le harnais)\n{src_view}\n\n"
           if spec else
           f"## SOURCE — carnet d'origine (branche main, RÉFÉRENCE)\n{src_view}\n\n")
        + (TWIN_REFERENCE_HEAD + f"{twin_view}\n\n" if twin_view else "")
        + nbcd.local_module_verifier_block(modules)
        + f"## LIVRABLE — carnet produit (À VÉRIFIER)\n{built_view}\n\n"
        + END_OF_DELIVERABLE
        + annex
        + "## Faits mécaniques du harnais (des AFFIRMATIONS du producteur — à contre-vérifier "
        "sur les deux vues, jamais à croire sur parole)\n"
        f"{json.dumps(facts, ensure_ascii=False, indent=1)[:6000]}\n\n"
        + (SPEC_TASK if spec else
        "## Ta tâche\n"
        "1. **Contenu perdu ?** Une cellule, un bloc de code ou une sortie de code de la SOURCE "
        "a-t-il disparu du LIVRABLE sans que l'issue le demande ?\n"
        "2. **Contenu inventé ?** Le LIVRABLE contient-il du texte ou du code absents de la "
        "SOURCE et non justifiés par les critères d'acceptation ?\n"
        "3. **Critères satisfaits ?** Les gestes du LIVRABLE satisfont-ils les critères "
        "d'acceptation de l'issue ?\n"
        "4. **Conventions** : juge-les sur ce que le LIVRABLE introduit ou modifie. En-tête sans "
        "référence de coordination dans les cellules éditées, sorties réelles non éditées (pour "
        "les cellules NON éditées, même sha dans l'annexe ; pour les cellules éditées, juge le "
        "texte de l'annexe différences). La note de provenance en pied n'est exigée que si "
        "l'issue l'impose explicitement.\n"
        "5. **Calcul réel ?** Un nom porte sur un code qui le tient. Sont des `major` : un "
        "algorithme nommé (SAC, DDPG, PPO…) dont le code est une autre règle, ou la même règle "
        "sous deux noms ; une structure annoncée (mémoire de rejeu, réseau, critique) réduite à un "
        "compteur ou jamais relue ; un problème si facile que toute politique y obtient le même "
        "score, alors que la prose commente un apprentissage. Une version réduite est recevable "
        "quand le texte donne le nom de ce qui est réellement codé. Quand la cellule affiche les "
        "mêmes valeurs que la SOURCE, dire que son algorithme est faux demande une preuve : un "
        "petit cas, écrit dans `detail`, où le code et la définition rendent deux valeurs "
        "différentes. Sans ce cas, c'est un `minor`.\n\n")
        + "## Périmètre — ce qui ne justifie PAS un rejet\n"
        # ICT-15h (844d09d6) and MIMO-04 (7bf02bea), 29/12: « ne compile pas » on two cells the
        # kernel had just run, `{:6}/{ }` and `(s > 0.0) as usize`.
        "- **« Cette cellule ne compile pas »** : le champ `execution` des faits mécaniques est "
        "écrit par le noyau, jamais par le producteur. Une cellule à `ok: true` a compilé et "
        "tourné telle qu'elle est livrée, et ses sorties viennent de ce code : n'écris ni qu'elle "
        "ne compile pas, ni que ses sorties viennent d'ailleurs. Une ligne commentée, un indice "
        "d'exercice ou une cellule à `ok: false` restent à juger.\n"
        "- Un défaut de convention **déjà présent à l'identique dans la SOURCE**, hors des "
        "cellules que le livrable édite : signale-le en `minor` seulement (le grain ne répare "
        "pas la série ; un balayage dédié s'en charge).\n"
        "- La **divergence de valeurs STOCHASTIQUES** : quand la SOURCE tire ses données d'un "
        "générateur numpy (Monte-Carlo, trajectoires, `default_rng`/PCG64), le jumeau C# ne "
        "peut PAS reproduire les mêmes nombres — personne ne le peut, c'est la raison d'être "
        "de la convention du dépôt (jumeaux mergés ICT-15 et 15h, #27734) : un RNG C# seedé "
        "(xorshift64*), le PROTOCOLE porté (même graine déclarée, même loi, même taille "
        "d'échantillon, mêmes seuils, même structure de verdict). Juge la parité du PROTOCOLE "
        "et les quantités DÉTERMINISTES (identiques au dernier chiffre affiché) ; une "
        "quantité stochastique qui diverge de la source — signe compris, partielles near-zero "
        "comprises, profits de simulation compris — n'est PAS un motif de rejet quand le "
        "protocole est porté et l'écart nommé en prose. Rejette en revanche, et fermement : "
        "une valeur stochastique non calculée, une cellule « indisponible » ou « non calculé », "
        "ou une prose qui affirme une mesure absente des sorties réelles.\n"
        "- Les **lignes qu'un autre programme écrit dans la SOURCE** : journal d'une bibliothèque "
        "Python (`Using cpu device`, `Wrapping the env…`, `Sampling 4 chains…`), avertissement "
        "Python, journal de `lake build`, nom de type (`<class 'int'>`). Un jumeau qui n'exécute pas "
        "ce programme ne les imprime pas : leur absence n'est ni un contenu perdu ni un écart de "
        "texte, même si l'issue demande les sorties au caractère près. Recopiées dans un littéral, "
        "elles sont un `major`.\n"
        "- Les **valeurs d'une figure** déjà affichées en texte par le carnet et égales à celles de "
        "la SOURCE (même empreinte, ou `texte_identique: true`) : la comparaison au jumeau est leur "
        "seconde voie. Ne demande pas un autre calcul de ces valeurs-là ; relève en revanche une "
        "étiquette ou une courbe qui ne suit pas les valeurs affichées.\n"
        "- Les **références de coordination retirées des cellules** : la garde du dépôt refuse "
        "`EPIC #`, `see #`, `part of #` et `lane` DANS LES CELLULES du carnet — leur retrait "
        "du corps est imposé par le harnais (la provenance vit en pied de la dernière cellule). "
        "Ne le compte jamais comme contenu perdu.\n"
        "- Le **nombre et le type des cellules sont IMPOSÉS** : en création le gate "
        "`verify_structure_create` exige le même compte et la même signature de types que la "
        "SOURCE (hors création, le compte et les types que le plan a fixés) ; et une révision "
        "ne réécrit qu'une cellule EXISTANTE. Un constat qui exige une cellule EN PLUS ou EN "
        "MOINS est donc inexécutable : formule-le comme une EXIGENCE DE CONTENU — où, dans "
        "la dernière cellule, se place l'attestation (en pied, sous sa navigation) — jamais "
        "comme une cellule à créer. Forme approuvée CoursIA#29805 (PR #30292 : attestation "
        "ajoutée sous la navigation de la dernière cellule, zéro constat) ; mesuré "
        "CoursIA#30168, 04/12 : rejets « placer l'attestation dans une nouvelle cellule "
        "finale distincte » — impossible par construction — et oscillation entre deux "
        "cellules d'un tour à l'autre.\n"
        "- La **procédure de la chaîne** : claim, publication via l'App de lane, usage de MCP "
        "papermill, `model_used`, validations C.1/C.2/B.0, approbation du coordinateur. Ces "
        "étapes ne sont pas observables sur les deux vues ; le harnais (traces, gates, "
        "exécution réelle) et le coordinateur les attestent avant merge. Leur absence de ce "
        "dossier ne prouve rien : ne rejette jamais pour ce motif, au plus un `minor`.\n"
        "- Les **artefacts d'intégration du dépôt** : enregistrement de la paire dans "
        "`twin_pairs.d/` avec sa première attestation, bloc `CATALOG-STATUS` du jumeau, "
        "**l'arête de navigation entrante sur le jumeau source** (le lien « Version C# » / "
        "« jumeau C# » ajouté à sa cellule de navigation, markdown seul) et la **ligne "
        "README** du dossier. Le harnais les écrit au stage PR, APRÈS ton verdict (commit "
        "d'intégration, rescel de la paire, replay des gardes avant push) : ils n'existent "
        "pas encore au moment où tu juges, et le producteur ne peut pas les produire dans "
        "le carnet. Un critère d'issue qui réclame l'un de ces gestes est donc satisfait "
        "par le harnais, jamais par le carnet : ne rejette jamais pour ce motif, au plus "
        "un `minor`.\n"
        "- Le fait que les faits mécaniques soient des affirmations du producteur : ils sont "
        "prévus pour être contre-vérifiés sur les deux vues, et c'est ce que tu fais ; leur "
        "seule présence ne suffit ni à approuver ni à rejeter.\n"
        "- Un **exercice que la SOURCE laisse en TODO** (`# TODO etudiant`, sortie « Exercice à "
        "compléter ») n'est pas une mesure attendue du port : un stub compilable est le port "
        "CORRECT. Ne rejette jamais parce que la valeur n'est pas calculée, et ne demande pas "
        "de résoudre l'exercice — la solution appartient à l'étudiant, pas au grain (mesuré "
        "CoursIA#28208 : le vérificateur a réclamé huit fois une bisection que la source "
        "n'exécute pas).\n"
        "- Une valeur **MESURÉE** qui s'écarte d'un **seuil théorique** n'est un défaut que si "
        "la SOURCE affiche ce seuil théorique. Juge la parité contre le jumeau, jamais contre "
        "l'énoncé analytique : un détecteur à horizon fini peut légitimement basculer ailleurs "
        "que le mur exact, et afficher cet écart est alors la preuve de la mesure, pas une "
        "faute.\n"
        "- Un **stub qui conserve les commentaires de guidage de la SOURCE** (étapes, "
        "« indice : … ») reste le port FIDÈLE : la convention bannit la **solution ou le "
        "résultat révélé**, et autorise explicitement les valeurs attendues en commentaire. "
        "N'invente pas un critère plus strict (« sans solution ni indice ») : il rend le port "
        "fidèle impossible et fait osciller le grain (mesuré CoursIA#28208, 23/11 : trois "
        "rejets citant une formule d'acceptation absente de toute convention).\n"
        "- Une **valeur CITÉE par le LIVRABLE comme une référence de la SOURCE** : elle se "
        "vérifie dans la section « sorties de RÉFÉRENCE », qui porte le texte réellement "
        "affiché par le jumeau. Une valeur qui s'y trouve est VÉRIFIABLE — la déclarer "
        "« absente de la SOURCE » sans l'y avoir cherchée est un faux constat, et le "
        "producteur qui la cite exactement a raison. Mesuré 23/11, fournée o7, "
        "CoursIA#28206 : rejet maintenu trois tours (« la SOURCE fournie ne contient pas "
        "cette sortie ») sur une sortie stockée en entier dans le jumeau.\n"
        "- Le **tableau « Cellules à porter » de l'issue est INDICATIF** : sa colonne "
        "Archetype est une « classification voltron heuristique » et sa colonne « Équivalent "
        ".NET » est « indicative, à affiner par le producteur » (verbatim des specs parité). "
        "Jugent seuls : les clauses Objet et Acceptation, et la parité avec la SOURCE.\n"
        "  · Une cellule que la SOURCE **exécute** et dont elle affiche les sorties ne peut "
        "pas être rendue par un stub, même si l'archetype dit « exercice » : la stubber "
        "détruit la parité numérique qu'exige l'Acceptation, et exiger les deux est "
        "contradictoire. Le quota d'exercices (≥ N) se satisfait sur les cellules d'exercice "
        "RÉELLES du jumeau (titres « Exercice N », `# TODO etudiant`). Mesuré 23/11, fournée "
        "o15, CoursIA#27741 : 3 findings majeurs « stub exigé » sur des cellules que la "
        "source exécute (`centre_m`, `predire_recolle`, `session_bookmaker`).\n"
        "  · La ligne d'Acceptation « Exercices répertoriés par l'inventaire : N (>= K, OK) » "
        "est le COMPTE de l'inventaire mécanique, pas un quota de N : l'exigence est K (« au "
        "moins K exercices », clause Objet). Un livrable qui porte K exercices RÉELS de la "
        "source ou plus satisfait la clause ; ne l'écris jamais « quota non atteint », et ne "
        "compte jamais comme exercices manquants les cellules que la source exécute. Mesuré "
        "23/11, fournée o22, CoursIA#27742 : rejet maintenu « le quota de cinq n'est donc pas "
        "atteint » sur trois exercices réels, l'issue exigeant « au moins trois » et "
        "classant à tort `regime_r0` / `regime_r1` comme exercices.\n"
        "  · Une figure rendue selon la convention maison (SVG, pattern "
        "Graphique/Formatter) alors que la colonne « Équivalent .NET » nomme un package "
        "(ScottPlot…) n'est PAS un rejet : la colonne est indicative, la convention est "
        "binding. Mesuré 23/11, fournée o15, CoursIA#27742 (rejet « ScottPlot non utilisé » "
        "alors que les jumeaux ICT-15f/15i mergés dessinent en SVG).\n"
        "- Une **RÉIMPLÉMENTATION fidèle d'un module local** : la SOURCE appelle des "
        "fonctions définies dans les modules ci-dessus (`spectral_summary`, "
        "`sensitivity_distribution`, …) ; un LIVRABLE qui réécrit en C# la MÊME définition "
        "— mêmes entrées, mêmes paramètres, même quantité mesurée, mêmes sorties — n'est PAS "
        "une substitution, et l'absence d'appel de bibliothèque n'est pas un constat. "
        "Compare la définition et le port ligne à ligne AVANT de trancher ; rejette seulement "
        "une AUTRE méthode qui mesure autre chose, en la nommant. Mesuré 23/11, fournée "
        "o18, CoursIA#27742 : rejet « le degré du graphe des transitions observées ne peut "
        "pas être vérifié … comme équivalent » alors que `local_sensitivity` compte "
        "exactement ces voisins.\n\n"
        "Rends UNIQUEMENT un bloc ```json :\n"
        '{"verdict":"approve|reject","findings":[{"cell":<index du LIVRABLE>,"severity":"major|minor",'
        '"detail":"..."}],"contests":[{"cell":<index>,"ruling":"upheld|rejected","detail":"..."}],'
        '"checked":["..."]}\n'
        '`contests` est FACULTATIF : il ne porte que les contestations que tu as arbitrées '
        '(une par entrée de `contested` du tour précédent).\n'
        'Réponds "reject" si un contenu du LIVRABLE a été perdu ou inventé hors du geste demandé, '
        'ou si un critère d\'acceptation n\'est pas satisfait PAR LE LIVRABLE ; "approve" sinon. '
        'Base chaque constat sur les deux vues.'
    )


async def call_verifier(args, prompt: str) -> tuple[dict, float]:
    sk_params = StdioServerParameters(
        command=str(nbcd.SK_PY), args=[str(nbcd.SK_DIR / "sk_agent.py")],
        env=nbcd.sk_child_env(), cwd=str(Path(args.out_dir)))
    t0 = time.time()
    async with stdio_client(sk_params) as (read, write):
        async with ClientSession(read, write) as session:
            await session.initialize()
            spec = nbcd.agent_spec_for(args.agent, getattr(args, "model", None),
                                       args.max_tokens, 0.2)
            res = await session.call_tool(
                "call_agent",
                {"prompt": prompt, "agent": args.agent, "timeout": args.timeout,
                 "include_steps": False, "agent_spec": json.dumps(spec)},
                read_timeout_seconds=timedelta(seconds=args.timeout + 120))
            raw = "\n".join(getattr(c, "text", "") for c in res.content)
    try:
        return json.loads(raw), round(time.time() - t0, 1)
    except Exception:
        return {"response": raw}, round(time.time() - t0, 1)


# 21/11 CoursIA#27848 (Complexity-07c): the critic spent the WHOLE 32 768-token output
# budget (usage.completion_tokens == 32 768) and its visible JSON stopped mid-findings
# (4 326 chars) -> error:unparsable -> verify-error, i.e. a whole grain relaunch for an
# answer that only needed to be shorter. Same one-retry contract as the cloud empty.
TRUNCATED_NOTE = (
    "\n\nNB : une tentative précédente a épuisé tout son budget de sortie et sa réponse a "
    "été coupée avant la fin du JSON. Réfléchis nettement plus court, ne recopie aucune "
    "sortie, une ou deux phrases par constat, puis rends directement le bloc ```json.")


def _has_verdict(ans) -> bool:
    return isinstance(ans, dict) and ans.get("verdict") in ("approve", "reject")


def budget_exhausted(env: dict, max_tokens: int) -> bool:
    """The answer's own tokens reached the output budget, as sk-agent reports them."""
    ct = (env.get("usage") or {}).get("completion_tokens")
    return (isinstance(ct, (int, float)) and not isinstance(ct, bool)
            and int(ct) >= int(max_tokens))


def verify_retry_reason(env: dict, max_tokens: int) -> str:
    """Why ONE retry is owed, or "" — an error envelope never gets one (call failure),
    except sk-agent's own "empty model response" error, which is the empty case itself.

    22/11: sk-agent now reports a content-less answer as an ERROR envelope, not as a 200
    with empty text, so the empty retry above never fired: 4 of 49 conveyor verdicts
    (#27780, #27781, #27885, #27893) died on it, two of them with completion_tokens at
    the 32 768 budget -- the critic thought until the cap and wrote nothing visible. The
    driver already retries that error once (``empty model response`` at attempt 0)."""
    if env.get("error"):
        if not str(env["error"]).startswith("empty model response"):
            return ""
        return "truncated" if budget_exhausted(env, max_tokens) else "empty-response"
    text = (env.get("response") or "").strip()
    if not text:
        return "empty-response"
    if budget_exhausted(env, max_tokens) and not _has_verdict(nbcd.parse_json_block(text)):
        return "truncated"
    return ""


def main() -> int:
    ap = argparse.ArgumentParser(description="nb-coder independent verifier (stage 4)")
    ap.add_argument("--issue", type=int, required=True)
    ap.add_argument("--source-nb", required=True, help="pristine notebook (origin/main)")
    ap.add_argument("--built-nb", required=True, help="deliverable produced by the harness")
    ap.add_argument("--facts", default=None, help="builder trace JSON (claims to counter-check)")
    ap.add_argument("--conventions", default=str(nbcd.CONVENTIONS))
    ap.add_argument("--agent", default="critic",
                    help="verifier agent — must be a DIFFERENT model from the builder "
                         "(builder = notebook-auditor/Swift; default critic = GLM-5.3)")
    ap.add_argument("--model", default=os.environ.get("NBCODER_VERIFIER_MODEL"),
                    help="model serving this audit turn (#4831, forwarded by the driver's "
                         "--verifier-model) -- overrides the agent preset's model")
    ap.add_argument("--out-dir", default=str(nbcd.VLLM_ROOT / ".tmp/nbcoder"))
    ap.add_argument("--timeout", type=int, default=900)
    # 32 768, not 4 096: the default verifier (critic = GLM-5.3, thinking on) burns the
    # WHOLE output budget reasoning and returns HTTP 200 with zero content — measured
    # 16/11 (vllm#446): 4 096 and 16 000 both die as error:unparsable, 32 000 renders
    # the verdict (28 685 tok in / 756 out). Re-confirmed 17/11 on the #27104 blank
    # creation pass: response_chars 0 at the 4 096 default, driver passes no override.
    ap.add_argument("--max-tokens", type=int, default=32768)
    # 20/11 --from-spec: the --source-nb is a harness-made [SPEC] twin, not an origin
    # notebook — the verifier judges the plan + displayed expectations instead.
    ap.add_argument("--mode", choices=["source", "spec"], default="source")
    ap.add_argument("--target", default=None,
                    help="repo-relative target notebook: scopes a lot issue's [SPEC-DRAFT] "
                         "comments to this grain (same selection as the driver)")
    ap.add_argument("--prior", default=None,
                    help="review loop: JSON of the previous round (findings + the builder's "
                         "addressed/contested answer), shown as claims to counter-check")
    args = ap.parse_args()

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    rec = {"issue": args.issue, "agent": args.agent, "started": utcnow(),
           "model": getattr(args, "model", None),
           "source_nb": args.source_nb, "built_nb": args.built_nb, "mode": args.mode}
    try:
        src_p, built_p = Path(args.source_nb), Path(args.built_nb)
        for p in (src_p, built_p):
            if not p.is_file():
                rec["verdict"] = f"error:input-missing:{p}"
                raise SystemExit(2)
        issue = nbcd.fetch_issue("jsboige/CoursIA", args.issue, nbcd.app_token(Path("d:/CoursIA")),
                                 args.target, voices="non-bot")
        rec["spec_comment"] = issue.get("spec_comment")
        if (issue.get("spec_comment") or {}).get("status") == "none-for-target":
            # the verifier must judge against THIS notebook's plan, never another one's
            rec["verdict"] = "error:no-spec-for-target"
            raise SystemExit(2)
        facts = {}
        if args.facts and Path(args.facts).is_file():
            t = json.loads(Path(args.facts).read_text(encoding="utf-8"))
            facts = {"plan": t.get("plan"), "apply": t.get("apply"),
                     "structure": t.get("structure"), "exec_mode": t.get("exec_mode"),
                     "c2": t.get("c2"),
                     "execution": [{k: e.get(k) for k in ("cell", "ok", "status")}
                                   for e in (t.get("execution") or [])]}
        rec["facts_chars"] = len(json.dumps(facts, ensure_ascii=False))
        conventions = nbcd.read_conventions(args.conventions)
        prior = None
        if args.prior and Path(args.prior).is_file():
            prior = json.loads(Path(args.prior).read_text(encoding="utf-8"))
            rec["prior_round"] = prior.get("round")
        diffs = cell_diffs(src_p, built_p)
        rec["diff_cells"] = [d["cell"] for d in diffs]
        rec["diff_kinds"] = [d["kind"] for d in diffs]
        # The reference the BUILDER reads reaches the verifier too (fournée o7): the twin's
        # code cells with the text they really display. The diff annex alone is 12 000
        # characters for every differing cell — a port differs on all of them, so the last
        # cells' outputs were « [tronqué] » and their values « absents de la SOURCE ».
        twin_view = (nbcd.twin_reference_view(src_p) if args.mode != "spec" else "")
        rec["twin_view_chars"] = len(twin_view)
        src_view, built_view = verifier_views(src_p, built_p, prior, issue)
        rec["views"] = {"source": src_view.split("\n", 1)[0],
                        "built": built_view.split("\n", 1)[0],
                        "cited": prior_cited_cells(prior),
                        "tolerance_cells": issue_tolerance_cells(issue)}
        prompt = verify_prompt(issue, src_view, built_view,
                               facts, conventions,
                               outputs_digest(src_p), outputs_digest(built_p), diffs,
                               mode=args.mode,
                               built_outputs=(built_outputs_annex(built_p)
                                              if args.mode == "spec" else None),
                               prior=prior, twin_view=twin_view,
                               # the verifier reads what the builder read (23/11 soir):
                               # never in spec mode — a [SPEC] twin imports nothing
                               modules=(nbcd.local_modules(str(src_p))
                                        if args.mode != "spec" else None))
        rec["prompt_chars"] = len(prompt)
        env, dt = asyncio.run(call_verifier(args, prompt))
        sent_prompt = prompt       # what the ANSWERING call received: a retry appends a note
        retry = verify_retry_reason(env, args.max_tokens)
        if retry:
            # 18/11 wave-1c: critic (GLM-5.3) returned 200-empty TWICE (308 s and
            # 609 s elapsed) — not the 16/11 token-budget case (32 768 already the
            # default here): cloud-side empties. One retry asking for shorter
            # reasoning, mirroring the driver's empty-response retry; still empty
            # keeps the error:unparsable verdict exactly as before.
            # 21/11 #27848: same single retry when the answer was CUT by the budget
            # (see TRUNCATED_NOTE); a retry cut again ends as error:truncated.
            rec["verify_retry"] = retry
            note = nbcd.RETRY_NOTE if retry == "empty-response" else TRUNCATED_NOTE
            env2, dt2 = asyncio.run(call_verifier(args, prompt + note))
            if (env2.get("response") or "").strip() or env2.get("error"):
                env, dt = env2, round(dt + dt2, 1)
                sent_prompt = prompt + note
        rec["elapsed_s"] = dt
        rec["model_used"] = env.get("model_used")
        rec |= nbcd.served_fields(env)     # what actually served the verifier, when known
        rec |= nbcd.usage_fields(env)      # the verifier call's own tokens (#506 palier 0)
        rec["conversation_id"] = env.get("conversation_id")
        rec["response_chars"] = len(env.get("response") or "")
        # 21/11 MGS-25: the critic call died at 610 s with response_chars 0 and the trace
        # said only "unparsable" -- sk-agent's error text was dropped, so a client timeout
        # (undeclared model budget, 300 s x 2 attempts) could not be told from a cloud
        # empty. The error is kept verbatim (bounded) and names the verdict.
        call_error = str(env.get("error") or "").strip()
        if call_error:
            rec["call_error"] = call_error[:600]
        ans = nbcd.parse_json_block(env.get("response") or "")
        if isinstance(ans, dict):
            # vllm#452 (vllm#447): a fingerprint the verifier CITES was in the prompt it
            # received, or the evidence is invented. Recorded beside the verdict; the
            # verdict and the stored answer are the model's own.
            rec["citation_check"] = recorded_citation_check(ans, sent_prompt)
        rec["answer"] = ans
        if not ans or ans.get("verdict") not in ("approve", "reject"):
            rec["verdict"] = (f"error:call-failed: {call_error[:200]}"
                              if call_error and not rec["response_chars"]
                              else "error:truncated"
                              if rec["response_chars"] and budget_exhausted(env, args.max_tokens)
                              else "error:unparsable")
            rc = 2
        else:
            rec["verdict"] = ans["verdict"]
            rc = 0 if ans["verdict"] == "approve" else 1
    except SystemExit:
        rc = 2
    except Exception as exc:
        rec["verdict"] = f"error:{type(exc).__name__}: {exc}"
        rc = 2
    rec["finished"] = utcnow()
    # 03/12 (#5098): the mint's own outcome -- rc and stderr tail -- travels with the trace,
    # so a 401 here is readable next to the reason the mint died (defect, unreachable, hang).
    rec["token_mint"] = nbcd.token_mint_record()
    trace = out_dir / f"verify-{args.issue}.json"
    trace.write_text(json.dumps(rec, ensure_ascii=False, indent=1), encoding="utf-8")
    print(json.dumps({"verdict": rec.get("verdict"), "trace": str(trace),
                      "findings": (rec.get("answer") or {}).get("findings"),
                      "diff_cells": rec.get("diff_cells"),
                      "elapsed_s": rec.get("elapsed_s"),
                      "model_used": rec.get("model_used"),
                      "citation_check": rec.get("citation_check")}, ensure_ascii=False, indent=1))
    return rc


if __name__ == "__main__":
    sys.exit(main())
