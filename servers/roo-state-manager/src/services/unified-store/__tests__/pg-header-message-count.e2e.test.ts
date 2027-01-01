/**
 * rx#6061 — measured on the real store: a long conversation announces what the
 * store holds.
 *
 * The defect (ai-01, 01/01): the header of a Claude session read through a
 * window (#4352 g9) announced the extract's count — 2 162 for 46 099 stored
 * rows. Fixed at the write (`GREATEST(skeleton count, max(seq)+1)` on the header
 * upsert) and repaired on the stock by the heal organ (`raiseHeaderMessageCount`,
 * `scripts/heal-frozen-claude-sessions.mjs --apply`). This file is the
 * measurement on a REAL long conversation, the issue's last criterion.
 *
 * Real network, no pg mock. OPT-IN: #4131 (A) pins `UNIFIED_STORE_PG_URL` to
 * the empty string for every test, on purpose. The URL comes from a dedicated
 * variable, never in a seat `.env` (#5168):
 *
 *   ROOSYNC_E2E_PG=1 ROOSYNC_E2E_PG_URL=postgres://… npx vitest run …
 *
 * READ-ONLY: one header page (newest long Claude conversations), then one
 * `max(seq)` per conversation probed — an index lookup each, never a `count(*)`
 * (that one timed out over 400 conversations). Run it after the organ raised
 * the headers: before that, the announcement is the extract's and the test is
 * red — which is the measurement.
 *
 * @module services/unified-store/__tests__/pg-header-message-count.e2e.test
 */

import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { resetReaderInstance } from '../reader-factory.js';
import { loadPgConversationMessageCount } from '../conversation-list-store.js';

const E2E_URL = process.env.ROOSYNC_E2E_PG_URL ?? '';
const PG_URL = process.env.ROOSYNC_E2E_PG === '1' && E2E_URL !== '' ? E2E_URL : undefined;
const storeSuite = PG_URL ? describe : describe.skip;

const TEST_TIMEOUT_MS = 60_000;
/** A "long" conversation: past this, a windowed read is the rule on a seat. */
const LONG_ENOUGH = 1_000;
const PROBES = 20;

interface Probe {
  taskId: string;
  announced: number | null;
  stored: number;
}

storeSuite('rx#6061 — a long conversation announces the size the store holds', () => {
  let pool: pg.Pool;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: PG_URL!, max: 2, connectionTimeoutMillis: 15_000, statement_timeout: 15_000 });
    // The reader gate (#4131): a postgres:// URL arms it, read at CALL time; the
    // dual-write kill-switch stays at its default (ON). A fresh singleton picks
    // the URL up.
    resetReaderInstance();
    process.env.UNIFIED_STORE_PG_URL = PG_URL!;
    delete process.env.UNIFIED_STORE_CONVERSATION_READ_PG;
    delete process.env.UNIFIED_STORE_DUAL_WRITE;
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    resetReaderInstance();
    process.env.UNIFIED_STORE_PG_URL = '';
    await pool?.end();
  }, TEST_TIMEOUT_MS);

  async function probeLongConversations(): Promise<Probe[]> {
    // Newest first, bounded: the header page is one statement, the probe of each
    // conversation one index lookup.
    const page = await pool.query<{ task_id: string; msg_count: number | null }>(
      `SELECT task_id, msg_count FROM conversations
        WHERE harness = 'claude' AND msg_count >= $1
        ORDER BY last_ts DESC LIMIT $2`,
      [LONG_ENOUGH, PROBES],
    );
    const probes: Probe[] = [];
    for (const row of page.rows) {
      const top = await pool.query<{ n: number }>(
        'SELECT COALESCE(MAX(seq), -1) + 1 AS n FROM messages WHERE task_id = $1',
        [row.task_id],
      );
      probes.push({ taskId: row.task_id, announced: row.msg_count, stored: top.rows[0].n });
    }
    return probes;
  }

  test('header and stored top agree, and the read every list/view/search does answers it', async () => {
    const probes = await probeLongConversations();
    expect(probes.length).toBeGreaterThan(0);

    // The measurement, for the operator: what each probed header announces
    // against what the store holds.
    for (const probe of probes) {
      console.log(`[6061-e2e] ${probe.taskId}  announced=${probe.announced ?? 'null'}  stored=${probe.stored}`);
    }

    // One real long conversation: the header announces the stored top.
    const subject = probes[0];
    expect(subject.announced).toBe(subject.stored);
    // And the count the list, the view and the search stats read is the same.
    await expect(loadPgConversationMessageCount(subject.taskId)).resolves.toBe(subject.stored);
  }, TEST_TIMEOUT_MS);
});
