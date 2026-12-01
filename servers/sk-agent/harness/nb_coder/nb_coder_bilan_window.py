#!/usr/bin/env python3
# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Authored here (window bilan port) — no jsboige/vllm original. The lane-local
# original (D:/dev/claudish/.tmp/consolid/bilan_window.py on po-2028, 29-30/11, the
# MiniMax bonus windows) hard-coded its root and its window; this port takes them as
# arguments and splits bilan() / render() / main(). Same readers, same dedups, same
# lines: on the real state root both printed the same 30 lines. This tree is the
# source of truth.
# Harness base is the vllm re-copy @ 7a09e1caec22441d9402ab25a222206c8905bfe1.
# -----------------------------------------------------------------------------
"""nb_coder bilan for an ISO window, from the state dirs. Read-only.

Instruments
  ledger.jsonl : one record per ATTEMPT (calls resets per record), fields
                 started/finished/verdict/calls/pr. Dedup by (issue, started).
  driver.log   : the sk-agent server log; often copied IDENTICAL into every grain
                 dir of a batch, and recopied by a resume -> dedup by LINE
                 (ms timestamp + text), never by file.
A usage line  = one 200 answer with a body: `OpenAI usage: CompletionUsage(...)`.
A cut         = a usage line whose completion_tokens == the output cap.
A LaneBudget death = a 429 whose body says `[LaneBudget]`.

Layout read: ``<root>/<batch>/<runs|resume>/<grain>/{ledger.jsonl,driver.log}`` -- the
run kind is the directory ABOVE the grain (label ``<batch>/<runs|resume>``), and a
`runs` record replaces a `resume` one for the same (issue, started). Any ledger
at another depth (a `<batch>/<control>/ledger.jsonl`, one record long) is not read.

The window is HALF-OPEN at minute granularity: ``[W0, W1)``. A stamp is read
on its first 19 characters and compared with the two 16-character bounds, so
the start minute is in and the end minute is out. The seat script behaved
that way; it is kept and named here rather than changed in the move.

    python nb_coder_bilan_window.py <state root> --from 2026-11-28T01:39Z \
        --to 2026-11-30T12:00Z [--cap 32768]

``bilan()`` returns the readings, ``render()`` prints them, ``main()`` glues
both. Nothing here writes, calls a model or reads a network.
"""
import argparse
import collections
import glob
import json
import os
import re
import sys

BUILD_MAX_TOKENS = 32768  # the driver's own constant; a cut is measured against it

BOUND_RE = re.compile(r"^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})Z?$")
STAGE_KEYS = ("stage0_s", "stage1_s", "stage2_s", "stage4_s", "stage5_s")
USAGE_RE = re.compile(
    r"OpenAI usage: CompletionUsage\(completion_tokens=(\d+), prompt_tokens=(\d+), "
    r"total_tokens=(\d+)")
LB_RE = re.compile(r"\[LaneBudget\]")
SPEC_RE = re.compile(r"Agent spec: base=([\w\-]+) model=([\w\.\-]+)")
GRAIN_GLOB = os.path.join("*", "*", "*")


def _iso(s):
    """First 16 characters, space-separated: `2026-11-28T01:39Z` -> `2026-11-28 01:39`."""
    return s.replace("T", " ")[:16]


