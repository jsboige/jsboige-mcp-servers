#!/usr/bin/env python3
# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Authored here (claim scan before a lot opens) — no jsboige/vllm original. The
# lane-local original (D:/vllm/.tmp/cyc1345/lot41/claim_search_20270101.sh on
# ai-01, 01/01) hard-coded one repository, five file names and the seat's gh
# wrapper; this port parameterises them, reads the comments the search matched,
# names the holder, and refuses to answer when a read fails. This tree is the
# source of truth.
# Harness base is the vllm re-copy @ 7a09e1caec22441d9402ab25a222206c8905bfe1.
# -----------------------------------------------------------------------------
"""Is this exact target already claimed? One read, bodies AND comments, before a lot opens.

Why this tool exists (measured on CoursIA, 01/01). ``nb_coder_candidates.Coverage`` indexes
the TITLE and the BODY of every issue that can name a parity target, and never a comment.
Since the lot format (one issue per lot, one ``[SPEC-DRAFT]`` comment per notebook) the
target path of a lot's pages lives ONLY in those comments: the open lot #35932, held by
another lane, carries 0 occurrence of ``LANGLANDS-09-...-CSharp.ipynb`` in its body and
names it in two comments. A body/title index admits that target, and a second lane writes
the spec of a notebook already spoken for — a spec written, posted, then withdrawn.

Preserved from the lane-local ``claim_search_20270101.sh``:

* l.5-10 — the exact file names, one search each: ``--target``, repeatable (the file name
  of a target, or its path: only the last component is searched for);
* l.12 — ONE ``search/issues`` call per name, ``repo:<repo> <name> in:body,comments,title``:
  the same query here, with the repository a parameter;
* l.13 — what is reported: number, state, issue or PR, title.

What the port adds, each on a measured ground:

* **The search is a candidate generator, never the verdict.** GitHub cuts a hyphenated name
  into tokens: the search for ``ANALYSE-14-Euler-Navier-Stokes-CSharp.ipynb`` returned
  #29533, #17357, #18703 and #35254, which carry one token of the name. A hit is kept only
  when the WHOLE name occurs in its title, its body or one of its comments.
* **Comments are read** (every page, through ``nb_coder_leaf_check.comment_bodies``): that
  is where a lot's spec draft names its page and where the claim markers live.
* **The holder is named** (``[CLAIMED] lane …``, the leaf's own reader): another lane's
  live marker is ``taken``, this lane's own is ``mine``, a trailing ``[RELEASED]`` frees
  the issue, an open issue that names the target without any marker is ``unclaimed``.
* **A read that fails is not an answer.** ``gh`` raises :class:`LiveDataUnavailable`, the
  exit is 2: never ``free`` on a guess (the leaf check's rule, trap 4).
* **Every page is read**, oldest first: the original read one page of twenty.

Read-only. Verdicts, a closed set: ``free``, ``mine``, ``unclaimed``, ``pr-open``, ``taken``.
Exit 0 when every target is ``free`` or ``mine``, 1 otherwise, 2 when a read failed.

    nb_coder_claim_scan.py --lane myia-ai-01:vllm \
        --target MyIA.AI.Notebooks/Analyse/ANALYSE-14-Euler-Navier-Stokes-CSharp.ipynb

Cost: one search call per target (the 30/min bucket the fleet shares, hence the pause
between two targets) and one comments read per OPEN hit.
"""
from __future__ import annotations

import json
import re
import sys
import time
from pathlib import Path, PurePosixPath

_HERE = Path(__file__).resolve().parent
if str(_HERE) not in sys.path:                     # import the sibling by name, tests included
    sys.path.insert(0, str(_HERE))
import nb_coder_leaf_check as leaf  # noqa: E402

LiveDataUnavailable = leaf.LiveDataUnavailable
default_gh = leaf.default_gh

