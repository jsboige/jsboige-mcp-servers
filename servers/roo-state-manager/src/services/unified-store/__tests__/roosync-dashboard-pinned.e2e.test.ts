/**
 * ms#2097 review N6 — OPT-IN e2e: the pinned-block SQL exercised on a REAL
 * PostgreSQL (INSERT born archived, DISTINCT ON heads, advisory lock, caps).
 *
 * Why opt-in: it needs a reachable PostgreSQL with migration 002 applied — not
 * true in CI. Enable with:
 *
 *   ROOSYNC_E2E_PG=1 ROOSYNC_E2E_PG_URL=postgres://… npx vitest run \
 *     src/services/unified-store/__tests__/roosync-dashboard-pinned.e2e.test.ts
 *
 * Why a dedicated URL variable: UNIFIED_STORE_PG_URL is pinned to '' for every
 * test (#4131 default-deny — vitest.config.ts `env` AND tests/setup/jest.setup.js),
 * so a gate on it can never open under the shipped configs. ROOSYNC_E2E_PG_URL
 * is never in a seat `.env`: only an explicit operator export reaches it.
 *
 * Why it matters (po-2027's reading of the writer): only SQLSTATE class 22
 * leaves the circuit breaker alone. A defect only a real PG raises (class 42:
 * syntax, missing function) would count every pinned write as a database
 * outage — and an open breaker also cuts `append`. The fake-client tests
 * assert the SQL text; this file proves PG accepts it and returns what the
 * writer expects.
 *
 * Isolation: one throwaway dashboard row `e2e-pinned-<pid>-<ts>`, deleted in
 * afterAll — its messages go with it (ON DELETE CASCADE, migration 002).
 */

import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { PgUnifiedStoreWriter } from '../PgUnifiedStoreWriter.js';
import { PgUnifiedStoreReader } from '../PgUnifiedStoreReader.js';

const E2E_URL = process.env.ROOSYNC_E2E_PG_URL ?? '';
const E2E_ENABLED = process.env.ROOSYNC_E2E_PG === '1' && E2E_URL !== '';

