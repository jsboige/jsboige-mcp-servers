/**
 * roo-extensions#5461 — OPT-IN e2e: a dashboard sync whose batch carries one
 * conflict key twice is written on a REAL PostgreSQL.
 *
 * Why opt-in: it needs a reachable PostgreSQL with the store's migrations
 * applied (001…014) — not true in CI. Enable with:
 *
 *   ROOSYNC_E2E_PG=1 ROOSYNC_E2E_PG_URL=postgres://… npx vitest run \
 *     src/services/unified-store/__tests__/roosync-dashboard-dedup.e2e.test.ts
 *
 * Why a dedicated URL variable: same reason as the pinned e2e (ms#2097 N6) —
 * UNIFIED_STORE_PG_URL is pinned to '' for every test (#4131 default-deny), so
 * a gate on it can never open under the shipped configs.
 *
 * What only a real server can say: a fake client takes any batch. PostgreSQL
 * does not — `INSERT … SELECT * FROM UNNEST(…) ON CONFLICT (dashboard_key,
 * message_id) DO UPDATE` that proposes one key twice is refused whole:
 *
 *   ERROR: ON CONFLICT DO UPDATE command cannot affect row a second time
 *   SQLSTATE 21000
 *
 * and the transaction with it — the dashboard row too. The error is not of
 * class 22, so the retry engine sends the same batch again, and it is refused
 * again: the sync never lands. Remove the deduplication in
 * `syncRooSyncDashboardTx` and test 1 fails with exactly that error in
 * `outcome.detail` — the mutation the issue asks for. Test 3 pins the premise
 * on the server itself, with the statement written out.
 *
 * Isolation: one throwaway dashboard `e2e-dedup-<pid>-<ts>`, deleted in
 * afterAll — its messages go with it (ON DELETE CASCADE, migration 002).
 *
 * @module services/unified-store/__tests__/roosync-dashboard-dedup.e2e.test
 */

import { describe, test, expect, afterAll } from 'vitest';
import pg from 'pg';
import { PgUnifiedStoreWriter } from '../PgUnifiedStoreWriter.js';
import type { RooSyncDashboardMessageRow, RooSyncDashboardRow } from '../types.js';

const E2E_URL = process.env.ROOSYNC_E2E_PG_URL ?? '';
const E2E_ENABLED = process.env.ROOSYNC_E2E_PG === '1' && E2E_URL !== '';

