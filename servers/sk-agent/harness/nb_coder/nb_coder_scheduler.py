#!/usr/bin/env python3
# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Copied verbatim from jsboige/vllm @ 7a09e1caec22441d9402ab25a222206c8905bfe1
# original path: myia_vllm/scripts/adoption/nb_coder/nb_coder_scheduler.py
# Source of truth is THIS tree since the 22/11 cutover (#4781): fix bugs here. The
# jsboige/vllm copy is frozen at the SHA above: never re-copy it over this tree.
# -----------------------------------------------------------------------------
"""nb_coder_scheduler.py — capacity-aware batch scheduler above nb_coder_driver (#468).

The driver already refuses a notebook when swift_capacity_gate.py is not green
(--gate-mode block -> verdict deferred-by-capacity-gate). What was missing for
opportunistic batch filling is the LOOP above it:

  * keep at most N grains in flight, counted against the live engine `running`
    gauge (the ramp target is a TOTAL request target, not a private slot count);
  * launch only while the gate is green; yellow/red/unknown hold NEW launches and
    NEVER terminate a driver already in flight (the standing admission contract:
    no kill in flight, no tool replay);
  * re-offer capacity-deferred grains after a backoff instead of losing them;
  * promote a measured ramp step (2 -> 3 -> 4) only after enough clean
    completions, sustained green, and no red/unknown since the step started.

Everything is persisted: state.json (recoverable queue status + ramp report) and
scheduler.jsonl (one JSON event per decision). A STOP file freezes new launches
without touching the grains already running.

Input: a JSONL queue, one grain per line, exactly the fields the driver knows:

    {"issue":26997,"notebook":"MyIA.AI.Notebooks/Physique/.../X.ipynb"}
    {"issue":26998,"notebook":"...","max_stage":2,"claim":true,"agent":"notebook-coder"}

Run (foreground, Ctrl-C leaves children running and marks them orphaned):

    python nb_coder_scheduler.py --queue grains.jsonl --repo D:/CoursIA \
        --lane myia-ai-01:nb-coder --claim --ramp 2,3,4 --gate-mode block

Offline tests: test_nb_coder_scheduler.py (fake gate + fake driver, no engine,
no GitHub).
"""

from __future__ import annotations

import argparse
import atexit
import hashlib
import importlib.util
import json
import os
import re
import subprocess
import sys
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent

# The seat-wide slot semaphore (28/11). Loaded by path: the harness modules are run by
# path (the driver, the offline tests), not as an installed package.
_seat_spec = importlib.util.spec_from_file_location(
    "nb_coder_seat", HERE / "nb_coder_seat.py")
nb_coder_seat = importlib.util.module_from_spec(_seat_spec)
_seat_spec.loader.exec_module(nb_coder_seat)
SeatSlots = nb_coder_seat.SeatSlots

# Item fields are a closed set: a queue line is operator-authored input, and an
# unknown key almost always means a typo ("notebok") silently falling back to a
# default. Refuse loud instead.
ITEM_FIELDS = {
    "issue": int,
    "notebook": str,
    "source_nb": str,          # creation mode (--source-nb): the Python twin's repo-relative
                               # path — every wave-1 parity grain (#27099-#27116) is a CREATION
    "from_spec": bool,         # creation with NO twin (--from-spec): the issue's cell plan is
                               # the reference; exclusive with source_nb, requires meta_from
    "meta_from": str,          # --meta-from: repo-relative notebook whose kernelspec the new one
                               # inherits; required with from_spec, optional with source_nb
    "max_stage": int,
    "claim": bool,
    "claim_late": bool,        # --claim-late: no [CLAIMED] before an openable PR (CoursIA
                               # auto-pick rule 21/11); needs claim and max_stage 5
    "hold_pr": bool,           # --hold-pr: the branch is pushed, no PR is opened (one PR per
                               # series, opened by the lane); needs max_stage 5
    "fresh_worktree": bool,
    "agent": str,
    "intention": str,
    "write_mode": str,
    "exec_mode": str,
    "kernel_override": str,
    "verifier_agent": str,
    "coder_model": str,         # per-step model selection (#4831): unset = the --agent
                                # preset's own model (seat default)
    "verifier_model": str,
    "spec_model": str,
    "spec_mode": str,           # "skip" (default) | "run" -- the skip is a DECLARED choice
                                # of the calling lane, traced on the driver's run record
    "timeout": int,
    "max_tokens": int,
    "repair_rounds": int,
    "revise_rounds": int,      # constructive-review rounds after a verify-reject
    "revise_max_tokens": int,  # --revise-max-tokens: per-grain cap of ONE revision answer
    "revise_drain": int,        # --revise-drain: extra answers to the findings an answer left unanswered
    "allow_foreign_origin": bool,
    "revise_from": str,        # --revise-from <issue-N.json> (22/11): RESUME a content failure
                               # (verify-reject / gates-failed / built-execution-failed) on its
                               # already-built notebook — no new plan, no new build. 41 such
                               # grains were rebuilt from scratch or released instead (w3a-w3x)
    "verify_from": str,        # --verify-from <issue-N.json>: re-verify a crashed verifier
    "operator_cells": str,     # --operator-cells <file.json> (29/11), with revise_from only:
                               # cells the operator rewrote, applied before any model turn
    "retry": int,              # retry generation: raise it to re-offer a FAILED grain once
                               # (scheduler-only, never passed to the driver)
    "create_anyway": bool,     # scheduler-only: the operator read the notebook of the same
                               # name found at ANOTHER path of origin/main and wants this
                               # creation all the same (see SUPERSEDED_STATUS)
    "heavy_build": bool,       # scheduler-only: this grain compiles crates outside std (z3...).
                               # While it runs an ORANGE host keeps --orange-max-active grains
}
# Verdicts the driver itself treats as success (its own exit-0 list, kept in
# sync so a rc!=0 wrapper around a successful verdict is still classified done).
# Verdicts a driver emits when the grain itself did nothing wrong and the same launch
# should simply happen later: the capacity gate refused, or the claim guard never
# answered (deferred-by-claim-timeout, 21/11: it used to surface as `crashed:`).
# deferred-by-claim-implicit-occupation (21/11): another lane's open PR on the same LOT
# issue, disjoint from this notebook, made the guard answer IMPLICIT; it clears when
# that PR merges.
# deferred-by-github-rate-limit (21/11): the shared per-user REST bucket ran dry
# (0/5000) and CoursIA#27134's 2.3c died at its issue fetch, 30 s after launch, as a
# `crashed:` run failure that consumed its retry and blocked the ramp. Nothing in the
# grain was wrong; it waits until the bucket refills (`:reset=<epoch>`, read by the driver
# from the free rate_limit endpoint) and launches again.
# deferred-by-provider-rate-limit (23/11): a MODEL provider's 429. Measured 00:08-00:09Z on
# po-2028:claudish: a five-hour usage window ran dry under two concurrent batches, four
# stage-2 builds died as `stage2-call-failed: … 'rate_limit_error' …` — run failures, each
# one posting [RELEASED], which CoursIA's guard reads as a three-day, fleet-wide RELACHEE on
# notebooks nothing had judged; a fifth, released on the reject a walled revision round never
# answered, met the same refusal one call later. The driver names the refusal bare; `:wall`
# marks a window wall, waited out on its announced clock (PROVIDER_WALL_WAIT_S is the floor
# used when that clock cannot be read).
# ... the same verdict also carries a KEY's credit wall (27/11), which a provider answers
# with a 403 (`Key limit exceeded (total limit). … does not reset`) instead of a 429: same
# deferral, never `:wall` — a dead cascade leg announces no reset to wait on.
# deferred-by-endpoint-unreachable (26/11): the transport to the model endpoint was CUT.
# Measured 01:27Z on po-2028:claudish (batch o42, CoursIA#28664): the Docker engine of the
# host restarted mid-run, the proxy came back at 01:28:11Z, and a build call died on
# `APIConnectionError('Connection error.')` (httpcore2.ReadError). Classed a run failure, it
# spent the grain's first launch for a refusal the grain never caused. Ordinary backoff: a
# restart is over in seconds to minutes, and the launches are bounded by --max-attempts.
# deferred-by-empty-cut (28/11): a call spent its whole max_tokens and left almost nothing
# visible. Measured on po-2028:claudish run records (batches o74b/o76b/o81b/o88b/o94b): 8
# calls requested from `nb-minimax` were served by glm-5.3 after a relay fall-through on the
# proxy (claudish#1259), each at completion_tokens 32768 with 2-3 visible chars, and were
# minted `stage2-unparsed` or an `unparsed` revision round -- content failures for calls
# that judged nothing. Probed on an hourly floor (EMPTY_CUT_WAIT_S), like a window wall.
# A provider 429 met while the seat relay is NOT nominal is not a provider wall.
# Measured 28/11 on po-2028:claudish: the seat runs a local claudish proxy
# (http://127.0.0.1:3000) that normally RELAYS to the hub; its /health carries a `role`
# field, and "relay-nominal" means the requests go to the hub. The hub heartbeat flapped
# at 20:10:42Z and the role turned relay-autonomous until 20:13:09Z: the local proxy
# then served the request ITSELF, with another provider. A grain met a z.ai 429
# (code 1308) at 20:10:59Z, inside that window; the scheduler read it as a provider
# rate limit, applied the hourly wall wait (PROVIDER_WALL_WAIT_S) and spent one of the
# four launches. Two minutes later the relay was nominal again and MiniMax accepted the
# SAME call: one false 429 had cost an hour and a launch, for a refusal the nominal
# provider never made.
# The rule: with --relay-health-url set, a 429 met while the relay is not nominal (or
# within RELAY_FLAP_WINDOW_S of a non-nominal sample) DEFERS the grain with the launch
# REFUNDED and the ordinary backoff -- no wall wait. The flag is unset by default: the
# behaviour is then byte-for-byte the one above.
PROVIDER_RATE_LIMIT_VERDICT = "deferred-by-provider-rate-limit"
ENDPOINT_UNREACHABLE_VERDICT = "deferred-by-endpoint-unreachable"
# deferred-by-engine-unreachable (23/12): the model ENGINE was down or restarting.
# Measured on ai-01:vllm, CoursIA#33987: 127.0.0.1:5002 was restarted on an announced
# window (~2 min); the build call died `stage2-call-failed` on HTTP 500, and the
# scheduler classed the grain a terminal failure, releasing claim and worktree. Like the
# relay deferral below, the launch is REFUNDED and waits the ordinary backoff, bounded by
# ENGINE_REFUND_MAX; past the bound the generic deferred path spends launches as before.
ENGINE_UNREACHABLE_VERDICT = "deferred-by-engine-unreachable"
# The PRE-WORK capacity refusal: the driver's own gate probe, run after its claim check and
# issue fetch and BEFORE any model call, came back non-green. The driver names it bare;
# a refusal met mid-run, after real work, carries a suffix
# (`deferred-by-capacity-gate: capacity gate refused dispatch …`, gate_refusal_verdict).
# Measured 28-29/11 on myia-ai-01 (conveyor-20261128): the scheduler launches on a green
# gate, the driver probes again 60-120 s later (median 123 s) and, on a KV-saturated engine
# whose gate flips between green and red at minute scale, reads red (running 5, waiting 2).
# 38 such refusals, each counted as a launch: CoursIA#29148, #29149 and #29150 reached
# --max-attempts and `attempts-exhausted` with no content failure at all. A bare refusal
# judged nothing, so its launch is REFUNDED; its backoff grows on its own counter (a
# refunded attempt would otherwise pin the wait at --backoff-s and relaunch on every green
# flicker, each relaunch paying a guard enumeration on the shared REST bucket), and the
# loop is bounded by --max-gate-refusals instead of --max-attempts.
CAPACITY_GATE_PREWORK_VERDICT = "deferred-by-capacity-gate"
# Gate verdicts that mean "start" (#2280). `not-applicable` is the probe's answer on a seat
# that DECLARES no local engine (SWIFT_GATE_ENGINE=none, exit 0): its contract reads "both
# mean start", and the driver already starts on it (it decides on the exit code). The
# scheduler used to hold it as `gate-not-applicable`, so a seat without an engine never
# launched a grain unless the operator switched the gate off altogether.
GATE_START_VERDICTS = frozenset({"green", "not-applicable"})
EMPTY_CUT_VERDICT = "deferred-by-empty-cut"
# deferred-by-revise-timeout (02/12): a revision call that died on its time budget answered
# nothing; it used to fall through to the reject it was meant to answer (`verify-reject`,
# reservation released). Measured by ai-01:vllm on CoursIA#29787, #29793 and #29796.
# Ordinary backoff; the launch is NOT refunded, so --max-attempts bounds the relaunches.
REVISE_TIMEOUT_VERDICT = "deferred-by-revise-timeout"
# deferred-by-claim-guard-transient (03/12): the claim guard could not MEASURE the
# open-PR legs because GitHub's side failed -- `gh api graphql` answered HTTP 502 for
# a few minutes, and the guard answered its fail-closed rc=2, which says "absence de
# mesure", not BLOCKED. The driver read that as a scope problem and burned four grains
# (CoursIA#29799, #29803, #29808, #29805), two of them [RELEASED] for a GitHub outage.
# The grain did nothing wrong: it waits, and the next launch re-reads the claim.
CLAIM_GUARD_TRANSIENT_VERDICT = "deferred-by-claim-guard-transient"
# deferred-by-worktree-timeout (22/12): `git worktree add` / `remove` ran out of its budget
# because the shared clone was being repacked. Used to surface as `crashed:TimeoutExpired`
# (claim released, CoursIA#33485). Ordinary backoff; the launch is NOT refunded.
WORKTREE_TIMEOUT_VERDICT = "deferred-by-worktree-timeout"
# deferred-by-mcp-plugin (23/12): a plugin of the agent did not start in time on a busy host
# (CoursIA#34126, #33744). No model call was made. Ordinary backoff; the launch is NOT refunded.
MCP_PLUGIN_VERDICT = "deferred-by-mcp-plugin"
# deferred-by-github-timeout (28/12): a `gh` call outlived its budget (60-120 s). The
# request may have reached GitHub, so the driver does not replay it. It used to surface as
# `crashed:TimeoutExpired`, a run failure that released the claim and the worktree of a
# grain nothing had judged. No incident on record: the class was named by the review of
# ms#2509. Ordinary backoff; the launch is NOT refunded.
GITHUB_TIMEOUT_VERDICT = "deferred-by-github-timeout"
DEFERRED_VERDICT_PREFIXES = (
    "deferred-by-capacity-gate",
    "deferred-by-claim-timeout",
    "deferred-by-claim-implicit-occupation",
    "deferred-by-claim-guard-transient",
    "deferred-by-github-rate-limit",
    PROVIDER_RATE_LIMIT_VERDICT,
    ENDPOINT_UNREACHABLE_VERDICT,
    ENGINE_UNREACHABLE_VERDICT,
    EMPTY_CUT_VERDICT,
    REVISE_TIMEOUT_VERDICT,
    WORKTREE_TIMEOUT_VERDICT,
    MCP_PLUGIN_VERDICT,
    GITHUB_TIMEOUT_VERDICT,
)
# A reset further than this is not believed: the core bucket refills every hour.
GITHUB_RESET_MAX_S = 3700.0
GITHUB_RESET_MARGIN_S = 30.0
# The wait a provider window wall falls back to when its announced reset cannot be read
# (no reset text, an unreadable date, a reset already past, or one further than the window).
# One hour still walks a whole five-hour window inside the default six launches — the first
# meets the wall, the next five land at 1h, 2h, 3h, 4h and 5h — and a relaunch into a wall
# that holds costs one short call, so a step too short is cheap where a step too long is the
# grain idle.
# The announced reset IS waited on since 28/11. MiniMax prints it in UTC+8 (China time),
# not UTC — two observations of the message text:
#   * 23/11: a wall met at 00:09Z announced "reset at 2026-11-23 08:48:53". Read as UTC+8
#     that is 00:48:53Z, 40 min later, inside the five-hour window the same message names.
#   * 28/11: grain CoursIA#29178 walled at 21:08:10Z with "reset at 2026-11-29 05:14:09".
#     Read as UTC+8 that is 21:14:09Z, 6 min later. The scheduler set not_before to
#     22:08:10Z, 54 min past the announced reset.
# Read as UTC, the first sample lands 8 h late, past the five-hour window its own message
# names — that is why the offset was recorded as unknown before.
PROVIDER_WALL_WAIT_S = 3600.0
# MiniMax's announced reset is printed in UTC+8: an epoch is derived by shifting it.
PROVIDER_WALL_RESET_TZ_OFFSET_S = 8 * 3600.0
# The window the provider names ("Usage limit reached for 5 hour"): a reset further than
# this is not believed and the floor above applies.
PROVIDER_WALL_WINDOW_S = 5 * 3600.0
PROVIDER_WALL_WINDOW_SLACK_S = 600.0
# Waited on top of the announced reset: the provider lifts the wall a little after it.
PROVIDER_WALL_RESET_MARGIN_S = 60.0
# "reset at YYYY-MM-DD HH:MM:SS" — read from the WHOLE verdict (the time carries `:`, so it
# never survives the `:`-split that finds the `wall` part).
PROVIDER_WALL_RESET_RE = re.compile(
    r"reset at (\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})")
# The floor an empty cut is probed at. A relaunch into the same condition costs a WHOLE cut
# (measured 686-904 s and 32 768 completion tokens per call, a format repair doubling it),
# not one short call, so the step is the wall's hour and the launches stay bounded by
# --max-attempts.
EMPTY_CUT_WAIT_S = 3600.0

# --- the seat relay's role (28/11) -----------------------------------------------------
# The role the seat proxy publishes in /health: "relay-nominal" means the requests go to
# the hub. Anything else (relay-autonomous, a missing role, an unreadable answer) means
# the LOCAL proxy answered, with another provider: its refusals are not the nominal
# provider's walls.
RELAY_NOMINAL_ROLE = "relay-nominal"
# How long a non-nominal sample keeps tainting the grains that finish after it. The
# measured flap lasted 2 min 27 s (20:10:42Z -> 20:13:09Z); five minutes covers it with
# room, and stays short enough not to excuse a real wall that happens near a flap.
RELAY_FLAP_WINDOW_S = 300.0
# The role is sampled at most this often: it changes on the hub's heartbeat, not on the
# grain's, and a 15 s cadence is finer than the flaps it must catch.
RELAY_SAMPLE_MIN_INTERVAL_S = 15.0
# The read is bounded: a health endpoint that hangs must not hold the tick.
RELAY_HEALTH_TIMEOUT_S = 5.0
# At most this many refunds per grain: a relay that never comes back must not make a
# grain wait for ever -- after this the ordinary wall path applies, unchanged.
RELAY_REFUND_MAX = 6
# The same bound for an unreachable model engine: an engine that never comes back must
# not refund launches for ever; past this the generic deferred path spends them.
ENGINE_REFUND_MAX = 6

# --- the seat-wide slot semaphore (28/11) ----------------------------------------------
# A seat runs SEVERAL schedulers (one per batch) against a seat-wide cap of grains. The
# cap was enforced by a shell check BEFORE each scheduler started — `running + new <=
# cap`, read from the state files — which is not atomic: measured 28/11 on
# po-2028:claudish, at 20:16Z two slots freed and seven waiting launchers all passed
# that check within 33 s. A scheduler's own later relaunches (a grain re-offered after a
# deferral) were not gated by anything seat-wide at all.
# The semaphore is a directory of slot files (nb_coder_seat.SeatSlots): one per grain in
# flight, taken atomically and given back when the grain's process ends. Unset
# (--seat-dir / --seat-cap absent): the behaviour before, byte for byte.
# How often the seat's saturation is named in the journal: the wait is a condition, not
# an event.
SEAT_FULL_EVENT_S = 300.0

