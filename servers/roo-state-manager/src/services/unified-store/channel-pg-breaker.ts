/**
 * Process-wide circuit breaker on channel PG reads (#4131 B16).
 *
 * @module services/unified-store/channel-pg-breaker
 * @issue #4131 B16 (mechanism c.6353386994, arbitration c.6353630611)
 *
 * WHY — under `CHANNEL_PG_PRIMARY` a PG connect timeout used to send every
 * caller to G: immediately (per-call graceful fallback). With 74 RSM
 * processes on a host, one PG timeout therefore fanned out into a herd of G:
 * reads that stalled on the SAME libuv threadpool the PG connects need — the
 * self-feeding loop of the 22-23/10 incident. The breaker makes the
 * degradation sticky: after a channel PG read failure, this process serves
 * degraded (stale cache / fail-closed) WITHOUT re-attempting PG and WITHOUT
 * touching G: for N minutes, then lets the next call probe PG again
 * (half-open: success closes the breaker, failure re-trips it).
 *
 * Scope: the channel READ surfaces of MessageManager (inbox read, count,
 * bulk enumeration). A success on ANY of them closes the breaker — they share
 * one PG pool, so a served query is evidence the pool answers.
 *
 * State is process-local by design: PG reachability is per-host (per-seat PG
 * URL), and cross-process coordination would need the very PG that is down.
 *
 * #4731 lever (a) — background sweeps (expired-message cleanup, expiry
 * reminders) report to their OWN failure accounting and defer while this
 * breaker is open or their previous run measured slow: those sweeps run inline
 * before the inbox listing (tools/roosync/read.ts), and a slow sweep tripping
 * the breaker was failing the very inbox read that followed it (209 opens in
 * 24 h on one seat). They must never be what fails the interactive inbox
 * closed.
 * #4731 lever 4 — a host cut is not a seat fault. A PG host restart fails with
 * a CONNECTION-class error (errno ECONNREFUSED/EPIPE…, SQLSTATE 08/57P0x, or
 * the driver's bare "Connection terminated" messages) and clears by itself in
 * seconds; a seat's own fault (slow statement, auth, missing relation, rights,
 * saturation, protocol, TLS) does not heal on a retry. The read helpers report
 * the error they caught (`noteChannelPgReadError`), the caller then notes the
 * failure as before (`noteChannelPgReadFailure`): a fresh host-gone report
 * arms a SHORT window (15 s default, `CHANNEL_PG_BREAKER_HOST_MS`) and makes
 * the reader recycle its dead idle clients, anything else keeps the historic
 * trip. Consecutive host-gone trips back off (15 → 30 → 60 → 120 → 240 → 300
 * s) so a long outage does not turn the short window into a 20× probe rate;
 * a served read or a seat fault resets the ramp (that host answered).
 */

import { createLogger } from '@vibesync/core/utils/logger';

const logger = createLogger('channel-pg-breaker');

/** Breaker open-until timestamp (ms epoch); 0 = closed. */
let openUntil = 0;
/** Total trips this process — observability (diagnose env / tests). */
let trips = 0;
/** #4731 — background sweep failures: counted separately, never open the breaker. */
let backgroundFailures = 0;
/** #4731 — epoch ms of the last background sweep failure (diagnostics). */
let lastBackgroundFailureAt = 0;
/** #4731 — last background sweep duration in ms; null before the first sweep. */
let lastSweepDurationMs: number | null = null;
/** #4731 — slow-sweep backoff: further sweeps deferred until this epoch ms. */
let sweepSlowUntil = 0;
/** #4731 W1 — deferral counters per sweep (measurement + tool reporting). */
let cleanupDeferred = 0;
let reminderDeferred = 0;
/** #4731 W1 — reminder own budget: epoch ms of its last PG probe. */
let reminderLastProbeAt = 0;
/** #4731 lever 4 — kind of the failure that armed the CURRENT trip. */
let lastTripKind: ChannelPgFailureKind | null = null;
/** #4731 lever 4 — consecutive host-gone trips; drives the backoff ramp. */
let hostGoneStreak = 0;
/** #4731 lever 4 — class reported by the read helper that caught the error. */
let reportedKind: { kind: ChannelPgFailureKind; at: number } | null = null;

