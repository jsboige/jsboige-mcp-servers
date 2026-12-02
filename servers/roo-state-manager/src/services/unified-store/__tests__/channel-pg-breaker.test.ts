/**
 * B16 (#4131) — process-wide channel PG breaker.
 *
 * Open on a read failure, sticky for N minutes (no PG probe, no G: fan-out),
 * half-open on the next call after the window, closed by a success.
 * Plus the #4731 background-sweep accounting: separate failure counter,
 * slow-sweep backoff (I4: threshold must be > 0), reminder own budget (W1).
 */

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import {
  CHANNEL_PG_REPORTED_KIND_TTL_MS,
  channelPgBreakerOpen,
  channelPgBreakerState,
  channelPgReminderProbeDue,
  channelPgSweepSlow,
  classifyChannelPgFailure,
  noteChannelPgBackgroundFailure,
  noteChannelPgReadError,
  noteChannelPgReadFailure,
  noteChannelPgReadSuccess,
  noteChannelPgReminderProbe,
  noteChannelPgSweepDeferred,
  noteChannelPgSweepDuration,
  resetChannelPgBreakerForTests,
} from '../channel-pg-breaker.js';

describe('channel-pg-breaker (#4131 B16)', () => {
  let savedMs: string | undefined;
  let savedSlowMs: string | undefined;
  let savedBudgetMs: string | undefined;

  beforeEach(() => {
    resetChannelPgBreakerForTests();
    savedMs = process.env.CHANNEL_PG_BREAKER_MS;
    process.env.CHANNEL_PG_BREAKER_MS = '60000';
    savedSlowMs = process.env.CHANNEL_PG_SWEEP_SLOW_MS;
    delete process.env.CHANNEL_PG_SWEEP_SLOW_MS;
    // The W1 budget test below trusts the DEFAULT (2 × trip): a real
    // CHANNEL_PG_REMINDER_BUDGET_MS inherited from a seat .env would flip it.
    savedBudgetMs = process.env.CHANNEL_PG_REMINDER_BUDGET_MS;
    delete process.env.CHANNEL_PG_REMINDER_BUDGET_MS;
  });

  afterEach(() => {
    resetChannelPgBreakerForTests();
    if (savedMs === undefined) delete process.env.CHANNEL_PG_BREAKER_MS;
    else process.env.CHANNEL_PG_BREAKER_MS = savedMs;
    if (savedSlowMs === undefined) delete process.env.CHANNEL_PG_SWEEP_SLOW_MS;
    else process.env.CHANNEL_PG_SWEEP_SLOW_MS = savedSlowMs;
    if (savedBudgetMs === undefined) delete process.env.CHANNEL_PG_REMINDER_BUDGET_MS;
    else process.env.CHANNEL_PG_REMINDER_BUDGET_MS = savedBudgetMs;
  });

  test('closed by default; a failure opens it for the configured window', () => {
    const t0 = 1_000_000;
    expect(channelPgBreakerOpen(t0)).toBe(false);

    noteChannelPgReadFailure(t0);

    expect(channelPgBreakerOpen(t0 + 59_999)).toBe(true);
    expect(channelPgBreakerOpen(t0 + 60_000)).toBe(false); // window elapsed → half-open probe allowed
    expect(channelPgBreakerState(t0).trips).toBe(1);
  });

  test('repeated failures inside the window do not multiply trips', () => {
    const t0 = 2_000_000;
    noteChannelPgReadFailure(t0);
    noteChannelPgReadFailure(t0 + 1_000);
    expect(channelPgBreakerState(t0 + 2_000).trips).toBe(1);
  });

  test('a success closes the breaker', () => {
    const t0 = 3_000_000;
    noteChannelPgReadFailure(t0);
    expect(channelPgBreakerOpen(t0 + 10)).toBe(true);

    noteChannelPgReadSuccess();

    expect(channelPgBreakerOpen(t0 + 10)).toBe(false);
  });

  test('CHANNEL_PG_BREAKER_MS=0 disables the sticky window (probe every call)', () => {
    process.env.CHANNEL_PG_BREAKER_MS = '0';
    const t0 = 4_000_000;
    noteChannelPgReadFailure(t0);
    expect(channelPgBreakerOpen(t0)).toBe(false);
  });

  test('I4 (#4731) — CHANNEL_PG_SWEEP_SLOW_MS=0 is rejected: a 1 ms sweep is not slow', () => {
    process.env.CHANNEL_PG_SWEEP_SLOW_MS = '0'; // would arm the backoff on EVERY sweep
    const t0 = 5_000_000;
    noteChannelPgSweepDuration(1, t0);
    expect(channelPgSweepSlow(t0)).toBe(false);
    expect(channelPgBreakerState(t0).sweepSlow).toBe(false);
  });

  test('I4 (#4731) — negative CHANNEL_PG_SWEEP_SLOW_MS is rejected too', () => {
    process.env.CHANNEL_PG_SWEEP_SLOW_MS = '-5';
    const t0 = 5_500_000;
    noteChannelPgSweepDuration(1, t0);
    expect(channelPgSweepSlow(t0)).toBe(false);
  });

  test('a slow sweep (default threshold) arms the backoff for one trip window', () => {
    const t0 = 6_000_000;
    noteChannelPgSweepDuration(45_000, t0);
    expect(channelPgSweepSlow(t0 + 59_999)).toBe(true);
    expect(channelPgSweepSlow(t0 + 60_000)).toBe(false); // window elapsed (BREAKER_MS=60000)
    expect(channelPgBreakerState(t0).lastSweepDurationMs).toBe(45_000);
  });

  test('lever 2 (#4731) — a 17 s sweep arms the backoff: the default sits below the measured outage mode', () => {
    // p95 of the outage mode: 17-19 s (po-204). Under the former 30 s default
    // this sweep was not slow and the next one piled on the same path.
    const t0 = 6_500_000;
    noteChannelPgSweepDuration(17_000, t0);
    expect(channelPgSweepSlow(t0)).toBe(true);
    expect(channelPgBreakerState(t0).sweepSlow).toBe(true);
  });

  test('lever 2 (#4731) — a healthy filtered sweep (a few hundred ms) does not arm the backoff', () => {
    // Lever 6 measured 163-174 ms for the filtered read (po-204).
    const t0 = 6_600_000;
    noteChannelPgSweepDuration(200, t0);
    expect(channelPgSweepSlow(t0)).toBe(false);
  });

  test('lever 2 (#4731) — the threshold is inclusive: exactly 15 s is slow, 1 ms under is not', () => {
    const t0 = 6_700_000;
    noteChannelPgSweepDuration(15_000, t0);
    expect(channelPgSweepSlow(t0)).toBe(true);
    resetChannelPgBreakerForTests();
    noteChannelPgSweepDuration(14_999, t0);
    expect(channelPgSweepSlow(t0)).toBe(false);
  });

  test('lever 2 (#4731) — CHANNEL_PG_SWEEP_SLOW_MS still overrides the default', () => {
    process.env.CHANNEL_PG_SWEEP_SLOW_MS = '30000';
    const t0 = 6_800_000;
    noteChannelPgSweepDuration(17_000, t0);
    expect(channelPgSweepSlow(t0)).toBe(false);
  });

  test('W1 (#4731) — reminder own budget: due before any probe, not due right after, due again after 2× trip', () => {
    const t0 = 7_000_000; // budget default = 2 × 60000 = 120000
    expect(channelPgReminderProbeDue(t0)).toBe(true); // never probed
    noteChannelPgReminderProbe(t0);
    expect(channelPgReminderProbeDue(t0 + 119_999)).toBe(false);
    expect(channelPgReminderProbeDue(t0 + 120_000)).toBe(true);
    expect(channelPgBreakerState(t0).reminderLastProbeAt).toBe(t0);
  });

  test('W1 (#4731) — sweep deferrals are counted per kind (measurement)', () => {
    noteChannelPgSweepDeferred('cleanup');
    noteChannelPgSweepDeferred('cleanup');
    noteChannelPgSweepDeferred('reminder');
    const s = channelPgBreakerState();
    expect(s.cleanupDeferred).toBe(2);
    expect(s.reminderDeferred).toBe(1);
  });
});