# A recent [RELEASED] is a TEMPORARY qualification refusal, not a cross-lane
# collision and not a failed notebook. CoursIA's authoritative guard applies a
# three-day window (coordination/tapis_rapide.py: RELACHE_J = 3). Its current
# machine-facing output exposes only an age rounded to 0.1 day, not released_at,
# so waiting from the rounded age could resume before the real expiry. Until the
# guard exports the exact timestamp, defer for the WHOLE window from this refusal,
# plus a minute. This may retry later than necessary; it can never retry early.
# The next launch starts with the same read-only qualification check, which remains
# the sole authority. Permanent GEL/LABEL/HORSFLOTTE refusals are deliberately absent.
CLAIM_RELEASED_VERDICT = "refused-claim-not-qualified:RELACHEE"
# A --revise-from / --verify-from launch whose reservation step is refused WRAPS its
# inner verdict (ms#1859's driver): "refused-revise-no-reservation:<inner>". Measured
# live 23/11 on CoursIA#28069: the wrapped RELACHEE sailed past the exact-match
# deferral and terminated the grain. Classification, failure_class and last_verdict
# all see the unwrapped inner form; the raw line stays in the driver log.
REVISE_REFUSAL_PREFIX = "refused-revise-no-reservation:"
# A --revise-from launch refused BEFORE any model call because the trace it names was never
# rejected (the driver's run_revision): "refused-revise-not-rejected:<content verdict of the
# prior>". Measured 18/12 by ai-01:vllm: with <prior> = verify-approved the verdict ENDS
# with a DONE_VERDICT_SUFFIX, so the reaper counted the grain `done` -- on a stage-5 seat
# that is an APPROVED build nobody delivered (the prior launch had stopped at stage 5).
# The reaper reads the prior's own top-level verdict in the launch record: the grain is done
# only when THAT verdict was already a done one (the refusal then re-ran a finished grain).
REVISE_NOT_REJECTED_PREFIX = "refused-revise-not-rejected:"
# The `kept_as` chain is followed through at most this many links (review c0377, point 1):
# one link per relaunch of the same queue line, and _keep_prior_trace names each renamed
# record with its own timestamp, so a genuine loop is impossible -- the bound only ends a
# crafted or corrupt record that points backwards.
KEPT_AS_CHAIN_MAX = 8
CLAIM_RELEASED_WAIT_S = 3 * 86400.0 + 60.0
# The whole window from the refusal is the starting point, not the last word: the probe
# below reads the thread and bounds the wait to the guard's own expiry. Measured 24/11 on
# CoursIA#28018: [RELEASED] 22/11 09:38Z, refused by the lane 24/11 22:50Z, deferred to
# 27/11 22:51Z -- 2.6 days past the expiry the guard applies (25/11 09:39Z). The guard
# dates a marker on its comment's `created_at` (coordination/tapis_marqueurs.py) and
# holds while round(age in days, 1) < 3 (coordination/tapis_attente.py): it lets the
# grain through from 2.95 days, so a retry at released_at + CLAIM_RELEASED_WAIT_S is
# still never early. The bound only shortens a FUTURE wait; an [OVERRIDE] still lifts at
# once, and the next launch's qualification check remains the sole authority.
# While deferred on that verdict, how often the scheduler probes the issue for a
# newer [OVERRIDE] marker that lifts the release early. One gh call per issue per
# interval, best-effort; 5 min keeps the App bucket cost negligible.
RELACHEE_PROBE_INTERVAL_S = 300.0
# The probe is synchronous in tick(): at most this many threads are read per interval,
# round-robin over the deferred grains, so a thread GitHub hangs on (each read is bounded
# by CLAIM_READ_TIMEOUT_S) can hold neither the tick nor the grains behind it.
RELACHEE_PROBE_MAX_READS = 4

# An IMPLICIT occupation is a wait on ANOTHER lane's PR, not a refusal of this grain.
# The guard's rc=3 on a lot issue names an open PR of another lane that references the
# issue; the driver READ that PR's files and found them disjoint from this notebook
# (nb_coder_driver.implicit_verdict), so it defers: the occupation ends when the PR closes.
# Measured 28/11 on CoursIA#27133 (MGS-24): PRs #28852 (MGS-28) and #28861 (MGS-25), open
# since 27/11 08:15Z and 09:15Z, disjoint from MGS-24. The ordinary backoff (60 s x
# attempts, 900 s at most) re-launched the driver six times in 30 minutes -- each launch
# spending 3-4 min of guard enumeration (209 open PRs) to read the same answer -- and the
# sixth exhausted --max-attempts: `attempts-exhausted`, grain `failed`, nothing judged,
# against an occupation that had already outlasted the whole budget by a day.
# A wait whose end is another lane's event is PARKED: the launch that met it is refunded,
# the grain leaves the launch loop, and one state read per named PR re-offers it.
IMPLICIT_OCCUPATION_VERDICT = "deferred-by-claim-implicit-occupation"
# How often the named PRs' state is read: one gh call per PR per interval, best-effort.
IMPLICIT_OCCUPATION_PROBE_S = 300.0
# At most this many parked grains are read per interval, round-robin, for the same reason
# as RELACHEE_PROBE_MAX_READS: the read is synchronous in tick().
IMPLICIT_OCCUPATION_MAX_READS = 4


def implicit_occupation_prs(verdict: str) -> list[int]:
    """The PR numbers an IMPLICIT-occupation deferral names, in its order; [] otherwise
    (any other verdict, or one that names none -- then nothing can be waited on).

    The driver joins them with COMMAS (`deferred-by-claim-implicit-occupation:#28852,#28861`),
    so the numbers are read, not split on a separator.
    """
    if not verdict.startswith(IMPLICIT_OCCUPATION_VERDICT):
        return []
    return [int(n) for n in re.findall(r"#(\d+)", verdict[len(IMPLICIT_OCCUPATION_VERDICT):])]


# 20/12 (grain #33070, 04:1xZ): a --claim-late run whose late reservation was DEFERRED
# -- the claim guard met GitHub's rate limit -- ends
# `late-claim-refused:deferred-by-github-rate-limit:reset=<epoch>`: the driver wraps the
# guard's verdict in LATE_CLAIM_REFUSED (ms#1859, so that what follows a served run is
# never a ramp blocker). The scheduler matched the deferral prefixes at the START of the
# verdict, read the wrapped deferral as a plain refusal, and the grain ended `failed`
# until a manual `retry`. A deferral is now read through the wrapper; a real refusal
# (held by another lane, an occupation refused mid-run, a branch held) names no deferral
# and stays a failure.
LATE_CLAIM_REFUSED_PREFIX = "late-claim-refused:"


def _strip_late_claim(verdict: str) -> str:
    v = (verdict or "").strip()
    return v[len(LATE_CLAIM_REFUSED_PREFIX):] if v.startswith(LATE_CLAIM_REFUSED_PREFIX) else v


def deferred_verdict(verdict: str) -> str | None:
    """The deferral a verdict names: the verdict itself when it starts with a deferral
    prefix, the unwrapped reason when it is `late-claim-refused:<deferred-by-...>`, and
    None when it names none (a refusal, a failure, a delivered grain)."""
    v = _strip_late_claim(verdict)
    return v if v.startswith(DEFERRED_VERDICT_PREFIXES) else None


def github_reset_wait(verdict: str, now: float) -> float | None:
    """Seconds until the GitHub bucket named by a rate-limit deferral refills, or None.
    Read through the late-claim wrapper too (`deferred_verdict`)."""
    verdict = _strip_late_claim(verdict)
    if not verdict.startswith("deferred-by-github-rate-limit"):
        return None
    for part in verdict.split(":")[1:]:
        if part.startswith("reset="):
            try:
                reset = float(part[len("reset="):])
            except ValueError:
                return None
            return min(max(reset - now, 0.0) + GITHUB_RESET_MARGIN_S, GITHUB_RESET_MAX_S)
    return None


def provider_wall_reset_at(verdict: str) -> float | None:
    """The UTC epoch of the reset a provider window wall announces, or None.

    MiniMax prints it in UTC+8 (two observations, above PROVIDER_WALL_WAIT_S). The text is
    read from the WHOLE verdict: its time carries `:`, so it never survives the `:`-split.
    Never raises — an absent or unreadable date answers None."""
    m = PROVIDER_WALL_RESET_RE.search(verdict)
    if not m:
        return None
    try:
        naive = datetime(*(int(g) for g in m.groups()), tzinfo=timezone.utc)
    except (ValueError, OverflowError):
        return None
    return naive.timestamp() - PROVIDER_WALL_RESET_TZ_OFFSET_S


def provider_wall_wait(verdict: str, now: float) -> float | None:
    """The wait a provider WINDOW-WALL deferral carries, or None (ordinary backoff).

    `wall` is read as a whole `:`-separated part, never as a substring: the excerpt that
    follows it in the verdict is the provider's own message.

    With a readable reset (`reset at YYYY-MM-DD HH:MM:SS`, in UTC+8) that lies in the future
    and no further than the five-hour window, the wait runs to that reset plus a margin.
    Anything else — no reset text, an unreadable date, a reset already past, one further
    than the window — keeps the PROVIDER_WALL_WAIT_S floor. Never raises."""
    if not verdict.startswith(PROVIDER_RATE_LIMIT_VERDICT):
        return None
    if "wall" not in verdict.split(":")[1:]:
        return None
    try:
        reset_at = provider_wall_reset_at(verdict)
        if reset_at is not None:
            delta = reset_at - now
            if 0 < delta <= PROVIDER_WALL_WINDOW_S + PROVIDER_WALL_WINDOW_SLACK_S:
                return delta + PROVIDER_WALL_RESET_MARGIN_S
    except Exception:
        pass
    return PROVIDER_WALL_WAIT_S


def empty_cut_wait(verdict: str) -> float | None:
    """The hourly floor an empty-cut deferral carries, or None (ordinary backoff)."""
    return EMPTY_CUT_WAIT_S if verdict.startswith(EMPTY_CUT_VERDICT) else None


def relay_health_get(url: str, timeout: float = RELAY_HEALTH_TIMEOUT_S) -> dict | None:
    """Read the seat proxy's /health. None for an unreadable or non-JSON answer.

    Never raises: a health endpoint that hangs, answers 500 or answers HTML is a
    relay that cannot be shown to be nominal, and the caller reads None as such."""
    try:
        with urllib.request.urlopen(url, timeout=timeout) as resp:
            raw = resp.read(262144)
    except Exception:
        return None
    try:
        payload = json.loads(raw.decode("utf-8", errors="replace"))
    except Exception:
        return None
    return payload if isinstance(payload, dict) else None

DONE_VERDICT_SUFFIXES = (
    "built-executed-ok",
    "gates-ok",
    "stage0-only",
    "stage1-only",
    "verify-approved",
    "pr-created",
    "branch-held",             # --hold-pr: the sealed branch is on origin, the PR is the lane's
)


def revise_refusal_keeps_done(refused: dict) -> bool:
    """True when the trace a `refused-revise-not-rejected:` launch was asked to revise had
    already reached a done verdict (REVISE_NOT_REJECTED_PREFIX): the refusal re-ran a
    finished grain and the grain stays done. False for any other prior verdict -- an
    approved build that stage 5 never delivered -- and for an unreadable record: unknown
    never counts a grain done. The prior is held to this reaper's own rule: the unwrapped
    form, a suffix match, and a refused revision is never a done verdict (a chain of
    refused revisions stays failed)."""
    v = str((refused or {}).get("verdict") or "").strip()
    if v.startswith(REVISE_REFUSAL_PREFIX):
        v = v[len(REVISE_REFUSAL_PREFIX):]
    return (not v.startswith(REVISE_NOT_REJECTED_PREFIX)
            and any(v.endswith(s) for s in DONE_VERDICT_SUFFIXES))

# Failures where the engine served the whole conversation and the harness reached a
# CONTENT judgement: the notebook did not pass, the capacity did not fail. They prove a
# served run for the ramp and never block its promotion. Measured 20/11 -> 21/11: one
# built-execution-failed on CoursIA#27302 (a C# parity grain, the hard class) froze the
# ramp at its floor for 7 h ("failures 1>0"), with the gate green 791/858 samples. Every
# other failure (call-failed, timeouts, no-answer, crash, kernel, verify-error, an
# unknown verdict) stays a run failure and blocks, as before: unknown is never content.
CONTENT_FAILURE_PREFIXES = (
    "built-execution-failed",
    "built-structure-mismatch",
    "built-executed-counts-broken",
    "gates-failed",
    "verify-reject",
    "stage1-unaddressable-creation-plan",
    "refused-spec-plan-unusable",
    "stage2-short-segment",
    # --claim-late: the verifier APPROVED, then the late reservation was refused (another
    # lane took the notebook while we built it). The engine served the whole run, so it
    # proves a served run and never blocks the ramp; the grain itself is not done.
    "late-claim-refused",
    # 22/11 (CoursIA#27805 -> main red): the source twin changed STRUCTURE or CODE on
    # origin/main while the port was built. The engine served the whole run; the port is
    # stale, so stage 5 refuses the push and a retry re-ports from the new source.
    "source-drifted",
    # 24/11: plan, build and verify were served, then a repo guard replayed after
    # the integration MEASURED red and stage 5 kept the branch unpushed. A served
    # run: it proves the capacity and never blocks the ramp; the branch and the
    # guards' tails are in the trace for the lane to repair.
    "pr-integration-red",
)


# Refusals at admission: the driver's claim step declined the grain before any model
# call (the notebook is held by another lane, our claim is not scoped or not verified,
# an IMPLICIT occupation, the guard or the post failed). They cost the engine nothing
# and say nothing about its capacity, so they neither prove a served run nor block the
# promotion. Measured 21/11 04:50Z: step 0 of the live conveyor stood at "failures 5>0",
# and all five were refused-claim-* (MGS-25 not-verified, MGS-28/MGS-29/Search-11
# check-not-scoped, Sudoku-05 held by po-2024). Sudoku-05 would block for as long as
# po-2024 holds it.
#
# 28/11: the driver's SEAT refusals join them -- a wired path, a server that is not the
# driver's own tree, a model credential, a launch target or a model agent id that does not
# resolve here (`_preflight`; the agent id since 29/11). Refused before any worktree and
# any model call, they judge nothing about the grain either, so they also keep the claim
# (`_release_claim`): the remedy is the operator's launch, never the issue. Measured on
# CoursIA#29058: a queue item without source_nb, calls 0, auto-[RELEASED], path frozen
# 3 days.
SEAT_REFUSAL_VERDICTS = (
    "refused-wiring-unresolved",
    "refused-server-drift",
    "refused-credential-unresolved",
    "refused-target-unresolved",
    "refused-agent-unknown",
)
ADMISSION_FAILURE_PREFIXES = (
    "refused-claim",
    # 24/11 (ms#1912 review): a stage-5 relaunch whose deterministic delivery branch
    # already exists -- refused by the driver's preflight BEFORE any model call. The
    # first pass kept the branch (a `pr-integration-red` and its commits), so nothing
    # is judged here either: the engine was never asked. Same class as the claim
    # refusals -- it costs nothing and must not hold the ramp for the whole retry loop.
    "refused-branch-held",
    # ms#1949: a --revise-from whose trace failed rust-conformance with zero tolerance
    # rows in the spec. Refused by the driver BEFORE any model call; the remedy is the
    # spec's, never the engine's, so it judges nothing about the capacity either.
    "refused-revise-spec-without-tolerances",
    # ms#2208: a --operator-notebook not admitted by verify_structure_create is refused
    # before any reservation, claim or token. It asks the engine nothing.
    "refused-operator-notebook",
    # 29/12 (CoursIA#35257): a tolerance row of the spec that no port can satisfy, read on the
    # Python twin before any model call. Same remedy as above: the spec's.
    "refused-spec-stale-tolerance-row",
    # ms#2294 (21/12, review NanoClaw P2): the notebook refusals of a post-delivery
    # revision. What no round can change -- an unreadable delivered notebook, a cell count
    # that does not line up, a revised index out of range -- is refused by the driver at
    # admission, before any kernel or model call, with the reason stage 5 used to give
    # after the round. The engine was never asked: like the refusals above, that judges
    # nothing about the capacity and must not hold the ramp.
    "refused-pr-revision-notebook",
) + SEAT_REFUSAL_VERDICTS


def failure_class(verdict: str | None) -> str:
    """'content' for a judged notebook that did not pass, 'admission' for a grain
    refused before any model call, 'run' for everything else."""
    v = (verdict or "").strip()
    if any(v.startswith(p) for p in ADMISSION_FAILURE_PREFIXES):
        return "admission"
    return "content" if any(v.startswith(p) for p in CONTENT_FAILURE_PREFIXES) else "run"


FAILURE_COUNTERS = {"content": "content_failed", "admission": "admission_failed",
                    "run": "failed"}

# A verifier that CRASHED (empty model response, REST bucket out mid-run) judged nothing:
# the build it was handed is still on disk with its trace. Measured 22/11 00:22Z on
# CoursIA#27885: 46 min of engine time (plan, build, repair, gates all passed) were thrown
# away because the critic's call returned an empty response, and nothing re-offered the
# grain. The driver's --verify-from re-gates and re-verifies that build with zero coder
# turn; the scheduler now asks for it once, from the grain's own trace.
VERIFY_RECOVERY_PREFIX = "verify-error"

# A creation plan the coder could not address, even after the driver's one repair re-ask,
# is the model mis-numbering cells in a plan: two calls, nothing built, nothing judged
# about the notebook. Measured 29/11 on CoursIA#29145: the plan repeated idx 2, the repair
# re-ask dropped idx 10 instead (two calls, about 48 k prompt tokens), and the grain failed
# on its first launch. The scheduler then posted [RELEASED], which the claim guard holds 3
# days for every lane, the lane's own retry included. A fresh launch plans again from
# scratch; the scheduler offers one, and a second unaddressable plan fails as before.
PLAN_RECOVERY_VERDICT = "stage1-unaddressable-creation-plan"

# Stage 5 refused to DELIVER a build the verifier APPROVED: the driver's PR_REFUSED_VERDICTS
# without `source-drifted:` (a content verdict, above: the port is stale, a retry re-ports).
# Measured 29/11 on CoursIA#29186: a revision round approved at 05:15Z died on
# `pr-push-failed` (the launch's git credentials had expired), was classed a run failure,
# and the scheduler posted [RELEASED]. The guard then held the notebook 3 days for every
# lane, and the approved build became a salvage that needed the coordinator. The approval
# is a judgement already paid for: only the delivery is retried, by the driver's
# stage-5-only resume (`--verify-from` on the run's own record: no gate, no verify, no model
# turn), and the claim is never released while that build waits on disk.
#
# A late claim the guard could not MEASURE is one of them (22/12, CoursIA#33743): approved
# after 42 min, refused on a GitHub bucket 15 min from its refill, classed failed. Only the
# `deferred-by-` refusals: one that names a holder stays terminal.
LATE_CLAIM_UNMEASURED = "late-claim-refused:deferred-by-"
DELIVERY_REFUSED_VERDICTS = ("pr-branch-failed", "pr-git-failed", "pr-push-failed",
                             "pr-auth-shadowed", "pr-repo-unresolved",
                             "pr-create-failed", "pr-rebase-failed",
                             LATE_CLAIM_UNMEASURED)

# A verifier call that never answered for a reason that says RETRY -- a provider 429, a cut
# transport, a relaying proxy that lost its hub -- is not a crash of the verifier either:
# nothing was judged and nothing in the grain caused it. Measured 29/11 on CoursIA#29108
# (po-2028:claudish): the seat's sidecar served locally three times between 01:19:07Z and
# 01:27:46Z and its router refused `gpt-6.1-terra` (no credential there); the run's verifier
# call met it after a 2329 s build with its gates green, the one recovery met it again
# three minutes later, and the grain ended `failed` with a [RELEASED] whose cause was empty.
# The driver names that refusal in the record (`verify.deferral`, the build stages'
# `defer_refusal` reading); the scheduler waits on the same trace instead, without spending
# the recovery, and a grain whose launches run out keeps its claim (`attempts-exhausted`).
#
# A kernel start whose wait for the host's memory ran out judged nothing either (23/12,
# CoursIA#33898 and #33922: two builds written, then two hours of memory ROUGE; the grain
# would have ended `failed`, its claim released for 3 days). The driver names that cause
# (`kernel_start_cause`) and --verify-from runs the build that waits on disk. The relaunch
# passes the capacity gate, which starts nothing while the memory is ROUGE.
KERNEL_START_VERDICT = "kernel-start-failed"
HOST_MEMORY_DEFERRAL = "deferred-by-host-memory"


def verify_deferral(record: Path | None, verdict: str) -> str:
    """The deferral the driver named for THIS run's verifier call or kernel start, or "".
    Never raises.

    Read only from a record whose verdict is the reaped verify-error: a resumed driver
    that died early leaves the previous round's record in place, and a deferral read from
    it would wait on a refusal this launch never met. That comparison separates a record
    of a DIFFERENT verdict only. A previous round's record of the SAME verdict is excluded
    by the driver's order, which nothing here pins (review po-2024, 29/11): a resumed
    launch writes its record before it prints the verdict line the scheduler reaps, and
    stage 4 moves the old verify trace aside before the new call. A driver change that
    printed before writing would reopen that case."""
    if record is None or not (verdict or "").startswith((VERIFY_RECOVERY_PREFIX,
                                                         KERNEL_START_VERDICT)):
        return ""
    try:
        rec = json.loads(record.read_text(encoding="utf-8", errors="replace"))
    except Exception:
        return ""
    if not isinstance(rec, dict) or rec.get("verdict") != verdict:
        return ""
    if verdict == KERNEL_START_VERDICT:
        # what the driver resumes (awaits_its_kernel); anything else fails as before
        waits = (rec.get("kernel_start_cause") == "host-memory" and rec.get("create_mode")
                 and (rec.get("built_notebook") or {}).get("path")
                 and not (rec.get("stages") or {}).get("pr_revision"))
        return HOST_MEMORY_DEFERRAL if waits else ""
    v = rec.get("verify")
    deferral = v.get("deferral") if isinstance(v, dict) else None
    if not isinstance(deferral, str) or not deferral.startswith(DEFERRED_VERDICT_PREFIXES):
        return ""
    return deferral

