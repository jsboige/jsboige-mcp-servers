#!/usr/bin/env python3
# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Copied verbatim from jsboige/vllm @ 7a09e1caec22441d9402ab25a222206c8905bfe1
# original path: myia_vllm/scripts/adoption/nb_audit/nb_audit_runner.py
# Source of truth is THIS tree since the 22/11 cutover (#4781): fix bugs here. The
# jsboige/vllm copy is frozen at the SHA above: never re-copy it over this tree.
# -----------------------------------------------------------------------------
"""Scheduled pre-audit runner for the CoursIA #17073 campaign (mode (b), agreed 2026-09-23).

One run = one bounded batch, then exit; a user-level scheduled task calls it hourly.

  1. refresh the read-only CoursIA clone (fast-forward only);
  2. read the checklists of the configured series issues (gh, read-only) and keep the
     unchecked notebooks, in checklist order; and/or read a bot's own audit ledger
     (--ledger OWNER=PATH, see ledger_todo) for the twins no checklist lists;
  3. skip every notebook whose current sha256 already has a record in the landing dir,
     so a record is only redone after a corrective push changed the file, and step over
     one whose last attempt was not published for --fail-cooldown hours; stop once
     --lookahead fresh records sit ahead of the bot, so production follows reading;
  4. run nb_audit_driver.py on at most --per-series notebooks per series;
  5. scan each record for secrets, then publish it to <landing>/<series>/ with a
     per-series index.json (notebook, owner bot, fingerprint, verdict, counts).

Nothing is posted anywhere from here: nb_audit_deliver.py sends the new records to each
bot on the channel it reads, and the bot's FULL READ decides.
A lock held for exactly the life of the pass prevents overlapping runs; a run killed mid-batch
resumes at the next one.

    python nb_audit_runner.py --series 17107 17239 --per-series 4 --dry-run
    python nb_audit_runner.py --ledger Hermes=<ledger.json> --repo <clone> --dry-run
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
import unicodedata
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
DRIVER = HERE / "nb_audit_driver.py"

# What excludes two passes from each other, and bounds one: this file, not the scheduler. The
# task's action is wscript.exe on a launcher whose Run(..., 0, False) returns at once
# (register_hourly.ps1): the instance is over within seconds, so ExecutionTimeLimit never
# reaches the detached tree and IgnoreNew never finds one running. Until 13/12 the lock was an
# AGE rule (4 h 15, written once): a live pass past that age read as abandoned and the next
# hourly launch double-ran it. Since then:
#   - runner.lock is the OS's for exactly as long as its holder lives (take_lock): two launches
#     at the same instant, or one on a pass of any age, meet one winner;
#   - PASS_BUDGET_S ends a pass that overran -- the bound the task limit was believed to put on
#     it. The driver's worst case for one wave is 2 stages x up to 2 attempts x (--timeout +
#     the 120 s its client adds), and the budget sits above it: it only cuts a tree that
#     overran its own budgets.
# Pinned by test_nb_audit_budgets.py.
PASS_BUDGET_S = 4 * (3600 + 120) + 600
LOCK_OFFSET = 1 << 16  # locked past the pid note, which the launches it turns away still read


def _sk_dir() -> Path:
    """Where the sk-agent checkout lives (roo-extensions #4781: no seat binding in the tree).
    Order: NB_AUDIT_SK_DIR env, then the sibling layout the harness has once it lives at
    servers/sk-agent/harness/nb_audit/ (its sk-agent root is ../.., recognised by sk_agent.py
    so an unrelated ../.. cannot shadow it), then the legacy absolute path kept for the live
    vllm task until the cutover. Its venv carries the `mcp` package the driver imports, so the
    runner launches the driver with it."""
    env = os.environ.get("NB_AUDIT_SK_DIR")
    if env:
        return Path(env)
    sibling = (HERE / "../..").resolve()
    if (sibling / "sk_agent.py").is_file():
        return sibling
    return Path("d:/roo-extensions/mcps/internal/servers/sk-agent")


SK_PY = Path(os.environ.get("NB_AUDIT_SK_PY", str(_sk_dir() / "venv/Scripts/python.exe")))
GH_REPO = "jsboige/CoursIA"
NB_ROOT = "MyIA.AI.Notebooks/"
PR_COLLISION_CACHE = "pr-collision-cache.json"
GH_FILES_MAX = 3000  # GitHub's cap on the file list of one PR

# a record holds notebook text, model answers and script outputs; none of these should ever
# carry a credential, but the landing dir is shared, so the check is mechanical, not trusted
SECRET_PATTERNS = [
    r"\bsk-[A-Za-z0-9_-]{20,}", r"\bhf_[A-Za-z0-9]{30,}", r"\bghp_[A-Za-z0-9]{30,}",
    r"\bgithub_pat_[A-Za-z0-9_]{40,}", r"\bAKIA[0-9A-Z]{16}\b", r"\bxox[abp]-[A-Za-z0-9-]{20,}",
    r"-----BEGIN [A-Z ]*PRIVATE KEY-----",
]


def lock_note(lock: Path) -> str:
    """The pid the lock names, for the log of the launch it turned away."""
    try:
        return lock.read_text(encoding="utf-8").strip() or "?"
    except OSError:
        return "?"


def log(msg: str) -> None:
    print(f"[{datetime.now(timezone.utc).strftime('%H:%M:%SZ')}] {msg}", flush=True)


def take_lock(lock: Path):
    """The open handle that holds `lock` for this pass; None when a live pass holds it.

    The lock is the OS's, so its life is the holder's: released when the holder exits, however
    it exits, and refused to every other launch for as long as it runs. The file is never
    removed -- a lock file that comes and goes is a second lock, and nobody holds that one.
    A runner of the age rule still in memory when this tree is deployed does not see this
    lock; its pass ends by itself.
    """
    lock.parent.mkdir(parents=True, exist_ok=True)
    fh = open(lock, "a+", encoding="utf-8")
    try:
        if os.name == "nt":
            import msvcrt
            fh.seek(LOCK_OFFSET)
            msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        fh.close()
        return None
    fh.seek(0)
    fh.truncate()
    fh.write(f"{os.getpid()}\n")
    fh.flush()
    return fh


def publish_verdict(published: int, planned: int, driver_rc: int, errors: int) -> int:
    """Exit code of a pass: a plan whose records all failed is a FAILURE, not an empty pass.

    The state file (`nb_audit_hourly.ps1`) and every surveillance line read this code, so a
    pass that picked notebooks and published none must not report `ok:true`: measured 06-07/12,
    four consecutive passes ran 20-25 min each, published 0/3, and left `ok:true,
    consecutive_failures:0` -- the producer was dead for 12 h with nothing saying so. The driver
    records a per-notebook failure in `error` and exits 0, so the yield cannot be inferred from
    `driver_rc` alone.
    """
    if errors:
        return 1
    if planned and not published:
        return 1
    return 0 if (published or driver_rc == 0) else 1


def idle_verdict(errors: int, at_rest: int, ahead: int) -> int:
    """Exit code of a pass whose plan came out EMPTY -- three empty plans, three verdicts.

    - nothing left to do at all (no candidate, nothing resting): 0. This is the legitimate idle
      the hourly script header documents (the `--lookahead` idle, 0 selected).
    - the plan is empty because every candidate rests after an unpublished attempt: 1. This is a
      FAMINE, and the rest would last a day. Measured 09/12: pass 1 published 0/2 and returned 1;
      passes 2 and 3 then logged "0 picked, 2 resting" and "nothing to do" and returned 0, which
      reset `consecutive_failures` and turned a multi-hour outage into a green idle. The resting
      logic was cancelling the verdict fix above.
    - an unreadable source: 1 (as before).

    `ahead` counts the notebooks that already carry a fresh published record: the bot is reading
    those, so an empty plan with fresh records ahead is the documented idle, not a famine.
    """
    if errors:
        return 1
    if at_rest and not ahead:
        return 1
    return 0


def write_pass_state(path: str, planned: int, published: int, at_rest: int, ahead: int,
                     errors: int, rc: int) -> None:
    """The pass's counts, machine-readable: the hourly wrapper copies them into last-result.json,
    so a partial yield (published < planned) is readable without the log and the watcher picks its
    own threshold. An empty path writes nothing."""
    if path:
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        Path(path).write_text(json.dumps({
            "ts": datetime.now(timezone.utc).isoformat(timespec="seconds"), "planned": planned,
            "published": published, "at_rest": at_rest, "fresh_ahead": ahead, "errors": errors,
            "rc": rc}), encoding="utf-8")


def slug(rel: str) -> str:  # same rule as the driver, which names its records with it
    return re.sub(r"[^A-Za-z0-9_.-]+", "_", rel)[-120:]


def git(repo: Path, *a: str) -> str:
    p = subprocess.run(["git", "-C", str(repo), *a], capture_output=True, text=True,
                       encoding="utf-8", errors="replace")
    if p.returncode:
        raise RuntimeError(f"git {' '.join(a)}: {p.stderr.strip()[:300]}")
    return p.stdout


def gh_api(*path: str) -> str:
    """A REST call. Deliberately `gh api` and never `gh issue view` -- see series_checklist."""
    p = subprocess.run(["gh", "api", *path], capture_output=True, text=True,
                       encoding="utf-8", errors="replace")
    if p.returncode:
        raise RuntimeError(f"gh api {' '.join(path)}: {p.stderr.strip()[:300]}")
    return p.stdout


def open_pr_notebooks(work_dir: Path | None = None,
                      stats: dict | None = None) -> tuple[dict[str, list[int]], int]:
    """Notebooks touched by open PRs: {repo-relative path: [PR numbers]}, number of PRs.

    A pre-audit of a file an open PR is about to change is work thrown away: the merge
    changes the sha and the sha-keyed record goes stale. The bots apply the same rule
    when they read. Derive per pass, never hardcode: every open PR is listed and every
    page of its file list is read, so a collision is never missed because a PR was
    quiet or wide.

    The file list of each PR is cached in the work dir, keyed by (PR number, head sha):
    a PR whose head did not move is not refetched. The REST quota (5,000/h) is shared
    fleet-wide and the runner fires hourly, so the cache is what makes the full scan
    affordable -- a steady pass costs one list call per 100 PRs.

    `stats`, when given, is filled with the counts of the pass: scanned, refreshed,
    cached, evicted, truncated.
    """
    prs = _open_prs()
    cache_file = (Path(work_dir) / PR_COLLISION_CACHE) if work_dir else None
    cache = _load_collision_cache(cache_file) if cache_file else {}
    touched: dict[str, list[int]] = {}
    fresh: dict[str, dict] = {}
    refreshed = cached = truncated = 0
    for number, sha in prs:
        entry = cache.get(str(number))
        if entry and entry.get("sha") == sha and isinstance(entry.get("notebooks"), list):
            notebooks = list(entry["notebooks"])
            cached += 1
        else:
            notebooks, cut = _pr_notebooks(number)
            refreshed += 1
            if cut:
                truncated += 1
                log(f"  PR #{number}: {GH_FILES_MAX}+ files, collision scan truncated at the "
                    f"GitHub cap -- notebooks past the cap are NOT skipped this pass")
        fresh[str(number)] = {"sha": sha, "notebooks": notebooks}
        for fn in notebooks:
            touched.setdefault(fn, []).append(number)
    evicted = len(set(cache) - set(fresh))
    if cache_file:
        try:
            cache_file.parent.mkdir(parents=True, exist_ok=True)
            cache_file.write_text(json.dumps({"prs": fresh}, ensure_ascii=False, indent=1),
                                  encoding="utf-8")
        except OSError as exc:
            log(f"  collision cache unwritable ({exc}) -- the next pass rescans every PR")
    if stats is not None:
        stats.update(scanned=len(prs), refreshed=refreshed, cached=cached, evicted=evicted,
                     truncated=truncated)
    return touched, len(prs)


def _gh_json(url: str) -> list:
    """A REST list payload. A malformed payload is a RuntimeError, so the caller fails
    OPEN (no skipping) instead of taking the whole pass down."""
    try:
        data = json.loads(gh_api(url))
    except ValueError as exc:
        raise RuntimeError(f"gh api {url}: unparseable payload ({exc})") from exc
    if not isinstance(data, list):
        raise RuntimeError(f"gh api {url}: payload is not a list")
    return data


def _open_prs() -> list[tuple[int, str]]:
    """Every open PR of the repo, paginated: [(number, head sha)].

    A PR that appears on two pages (the list can move between two calls) is kept once:
    it would otherwise list its notebooks twice.
    """
    seen: dict[int, str] = {}
    page = 1
    while True:
        prs = _gh_json(f"repos/{GH_REPO}/pulls?state=open&per_page=100&page={page}")
        for pr in prs:
            try:
                number = int(pr["number"])
            except (KeyError, TypeError, ValueError) as exc:
                raise RuntimeError(f"pulls page {page}: unreadable PR ({exc})") from exc
            seen.setdefault(number, ((pr.get("head") or {}).get("sha")) or "")
        if len(prs) < 100:
            return sorted(seen.items())
        page += 1


def _pr_notebooks(number: int) -> tuple[list[str], bool]:
    """The notebooks a PR touches, every page of its file list; (paths, truncated)."""
    notebooks: list[str] = []
    seen = 0
    page = 1
    while True:
        files = _gh_json(f"repos/{GH_REPO}/pulls/{number}/files?per_page=100&page={page}")
        seen += len(files)
        for f in files:
            fn = f.get("filename") or ""
            if fn.startswith(NB_ROOT) and fn.endswith(".ipynb"):
                notebooks.append(fn)
        if len(files) < 100:
            return notebooks, False
        if seen >= GH_FILES_MAX:  # GitHub caps the files endpoint of one PR
            return notebooks, True
        page += 1


def _load_collision_cache(path: Path) -> dict:
    """The cached PR file lists, or {} when the cache is absent or unreadable."""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    prs = data.get("prs") if isinstance(data, dict) else None
    return prs if isinstance(prs, dict) else {}


def refresh_clone(repo: Path) -> str:
    """Refuse to audit on a clone carrying real local work.

    Line-ending-only differences are NOT real work. This repo ships `*.py text eol=lf`
    in .gitattributes, yet some blobs were committed carrying CRLF, so a handful of files
    read as permanently modified whatever the worktree does (HEAD blob and index both
    hold the CRs; the clone cannot be cleaned without committing upstream, which we must
    not do). Treating that as dirt took the hourly runner down for 37 h -- 07/10 00:05Z to
    08/10 13:05Z, rc=1 on every pass, and silently, because the deliverer still exits 0
    with nothing to send. Compare content, not bytes.
    """
    dirty = git(repo, "status", "--porcelain").strip()
    if dirty:
        untracked = [l[3:] for l in dirty.splitlines() if l.startswith("??")]
        # Read the TEXTUAL diff, never `--name-only`: name-only reports a file whenever its
        # blob differs, even when git's own text diff (with the CR ignored) is empty -- which
        # is exactly our case, since the repo's blobs carry CRLF against a `text eol=lf`
        # attribute. Verified on the live clone: identical content, `diff` of both files
        # stripped of CR is empty, yet `--name-only` lists both.
        tracked = git(repo, "diff", "--ignore-cr-at-eol").strip()
        tracked += git(repo, "diff", "--cached", "--ignore-cr-at-eol").strip()
        if tracked or untracked:
            raise RuntimeError(
                f"{repo} has local changes; the audit clone must stay pristine "
                f"(untracked={untracked[:5]})\n{tracked[:600]}")
        log(f"{repo}: ignoring {len(dirty.splitlines())} line-ending-only modification(s)")

    # A fast-forward can still be refused while that dirt is present: git's merge safety
    # check does not honour the CR ignore, only the textual diff does (measured: the guard
    # passes, then `git pull --ff-only` dies with "local changes would be overwritten").
    # A refused refresh must not take the workload down a second time -- log it and audit
    # whatever commit we already have.
    head = git(repo, "rev-parse", "HEAD").strip()
    try:
        git(repo, "pull", "--ff-only", "--quiet")
        head = git(repo, "rev-parse", "HEAD").strip()
    except RuntimeError as exc:
        log(f"{repo}: fast-forward refused ({str(exc)[:180]}); auditing at {head[:8]} "
            f"-- the clone is NOT refreshed on this pass")
    return head


AUDIT_TS = re.compile(r"audit\s+(\d\d)/(\d\d)\s+(\d\d):(\d\d)Z", re.I)


def series_checklist(number: int) -> tuple[str, str, list[str], int]:
    """Notebooks the owner bot has not audited yet, in the order it is expected to read them.

    Done = a checked box, or a comment on the series issue whose first line announces the
    audit of that notebook (Hermes records its audits as comments and leaves the boxes).
    Order = checklist order, restarted just after the most recent timestamped audit line,
    since a bot that skips a notebook (open PR) moves on and does not come back soon.
    """
    # REST, never `gh issue view`. GraphQL's budget is spent per USER, so every lane on every machine
    # shares one 5,000/h bucket and exhausts it -- measured 08/10: every GraphQL call, down to
    # `{viewer{login}}`, was refused with "API rate limit already exceeded", while REST still had
    # 5,000/5,000 free. `gh api rate_limit` reported .resources.graphql = 4967/5000 at that same
    # moment, so that field cannot be used to detect it. Two REST calls cost nothing here.
    issue = json.loads(gh_api(f"repos/{GH_REPO}/issues/{number}"))
    raw = gh_api(f"repos/{GH_REPO}/issues/{number}/comments", "--paginate", "--jq", ".[]")
    d = {"title": issue.get("title") or "", "body": issue.get("body") or "",
         "comments": [json.loads(l) for l in raw.splitlines() if l.strip()]}
    m = re.search(r"partition\s+(\w+)", d["title"], re.I)
    owner = m.group(1) if m else "?"
    audited = set()
    for c in d.get("comments") or []:
        first = (c.get("body") or "").strip().splitlines()[:1]
        if first and "audit" in first[0].lower():
            audited.update(n.rsplit("/", 1)[-1] for n in re.findall(r"[\w./-]+\.ipynb", first[0]))
    # series issues write items with or without backticks
    items = re.findall(r"^\s*- \[([ xX])\]\s+`?([^`\s]+\.ipynb)`?(.*)$", d["body"], re.M)
    stamps = [(i, (int(t[1]), int(t[0]), int(t[2]), int(t[3])))  # (month, day, hour, minute)
              for i, (_, _, rest) in enumerate(items) for t in AUDIT_TS.findall(rest)]
    cursor = max(stamps, key=lambda s: s[1])[0] + 1 if stamps else 0
    order = items[cursor:] + items[:cursor]
    todo = [name for box, name, _ in order if box == " " and name.rsplit("/", 1)[-1] not in audited]
    return d["title"], owner, todo, len(audited)


def resolve(item: str, catalogue: list[str]) -> str | None:
    """Checklist items are a basename or a path relative to the series; match on suffix."""
    item = item.strip().lstrip("./")
    hits = [p for p in catalogue if p == item or p.endswith("/" + item)]
    return hits[0] if len(hits) == 1 else None


LEDGER_TWINS = ("-CSharp.ipynb", "-Rust.ipynb", "-Lean.ipynb")
LEDGER_TODO, LEDGER_DONE = "non-audité", "audité"


def ledger_todo(path: Path) -> list[str]:
    """The notebooks a bot's own ledger leaves to audit, under the bot's rule (b).

    Why a ledger and not a checklist: the C#/Rust twins born since 22/11 enter no series
    checklist, so the checklist source left the Hermes partition with nothing to pre-audit
    while Hermes kept auditing those twins in FULL READ (measured 29/11: its 96 unaudited
    notebooks appear in none of its 39 checklists). Hermes keeps a ledger
    {repo path: {"status": ...}} and proposed the rule (29/11 23:44Z): a notebook marked
    "non-audité", that is a C#/Rust/Lean twin, whose "-Python.ipynb" sibling in the same
    folder is "audité". The ledger is the bot's own partition, so no partition filter here;
    open-PR collisions are skipped by the caller, as for checklists. Sorted for a stable
    order. Statuses are NFC-normalised: an NFD "é" would otherwise silently match nothing.

    The twin suffix and the "-Python" sibling are matched without case: on 30/11 19 keys of
    Hermes's ledger carried "-Csharp", which an exact "-CSharp" test would skip in silence
    (all were "rename → ..." that day, so the hole was latent). A key that differs only in
    case from its file on disk is then named unresolved by the caller, never dropped.
    Outside the rule, on purpose: a "non-audité" notebook that is not a twin (16 of 100 on
    30/11) stays out of this source, as it stays out of every checklist.
    A ledger whose root is not a JSON object raises ValueError, which every caller already
    treats as an unreadable source.
    """
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError(f"ledger root is a {type(data).__name__}, not an object")
    status = {k: unicodedata.normalize("NFC", v.get("status") or "")
              for k, v in data.items() if isinstance(v, dict)}
    folded = {k.lower(): st for k, st in status.items()}
    todo = []
    for rel, st in status.items():
        twin = next((s for s in LEDGER_TWINS if rel.lower().endswith(s.lower())), None)
        if st != LEDGER_TODO or not twin:
            continue
        sibling = rel[: -len(twin)] + "-Python.ipynb"
        if status.get(sibling, folded.get(sibling.lower())) == LEDGER_DONE:
            todo.append(rel)
    return sorted(todo)


# a failure whose cause is the link, not the notebook: the model or the MCP client did not answer
# (measured 07/12: `APITimeoutError('Request timed out.')` at 1,620-1,622 s, client-side).
TRANSIENT_MARKS = ("APITimeoutError", "McpError", "TimeoutError", "timed out", "Connection")


def rest_hours(reason: str, cooldown_h: int, transport_h: int) -> int:
    """How long a notebook rests after this attempt: 0 = retried at the next pass.

    Only an ATTEMPT rests. `no record` means the driver never reached the notebook (it crashed or
    the pass budget cut it mid-batch): before this rule it was parked a full day, when the pre-PR
    behaviour retried it at the next pass. A transport failure is transient -- the source of the two
    07/12 timeouts -- so it rests `transport_h`, not a day; a content failure rests the full
    cooldown. `--fail-cooldown 0` still means "retry every pass" for both classes.
    """
    if reason == "no record" or cooldown_h <= 0:
        return 0
    if any(m in reason for m in TRANSIENT_MARKS):
        return max(0, min(transport_h, cooldown_h))
    return cooldown_h


def resting(fail: dict | None, digest: str, fail_cooldown_h: int, transport_cooldown_h: int) -> bool:
    """True while a notebook's last unpublished attempt (see main) is younger than its rest and
    the file has not changed since: a corrective push ends the rest.

    The rest is RECOMPUTED at each pass from the recorded reason, so the pass's options make
    the law: `--fail-cooldown 0` retries every pass -- even for an entry written before -- and a
    link failure rests `--transport-cooldown` hours, not a day. An entry that froze its rest
    when it was written could not be shortened by the operator afterwards (measured 09/12:
    `--fail-cooldown 0` left the notebook resting for 24 h).
    """
    try:
        if fail_cooldown_h <= 0:
            return False
        hours = rest_hours(fail.get("reason") or "", fail_cooldown_h, transport_cooldown_h)
        rest_s = hours * 3600
        return (rest_s > 0 and fail["sha256"] == digest
                and rest_s > time.time() - datetime.fromisoformat(fail["ts"]).timestamp())
    except (AttributeError, TypeError, KeyError, ValueError):  # never attempted, unreadable entry
        return False


def pick(items: list[str], catalogue: list[str], index: dict, repo: Path,
         pr_notebooks: dict[str, list[int]], prefixes: list[str] | None,
         per_source: int, lookahead: int, failed: dict | None = None,
         fail_cooldown_h: int = 0, transport_cooldown_h: int = 0
         ) -> tuple[list[tuple[str, str]], int, list[str], int, list, int]:
    """Walk one source's todo list; return (picked [(rel, sha256)], fresh ahead, unresolved,
    outside-subpath count, open-PR skips, notebooks resting). Shared by the checklist and the
    ledger sources. A resting notebook is stepped over, not counted: the walk goes on to the
    next one instead of stopping on the same failures every pass (measured 06-07/12: two ICT C#
    twins failed five consecutive passes at the head of the ledger, 0-1 of 3 published)."""
    picked: list[tuple[str, str]] = []
    ahead, unresolved, waved, pr_skip, at_rest = 0, [], 0, [], 0
    for item in items:
        if ahead + len(picked) >= lookahead or len(picked) >= per_source:
            break
        rel = resolve(item, catalogue)
        if rel is None:
            unresolved.append(item)
            continue
        if prefixes and not any(f"/{p}" in rel for p in prefixes):
            waved += 1  # inside the series, outside the armed wave
            continue
        if pr_notebooks.get(rel):
            pr_skip.append((rel, pr_notebooks[rel]))
            continue
        digest = sha256(repo / rel)
        if index.get(rel, {}).get("sha256") == digest:
            ahead += 1  # fresh record already published for this exact file
            continue
        if resting((failed or {}).get(rel), digest, fail_cooldown_h, transport_cooldown_h):
            at_rest += 1
            continue
        picked.append((rel, digest))
    return picked, ahead, unresolved, waved, pr_skip, at_rest


def one_wave(plan: list, concurrency: int, start: int = 0) -> list:
    """At most `concurrency` notebooks, taken round-robin across the sources.

    The driver runs the whole plan under ONE semaphore of `concurrency`, so a pass lasts
    ceil(len(plan) / concurrency) waves, each of 2 stages x up to 2 attempts x (--timeout +
    the 120 s the client adds) -- not 2 x --timeout, an empty answer costs a second call.
    One wave keeps that inside PASS_BUDGET_S; a pass that overruns it is cut there.
    Round-robin, because the plan is walked source by source: a plain cut would starve every
    series at the tail of the list. The walk starts at another source every hour, since the
    pass is hourly: restarted from the first one every time, it gave the tail of a list wider
    than `concurrency` nothing at all.
    """
    if len(plan) <= concurrency:
        return plan
    pools: dict[str, list] = {}
    for entry in plan:
        pools.setdefault(entry[1], []).append(entry)   # [1] = source dir
    names = list(pools)
    first = start % len(names)
    order = names[first:] + names[:first]
    kept = []
    while len(kept) < concurrency and any(pools.values()):
        for name in order:
            if pools[name] and len(kept) < concurrency:
                kept.append(pools[name].pop(0))
    return kept


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def load_index(d: Path) -> dict:
    f = d / "index.json"
    return json.loads(f.read_text(encoding="utf-8")) if f.is_file() else {"records": {}}


def secret_hits(text: str) -> list[str]:
    return [pat for pat in SECRET_PATTERNS if re.search(pat, text)]


def read_record(src: Path, digest: str) -> tuple[dict | None, str | None]:
    """(record, None) when the driver's output can be published, else (None, why). The why is
    short on purpose: it lands in the index next to the notebook, to say why it rests."""
    if not src.is_file():
        return None, "no record"
    text = src.read_text(encoding="utf-8")
    hits = secret_hits(text)
    if hits:
        return None, f"withheld, secret-like pattern {hits}"
    rec = None
    try:
        rec = json.loads(text)
    except ValueError as exc:
        return None, f"unreadable record ({str(exc)[:80]})"
    if not rec.get("parsed"):
        return None, f"parsed=False, {str(rec.get('error'))[:160]}"
    if (rec.get("fingerprint") or {}).get("sha256") != digest:
        return None, "sha256 changed during the audit"
    return rec, None


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--series", type=int, nargs="*", default=[], help="#17073 series issue numbers")
    ap.add_argument("--ledger", action="append", default=[], metavar="OWNER=PATH",
                    help="a bot's own audit ledger as a source (see ledger_todo); OWNER is the "
                         "deliverer's owner name (e.g. Hermes). Repeatable")
    ap.add_argument("--per-series", type=int, default=3, help="max notebooks per source (series or ledger) and run")
    ap.add_argument("--subpath", action="append", default=[], metavar="ISSUE:PREFIX[,PREFIX...]",
                    help="per series, keep only items resolving under one of these path prefixes "
                         "-- wave scoping inside a wide series (e.g. 19451:Audio/ for GenAI/Audio)")
    ap.add_argument("--lookahead", type=int, default=6,
                    help="fresh records kept ahead of the bot per series (a bot reads ~1 notebook/h)")
    ap.add_argument("--concurrency", type=int, default=6,
                    help="6 needs the audit model's raised request budget (sk-agent config: "
                         "qwen3.6-35b-a3b-audit, request_timeout_s)")
    ap.add_argument("--fail-cooldown", type=int, default=24, metavar="HOURS",
                    help="a notebook whose last attempt was not published is left alone this many "
                         "hours (0 = retried every pass)")
    ap.add_argument("--transport-cooldown", type=int, default=2, metavar="HOURS",
                    help="same, for an attempt that died on the link (model or MCP timeout): "
                         "transient, so a short rest, not a day (0 = retried every pass)")
    ap.add_argument("--pass-state",
                    default=os.environ.get("NB_AUDIT_PASS_STATE")
                    or str(Path(os.environ.get("LOCALAPPDATA", "/tmp")) / "nbaudit" / "last-pass.json"),
                    help="where this pass writes its counts (planned, published, at_rest, fresh "
                         "ahead) for the hourly wrapper to copy into last-result.json ('' = nowhere). "
                         "The hourly wrapper sets NB_AUDIT_PASS_STATE rather than passing the flag, "
                         "so an OLD runner in a mixed tree still runs (it writes no counts).")
    ap.add_argument("--repo", default=os.environ.get("NB_AUDIT_REPO", ""),
                    help="CoursIA checkout (required, or NB_AUDIT_REPO): an input of the run, "
                         "not a harness binding (F2, vllm#438)")
    # local on purpose: neither bot can read the GDrive share, and DriveFS is the slow link on ai-01
    ap.add_argument("--landing", default=str(Path(os.environ.get("LOCALAPPDATA", "/tmp")) / "nbaudit" / "landing"))
    ap.add_argument("--work-dir", default=str(Path(os.environ.get("TEMP", "/tmp")) / "nbaudit-runner"))
    ap.add_argument("--dry-run", action="store_true", help="select and print; no model call, no write")
    args = ap.parse_args()
    if not args.repo:
        ap.error("--repo is required (or NB_AUDIT_REPO): the CoursIA checkout is an input of the "
                 "run, not a harness binding (F2, vllm#438)")
    if not args.series and not args.ledger:
        ap.error("give at least one source: --series and/or --ledger")
    if args.fail_cooldown < 0 or args.transport_cooldown < 0:
        ap.error("--fail-cooldown and --transport-cooldown are numbers of hours, 0 or more")
    ledgers = []
    for spec in args.ledger:
        owner, sep, lpath = spec.partition("=")
        if not (sep and owner.strip() and lpath.strip()):
            ap.error(f"--ledger expects OWNER=PATH, got {spec!r}")
        ledgers.append((owner.strip(), lpath.strip()))

    landing, work = Path(args.landing), Path(args.work_dir)
    lock = work / "runner.lock"
    held = take_lock(lock)
    if held is None:
        log(f"another run holds {lock} (pid {lock_note(lock)}); exit")
        return 0
    try:
        repo = Path(args.repo)
        head = refresh_clone(repo) if not args.dry_run else git(repo, "rev-parse", "HEAD").strip()
        catalogue = [p for p in git(repo, "ls-files", "*.ipynb").splitlines() if p.startswith(NB_ROOT)]
        log(f"clone {repo} @ {head[:10]}, {len(catalogue)} notebooks")

        # (issue or None, source dir, owner, rel, sha, ledger path or None)
        plan: list[tuple[int | None, str, str, str, str, str | None]] = []
        # A series whose checklist cannot be read (GitHub unreadable -- the 5,000/h GraphQL quota is
        # shared fleet-wide and fails transiently, measured 08/10 14:05Z) is skipped rather than
        # aborting the whole pass: the other series are still worth reading. But the pass is then NOT
        # clean and must not report success, hence `errors` in the returns below.
        errors = 0
        # summed over the sources, for the empty-plan verdict and the pass state (see idle_verdict)
        at_rest_total = ahead_total = 0
        # per-series wave scoping: keep only items resolving under one of the prefixes
        sub = {int(k): [p.strip() for p in v.split(",") if p.strip()]
               for k, v in (s.split(":", 1) for s in args.subpath)}
        # notebooks an open PR is about to change: auditing them now is thrown-away work.
        # A failed scan fails OPEN (no skipping): a stale record is harmless, a stalled
        # workload is not -- same isolation philosophy as the per-series guard below.
        try:
            scan: dict = {}
            pr_notebooks, n_prs = open_pr_notebooks(work, scan)
            log(f"open-PR collision scan: {len(pr_notebooks)} notebook(s) touched by the "
                f"{n_prs} open PR(s) ({scan.get('refreshed', 0)} refreshed, "
                f"{scan.get('cached', 0)} served from cache)")
        except RuntimeError as exc:
            pr_notebooks, n_prs = {}, 0
            log(f"open-PR collision scan unreadable ({str(exc)[:160]}) -- NOT skipping on "
                f"collisions this pass")
        for n in args.series:
            try:
                title, owner, unchecked, n_commented = series_checklist(n)
            except RuntimeError as exc:
                log(f"#{n}: checklist unreadable ({str(exc)[:160]}) -- series skipped this pass")
                errors += 1
                continue
            sdir = f"{n}-" + slug(re.sub(r"^\[Audit #17073\]\s*Série\s*|\s*—\s*partition.*$", "", title))[:60]
            idx = load_index(landing / sdir)
            picked, ahead, unresolved, waved, pr_skip, at_rest = pick(
                unchecked, catalogue, idx["records"], repo, pr_notebooks, sub.get(n),
                args.per_series, args.lookahead, idx.get("failed"),
                args.fail_cooldown, args.transport_cooldown)
            plan += [(n, sdir, owner, rel, digest, None) for rel, digest in picked]
            at_rest_total += at_rest
            ahead_total += ahead
            log(f"#{n} {owner}: {len(unchecked)} to audit ({n_commented} audited in comments), "
                f"{ahead} fresh ahead, {len(picked)} picked"
                + (f", {waved} outside subpath" if waved else "")
                + (f", {len(unresolved)} unresolved {unresolved[:3]}" if unresolved else "")
                + (f", {len(pr_skip)} open-PR skip "
                   f"{[(r.rsplit('/', 1)[-1], p) for r, p in pr_skip[:3]]}" if pr_skip else "")
                + (f", {at_rest} resting after an unpublished attempt" if at_rest else ""))
        # A ledger that cannot be read (bot seat down, file mid-write) skips that source only
        # and marks the pass unclean -- same isolation as an unreadable checklist above.
        for owner, lpath in ledgers:
            sdir = "ledger-" + slug(owner)
            try:
                todo = ledger_todo(Path(lpath))
            except (OSError, ValueError) as exc:
                log(f"ledger {owner}: unreadable ({str(exc)[:160]}) -- source skipped this pass")
                errors += 1
                continue
            idx = load_index(landing / sdir)
            picked, ahead, unresolved, _, pr_skip, at_rest = pick(
                todo, catalogue, idx["records"], repo, pr_notebooks, None, args.per_series,
                args.lookahead, idx.get("failed"), args.fail_cooldown, args.transport_cooldown)
            plan += [(None, sdir, owner, rel, digest, lpath) for rel, digest in picked]
            at_rest_total += at_rest
            ahead_total += ahead
            log(f"ledger {owner}: {len(todo)} to audit under its rule, "
                f"{ahead} fresh ahead, {len(picked)} picked"
                + (f", {len(unresolved)} not in the clone {unresolved[:3]}" if unresolved else "")
                + (f", {len(pr_skip)} open-PR skip "
                   f"{[(r.rsplit('/', 1)[-1], p) for r, p in pr_skip[:3]]}" if pr_skip else "")
                + (f", {at_rest} resting after an unpublished attempt" if at_rest else ""))
        if len(plan) > args.concurrency:
            log(f"plan of {len(plan)} capped at --concurrency ({args.concurrency}): one wave "
                f"per pass, round-robin across sources (see one_wave)")
            plan = one_wave(plan, args.concurrency, start=int(time.time() // 3600))
        if not plan:
            rc = idle_verdict(errors, at_rest_total, ahead_total)
            if rc and not errors:
                log(f"nothing to publish: every to-do notebook rests after an unpublished attempt "
                    f"({at_rest_total}) and no fresh record is ahead -- a famine, not an idle")
            else:
                log("nothing to do" if not errors
                    else f"nothing to do, but {errors} source(s) were unreadable")
            if not args.dry_run:
                write_pass_state(args.pass_state, 0, 0, at_rest_total, ahead_total, errors, rc)
            return rc
        for n, sdir, owner, rel, digest, _ in plan:
            log(f"  plan {f'#{n}' if n else 'ledger'} {owner} {rel} sha256:{digest[:12]}")
        if args.dry_run:
            log(f"DRY-RUN: {len(plan)} notebooks would be audited; nothing written")
            return 0

        # the driver resumes on parsed records: a per-run out dir forces a fresh audit
        run_dir = work / datetime.now(timezone.utc).strftime("run-%Y%m%dT%H%M%SZ")
        cmd = [str(SK_PY), str(DRIVER), "--repo", str(repo), "--out-dir", str(run_dir),
               "--concurrency", str(args.concurrency), *[p[3] for p in plan]]
        t0 = time.time()
        try:
            rc = subprocess.run(cmd, cwd=str(HERE), timeout=PASS_BUDGET_S).returncode
        except subprocess.TimeoutExpired:
            rc = -1
            log(f"driver killed at the pass budget ({PASS_BUDGET_S} s): the records it finished "
                f"are published below, the others are retried at the next pass")
        log(f"driver rc={rc} in {time.time() - t0:.0f} s")

        published = 0
        now = datetime.now(timezone.utc).isoformat(timespec="seconds")
        for n, sdir, owner, rel, digest, lpath in plan:
            src = run_dir / f"{slug(rel)}.json"
            rec, why = read_record(src, digest)
            if why:
                log(f"  not published {rel}: {why}")
            dest = landing / sdir
            dest.mkdir(parents=True, exist_ok=True)
            idx = load_index(dest)
            if why:  # only an ATTEMPT rests; `no record` = the driver never reached this notebook
                idx.setdefault("failed", {})[rel] = {
                    "ts": now, "sha256": digest, "reason": why,
                    # informational: the rest is recomputed at each pass from `reason` and the
                    # pass's options (see resting), so this field may go stale -- the reason
                    # is the truth.
                    "hours": rest_hours(why, args.fail_cooldown, args.transport_cooldown)}
            else:
                shutil.copyfile(src, dest / src.name)
                idx.get("failed", {}).pop(rel, None)
                nf = rec.get("findings") or []
                idx["records"][rel] = {
                    "file": src.name, "owner": owner, "issue": n, "audited_at": rec.get("started"),
                    **(rec.get("fingerprint") or {}), "verdict": rec.get("verdict"),
                    "findings_valid": sum(bool(f.get("valid")) for f in nf), "findings_total": len(nf),
                    "verifs_clean": sum(v.get("rc") == 0 for v in rec.get("verifs") or []),
                    "verifs_total": len(rec.get("verifs") or []),
                }
                if lpath:  # the deliverer re-reads this ledger, not a checklist, before sending
                    idx["records"][rel]["ledger"] = lpath
            idx["updated"] = now
            (dest / "index.json").write_text(json.dumps(idx, ensure_ascii=False, indent=1), encoding="utf-8")
            published += rec is not None
        log(f"published {published}/{len(plan)} records under {landing}")
        verdict = publish_verdict(published, len(plan), rc, errors)
        write_pass_state(args.pass_state, len(plan), published, at_rest_total, ahead_total,
                         errors, verdict)
        return verdict
    finally:
        held.close()


if __name__ == "__main__":
    sys.exit(main())