def bilan(root, w0, w1, cap=BUILD_MAX_TOKENS):
    """Every reading of the window, as a dict. Read-only; raises on an absent root."""
    if not os.path.isdir(root):
        raise NotADirectoryError(f"state root not found: {root}")
    for b in (w0, w1):
        if not BOUND_RE.match(b):
            raise ValueError(f"bound {b!r}: expected YYYY-MM-DDTHH:MM or ...Z")
    lo, hi = _iso(w0), _iso(w1)
    if hi < lo:
        raise ValueError(f"empty window: {lo} .. {hi}")
    inside = lambda ts: lo <= ts <= hi  # noqa: E731  (19-char stamp vs 16-char bounds)

    # ---------------- ledger ----------------
    att = {}
    copied = 0
    for p in sorted(glob.glob(os.path.join(root, GRAIN_GLOB, "ledger.jsonl"))):
        batch = os.path.relpath(p, root).split(os.sep)[0]
        label = batch + "/" + os.path.basename(os.path.dirname(os.path.dirname(p)))
        for line in open(p, encoding="utf-8"):
            line = line.strip()
            if not line:
                continue
            d = json.loads(line)
            st = d.get("started")
            if not st:
                continue
            key = (d.get("issue"), st[:19])
            prev = att.get(key)
            if prev is not None:
                copied += 1
                if not ("/runs" in label and "/resume" in prev[0]):
                    continue                     # the earlier record stays
            att[key] = (label, d)

    recs = [(b, d) for (issue, st), (b, d) in att.items()
            if inside(st.replace("T", " "))]
    cls = collections.Counter()
    kind = collections.Counter()
    calls = collections.Counter()
    prs = []
    wall = collections.Counter()
    for b, d in recs:
        v = d.get("verdict") or "NONE"
        k = re.sub(r"\d+", "N", v.split(":")[0])
        cls[k] += 1
        kind[b.split("/")[-1]] += 1
        calls[k] += int(d.get("calls") or 0)
        if d.get("pr"):
            prs.append((d.get("issue"), d.get("pr"), b, (d.get("finished") or "")[:19],
                        d.get("lane")))
        for sk in STAGE_KEYS:
            if d.get(sk) is not None:
                wall[sk] += float(d[sk])
    spans = [(d.get("started"), d.get("finished")) for _, d in recs if d.get("finished")]

    # ---------------- logs ----------------
    seen = set()
    bym = collections.defaultdict(lambda: [0, 0, 0, 0])   # model -> answers, in, out, cuts
    lb_msgs = collections.Counter()
    agents = collections.Counter()
    retry_after = []
    sizes = set()
    n_usage = n_cut = n_over = n_lb = 0
    tok_in = tok_out = 0
    for p in sorted(glob.glob(os.path.join(root, GRAIN_GLOB, "driver.log"))):
        sizes.add(os.path.getsize(p))
        model = "?"
        for line in open(p, encoding="utf-8", errors="replace"):
            sm = SPEC_RE.search(line)
            if sm and "Agent spec:" in line:
                model = sm.group(2)
            ts = line[:19].replace("T", " ")
            if len(ts) != 19 or ts[4] != "-" or not inside(ts):
                continue
            if line in seen:
                continue
            m = USAGE_RE.search(line)
            if m:
                seen.add(line)
                n_usage += 1
                tok_in += int(m.group(2))
                tok_out += int(m.group(1))
                b = bym[model]
                b[0] += 1
                b[1] += int(m.group(2))
                b[2] += int(m.group(1))
                if int(m.group(1)) == cap:
                    n_cut += 1
                    b[3] += 1
                if int(m.group(1)) > cap:
                    n_over += 1
                continue
            if LB_RE.search(line):
                seen.add(line)
                n_lb += 1
                a = re.search(r"agent=([\w\-]+)", line)
                agents[a.group(1) if a else "?"] += 1
                r = re.search(r"retry after (\d+)s", line)
                if r:
                    retry_after.append(int(r.group(1)))
                w = re.search(r"\((\d+) of (\d+) output tokens", line)
                if w:
                    lb_msgs[(w.group(1), w.group(2))] += 1

    return {
        "window": (lo, hi), "cap": cap,
        "copied": copied, "attempts": len(recs),
        "issues": len({d.get("issue") for _, d in recs}),
        "batches": len({b for b, _ in recs}),
        "kinds": dict(kind),
        "verdicts": [(k, n, calls[k]) for k, n in cls.most_common()],
        "sum_calls": sum(calls.values()),
        "prs": sorted(prs),
        "stage_hours": {k: round(v / 3600, 1) for k, v in sorted(wall.items())},
        "finished": len(spans),
        "first": min((a for a, _ in spans), default=None),
        "last": max((b_ for _, b_ in spans), default=None),
        "usage_answers": n_usage, "prompt_tokens": tok_in, "completion_tokens": tok_out,
        "cuts": n_cut, "above_cap": n_over,
        "by_model": sorted(((k, tuple(v)) for k, v in bym.items()),
                           key=lambda kv: -kv[1][2]),
        "lb_lines": n_lb, "lb_agents": dict(agents), "lb_windows": dict(lb_msgs),
        "retry_after": (min(retry_after), max(retry_after)) if retry_after else None,
        "log_files": len(glob.glob(os.path.join(root, GRAIN_GLOB, "driver.log"))),
        "log_sizes": sorted(sizes),
    }


def render(r):
    """The lines of the seat script, same labels, same order."""
    out = [f"WINDOW {r['window'][0]} .. {r['window'][1]} (driver.log stamps are UTC: "
           "first stamp equals the record's `started`; end minute excluded)",
           f"copied attempts seen in more than one state dir: {r['copied']}",
           f"LEDGER attempts in window {r['attempts']} · issues {r['issues']}"
           f" · batches {r['batches']}",
           f"attempts by run kind: {r['kinds']}",
           "VERDICTS (attempts / calls recorded by the driver):"]
    out += [f"  {n:4d}  {c:5d}  {k}" for k, n, c in r["verdicts"]]
    out += [f"sum calls {r['sum_calls']}",
            f"PR from ledger: {r['prs']}",
            f"stage wall-clock hours: {r['stage_hours']}"]
    if r["finished"]:
        out.append(f"attempts with a finish: {r['finished']} first {r['first'][:19]} "
                   f"last {r['last'][:19]}")
    out.append(f"LOGS usage answers {r['usage_answers']} · prompt_tokens "
               f"{r['prompt_tokens']} · completion_tokens {r['completion_tokens']}"
               f" · cuts@{r['cap']} {r['cuts']}")
    out.append("LOGS by model (answers, prompt, completion, cuts@cap):")
    out += [f"  {k:28s} {v[0]:5d} {v[1]:11d} {v[2]:10d} {v[3]:4d}" for k, v in r["by_model"]]
    out += [f"LOGS answers above the cap: {r['above_cap']}",
            f"LOGS LaneBudget 429 lines {r['lb_lines']} · by agent {r['lb_agents']}",
            f"LOGS LaneBudget window readings (used, cap): {r['lb_windows']}"]
    if r["retry_after"]:
        out.append(f"LOGS retry_after s min/max {r['retry_after'][0]} {r['retry_after'][1]}")
    out.append(f"LOGS driver.log files {r['log_files']} · distinct sizes "
               f"{len(r['log_sizes'])} (fewer sizes than files = copies, deduped by line)")
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("root", help="state root: <root>/<batch>/<runs|resume>/<grain>/")
    ap.add_argument("--from", dest="w0", required=True, help="YYYY-MM-DDTHH:MM[Z], included")
    ap.add_argument("--to", dest="w1", required=True, help="YYYY-MM-DDTHH:MM[Z], excluded")
    ap.add_argument("--cap", type=int, default=BUILD_MAX_TOKENS,
                    help="output cap a `cut` is measured against (default %(default)s)")
    a = ap.parse_args(argv)
    try:
        r = bilan(a.root, a.w0, a.w1, a.cap)
    except (NotADirectoryError, ValueError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    for line in render(r):
        print(line)
    return 0


if __name__ == "__main__":
    sys.exit(main())