# The automatic [RELEASED] named the verdict alone (`verify-reject`): why the grain ended
# without a PR stayed in a run record that no other lane can read. 28/11, CoursIA#28944:
# the coordinator requires a release without a PR to cite the verifier's rejecting line,
# and that line had to be posted by hand (comment 7238434630). The note now carries the
# cause read from the run's own record. The claim guard writes the note on the marker's
# head line, before its `-- paths:` clause, and reads that clause on the head line only:
# a newline in the note would turn a path-scoped release into an issue-wide one, so the
# cause is flattened to a single line and bounded.
RELEASE_CAUSE_MAX = 240
_SEVERITY_RANK = {"blocker": 0, "critical": 0, "major": 1, "minor": 2, "nit": 3}
_EVALUE_RE = re.compile(r"""['"]evalue['"]\s*:\s*(['"])(.*?)(?<!\\)\1""")


def _one_line(text, limit: int) -> str:
    s = " ".join(str(text if text is not None else "").split())
    return s if len(s) <= limit else s[:max(limit - 1, 0)].rstrip() + "…"


def grain_revise_rounds(item: dict, default) -> int | None:
    """The `--revise-rounds` a queue line forwards (roo-extensions #5114, ask 3).

    An operator line (`operator_cells`) that declares no budget of its own forwards ZERO
    coder rounds: the payload is the lane's tested repair. Before this, the scheduler's own
    default (2) was written on the driver command line for every line, so a line copied from
    a needs-operator hand-over that named no budget armed two model rounds on the very cells
    the operator had restored. A declared `revise_rounds` always wins; any other line keeps
    the scheduler's value."""
    declared = item.get("revise_rounds")
    if declared is not None:
        return declared
    return 0 if item.get("operator_cells") else default


def release_cause(rec, verdict: str) -> str:
    """One line saying why a content failure ended without a PR, read from the run record:
    the verifier's most severe finding, the first failed gate, or the first failed cell.
    Empty when the record is not THIS run's (its verdict differs from the reaped one: a
    resumed driver that died early leaves the previous round's record in place, and a
    stale line must never be cited) or names no cause. Never raises."""
    try:
        if not isinstance(rec, dict) or not verdict or rec.get("verdict") != verdict:
            return ""
        if rec.get("state") == "needs-operator" and isinstance(rec.get("needs_operator"), dict):
            # 03/12 (#5098): the builder contested a major, the verifier maintained it, and
            # the driver stopped paying rounds. The next actor is the lane's OPERATOR: say
            # so before the finding itself -- the resume line (revise_from + the operator
            # cells template) is in the trace's `needs_operator` block.
            block = rec["needs_operator"]
            cells = ",".join(str(c) for c in block.get("cells") or []) or "?"
            if block.get("reason") == "operator-contest-unarbitrated":
                # 04/12 (#5114): the OPERATOR contested, the verifier left at least one of
                # those cells unarbitrated. Review R1 (myia-po-2024): the old wording named
                # "an explicit revise_rounds" as the remedy -- a remedy the code REFUSES
                # (the producer is not consulted while the contest is unarbitrated, whatever
                # the budget). The remedy is the payload: correct it and re-submit the
                # contest.
                return _one_line(f"needs operator: the operator contested cell(s) {cells}, "
                                 "the verifier left at least one of them unarbitrated -- no "
                                 "coder round was paid, correct the payload and re-submit "
                                 "the contest",
                                 RELEASE_CAUSE_MAX)
            return _one_line(f"needs operator cells: the builder contested a major on cell(s) "
                             f"{cells}, the verifier maintained it after round "
                             f"{block.get('round', '?')} -- resume from the trace with "
                             "operator_cells (queue_line in its needs_operator block)",
                             RELEASE_CAUSE_MAX)
        v = rec.get("verify")
        findings = v.get("findings") if isinstance(v, dict) else None
        if verdict.startswith("verify-reject") and isinstance(findings, list):
            ranked = [f for f in findings if isinstance(f, dict)]
            if ranked:
                top = min(ranked, key=lambda f: _SEVERITY_RANK.get(
                    str(f.get("severity", "")).lower(), 9))
                who = str(v.get("agent") or "verifier")
                served = v.get("served_model") or v.get("model_used")
                head = (f"verifier {who}" + (f" (served {served})" if served else "")
                        + f": cell {top.get('cell', '?')}, {top.get('severity', '?')}")
                more = len(ranked) - 1
                tail = f" (+{more} other finding{'s' if more > 1 else ''})" if more else ""
                room = RELEASE_CAUSE_MAX - len(head) - len(tail) - 4
                return _one_line(f"{head}: «{_one_line(top.get('detail'), room)}»{tail}",
                                 RELEASE_CAUSE_MAX)
        gates = rec.get("gates")
        if verdict.startswith("gates-failed") and isinstance(gates, list):
            for g in gates:
                if isinstance(g, dict) and g.get("ok") is False:
                    detail = g.get("detail")
                    if not isinstance(detail, str):
                        detail = json.dumps(detail, ensure_ascii=False)
                    return _one_line(f"gate {g.get('gate', '?')}: {detail}", RELEASE_CAUSE_MAX)
        cells = rec.get("execution")
        if verdict.startswith("built-execution-failed") and isinstance(cells, list):
            for c in cells:
                if isinstance(c, dict) and c.get("ok") is False:
                    tail = str(c.get("outputs_tail") or "")
                    m = _EVALUE_RE.search(tail)
                    return _one_line(f"cell {c.get('cell', '?')} failed: "
                                     f"{m.group(2) if m else tail}", RELEASE_CAUSE_MAX)
    except Exception:
        return ""
    return ""


# The SCOPE of a [RELEASED] is read from its motif by CoursIA's RELACHEE organ
# (scripts/coordination/tapis_relache*.py, #28440): a tool-failure motif (verify-reject,
# built-structure-mismatch, stage2-call-failed, ...) freezes the path for the releasing lane
# only, anything else for the whole fleet for 3 days. The motif counts only in a form the
# organ identifies positively -- `motif: <code>` in the marker's block -- and the code must
# not share its clause (`;`-separated) with a past-tense word. The bare `(verify-reject)`
# the note carried was never identified: every automatic release froze its path for every
# lane (measured 28/11 on CoursIA#28944 and #29058). The note now declares the verdict's
# code as its motif, alone in its clause; the organ decides what that code's scope is.
_MOTIF_CODE_RE = re.compile(r"[a-z0-9][\w-]*", re.IGNORECASE)


def release_note(verdict: str, cause: str = "") -> str:
    """The --release note: the verdict, its code as `motif:`, then the cause, one clause each."""
    note = f"nb_coder: grain ended without a PR ({(verdict or 'no verdict')[:80]})"
    m = _MOTIF_CODE_RE.match((verdict or "").strip())
    if m:
        note += f"; motif: {m.group(0).lower()}"
    if cause:
        note += f"; {cause}"
    return note


class QueueError(ValueError):
    pass


def utcnow() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _iso_to_epoch(stamp) -> float | None:
    try:
        return datetime.fromisoformat(str(stamp)).timestamp()
    except (TypeError, ValueError):
        return None


def process_identity(pid) -> tuple[float, str] | None:
    """(create_time, command line) of a live process, None when gone or unreadable.

    Needs psutil. Without it every probe answers None, so a restarted scheduler
    marks its previous grains orphaned, which is the behaviour from before adoption.
    """
    try:
        import psutil
        p = psutil.Process(int(pid))
        return p.create_time(), " ".join(p.cmdline())
    except Exception:
        return None


# A driver started before the window opened, or after it closed, is another process
# that reused the pid. psutil's create_time and our own `started` stamp are both
# taken around the Popen call; the slack covers Windows process start-up time.
ADOPT_START_SLACK_BEFORE_S = 5.0
ADOPT_START_SLACK_AFTER_S = 120.0
# The return code of a process we did not spawn is unknowable. The driver exits 0
# exactly when its verdict ends with a DONE suffix (driver main()), so _reap
# classifies an adopted driver on its verdict alone. This sentinel is never 0.
ADOPTED_RC = -1


class AdoptedDriver:
    """A driver that is not our child: launched DETACHED by this instance (see
    _spawn_detached), or by a previous scheduler instance and still running.

    There is no Popen to poll. Its identity is the pid plus
    the process create time read at adoption; poll() reports it finished as soon as
    that pair no longer names a live process. Its output is the driver.log the
    previous instance redirected it to, read from the offset recorded at launch.
    """

    def __init__(self, pid: int, create_time: float, log: str,
                 log_offset: int | None, probe):
        self.pid = pid
        self._create_time = create_time
        self._nb_driver_log = log
        self._nb_log_offset = log_offset
        self._probe = probe

    def poll(self):
        ident = self._probe(self.pid)
        if ident is not None and abs(ident[0] - self._create_time) < 1.0:
            return None
        return ADOPTED_RC


class LostLaunch:
    """A detached launch whose launcher never reported a pid (it timed out).

    The driver may or may not have started, so it is NOT relaunched: a duplicate on
    the same grain would collide on worktree, claim and PR. It reaps at once as a run
    failure, read from the log offset of this attempt, so the ramp stops and the
    operator sees it.
    """

    pid = None

    def __init__(self, log: str, log_offset: int):
        self._nb_driver_log = log
        self._nb_log_offset = log_offset

    def poll(self):
        return ADOPTED_RC


DETACH_LAUNCHER = Path(__file__).resolve().with_name("nb_coder_detach.py")


def psutil_available() -> bool:
    import importlib.util
    return importlib.util.find_spec("psutil") is not None


def grain_key(item: dict) -> str:
    return f"#{item['issue']}:{item['notebook']}"


def grain_slug(item: dict) -> str:
    """Per-GRAIN name for the run dir and the worktree: `<issue>-<8 hex of the notebook>`.

    A lot issue carries several notebooks (CoursIA#27133: five Rust ports). Named
    `issue-<N>` / `wt-<N>`, two grains of one lot shared one run dir (driver.log,
    the built notebook and the verdict record overwritten) and one worktree: the
    second driver's prepare_worktree reuses a tree that is still clean while the
    first builds in it, then both write there. The hash keeps the Windows path short
    (the CoursIA notebook paths are already long) and is stable across reloads."""
    nb = "/".join(seg for seg in str(item["notebook"]).replace("\\", "/").split("/")
                  if seg not in ("", "."))
    return f"{item['issue']}-{hashlib.sha1(nb.encode('utf-8')).hexdigest()[:8]}"


def _check_repo_rel_nb(lineno: int, field: str, nb) -> None:
    if not isinstance(nb, str) or not nb.endswith(".ipynb"):
        raise QueueError(f"queue line {lineno}: {field} must be a repo-relative .ipynb path")
    if ":" in nb[:3] or nb.startswith(("/", "\\")) or ".." in Path(nb).parts:
        raise QueueError(f"queue line {lineno}: {field} must be repo-relative, no ..: {nb}")


# An intention is CLAIM TEXT ONLY (the driver's post_claim / reserve_claim read it, no
# prompt does) and it rides the driver's command line. 29/11, batch o125: a 45 kB
# intention made the detached spawn die with WinError 206 before the driver ran.
INTENTION_MAX_CHARS = 2000


def load_queue(path: Path) -> tuple[list[dict], str]:
    """Parse + validate the queue; returns (items, sha256 of the raw file)."""
    raw = path.read_bytes()
    digest = hashlib.sha256(raw).hexdigest()
    items: list[dict] = []
    seen: set[str] = set()
    for lineno, line in enumerate(raw.decode("utf-8-sig").splitlines(), 1):
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        try:
            item = json.loads(line)
        except Exception as exc:
            raise QueueError(f"queue line {lineno}: invalid JSON: {exc}") from exc
        unknown = sorted(set(item) - set(ITEM_FIELDS))
        if unknown:
            raise QueueError(f"queue line {lineno}: unknown field(s) {unknown}")
        missing = [k for k in ("issue", "notebook") if k not in item]
        if missing:
            raise QueueError(f"queue line {lineno}: missing field(s) {missing}")
        if not isinstance(item["issue"], int) or isinstance(item["issue"], bool) or item["issue"] <= 0:
            raise QueueError(f"queue line {lineno}: issue must be a positive integer")
        _check_repo_rel_nb(lineno, "notebook", item["notebook"])
        for k, ty in ITEM_FIELDS.items():
            if k in item and not isinstance(item[k], ty):
                raise QueueError(f"queue line {lineno}: field {k} must be {ty.__name__}")
        # Same refusals as the driver's CLI guards, raised at load: a bad spec grain
        # fails loud here instead of burning an attempt on a driver exit 2.
        if item.get("revise_from") and item.get("verify_from"):
            raise QueueError(f"queue line {lineno}: revise_from and verify_from are exclusive")
        if item.get("revise_from") or item.get("verify_from"):
            clash = sorted(k for k in ("from_spec", "source_nb", "meta_from") if k in item)
            if clash:
                raise QueueError(f"queue line {lineno}: a resumed grain reads its creation mode "
                                 f"from the trace — drop {clash}")
            if item.get("max_stage", 5) < 4:
                raise QueueError(f"queue line {lineno}: a resumed grain needs max_stage >= 4")
        if "operator_cells" in item:
            if not item.get("revise_from"):
                raise QueueError(f"queue line {lineno}: operator_cells is applied on a "
                                 "revise_from resume only")
            if not Path(item["operator_cells"]).is_file():
                raise QueueError(f"queue line {lineno}: operator_cells file not found: "
                                 f"{item['operator_cells']}")
        if (item.get("revise_from") and isinstance(item.get("revise_rounds"), int)
                and item["revise_rounds"] <= 0 and not item.get("operator_cells")):
            # The driver's own refusal (04/12, #5114): a zero budget on a --revise-from
            # resume is the operator pass's, and is refused here at load, before a spawn.
            raise QueueError(f"queue line {lineno}: revise_rounds {item['revise_rounds']} on a "
                             "revise_from resume needs operator_cells (the driver refuses the "
                             "line otherwise)")
        if len(item.get("intention") or "") > INTENTION_MAX_CHARS:
            raise QueueError(
                f"queue line {lineno}: intention is {len(item['intention'])} chars, more "
                f"than {INTENTION_MAX_CHARS}. It is claim text only (no prompt reads it), and "
                "it rides the driver's command line, where 45 kB killed the spawn with "
                "WinError 206 (29/11). Cells an operator rewrote go in operator_cells.")
        if item.get("from_spec"):
            if "source_nb" in item:
                raise QueueError(f"queue line {lineno}: from_spec and source_nb are exclusive")
            if "meta_from" not in item:
                raise QueueError(f"queue line {lineno}: from_spec requires meta_from")
            # ms#2261: a spec grain may ask for the MCP write mode: the MCP server
            # creates the notebook (skeleton, then one cell per call). The refusal that
            # stood here ("from_spec requires write_mode json") described a path that did
            # not exist; it exists now, and the driver refuses by itself when the server
            # does not answer.
        elif "meta_from" in item and "source_nb" not in item:
            raise QueueError(f"queue line {lineno}: meta_from is only read in creation mode "
                             "(from_spec or source_nb)")
        if "meta_from" in item:
            _check_repo_rel_nb(lineno, "meta_from", item["meta_from"])
        if item.get("claim_late"):
            # The driver's own refusals, when the line itself contradicts them (a
            # contradiction through the scheduler defaults is refused by the driver).
            if item.get("claim") is False:
                raise QueueError(f"queue line {lineno}: claim_late defers claim: "
                                 "claim false contradicts it")
            if "max_stage" in item and item["max_stage"] < 5:
                raise QueueError(f"queue line {lineno}: claim_late reserves before stage 5: "
                                 "max_stage must be 5")
        if item.get("hold_pr") and item.get("max_stage", 5) < 5:
            raise QueueError(f"queue line {lineno}: hold_pr is a stage-5 mode: "
                             "max_stage must be 5")
        key = grain_key(item)
        if key in seen:
            raise QueueError(f"queue line {lineno}: duplicate grain {key}")
        seen.add(key)
        items.append(item)
    if not items:
        raise QueueError(f"queue is empty: {path}")
    return items, digest


REPLACE_ATTEMPTS = 40  # ~18 s of patience in total, far above any reader's json.load


def atomic_write_json(path: Path, payload: dict) -> None:
    """Write `payload` to `path` through a temp file and an atomic rename.

    On Windows a reader that holds the target open (the feeder's poll, an
    operator's `json.load`) makes `os.replace` fail with WinError 5 for the
    duration of its read: Python opens files without FILE_SHARE_DELETE. The
    scheduler died on exactly that on 22/11 04:4xZ, mid-run, with five drivers
    in flight. The rename is retried with a short backoff before giving up."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=1) + "\n",
                   encoding="utf-8")
    for attempt in range(REPLACE_ATTEMPTS):
        try:
            os.replace(tmp, path)
            return
        except PermissionError:
            if attempt == REPLACE_ATTEMPTS - 1:
                raise
            time.sleep(min(0.05 * (attempt + 1), 0.5))


def new_ramp(steps: list[int], now: float, fixed: bool = False) -> dict:
    return {
        "steps": steps,
        "step_index": 0,
        "max_active": steps[0],
        "fixed": fixed,
        "step_started": now,
        "done": 0,
        "failed": 0,
        "content_failed": 0,
        "admission_failed": 0,
        "deferred": 0,
        "first_green_ts": None,
        "dirty": False,          # red or unknown seen since the step started (evidence)
        "samples": 0,
        "green_samples": 0,
        "running_max": 0.0,
        "waiting_max": 0.0,
        "preempt_max": 0.0,
    }


def _step_report(ramp: dict, now: float) -> dict:
    return {k: ramp.get(k) for k in (
        "steps", "step_index", "max_active", "step_started", "done", "failed",
        "content_failed", "admission_failed",
        "deferred", "dirty", "samples", "green_samples", "running_max",
        "waiting_max", "preempt_max")} | {"step_ended": now,
                                          "duration_s": round(now - ramp["step_started"], 1)}


def _reset_step_counters(ramp: dict, now: float) -> None:
    """Keep the ramp position, reset the promotion evidence."""
    ramp.update({"step_started": now, "done": 0, "failed": 0, "content_failed": 0,
                 "admission_failed": 0, "deferred": 0,
                 "first_green_ts": None, "dirty": False, "samples": 0,
                 "green_samples": 0, "running_max": 0.0, "waiting_max": 0.0,
                 "preempt_max": 0.0})


# A creation whose target already sits on origin/main has nothing left to do (ms#2316).
# Measured 21/12 on ai-01: 49 of the 62 grains counted `failed` were delivered on main, 9 of
# them under another path after a folder reorganisation, and each re-offer paid a spawn and
# 91-92 s to be told so by the driver's preflight. The state is terminal and is decided
# BEFORE the spawn, on the creation lines only (`source_nb` / `from_spec`):
#   - `same-path`: the target exists. A raised `retry` re-reads main and lands here again.
#   - `moved`: a notebook of the same name exists at ANOTHER path. Another lane's delivery
#     or a homonym: the grain is put on hold and the event names the path found (decision
#     CoursIA c0396, 22/12). `create_anyway` on the re-offered line lifts the hold.
# Fail-open: a git that does not answer launches, and the driver's own preflight decides.
# The ref read is the shared clone's origin/main, which every launched driver fetches.
SUPERSEDED_STATUS = "superseded"
MAIN_TREE_TIMEOUT_S = 60


def git_run(argv: list[str], timeout: float = 300) -> tuple[int, str]:
    """(returncode, stdout+stderr) of a git command; -1 when it could not run."""
    try:
        p = subprocess.run(argv, capture_output=True, text=True, encoding="utf-8",
                           errors="replace", timeout=timeout)
    except Exception as exc:
        return -1, str(exc)
    return p.returncode, (p.stdout or "") + (p.stderr or "")


# A grain that fails after posting its [CLAIMED] leaves the issue locked: nothing released
# it, so other lanes' auto-picks were refused for the guard's 48 h stale threshold. That
# is the hazard --claim-late was adopted for (CoursIA rule 21/11), and it still holds
# under --claim-late when the late claim lands and the PR then fails to open. The
# scheduler sees every end, a killed driver included, so the release lives here. It goes
# through the authoritative guard, which posts [DELIVERED] instead of [RELEASED] when an
# open PR of the lane references the issue.
CLAIM_REPO_SLUG = "jsboige/CoursIA"
# Line-anchored, like the guard's reducer: a marker quoted mid-sentence is not a marker.
CLAIM_MARK_RE = re.compile(r"(?m)^[ \t>*_]*\[(CLAIMED|RELEASED|DELIVERED)\] lane (\S+)")
CLAIM_READ_TIMEOUT_S = 120
CLAIM_RELEASE_TIMEOUT_S = 240
GATE_PROBE_TIMEOUT_S = 30


def last_claim_marker(bodies: list[str]) -> tuple[str, str] | None:
    """(kind, lane) of the last claim marker across the issue's comments, in order."""
    last = None
    for body in bodies:
        for m in CLAIM_MARK_RE.finditer(body or ""):
            last = (m.group(1), m.group(2))
    return last


