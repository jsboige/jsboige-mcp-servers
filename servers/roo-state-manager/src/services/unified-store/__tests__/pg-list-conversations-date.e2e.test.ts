/**
 * #2428 levier (a) — a date window older than the row cap must still return rows.
 *
 * WHY THIS FILE EXISTS (the bug, measured 2026-10-23): `listConversations` read
 * `ORDER BY last_ts DESC LIMIT 5000` with a WHERE on `machine_id` only, then the
 * caller filtered the window in JS (`unified-header-pipeline.ts`). The 5 000th
 * newest row sat at 2026-07-25T15:37:57Z, so ANY older window rendered 0 while
 * the store held the rows — 11 081 of 16 081 conversations were unreachable.
 *
 * The bite: before the fix this file's first test fails twice over — the window
 * returns the newest rows regardless, so `every last_ts within the window` is red.
 * The control test pins the other half of the requirement: an unfiltered call
 * keeps EXACTLY the previous cap.
 *
 * Real network, no pg mock. OPT-IN: #4131 (A) pins `UNIFIED_STORE_PG_URL` to
 * the empty string for every test (`tests/setup/test-env-pins.js`), on purpose
 * (so a unit test cannot reach the production store by accident). This file
 * therefore needs the URL from a dedicated variable:
 *
 *   ROOSYNC_E2E_PG=1 ROOSYNC_E2E_PG_URL=postgres://… npx vitest run …
 *
 * #5168: the former opt-in (`RSM_E2E_LIVE_STORE_ENV_FILE`, a pointer at the
 * server's `.env`) could never open. dotenv does not replace a key that is
 * already present, even empty, so the gate read `''` and the suite answered
 * "2 skipped", exit 0. `ROOSYNC_E2E_PG_URL` is never in a seat `.env`: only an
 * explicit operator export reaches this file, and no `.env` is loaded into the
 * test process.
 *
 * Without the opt-in the suite skips — CI stays green and no ambient
 * credentials are picked up. Read-only: SELECTs only, and the URL is never
 * printed.
 *
 * @module services/unified-store/__tests__/pg-list-conversations-date.e2e.test
 */

import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { PgUnifiedStoreReader } from '../PgUnifiedStoreReader.js';
import { DEFAULT_PG_LIST_LIMIT } from '../conversation-list-store.js';
import { resolveDateRangeBounds } from '../../../utils/date-filters.js';

// Opt-in only: the global test setup pins the store URL to '' precisely so
// tests do not reach the store ambiently. The dedicated variable below is not
// pinned and is never in a seat `.env` — only an explicit operator export opens
// the gate. Same gate as roosync-dashboard-pinned.e2e.test.ts.
const E2E_URL = process.env.ROOSYNC_E2E_PG_URL ?? '';
const PG_URL = process.env.ROOSYNC_E2E_PG === '1' && E2E_URL !== '' ? E2E_URL : undefined;
const storeSuite = PG_URL ? describe : describe.skip;

const TEST_TIMEOUT_MS = 60_000;

