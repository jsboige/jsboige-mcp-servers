#!/usr/bin/env python3
# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Authored here (#2094 candidate selection). The lane-local originals it replaces
# were hand-kept ISSUE lists (D:/vllm/.tmp/nbcoder/feed_*_2026120*.py) — the vivier
# went empty on 04/12 and nothing rebuilt it.
# Harness base is the vllm re-copy @ 7a09e1caec22441d9402ab25a222206c8905bfe1.
# -----------------------------------------------------------------------------
"""Pick the next C#/Rust parity grains from the tree: measured, one bulk GitHub read.

The pipeline this feeds already exists and is not duplicated here:

* ``nb_coder_blank_spec.py`` renders a grain's issue body from an entry and REFUSES the
  ineligible ones itself (target already on the ref, Rust without its C# prerequisite);
* ``nb_coder_driver.py`` ports, the verifier and the feeder do the rest.

What was missing is the step BEFORE: which source notebooks are worth a grain. This tool
answers it from the tree plus ONE read of the repository's parity issues, so a cycle costs
a handful of search calls and no model tokens. It emits the ``specs.json`` that
``blank_spec`` consumes (``--specs`` + ``--parent``), or a report alone when the lane only
wants the list.

Two lanes draw from the same pool and both open a grain issue for the same target (measured
on 06/12: 3 of the 6 issues created were duplicates). So the set of issues that can name a
target is read BEFORE any candidate is emitted — one bulk read, open and closed, never one
call per candidate (the REST bucket is shared by the whole fleet) — and a candidate whose
target is already named is refused like the other refusals, with ``issue-exists #N``. A
candidate is refused on the target PATH, or on its STEM when that stem tells one notebook
from another (56 notebooks of the tree are called ``research``).

Eligibility is ``blank_spec.check_refusals`` itself, called on a measured ``Measure`` —
never re-implemented here, so the two cannot disagree. This tool only adds what
``blank_spec`` does not judge: whether a grain is a GOOD one. An exclusion is per SOURCE: a
notebook whose C# twin exists and whose Rust one does not is a Rust candidate, never an
exclusion with an entry beside it.

The tree is read over ONE ``git cat-file --batch`` (``GitTree.iter_blobs``): the per-blob pair
of process spawns measured ~25 min on the CoursIA notebooks, the batch 29 s for the same tree.

Measured per candidate (all on the source blob at the ref):
* ``code_cells``      — a notebook with none is not a grain;
* ``bytes``/``cells`` — a source too large to port as one grain is dropped, not ranked;
* ``network_cells``   — code cells that install, download or call out (``!pip``/``%conda``
  lines, ``urlopen``, ``requests``, ``gdown``, ``kaggle``...). The port is BCL/std only, so a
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
list it, the parity issue set cannot be read) — never an empty selection by accident, same
rule as ``nb_coder_reserve``.
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import time
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Callable

_HERE = Path(__file__).resolve().parent
if str(_HERE) not in sys.path:                     # import the sibling by name, tests included
    sys.path.insert(0, str(_HERE))
import nb_coder_blank_spec as blank  # noqa: E402
import nb_coder_leaf_check as leaf  # noqa: E402

LANGS = tuple(sorted(blank.LANGS))
TWIN_NAMES = tuple(lang.suffix for lang in blank.LANGS.values())
# A shell/magic line counts only when it installs or fetches: `%matplotlib inline` and a
# MiniZinc `% comment` are not network (41 false positives on the census before this).
NETWORK_RE = re.compile(
    r"(?m)^\s*[!%]{1,2}\s*(?:pip|uv|conda|mamba|apt(?:-get)?|wget|curl|git\s+clone|gdown|kaggle)\b"
    r"|\burlopen\b|\brequests\.|\bhttpx\.|\bgdown\b|\bkaggle\b|\bwget\b"
    r"|\bcurl\s+http|\bs3://|\bgs://|\bdownload\(",
)
TIER_OF = {(False, False): "a", (True, False): "b", (False, True): "b", (True, True): "c"}
# Markers of a non-Python kernel, read on `kernelspec.name` then `.language`.
NOT_PYTHON_RE = re.compile(r"lean|c#|csharp|\.net|dotnet|rust|evcxr|javascript|typescript|julia")


def is_python(nb: dict) -> bool:
    """The notebook's kernel is Python's — a port's SOURCE is a Python notebook.

    The twin suffix does not say it: measured on CoursIA origin/main `67e80de5ec` over the 1 810
    notebooks whose name carries no twin suffix, 121 run a `C#` / `.net-csharp` kernel and ~70 a
    `lean4` / `lean` one (`RDF.Net.ipynb`, `Lean-05-Tactics-Lean.ipynb`), i.e. outputs of other
    pipelines that would head the list as "Python sources". A `python3-lean` kernel is Python's;
    a kernel named after an environment (`coursia-genai-audio`) or no kernelspec at all is
    Python by default — the repository's.
    """
    kernelspec = (nb.get("metadata") or {}).get("kernelspec") or {}
    name = str(kernelspec.get("name") or "")
    language = str(kernelspec.get("language") or "")
    if name.lower().startswith("python") or language.lower() == "python":
        return True
    return language.strip().lower() != "r" and not NOT_PYTHON_RE.search(f"{name}\n{language}")


class TreeUnavailable(RuntimeError):
    """A live read of the ref failed: the selection is unmeasured, never empty-by-accident."""


class Refusal(SystemExit):
    """A caller error, exit 2 (documented), with the sentence on stderr."""

    def __init__(self, message: str) -> None:
        print(message, file=sys.stderr)
        super().__init__(2)


# --- the parity issue set: ONE bulk read, open and closed -------------------------
ISSUE_REPO = "jsboige/CoursIA"
SEARCH_CAP = 1000                 # GitHub's ceiling on one search result set
SEARCH_PAUSE = 3.0                # s between two search calls (30/min on the shared bucket)
# A token of a line, and the punctuation that glues to it (backticks, table bars, commas).
TOKEN_RE = re.compile(r"\S+")
TRIM = " \t.,;:!?()[]{}<>\"'`*«»…—–|/\\"
# How a line says which language it talks about. The stem of a candidate is only matched on
# a line that names its language: « research » is the stem of 56 notebooks of the tree, and a
# line mentioning C# in prose must not silence all of them.
LANG_MENTION = {"csharp": re.compile(r"C#|CSharp"),
                "rust": re.compile(r"\bRust\b")}


class IssueSetUnavailable(RuntimeError):
    """The parity issue set could not be read: the selection would be unmeasured."""


def parity_queries(repo: str, langs: tuple[str, ...]) -> list[str]:
    """The queries that cover every issue able to name a parity target.

    * the twin file name of each language (« CSharp.ipynb ») — every issue that names a
      target PATH contains it, whatever its title;
    * « parité » in a body — a grain issue declares its target on a parity line, and the
      query is language-agnostic (one query for every language, not one per language).

    Two lanes write the same grain for the same target (06/12: 3 of 6 issues created were
    duplicates), and they do not write the same title: one is « Parité C# : stem », the
    other « Add(notebook): parité C# — stem porté du jumeau Python (nb_coder) ». Matching on
    the file name and on the word, never on a title format, is what catches both.
    """
    out = [f'repo:{repo} is:issue in:body "parité"']
    for lang_key in langs:
        out.append(f'repo:{repo} is:issue "{blank.LANGS[lang_key].suffix.lstrip("-")}"')
    return out


def _search_pages(gh, query: str, sleep) -> tuple[list[dict], int]:
    """One page set of a search query, oldest first, and the total the API reports."""
    out: list[dict] = []
    page = 1
    total = 0
    while True:
        try:
            d = gh("-X", "GET", "search/issues", "-f", f"q={query}", "-f", "sort=created",
                   "-f", "order=asc", "-f", "per_page=100", "-f", f"page={page}")
        except Exception as exc:                      # a live read failed: never a guess
            raise IssueSetUnavailable(f"{query}: {exc}") from None
        if not isinstance(d, dict):
            raise IssueSetUnavailable(f"{query}: payload is not an object")
        items = d.get("items") or []
        total = int(d.get("total_count") or 0)
        wanted = min(total, SEARCH_CAP)
        out += items
        if d.get("incomplete_results"):
            # GitHub timed out server-side: the page may be short or empty while total_count
            # stands. Returning this set as complete is the one fail-open exit of the issue
            # check, and an issue that was not returned is a duplicate grain.
            raise IssueSetUnavailable(f"{query}: GitHub answered incomplete_results on page {page}")
        if len(out) >= wanted:
            return out, total
        if not items:
            raise IssueSetUnavailable(f"{query}: page {page} came back empty at {len(out)}/{wanted}")
        page += 1
        sleep(SEARCH_PAUSE)


def _search_window(gh, query: str, *, sleep, since=None, until=None, depth: int = 0) -> list[dict]:
    """The result set of `query`, split by creation date when it is above the search cap.

    GitHub caps a search result set at 1000 items and says nothing about the rest: a lost
    issue is a duplicate grain. A query above the cap is therefore read in two windows,
    ``created:<D`` and ``created:>=D`` — disjoint, covering, and each smaller than the one
    they come from. ``D`` is the day of the newest item read so far (the read is sorted by
    creation, so that day is the far end of what we have): the first window loses at least
    that day, the second loses everything before it.
    """
    q = query + (f" created:>={since}" if since else "") + (f" created:<{until}" if until else "")
    items, total = _search_pages(gh, q, sleep)
    if total <= SEARCH_CAP:
        return items
    dates = [str(i.get("created_at") or "")[:10] for i in items if i.get("created_at")]
    if not dates or depth >= 12:
        raise IssueSetUnavailable(f"{query}: {total} results, above the {SEARCH_CAP} search cap")
    split = max(dates)
    if split == since or split == until:
        raise IssueSetUnavailable(f"{query}: {total} results on one day, above the "
                                   f"{SEARCH_CAP} search cap")
    return (_search_window(gh, query, sleep=sleep, since=since, until=split, depth=depth + 1)
            + _search_window(gh, query, sleep=sleep, since=split, until=until, depth=depth + 1))


def fetch_parity_issues(*, gh, repo: str = ISSUE_REPO, langs: tuple[str, ...] = LANGS,
                         sleep=time.sleep) -> list[dict]:
    """Every issue of `repo` that can name a parity target, open AND closed, ONE bulk read.

    The queries are the ones of ``parity_queries``; the pagination is the one of
    ``nb_coder_reserve.search`` (the same shared bucket), with the 1000-item ceiling handled
    by ``_search_window``. A read that fails raises :class:`IssueSetUnavailable`: the caller
    must then refuse to emit, never to emit as if the set had been checked.

    One shape escapes these queries, and it is outside the grain template: an issue
    that names only the stem and the language in its TITLE, with neither the twin path
    in the body nor `parité` in it. Every issue `nb_coder_blank_spec` writes carries
    the twin path (`Cible C# : ...ipynb`) and a `Parité <lang> : <grain>` title
    (measured on CoursIA#30874-#30879 and #30966-#30971), so that shape would be a
    grain written by hand. A title query per language would close it if one appears.
    """
    issues: dict[int, dict] = {}
    for query in parity_queries(repo, langs):
        for it in _search_window(gh, query, sleep=sleep):
            number = it.get("number")
            if number is not None:
                issues[number] = it
    return sorted(issues.values(), key=lambda i: i["number"])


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
    return {
        "code_cells": len(cells),
        "bytes": size,
        "network_cells": network,
        "no_equivalent": gaps,
        "tier": TIER_OF[(bool(network), bool(gaps))],
    }


def entry(source: str, lang_key: str, parent: int | None, metrics: dict) -> dict:
    grain, title = grain_names(source, lang_key)
    spec = {"file": PurePosixPath(source).name, "title": title, "grain": grain,
            "parent": parent, "source": source, "target": blank.twin_of(source, lang_key),
            "lang": lang_key}
    spec.update(metrics)
    return spec


def refusal_code(m, lang_key: str) -> str:
    """The label of a refusal `blank_spec.check_refusals` has ALREADY raised — never the decision.

    The reason must be a short stable code (the report counts by it); the sentence stays where
    it is authored. Read after the authority refused, off the same measured booleans.
    """
    if m.target_on_ref:
        return "target-exists"
    return "rust-twin-exists" if lang_key == "csharp" else "no-csharp-prerequisite"


@dataclass(frozen=True)
class Coverage:
    """Which issue names which parity target — the index of the issue set, built once.

    ``paths`` maps a notebook path to the issues that name it, ``stems`` maps a stem to the
    issues that name it ON A LINE THAT NAMES ITS LANGUAGE. The language matters: the tree
    holds 56 notebooks called « research » and 46 called « quantbook », so a stem that is
    not bound to a language would silence all of them at once.
    """

    paths: dict[str, tuple[int, ...]]
    stems: dict[tuple[str, str], tuple[int, ...]]
    open_issues: frozenset[int]

    @classmethod
    def build(cls, issues: list[dict], langs: tuple[str, ...] = LANGS) -> "Coverage":
        paths: dict[str, list[int]] = {}
        stems: dict[tuple[str, str], list[int]] = {}
        open_issues: set[int] = set()
        for it in issues:
            number = int(it["number"])
            if it.get("state") == "open":
                open_issues.add(number)
            text = f"{it.get('title') or ''}\n{it.get('body') or ''}"
            for line in text.splitlines():
                mentioned = {key for key, rx in LANG_MENTION.items()
                             if key in langs and rx.search(line)}
                for token in (t.strip(TRIM) for t in TOKEN_RE.findall(line)):
                    if not token:
                        continue
                    if token.endswith(".ipynb"):
                        paths.setdefault(token, []).append(number)
                    for key in mentioned:
                        stems.setdefault((key, token), []).append(number)
        return cls({k: tuple(sorted(set(v))) for k, v in paths.items()},
                   {k: tuple(sorted(set(v))) for k, v in stems.items()},
                   frozenset(open_issues))

    def covering(self, proposed: dict, *, ambiguous: frozenset[str] = frozenset()) -> int | None:
        """The issue that already names this candidate's target, if any.

        The target PATH first (it tells one notebook from another), then the stem — but a
        stem several notebooks of the tree share cannot tell them apart, so it is only
        matched when it is unambiguous. The live claim wins over a closed issue, then the
        first issue that named the target.
        """
        numbers = set(self.paths.get(proposed["target"], ()))
        stem = proposed["grain"]
        if stem not in ambiguous:
            source_name = PurePosixPath(proposed["source"]).name
            for alias in {stem, f"{stem}.ipynb", source_name}:
                numbers |= set(self.stems.get((proposed["lang"], alias), ()))
        if not numbers:
            return None
        return min(numbers, key=lambda n: (n not in self.open_issues, n))


def ambiguous_stems(paths: list[str], langs: tuple[str, ...]) -> frozenset[str]:
    """The stems several notebooks of the tree share: such a stem names no one of them."""
    targets: dict[str, set[str]] = {}
    for source in paths:
        if not is_source(source):
            continue
        for lang_key in langs:
            stem = grain_names(source, lang_key)[0]
            targets.setdefault(stem, set()).add(blank.twin_of(source, lang_key))
    return frozenset(stem for stem, twins in targets.items() if len(twins) > 1)


def select(paths: list[str], read: Callable[[str], str], limits: Limits,
           known: frozenset[str] = frozenset(), parent: int | None = None,
           coverage: "Coverage | None" = None) -> dict:
    """The whole decision, as a pure function over an already-listed tree and a blob reader.

    ``paths`` are every path of the ref under the root (non-notebooks included: twin
    existence is a set membership, not another git call); ``read`` returns a blob's text.
    An exclusion is per SOURCE: a notebook whose C# twin exists but whose Rust one does not
    is a Rust candidate, not an exclusion with an entry beside it.

    ``coverage`` is the parity issue set, already read: a candidate whose target is named by
    an existing issue is refused like the other refusals, with ``issue-exists #N``. It is
    ``None`` when the caller has no issue set (the pure selection, and the tests).
    """
    present = set(paths)
    sources = sorted(p for p in paths if is_source(p))
    counts = {"sources": len(sources)}
    excluded: list[dict] = []
    entries: list[dict] = []
    ambiguous = ambiguous_stems(paths, limits.langs) if coverage is not None else frozenset()

    def drop(source: str, reason: str, code: str | None = None) -> None:
        excluded.append({"source": source, "reason": reason})
        counts[code or reason] = counts.get(code or reason, 0) + 1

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
        if not is_python(nb):
            drop(source, "not-python")             # a C#/Lean notebook without the twin suffix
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
        refused: tuple[str, str] | None = None
        for lang_key in limits.langs:
            proposed = entry(source, lang_key, parent, metrics)
            m = blank.Measure(sha="", nb=nb, target_on_ref=proposed["target"] in present,
                              rust_on_ref=blank.twin_of(source, "rust") in present,
                              csharp_on_ref=blank.twin_of(source, "csharp") in present)
            try:
                blank.check_refusals(proposed, m, blank.LANGS[lang_key])   # the authority
            except blank.SpecError:
                code = refusal_code(m, lang_key)
                refused = refused or (code, code)
                continue
            if coverage is not None:
                named = coverage.covering(proposed, ambiguous=ambiguous)
                if named is not None:
                    refused = refused or (f"issue-exists #{named}", "issue-exists")
                    continue
            entries.append(proposed)
        if refused is not None and not any(e["source"] == source for e in entries):
            drop(source, refused[0], refused[1])

    entries.sort(key=lambda e: (e["tier"], -e["code_cells"], e["source"]))
    if limits.limit:
        entries = entries[:limits.limit]
    return {"counts": counts, "eligible": len(entries), "entries": entries,
            "excluded": excluded}


class BatchReader:
    """A `read(path)` callable backed by one `git cat-file --batch` stream.

    `select()` reads only what it needs (a `--known` source is skipped unread), so the stream
    can be behind by a few paths: read forward until the asked path has been seen. A path the
    ref cannot hand back becomes a `SpecError` here, which `select()` drops as one candidate
    instead of ending the sweep.
    """

    def __init__(self, pairs) -> None:
        self._it = iter(pairs)
        self._ahead: dict[str, str | None] = {}

    def __call__(self, path: str) -> str:
        while path not in self._ahead:
            try:
                seen, text = next(self._it)
            except StopIteration:
                raise blank.SpecError(f"{path} is not on the ref") from None
            self._ahead[seen] = text
        text = self._ahead.pop(path)
        if text is None:
            raise blank.SpecError(f"{path} is unreadable on the ref")
        return text


def read_known(path: Path) -> frozenset[str]:
    try:
        text = path.read_text(encoding="utf-8-sig")
    except OSError as exc:
        raise Refusal(f"--known {path}: {exc}") from None
    return frozenset(line.strip() for line in text.splitlines()
                     if line.strip() and not line.lstrip().startswith("#"))


def main(argv=None, gh=None) -> int:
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
    ap.add_argument("--issues-repo", default=ISSUE_REPO,
                    help="GitHub repository whose issues are searched for an existing grain")
    ap.add_argument("--skip-issue-check", action="store_true",
                    help="do not read the parity issues (the report then says the check did not run)")
    ap.add_argument("--report", type=Path, default=None, help="write the JSON report here (default stdout)")
    ap.add_argument("--specs", type=Path, default=None, help="write the blank_spec specs file here")
    args = ap.parse_args(argv)

    if args.specs and args.parent is None:
        print("--specs needs --parent (a grain's body cites « Parent : #N »)", file=sys.stderr)
        return 2
    langs = LANGS if args.lang == "both" else (args.lang,)
    limits = Limits(langs=langs, limit=args.limit, max_cells=args.max_cells,
                    max_bytes=args.max_bytes, exclude_network=args.exclude_network)
    coverage = None
    issue_check = {"repo": args.issues_repo, "ran": False, "reason": "skipped"}
    if not args.skip_issue_check:
        try:
            issues = fetch_parity_issues(gh=gh or leaf.default_gh, repo=args.issues_repo,
                                         langs=langs)
        except IssueSetUnavailable as exc:
            print(f"live read failed: {exc}", file=sys.stderr)
            return 1
        coverage = Coverage.build(issues, langs)
        issue_check = {"repo": args.issues_repo, "ran": True, "issues": len(issues)}
    tree = blank.GitTree(args.repo, args.ref)
    try:
        # `--verify --quiet`: a bare `rev-parse <unknown>` echoes the name on stdout and the
        # guard would read it as a sha.
        r = tree._git("rev-parse", "--verify", "--quiet", f"{args.ref}^{{commit}}")
        sha = r.stdout.decode("utf-8").strip()
        if r.returncode != 0 or not sha:
            raise TreeUnavailable(f"{args.ref} does not resolve to a commit in {args.repo}")
        paths = tree.list_tree(args.root)
    except (TreeUnavailable, blank.SpecError, OSError, subprocess.SubprocessError) as exc:
        print(f"live read failed: {exc}", file=sys.stderr)
        return 1
    try:
        known = read_known(args.known) if args.known else frozenset()
    except Refusal as exc:
        return exc.code
    report = select(paths, BatchReader(tree.iter_blobs(p for p in paths if is_source(p))),
                    limits, known, args.parent, coverage)
    report["ref"] = args.ref
    report["ref_sha"] = sha[:10]
    report["repo"] = args.repo
    report["issue_check"] = issue_check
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