def issue_comment_bodies(issue: int) -> list[str]:
    """Every comment body of an issue, oldest first: one `@json` line per comment, every
    page read. Raises when GitHub does not answer."""
    p = subprocess.run(["gh", "api", "--paginate",
                        f"repos/{CLAIM_REPO_SLUG}/issues/{issue}/comments?per_page=100",
                        "--jq", ".[].body | @json"],
                       capture_output=True, text=True, encoding="utf-8",
                       errors="replace", timeout=CLAIM_READ_TIMEOUT_S)
    if p.returncode != 0:
        raise RuntimeError(f"gh rc={p.returncode}: {(p.stderr or '').strip()[:160]}")
    return [json.loads(line) for line in p.stdout.splitlines() if line.strip()]


def issue_comment_timeline(issue: int) -> list[tuple[str, str]]:
    """(created_at, body) of every comment of an issue, oldest first: the same paginated
    read as issue_comment_bodies, plus each comment's creation time -- the instant the
    guard dates a marker on (CoursIA `tapis_marqueurs`: `quand = created_at`). Raises
    when GitHub does not answer."""
    p = subprocess.run(["gh", "api", "--paginate",
                        f"repos/{CLAIM_REPO_SLUG}/issues/{issue}/comments?per_page=100",
                        "--jq", '.[] | [.created_at, (.body // "")] | @json'],
                       capture_output=True, text=True, encoding="utf-8",
                       errors="replace", timeout=CLAIM_READ_TIMEOUT_S)
    if p.returncode != 0:
        raise RuntimeError(f"gh rc={p.returncode}: {(p.stderr or '').strip()[:160]}")
    out: list[tuple[str, str]] = []
    for line in p.stdout.splitlines():
        if not line.strip():
            continue
        created, body = json.loads(line)
        out.append((created or "", body or ""))
    return out


def pull_request_state(number: int) -> str | None:
    """GitHub's `state` of one PR -- `open` or `closed` (a merged PR is `closed`) -- or
    None when GitHub does not answer. Raises nothing: the caller never clears a park on a
    read that failed.

    A hung `gh` (TimeoutExpired) or a missing one (FileNotFoundError) is a FAILED READ,
    not a crash: the probe runs inside tick(), and an exception there leaves tick() and
    kills the scheduler with its running grains orphaned. So the two are caught and read
    as "GitHub did not answer" -- which keeps the park, the contract of the probe.
    """
    try:
        p = subprocess.run(["gh", "api", f"repos/{CLAIM_REPO_SLUG}/pulls/{number}",
                            "--jq", ".state"],
                           capture_output=True, text=True, encoding="utf-8",
                           errors="replace", timeout=CLAIM_READ_TIMEOUT_S)
    except (subprocess.SubprocessError, OSError):
        return None
    if p.returncode != 0:
        return None
    return (p.stdout or "").strip() or None


# The two markers the RELACHEE probe reads, line-anchored like CLAIM_MARK_RE and the
# guard's reducer: a marker quoted mid-sentence is not a marker.
RELACHEE_MARK_RE = re.compile(r"(?m)^[ \t>*_]*\[\s*(OVERRIDE|RELEASED)\s*\]([^\n]*)",
                              re.IGNORECASE)
_RELACHEE_LANE_RE = re.compile(r"\blane\s+(\S+)", re.IGNORECASE)


def relache_markers(bodies: list[str]) -> list[tuple[str, str, str]]:
    """(kind, named lane, marker line) of every [OVERRIDE]/[RELEASED] of the thread, in
    order, on EVERY line of EVERY comment -- whatever the lane: the guard decides RELACHEE
    on the thread's LAST marker, whoever posted it (CoursIA `tapis_attente.relachee`), so a
    sibling lane's [RELEASED] buries a lift exactly like my own."""
    out: list[tuple[str, str, str]] = []
    for body in bodies:
        for m in RELACHEE_MARK_RE.finditer(body or ""):
            named = _RELACHEE_LANE_RE.search(m.group(2))
            out.append((m.group(1).upper(), named.group(1) if named else "", m.group(0)))
    return out


def relache_lift(markers: list[tuple[str, str, str]], lane: str) -> str | None:
    """The marker line that lifts the three-day wait for `lane`, or None.

    Lifts only when the NEWEST marker is an [OVERRIDE] naming `lane`: the guard's own
    re-arm gesture (`[OVERRIDE] lane <machine:workspace>` grants the grain to the named
    lane and closes every other one). A [RELEASED] last keeps the guard. An [OVERRIDE]
    for ANOTHER lane, or one naming none, is refused at the next launch: lifting on it
    would burn an attempt and re-arm three more days."""
    if not markers or not lane:
        return None
    kind, named, line = markers[-1]
    return line if kind == "OVERRIDE" and named == lane else None


# The guard's own pause condition (#27726, CoursIA `tapis_marqueurs`): `attend: #N` or
# `attend: Q<id>` anywhere in the comment makes EVERY marker of that comment a PAUSE
# with no delay, not a three-day release. Quoted code poses neither (the guard strips
# its fences before reading), and neither is read here.
_RELACHE_PAUSE_RE = re.compile(r"\battend\s*:\s*[#\w]", re.IGNORECASE)
_RELACHE_FENCE_RE = re.compile(r"```.*?(?:```|\Z)", re.DOTALL)


def _iso_epoch(stamp: str) -> float | None:
    """Epoch seconds of a GitHub `created_at`, or None when it does not parse. A date
    without an offset is refused: read as local time it would date the release wrong."""
    if not stamp:
        return None
    try:
        moment = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
    except ValueError:
        return None
    return moment.timestamp() if moment.tzinfo else None


def relache_release_epoch(timeline: list[tuple[str, str]]) -> float | None:
    """Epoch seconds of the [RELEASED] that ends the marker thread, or None.

    None whenever the three-day window cannot be dated from the thread alone: no marker,
    an [OVERRIDE] last (the lift is `relache_lift`'s to decide), a release whose comment
    carries a pause condition, or a comment whose creation time does not parse. The
    caller then keeps its conservative wait."""
    kind, epoch = "", None
    for created, body in timeline:
        texte = _RELACHE_FENCE_RE.sub("", body or "")
        dated = _iso_epoch(created) if not _RELACHE_PAUSE_RE.search(texte) else None
        for m in RELACHEE_MARK_RE.finditer(texte):
            kind, epoch = m.group(1).upper(), dated
    if kind != "RELEASED" or epoch is None:
        return None
    return epoch


class GuardClaims:
    """The two GitHub legs of a claim release. Injectable as `claims` in offline tests."""

    def __init__(self, repo: str):
        self.repo = Path(repo)

    def last_marker(self, issue: int) -> tuple[str, str] | None:
        """Raises when GitHub does not answer: a release is never decided blind."""
        return last_claim_marker(issue_comment_bodies(issue))

    def release(self, issue: int, lane: str, notebook: str, note: str) -> tuple[int, str]:
        script = self.repo / "scripts" / "check_lane_claim.py"
        if not script.is_file():
            return -1, f"{script} absent"
        # cwd = the target repo, as the driver runs the guard (_run_claim_guard).
        try:
            p = subprocess.run([sys.executable, str(script), str(issue), "--lane", lane,
                                "--paths", notebook, "--release", note],
                               cwd=self.repo, capture_output=True, text=True,
                               encoding="utf-8", errors="replace",
                               timeout=CLAIM_RELEASE_TIMEOUT_S)
        except Exception as exc:
            return -1, str(exc)
        return p.returncode, (p.stdout or "") + (p.stderr or "")



def refresh_gh_env(repo: str | Path) -> None:
    """Keep GH_TOKEN live across a long --watch run (measured 23/11: the 1-hour App token
    exported at launch expired mid-bench and every scheduler-side gh leg 401'd). Re-mint
    once per poll; a failed mint leaves the previous value -- the driver's own refresh is
    the hard gate before any spend.
    """
    app_id, key = os.environ.get("NBCODER_GH_APP_ID"), os.environ.get("NBCODER_GH_KEY")
    if not app_id or not key:
        return
    script = Path(repo) / "scripts/secrets/github_app_token.py"
    try:
        p = subprocess.run([sys.executable, str(script), "--app-id", app_id, "--key", key,
                            "--repo", "jsboige/CoursIA", "--quiet"],
                           capture_output=True, text=True, encoding="utf-8",
                           errors="replace", timeout=60)
        tok = (p.stdout or "").strip().splitlines()[-1] if p.returncode == 0 else ""
    except (OSError, subprocess.SubprocessError):
        tok = ""
    if tok:
        os.environ["GH_TOKEN"] = tok