SEARCH_PAUSE = 2.1                 # s between two search calls (30/min on the shared bucket)
PER_PAGE = 100
MAX_PAGES = 10                     # GitHub stops a result set at 1000 anyway
DEFAULT_MAX_OPEN = 20              # open hits whose comments are read, per target
SPEC_DRAFT = "[SPEC-DRAFT]"

FREE, MINE, UNCLAIMED, PR_OPEN, TAKEN = "free", "mine", "unclaimed", "pr-open", "taken"
VERDICTS = (FREE, MINE, UNCLAIMED, PR_OPEN, TAKEN)
#: the verdicts a lane may open a lot on
CLEARED = (FREE, MINE)


def target_name(target: str) -> str:
    """The file name of a target given as a name or as a repository path."""
    return PurePosixPath((target or "").strip().replace("\\", "/")).name


def names_exact(text: str, name: str) -> bool:
    """Does `text` carry the WHOLE file name — not its stem, not a longer name?

    The name must start and end outside a word: ``X-CSharp.ipynb`` is not found in
    ``PrefixX-CSharp.ipynb``, in ``X-CSharp.ipynb.bak``, nor in its own Rust or Python
    twin, and it is found in a path, between backticks or on a « Cible » line.
    """
    if not name:
        return False
    rx = re.compile(r"(?<![\w.\-])" + re.escape(name) + r"(?![\w.\-])")
    return rx.search(text or "") is not None


def query_for(name: str, repo: str) -> str:
    """The lane-local query (l.12 of the original), the repository a parameter."""
    return f"repo:{repo} {name} in:body,comments,title"


def search_issues(gh, name: str, repo: str, *, sleep=time.sleep) -> list[dict]:
    """Every issue and PR the search returns for the exact name, every page, oldest first.

    A page that cannot be read, a set the API says is incomplete, and a count the pages
    read do not reach all raise :class:`LiveDataUnavailable`: a partial set would read as
    a target nobody named.
    """
    out: list[dict] = []
    total = 0
    for page in range(1, MAX_PAGES + 1):
        d = gh("-X", "GET", "search/issues", "-f", f"q={query_for(name, repo)}",
               "-f", "sort=created", "-f", "order=asc", "-f", f"per_page={PER_PAGE}",
               "-f", f"page={page}")
        items = d.get("items") if isinstance(d, dict) else None
        if not isinstance(items, list):
            raise LiveDataUnavailable(f"search/issues {name} page {page}: no items in the answer")
        out.extend(it for it in items if isinstance(it, dict) and it.get("number") is not None)
        total = int(d.get("total_count") or 0)
        if d.get("incomplete_results"):
            raise LiveDataUnavailable(f"search/issues {name}: the API says the set is incomplete")
        if len(out) >= total:
            return out                       # the set is whole (an empty search: 0 of 0)
        if not items:
            break                            # a page came back short of the announced count
        sleep(SEARCH_PAUSE)
    raise LiveDataUnavailable(f"search/issues {name}: {total} results, the pages read hold "
                              f"{len(out)}")


def _hit(it: dict) -> dict:
    return {"number": int(it["number"]), "state": it.get("state") or "",
            "kind": "pr" if it.get("pull_request") is not None else "issue",
            "title": str(it.get("title") or "")}


def status_of(hit: dict, lane: str) -> str:
    """One OPEN exact mention, through the leaf's marker reader: whose is it?"""
    marks = [tuple(m) for m in hit.get("markers") or []]
    if not marks:
        return "unmarked"
    if leaf.holder_of(marks, lane):
        return TAKEN
    return "released" if marks[-1][0] == leaf.RELEASED else MINE