// ─── Lever 4 (#4731): "host gone" vs "seat fault" ──────────────────────
//
// One failed read used to open the breaker for the WHOLE trip, whatever the
// cause. A PG host restart is a connection-class failure that clears by
// itself in seconds: 300 s of closed mode on every seat for a 20 s restart is
// the defect this lever removes. A seat's OWN fault — slow statement, auth,
// missing relation, too many clients, anything unrecognised — keeps the
// historic trip: it does not heal on a retry, and hammering a host that
// answers makes it worse.

/** A `pg` error as the driver raises it: SQLSTATE or errno in `code`. */
function pgError(message: string, code?: string): Error {
  return Object.assign(new Error(message), code ? { code } : {});
}

const HOST_REFUSED = pgError('connect ECONNREFUSED 127.0.0.1:5432', 'ECONNREFUSED');
const STATEMENT_TIMEOUT = pgError('canceling statement due to statement timeout', '57014');

describe('lever 4 (#4731) — host gone vs seat fault', () => {
  const T0 = 10_000_000;
  let savedMs: string | undefined;
  let savedHostMs: string | undefined;

  beforeEach(() => {
    resetChannelPgBreakerForTests();
    savedMs = process.env.CHANNEL_PG_BREAKER_MS;
    savedHostMs = process.env.CHANNEL_PG_BREAKER_HOST_MS;
    process.env.CHANNEL_PG_BREAKER_MS = '300000';
    delete process.env.CHANNEL_PG_BREAKER_HOST_MS;
  });

  afterEach(() => {
    resetChannelPgBreakerForTests();
    if (savedMs === undefined) delete process.env.CHANNEL_PG_BREAKER_MS;
    else process.env.CHANNEL_PG_BREAKER_MS = savedMs;
    if (savedHostMs === undefined) delete process.env.CHANNEL_PG_BREAKER_HOST_MS;
    else process.env.CHANNEL_PG_BREAKER_HOST_MS = savedHostMs;
  });

  /** A failing read as MessageManager plays it: the helper reports, the caller notes. */
  function failingRead(error: unknown, now: number): void {
    noteChannelPgReadError(error, now);
    noteChannelPgReadFailure(now);
  }

  /** Trip length armed at `now`, in ms. */
  function armedFor(now: number): number {
    return channelPgBreakerState(now).openUntilMs - now;
  }

  /** One host-gone trip at `now`; returns its length. */
  function hostGoneTrip(now: number): number {
    failingRead(HOST_REFUSED, now);
    return armedFor(now);
  }

  test('the criterion — a host-gone failure closes the breaker 15 s, not the 300 s trip', () => {
    failingRead(HOST_REFUSED, T0);

    expect(channelPgBreakerState(T0).open).toBe(true);
    expect(armedFor(T0)).toBe(15_000);
    expect(channelPgBreakerState(T0).lastTripKind).toBe('host-gone');
    expect(channelPgBreakerState(T0).trips).toBe(1);
    expect(channelPgBreakerOpen(T0 + 14_999)).toBe(true);
    expect(channelPgBreakerOpen(T0 + 15_000)).toBe(false); // probe allowed again
  });

  // Signatures read from the installed driver (pg 8.21, pg-pool 3.14): the
  // connection errors carry an errno, a SQLSTATE class 08 / 57P0x, or no code
  // at all — then only the message identifies them.
  test.each([
    ['ECONNREFUSED', pgError('connect ECONNREFUSED 127.0.0.1:5432', 'ECONNREFUSED')],
    ['ECONNRESET', pgError('read ECONNRESET', 'ECONNRESET')],
    ['ECONNABORTED', pgError('software caused connection abort', 'ECONNABORTED')],
    ['EPIPE', pgError('write EPIPE', 'EPIPE')],
    ['ETIMEDOUT', pgError('connect ETIMEDOUT', 'ETIMEDOUT')],
    ['EHOSTUNREACH', pgError('connect EHOSTUNREACH', 'EHOSTUNREACH')],
    ['ENETUNREACH', pgError('connect ENETUNREACH', 'ENETUNREACH')],
    ['ENETDOWN', pgError('connect ENETDOWN', 'ENETDOWN')],
    ['ENETRESET', pgError('read ENETRESET', 'ENETRESET')],
    ['ENOTFOUND (DNS)', pgError('getaddrinfo ENOTFOUND pg.internal', 'ENOTFOUND')],
    ['EAI_AGAIN (DNS temporary failure)', pgError('getaddrinfo EAI_AGAIN pg.internal', 'EAI_AGAIN')],
    ['SQLSTATE 08000 connection_exception', pgError('connection exception', '08000')],
    ['SQLSTATE 08006 connection_failure', pgError('connection failure', '08006')],
    ['SQLSTATE 57P01 admin_shutdown', pgError('terminating connection due to administrator command', '57P01')],
    ['SQLSTATE 57P02 crash_shutdown', pgError('terminating connection due to administrator command', '57P02')],
    ['SQLSTATE 57P03 cannot_connect_now', pgError('the database system is starting up', '57P03')],
    ['pg-pool checkout timeout (no code)', pgError('timeout exceeded when trying to connect')],
    ['pg socket destroyed by the connect timer (no code)', pgError('timeout expired')],
    ['pg-pool connect timeout (no code)', pgError('Connection terminated due to connection timeout')],
    ['pg idle client dropped (no code)', pgError('Connection terminated unexpectedly')],
    ['pg client ended mid-query (no code)', pgError('Connection terminated')],
    ['pg dead client handed back out (no code)', pgError('Client has encountered a connection error and is not queryable')],
    ['server closed the socket (no code)', pgError('The server closed the connection.')],
    ['server shutting down (no code)', pgError('the database system is shutting down')],
  ])('classifies %s as host-gone', (_label, error) => {
    expect(classifyChannelPgFailure(error)).toBe('host-gone');
  });

  test.each([
    ['SQLSTATE 57014 statement timeout (the host answers, this query was slow)', STATEMENT_TIMEOUT],
    ['pg "Query read timeout" (no code — the host answers, this query was slow)', pgError('Query read timeout')],
    ['pg "Client was closed and is not queryable" (a reader closed by its owner)', pgError('Client was closed and is not queryable')],
    ['SQLSTATE 28P01 wrong password', pgError('password authentication failed for user "rsm"', '28P01')],
    ['SQLSTATE 28000 invalid authorization specification', pgError('no pg_hba.conf entry for this host', '28000')],
    ['SQLSTATE 3D000 unknown database', pgError('database "nope" does not exist', '3D000')],
    ['SQLSTATE 42P01 missing relation', pgError('relation "roosync_messages" does not exist', '42P01')],
    ['SQLSTATE 42501 insufficient privilege', pgError('permission denied for relation roosync_messages', '42501')],
    ['SQLSTATE 53300 too many clients', pgError('sorry, too many clients already', '53300')],
    ['SQLSTATE 53400 configuration limit exceeded', pgError('number of requested standby connections exceeds max_wal_senders', '53400')],
    ['SQLSTATE 22P02 invalid text representation', pgError('invalid input syntax for type json', '22P02')],
    ['SQLSTATE 08P01 protocol violation (class 08, but not a dropped connection)', pgError('invalid frontend message type 0', '08P01')],
    ['TLS certificate error (a seat configuration fault)', pgError("Hostname/IP does not match certificate's altnames", 'ERR_TLS_CERT_ALTNAME_INVALID')],
    ['unrecognised error', new Error('boom')],
    ['unrecognised code', pgError('something else', 'EUNKNOWNCODE')],
    ['a bare string', 'PG down'],
    ['nothing', undefined],
  ])('classifies %s as seat-fault — the historic trip', (_label, error) => {
    expect(classifyChannelPgFailure(error)).toBe('seat-fault');
  });

  test('an explicit seat-fault SQLSTATE wins over a host-gone-looking message', () => {
    expect(classifyChannelPgFailure(pgError('Connection terminated due to connection timeout', '57014'))).toBe('seat-fault');
  });

  test('non-regression — a seat fault keeps the full trip', () => {
    failingRead(STATEMENT_TIMEOUT, T0);

    expect(channelPgBreakerState(T0).open).toBe(true);
    expect(armedFor(T0)).toBe(300_000);
    expect(channelPgBreakerState(T0).lastTripKind).toBe('seat-fault');
    expect(channelPgBreakerOpen(T0 + 299_999)).toBe(true);
    expect(channelPgBreakerOpen(T0 + 300_000)).toBe(false);
  });

  test('a reported class is consumed by ONE note — the next note without a report is a seat fault', () => {
    failingRead(HOST_REFUSED, T0);

    // The half-open probe at +15 s failed too, and nothing reported a class
    // for it: the note must not inherit the previous failure's class.
    noteChannelPgReadFailure(T0 + 15_000);

    expect(channelPgBreakerState(T0 + 15_000).lastTripKind).toBe('seat-fault');
    expect(armedFor(T0 + 15_000)).toBe(300_000);
  });

  test('a report older than the TTL is not consumed (a background sweep reports, and never notes)', () => {
    const late = T0 + CHANNEL_PG_REPORTED_KIND_TTL_MS + 1;
    noteChannelPgReadError(HOST_REFUSED, T0);
    noteChannelPgReadFailure(late);
    expect(channelPgBreakerState(late).lastTripKind).toBe('seat-fault');

    // Control — the same report, noted inside the TTL.
    resetChannelPgBreakerForTests();
    const t1 = T0 + 100_000;
    noteChannelPgReadError(HOST_REFUSED, t1);
    noteChannelPgReadFailure(t1 + CHANNEL_PG_REPORTED_KIND_TTL_MS);
    expect(channelPgBreakerState(t1).lastTripKind).toBe('host-gone');
  });

  test('a background sweep that reports and notes its OWN accounting leaves no report behind', () => {
    noteChannelPgReadError(HOST_REFUSED, T0); // the sweep's helper caught the error
    noteChannelPgBackgroundFailure(T0); // a sweep never notes an interactive read

    noteChannelPgReadFailure(T0 + 1); // an interactive read failed with no report of its own

    expect(channelPgBreakerState(T0 + 1).lastTripKind).toBe('seat-fault');
    expect(channelPgBreakerState(T0 + 1).backgroundFailures).toBe(1);
  });

  test('CHANNEL_PG_BREAKER_HOST_MS=0 — a host-gone failure never closes the breaker (probe every call)', () => {
    process.env.CHANNEL_PG_BREAKER_HOST_MS = '0';
    failingRead(HOST_REFUSED, T0);
    expect(channelPgBreakerOpen(T0)).toBe(false);
  });

  test('CHANNEL_PG_BREAKER_HOST_MS overrides the first host-gone trip', () => {
    process.env.CHANNEL_PG_BREAKER_HOST_MS = '20000';
    failingRead(HOST_REFUSED, T0);
    expect(armedFor(T0)).toBe(20_000);
  });

  test('the host-gone trip never exceeds CHANNEL_PG_BREAKER_MS', () => {
    process.env.CHANNEL_PG_BREAKER_HOST_MS = '600000';
    failingRead(HOST_REFUSED, T0);
    expect(armedFor(T0)).toBe(300_000);
  });

  test.each(['', 'abc', '-1'])('CHANNEL_PG_BREAKER_HOST_MS=%j is not a duration: the 15 s default applies', (raw) => {
    process.env.CHANNEL_PG_BREAKER_HOST_MS = raw;
    failingRead(HOST_REFUSED, T0);
    expect(armedFor(T0)).toBe(15_000);
  });

  test('consecutive host-gone trips back off 15 → 30 → 60 → 120 → 240 → 300 s', () => {
    // A long outage must not turn the short trip into a 20× probe rate: each
    // probe is a connect attempt that holds a libuv thread for up to
    // connectionTimeoutMillis. The ramp converges on the historic trip.
    let now = T0;
    const lengths: number[] = [];
    for (let probe = 0; probe < 7; probe++) {
      const length = hostGoneTrip(now);
      lengths.push(length);
      now += length; // the next probe lands when this trip ends
    }

    expect(lengths).toEqual([15_000, 30_000, 60_000, 120_000, 240_000, 300_000, 300_000]);
    expect(channelPgBreakerState(now).trips).toBe(7);
    expect(channelPgBreakerState(now).hostGoneStreak).toBe(7);
  });

  test('a served read resets the ramp', () => {
    expect(hostGoneTrip(T0)).toBe(15_000);
    expect(hostGoneTrip(T0 + 15_000)).toBe(30_000);

    noteChannelPgReadSuccess(); // the host is back

    expect(channelPgBreakerState().hostGoneStreak).toBe(0);
    expect(hostGoneTrip(T0 + 60_000)).toBe(15_000);
  });

  test('a seat-fault trip resets the ramp (that host answered)', () => {
    expect(hostGoneTrip(T0)).toBe(15_000);
    expect(hostGoneTrip(T0 + 15_000)).toBe(30_000);

    failingRead(STATEMENT_TIMEOUT, T0 + 45_000);

    expect(hostGoneTrip(T0 + 345_000)).toBe(15_000);
  });
});
