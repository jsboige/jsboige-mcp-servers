/**
 * #5295 volet 2 (roo-extensions #5509) — the `msg:` death probe's entry read:
 * the statements the concrete reader sends, on a stubbed pool (no PostgreSQL
 * here — the shapes, the parameters and the mapping; the opt-in e2e of #5382
 * is the pattern for a real store).
 *
 * What is pinned, and why: the reply predicate is the structured link ALONE.
 * A first version also counted a later row of the lane whose BODY named the
 * id (`position($6 in content) > 0`). A re-post of the `ASK-USER` entry
 * names the id it replaces without answering any of its questions: every
 * question of the entry would have read `CADUQUE` (structural review of
 * ms#2268). A false `CADUQUE` is the unsafe direction — the body leg stays
 * out, and this file says so.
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

const ENTRY = 'po2024-ask-user-20261215T2314Z';
const ENTRY_ROW = {
  id: 4211,
  author_machine: 'myia-po-2024',
  author_workspace: 'roo-extensions',
  created_at: new Date('2026-12-15T23:14:00.000Z'),
};

describe('PgUnifiedStoreReader entry read (#5295 volet 2) — statements and mapping', () => {
  const reader = new PgUnifiedStoreReader({ connectionString: 'postgres://t:t@localhost:5432/x' });

  // Warm the pool once — init() pings via client.query('SELECT 1'), which
  // must not consume a test's mockResolvedValueOnce.
  beforeAll(async () => {
    await reader.init();
  });

  beforeEach(() => {
    mockQuery.mockReset().mockResolvedValue({ rows: [] });
    // mockConnect closes over mockQuery — re-establish after the resets (same
    // pattern as dashboard-retirement-store.test.ts).
    mockConnect.mockReset().mockResolvedValue({ query: mockQuery, release: vi.fn() });
  });

  test('unknown entry: { found: false }, ONE statement, by the (key, message_id) pair', async () => {
    await expect(reader.getRooSyncDashboardEntryRead('global', 'no-such-id'))
      .resolves.toEqual({ found: false });
    expect(mockQuery).toHaveBeenCalledTimes(1);
    const call = mockQuery.mock.calls[0];
    expect(String(call[0])).toContain('WHERE dashboard_key = $1 AND message_id = $2');
    expect(call[1]).toEqual(['global', 'no-such-id']);
  });

  test('known entry: the reply is the structured link alone — reply_to, no body leg', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [ENTRY_ROW] })
      .mockResolvedValueOnce({ rows: [{ replied: true }] });
    await expect(reader.getRooSyncDashboardEntryRead('global', ENTRY))
      .resolves.toEqual({ found: true, replied: true });
    expect(mockQuery).toHaveBeenCalledTimes(2);
    const call = mockQuery.mock.calls[1];
    const sql = String(call[0]);
    expect(sql).toContain('reply_to = $6');
    // The body leg of the first version: any later row of the lane NAMING the
    // id (a re-post of the entry) read as a reply.
    expect(sql).not.toMatch(/position\s*\(/);
    expect(sql).not.toContain('content');
    // Same lane, later rows only.
    expect(sql).toContain('author_machine = $2');
    expect(sql).toContain('author_workspace = $3');
    expect(sql).toContain('(created_at, id) > ($4::timestamptz, $5::bigint)');
    expect(call[1]).toEqual(['global', 'myia-po-2024', 'roo-extensions', ENTRY_ROW.created_at, 4211, ENTRY]);
  });

  test('known entry, no reply: { found: true, replied: false } — VIVANTE material, not INDÉTERMINÉE', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [ENTRY_ROW] })
      .mockResolvedValueOnce({ rows: [{ replied: false }] });
    await expect(reader.getRooSyncDashboardEntryRead('global', ENTRY))
      .resolves.toEqual({ found: true, replied: false });
  });

  test('a reply statement that returns no row is not read as a reply', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [ENTRY_ROW] })
      .mockResolvedValueOnce({ rows: [] });
    await expect(reader.getRooSyncDashboardEntryRead('global', ENTRY))
      .resolves.toEqual({ found: true, replied: false });
  });
});