class Scheduler:
    """Pure orchestration. spawn/gate/sleep/clock/git/claims are injectable for offline tests."""

    def __init__(self, args, spawn=None, gate=None, sleep=None, clock=None, probe=None,
                 git=None, claims=None, relay_get=None, seat=None):
        self.args = args
        self.git = git or git_run
        self._main_tree: tuple[str, dict[str, list[str]]] | None = None
        # main() wires GuardClaims; left None, nothing is released (offline tests never
        # reach GitHub through a failed claimed grain).
        self.claims = claims
        self.process_probe = probe or process_identity
        self.state_dir = Path(args.state_dir)
        self.state_path = self.state_dir / "state.json"
        self.journal_path = self.state_dir / "scheduler.jsonl"
        self.spawn = spawn or self._spawn_driver
        self.gate = gate or self._probe_gate
        self.sleep = sleep or time.sleep
        self.clock = clock or time.time
        self.active: dict[str, dict] = {}   # key -> {proc, item, pid, started}
        self.items_by_key: dict[str, dict] = {}
        self.session_launches = 0
        self._stop_announced = False
        self.state = self._load_state()
        # The seat-wide semaphore (28/11): the cap belongs to the SEAT, not to this
        # scheduler. Injected in the offline tests; built from the flags otherwise.
        self.seat = seat
        if self.seat is None and getattr(args, "seat_dir", None) \
                and getattr(args, "seat_cap", 0):
            self.seat = SeatSlots(args.seat_dir, args.seat_cap, os.getpid(),
                                  clock=self.clock)
        if self.seat is not None:
            # a scheduler that dies without releasing leaves slots nobody holds: the
            # next contender reclaims them (the slot file carries the pid).
            atexit.register(self.seat.release_all)
        self._seat_slots: dict[str, Path] = {}     # grain key -> the slot it holds
        self._seat_full_ts: float | None = None

        # The relay's role, sampled while a grain runs (28/11). The getter is injected:
        # the offline tests never open a socket. Without --relay-health-url nothing is
        # sampled and nothing is written.
        self.relay_get = relay_get or relay_health_get
        self._relay = dict(self.state.get("relay") or {})

    # ---------------------------------------------------------------- persistence
    def _load_state(self) -> dict:
        if self.state_path.is_file():
            try:
                return json.loads(self.state_path.read_text(encoding="utf-8"))
            except Exception as exc:
                raise RuntimeError(f"state unreadable ({self.state_path}): {exc}") from exc
        return {"version": 1, "created": utcnow(), "grains": {},
                "ramp": new_ramp(self._steps(), self.clock(), fixed=not self.args.ramp),
                "queue_sha256": None}

    def _save_state(self) -> None:
        self.state["updated"] = utcnow()
        atomic_write_json(self.state_path, self.state)

    def _event(self, kind: str, **fields) -> None:
        rec = {"ts": utcnow(), "kind": kind} | fields
        self.state_dir.mkdir(parents=True, exist_ok=True)
        with open(self.journal_path, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(rec, ensure_ascii=False) + "\n")

    def _steps(self) -> list[int]:
        if self.args.ramp:
            return list(self.args.ramp)
        return [self.args.max_active]

    # ---------------------------------------------------------------- queue merge
    def merge_queue(self, items: list[dict], digest: str) -> list[dict]:
        """Sync state with the queue without ever deleting history."""
        by_key = {grain_key(i): i for i in items}
        grains = self.state["grains"]
        for key in list(grains):
            if key not in by_key and grains[key].get("status") != "withdrawn":
                grains[key]["status"] = "withdrawn"
                grains[key]["finished"] = utcnow()
                self._event("withdrawn", key=key)
        for key, item in by_key.items():
            g = grains.get(key)
            if g is None:
                grains[key] = {"issue": item["issue"], "notebook": item["notebook"],
                               "status": "pending", "attempts": 0, "not_before": None,
                               "retry": item.get("retry", 0)}
                self._event("queued", key=key)
            elif g.get("status") == "withdrawn":
                # an explicit re-add after a withdrawal is an operator decision: its launches
                # are counted afresh. Measured 22/12 on CoursIA#33741: re-added with the six
                # launches of its previous life, the grain stayed `pending` and was skipped
                # at every tick without an event, while later grains started.
                previous = g.get("attempts", 0)
                if previous > 0:
                    g["launched_before"] = True     # its claim and tree may still be there
                g.update({"status": "pending", "not_before": None, "attempts": 0,
                          "requeued": utcnow(), "retry": item.get("retry", 0)})
                g.pop("gate_refusals", None)
                g.pop("resume_from", None)
                g.pop("verify_recoveries", None)
                g.pop("plan_recoveries", None)
                g.pop("deliver_from", None)
                g.pop("delivery_recoveries", None)
                g.pop("verify_deferrals", None)
                self._event("requeued", key=key, previous_attempts=previous)
            elif item.get("retry", 0) > g.get("retry", 0):
                self._apply_retry(key, g, item["retry"])
        self.state["queue_sha256"] = digest
        self.items_by_key = by_key
        return [by_key[k] for k in by_key]

    def _apply_retry(self, key: str, g: dict, retry: int) -> None:
        """A raised `retry` generation re-offers a FAILED grain, once per generation.

        A failed grain is terminal, and withdrawing it is no way out: the queue it was alone
        in cannot be emptied (an empty queue is a reload error, fail-safe against a
        half-written file), and a withdraw/re-add dance costs two watched edits. Measured
        20/11 on CoursIA#27314: the harness defect that failed the grain was fixed and merged
        (#509) while the scheduler kept it terminal for want of a gesture.

        `failed` is re-offered, and `superseded` too: origin/main is then read again, so the
        grain launches only if its target left it (or, for a notebook found at another path,
        if the line says `create_anyway`). Nothing else is. `done` delivered a PR, so running it again is a new grain
        and not a retry. `orphaned` may still have a live driver, and its recovery is the
        reconciliation gesture. A generation raised on any other status is absorbed, so it
        can never fire later on a failure it was not written for. Attempts restart at 0
        because they count deferrals of one try, and the previous count is kept in the event.

        A PARKED grain (deferred or pending, another lane's PRs hold the issue) is absorbed as
        well, and the park survives: it ends when those PRs close, not when a retry is raised.
        """
        status = g.get("status")
        g["retry"] = retry
        if status not in ("failed", SUPERSEDED_STATUS):
            # Say what was absorbed and what holds the grain, so the operator does not read
            # a silent event as "the park was released" (#1987).
            self._event("retry-ignored", key=key, retry=retry, status=status,
                        occupation_wait=bool(g.get("occupation_wait")),
                        occupation_prs=[f"#{n}" for n in g.get("occupation_prs") or []])
            return
        self._event("requeued", key=key, retry=retry, previous_attempts=g.get("attempts", 0),
                    previous_verdict=g.get("last_verdict"))
        g.update({"status": "pending", "not_before": None, "attempts": 0,
                  "requeued": utcnow()})
        g.pop("superseded_by", None)
        # A retry is a decision on a FAILED grain, usually after its spec or the harness
        # changed: it builds afresh, never from the trace of the run it replaces.
        g.pop("resume_from", None)
        g.pop("verify_recoveries", None)
        g.pop("plan_recoveries", None)
        g.pop("deliver_from", None)
        g.pop("delivery_recoveries", None)
        # the deferral count feeds the wait (backoff_s x count): a new generation's first
        # refusal waits backoff_s, not the old generation's grown step (review po-2024, 29/11)
        g.pop("verify_deferrals", None)
        # nor from a park: a parked grain is `deferred` or `pending`, never `failed`, so it
        # returned above and the park is untouched -- what ends a park is the other lane's PR
        # closing, seen by _occupation_probe. These pops only clear a park left on a grain
        # that failed by another path (measured 28/11 on CoursIA#27133: two raised
        # generations absorbed, park intact -- #1987).
        g.pop("occupation_wait", None)
        g.pop("occupation_prs", None)
        g.pop("occupation_since", None)

    def _legacy_driver_log(self, key: str, pid) -> str | None:
        """driver.log of a grain launched before `driver_log` was recorded in the state.

        Read from the journal's last `launched` event for this key and pid: its command
        carries the --out-dir the driver was redirected to. Recomputing the command
        instead would name the CURRENT layout, which a driver started by older code
        does not write to.
        """
        found = None
        try:
            with open(self.journal_path, encoding="utf-8") as fh:
                for line in fh:
                    if '"launched"' not in line:
                        continue
                    try:
                        ev = json.loads(line)
                    except Exception:
                        continue
                    if ev.get("kind") == "launched" and ev.get("key") == key and ev.get("pid") == pid:
                        found = ev.get("cmd")
        except OSError:
            return None
        if found and "--out-dir" in found:
            return str(Path(found[found.index("--out-dir") + 1]) / "driver.log")
        return None

    def _try_adopt(self, key: str, g: dict) -> str | None:
        """Adopt a running grain's driver if it is still the process we launched.

        Returns a reason string when adoption is refused, None once adopted.
        """
        pid = g.get("pid")
        if not pid:
            return "no pid recorded"
        log = g.get("driver_log") or self._legacy_driver_log(key, pid)
        if not log:
            return "driver log unknown"
        started = _iso_to_epoch(g.get("started"))
        ident = self.process_probe(pid)
        if ident is None:
            # The driver is gone. Its verdict is in the log only if the offset of this
            # attempt is known: from 0, a log appended across attempts could hand back
            # an earlier attempt's last line.
            if g.get("driver_log_offset") is None:
                return "driver exited while no scheduler watched it; its attempt offset is unknown"
            create_time = 0.0
        else:
            create_time, cmdline = ident
            if "nb_coder_driver" not in cmdline:
                return "pid reused by another program"
            recorded = g.get("driver_create_time")
            if recorded:
                if abs(create_time - recorded) >= 1.0:
                    return "pid reused: create time differs from the one recorded at launch"
            elif started is None or not (started - ADOPT_START_SLACK_BEFORE_S
                                         <= create_time
                                         <= started + ADOPT_START_SLACK_AFTER_S):
                return "pid reused by a process started outside the launch window"
        proc = AdoptedDriver(pid, create_time, log, g.get("driver_log_offset"),
                             self.process_probe)
        item = self.items_by_key.get(key) or {"issue": g.get("issue"),
                                              "notebook": g.get("notebook")}
        self.active[key] = {"proc": proc, "item": item, "pid": pid,
                            "started": started if started is not None else self.clock()}
        g["adopted"] = True
        self._event("adopted", key=key, pid=pid, alive=ident is not None, log=log,
                    log_offset=g.get("driver_log_offset"))
        return None

    def _reconcile_previous_runs(self) -> None:
        """A scheduler that died left 'running' entries it can no longer wait on.

        A driver that is still the process we launched (same pid, the create time
        recorded at launch or else one inside the launch window, a driver command
        line) is ADOPTED: it is watched by pid and
        its verdict read from its driver.log, so the scheduler can be restarted on new
        code without waiting for the grains in flight.

        Surviving the scheduler is not automatic. On 20/11 a driver outlived the
        scheduler that launched it, but on 21/11 00:45Z stopping the scheduler's
        background task killed both drivers in flight (MGS-25, MGS-28): the stop walks
        the process tree. Probe the same night: a direct child died with plain flags,
        CREATE_NEW_PROCESS_GROUP and CREATE_BREAKAWAY_FROM_JOB alike; only a child of
        an intermediate process that had already exited survived. Hence
        --detach-drivers (default on): every driver is started through that
        intermediate, nb_coder_detach.py.

        Anything else is marked orphaned, never silently relaunched: a duplicate
        driver on the same grain would collide on worktree, claim and PR. Recovery
        is then an explicit operator gesture.
        """
        for key, g in self.state["grains"].items():
            if g.get("status") != "running":
                continue
            refused = self._try_adopt(key, g)
            if refused is None:
                continue
            g["status"] = "orphaned"
            g["finished"] = utcnow()
            self._event("orphaned", key=key, pid=g.get("pid"), reason=refused,
                        note="previous scheduler instance died; inspect the driver trace before requeueing")

    # ---------------------------------------------------------------- driver/gate
    def _probe_gate(self) -> dict:
        # gate-mode off = no probe at all (finding 2: off was ignored, the probe ran
        # anyway and a missing/custom probe file then read as a blocking verdict).
        if getattr(self.args, "gate_mode", "block") == "off":
            return {"verdict": "green", "running": 0, "waiting": 0,
                    "preemptions": 0, "gate_mode": "off"}
        gate_path = Path(self.args.gate)
        if not gate_path.is_file():
            # A missing probe is NOT a green light and NOT a saturation: fail loud
            # as unknown so the hold reason names the real cause (finding 2).
            return {"verdict": "unknown", "running": 0, "waiting": 0,
                    "error": f"gate probe not found: {gate_path}"}
        try:
            p = subprocess.run([sys.executable, str(gate_path)],
                               capture_output=True, text=True, encoding="utf-8",
                               errors="replace", timeout=GATE_PROBE_TIMEOUT_S)
        except (subprocess.SubprocessError, OSError) as exc:
            # A hung probe (the host path is slow, WSL sleeps) is a FAILED READ, like
            # pull_request_state: letting it escape tick() killed the scheduler with
            # its grains in flight (09/12 18:24:59Z, 45 min). Read it as unknown so
            # the hold reason names the real cause and the grain is kept.
            return {"verdict": "unknown", "running": 0, "waiting": 0,
                    "error": f"gate probe failed: {type(exc).__name__}: {exc}"[:300]}
        line = (p.stdout or "").strip().splitlines()[-1] if p.stdout.strip() else ""
        try:
            out = json.loads(line)
        except Exception:
            out = {"verdict": "unknown", "error": (p.stdout or p.stderr)[:300]}
        out["exit"] = p.returncode
        return out

    def _spawn_driver(self, cmd: list[str]):
        # Wave-1b hang (18/11 00:27->03:35Z, py-spy post-mortem in the state dir):
        # PIPE + read-at-reap-only means NOBODY drains the driver's output while
        # it runs. The driver relays its MCP children's stderr (stdio_client
        # errlog defaults to the parent's stderr), so a chatty child fills the
        # 64 KiB OS pipe, the child then blocks inside StreamHandler.emit, the
        # MCP initialize handshake never completes and the driver waits forever.
        # Writing straight to runs/issue-N/driver.log removes the cap AND gives
        # the operator live logs (this post-mortem took hours without them).
        if "--out-dir" in cmd:
            out_dir = Path(cmd[cmd.index("--out-dir") + 1])
            out_dir.mkdir(parents=True, exist_ok=True)
            log = out_dir / "driver.log"
            # The log is appended across attempts. Reading it from the start made a
            # relaunch that died without a verdict inherit the previous attempt's
            # last JSON line (a deferral read as a deferral again, for instance).
            offset = log.stat().st_size if log.is_file() else 0
            if getattr(self.args, "detach_drivers", False) and psutil_available():
                detached = self._spawn_detached(cmd, log, offset)
                if detached is not None:
                    return detached
            fh = open(log, "ab")
            try:
                proc = subprocess.Popen(cmd, stdout=fh, stderr=subprocess.STDOUT)
            finally:
                fh.close()
            proc._nb_driver_log = str(log)          # reap-side marker
            proc._nb_log_offset = offset
            return proc
        return subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                text=True, encoding="utf-8", errors="replace")

    def _spawn_detached(self, cmd: list[str], log: Path, offset: int):
        """Start the driver outside our process tree; None = not started, fall back.

        The launcher starts the driver and exits, so the driver's parent is gone and
        a stop of the scheduler's task no longer reaches it. It is then tracked like
        an adopted driver: by pid and create time, its verdict read from driver.log.
        Without psutil it could not be tracked at all, so the caller only comes here
        when psutil imports.
        """
        try:
            p = subprocess.run([sys.executable, str(DETACH_LAUNCHER), str(log), "--", *cmd],
                               capture_output=True, text=True, encoding="utf-8",
                               errors="replace", timeout=60)
        except subprocess.TimeoutExpired:
            self._event("detach-timeout", log=str(log),
                        note="launcher gave no pid in 60 s; the driver may be running "
                             "untracked, so the grain is NOT relaunched")
            return LostLaunch(str(log), offset)
        lines = (p.stdout or "").strip().splitlines()
        try:
            reply = json.loads(lines[-1]) if lines else {}
        except Exception:
            reply = {}
        pid = reply.get("pid") if isinstance(reply, dict) else None
        if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
            # Every launcher error path is a Popen that raised: nothing was started,
            # so the attached launch the caller falls back to is not a duplicate.
            self._event("detach-failed", rc=p.returncode,
                        error=(reply.get("error") if isinstance(reply, dict) else None)
                        or (p.stdout or p.stderr or "")[:300])
            return None
        ident = self.process_probe(pid)
        # None: the driver already exited (an early crash); it reaps on the next tick.
        create_time = ident[0] if ident is not None else 0.0
        return AdoptedDriver(pid, create_time, str(log), offset, self.process_probe)

    def run_trace(self, item: dict) -> Path | None:
        """The driver's verdict record for this grain (`issue-<N>.json` in its run dir),
        when the run left one: what --verify-from resumes from."""
        try:
            p = (Path(self.args.out_root) / f"issue-{grain_slug(item)}"
                 / f"issue-{item['issue']}.json")
        except Exception:
            return None
        return p if p.is_file() else None

    def launch_record(self, item: dict) -> Path | None:
        """The verdict record THIS launch's driver wrote. A resumed item writes next to
        the trace it names (driver_command sets --out-dir to that trace's directory, and
        the driver renames the old record aside); any other launch writes in the grain's
        own run dir, where run_trace() reads."""
        explicit = item.get("revise_from") or item.get("verify_from")
        if not explicit:
            return self.run_trace(item)
        try:
            p = Path(explicit).parent / f"issue-{item['issue']}.json"
        except Exception:
            return None
        return p if p.is_file() else None

    def driver_command(self, item: dict, resume_from: str | None = None,
                       deliver_from: str | None = None) -> list[str]:
        a = self.args
        # A queue item may name the trace to resume itself (22/11 salvage: a content
        # failure of ANOTHER state dir, resumed on its already-built draft instead of
        # being rebuilt or released). It then writes next to that trace — the driver
        # renames the old record there — and reads worktree + twin from it.
        explicit = item.get("revise_from") or item.get("verify_from")
        resumed = explicit or resume_from or deliver_from
        # --verify-from / --revise-from read the creation mode from the trace and the
        # driver refuses --from-spec / --source-nb / --meta-from next to them.
        from_spec = bool(item.get("from_spec", False)) and not resumed
        out_dir = (Path(explicit).parent if explicit
                   else Path(a.out_root) / f"issue-{grain_slug(item)}")
        worktree = Path(a.worktree_root) / f"wt-{grain_slug(item)}"
        cmd = [sys.executable, str(a.driver),
               "--issue", str(item["issue"]), "--notebook", item["notebook"],
               "--repo", a.repo, "--out-dir", str(out_dir),
               "--worktree", str(worktree), "--gate-mode", a.gate_mode]
        source_nb = (None if (from_spec or resumed)
                     else item.get("source_nb", a.source_nb))
        opt = [
            ("--lane", a.lane), ("--agent", item.get("agent", a.agent)),
            # round 2: forward the RESOLVED gate path so a custom --gate / $NBCODER_GATE
            # set on the scheduler reaches the driver child without env mutation —
            # the child's env default only fires when this scheduler runs standalone.
            ("--gate", a.gate),
            ("--conventions", a.conventions), ("--intention", item.get("intention", a.intention)),
            # a spec grain never inherits the scheduler's default twin: the driver
            # refuses --from-spec together with --source-nb
            ("--source-nb", source_nb),
            # creation grains only: mandatory for from_spec, optional for a port whose
            # folder has no sibling with the target's language tag
            ("--meta-from", item.get("meta_from") if (from_spec or source_nb) else None),
            ("--max-stage", item.get("max_stage", a.max_stage)),
            ("--write-mode", item.get("write_mode", a.write_mode)),
            ("--exec-mode", item.get("exec_mode", a.exec_mode)),
            ("--kernel-override", item.get("kernel_override", a.kernel_override)),
            ("--verifier-agent", item.get("verifier_agent", a.verifier_agent)),
            # per-step models (#4831): grain value > scheduler default > (driver) preset.
            # spec_mode always forwards -- the skip must be DECLARED on the driver command
            # line and traced in its run record, never left to a distant default.
            ("--coder-model", item.get("coder_model", a.coder_model)),
            ("--verifier-model", item.get("verifier_model", a.verifier_model)),
            ("--spec-model", item.get("spec_model", a.spec_model)),
            ("--spec-mode", item.get("spec_mode", a.spec_mode)),
            ("--timeout", item.get("timeout", a.timeout)),
            ("--max-tokens", item.get("max_tokens", a.max_tokens)),
            ("--repair-rounds", item.get("repair_rounds", a.repair_rounds)),
            ("--revise-rounds", grain_revise_rounds(item, a.revise_rounds)),
            # None = OMITTED, the driver's own default applies (never a scheduler-side copy
            # of it). 0 is forwarded: it restores the build cap (revise_cap maps <=0).
            ("--revise-max-tokens", item.get("revise_max_tokens", a.revise_max_tokens)),
            ("--revise-drain", item.get("revise_drain", getattr(a, "revise_drain", None))),
        ]
        for flag, val in opt:
            if val not in (None, ""):
                cmd += [flag, str(val)]
        if from_spec:
            cmd.append("--from-spec")
        if item.get("claim", a.claim):
            cmd.append("--claim")
            if item.get("claim_late", getattr(a, "claim_late", False)):
                cmd.append("--claim-late")
        if item.get("hold_pr"):
            cmd.append("--hold-pr")
        if item.get("fresh_worktree", a.fresh_worktree):
            cmd.append("--fresh-worktree")
        if item.get("allow_foreign_origin", False):
            cmd.append("--allow-foreign-origin")
        if deliver_from:
            # 29/11 (DELIVERY_REFUSED_VERDICTS): the approved build is delivered from the
            # record its own run wrote, whatever the item resumed from -- a --revise-from
            # on that record would refuse it (its prior is not a reject). The record sits
            # in the --out-dir computed above, where launch_record() read it.
            cmd += ["--verify-from", str(deliver_from)]
        elif resume_from:
            # set by the scheduler from the record THIS grain's last launch wrote (a
            # verifier that judged nothing): it is newer than the trace a resumed item
            # names, and re-running that item's revision would pay its coder turn again
            cmd += ["--verify-from", str(resume_from)]
        elif item.get("revise_from"):
            cmd += ["--revise-from", str(item["revise_from"])]
            if item.get("operator_cells"):
                # never next to the scheduler's own --verify-from above: that resume
                # re-verifies the build the operator cells were already applied to
                cmd += ["--operator-cells", str(item["operator_cells"])]
        elif item.get("verify_from"):
            cmd += ["--verify-from", str(item["verify_from"])]
        return cmd

    # ---------------------------------------------------------------- ramp
    def _observe_gate(self, gate: dict, now: float) -> None:
        ramp = self.state["ramp"]
        verdict = gate.get("verdict")
        ramp["samples"] += 1
        if verdict in GATE_START_VERDICTS:
            ramp["green_samples"] += 1
            if ramp["first_green_ts"] is None:
                ramp["first_green_ts"] = now
        for field, metric in (("running_max", "running"), ("waiting_max", "waiting"),
                              ("preempt_max", "preemptions")):
            v = gate.get(metric)
            if isinstance(v, (int, float)) and v > ramp[field]:
                ramp[field] = v
        if verdict in ("red", "unknown"):
            ramp["dirty"] = True
            # A red or unknown sample restarts the green window. It used to set a flag
            # that blocked promotion for the rest of the step, and step 0 has no demotion
            # to reset it: one unknown probe at 13:00 froze the ramp at its first step for
            # the whole session (measured 20/11, "red/unknown seen at this step" while the
            # gate had been green for hours). The step must now hold ramp_green_s of
            # continuous green after its last red or unknown sample.
            ramp["first_green_ts"] = None
            if verdict == "red" and not ramp.get("fixed") and self.args.ramp_demote \
               and ramp["step_index"] > 0:
                old = ramp["max_active"]
                report = _step_report(ramp, now)
                ramp["step_index"] -= 1
                ramp["max_active"] = ramp["steps"][ramp["step_index"]]
                self.state.setdefault("ramp_history", []).append(
                    report | {"demoted_from": old, "demoted_to": ramp["max_active"],
                              "reason": "red-gate"})
                _reset_step_counters(ramp, now)
                self._event("ramp-demoted", reason="red-gate",
                            max_active=ramp["max_active"], previous=old)

    def _step_failures(self, ramp: dict, cls: str = "run") -> int:
        """Grains that failed during this step and are still failed.

        A counter incremented at each failure kept a grain's failure as evidence after
        the grain had been retried: CoursIA#27314 failed on a harness defect, the fix
        was merged (#509) and the grain relaunched, and its failure still blocked the
        promotion of step 0. The latest outcome of a grain is what counts; a retried
        grain that fails again counts again. A failure recorded before this rule
        carries no `ramp_failed_ts` and is not counted.

        cls splits them by failure_class: "run" failures block the promotion, "content"
        ones count as served runs, "admission" ones (refused before any model call) do
        neither. The class is read from the grain's latest verdict, so a failure
        recorded before the split classifies the same way.
        """
        since = ramp.get("step_started") or 0
        return sum(1 for g in self.state["grains"].values()
                   if g.get("status") == "failed"
                   and g.get("ramp_failed_ts") is not None
                   and g["ramp_failed_ts"] >= since
                   and failure_class(g.get("last_verdict")) == cls)

    def _maybe_promote(self, pending_count: int, now: float) -> None:
        ramp = self.state["ramp"]
        if ramp.get("fixed") or ramp["step_index"] >= len(ramp["steps"]) - 1:
            return
        first_green = ramp.get("first_green_ts")
        green_s = (now - first_green) if first_green is not None else -1
        reasons = []
        ramp["content_failed"] = self._step_failures(ramp, "content")
        served = ramp["done"] + ramp["content_failed"]
        if served < self.args.ramp_min_done:
            reasons.append(f"served {served}/{self.args.ramp_min_done} "
                           f"(done {ramp['done']} + content-failed {ramp['content_failed']})")
        ramp["admission_failed"] = self._step_failures(ramp, "admission")
        ramp["failed"] = self._step_failures(ramp, "run")
        if ramp["failed"] > self.args.ramp_max_failures:
            reasons.append(f"failures {ramp['failed']}>{self.args.ramp_max_failures}")
        if green_s < self.args.ramp_green_s:
            reasons.append(f"green {max(green_s, 0):.0f}/{self.args.ramp_green_s}s")
        if pending_count <= 0:
            reasons.append("no pending grain needs the next step")
        if reasons:
            self.state["last_promotion_block"] = "; ".join(reasons)
            return
        report = _step_report(ramp, now)
        ramp["step_index"] += 1
        ramp["max_active"] = ramp["steps"][ramp["step_index"]]
        self.state.setdefault("ramp_history", []).append(report | {"promoted_to": ramp["max_active"]})
        _reset_step_counters(ramp, now)
        self._event("ramp-promoted", max_active=ramp["max_active"],
                    previous=report["max_active"])

    # ---------------------------------------------------------------- lifecycle
    def _driver_output(self, entry: dict) -> str:
        """Final driver output: the pipe for piped children (tests/fakes), the
        driver.log tail for file-redirected ones (see _spawn_driver)."""
        proc = entry["proc"]
        log = getattr(proc, "_nb_driver_log", None)
        if log:                                        # file-redirected real child
            try:
                data = Path(log).read_bytes()
            except Exception:
                return ""
            offset = getattr(proc, "_nb_log_offset", None) or 0
            return data[offset:].decode("utf-8", errors="replace")
        if hasattr(proc, "communicate"):               # piped Popen and test fakes
            try:
                out, _ = proc.communicate(timeout=5)
                return out or ""
            except Exception:
                return ""
        return getattr(proc, "stdout", "") or ""

    # ---------------------------------------------------------------- the seat relay
    def _relay_sample(self, now: float) -> None:
        """Read the relay's role, at most once every RELAY_SAMPLE_MIN_INTERVAL_S.

        The sample is never fatal: an unreadable, non-JSON or role-less answer counts
        as NOT nominal, because a relay that cannot be shown to be nominal is a relay
        whose refusals are not the nominal provider's.
        """
        url = getattr(self.args, "relay_health_url", None)
        if not url:
            return
        last = self._relay.get("last_sample_ts")
        if isinstance(last, (int, float)) and (now - last) < RELAY_SAMPLE_MIN_INTERVAL_S:
            return                      # the cadence holds: the last sample is fresh enough
        payload = None
        try:
            payload = self.relay_get(url, RELAY_HEALTH_TIMEOUT_S)
        except Exception:
            payload = None
        role = payload.get("role") if isinstance(payload, dict) else None
        nominal = role == RELAY_NOMINAL_ROLE
        roles = {r: ts for r, ts in (self._relay.get("roles") or {}).items()
                 if isinstance(ts, (int, float)) and (now - ts) <= RELAY_FLAP_WINDOW_S}
        roles[str(role)] = now
        self._relay.update({"last_sample_ts": now, "last_role": role,
                            "last_nominal": nominal, "roles": roles})
        if not nominal:
            self._relay["last_non_nominal_ts"] = now
        self.state["relay"] = self._relay

    def _relay_not_nominal(self, now: float) -> bool:
        """True when the relay was not nominal at the finish, or flapped shortly before.

        (a) the sample current at the finish is not nominal; (b) a non-nominal sample
        was seen within RELAY_FLAP_WINDOW_S before the finish -- the relay may have come
        back in between, but the grain that finished met the flap."""
        if not getattr(self.args, "relay_health_url", None):
            return False
        self._relay_sample(now)          # fresh enough: never older than the cadence
        last_nn = self._relay.get("last_non_nominal_ts")
        if isinstance(last_nn, (int, float)) and 0 <= (now - last_nn) <= RELAY_FLAP_WINDOW_S:
            return True
        return not self._relay.get("last_nominal", False)

    def _relay_roles(self, now: float) -> list[str]:
        """The roles read within the flap window, for the event."""
        return sorted(str(r) for r, ts in (self._relay.get("roles") or {}).items()
                      if isinstance(ts, (int, float)) and (now - ts) <= RELAY_FLAP_WINDOW_S)

    def _reap(self, now: float) -> None:
        for key, entry in list(self.active.items()):
            proc = entry["proc"]
            rc = proc.poll()
            if rc is None:
                continue
            out = self._driver_output(entry)
            verdict = ""
            for line in reversed((out or "").strip().splitlines()):
                line = line.strip()
                if line.startswith("{"):
                    try:
                        verdict = json.loads(line).get("verdict") or ""
                    except Exception:
                        continue
                    break
            if verdict.startswith(REVISE_REFUSAL_PREFIX):
                verdict = verdict[len(REVISE_REFUSAL_PREFIX):]
            # a revise refused on a trace that was never rejected: what the launch recorded
            # about that trace decides done / not done (REVISE_NOT_REJECTED_PREFIX)
            refused = (self.refused_revision(entry.get("item"))
                       if verdict.startswith(REVISE_NOT_REJECTED_PREFIX) else None)
            g = self.state["grains"][key]
            elapsed = round(now - entry["started"], 1)
            g.update({"finished": utcnow(), "returncode": rc,
                      "last_verdict": verdict, "elapsed_s": elapsed})
            ramp = self.state["ramp"]
            if verdict == CLAIM_RELEASED_VERDICT:
                g["status"] = "deferred"
                wait = CLAIM_RELEASED_WAIT_S
                g["not_before"] = self.clock() + wait
                ramp["deferred"] += 1
                self._event("qualification-deferred", key=key, rc=rc,
                            verdict=verdict, qualification="RELACHEE",
                            retry_in_s=wait, retry_at=datetime.fromtimestamp(
                                g["not_before"], timezone.utc).isoformat(timespec="seconds"))
            elif implicit_occupation_prs(deferred_verdict(verdict) or ""):
                # PARKED, not deferred: another lane's open PR holds the issue, its files
                # are disjoint from this notebook, and the wait ends when that PR closes.
                # The launch is refunded (it judged nothing) and the grain leaves the
                # launch loop: _occupation_probe re-offers it when the PRs close.
                prs = implicit_occupation_prs(deferred_verdict(verdict) or "")
                g["status"] = "deferred"
                g["occupation_wait"] = True
                g["occupation_prs"] = prs
                # when THIS park began: a batch that does not --watch drains once the
                # park has outlived --max-future-s (see unfinished()), so the park is
                # bounded for a recipe that waits on the scheduler PID.
                g.setdefault("occupation_since", self.clock())
                g["attempts"] = max(0, g.get("attempts", 0) - 1)
                g["not_before"] = self.clock() + IMPLICIT_OCCUPATION_PROBE_S
                ramp["deferred"] += 1
                self._event("occupation-parked", key=key, rc=rc, verdict=verdict,
                            prs=[f"#{n}" for n in prs], attempts=g["attempts"],
                            retry_in_s=IMPLICIT_OCCUPATION_PROBE_S)
            elif verdict == CAPACITY_GATE_PREWORK_VERDICT:
                # Refunded, not spent: the driver refused before any model call (see
                # CAPACITY_GATE_PREWORK_VERDICT). Bounded by --max-gate-refusals.
                g["status"] = "deferred"
                g["attempts"] = max(0, g.get("attempts", 0) - 1)
                g["gate_refusals"] = g.get("gate_refusals", 0) + 1
                wait = min(self.args.backoff_s * g["gate_refusals"],
                           self.args.backoff_max_s)
                g["not_before"] = self.clock() + wait
                ramp["deferred"] += 1
                self._event("deferred", key=key, rc=rc, verdict=verdict,
                            retry_in_s=wait, refunded=True, attempts=g["attempts"],
                            gate_refusals=g["gate_refusals"])
            elif (verdict.startswith(PROVIDER_RATE_LIMIT_VERDICT)
                  and g.get("relay_refunds", 0) < RELAY_REFUND_MAX
                  and self._relay_not_nominal(now)):
                # The refusal is the LOCAL provider's: the relay was not nominal, so the
                # seat proxy served the request itself, with another provider. It is not
                # the nominal provider's wall: the launch is refunded (it judged
                # nothing) and the grain waits the ordinary backoff, without the hourly
                # wall wait. Bounded: past RELAY_REFUND_MAX the ordinary path applies.
                g["status"] = "deferred"
                g["relay_refunds"] = g.get("relay_refunds", 0) + 1
                g["attempts"] = max(0, g.get("attempts", 0) - 1)
                wait = self.args.backoff_s
                g["not_before"] = self.clock() + wait
                ramp["deferred"] += 1
                self._event("deferred-relay-not-nominal", key=key, rc=rc,
                            verdict=verdict, role=self._relay.get("last_role"),
                            roles=self._relay_roles(now),
                            refunds=g["relay_refunds"], retry_in_s=wait)
            elif ((dverdict := deferred_verdict(verdict))
                  and dverdict.startswith(ENGINE_UNREACHABLE_VERDICT)
                  and g.get("engine_refunds", 0) < ENGINE_REFUND_MAX):
                # The model engine was down or restarting when the call failed (23/12,
                # CoursIA#33987: a ~2 min restart). It judged nothing: the launch is
                # refunded and the grain waits the ordinary backoff, like the relay
                # deferral; past ENGINE_REFUND_MAX the generic deferred path applies.
                g["status"] = "deferred"
                g["engine_refunds"] = g.get("engine_refunds", 0) + 1
                g["attempts"] = max(0, g.get("attempts", 0) - 1)
                wait = self.args.backoff_s
                g["not_before"] = self.clock() + wait
                ramp["deferred"] += 1
                self._event("deferred-engine-unreachable", key=key, rc=rc,
                            verdict=verdict, refunds=g["engine_refunds"],
                            retry_in_s=wait)
            elif ((dverdict := deferred_verdict(verdict))
                  and self.approved_undelivered_trace(entry.get("item"), verdict) is None):
                # the bare deferral, or one the driver wrapped in a refused late claim. When
                # that late claim closed a run whose build is approved and on disk, only the
                # delivery is retried (below): waiting here would build the grain again.
                g["status"] = "deferred"
                # attempts counts LAUNCHES; the backoff grows with each refusal.
                wait = min(self.args.backoff_s * max(1, g["attempts"]),
                           self.args.backoff_max_s)
                reset_wait = github_reset_wait(dverdict, self.clock())
                if reset_wait is not None:
                    wait = max(wait, reset_wait)
                wall_wait = provider_wall_wait(dverdict, self.clock())
                if wall_wait is not None:
                    wait = max(wait, wall_wait)
                cut_wait = empty_cut_wait(dverdict)
                if cut_wait is not None:
                    wait = max(wait, cut_wait)
                g["not_before"] = self.clock() + wait
                ramp["deferred"] += 1
                self._event("deferred", key=key, rc=rc, verdict=verdict,
                            retry_in_s=wait)
            elif ((rc == 0 or any(verdict.endswith(s) for s in DONE_VERDICT_SUFFIXES))
                  and (refused is None or revise_refusal_keeps_done(refused))):
                # a refused revision counts done only when the trace it was asked to revise
                # was already at a done verdict (18/12): a suffix match on the refusal
                # itself (`...:verify-approved`) is not a delivery
                g["status"] = "done"
                ramp["done"] += 1
                self._event("completed", key=key, rc=rc, verdict=verdict,
                            elapsed_s=elapsed)
            elif (verdict.startswith((VERIFY_RECOVERY_PREFIX, KERNEL_START_VERDICT))
                  and (trace := self.launch_record(entry.get("item") or {})) is not None
                  and (deferral := verify_deferral(trace, verdict))):
                # The verifier's call was refused for a reason that says RETRY (see
                # verify_deferral): wait on the same trace, as a deferral does -- the
                # recovery is not spent and the claim is never released. The launches
                # bound it (attempts-exhausted keeps the claim and names the trace).
                g["status"] = "deferred"
                g["verify_deferrals"] = g.get("verify_deferrals", 0) + 1
                g["resume_from"] = str(trace)
                wait = min(self.args.backoff_s * g["verify_deferrals"],
                           self.args.backoff_max_s)
                refunded = (deferral.startswith(ENGINE_UNREACHABLE_VERDICT)
                            and g.get("engine_refunds", 0) < ENGINE_REFUND_MAX)
                if refunded:
                    g["engine_refunds"] = g.get("engine_refunds", 0) + 1
                    g["attempts"] = max(0, g.get("attempts", 0) - 1)
                    wait = self.args.backoff_s
                # the clock is the helper's second argument since #1996 (a wall waits to its
                # announced reset): without it the first refused verifier raised in _reap,
                # before _save_state() (review ai-01, 29/11)
                wall_wait = provider_wall_wait(deferral, self.clock())
                if wall_wait is not None:
                    wait = max(wait, wall_wait)
                g["not_before"] = self.clock() + wait
                ramp["deferred"] += 1
                self._event("verify-deferred", key=key, rc=rc, verdict=verdict,
                            deferral=deferral[:200], trace=str(trace),
                            deferrals=g["verify_deferrals"], retry_in_s=wait,
                            **({"refunded": True, "engine_refunds": g["engine_refunds"]}
                               if refunded else {}))
            elif (verdict.startswith(VERIFY_RECOVERY_PREFIX)
                  and g.get("verify_recoveries", 0) < getattr(self.args,
                                                              "verify_recoveries", 0)
                  # the record THIS launch wrote: a resumed item writes next to the trace
                  # it names, never in the grain's own run dir (run_trace)
                  and (trace := self.launch_record(entry.get("item") or {})) is not None):
                # Deferred, not failed: the tree stays (the driver reuses it or re-creates
                # it at the trace's head) and the ramp is not blocked by a crash that
                # judged nothing. A second verify-error on the same grain fails as before.
                g["status"] = "deferred"
                g["verify_recoveries"] = g.get("verify_recoveries", 0) + 1
                g["resume_from"] = str(trace)
                wait = self.args.backoff_s
                g["not_before"] = self.clock() + wait
                ramp["deferred"] += 1
                self._event("verify-recovery", key=key, rc=rc, verdict=verdict,
                            trace=str(trace), recovery=g["verify_recoveries"],
                            retry_in_s=wait)
            elif (verdict.startswith(PLAN_RECOVERY_VERDICT)
                  and g.get("plan_recoveries", 0) < getattr(self.args,
                                                            "plan_recoveries", 0)):
                # Deferred, not failed: no release of the claim, and no trace to resume
                # (nothing was built). The relaunch is a fresh build that plans again.
                g["status"] = "deferred"
                g["plan_recoveries"] = g.get("plan_recoveries", 0) + 1
                wait = self.args.backoff_s
                g["not_before"] = self.clock() + wait
                ramp["deferred"] += 1
                self._event("plan-recovery", key=key, rc=rc, verdict=verdict,
                            recovery=g["plan_recoveries"], retry_in_s=wait)
            elif (verdict.startswith(DELIVERY_REFUSED_VERDICTS)
                  and g.get("delivery_recoveries", 0) < getattr(self.args,
                                                                "delivery_recoveries", 0)
                  and (trace := self.approved_undelivered_trace(
                      entry.get("item"), verdict)) is not None):
                # Deferred, not failed: the claim stays, and the relaunch delivers the
                # approved build as it is on disk (stage-5-only, on this run's record). A
                # refusal that outlives the recoveries fails the grain; the claim still
                # stays (_release_claim).
                g["status"] = "deferred"
                g["delivery_recoveries"] = g.get("delivery_recoveries", 0) + 1
                g["deliver_from"] = str(trace)
                wait = max(self.args.backoff_s, github_reset_wait(
                    verdict.removeprefix("late-claim-refused:"), self.clock()) or 0.0)
                g["not_before"] = self.clock() + wait
                ramp["deferred"] += 1
                self._event("delivery-recovery", key=key, rc=rc, verdict=verdict,
                            trace=str(trace), recovery=g["delivery_recoveries"],
                            retry_in_s=wait)
            else:
                g["status"] = "failed"
                g["ramp_failed_ts"] = now
                cls = failure_class(verdict)
                counter = FAILURE_COUNTERS[cls]
                ramp[counter] = ramp.get(counter, 0) + 1
                handover = self._note_needs_operator(key, entry.get("item"), verdict)
                if refused:
                    handover["prior_verdict"] = refused.get("verdict")
                self._event("failed", key=key, rc=rc, verdict=verdict,
                            elapsed_s=elapsed, failure_class=cls, **handover)
                self._release_claim(key, entry.get("item"), verdict)
            if g["status"] in ("done", "failed"):
                self._release_worktree(key, entry.get("item"))
            del self.active[key]
            self._seat_release(key)

    # ---------------------------------------------------------------- the seat's slots
    def _seat_release(self, key: str) -> None:
        """Give the seat's slot back when the grain's process ends.

        Whatever the outcome (done, failed, deferred): the slot is the seat's room for
        a PROCESS, not for a grain. A deferred grain holds no slot while it waits."""
        path = self._seat_slots.pop(key, None)
        if path is not None and self.seat is not None:
            self.seat.release(path)

    def _seat_bind(self, key: str, slot: Path) -> None:
        """Hand the slot to the driver just launched (ms#1992 review, 29/11).

        The slot then lives as long as the DRIVER: a scheduler that exits at its
        `--timeout-s` deadline, or is killed, while the driver runs leaves the slot held,
        and the scheduler relaunched on top of it cannot launch past the seat's cap. A
        launch without a pid (a detached launch that never reported one) keeps the slot
        on the scheduler; it reaps at once and gives the slot back."""
        g = self.state["grains"][key]
        pid = g.get("pid")
        if self.seat is None or not isinstance(pid, int) or isinstance(pid, bool):
            return
        if not self.seat.bind(slot, pid, created=g.get("driver_create_time")):
            self._event("seat-bind-failed", key=key, pid=pid, slot=str(slot))

    def _seat_full(self, now: float) -> None:
        """The seat is full: named at most once per SEAT_FULL_EVENT_S, with the holders."""
        last = self._seat_full_ts
        if last is not None and (now - last) < SEAT_FULL_EVENT_S:
            return
        self._seat_full_ts = now
        holders = self.seat.held() if self.seat is not None else []
        self._event("seat-full", cap=(self.seat.cap if self.seat is not None else 0),
                    holders=holders, active=len(self.active))

    def resumable_trace(self, key: str, item: dict | None, verdict: str) -> Path | None:
        """The trace a FIRST content failure left, when its grain can be resumed on it.

        None (the claim is released, as before) for anything else: a non-content verdict,
        a run that left no record, a record that does not parse or carries no
        `built_notebook` (nothing was paid for), or a launch that was itself a resume —
        a second content failure on the same draft is terminal.

        One resume is not a second chance: a launch resumed ONLY because its verifier was
        refused for a reason that says retry, or its kernel start held for the host's
        memory (`verify_deferrals`, no `verify_recoveries`).
        That refusal names the transport or the provider, never the draft, so the first
        verdict on the draft is still to come; releasing on it would hold the issue 3 days
        for a draft judged once (review ai-01, 29/11 — deferrals outnumber crashes). A
        verifier CRASH stays a resume (26/11): an empty answer can come from the draft."""
        if getattr(self.args, "release_on_first_content_failure", False):
            return None
        if failure_class(verdict) != "content" or not item:
            return None
        if item.get("revise_from") or item.get("verify_from"):
            return None
        g = (self.state.get("grains") or {}).get(key, {})
        if g.get("resume_from") and not (g.get("verify_deferrals")
                                         and not g.get("verify_recoveries")):
            return None
        trace = self.run_trace(item)
        if trace is None:
            return None
        try:
            rec = json.loads(trace.read_text(encoding="utf-8", errors="replace"))
        except Exception:
            return None
        return trace if isinstance(rec, dict) and rec.get("built_notebook") else None

    def approved_undelivered_trace(self, item: dict | None, verdict: str) -> Path | None:
        """THIS launch's record when stage 5 refused to deliver a build the verifier
        approved: what the stage-5-only resume (--verify-from) delivers.

        None for any other verdict, a missing or unreadable record, a record another round
        left (its verdict differs from the reaped one), or a record without the approval
        (the driver's own stage-5-only test: `last_content_verdict` verify-approved AND
        the verifier's verdict approve). Never raises."""
        v = (verdict or "").strip()
        if not item or not v.startswith(DELIVERY_REFUSED_VERDICTS):
            return None
        try:
            path = self.launch_record(item)
            if path is None:
                return None
            rec = json.loads(path.read_text(encoding="utf-8", errors="replace"))
        except Exception:
            return None
        if not isinstance(rec, dict) or str(rec.get("verdict") or "").strip() != v:
            return None
        verify = rec.get("verify")
        approved = (rec.get("last_content_verdict") == "verify-approved"
                    and isinstance(verify, dict) and verify.get("verdict") == "approve")
        return path if approved else None

    def _kept_launch_record(self, kept: str) -> tuple[dict, str] | None:
        """The record a `kept_as` link names, following the chain of refused launches to
        the first record that is not one (review c0377, point 1).

        `kept_as` is what occupied the launch record's own name before the driver renamed
        it aside: on the SECOND relaunch of the same queue line that file is the record of
        the previous REFUSED launch, which names the real trace in its own
        `revised_from.kept_as`. A record that is itself a `refused-*` launch is never
        accepted as the prior. The chain is bounded (KEPT_AS_CHAIN_MAX links) and
        cycle-safe; a link that is missing, unreadable, not an object, or a loop answers
        None -- unknown is never approved and never counts a grain done. Never raises."""
        path, seen = kept, set()
        for _ in range(KEPT_AS_CHAIN_MAX):
            if not (isinstance(path, str) and path) or path in seen:
                return None
            seen.add(path)
            try:
                p = Path(path)
                if not p.is_file():
                    return None
                rec = json.loads(p.read_text(encoding="utf-8", errors="replace"))
            except Exception:
                return None
            if not isinstance(rec, dict):
                return None
            if not str(rec.get("verdict") or "").startswith("refused-"):
                return rec, path
            nxt = rec.get("revised_from")
            path = nxt.get("kept_as") if isinstance(nxt, dict) else None
        return None

    def refused_revision(self, item: dict | None) -> dict:
        """What a `refused-revise-not-rejected:` launch recorded about the trace it was
        asked to revise (REVISE_NOT_REJECTED_PREFIX).

        {'verdict': that trace's top-level verdict as the driver read it at admission,
        'record': the path of its record -- renamed aside by the driver (`kept_as`), or the
        file the queue line names when the launch wrote elsewhere -- or None when no record
        of it can be read, 'approved': True when that record is an approved build with no
        PR}. `{}` when the launch left no readable record: unknown never counts the grain
        done. Never raises.

        The record is read through the `kept_as` CHAIN (review c0377, point 1): on the
        second relaunch of the same queue line, the file that line names holds the record
        of the previous REFUSED launch, and that launch names the real trace in its own
        `revised_from.kept_as` -- the chain is followed to the first non-`refused-*`
        record, and a link that cannot be followed answers no record at all."""
        out: dict = {}
        try:
            path = self.launch_record(item) if item else None
            if path is None:
                return {}
            rec = json.loads(path.read_text(encoding="utf-8", errors="replace"))
            revised = rec.get("revised_from") if isinstance(rec, dict) else None
            if not isinstance(revised, dict):
                return {}
            out["verdict"] = str(revised.get("verdict") or "")
            explicit = item.get("revise_from") or item.get("verify_from")
            kept = revised.get("kept_as") or (
                explicit if explicit and Path(explicit) != path else None)
            if not (isinstance(kept, str) and kept):
                return out
            prior = self._kept_launch_record(kept)
            if prior is None:
                return out
            kept_rec, kept_path = prior
            verify, delivered = kept_rec.get("verify"), kept_rec.get("pr")
            out["record"] = kept_path
            # the driver's own stage-5-only test: the approval of the verifier, and no PR
            out["approved"] = (
                kept_rec.get("last_content_verdict") == "verify-approved"
                and isinstance(verify, dict) and verify.get("verdict") == "approve"
                and not (isinstance(delivered, dict) and delivered.get("number")))
        except Exception:
            return out
        return out

    def _note_needs_operator(self, key: str, item: dict | None, verdict: str) -> dict:
        """A failed grain whose OWN record hands the draft over to the operator keeps that
        hand-over on its grain: the contested claims, the majors that still stand, the
        operator-cells template and the ready queue line — the operator reads the state
        file, not the whole trace.

        Nothing when the record does not say it, or says it for ANOTHER verdict: a resumed
        driver that died early leaves the previous round's record in place, and a stale
        hand-over must never be cited. Never raises."""
        try:
            path = self.launch_record(item) if item else None
            if path is None:
                return {}
            rec = json.loads(path.read_text(encoding="utf-8", errors="replace"))
            if not isinstance(rec, dict) or rec.get("verdict") != verdict:
                return {}
            block = rec.get("needs_operator")
            if rec.get("state") != "needs-operator" or not isinstance(block, dict):
                return {}
            grain = (self.state.get("grains") or {}).get(key)
            if grain is not None:
                grain["needs_operator"] = block
            return {"state": "needs-operator", "needs_operator_cells": block.get("cells"),
                    "needs_operator_round": block.get("round")}
        except Exception:
            return {}

    def _release_claim(self, key: str, item: dict | None, verdict: str) -> None:
        """Release our [CLAIMED] on a failed grain's issue, when it is the last marker there.

        Never released: a foreign holder (late-claim refusals), our own [DELIVERED] or
        [RELEASED], an issue without markers, an issue another active grain of ours still
        builds (lot issues carry several notebooks), a launch the driver refused before
        any call (SEAT_REFUSAL_VERDICTS), an APPROVED build that stage 5 could not deliver
        Delivery refused on a build the content judged is named by
        DELIVERY_REFUSED_VERDICTS too (29/11), as is a relaunch refused on its held delivery
        branch (`refused-branch-held`: the first pass's commits, or its pushed PR, are the
        lane's own delivery), and an unreadable thread.


        Kept on a first content failure that left a resumable trace (26/11): the claim
        guard reads ANY [RELEASED] as a full close of the lane on the whole ISSUE and
        holds it `RELACHEE` 3 days for every lane, whatever its `paths:` clause — one
        failed path of a lot froze every path of that lot, the lane's own salvage
        included. A kept [CLAIMED] goes stale after the guard's 48 h; the owning lane
        resumes the grain in its next batch (--revise-from / --verify-from on the trace
        named in the grain's `resumable_trace`).

        An approved build that outlives its delivery recoveries is not resumed
        either: the grain fails, and `deliverable_trace` (not `resumable_trace`)
        names its record -- the operator's next batch delivers it with
        --verify-from on that trace. Nothing relaunches it alone; the event
        `claim-release-skipped:approved-build-undelivered` says it is waiting
        (30/11, review myia-web2:roo-extensions, point 4)."""
        a = self.args
        if self.claims is None or not item or not a.lane \
                or not item.get("claim", getattr(a, "claim", False)):
            return
        issue = int(item["issue"])
        if any(k != key and int((e.get("item") or {}).get("issue", -1)) == issue
               for k, e in self.active.items()):
            return self._event("claim-release-skipped", key=key, issue=issue,
                               reason="sibling-grain-active")
        if (verdict or "").strip().startswith(SEAT_REFUSAL_VERDICTS):
            # the launch was refused before any call: nothing judged the grain (see
            # SEAT_REFUSAL_VERDICTS). A kept claim goes stale after the guard's 48 h.
            return self._event("claim-release-skipped", key=key, issue=issue,
                               reason="seat-refusal", verdict=verdict)
        approved = self.approved_undelivered_trace(item, verdict)
        if approved is not None:
            # the build is approved and on disk: a [RELEASED] would freeze the notebook
            # 3 days, the lane's own delivery included. The grain names the record its
            # next batch delivers from (--verify-from).
            grain = (self.state.get("grains") or {}).get(key)
            if grain is not None:
                grain["deliverable_trace"] = str(approved)
            return self._event("claim-release-skipped", key=key, issue=issue,
                               reason="approved-build-undelivered", verdict=verdict,
                               trace=str(approved))
        if (verdict or "").strip().startswith(REVISE_NOT_REJECTED_PREFIX):
            # the revise was refused on a trace that was never rejected (18/12): when that
            # trace is an approved build with no PR, it is the same waiting delivery as
            # above -- a [RELEASED] would freeze the notebook 3 days. The grain names the
            # record the next batch delivers from; anything else releases as before.
            prior = self.refused_revision(item)
            if prior.get("record") and prior.get("approved"):
                grain = (self.state.get("grains") or {}).get(key)
                if grain is not None:
                    grain["deliverable_trace"] = prior["record"]
                return self._event("claim-release-skipped", key=key, issue=issue,
                                   reason="approved-build-undelivered", verdict=verdict,
                                   trace=prior["record"])
        if (verdict or "").strip().startswith("refused-branch-held"):
            # refused before any call too, and the grain's delivery sits on that branch
            # (kept commits, or a pushed PR to follow): a [RELEASED] would hand the issue
            # to another lane over it (ms#1912, merge of main 29/11).
            return self._event("claim-release-skipped", key=key, issue=issue,
                               reason="branch-held", verdict=verdict)
        trace = self.resumable_trace(key, item, verdict)
        if trace is not None:
            # the callee tolerates a key with no grain record (`.get(key, {})`); this write
            # must too -- a KeyError here aborts the release path (review ai-01, 26/11).
            # The trace is named in the event either way.
            grain = (self.state.get("grains") or {}).get(key)
            if grain is not None:
                grain["resumable_trace"] = str(trace)
            return self._event("claim-release-skipped", key=key, issue=issue,
                               reason="resumable-first-content-failure", trace=str(trace))
        try:
            last = self.claims.last_marker(issue)
        except Exception as exc:
            return self._event("claim-release-skipped", key=key, issue=issue,
                               reason="marker-unread", detail=str(exc)[:200])
        if last != ("CLAIMED", a.lane):
            return
        # release_cause() cites only the three content verdicts that name a cause
        # (verify-reject, gates-failed, built-execution-failed); any other is empty.
        try:
            rec_path = self.launch_record(item)
            cause = (release_cause(json.loads(rec_path.read_text(
                encoding="utf-8", errors="replace")), verdict) if rec_path else "")
        except Exception:
            cause = ""
        note = release_note(verdict, cause)
        rc, out = self.claims.release(issue, a.lane, item["notebook"], note)
        self._event("claim-released" if rc == 0 else "claim-release-failed", key=key,
                    issue=issue, rc=rc, cause=cause, detail=(out or "").strip()[-300:])

    def _release_worktree(self, key: str, item: dict | None) -> None:
        """Remove a terminal grain's worktree once nothing in it is unique.

        Each grain checks out the whole target repo (CoursIA: 1.6 GB, 17,700 files),
        and nothing removed it: on 20-21/11 the conveyor's worktrees grew D: by
        ~5 GB/h, and the disk had already filled once. Keeping the tree buys nothing.
        The run's artifacts live in its out-dir. A relaunch reuses a tree only when
        its HEAD is exactly origin/main, which no longer holds once main has moved,
        so prepare_worktree rebuilds it anyway.

        Removed only when the tree is clean AND its HEAD is on a remote-tracking ref
        (a pushed PR branch, or the origin/main it was cut from). Dirty files and
        unpushed commits stay, and a `worktree-kept` event names the reason.
        `git worktree remove` is never forced: git also refuses locked trees and
        untracked files on its own."""
        if getattr(self.args, "keep_worktrees", False) or not item:
            return
        try:
            wt = Path(self.args.worktree_root) / f"wt-{grain_slug(item)}"
        except Exception:
            return
        if not wt.exists():
            return

        def kept(reason: str, detail: str = "") -> None:
            self._event("worktree-kept", key=key, worktree=str(wt), reason=reason,
                        detail=detail.strip()[:300])

        # A timed-out removal can leave a folder without .git. Git would otherwise
        # walk up to the parent repository and report its status instead.
        if not (wt / ".git").exists():
            return kept("not-a-worktree")

        rc, out = self.git(["git", "-C", str(wt), "status", "--porcelain"])
        if rc != 0:
            return kept("status-failed", out)
        if out.strip():
            return kept("dirty", out)
        rc, out = self.git(["git", "-C", str(wt), "for-each-ref", "--contains", "HEAD",
                            "--format=%(refname)", "refs/remotes"])
        if rc != 0:
            return kept("ref-check-failed", out)
        if not out.strip():
            return kept("head-on-no-remote-ref",
                        "HEAD is on no remote-tracking ref: an unpushed commit?")
        rc, out = self.git(["git", "-C", str(self.args.repo), "worktree", "remove", str(wt)])
        if rc != 0:
            return kept("remove-failed", out)
        self._event("worktree-released", key=key, worktree=str(wt))

    def _relache_override_probe(self, now: float) -> None:
        """A deferred-RELACHEE grain is re-offered as soon as a newer marker lifts
        the release, instead of sleeping the guard's whole three-day window.

        Measured 23/11 (CoursIA#28077/#28080/#28050/#28079): the coordinator posted
        four [OVERRIDE]s at 03:41Z to lift releases that were themselves the
        side-effect of a harness defect (ms#1859-squash regression, fixed at
        8e635548). The grains stayed deferred until 03:29Z + 3 days regardless,
        because CLAIM_RELEASED_WAIT_S re-reads the FULL window from the refusal
        (the guard exports only a rounded age, so the deferral plays safe). With
        every deferral sleeping three days, each retry reset its own not_before
        further out -- a self-perpetuating denial of service across every grain the
        coordinator had already re-armed.

        The probe reads the marker comments of each deferred-RELACHEE issue at
        most once every RELACHEE_PROBE_INTERVAL_S, over the SAME paginated
        reader as the claim release (`issue_comment_bodies`, bounded by
        CLAIM_READ_TIMEOUT_S): a thread longer than one page is read whole, and
        the marker is looked for on EVERY line of every comment (review
        ms#1875), never only on the comment's first line. At most
        RELACHEE_PROBE_MAX_READS threads per interval, round-robin, because the
        read is synchronous in tick(): a thread GitHub hangs on must not hold
        the tick nor the grains behind it.

        23/11 generalization (GO coordinator ai01-c0025-claudish-ovr5): reading only
        the LAST comment missed the OVERRIDE whenever the grain's own auto-published
        [RELEASED] (fired by the next failing attempt) buried it -- measured four
        OVERRIDE -> attempt -> RELEASED -> OVERRIDE round-trips in two hours on the
        Integrales grains. The probe now walks the WHOLE marker thread and lifts
        when the NEWEST qualification marker is an [OVERRIDE] that is more recent
        than every [RELEASED] after it. Best-effort: a gh failure leaves the
        three-day guard in place, exactly as before.

        24/11 alignment on the guard (`CoursIA scripts/coordination/
        tapis_attente.relachee`): RELACHEE holds while the thread's LAST marker is
        a [RELEASED] younger than three days, whatever the lane. The probe
        therefore lifts only when the newest marker is an [OVERRIDE] naming THIS
        lane (`[OVERRIDE] lane <machine:workspace>` grants the grain to its named
        beneficiary, #10223): a [RELEASED] last -- mine or a sibling's -- keeps
        the guard, and an [OVERRIDE] for another lane, or one naming none, is
        refused at the next launch, so lifting on it would burn an attempt and
        re-arm three more days. Every read is a pre-offer; the guard alone decides.

        24/11 bound: the same read dates the [RELEASED] the guard is holding on, so a
        grain that is NOT lifted gets its wait bounded to that release's own expiry
        (released_at + CLAIM_RELEASED_WAIT_S) instead of three days from the refusal.
        Measured 24/11 on CoursIA#28018: released 22/11 09:38Z, refused 24/11 22:50Z,
        deferred to 27/11 22:51Z -- for a guard that expires 25/11 09:39Z.
        """
        candidates = [(k, g) for k, g in self.state["grains"].items()
                      if g.get("status") == "deferred"
                      and g.get("last_verdict") == CLAIM_RELEASED_VERDICT
                      and (g.get("not_before") or 0) > now]
        if not candidates:
            return
        last_probe = self.state.get("relache_probe_ts") or 0
        if now - last_probe < RELACHEE_PROBE_INTERVAL_S:
            return
        self.state["relache_probe_ts"] = now
        if candidates:
            offset = int(self.state.get("relache_probe_offset") or 0) % len(candidates)
            ordered = candidates[offset:] + candidates[:offset]
            self.state["relache_probe_offset"] = offset + RELACHEE_PROBE_MAX_READS
        lane = self.args.lane or ""
        for key, g in ordered[:RELACHEE_PROBE_MAX_READS]:
            item = self.items_by_key.get(key) or {}
            issue = item.get("issue")
            if not issue:
                continue
            try:
                timeline = issue_comment_timeline(issue)
            except Exception as exc:
                self._event("relache-probe-error", key=key, detail=str(exc)[:120])
                continue
            # The thread is chronological; the last marker decides. Lift only when
            # that newest marker is an OVERRIDE naming this lane (a RELEASED last
            # means the release is still the operative event -- keep the guard).
            newest = relache_lift(relache_markers([body for _, body in timeline]), lane)
            if newest:
                g["not_before"] = now
                self._event("relache-override-lifted", key=key, issue=issue,
                            marker=newest[:140])
                continue
            # No lift: the guard's window still runs, but from the RELEASE itself, not
            # from this lane's refusal of it. Only a FUTURE expiry is written back -- a
            # release already past the window does not explain the refusal, and the
            # bound must never be what makes a grain eligible.
            released = relache_release_epoch(timeline)
            if released is None:
                continue
            expiry = released + CLAIM_RELEASED_WAIT_S
            if now < expiry < (g.get("not_before") or 0):
                g["not_before"] = expiry
                self._event("relache-expiry-bounded", key=key, issue=issue,
                            released_at=datetime.fromtimestamp(
                                released, timezone.utc).isoformat(timespec="seconds"),
                            retry_in_s=round(expiry - now, 1),
                            retry_at=datetime.fromtimestamp(
                                expiry, timezone.utc).isoformat(timespec="seconds"))

    def _occupation_probe(self, now: float) -> None:
        """A grain parked on another lane's open PR is re-offered when that PR closes.

        The probe reads the STATE of the PRs the deferral named, and nothing else: it
        never decides the claim -- the guard alone decides, at the next launch. A PR that
        is still open keeps the grain parked; one that is closed (merged or abandoned)
        clears the park, refunds the launches the park burnt, and re-offers the grain.

        A read GitHub does not answer keeps the park: an unread state is not a closed PR.
        """
        parked = [(k, g) for k, g in self.state["grains"].items()
                  if g.get("status") == "deferred" and g.get("occupation_wait")
                  and g.get("occupation_prs")
                  and (g.get("not_before") or 0) <= now]   # the park's own interval
        if not parked:
            return
        last = self.state.get("occupation_probe_ts") or 0
        if now - last < IMPLICIT_OCCUPATION_PROBE_S:
            return
        self.state["occupation_probe_ts"] = now
        offset = int(self.state.get("occupation_probe_offset") or 0) % len(parked)
        ordered = parked[offset:] + parked[:offset]
        self.state["occupation_probe_offset"] = offset + IMPLICIT_OCCUPATION_MAX_READS
        for key, g in ordered[:IMPLICIT_OCCUPATION_MAX_READS]:
            states: dict[int, str] = {}
            unread = False
            for number in g.get("occupation_prs") or []:
                state = pull_request_state(number)
                if state is None:
                    unread = True
                    states[number] = "unknown"
                    break
                states[number] = state
            if unread or any(s != "closed" for s in states.values()):
                g["not_before"] = now + IMPLICIT_OCCUPATION_PROBE_S
                self._event("occupation-holds", key=key,
                            prs={f"#{n}": s for n, s in states.items()})
                continue
            g.update({"occupation_wait": False, "occupation_prs": [],
                      "not_before": now, "attempts": 0})
            g.pop("occupation_since", None)   # a later park starts its own clock
            self._event("occupation-cleared", key=key,
                        prs=[f"#{n}" for n in states], attempts=0)

    def _eligible(self, now: float) -> list[str]:
        out = []
        for key, g in self.state["grains"].items():
            if g.get("status") != "pending" and g.get("status") != "deferred":
                continue
            if g.get("occupation_wait"):
                continue    # parked on another lane's PR: only the probe re-offers it
            if g.get("status") == "deferred" and (g.get("not_before") or 0) > now:
                continue
            if g.get("attempts", 0) >= self.args.max_attempts:
                continue
            if self._gate_refusals_exhausted(g):
                continue
            out.append(key)
        return out

    def _gate_refusals_exhausted(self, g: dict) -> bool:
        cap = int(getattr(self.args, "max_gate_refusals", 0) or 0)
        return cap > 0 and g.get("gate_refusals", 0) >= cap

    def _main_notebooks(self) -> dict[str, list[str]] | None:
        """{file name: [paths]} of the notebooks on origin/main, listed once per commit.

        None = unmeasured (git failed or timed out, no such ref)."""
        repo = str(self.args.repo)
        rc, out = self.git(["git", "-C", repo, "rev-parse", "--verify", "origin/main"],
                           timeout=MAIN_TREE_TIMEOUT_S)
        sha = out.strip()
        if rc != 0 or not re.fullmatch(r"[0-9a-f]{40,64}", sha):
            return None
        if self._main_tree and self._main_tree[0] == sha:
            return self._main_tree[1]
        # -z: no quoting of the accented paths; the listing of the commit just read, not of
        # a ref a concurrent fetch may have moved in between
        rc, out = self.git(["git", "-C", repo, "ls-tree", "-r", "-z", "--name-only", sha],
                           timeout=MAIN_TREE_TIMEOUT_S)
        if rc != 0:
            return None
        names: dict[str, list[str]] = {}
        for path in out.split("\0"):
            if path.endswith(".ipynb"):
                names.setdefault(path.rsplit("/", 1)[-1], []).append(path)
        self._main_tree = (sha, names)
        return names

    def _superseded_by(self, item: dict, g: dict) -> dict | None:
        """What already delivers this creation on origin/main, or None to launch."""
        if item.get("revise_from") or item.get("verify_from"):
            return None                 # a resume, whatever the scheduler's --source-nb says
        if not (item.get("from_spec") or item.get("source_nb", self.args.source_nb)):
            return None                 # a correction needs its target there
        if g.get("resume_from") or g.get("deliver_from"):
            return None                 # a build of ours waits on disk: its resume decides
        names = self._main_notebooks()
        if names is None:
            return None
        target = item["notebook"].replace("\\", "/")
        found = names.get(target.rsplit("/", 1)[-1], [])
        if target in found:
            return {"where": "same-path", "paths": [target]}
        if found and not item.get("create_anyway"):
            return {"where": "moved", "paths": found[:5]}
        return None

    def _launch(self, key: str, item: dict, cmd: list[str], now: float) -> None:
        proc = self.spawn(cmd)
        g = self.state["grains"][key]
        g.update({"status": "running", "attempts": g.get("attempts", 0) + 1,
                  "started": utcnow(), "pid": getattr(proc, "pid", None),
                  "not_before": None,
                  # what a restarted scheduler needs to adopt this driver
                  "driver_log": getattr(proc, "_nb_driver_log", None),
                  "driver_log_offset": getattr(proc, "_nb_log_offset", None),
                  # detached drivers only: their exact create time, a stronger
                  # identity than the launch window when a restarted scheduler adopts
                  "driver_create_time": getattr(proc, "_create_time", None) or None,
                  "detached": isinstance(proc, (AdoptedDriver, LostLaunch))})
        g.pop("adopted", None)
        self.active[key] = {"proc": proc, "item": item,
                            "pid": getattr(proc, "pid", None), "started": now}
        self.session_launches += 1
        self._event("launched", key=key, pid=g["pid"], attempt=g["attempts"],
                    gate_mode=self.args.gate_mode, cmd=cmd)

    def tick(self) -> dict:
        now = self.clock()
        # A deferred grain that exhausted its launches must become terminal,
        # otherwise it keeps the scheduler alive forever while never being
        # eligible again.
        for key, g in self.state["grains"].items():
            if (g.get("status") == "deferred" and g.get("attempts", 0) >= self.args.max_attempts
                    and not g.get("occupation_wait")):
                g["status"] = "failed"
                g["finished"] = utcnow()
                # a grain waiting on its own trace keeps it named -- a verifier that judged
                # nothing, refused for a reason that says retry or recovering from a crash
                # (both set resume_from): the claim is kept, the owning lane resumes it
                if g.get("resume_from"):
                    g["resumable_trace"] = g["resume_from"]
                self._event("attempts-exhausted", key=key,
                            attempts=g["attempts"], last_verdict=g.get("last_verdict"),
                            **({"trace": g["resume_from"]} if g.get("resume_from") else {}))
                self.state["ramp"]["deferred"] = max(
                    self.state["ramp"]["deferred"] - 1, 0)
            elif (g.get("status") == "deferred" and not g.get("occupation_wait")
                    and self._gate_refusals_exhausted(g)):
                g["status"] = "failed"
                g["finished"] = utcnow()
                self._event("gate-refusals-exhausted", key=key,
                            gate_refusals=g["gate_refusals"], attempts=g.get("attempts", 0),
                            last_verdict=g.get("last_verdict"))
                self.state["ramp"]["deferred"] = max(
                    self.state["ramp"]["deferred"] - 1, 0)
        # The relay's role is sampled while a grain runs (28/11): a refusal met while
        # the relay was not nominal is the LOCAL provider's, not a provider wall.
        if self.active:
            self._relay_sample(now)
        self._reap(now)
        gate = self.gate()
        self.state["last_gate"] = gate
        self._observe_gate(gate, now)
        self._relache_override_probe(now)
        self._occupation_probe(now)

        pending = self._eligible(now)
        held = None
        held_extra: dict = {}
        launched = 0
        stop = Path(self.args.stop_file)
        stop_now = stop.is_file()
        if stop_now and not self._stop_announced:
            self._event("stop-file", action="holding-new-launches",
                        running=len(self.active))
            self._stop_announced = True
        if not stop_now:
            self._stop_announced = False

        if stop_now:
            held = "stop-file"
        else:
            # Promotion is evaluated BEFORE the launch loop: otherwise the last
            # pending grain is consumed at the old step and the promotion is
            # deferred one full poll cycle for no reason.
            self._maybe_promote(len(pending), now)
            if gate.get("verdict") not in GATE_START_VERDICTS:
                held = f"gate-{gate.get('verdict')}"
            elif self.args.max_launch and self.session_launches >= self.args.max_launch:
                held = "session-max-launch"
            else:
                # The ramp target bounds TOTAL engine requests. max(len(active), gate.running)
                # is deliberately conservative: a just-launched driver whose model call has
                # not started yet is counted through len(active), a model call already visible
                # to /metrics through gate.running.
                floor = max(len(self.active), int(gate.get("running") or 0))
                budget = self.state["ramp"]["max_active"] - floor
                limit = "capacity-target"
                # 22/12: on a host whose memory verdict is ORANGE a few light grains still
                # fit, a full conveyor does not. The gate says which level the host is at;
                # only the scheduler knows how many grains are in flight.
                orange = self._orange_limit(gate)
                if orange is not None and orange - len(self.active) < budget:
                    budget, limit = orange - len(self.active), "host-memory-orange"
                gap = float(getattr(self.args, "launch_gap_s", 0) or 0)
                # Same-issue grains are NOT serialized here: only their claim
                # reservation races, and the driver serializes that window itself
                # (issue_claim_lock). Holding a whole lot to one grain in flight would
                # starve the conveyor -- its remaining lots carry 3-9 notebooks each.
                for key in pending:
                    if budget <= 0:
                        held = held or limit
                        break
                    item = self.items_by_key[key]
                    if orange is not None and item.get("heavy_build") \
                            and len(self.active) >= self.args.orange_max_active:
                        held = "host-memory-orange"
                        break
                    # #506 palier 1 — launch in canon, not in cohorts. Every launch
                    # in one tick makes a homogeneous cohort whose conversations all
                    # grow together (the funnel). With a gap, at most one grain starts
                    # per gap, so the grains in flight sit at different stages. The
                    # timestamp is persisted: a restarted scheduler keeps the spacing.
                    if gap > 0:
                        last = self.state.get("last_launch_ts")
                        wait = (last + gap - self.clock()) if last is not None else 0.0
                        if wait > 0:
                            held = "launch-gap"
                            held_extra["next_launch_in_s"] = round(wait, 1)
                            break
                    grain = self.state["grains"][key]
                    by = self._superseded_by(item, grain)
                    if by:
                        self._event(SUPERSEDED_STATUS, key=key, dry_run=self.args.dry_run, **by)
                        if not self.args.dry_run:
                            grain.update({
                                "status": SUPERSEDED_STATUS, "finished": utcnow(),
                                "superseded_by": by,
                                "last_verdict": f"{SUPERSEDED_STATUS}:{by['where']}:"
                                                f"{by['paths'][0]}"})
                            if grain.get("attempts", 0) > 0 or grain.get("launched_before"):
                                # launched, deferred, and delivered elsewhere meanwhile: the
                                # claim of that launch and its tree end with the grain (a
                                # re-added grain counts its launches afresh, hence the mark)
                                self._release_claim(key, item, grain["last_verdict"])
                                self._release_worktree(key, item)
                        continue
                    # The seat's semaphore (28/11): a slot is taken BEFORE the launch,
                    # and a seat that is full waits this tick (nothing is launched, the
                    # grain's state is untouched).
                    slot = None
                    if self.seat is not None and not self.args.dry_run:
                        slot = self.seat.acquire(key)
                        if slot is None:
                            held = held or "seat-full"
                            self._seat_full(now)
                            break
                    cmd = self.driver_command(
                        item, resume_from=self.state["grains"][key].get("resume_from"),
                        deliver_from=self.state["grains"][key].get("deliver_from"))
                    self.state["last_launch_ts"] = self.clock()
                    if self.args.dry_run:
                        self._event("dry-launch", key=key, cmd=cmd)
                        budget -= 1
                        continue
                    self._launch(key, item, cmd, self.clock())
                    if slot is not None:
                        self._seat_slots[key] = slot
                        self._seat_bind(key, slot)
                    launched += 1
                    budget -= 1
                    if orange is not None and item.get("heavy_build"):
                        budget = min(budget, self.args.orange_max_active - len(self.active))
                        limit = "host-memory-orange"
        if held:
            self._event("held", reason=held, pending=len(pending),
                        active=len(self.active), gate=gate.get("verdict"), **held_extra)
        self._save_state()
        return {"gate": gate.get("verdict"), "launched": launched,
                "active": len(self.active), "held": held,
                "max_active": self.state["ramp"]["max_active"]}

    def _orange_limit(self, gate: dict) -> int | None:
        """Grains in flight allowed on a host whose memory verdict is ORANGE; None = no limit
        (another verdict, or none asked for).

        Two steps (rule of the seat's Maintenance lane, 23/12): --orange-max-active, and
        --orange-roomy-active while the gate reports at least --orange-roomy-gb available. When
        the extra grains leave less than --orange-stop-gb, nothing starts before the host is
        back at --orange-roomy-gb. A gate that gives no figure is read as below every floor.
        A running grain marked heavy_build keeps the seat at the low step."""
        low = int(getattr(self.args, "orange_max_active", 0) or 0)
        if not low or gate.get("host_memory") != "ORANGE":
            self.state.pop("orange_stopped", None)
            return None
        roomy = int(getattr(self.args, "orange_roomy_active", 0) or 0)
        if roomy <= low:
            return low
        available = gate.get("host_available_gb")
        if available is not None and available >= self.args.orange_roomy_gb:
            self.state.pop("orange_stopped", None)
            heavy = any((e.get("item") or {}).get("heavy_build") for e in self.active.values())
            return low if heavy else roomy
        if len(self.active) > low and (available is None or available < self.args.orange_stop_gb):
            if not self.state.get("orange_stopped"):
                self._event("orange-stopped", available_gb=available, active=len(self.active))
            self.state["orange_stopped"] = True
        return 0 if self.state.get("orange_stopped") else low

    def unfinished(self) -> bool:
        now = self.clock()
        return bool(self.active) or any(
            g.get("status") in ("pending", "running", "deferred")
            and not (g.get("status") == "deferred"
                     and ((g.get("not_before") or 0) > now + self.args.max_future_s
                          or (g.get("occupation_wait")
                              and (g.get("occupation_since") or 0)
                              <= now - self.args.max_future_s)))
            for g in self.state["grains"].values())

    def run(self) -> int:
        self._reconcile_previous_runs()
        deadline = self.clock() + self.args.timeout_s if self.args.timeout_s else None
        while True:
            refresh_gh_env(getattr(self.args, "repo", ""))
            summary = self.tick()
            if self.args.once:
                return 0
            if deadline and self.clock() >= deadline:
                self._event("timeout", active=len(self.active))
                return 0
            if not self.args.watch and not self.unfinished():
                # A grain still parked on another lane's open PR is finished FOR NOW:
                # the batch drains, names it, and the next batch picks it up from the
                # queue (its state travels in queue.jsonl + state.json).
                parked = {k: [f"#{n}" for n in g.get("occupation_prs") or []]
                          for k, g in self.state["grains"].items()
                          if g.get("occupation_wait")}
                self._event("drained", done=sum(g.get("status") == "done"
                                                for g in self.state["grains"].values()),
                            failed=sum(g.get("status") == "failed"
                                       for g in self.state["grains"].values()),
                            superseded=sum(g.get("status") == SUPERSEDED_STATUS
                                           for g in self.state["grains"].values()),
                            parked=parked, ramp=self.state["ramp"])
                return 0
            if self.args.watch:
                # finding 3 (--watch never reloaded the queue): re-read the file each
                # poll and merge on digest change, so grains APPENDED after the queue
                # drained are picked up without a scheduler restart. merge_queue keeps
                # history (running grains untouched, missing -> withdrawn, re-added ->
                # requeued). A parse/read error keeps the last good queue (fail-safe:
                # never wipe state on a half-written file).
                try:
                    items, digest = load_queue(Path(self.args.queue))
                    if digest != self.state.get("queue_sha256"):
                        self.merge_queue(items, digest)
                        self._event("queue-reloaded", digest=digest[:12],
                                    grains=len(items))
                except Exception as exc:
                    self._event("queue-reload-error", error=str(exc)[:200])
            self.sleep(self.args.poll_s)