/**
 * #4731 lever 4 — a report older than this is not consumed. The helper's
 * catch and the caller's note are one continuation apart (microseconds); a
 * report nobody noted (a by-id miss path, a CLI read) is dropped after this
 * bound so a later, unrelated trip can never inherit its class.
 */
export const CHANNEL_PG_REPORTED_KIND_TTL_MS = 5_000;

/**
 * #4731 lever 4 — the two failure classes. `host-gone`: the connection died
 * (PG host restart, network cut) — heals by itself, probe again soon.
 * `seat-fault`: anything else, INCLUDING the unknown — conservative default,
 * the historic trip stands.
 */
export type ChannelPgFailureKind = 'host-gone' | 'seat-fault';

/**
 * #4731 lever 4 — signatures actually raised by the installed driver (pg
 * 8.21, pg-pool 3.14, pg-protocol 1.14) or by the OS. `errno` values first,
 * then the SQLSTATEs that mean "the server is gone / going away" (class 08
 * connection exceptions, 57P0x shutdowns), and finally the driver's messages
 * for the errors it raises without any code. "Client was closed and is not
 * queryable" is deliberately NOT here: a reader closed by its owner is not a
 * host cut.
 */
const HOST_GONE_ERRNOS = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'EPIPE',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENETDOWN',
  'ENETRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
]);

/** SQLSTATEs that mean the host went away — 08P01 (protocol) is excluded. */
const HOST_GONE_SQLSTATES = new Set(['08000', '08006', '57P01', '57P02', '57P03']);

/**
 * A SQLSTATE is two digits (the class) then three alphanumeric characters.
 * The leading digits are what tell a server answer (57P01) from an OS errno of
 * the same length (EPIPE) — a loose `[0-9A-Z]{5}` would read EPIPE as one.
 */
const SQLSTATE_SHAPE = /^[0-9]{2}[0-9A-Z]{3}$/;

/** Driver messages without a code (verbatim from pg / pg-pool). */
const HOST_GONE_MESSAGE_PATTERNS: RegExp[] = [
  /timeout exceeded when trying to connect/i,
  // pg/lib/client.js: the connectionTimeoutMillis path destroys the socket
  // with this code-less error, which reaches the caller via the `error` event.
  /^timeout expired\b/i,
  /connection terminated due to connection timeout/i,
  /^connection terminated unexpectedly\b/i,
  /^connection terminated\b/i,
  /client has encountered a connection error and is not queryable/i,
  /server closed the connection/i,
  /database system is (starting up|shutting down)/i,
];

/**
 * #4731 lever 4 — classify the error the read helper caught. The code decides
 * before the message, in this order: a host-gone SQLSTATE; then ANY other
 * SQLSTATE (an answer from the server: the host is there — a slow statement
 * 57014 whose text mentions a timeout is a seat fault, not a host cut); then
 * a host-gone errno; then anything else coded (TLS, unknown) — a seat fault,
 * so no message turns a configuration problem into a short trip. Without a
 * code, only the driver's own connection messages count; unknown shapes
 * (string, undefined, plain Error) stay seat faults.
 */
export function classifyChannelPgFailure(error: unknown): ChannelPgFailureKind {
  if (typeof error !== 'object' || error === null) return 'seat-fault';
  const code = (error as { code?: unknown }).code;
  const message = String((error as { message?: unknown }).message ?? error);
  if (typeof code === 'string' && code.length > 0) {
    if (HOST_GONE_SQLSTATES.has(code)) return 'host-gone';
    if (SQLSTATE_SHAPE.test(code)) return 'seat-fault';
    if (HOST_GONE_ERRNOS.has(code)) return 'host-gone';
    return 'seat-fault';
  }
  return HOST_GONE_MESSAGE_PATTERNS.some((pattern) => pattern.test(message))
    ? 'host-gone'
    : 'seat-fault';
}

/**
 * #4731 lever 4 — the read helper reports the error it just caught, before
 * the caller notes the failed read. Returns the class so the helper can
 * decide to recycle its pool. Only the class travels: the error itself is
 * logged at the catch site, as before.
 */
export function noteChannelPgReadError(
  error: unknown,
  now: number = Date.now()
): ChannelPgFailureKind {
  const kind = classifyChannelPgFailure(error);
  reportedKind = { kind, at: now };
  return kind;
}