describe.skipIf(!E2E_ENABLED)('pinned dashboard blocks e2e (ms#2097 N6) — PostgreSQL réel', () => {
  const url = E2E_URL;
  const writerA = new PgUnifiedStoreWriter({ connectionString: url });
  const writerB = new PgUnifiedStoreWriter({ connectionString: url });
  const reader = new PgUnifiedStoreReader({ connectionString: url });
  const raw = new pg.Client({ connectionString: url });

  const KEY = `e2e-pinned-${process.pid}-${Date.now()}`;
  let seq = 0;
  const input = (machine: string, content: string, over: Record<string, unknown> = {}) => ({
    dashboardKey: KEY,
    machine,
    workspace: 'e2e',
    content,
    messageId: `${machine}:e2e:pinned-e2e-${Date.now()}-${seq++}`,
    maxBlockBytes: 4096,
    maxDashboardBytes: 12800,
    staleDays: 7,
    ...over,
  });

  beforeAll(async () => {
    await raw.connect();
    await raw.query(
      `INSERT INTO roosync_dashboards (key, type, machine_id, workspace, content)
       VALUES ($1, 'workspace', 'e2e', 'e2e', '')`,
      [KEY],
    );
  });

  afterAll(async () => {
    await raw.query('DELETE FROM roosync_dashboards WHERE key = $1', [KEY]).catch(() => {});
    await raw.end();
    await writerA.close().catch(() => {});
    await writerB.close().catch(() => {});
    await reader.close().catch(() => {});
  });

  test('1. une écriture naît archivée et devient la tête de la lane', async () => {
    const out = await writerA.writeRooSyncPinnedBlock(input('e2e-a', 'bloc A v1'));
    expect(out).toMatchObject({ ok: true, reason: 'written' });

    const row = await raw.query(
      `SELECT archived_at IS NOT NULL AS born_archived, tags FROM roosync_dashboard_messages WHERE dashboard_key = $1`,
      [KEY],
    );
    expect(row.rows).toHaveLength(1);
    expect(row.rows[0].born_archived).toBe(true);
    expect(row.rows[0].tags).toContain('PINNED');

    const heads = await reader.getRooSyncPinnedHeads(KEY);
    expect(heads.map(h => `${h.author_machine}:${h.content}`)).toEqual(['e2e-a:bloc A v1']);
  });

  test('2. DISTINCT ON garde la ligne la plus récente par lane ; re-post identique = aucune ligne', async () => {
    await writerA.writeRooSyncPinnedBlock(input('e2e-a', 'bloc A v2'));
    const same = await writerA.writeRooSyncPinnedBlock(input('e2e-a', 'bloc A v2'));
    expect(same).toMatchObject({ ok: true, reason: 'unchanged' });
    await writerB.writeRooSyncPinnedBlock(input('e2e-b', 'bloc B'));

    const heads = await reader.getRooSyncPinnedHeads(KEY);
    expect(heads.map(h => `${h.author_machine}:${h.content}`)).toEqual(['e2e-a:bloc A v2', 'e2e-b:bloc B']);
    const count = await raw.query('SELECT COUNT(*)::int AS n FROM roosync_dashboard_messages WHERE dashboard_key = $1', [KEY]);
    expect(count.rows[0].n).toBe(3); // v1, v2, B — the identical re-post wrote nothing
  });

  test('3. le verrou consultatif rend le plafond vrai entre deux sièges concurrents', async () => {
    // Both lanes race for the last bytes: total cap leaves room for exactly one.
    const used = Buffer.byteLength('bloc A v2', 'utf8') + Buffer.byteLength('bloc B', 'utf8');
    const cap = used + 40;
    const [c, d] = await Promise.all([
      writerA.writeRooSyncPinnedBlock(input('e2e-c', 'c'.repeat(30), { maxDashboardBytes: cap })),
      writerB.writeRooSyncPinnedBlock(input('e2e-d', 'd'.repeat(30), { maxDashboardBytes: cap })),
    ]);
    const reasons = [c.reason, d.reason].sort();
    expect(reasons).toEqual(['cap-dashboard', 'written']);
  });

  test('4. une collision d’identifiant est rapportée, jamais annoncée « écrite »', async () => {
    const first = input('e2e-e', 'premier');
    expect((await writerA.writeRooSyncPinnedBlock(first)).reason).toBe('written');
    const clash = await writerB.writeRooSyncPinnedBlock({ ...first, machine: 'e2e-f', content: 'autre' });
    expect(clash.ok).toBe(false);
    expect(clash.detail).toContain('identifiant de trace déjà pris');
  });

  test('5. une ligne PINNED sans forme `:pinned-` n’est pas une tête (N4) et reste lisible aux archives', async () => {
    await raw.query(
      `INSERT INTO roosync_dashboard_messages
         (dashboard_key, message_id, author_machine, author_workspace, content, tags, created_at, archived_at)
       VALUES ($1, 'ic-legacy-0001', 'e2e-g', 'e2e', 'ancienne ligne intercom', '["PINNED"]'::jsonb, NOW(), NOW())`,
      [KEY],
    );
    const heads = await reader.getRooSyncPinnedHeads(KEY);
    expect(heads.some(h => h.author_machine === 'e2e-g')).toBe(false);

    // The archive reads drop the pinned trace rows of tests 1-4, never this
    // ordinary archived message (independent review of ms#2097, finding 1).
    const batches = await reader.getArchivedRooSyncDashboardBatches(KEY);
    expect(batches.reduce((n, b) => n + b.messageCount, 0)).toBe(1);
    const rows = await reader.getArchivedRooSyncDashboardBatch(KEY, batches[0].archivedAt);
    expect(rows.map(r => r.message_id)).toEqual(['ic-legacy-0001']);
  });
});
