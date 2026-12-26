/**
 * #2431 (jsboige-mcp-servers) — machine presence read from PG: the store seam.
 *
 * `readDashboardMachineLastSeenFromPg` is what `resolveMachinePresence`
 * (utils/machine-presence.ts) calls, and what both presence surfaces of the
 * seat consume (get-status.ts — also served by roosync_inventory type="status"
 * — and inventory.ts type="machines"). Contract:
 *   - gate off / reader null / PG failure / hang past the dedicated budget
 *     → null: the caller falls back to the GDrive mirror and names the source;
 *     it never throws, and never answers "no machine" for an unreachable store;
 *   - an EMPTY map is a VALID answer (store reachable, no rows) — distinct
 *     from null;
 *   - keys are normalized by the mirror parser's own rule
 *     (`normalizeDashboardMachineId`), so a machine is classified under the
 *     same key whichever surface answered.
 *
 * The instrument family is pinned too: `[presence-pg]`, NOT `[dashboard-pg]`
 * — the #4304 dashboard PG/file ratio counts the latter.
 *
 * Reader factory mocked so no Postgres is needed (pattern of
 * dashboard-key-listing.test.ts). The concrete statement is pinned in
 * roosync-dashboard-presence-reader.test.ts.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

let readerIsNull = false;

const mockGetRooSyncDashboardMachineLastSeen = vi.fn().mockResolvedValue([]);

vi.mock('../reader-factory.js', () => ({
  getUnifiedStoreReader: () => ({
    isNull: () => readerIsNull,
    getRooSyncDashboardMachineLastSeen: mockGetRooSyncDashboardMachineLastSeen,
  }),
  resetReaderInstance: vi.fn(),
}));

vi.mock('../writer-factory.js', () => ({
  getUnifiedStoreWriter: () => ({}),
  resetWriterInstance: vi.fn(),
}));

const { mockLoggerWarn, mockLoggerInfo } = vi.hoisted(() => ({
  mockLoggerWarn: vi.fn(),
  mockLoggerInfo: vi.fn(),
}));

vi.mock('@vibesync/core/utils/logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: mockLoggerInfo,
    warn: mockLoggerWarn,
    error: vi.fn(),
  }),
}));

import { readDashboardMachineLastSeenFromPg } from '../roosync-dashboard-store.js';

beforeEach(() => {
  vi.clearAllMocks();
  readerIsNull = false;
  mockGetRooSyncDashboardMachineLastSeen.mockReset().mockResolvedValue([]);
  // Gate on by default — every presence test runs under the read gate; the
  // gate-off contract has its own dedicated tests.
  process.env.UNIFIED_STORE_DASHBOARD_READ_PG = '1';
  process.env.UNIFIED_STORE_PG_URL = 'postgres://t:t@localhost:5432/x';
});

afterEach(() => {
  delete process.env.UNIFIED_STORE_DASHBOARD_READ_PG;
  delete process.env.UNIFIED_STORE_PG_URL;
  vi.useRealTimers();
});

// ─── null contract: no PG story → the mirror answers ────────────────────────

describe('readDashboardMachineLastSeenFromPg — null contract (fallback to the mirror)', () => {
  test('gate off → null, reader never called', async () => {
    process.env.UNIFIED_STORE_DASHBOARD_READ_PG = '0';
    await expect(readDashboardMachineLastSeenFromPg()).resolves.toBeNull();
    expect(mockGetRooSyncDashboardMachineLastSeen).not.toHaveBeenCalled();
  });

  test('gate unset + no PG URL → null, reader never called (a seat without PG sees no change)', async () => {
    delete process.env.UNIFIED_STORE_DASHBOARD_READ_PG;
    delete process.env.UNIFIED_STORE_PG_URL;
    await expect(readDashboardMachineLastSeenFromPg()).resolves.toBeNull();
    expect(mockGetRooSyncDashboardMachineLastSeen).not.toHaveBeenCalled();
  });

  test('reader null → null', async () => {
    readerIsNull = true;
    await expect(readDashboardMachineLastSeenFromPg()).resolves.toBeNull();
    expect(mockGetRooSyncDashboardMachineLastSeen).not.toHaveBeenCalled();
  });

  test('PG unreachable (the decision\'s "PG down" case) → null + warn, never a throw', async () => {
    mockGetRooSyncDashboardMachineLastSeen.mockRejectedValue(
      Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' })
    );
    await expect(readDashboardMachineLastSeenFromPg()).resolves.toBeNull();
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      expect.stringContaining('[presence-pg] aggregate failed'),
      expect.objectContaining({ error: expect.stringContaining('connection refused') })
    );
  });

  test('hang past the dedicated presence budget (5s) → null + warn (bounded race)', async () => {
    vi.useFakeTimers();
    mockGetRooSyncDashboardMachineLastSeen.mockReturnValue(new Promise(() => {}));
    const pending = readDashboardMachineLastSeenFromPg();
    await vi.advanceTimersByTimeAsync(4999);
    // Not yet: a slow store still gets its whole budget.
    let settled = false;
    void pending.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBeNull();
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      expect.stringContaining('[presence-pg] aggregate timed out after 5000ms')
    );
  });

  test('a slow answer inside the budget is served, not dropped', async () => {
    vi.useFakeTimers();
    let resolveRows!: (rows: Array<{ author_machine: string; last_seen: string }>) => void;
    mockGetRooSyncDashboardMachineLastSeen.mockReturnValue(
      new Promise<Array<{ author_machine: string; last_seen: string }>>((resolve) => { resolveRows = resolve; })
    );
    const pending = readDashboardMachineLastSeenFromPg();
    await vi.advanceTimersByTimeAsync(4000);
    resolveRows([{ author_machine: 'myia-web1', last_seen: '2026-12-26T10:00:00.000Z' }]);
    await vi.advanceTimersByTimeAsync(0);
    await expect(pending).resolves.toEqual(new Map([['myia-web1', '2026-12-26T10:00:00.000Z']]));
    expect(mockLoggerWarn).not.toHaveBeenCalled();
  });

  test('the timer of a served read is released (no handle left to the 5s deadline)', async () => {
    vi.useFakeTimers();
    expect(vi.getTimerCount()).toBe(0);
    await readDashboardMachineLastSeenFromPg();
    expect(vi.getTimerCount()).toBe(0);
  });
});

// ─── served from PG: keys speak the mirror's language ───────────────────────

describe('readDashboardMachineLastSeenFromPg — served from PG', () => {
  test('empty journal is a VALID answer (empty map) — NOT null', async () => {
    await expect(readDashboardMachineLastSeenFromPg()).resolves.toEqual(new Map());
    expect(mockLoggerWarn).not.toHaveBeenCalled();
  });

  test('keys are normalized like the mirror parser: lowercase, cut on `:` and `|`, `myia-` only', async () => {
    mockGetRooSyncDashboardMachineLastSeen.mockResolvedValue([
      { author_machine: 'myia-web1', last_seen: '2026-12-26T10:00:00.000Z' },
      // broken-case row of the journal
      { author_machine: 'MYIA-Web2', last_seen: '2026-12-26T10:01:00.000Z' },
      // pre-v3 author format fossilized in old rows (#3695)
      { author_machine: 'myia-po-2024:roo-extensions|C:/dev/x', last_seen: '2026-12-26T10:02:00.000Z' },
      // a system author is not a fleet machine
      { author_machine: 'system', last_seen: '2026-12-26T10:03:00.000Z' },
      { author_machine: 'test-machine', last_seen: '2026-12-26T10:04:00.000Z' },
    ]);
    await expect(readDashboardMachineLastSeenFromPg()).resolves.toEqual(
      new Map([
        ['myia-web1', '2026-12-26T10:00:00.000Z'],
        ['myia-web2', '2026-12-26T10:01:00.000Z'],
        ['myia-po-2024', '2026-12-26T10:02:00.000Z'],
      ])
    );
  });

  test('two rows normalizing to one key keep the newest', async () => {
    mockGetRooSyncDashboardMachineLastSeen.mockResolvedValue([
      { author_machine: 'myia-po-2025', last_seen: '2026-12-26T10:00:00.000Z' },
      { author_machine: 'MyIA-PO-2025', last_seen: '2026-12-26T09:00:00.000Z' },
    ]);
    await expect(readDashboardMachineLastSeenFromPg()).resolves.toEqual(
      new Map([['myia-po-2025', '2026-12-26T10:00:00.000Z']])
    );
  });

  test('instrument: a `[presence-pg] … served from PG` line — never a `[dashboard-pg]` line (#4304 ratio untouched)', async () => {
    mockGetRooSyncDashboardMachineLastSeen.mockResolvedValue([
      { author_machine: 'myia-web1', last_seen: '2026-12-26T10:00:00.000Z' },
      { author_machine: 'system', last_seen: '2026-12-26T10:03:00.000Z' },
    ]);
    await readDashboardMachineLastSeenFromPg();
    const emitted = mockLoggerInfo.mock.calls.map(call => String(call[0])).join('\n');
    expect(emitted).toContain('[presence-pg] machine presence served from PG');
    expect(emitted).toContain('2 author rows, 1 machines');
    expect(emitted).not.toContain('[dashboard-pg]');
  });
});