def verdict_of(open_hits: list[dict]) -> str:
    """The closed-set verdict over the OPEN exact mentions of one target, the strongest first.

    Reads the ``status`` each hit was given by :func:`status_of`. Another lane's live marker
    (``taken``); an open pull request that is not this lane's (``pr-open``: the twin is
    being delivered); an open issue with no marker at all (``unclaimed``: a spec is written
    there, nobody has signed it); this lane's own claim (``mine``); nothing open, or open
    issues whose claim was released (``free``).
    """
    statuses = {h["status"] for h in open_hits}
    if TAKEN in statuses:
        return TAKEN
    if any(h["kind"] == "pr" and h["status"] != MINE for h in open_hits):
        return PR_OPEN
    if "unmarked" in statuses:
        return UNCLAIMED
    return MINE if MINE in statuses else FREE


def scan_target(gh, name: str, *, repo: str, lane: str, sleep=time.sleep,
                max_open: int = DEFAULT_MAX_OPEN) -> dict:
    """The verdict on ONE target: which open issues and PRs carry its whole name, and whose.

    A closed issue is read on its title and body only (it never blocks, its comments cost a
    call): listed when it names the target, so the caller sees the history. An open hit is
    read whole. A hit of either kind that carries no whole occurrence of the name is the
    search's token noise: dropped, never reported.
    """
    hits: list[dict] = []
    opened = 0
    for it in search_issues(gh, name, repo, sleep=sleep):
        h = _hit(it)
        body = str(it.get("body") or "")
        where = [w for w, text in (("title", h["title"]), ("body", body)) if names_exact(text, name)]
        if h["state"] != "open":
            if where:
                hits.append({**h, "where": where})
            continue
        opened += 1
        if opened > max_open:
            raise LiveDataUnavailable(
                f"{name}: more than {max_open} open hits, their comments were not all read")
        bodies = leaf.comment_bodies(h["number"], gh=gh, repo=repo)
        if any(names_exact(b, name) for b in bodies):
            where.append("comments")
        if not where:
            continue
        marks = leaf.parse_marks(bodies)
        h.update(
            where=where,
            holder=leaf.holder_of(marks, lane),
            spec_drafts=sum(1 for b in bodies
                            if b.lstrip().startswith(SPEC_DRAFT) and names_exact(b, name)),
            markers=[list(m) for m in marks])
        h["status"] = status_of(h, lane)
        hits.append(h)
    return {"target": name, "verdict": verdict_of([h for h in hits if h["state"] == "open"]),
            "hits": hits}


def scan(targets, *, gh, repo: str, lane: str, sleep=time.sleep,
         max_open: int = DEFAULT_MAX_OPEN) -> list[dict]:
    """One verdict per distinct target, in the order given; a pause between two searches."""
    rows: list[dict] = []
    seen: set[str] = set()
    for target in targets:
        name = target_name(target)
        if not name or name in seen:
            continue
        if rows:
            sleep(SEARCH_PAUSE)
        seen.add(name)
        rows.append(scan_target(gh, name, repo=repo, lane=lane, sleep=sleep, max_open=max_open))
    return rows


def main(argv: list[str] | None = None, *, gh=default_gh, sleep=time.sleep) -> int:
    import argparse
    ap = argparse.ArgumentParser(
        description="is this exact target already claimed? (read-only: search + comments)")
    ap.add_argument("--target", action="append", required=True,
                    help="the target's file name or repository path; repeat for several")
    ap.add_argument("--repo", default="jsboige/CoursIA", help="GitHub slug")
    ap.add_argument("--lane", required=True, help="this lane's claim identity")
    ap.add_argument("--max-open", type=int, default=DEFAULT_MAX_OPEN,
                    help="open hits whose comments are read, per target")
    a = ap.parse_args(argv)
    try:
        rows = scan(a.target, gh=gh, repo=a.repo, lane=a.lane, sleep=sleep, max_open=a.max_open)
    except LiveDataUnavailable as exc:
        print(f"live data unavailable: {exc}", file=sys.stderr)
        return 2
    print(json.dumps({"repo": a.repo, "lane": a.lane, "targets": rows}, ensure_ascii=False))
    return 0 if all(r["verdict"] in CLEARED for r in rows) else 1


if __name__ == "__main__":
    sys.exit(main())