class FakeProc:
    """Test double for a driver subprocess: completes after `done_after` polls."""

    def __init__(self, verdict="built-executed-ok", rc=0, done_after=1):
        self.verdict = verdict
        self.rc = rc
        self.pid = 4242
        self.done_after = done_after
        self._polls = 0

    def poll(self):
        self._polls += 1
        return self.rc if self._polls > self.done_after else None

    def communicate(self, timeout=None):
        return json.dumps({"issue": 0, "verdict": self.verdict}), ""


def parse_args(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--queue", required=True, type=Path)
    ap.add_argument("--state-dir", required=True, type=Path)
    ap.add_argument("--driver", type=Path,
                    default=HERE / "nb_coder_driver.py")
    ap.add_argument("--gate", type=Path,
                    default=Path(os.environ["NBCODER_GATE"]) if os.environ.get("NBCODER_GATE")
                    else HERE.parent / "swift_capacity_gate.py",
                    help="capacity-gate probe script (default: $NBCODER_GATE if set, "
                         "else the sibling swift_capacity_gate.py)")
    ap.add_argument("--repo", required=True,
                    help="CoursIA checkout (passed through to the driver)")
    ap.add_argument("--lane", default=os.environ.get("NBCODER_LANE", ""),
                    help="claim lane id, e.g. myia-ai-01:nb-coder")
    ap.add_argument("--claim", action="store_true")
    ap.add_argument("--claim-late", action="store_true",
                    help="default claim_late for every grain: the driver posts [CLAIMED] "
                         "only once the verifier approved, right before stage 5 (CoursIA "
                         "auto-pick rule 21/11). Needs --claim and --max-stage 5")
    ap.add_argument("--release-on-first-content-failure", action="store_true",
                    help="also release our [CLAIMED] on the FIRST content failure of a "
                         "grain that left a resumable trace (the behavior before 26/11). "
                         "Default keeps it: the claim guard reads any [RELEASED] as a "
                         "close of the whole issue (RELACHEE 3 days for every lane)")
    ap.add_argument("--agent", default="notebook-coder")
    ap.add_argument("--conventions", default="")
    ap.add_argument("--intention", default="volet vllm du harnais nb-coder (passe planifiee)")
    ap.add_argument("--max-stage", type=int, choices=[0, 1, 2, 3, 4, 5], default=2)
    ap.add_argument("--write-mode", choices=["json", "mcp"], default="json")
    ap.add_argument("--exec-mode", choices=["auto", "all", "plan"], default="auto")
    ap.add_argument("--kernel-override", default=None)
    ap.add_argument("--source-nb", default=None,
                    help="default --source-nb (creation mode) for queue items without one")
    ap.add_argument("--verifier-agent", default="critic")
    # per-step model selection (#4831): scheduler-level defaults, overridable PER GRAIN in
    # the queue (item keys coder_model/verifier_model/spec_model/spec_mode). The
    # difficulty->model mapping is documented in the harness README, never hardcoded.
    ap.add_argument("--coder-model", default=os.environ.get("NBCODER_CODER_MODEL"))
    ap.add_argument("--verifier-model", default=os.environ.get("NBCODER_VERIFIER_MODEL"))
    ap.add_argument("--spec-model", default=os.environ.get("NBCODER_SPEC_MODEL"))
    ap.add_argument("--spec-mode", choices=["skip", "run"],
                    default=os.environ.get("NBCODER_SPEC_MODE", "skip"))
    ap.add_argument("--timeout", type=int, default=1500)
    ap.add_argument("--max-tokens", type=int, default=16384)
    ap.add_argument("--repair-rounds", type=int, default=2,
                    help="model repair rounds on real kernel errors (driver flag, 0=off)")
    ap.add_argument("--revise-rounds", type=int, default=2,
                    help="constructive-review rounds after a verify-reject with findings "
                         "(driver flag, 0=off)")
    ap.add_argument("--revise-max-tokens", type=int, default=None,
                    help="token cap of ONE revision answer (driver flag). Unset = the flag "
                         "is omitted and the driver's own default applies; 0 restores the "
                         "build cap. A queue line may override it with revise_max_tokens")
    ap.add_argument("--revise-drain", type=int, default=None,
                    help="after a parsed revision answer, ask again the findings it "
                         "named nowhere, up to this many answers in the same round "
                         "(driver flag). Unset = the flag is omitted and the driver's "
                         "own default applies; 0 disables. A queue line may override "
                         "it with revise_drain")
    ap.add_argument("--gate-mode", choices=["warn", "block", "off"], default="block",
                    help="capacity gate only (gate_call -> swift_capacity_gate.py): warn = probe "
                         "and record, never refuse; block = refuse the launch on a "
                         "non-zero verdict (deferred-by-capacity-gate); off = no "
                         "probe. Does NOT disarm the structural stage-3 gates "
                         "(execution, conformance, verifier), which have no switch")
    ap.add_argument("--max-active", type=int, default=0,
                    help="fixed total-request target (or use --ramp)")
    ap.add_argument("--ramp", type=lambda s: [int(x) for x in s.split(",")],
                    help="measured ramp, e.g. 2,3,4")
    ap.add_argument("--ramp-min-done", type=int, default=3,
                    help="served runs required before promotion: clean completions + "
                         "content failures (a judged notebook that did not pass)")
    ap.add_argument("--ramp-green-s", type=float, default=600,
                    help="cumulative green time required before promotion")
    ap.add_argument("--ramp-max-failures", type=int, default=0)
    ap.add_argument("--ramp-demote", action="store_true",
                    help="step DOWN one ramp level on a red gate (in-flight grains continue)")
    ap.add_argument("--poll-s", type=float, default=30.0)
    ap.add_argument("--backoff-s", type=float, default=60.0)
    ap.add_argument("--backoff-max-s", type=float, default=900.0)
    ap.add_argument("--max-attempts", type=int, default=6)
    ap.add_argument("--max-gate-refusals", type=int, default=24,
                    help="pre-work capacity refusals (bare deferred-by-capacity-gate: the "
                         "driver's own probe read a non-green gate before any model call) a "
                         "grain may meet before it fails; those launches are refunded and do "
                         "not count against --max-attempts (0 = unbounded)")
    ap.add_argument("--verify-recoveries", type=int, default=1,
                    help="times a grain whose verifier crashed (verdict verify-error) is "
                         "relaunched with --verify-from on its own trace, reusing the "
                         "build already paid for (0 = fail it, the old behavior)")
    ap.add_argument("--plan-recoveries", type=int, default=1,
                    help="times a grain whose creation plan stayed unaddressable (verdict "
                         "stage1-unaddressable-creation-plan) is relaunched afresh instead "
                         "of failed and released (0 = fail it, the old behavior)")
    ap.add_argument("--delivery-recoveries", type=int, default=2,
                    help="times a grain whose APPROVED build stage 5 could not deliver "
                         "(pr-push-failed, pr-create-failed, ...) is relaunched stage-5-only "
                         "with --verify-from on its own record (0 = fail it at once; the "
                         "claim is kept either way)")
    ap.add_argument("--max-launch", type=int, default=0,
                    help="cap launches in THIS scheduler run (0 = unlimited)")
    ap.add_argument("--launch-gap-s", type=float, default=0.0,
                    help="minimum seconds between two grain launches, so grains in flight "
                         "sit at different stages instead of one cohort (#506 palier 1; "
                         "0 = every free slot is filled in the same tick, the old behavior)")
    ap.add_argument("--orange-max-active", type=int, default=0,
                    help="grains in flight while the gate reports host_memory=ORANGE "
                         "(0 = no such limit). Only useful with a gate that stays green in "
                         "ORANGE (SWIFT_GATE_ORANGE_STARTS=1); by default ORANGE is yellow "
                         "and nothing starts")
    ap.add_argument("--orange-roomy-active", type=int, default=0,
                    help="in ORANGE, grains in flight while the gate reports at least "
                         "--orange-roomy-gb of available memory (host_available_gb); above "
                         "--orange-max-active or without effect (0 = off)")
    ap.add_argument("--orange-roomy-gb", type=float, default=25.0,
                    help="available memory, in GB, from which --orange-roomy-active applies")
    ap.add_argument("--orange-stop-gb", type=float, default=22.0,
                    help="with more than --orange-max-active grains in flight, less available "
                         "memory than this stops every launch until --orange-roomy-gb is back")
    ap.add_argument("--max-future-s", type=float, default=86400.0,
                    help="a deferred grain further than this still counts as unfinished")
    ap.add_argument("--timeout-s", type=float, default=0,
                    help="wall-clock budget for the scheduler itself (0 = none)")
    ap.add_argument("--out-root", default=None,
                    help="driver run roots (default <state-dir>/runs)")
    ap.add_argument("--worktree-root", default=None,
                    help="driver worktrees (default <state-dir>/worktrees)")
    ap.add_argument("--fresh-worktree", action="store_true")
    ap.add_argument("--keep-worktrees", action="store_true",
                    help="keep a grain's worktree after it ends. By default a clean tree "
                         "whose HEAD is on a remote ref is removed (a checkout of the "
                         "target repo per grain, 1.6 GB for CoursIA)")
    ap.add_argument("--detach-drivers", action=argparse.BooleanOptionalAction, default=True,
                    help="start each driver through nb_coder_detach.py so that stopping "
                         "the scheduler (TaskStop walks the process tree) does not kill "
                         "the grains in flight; a restarted scheduler adopts them. Needs "
                         "psutil, else the attached launch is used. To stop a detached "
                         "driver, kill the pid recorded in state.json")
    ap.add_argument("--stop-file", default=None,
                    help="freeze new launches when this file exists (default <state-dir>/STOP)")
    ap.add_argument("--seat-dir", default=None,
                    help="the seat's slot directory: the seat-wide cap of grains in "
                         "flight, shared by every scheduler of the seat (28/11). "
                         "Needs --seat-cap; unset: no seat semaphore")
    ap.add_argument("--seat-cap", type=int, default=0,
                    help="the seat-wide cap of grains in flight (needs --seat-dir; "
                         "0 = no seat semaphore)")
    ap.add_argument("--relay-health-url", default=None,
                    help="the seat proxy's /health URL. When set, a provider 429 met "
                         "while the relay is NOT nominal (or within 300 s of a "
                         "non-nominal sample) defers the grain with the launch refunded "
                         "and the ordinary backoff, instead of waiting the hourly wall. "
                         "Unset: the behaviour before, byte for byte")
    ap.add_argument("--watch", action="store_true",
                    help="keep running after the queue drains (wait for new lines)")
    ap.add_argument("--once", action="store_true",
                    help="one reconciliation pass, then exit (tests / inspection)")
    ap.add_argument("--dry-run", action="store_true",
                    help="log the exact driver commands without spawning anything")
    args = ap.parse_args(argv)
    if not args.ramp:
        if args.max_active < 1:
            ap.error("give either --ramp 2,3,4 or --max-active N")
    else:
        if any(s <= 0 for s in args.ramp):
            ap.error("--ramp steps must be >= 1")
        if len(set(args.ramp)) != len(args.ramp):
            ap.error("--ramp steps must be distinct")
        if args.ramp != sorted(args.ramp):
            ap.error("--ramp steps must be increasing (a ramp that starts high measures nothing)")
    if args.launch_gap_s < 0:
        ap.error("--launch-gap-s must be >= 0")
    if args.orange_max_active < 0:
        ap.error("--orange-max-active must be >= 0")
    if args.orange_roomy_active:
        if not 0 < args.orange_max_active < args.orange_roomy_active:
            ap.error("--orange-roomy-active goes above a non-zero --orange-max-active")
        if not 0 < args.orange_stop_gb < args.orange_roomy_gb:
            ap.error("--orange-stop-gb must be between 0 and --orange-roomy-gb")
    if bool(args.seat_dir) != bool(args.seat_cap):
        ap.error("--seat-dir and --seat-cap go together (a directory without a cap, "
                 "or a cap without a directory, is not a seat)")
    if args.seat_cap and args.seat_cap < 1:
        ap.error("--seat-cap must be >= 1")
    if args.claim and not args.lane:
        ap.error("--claim requires --lane or NBCODER_LANE (same refusal as the driver, F1)")
    if args.claim_late and (not args.claim or args.max_stage < 5):
        ap.error("--claim-late needs --claim and --max-stage 5 (same refusal as the driver)")
    if not args.out_root:
        args.out_root = str(Path(args.state_dir) / "runs")
    if not args.worktree_root:
        args.worktree_root = str(Path(args.state_dir) / "worktrees")
    if not args.stop_file:
        args.stop_file = str(Path(args.state_dir) / "STOP")
    # Paths handed to the DRIVER must be ABSOLUTE. The worktree path reaches
    # `git -C <repo> worktree add <path>`, which resolves a relative path against
    # the REPO root, while the driver resolves the same path against its own cwd —
    # the two disagree and the driver then reports source-nb-not-found on a
    # worktree that exists (measured 17/11 21:30Z: 10/10 wave-1 grains failed,
    # worktrees materialized under <repo>/.tmp/... instead of <vllm>/.tmp/...).
    for name in ("state_dir", "out_root", "worktree_root", "stop_file"):
        setattr(args, name, str(Path(getattr(args, name)).resolve()))
    # The seat's directory is shared by SEVERAL schedulers, which do not share a cwd:
    # a relative path here would give each of them its own semaphore.
    if args.seat_dir:
        args.seat_dir = str(Path(args.seat_dir).resolve())
    return args


def main(argv=None) -> int:
    args = parse_args(argv)
    try:
        items, digest = load_queue(args.queue)
    except QueueError as exc:
        print(json.dumps({"verdict": "queue-invalid", "error": str(exc)}))
        return 2
    sched = Scheduler(args, claims=None if args.dry_run else GuardClaims(args.repo))
    sched.merge_queue(items, digest)
    try:
        return sched.run()
    except KeyboardInterrupt:
        # No child is killed: the admission contract protects calls in flight.
        # They are left running and marked for explicit operator reconciliation.
        for key, entry in list(sched.active.items()):
            sched.state["grains"][key]["status"] = "running"
            sched._event("scheduler-interrupted", key=key, pid=entry.get("pid"),
                         action="child-left-running")
        sched._save_state()
        print(json.dumps({"verdict": "interrupted", "active": len(sched.active),
                          "pids": [e.get("pid") for e in sched.active.values()]}))
        return 130
    finally:
        # The seat's slots are given back on the way out (28/11): a scheduler that
        # exits must not shrink the seat's capacity. The atexit hook covers the exits
        # this `finally` does not see (a signal, a kill).
        if sched.seat is not None:
            sched.seat.release_all()


if __name__ == "__main__":
    sys.exit(main())