describe.skipIf(!E2E_ENABLED)('dashboard sync dedup e2e (roo-extensions#5461) — PostgreSQL réel', () => {
  const url = E2E_URL;
  const writer = new PgUnifiedStoreWriter({ connectionString: url, baseDelayMs: 0 });
  const raw = new pg.Client({ connectionString: url });
  const KEY = `e2e-dedup-${process.pid}-${Date.now()}`;
  const ID = `e2e:roo-extensions:ic-5461-${Date.now()}`;
  const OTHER_ID = `${ID}-other`;
  const REFUSAL = 'ON CONFLICT DO UPDATE command cannot affect row a second time';

  const dashboard: RooSyncDashboardRow = {
    key: KEY,
    type: 'workspace',
    machine_id: null,
    workspace: 'e2e',
    content: '# status\n',
    status_json: {},
  };

  function journalRow(messageId: string, content: string, createdAt: string): RooSyncDashboardMessageRow {
    return {
      dashboard_key: KEY,
      message_id: messageId,
      author_machine: 'e2e',
      author_workspace: 'e2e',
      content,
      tags: [],
      team_stage: null,
      reply_to: null,
      acknowledged_at: null,
      created_at: createdAt,
    };
  }

  async function storedMessages(): Promise<{ message_id: string; content: string }[]> {
    const result = await raw.query(
      `SELECT message_id, content FROM roosync_dashboard_messages
       WHERE dashboard_key = $1 ORDER BY message_id`,
      [KEY],
    );
    return result.rows;
  }

  afterAll(async () => {
    await raw.query('DELETE FROM roosync_dashboards WHERE key = $1', [KEY]).catch(() => {});
    await raw.end().catch(() => {});
    await writer.close().catch(() => {});
  });

  test('1. a batch that carries one message_id twice is written — once, with the LAST occurrence', async () => {
    await raw.connect();
    const fresh = await raw.query('SELECT 1 FROM roosync_dashboards WHERE key = $1', [KEY]);
    expect(fresh.rows, 'a dashboard nothing has written yet').toHaveLength(0);

    const outcome = await writer.syncRooSyncDashboardChecked(dashboard, [
      journalRow(ID, '[CLAIMED] first occurrence', '2026-12-16T10:00:00.000Z'),
      journalRow(OTHER_ID, '[REPLY] ack', '2026-12-16T10:01:00.000Z'),
      journalRow(ID, '[CLAIMED] last occurrence', '2026-12-16T10:00:00.000Z'),
    ]);

    // The live path: the batch lands, it is not refused and retried to exhaustion.
    expect(outcome).toEqual({ ok: true, reason: 'written' });
    expect(writer.getMetrics()).toMatchObject({ upsertsSuccess: 1, upsertsFailed: 0, dashboardDuplicatesDropped: 1 });

    // One row per conflict key, and the one kept is the last occurrence.
    expect(await storedMessages()).toEqual([
      { message_id: ID, content: '[CLAIMED] last occurrence' },
      { message_id: OTHER_ID, content: '[REPLY] ack' },
    ]);
    // The dashboard row was written in the same transaction (version is a
    // bigint: the driver hands it back as text).
    const row = await raw.query('SELECT version FROM roosync_dashboards WHERE key = $1', [KEY]);
    expect(row.rows).toHaveLength(1);
    expect(String(row.rows[0].version)).toBe('1');
  });

  test('2. the void variant lands the same batch, and a re-sync refreshes the kept row in place', async () => {
    await writer.syncRooSyncDashboard(dashboard, [
      journalRow(ID, '[CLAIMED] last occurrence, again', '2026-12-16T10:00:00.000Z'),
      journalRow(ID, '[CLAIMED] last occurrence, again', '2026-12-16T10:00:00.000Z'),
    ]);

    expect(await storedMessages()).toHaveLength(2);
    expect((await storedMessages()).find((m) => m.message_id === ID)?.content).toBe('[CLAIMED] last occurrence, again');
    const row = await raw.query('SELECT version FROM roosync_dashboards WHERE key = $1', [KEY]);
    expect(String(row.rows[0].version)).toBe('2');
  });

  test('3. the premise, on the server: the same statement with the key proposed twice is refused whole (SQLSTATE 21000)', async () => {
    // What `syncRooSyncDashboardTx` sends — here by hand, WITHOUT the
    // deduplication: one message_id under the same dashboard key, twice.
    const twice = [journalRow(`${ID}-twice`, 'first', '2026-12-16T11:00:00.000Z'), journalRow(`${ID}-twice`, 'last', '2026-12-16T11:00:00.000Z')];

    await expect(
      raw.query(
        `INSERT INTO roosync_dashboard_messages
           (dashboard_key, message_id, author_machine, author_workspace,
            content, tags, team_stage, reply_to, acknowledged_at, created_at)
         SELECT * FROM UNNEST(
           $1::text[], $2::text[], $3::text[], $4::text[],
           $5::text[], $6::jsonb[], $7::text[], $8::text[], $9::jsonb[], $10::timestamptz[]
         )
         ON CONFLICT (dashboard_key, message_id) DO UPDATE SET content = EXCLUDED.content`,
        [
          twice.map((m) => m.dashboard_key),
          twice.map((m) => m.message_id),
          twice.map((m) => m.author_machine),
          twice.map((m) => m.author_workspace),
          twice.map((m) => m.content),
          twice.map((m) => JSON.stringify(m.tags)),
          twice.map((m) => m.team_stage),
          twice.map((m) => m.reply_to),
          twice.map((m) => m.acknowledged_at),
          twice.map((m) => m.created_at),
        ],
      ),
    ).rejects.toMatchObject({ code: '21000', message: REFUSAL });

    // Nothing of the refused statement landed.
    expect((await storedMessages()).some((m) => m.message_id === `${ID}-twice`)).toBe(false);
  });
});
