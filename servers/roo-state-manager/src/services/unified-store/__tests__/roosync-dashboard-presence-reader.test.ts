/**
 * #2431 (jsboige-mcp-servers) — the statements the concrete reader sends for
 * machine presence, on a stubbed pool (no PostgreSQL here — the shape, the
 * parameters and the mapping; the opt-in e2e of #5382 is the pattern for a
 * real store).
 *
 * What is pinned, and why: the decision of 25/12 asks for ONE aggregate query
 * over the journal — "no per-dashboard read". A seat whose GDrive mirror is
 * disabled appends to PG only, so:
 *   - no `dashboard_key` predicate (every dashboard, not the observer's own);
 *   - no `archived_at` predicate (archived rows are the permanent record — a
 *     machine whose every message was condensed out is still "seen");
 *   - no body column (the `content` of 170k rows is not presence);
 *   - no parameter: one statement, the same for every caller.
 */

import { describe, test, expect, beforeEach, beforeAll, vi } from 'vitest';

const mockQuery = vi.fn().mockResolvedValue({ rows: [] });
const mockConnect = vi.fn().mockResolvedValue({ query: mockQuery, release: vi.fn() });
const mockPool = { on: vi.fn(), connect: mockConnect, query: mockQuery, end: vi.fn() };

vi.mock('pg', () => ({ default: { Pool: vi.fn(() => mockPool) } }));

vi.mock('@vibesync/core/utils/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { PgUnifiedStoreReader } from '../PgUnifiedStoreReader.js';
import { NullUnifiedStoreReader } from '../UnifiedStoreReader.js';

describe('PgUnifiedStoreReader.getRooSyncDashboardMachineLastSeen (#2431) — statement and mapping', () => {
  const reader = new PgUnifiedStoreReader({ connectionString: 'postgres://t:t@localhost:5432/x' });

  // Warm the pool once — init() pings via client.query('SELECT 1'), which
  // must not consume a test's mockResolvedValue.
  beforeAll(async () => {
    await reader.init();
  });

  beforeEach(() => {
    mockQuery.mockReset().mockResolvedValue({ rows: [] });
    // mockConnect closes over mockQuery — re-establish after the resets.
    mockConnect.mockReset().mockResolvedValue({ query: mockQuery, release: vi.fn() });
  });

  test('ONE statement, no parameter: an aggregate over the WHOLE journal', async () => {
    await reader.getRooSyncDashboardMachineLastSeen();

    expect(mockQuery).toHaveBeenCalledTimes(1);
    const call = mockQuery.mock.calls[0];
    expect(call).toHaveLength(1); // no values — the statement is the same for every caller
    const sql = String(call[0]);

    expect(sql).toMatch(/SELECT\s+author_machine,\s*MAX\(created_at\)\s+AS\s+last_seen/);
    expect(sql).toContain('FROM roosync_dashboard_messages');
    expect(sql).toContain('GROUP BY author_machine');
    // No per-dashboard read, archived rows included, no body, no truncation.
    expect(sql).not.toMatch(/dashboard_key/i);
    expect(sql).not.toMatch(/archived_at/i);
    expect(sql).not.toMatch(/content/i);
    expect(sql).not.toMatch(/LIMIT/i);
    expect(sql).not.toMatch(/WHERE/i);
  });

  test('maps every author row: raw key, newest created_at as ISO', async () => {
    mockQuery.mockResolvedValue({
      rows: [
        { author_machine: 'myia-web1', last_seen: new Date('2026-12-26T10:00:00.000Z') },
        { author_machine: 'myia-ai-01', last_seen: new Date('2026-12-26T09:50:00.000Z') },
      ],
    });
    await expect(reader.getRooSyncDashboardMachineLastSeen()).resolves.toEqual([
      { author_machine: 'myia-web1', last_seen: '2026-12-26T10:00:00.000Z' },
      { author_machine: 'myia-ai-01', last_seen: '2026-12-26T09:50:00.000Z' },
    ]);
  });

  test('a driver that answers timestamps as strings still yields ISO 8601', async () => {
    mockQuery.mockResolvedValue({
      rows: [{ author_machine: 'myia-web1', last_seen: '2026-12-26T10:00:00.000+00:00' }],
    });
    await expect(reader.getRooSyncDashboardMachineLastSeen()).resolves.toEqual([
      { author_machine: 'myia-web1', last_seen: '2026-12-26T10:00:00.000Z' },
    ]);
  });

  test('an empty journal answers an empty array (a valid answer — not a failure)', async () => {
    await expect(reader.getRooSyncDashboardMachineLastSeen()).resolves.toEqual([]);
  });

  test('an unreachable store THROWS (the store seam reads that as "PG down" and falls back)', async () => {
    mockQuery.mockRejectedValue(Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }));
    await expect(reader.getRooSyncDashboardMachineLastSeen()).rejects.toThrow('connection refused');
  });

  test('the Null reader (no store on the seat) answers an empty array without a pool', async () => {
    await expect(new NullUnifiedStoreReader().getRooSyncDashboardMachineLastSeen()).resolves.toEqual([]);
  });
});