storeSuite('#2428 — PG listConversations honours the date window before the cap', () => {
  let reader: PgUnifiedStoreReader;

  beforeAll(async () => {
    reader = new PgUnifiedStoreReader({ connectionString: PG_URL!, connectionTimeoutMillis: 15_000 });
    await reader.init();
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    await reader?.close();
  }, TEST_TIMEOUT_MS);

  test('a May 2026 window returns rows, all inside it (was 0 before #2428)', async () => {
    // Same bounds the tool computes — end-of-day widening included, so SQL and
    // the in-memory filter agree on what "2026-05-31" means.
    const { start, end } = resolveDateRangeBounds('2026-05-01', '2026-05-31');
    // #4689: the bounds ARE the fixture — parseFilterDate puts start at midnight
    // UTC and endOfDayIfMidnight widens a midnight end to 23:59:59.999 UTC.
    expect(start!.toISOString()).toBe('2026-05-01T00:00:00.000Z');
    expect(end!.toISOString()).toBe('2026-05-31T23:59:59.999Z');

    const rows = await reader.listConversations({
      startDate: start!,
      endDate: end!,
      limit: DEFAULT_PG_LIST_LIMIT,
    });

    // Positive: the window is reachable at all (pre-fix this was always 0 for
    // the caller's filter, and the raw tier returned out-of-window rows).
    expect(rows.length).toBeGreaterThan(0);
    // Biting: every row is inside the window. Pre-fix the tier returned the
    // newest 5 000 rows (all >= 2026-07-25) and this assertion goes red.
    for (const row of rows) {
      const ts = new Date(row.last_ts as unknown as string).getTime();
      // #4689: an unparseable timestamp is not "inside the window" — NaN would
      // silently pass neither bound, so assert parseability explicitly first.
      expect(Number.isNaN(ts)).toBe(false);
      expect(ts).toBeGreaterThanOrEqual(start!.getTime());
      expect(ts).toBeLessThanOrEqual(end!.getTime());
    }
  }, TEST_TIMEOUT_MS);

  test('control: without a window the cap is exactly the previous one', async () => {
    const rows = await reader.listConversations({ limit: DEFAULT_PG_LIST_LIMIT });

    // Same plafond qu'avant #2428 — the fix must not rotate the store's ordering
    // or cap. (The store holds > 5 000 conversations; that is what makes the
    // unfiltered read truncate, and what the windowed read must escape.)
    expect(rows.length).toBe(DEFAULT_PG_LIST_LIMIT);
    // And the newest row is newer than the window we just read, which is the
    // asymmetry the bug hid. (#4689: rows[0] exists — the cap assertion above
    // pins the length — so read its timestamp and check it parses.)
    const newestTs = new Date(rows[0].last_ts as unknown as string).getTime();
    expect(Number.isNaN(newestTs)).toBe(false);
    expect(newestTs).toBeGreaterThan(
      new Date('2026-06-01T00:00:00.000Z').getTime(),
    );
  }, TEST_TIMEOUT_MS);
});

// roo-extensions#5830 — same gate, same reader: the list tool's `source`
// argument now rides the WHERE as a harness allow-list. Measured on two PG
// seats (26/12): `source: 'roo'` rendered Claude rows because the tier never
// received the filter. A small cap is enough here — the assertion is on the
// harness of every returned row, not on coverage.
storeSuite('roo-extensions#5830 — PG listConversations honours the harness allow-list', () => {
  let reader: PgUnifiedStoreReader;

  beforeAll(async () => {
    reader = new PgUnifiedStoreReader({ connectionString: PG_URL!, connectionTimeoutMillis: 15_000 });
    await reader.init();
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    await reader?.close();
  }, TEST_TIMEOUT_MS);

  test('a claude allow-list returns claude rows only; roo+zoo returns none of them', async () => {
    const claudeRows = await reader.listConversations({ harness: ['claude'], limit: 200 });
    expect(claudeRows.length).toBeGreaterThan(0);
    for (const row of claudeRows) expect(row.harness).toBe('claude');

    const rooRows = await reader.listConversations({ harness: ['roo', 'zoo'], limit: 200 });
    expect(rooRows.length).toBeGreaterThan(0);
    for (const row of rooRows) expect(['roo', 'zoo']).toContain(row.harness);
  }, TEST_TIMEOUT_MS);

  test('control: no allow-list keeps the mixed population, and the cap still binds', async () => {
    const rows = await reader.listConversations({ limit: 200 });
    const harnesses = new Set(rows.map(row => row.harness));
    expect(harnesses.has('claude')).toBe(true);
    expect(harnesses.has('roo') || harnesses.has('zoo')).toBe(true);

    const capped = await reader.listConversations({ harness: ['claude'], limit: 5 });
    expect(capped.length).toBeLessThanOrEqual(5);
  }, TEST_TIMEOUT_MS);
});