/** Consume the class of the failure being noted, if a FRESH report exists. */
function takeReportedKind(now: number): ChannelPgFailureKind {
  const report = reportedKind;
  reportedKind = null;
  if (!report || now - report.at > CHANNEL_PG_REPORTED_KIND_TTL_MS) return 'seat-fault';
  return report.kind;
}

/** Breaker trip duration. Default 5 min; tunable via CHANNEL_PG_BREAKER_MS. */
function breakerTripMs(): number {
  const raw = Number(process.env.CHANNEL_PG_BREAKER_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : 5 * 60_000;
}

/**
 * #4731 lever 4 — first host-gone trip. Default 15 s (a PG restart clears in
 * seconds); `CHANNEL_PG_BREAKER_HOST_MS`, 0 allowed (probe every call). An
 * empty, negative or non-numeric value falls back to the default; the trip is
 * capped by `CHANNEL_PG_BREAKER_MS` so it can never exceed the historic trip.
 */
function hostGoneTripMs(): number {
  const env = process.env.CHANNEL_PG_BREAKER_HOST_MS;
  const raw = env === undefined || env === '' ? NaN : Number(env);
  const base = Number.isFinite(raw) && raw >= 0 ? raw : 15_000;
  return Math.min(base, breakerTripMs());
}

/** True while the breaker is open — callers serve degraded without probing PG. */
export function channelPgBreakerOpen(now: number = Date.now()): boolean {
  return now < openUntil;
}

/** A channel PG read failed (null/throw at the call site): open the breaker. */
export function noteChannelPgReadFailure(now: number = Date.now()): void {
  const kind = takeReportedKind(now);
  let tripMs = breakerTripMs();
  if (kind === 'host-gone') {
    // 15 → 30 → 60 → 120 → 240 → 300 s: a long outage must not probe PG 20×
    // more often than before — each probe holds a libuv thread for the whole
    // connect timeout, the very resource B16 protects.
    hostGoneStreak++;
    tripMs = Math.min(hostGoneTripMs() * 2 ** (hostGoneStreak - 1), breakerTripMs());
  } else {
    hostGoneStreak = 0; // the host answered: the ramp starts over
  }
  if (now >= openUntil) trips++;
  lastTripKind = kind;
  openUntil = now + tripMs;
  logger.warn(
    `[channel-pg-breaker] channel PG read failed (${kind}) — breaker OPEN for ${Math.round(tripMs / 1000)}s (trip #${trips}, host-gone streak ${hostGoneStreak}): degraded service, no PG probe and no GDrive fan-out until it releases (#4131 B16, #4731 lever 4)`
  );
}

/** A channel PG read succeeded: close the breaker (half-open probe passed). */
export function noteChannelPgReadSuccess(): void {
  hostGoneStreak = 0;
  reportedKind = null;
  if (openUntil !== 0) {
    openUntil = 0;
    logger.info('[channel-pg-breaker] channel PG read succeeded — breaker CLOSED');
  }
}

/**
 * #4731 lever (a) — a background sweep's PG read failed. Counted separately:
 * a slow or failing housekeeping scan must not open the breaker that fails
 * the interactive inbox closed (the sweeps run inline before the inbox
 * listing, so a sweep failure was tripping the very read that followed it).
 */
export function noteChannelPgBackgroundFailure(now: number = Date.now()): void {
  backgroundFailures++;
  lastBackgroundFailureAt = now;
  // Lever 4: this caller never notes an interactive read — drop a report it
  // just made, so the next interactive trip cannot inherit the sweep's class.
  if (reportedKind && now - reportedKind.at <= CHANNEL_PG_REPORTED_KIND_TTL_MS) {
    reportedKind = null;
  }
  logger.warn(
    `[channel-pg-breaker] background sweep PG read failed (#4731 separate accounting, breaker untouched) — count=${backgroundFailures}`
  );
}

/**
 * #4731 — a background sweep reports its measured duration. A duration at or
 * above the slow threshold arms the backoff window (same length as the
 * breaker trip): the next sweeps defer instead of piling a full-pool scan on
 * a path that just measured slow ("ils reculent quand la latence mesurée est
 * haute").
 */
export function noteChannelPgSweepDuration(durationMs: number, now: number = Date.now()): void {
  lastSweepDurationMs = durationMs;
  const slow = durationMs >= sweepSlowThresholdMs();
  sweepSlowUntil = slow ? now + breakerTripMs() : 0;
  if (slow) {
    logger.warn(
      `[channel-pg-breaker] background sweep took ${Math.round(durationMs)}ms (≥ ${sweepSlowThresholdMs()}ms) — further sweeps deferred ${Math.round(breakerTripMs() / 1000)}s (#4731 latency backoff)`
    );
  }
}

/** True while the previous sweep measured slow and the backoff window holds. */
export function channelPgSweepSlow(now: number = Date.now()): boolean {
  return now < sweepSlowUntil;
}

/**
 * #4731 W1 — a sweep records a deferral. Counted per kind so starvation is
 * MEASURED (state) and reported (manage tool) instead of silent.
 */
export function noteChannelPgSweepDeferred(kind: 'cleanup' | 'reminder'): void {
  if (kind === 'cleanup') cleanupDeferred++;
  else reminderDeferred++;
  logger.warn(
    `[channel-pg-breaker] ${kind} sweep deferred (#4731 backoff) — deferrals: cleanup=${cleanupDeferred}, reminder=${reminderDeferred}`
  );
}

/**
 * #4731 W1 — the reminder sweep's OWN budget: true when a PG probe is due
 * even under backoff. A chronically degraded seat must not starve expiry
 * reminders forever: at least one probe per budget window is forced through.
 * Default: twice the breaker trip window. CHANNEL_PG_REMINDER_BUDGET_MS.
 */
export function channelPgReminderProbeDue(now: number = Date.now()): boolean {
  return now - reminderLastProbeAt >= reminderBudgetMs();
}

/** #4731 W1 — the reminder sweep is about to probe PG: budget consumed. */
export function noteChannelPgReminderProbe(now: number = Date.now()): void {
  reminderLastProbeAt = now;
}

function reminderBudgetMs(): number {
  const raw = Number(process.env.CHANNEL_PG_REMINDER_BUDGET_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 2 * breakerTripMs();
}

/**
 * Duration at or above which a sweep arms the backoff. Default 15 s
 * (#4731 lever 2, down from 30 s): the outage mode measures a p95 of 17-19 s
 * per sweep (po-204, arbitration of 30/11), which a 30 s threshold never
 * caught. 15 s sits below that mode and well above a healthy sweep.
 * CHANNEL_PG_SWEEP_SLOW_MS must be > 0 — 0 or negative values are REJECTED
 * (#4731 I4): a 0 threshold would mark every sweep slow and defer both
 * sweeps forever (self-starvation footgun).
 */
function sweepSlowThresholdMs(): number {
  const raw = Number(process.env.CHANNEL_PG_SWEEP_SLOW_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 15_000;
}

/** Breaker state for tests and diagnostics. */
export function channelPgBreakerState(now: number = Date.now()): {
  open: boolean;
  openUntilMs: number;
  trips: number;
  tripMs: number;
  backgroundFailures: number;
  lastBackgroundFailureAt: number;
  lastSweepDurationMs: number | null;
  sweepSlow: boolean;
  cleanupDeferred: number;
  reminderDeferred: number;
  reminderLastProbeAt: number;
  /** #4731 lever 4 — class of the failure that armed the current/last trip. */
  lastTripKind: ChannelPgFailureKind | null;
  /** #4731 lever 4 — consecutive host-gone trips (the backoff ramp). */
  hostGoneStreak: number;
} {
  return {
    open: channelPgBreakerOpen(now),
    openUntilMs: openUntil,
    trips,
    tripMs: breakerTripMs(),
    backgroundFailures,
    lastBackgroundFailureAt,
    lastSweepDurationMs,
    sweepSlow: channelPgSweepSlow(now),
    cleanupDeferred,
    reminderDeferred,
    reminderLastProbeAt,
    lastTripKind,
    hostGoneStreak,
  };
}

/** Test seam: reset to a pristine closed state. */
export function resetChannelPgBreakerForTests(): void {
  openUntil = 0;
  trips = 0;
  backgroundFailures = 0;
  lastBackgroundFailureAt = 0;
  lastSweepDurationMs = null;
  sweepSlowUntil = 0;
  cleanupDeferred = 0;
  reminderDeferred = 0;
  reminderLastProbeAt = 0;
  lastTripKind = null;
  hostGoneStreak = 0;
  reportedKind = null;
}
