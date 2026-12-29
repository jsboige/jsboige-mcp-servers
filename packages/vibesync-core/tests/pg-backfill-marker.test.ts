/**
 * Backfill completeness markers (#4131, review ms#1540 BLOCKER).
 *
 * What this suite pins:
 *   1. the marker is read from `roosync_store_meta` in ONE query, on a
 *      short-lived client that is always closed;
 *   2. a marker present ⇒ 'complete', absent ⇒ 'absent';
 *   3. every failure (table missing, PG unreachable) ⇒ 'absent' — the
 *      fail-safe direction (GDrive keeps serving) — UNLESS the scope was
 *      already proven complete: a failed refresh keeps 'complete', only a
 *      successful lookup without the marker closes it;
 *   4. the lookup is BOUNDED: one query per TTL, never one per call;
 *   5. no PG URL on the host ⇒ 'absent', no query at all;
 *   6. the lookup budget is 3 s by default, and a caller off the request
 *      path (the send CLI) can widen it.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  connect: vi.fn().mockResolvedValue(undefined),
  query: vi.fn().mockResolvedValue({ rows: [] }),
  end: vi.fn().mockResolvedValue(undefined),
  configs: [] as unknown[],
  info: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('@vibesync/core/utils/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: mocks.info, warn: mocks.warn, error: vi.fn() }),
}));

vi.mock('pg', () => ({
  default: {
    Client: class {
      constructor(config: unknown) {
        mocks.configs.push(config);
      }
      connect = mocks.connect;
      query = mocks.query;
      end = mocks.end;
    },
  },
}));

import {
  BACKFILL_MARKER_LOOKUP_TIMEOUT_MS,
  CHANNEL_BACKFILL_META_KEY,
  DASHBOARD_BACKFILL_META_KEY,
  backfillMarkerFailureRetryMs,
  backfillMarkerTtlMs,
  ensureBackfillMarkersFresh,
  formatBackfillFileCopyNotice,
  getBackfillMarkerState,
  isBackfillMarkerUnprovenAfterFailure,
  refreshBackfillMarkers,
  resetBackfillMarkerCache,
  setBackfillMarkerState,
} from '../src/services/unified-store/pg-backfill-marker.js';
import { formatBackfillFileCopyNoticeForRead } from '../src/services/unified-store/pg-read-gates.js';

const PG_URL = 'postgres://t:t@localhost:5432/x';

describe('backfill completeness marker (#4131)', () => {
  beforeEach(() => {
    mocks.connect.mockReset().mockResolvedValue(undefined);
    mocks.query.mockReset().mockResolvedValue({ rows: [] });
    mocks.end.mockReset().mockResolvedValue(undefined);
    mocks.configs.length = 0;
    mocks.info.mockReset();
    mocks.warn.mockReset();
    delete process.env.UNIFIED_STORE_PG_URL;
    delete process.env.UNIFIED_STORE_BACKFILL_MARKER_TTL_MS;
    resetBackfillMarkerCache();
  });

  afterEach(() => {
    delete process.env.UNIFIED_STORE_PG_URL;
    delete process.env.UNIFIED_STORE_BACKFILL_MARKER_TTL_MS;
    resetBackfillMarkerCache();
  });

  test('no PG URL on the host ⇒ absent, and NO query is issued', async () => {
    await refreshBackfillMarkers(true);
    expect(mocks.query).not.toHaveBeenCalled();
    expect(getBackfillMarkerState('channel')).toBe('absent');
    expect(getBackfillMarkerState('dashboard')).toBe('absent');
  });

  test('a marker row ⇒ complete', async () => {
    process.env.UNIFIED_STORE_PG_URL = PG_URL;
    mocks.query.mockResolvedValue({
      rows: [{ key: CHANNEL_BACKFILL_META_KEY, value: '2026-10-27T18:00:00.000Z' }],
    });
    await refreshBackfillMarkers(true);
    expect(getBackfillMarkerState('channel')).toBe('complete');
    // The other scope keeps its own answer.
    expect(getBackfillMarkerState('dashboard')).toBe('absent');
  });

  test('both markers present ⇒ both scopes complete (ONE query)', async () => {
    process.env.UNIFIED_STORE_PG_URL = PG_URL;
    mocks.query.mockResolvedValue({
      rows: [
        { key: CHANNEL_BACKFILL_META_KEY, value: '2026-10-27T18:00:00.000Z' },
        { key: DASHBOARD_BACKFILL_META_KEY, value: '2026-10-27T18:05:00.000Z' },
      ],
    });
    await refreshBackfillMarkers(true);
    expect(mocks.query).toHaveBeenCalledTimes(1);
    expect(getBackfillMarkerState('channel')).toBe('complete');
    expect(getBackfillMarkerState('dashboard')).toBe('complete');
  });

  test('an empty marker value does NOT count as complete', async () => {
    process.env.UNIFIED_STORE_PG_URL = PG_URL;
    mocks.query.mockResolvedValue({
      rows: [{ key: CHANNEL_BACKFILL_META_KEY, value: '   ' }],
    });
    await refreshBackfillMarkers(true);
    expect(getBackfillMarkerState('channel')).toBe('absent');
  });

  test('a failing lookup ⇒ absent (the fail-safe direction), and the client is closed', async () => {
    process.env.UNIFIED_STORE_PG_URL = PG_URL;
    mocks.query.mockRejectedValue(new Error('relation "roosync_store_meta" does not exist'));
    await refreshBackfillMarkers(true);
    expect(getBackfillMarkerState('channel')).toBe('absent');
    expect(getBackfillMarkerState('dashboard')).toBe('absent');
    expect(mocks.end).toHaveBeenCalled();
  });

  test('a failing CONNECT ⇒ absent, and the client is closed anyway', async () => {
    process.env.UNIFIED_STORE_PG_URL = PG_URL;
    mocks.connect.mockRejectedValue(new Error('connect ECONNREFUSED'));
    await refreshBackfillMarkers(true);
    expect(getBackfillMarkerState('channel')).toBe('absent');
    expect(mocks.end).toHaveBeenCalled();
  });

  test('the lookup is bounded: a fresh cache issues NO query on the next read', async () => {
    process.env.UNIFIED_STORE_PG_URL = PG_URL;
    await refreshBackfillMarkers(true);
    const callsAfterRefresh = mocks.query.mock.calls.length;
    // Ten gate consultations, same TTL window: no extra query.
    for (let i = 0; i < 10; i++) getBackfillMarkerState('channel');
    expect(mocks.query.mock.calls.length).toBe(callsAfterRefresh);
  });

  test('a stale cache triggers exactly ONE new lookup', async () => {
    process.env.UNIFIED_STORE_PG_URL = PG_URL;
    process.env.UNIFIED_STORE_BACKFILL_MARKER_TTL_MS = '1';
    await refreshBackfillMarkers(true);
    const before = mocks.query.mock.calls.length;
    // Let the 1 ms TTL expire — deterministic, not a race with the clock.
    await new Promise((resolve) => setTimeout(resolve, 10));
    getBackfillMarkerState('channel');
    getBackfillMarkerState('channel');
    getBackfillMarkerState('dashboard');
    await new Promise((resolve) => setTimeout(resolve, 20));
    // One refresh for the three consultations (the in-flight guard suppresses
    // the other two).
    expect(mocks.query.mock.calls.length).toBe(before + 1);
  });

  test('the TTL is configurable and defaults to 5 minutes', () => {
    expect(backfillMarkerTtlMs()).toBe(300_000);
    process.env.UNIFIED_STORE_BACKFILL_MARKER_TTL_MS = '1000';
    expect(backfillMarkerTtlMs()).toBe(1000);
    process.env.UNIFIED_STORE_BACKFILL_MARKER_TTL_MS = 'not-a-number';
    expect(backfillMarkerTtlMs()).toBe(300_000);
  });

  describe('a failed refresh never downgrades a proven complete (#4131, ai-01 01/11 16:43-16:57Z)', () => {
    async function proveBothComplete(): Promise<void> {
      process.env.UNIFIED_STORE_PG_URL = PG_URL;
      mocks.query.mockResolvedValue({
        rows: [
          { key: CHANNEL_BACKFILL_META_KEY, value: '2026-10-27T18:00:00.000Z' },
          { key: DASHBOARD_BACKFILL_META_KEY, value: '2026-10-27T18:05:00.000Z' },
        ],
      });
      await refreshBackfillMarkers(true);
      expect(getBackfillMarkerState('channel')).toBe('complete');
      expect(getBackfillMarkerState('dashboard')).toBe('complete');
    }

    test('a failing query after a proof keeps both scopes complete', async () => {
      await proveBothComplete();
      mocks.query.mockReset().mockRejectedValue(new Error('Connection terminated unexpectedly'));
      await refreshBackfillMarkers(true);
      expect(getBackfillMarkerState('channel')).toBe('complete');
      expect(getBackfillMarkerState('dashboard')).toBe('complete');
      expect(mocks.end).toHaveBeenCalled();
    });

    test('a failing CONNECT after a proof keeps the scope complete', async () => {
      await proveBothComplete();
      mocks.connect.mockReset().mockRejectedValue(new Error('connect ETIMEDOUT'));
      await refreshBackfillMarkers(true);
      expect(getBackfillMarkerState('channel')).toBe('complete');
    });

    test('only the proven scope is kept — an absent one stays absent', async () => {
      process.env.UNIFIED_STORE_PG_URL = PG_URL;
      mocks.query.mockResolvedValue({
        rows: [{ key: CHANNEL_BACKFILL_META_KEY, value: '2026-10-27T18:00:00.000Z' }],
      });
      await refreshBackfillMarkers(true);
      mocks.query.mockReset().mockRejectedValue(new Error('Connection terminated unexpectedly'));
      await refreshBackfillMarkers(true);
      expect(getBackfillMarkerState('channel')).toBe('complete');
      expect(getBackfillMarkerState('dashboard')).toBe('absent');
    });

    test('a SUCCESSFUL lookup that no longer finds the marker still closes the scope', async () => {
      await proveBothComplete();
      mocks.query.mockReset().mockRejectedValue(new Error('Connection terminated unexpectedly'));
      await refreshBackfillMarkers(true);
      mocks.query.mockReset().mockResolvedValue({ rows: [] });
      await refreshBackfillMarkers(true);
      expect(getBackfillMarkerState('channel')).toBe('absent');
      expect(getBackfillMarkerState('dashboard')).toBe('absent');
    });

    test('the kept state stays bounded: a failed refresh restarts the TTL, no query storm while PG is down', async () => {
      // Only Date is faked: the clock cannot cross the TTL behind the test's
      // back on a loaded runner, while promises and setTimeout stay real.
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(new Date('2026-11-01T16:43:00.000Z'));
        process.env.UNIFIED_STORE_BACKFILL_MARKER_TTL_MS = '200';
        await proveBothComplete();
        // Let the proof go stale, so only the failed refresh can make it fresh.
        vi.setSystemTime(Date.now() + 250);
        mocks.query.mockReset().mockRejectedValue(new Error('Connection terminated unexpectedly'));
        await refreshBackfillMarkers(true);
        const afterFailure = mocks.query.mock.calls.length;
        for (let i = 0; i < 10; i++) getBackfillMarkerState('channel');
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(mocks.query.mock.calls.length).toBe(afterFailure);
        expect(getBackfillMarkerState('channel')).toBe('complete');
      } finally {
        vi.useRealTimers();
      }
    });

    test('a failed lookup logs the failure, never "marker absent" — only a successful lookup does', async () => {
      const markerAbsentLines = () =>
        mocks.info.mock.calls.filter(([line]) => String(line).includes("marker in PG")).length;
      process.env.UNIFIED_STORE_PG_URL = PG_URL;
      mocks.query.mockRejectedValue(new Error('connect ECONNREFUSED'));
      await refreshBackfillMarkers(true);
      expect(getBackfillMarkerState('channel')).toBe('absent');
      expect(mocks.warn).toHaveBeenCalledTimes(1);
      expect(markerAbsentLines()).toBe(0);
      // Control: the same scope after a SUCCESSFUL empty lookup does say it.
      resetBackfillMarkerCache();
      mocks.query.mockReset().mockResolvedValue({ rows: [] });
      await refreshBackfillMarkers(true);
      expect(markerAbsentLines()).toBe(2);
    });

    test('the channel PG-primary gate stays ON through a failed refresh', async () => {
      const { isChannelPgPrimaryEnabled, isDashboardPgPrimaryEnabled } = await import('../src/services/unified-store/pg-read-gates.js');
      delete process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY;
      delete process.env.UNIFIED_STORE_DASHBOARD_PG_PRIMARY;
      delete process.env.UNIFIED_STORE_DUAL_WRITE;
      await proveBothComplete();
      expect(isChannelPgPrimaryEnabled()).toBe(true);
      mocks.query.mockReset().mockRejectedValue(new Error('Connection terminated unexpectedly'));
      await refreshBackfillMarkers(true);
      expect(isChannelPgPrimaryEnabled()).toBe(true);
      expect(isDashboardPgPrimaryEnabled()).toBe(true);
    });
  });

  describe('lookup budget (#4131, ai-01 02/11 07:10:26Z)', () => {
    const budgetOf = (index: number) => {
      const config = mocks.configs[index] as { connectionTimeoutMillis?: number; statement_timeout?: number };
      return [config?.connectionTimeoutMillis, config?.statement_timeout];
    };

    test('the default lookup keeps the 3 s request-path budget, on connect AND statement', async () => {
      process.env.UNIFIED_STORE_PG_URL = PG_URL;
      expect(BACKFILL_MARKER_LOOKUP_TIMEOUT_MS).toBe(3_000);
      await refreshBackfillMarkers(true);
      expect(budgetOf(0)).toEqual([3_000, 3_000]);
      resetBackfillMarkerCache();
      await ensureBackfillMarkersFresh();
      expect(budgetOf(1)).toEqual([3_000, 3_000]);
    });

    test('ensureBackfillMarkersFresh passes a caller budget to the lookup client', async () => {
      process.env.UNIFIED_STORE_PG_URL = PG_URL;
      mocks.query.mockResolvedValue({
        rows: [{ key: CHANNEL_BACKFILL_META_KEY, value: '2026-10-27T18:00:00.000Z' }],
      });
      await ensureBackfillMarkersFresh({ timeoutMs: 15_000 });
      expect(mocks.configs).toHaveLength(1);
      expect(budgetOf(0)).toEqual([15_000, 15_000]);
      expect(getBackfillMarkerState('channel')).toBe('complete');
    });

    // ms#1625 review: a gate consulted before the CLI's await starts a 3 s
    // refresh; joining it would hand the CLI the very miss it widened against.
    test('a larger caller budget does not join a shorter lookup in flight', async () => {
      process.env.UNIFIED_STORE_PG_URL = PG_URL;
      let releaseShort: () => void = () => {};
      let releaseLong: () => void = () => {};
      mocks.connect
        .mockImplementationOnce(() => new Promise<void>((resolve) => { releaseShort = resolve; }))
        .mockImplementationOnce(() => new Promise<void>((resolve) => { releaseLong = resolve; }));
      mocks.query.mockResolvedValue({
        rows: [{ key: CHANNEL_BACKFILL_META_KEY, value: '2026-10-27T18:00:00.000Z' }],
      });
      const short = refreshBackfillMarkers();
      await vi.waitFor(() => expect(mocks.connect).toHaveBeenCalledTimes(1));
      const long = ensureBackfillMarkersFresh({ timeoutMs: 15_000 });
      await vi.waitFor(() => expect(mocks.connect).toHaveBeenCalledTimes(2));
      expect(budgetOf(0)).toEqual([3_000, 3_000]);
      expect(budgetOf(1)).toEqual([15_000, 15_000]);
      // The short lookup ending first must not unregister the long one: a
      // third caller with the same budget still joins it.
      releaseShort();
      await short;
      const joined = refreshBackfillMarkers(false, 15_000);
      releaseLong();
      await Promise.all([long, joined]);
      expect(mocks.configs).toHaveLength(2);
      expect(getBackfillMarkerState('channel')).toBe('complete');
    });

    test('an equal budget joins the lookup in flight (one observer per condition)', async () => {
      process.env.UNIFIED_STORE_PG_URL = PG_URL;
      let releaseShort: () => void = () => {};
      mocks.connect.mockImplementationOnce(() => new Promise<void>((resolve) => { releaseShort = resolve; }));
      const short = refreshBackfillMarkers();
      await vi.waitFor(() => expect(mocks.connect).toHaveBeenCalledTimes(1));
      const joined = ensureBackfillMarkersFresh();
      releaseShort();
      await Promise.all([short, joined]);
      expect(mocks.configs).toHaveLength(1);
    });

    test('a fresh cache issues no lookup, whatever the budget', async () => {
      process.env.UNIFIED_STORE_PG_URL = PG_URL;
      await refreshBackfillMarkers(true);
      await ensureBackfillMarkersFresh({ timeoutMs: 15_000 });
      expect(mocks.configs).toHaveLength(1);
      expect(budgetOf(0)).toEqual([3_000, 3_000]);
    });
  });

  test('the forced state (test seam) is returned as-is', () => {
    setBackfillMarkerState('channel', 'complete');
    expect(getBackfillMarkerState('channel')).toBe('complete');
    setBackfillMarkerState('channel', 'absent');
    expect(getBackfillMarkerState('channel')).toBe('absent');
  });

  describe('a FAILED lookup is retried soon, not after the full TTL (#5859, ai-01 27/12 10:03-10:08Z)', () => {
    beforeEach(() => {
      delete process.env.UNIFIED_STORE_BACKFILL_MARKER_RETRY_MS;
    });

    afterEach(() => {
      delete process.env.UNIFIED_STORE_BACKFILL_MARKER_RETRY_MS;
      vi.useRealTimers();
    });

    test('the retry delay defaults to 15 s and is configurable', () => {
      expect(backfillMarkerFailureRetryMs()).toBe(15_000);
      process.env.UNIFIED_STORE_BACKFILL_MARKER_RETRY_MS = '2000';
      expect(backfillMarkerFailureRetryMs()).toBe(2000);
      process.env.UNIFIED_STORE_BACKFILL_MARKER_RETRY_MS = 'nope';
      expect(backfillMarkerFailureRetryMs()).toBe(15_000);
    });

    test('first lookup fails, second succeeds: complete within the short delay', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-27T10:04:00.000Z'));
      process.env.UNIFIED_STORE_PG_URL = PG_URL;
      mocks.query.mockRejectedValue(new Error('connect ECONNREFUSED'));
      await refreshBackfillMarkers(true);
      expect(getBackfillMarkerState('channel')).toBe('absent');
      expect(mocks.query).toHaveBeenCalledTimes(1);
      expect(isBackfillMarkerUnprovenAfterFailure('channel')).toBe(true);

      // Before the retry delay: no new lookup.
      vi.setSystemTime(Date.now() + 5_000);
      await ensureBackfillMarkersFresh();
      expect(mocks.query).toHaveBeenCalledTimes(1);

      // 16 s after the failure — far inside the 300 s TTL — the lookup runs again.
      vi.setSystemTime(Date.now() + 16_000);
      mocks.query.mockReset().mockResolvedValue({
        rows: [{ key: CHANNEL_BACKFILL_META_KEY, value: '2026-10-27T18:00:00.000Z' }],
      });
      await ensureBackfillMarkersFresh();
      expect(mocks.query).toHaveBeenCalledTimes(1);
      expect(getBackfillMarkerState('channel')).toBe('complete');
      expect(isBackfillMarkerUnprovenAfterFailure('channel')).toBe(false);
    });

    test('a SERVED "no marker" answer keeps the full TTL — no lookup before it', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-27T10:04:00.000Z'));
      process.env.UNIFIED_STORE_PG_URL = PG_URL;
      // A successful lookup that finds nothing: an answer, not a failure.
      await refreshBackfillMarkers(true);
      expect(getBackfillMarkerState('channel')).toBe('absent');
      expect(isBackfillMarkerUnprovenAfterFailure('channel')).toBe(false);
      expect(mocks.query).toHaveBeenCalledTimes(1);

      // Past the 15 s retry delay, still inside the 300 s TTL: no lookup.
      vi.setSystemTime(Date.now() + 60_000);
      await ensureBackfillMarkersFresh();
      expect(mocks.query).toHaveBeenCalledTimes(1);

      // Past the TTL the answer is looked up again.
      vi.setSystemTime(Date.now() + 250_000);
      await ensureBackfillMarkersFresh();
      expect(mocks.query).toHaveBeenCalledTimes(2);
    });

    test('the file-copy notice names the newest served item while unproven after a failure', async () => {
      process.env.UNIFIED_STORE_PG_URL = PG_URL;
      mocks.query.mockRejectedValue(new Error('connect ECONNREFUSED'));
      await refreshBackfillMarkers(true);
      const notice = formatBackfillFileCopyNotice('channel', '2026-12-27T08:25:00.000Z');
      expect(notice).toContain('Copie fichier');
      expect(notice).toContain('2026-12-27T08:25:00.000Z');
      expect(notice).toContain('15 s');
      // Without a served item the notice still says the copy is served.
      expect(formatBackfillFileCopyNotice('channel', null)).toContain('Copie fichier');
      // A Date is rendered as ISO.
      expect(formatBackfillFileCopyNotice('channel', new Date('2026-12-27T08:25:00.000Z')))
        .toContain('2026-12-27T08:25:00.000Z');
      // The other scope was not the one served.
      expect(formatBackfillFileCopyNotice('dashboard', '2026-12-27T08:25:00.000Z'))
        .toContain('Copie fichier');
    });

    test('the notice is ABSENT once PG serves — and when there is no PG URL', async () => {
      // No PG URL: file copy is the only surface, nothing to warn about.
      expect(formatBackfillFileCopyNotice('channel', '2026-12-27T08:25:00.000Z')).toBeNull();

      process.env.UNIFIED_STORE_PG_URL = PG_URL;
      mocks.query.mockRejectedValue(new Error('connect ECONNREFUSED'));
      await refreshBackfillMarkers(true);
      expect(formatBackfillFileCopyNotice('channel', '2026-12-27T08:25:00.000Z')).toContain('Copie fichier');

      // PG answers with the marker: the scope is proven, the line disappears.
      mocks.query.mockReset().mockResolvedValue({
        rows: [{ key: CHANNEL_BACKFILL_META_KEY, value: '2026-10-27T18:00:00.000Z' }],
      });
      await refreshBackfillMarkers(true);
      expect(getBackfillMarkerState('channel')).toBe('complete');
      expect(formatBackfillFileCopyNotice('channel', '2026-12-27T08:25:00.000Z')).toBeNull();

      // PG answers "no marker": also an answer, not a failure — no line.
      resetBackfillMarkerCache();
      mocks.query.mockReset().mockResolvedValue({ rows: [] });
      await refreshBackfillMarkers(true);
      expect(formatBackfillFileCopyNotice('channel', '2026-12-27T08:25:00.000Z')).toBeNull();
    });

    test('the READ-serving wrapper is silent while the read gate of the scope is open (#5859, last case)', async () => {
      const GATE_FLAGS = [
        'UNIFIED_STORE_DUAL_WRITE',
        'UNIFIED_STORE_CHANNEL_READ_PG',
        'UNIFIED_STORE_CHANNEL_PG_PRIMARY',
        'UNIFIED_STORE_DASHBOARD_READ_PG',
        'UNIFIED_STORE_DASHBOARD_PG_PRIMARY',
      ];
      const saved = Object.fromEntries(GATE_FLAGS.map((k) => [k, process.env[k]]));
      const newest = '2026-12-27T08:25:00.000Z';
      try {
        process.env.UNIFIED_STORE_PG_URL = PG_URL;
        mocks.query.mockRejectedValue(new Error('connect ECONNREFUSED'));
        await refreshBackfillMarkers(true);

        // Flags unset, marker unproven: the read goes to the file copy — the line is served.
        expect(formatBackfillFileCopyNoticeForRead('channel', newest)).toContain('Copie fichier');
        expect(formatBackfillFileCopyNoticeForRead('dashboard', newest)).toContain('Copie fichier');

        // Explicit READ_PG: the read goes to PostgreSQL — no line, for that scope only.
        process.env.UNIFIED_STORE_CHANNEL_READ_PG = '1';
        expect(formatBackfillFileCopyNoticeForRead('channel', newest)).toBeNull();
        expect(formatBackfillFileCopyNoticeForRead('dashboard', newest)).toContain('Copie fichier');
        delete process.env.UNIFIED_STORE_CHANNEL_READ_PG;

        // An explicit PG_PRIMARY implies the read gate.
        process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY = '1';
        expect(formatBackfillFileCopyNoticeForRead('channel', newest)).toBeNull();
        delete process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY;

        // Same two flags for the dashboard scope.
        process.env.UNIFIED_STORE_DASHBOARD_READ_PG = '1';
        expect(formatBackfillFileCopyNoticeForRead('dashboard', newest)).toBeNull();
        delete process.env.UNIFIED_STORE_DASHBOARD_READ_PG;
        process.env.UNIFIED_STORE_DASHBOARD_PG_PRIMARY = '1';
        expect(formatBackfillFileCopyNoticeForRead('dashboard', newest)).toBeNull();
        delete process.env.UNIFIED_STORE_DASHBOARD_PG_PRIMARY;

        // The gate closed again (explicit '0'): the file copy serves, the line is back.
        process.env.UNIFIED_STORE_DASHBOARD_READ_PG = '0';
        expect(formatBackfillFileCopyNoticeForRead('dashboard', newest)).toContain('Copie fichier');
      } finally {
        for (const k of GATE_FLAGS) {
          if (saved[k] === undefined) delete process.env[k];
          else process.env[k] = saved[k];
        }
      }
    });
  });
});
