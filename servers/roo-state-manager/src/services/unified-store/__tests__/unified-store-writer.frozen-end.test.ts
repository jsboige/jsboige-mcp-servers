/**
 * #5266 — the frozen end of a long session.
 *
 * Past the windowing threshold (#4352 g9) a Claude Code skeleton holds the head
 * and the tail of the transcript, and its rows were numbered from 0: every row
 * collided with a `seq` the store already held, so `ON CONFLICT (task_id, seq)
 * DO NOTHING` discarded them and the store froze at the moment the session
 * crossed the threshold while the header kept moving.
 *
 * These tests pin the fix: a batch that does not line up with the stored range
 * is matched against the stored rows, and what follows the match is appended
 * past the stored top.
 *
 * @module services/unified-store/__tests__/unified-store-writer.frozen-end.test
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';
import { PgUnifiedStoreWriter } from '../PgUnifiedStoreWriter.js';
import { getUnifiedStoreWriter, resetWriterInstance, readMessageAppendCounters } from '../writer-factory.js';
import type { MessageRow } from '../types.js';

const mockQuery = vi.fn();
const mockConnect = vi.fn();
const mockEnd = vi.fn();

const mockClient = { query: mockQuery, release: vi.fn() };

const mockPool = {
  on: vi.fn(),
  connect: mockConnect,
  query: vi.fn(),
  end: mockEnd,
};

vi.mock('pg', () => ({
  default: { Pool: vi.fn(() => mockPool) },
}));

function createWriter(): PgUnifiedStoreWriter {
  return new PgUnifiedStoreWriter({
    connectionString: 'postgres://test:test@localhost:5432/unified_store',
    poolMax: 2,
    statementTimeoutMs: 3000,
  });
}

function row(seq: number, content: string, ts: string, role: 'user' | 'assistant' = 'user'): MessageRow {
  return {
    task_id: 'task-1',
    message_id: null,
    seq,
    role,
    content,
    tool_calls: null,
    ts,
  };
}

/**
 * #5322 — the SQL shapes the mock store expected and did not meet.
 *
 * The mock answers from the bound parameters. A query whose task predicate is
 * dropped or neutralized would still get an answer for the right task here,
 * where the database answers for EVERY task: so the predicate itself is
 * checked, recorded, and asserted after each test of the #5322 block. A mock
 * that threw would not do — `withRetry` is best-effort, it swallows the throw,
 * and a test expecting "nothing written" would pass for the wrong reason.
 */
const sqlViolations: string[] = [];

function expectSql(sql: string, ...shapes: string[]): void {
  for (const shape of shapes) {
    if (!sql.includes(shape)) {
      sqlViolations.push(`missing "${shape}" in: ${sql.replace(/\s+/g, ' ').trim()}`);
    }
  }
}

/**
 * The pre-flight aggregate: the stored range AND the stored top row (the
 * identity a batch is aligned with).
 */
function mockStored(
  stored: Array<{
    task_id: string;
    max_seq: number;
    n: number;
    /**
     * #5322: the lowest seq the store holds. Defaults to what the range and
     * its holes imply: `max_seq + 1 - n - (the seqs of the holes)`.
     */
    min_seq?: number;
    top?: { role: string; content: string | null; ts: string } | null;
  }>,
  tail: MessageRow[] = [],
  /**
   * Every stored row — what the lookup by instant reads (#5266 review
   * 6293006311). Defaults to the tail: a test that does not need a store deeper
   * than its lookback is unchanged.
   */
  all: MessageRow[] = tail,
  /**
   * #5322: the INNER holes of the stored range — the closed ranges no row
   * holds, strictly between two stored rows. None by default: a range without a
   * hole is the common case. An entry with a `task_id` is that task's hole; one
   * without is a hole of every task.
   */
  holes: Array<{ task_id?: string; from: number; to: number }> = []
) {
  mockQuery.mockImplementation((sql: string, params?: unknown[]) => {
    if (typeof sql === 'string' && sql.includes('MAX(seq)')) {
      // #5322: answered for the tasks the query BINDS, as the database does.
      expectSql(
        sql,
        'SELECT task_id, MAX(seq) AS max_seq, MIN(seq) AS min_seq, COUNT(*) AS n, MAX(ts) AS max_ts',
        'WHERE task_id = ANY($1::text[])',
        'GROUP BY task_id',
        'seq = t.max_seq'
      );
      const asked = new Set(params?.[0] as string[]);
      const answered = stored.filter(s => asked.has(s.task_id));
      return Promise.resolve({
        rows: answered.map(s => ({
          task_id: s.task_id,
          max_seq: String(s.max_seq),
          // #5322: the lowest seq the store holds — the range and its holes
          // decide it: the rows held are those of [min..max] minus the holes.
          min_seq: String(
            s.min_seq ??
              s.max_seq + 1 - s.n - holes
                .filter(h => h.task_id === undefined || h.task_id === s.task_id)
                .reduce((acc, h) => acc + (h.to - h.from + 1), 0)
          ),
          n: String(s.n),
          max_ts: s.top?.ts ?? null,
          top_role: s.top?.role ?? null,
          top_content: s.top?.content ?? null,
          top_ts: s.top?.ts ?? null,
        })),
        rowCount: answered.length,
      });
    }
    // The stored tail (the anchor candidates).
    if (typeof sql === 'string' && sql.includes('seq >= $2 AND seq <= $3')) {
      return Promise.resolve({ rows: tail, rowCount: tail.length });
    }
    // The stored rows at given instants, at or below a seq — anywhere in the task.
    if (typeof sql === 'string' && sql.includes('ts = ANY($2::timestamptz[])')) {
      const stamps = new Set((params?.[1] as string[]).map(stamp => Date.parse(stamp)));
      const maxSeq = params?.[2] as number;
      const rows = all.filter(r => stamps.has(Date.parse(r.ts)) && r.seq <= maxSeq);
      return Promise.resolve({ rows, rowCount: rows.length });
    }
    // #5322: the inner holes of ONE task (the LEAD query) — answered for the
    // task the query binds.
    if (typeof sql === 'string' && sql.includes('LEAD(seq)')) {
      expectSql(
        sql,
        'WHERE task_id = $1) s',
        'LEAD(seq) OVER (ORDER BY seq) AS next_seq',
        'seq + 1 AS gap_from',
        'next_seq - 1 AS gap_to',
        'next_seq > seq + 1',
        'ORDER BY seq'
      );
      const taskId = params?.[0] as string;
      const rows = holes
        .filter(h => h.task_id === undefined || h.task_id === taskId)
        .map(h => ({ gap_from: h.from, gap_to: h.to }));
      return Promise.resolve({ rows, rowCount: rows.length });
    }
    // #5322: one stored row by its seq — the neighbours that frame a hole.
    if (typeof sql === 'string' && sql.includes('seq = $2')) {
      const seq = params?.[1] as number;
      const found = all.find(r => r.seq === seq);
      return Promise.resolve({ rows: found ? [found] : [], rowCount: found ? 1 : 0 });
    }
    return Promise.resolve({ rows: [], rowCount: 0 });
  });
}

function insertCalls() {
  return mockQuery.mock.calls.filter(
    (c: unknown[]) => typeof c[0] === 'string' && c[0].includes('INSERT INTO messages')
  );
}

/** The seqs carried by the INSERT. */
function insertedSeqs(call = 0): number[] {
  const calls = insertCalls();
  if (calls.length <= call) return [];
  return (calls[call][1] as unknown[])[2] as number[];
}

function insertedContents(): (string | null)[] {
  const calls = insertCalls();
  if (calls.length === 0) return [];
  return (calls[0][1] as unknown[])[4] as (string | null)[];
}

/** #5322: the tasks the hole query ran for, in order. */
function holeQueries(): string[] {
  return mockQuery.mock.calls
    .filter((c: unknown[]) => typeof c[0] === 'string' && (c[0] as string).includes('LEAD(seq)'))
    .map(c => (c[1] as unknown[])[0] as string);
}

/** #5322: what the INSERT carries, as `task:seq` — one INSERT serves every task of a batch. */
function insertedKeys(call = 0): string[] {
  const calls = insertCalls();
  if (calls.length <= call) return [];
  const params = calls[call][1] as unknown[];
  const seqs = params[2] as number[];
  return (params[0] as string[]).map((task, i) => `${task}:${seqs[i]}`);
}

describe('PgUnifiedStoreWriter — #5266 the frozen end', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockConnect.mockResolvedValue(mockClient);
    mockQuery.mockResolvedValue({ rows: [], rowCount: 0 });
    mockEnd.mockResolvedValue(undefined);
    mockClient.release.mockReset();
  });

  // ─── Criterion 1: a windowed skeleton keeps being written ────────────

  /**
   * The real shape of a windowed session (#4352 g9): the skeleton holds the
   * head (50 entries) and the tail (19 950), and its rows are numbered by
   * their position in THAT window. The store, meanwhile, numbers the rows of
   * the conversation itself.
   *
   * The store froze at seq 19 999 (the last row it ever wrote). The session
   * grew by 10 entries, so the window moved: its last 10 positions now carry
   * the 10 newest messages, and the row the store knows as seq 19 999 sits at
   * position 19 990 of the window.
   *
   * Before the fix, the position filter kept only the rows numbered above
   * 19 999 — the window has 20 000 positions, so there were none, and the
   * store received nothing. That is the freeze.
   */
  test('a windowed skeleton re-written after growth puts the NEW rows in the store', async () => {
    const writer = createWriter();
    await writer.init();

    const WINDOW = 20_000;
    const storeMaxSeq = 19_999;
    // The window's position p carries the conversation's entry (GROWN + p):
    // the session grew by 10 entries, so the whole window moved.
    const GROWN = 10;
    // The store's top: the newest message it ever received — the conversation's
    // entry 19 999, at window position 19 989.
    const storedTop = { role: 'user' as const, content: 'entry-19999', ts: '2026-06-01T10:00:00Z' };

    mockStored(
      [{
        task_id: 'task-1',
        max_seq: storeMaxSeq,
        n: storeMaxSeq + 1,
        top: storedTop,
      }],
      // The lookback is what the store really answers: its last 64 rows. The
      // window's positions carry the conversation's entries (GROWN + p), so the
      // stored seq s is the window's position s - GROWN.
      Array.from({ length: 64 }, (_, i) => {
        const seq = storeMaxSeq - 63 + i;
        return row(seq, `entry-${seq}`, '2026-06-01T10:00:00Z');
      })
    );

    const windowRows: MessageRow[] = [];
    for (let p = 0; p < WINDOW; p++) {
      windowRows.push(row(p, `entry-${GROWN + p}`, '2026-06-01T10:00:00Z'));
    }

    await writer.upsertMessages(windowRows);

    // The 10 messages that follow the stored top are written, numbered past it.
    expect(insertCalls()).toHaveLength(1);
    expect(insertedSeqs()).toEqual([20_000, 20_001, 20_002, 20_003, 20_004, 20_005, 20_006, 20_007, 20_008, 20_009]);
    expect(insertedContents()).toEqual([
      'entry-20000', 'entry-20001', 'entry-20002', 'entry-20003', 'entry-20004',
      'entry-20005', 'entry-20006', 'entry-20007', 'entry-20008', 'entry-20009',
    ]);
    expect(writer.getMetrics().messageAppendsAnchored).toBe(1);
  });

  test('a small windowed batch continues the stored top (the same shape, short)', async () => {
    const writer = createWriter();
    await writer.init();
    // The store holds seq 0..2 and its top is the message 'b'.
    mockStored(
      [{
        task_id: 'task-1',
        max_seq: 2,
        n: 3,
        top: { role: 'user', content: 'b', ts: '2026-06-01T10:01:00Z' },
      }],
      [
        row(0, 'a', '2026-06-01T10:00:00Z'),
        row(1, 'c', '2026-06-01T10:02:00Z'),
        row(2, 'b', '2026-06-01T10:01:00Z'),
      ]
    );

    // The window dropped the middle: its positions hold 'a', 'c' and 'b' —
    // 'b' (the stored top) is at position 2 of the batch, not at the end.
    await writer.upsertMessages([
      row(0, 'a', '2026-06-01T10:00:00Z'),
      row(1, 'c', '2026-06-01T10:02:00Z'),
      row(2, 'b', '2026-06-01T10:01:00Z'),
      row(3, 'd', '2026-06-01T10:03:00Z'),
    ]);

    // What follows the stored top is written; 'c' is already stored (seq 1).
    expect(insertedContents()).toEqual(['d']);
    expect(insertedSeqs()).toEqual([3]);
  });

  test('a batch aligned with the store keeps the suffix rule (no re-numbering)', async () => {
    const writer = createWriter();
    await writer.init();
    mockStored(
      [{
        task_id: 'task-1',
        max_seq: 1,
        n: 2,
        top: { role: 'user', content: 'old-1', ts: '2026-06-01T10:01:00Z' },
      }]
    );

    await writer.upsertMessages([
      row(0, 'old-0', '2026-06-01T10:00:00Z'),
      row(1, 'old-1', '2026-06-01T10:01:00Z'),
      row(2, 'new-2', '2026-06-01T10:02:00Z'),
    ]);

    expect(insertedSeqs()).toEqual([2]);
    expect(insertedContents()).toEqual(['new-2']);
  });

  test('a batch that starts past the stored top is written as it is (heal slice)', async () => {
    const writer = createWriter();
    await writer.init();
    mockStored(
      [{
        task_id: 'task-1',
        max_seq: 10,
        n: 11,
        top: { role: 'user', content: 'stored-top', ts: '2026-06-01T10:10:00Z' },
      }]
    );

    // The heal writes absolute positions past the stored top.
    await writer.upsertMessages([
      row(11, 'healed-11', '2026-06-01T10:11:00Z'),
      row(12, 'healed-12', '2026-06-01T10:12:00Z'),
    ]);

    expect(insertedSeqs()).toEqual([11, 12]);
  });

  test('a batch sharing nothing with the store is HELD — the hole stays healable', async () => {
    const writer = createWriter();
    await writer.init();
    mockStored(
      [{
        task_id: 'task-1',
        max_seq: 2,
        n: 3,
        top: { role: 'user', content: 'stored-top', ts: '2026-06-01T10:02:00Z' },
      }],
      [
        row(0, 'stored-0', '2026-06-01T10:00:00Z'),
        row(1, 'stored-1', '2026-06-01T10:01:00Z'),
        row(2, 'stored-top', '2026-06-01T10:02:00Z'),
      ]
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await writer.upsertMessages([
      row(0, 'unrelated-0', '2026-06-01T09:00:00Z'),
      row(1, 'unrelated-1', '2026-06-01T09:01:00Z'),
      row(2, 'unrelated-2', '2026-06-01T09:02:00Z'),
    ]);

    // Nothing appended: writing blindly would close the gap the heal fills.
    expect(insertCalls()).toHaveLength(0);
    expect(writer.getMetrics().messageAppendsHeld).toBe(1);
    // A batch that shares nothing with the store is held, but nothing in it
    // competes for the anchor: it is not ambiguous.
    expect(writer.getMetrics().messageAppendsAmbiguous).toBe(0);
    expect(writer.getMetrics().messageAppendsAnchored).toBe(0);
    warn.mockRestore();
  });

  test('#5266 follow-up: one stored copy, two matching batch rows — the FIRST anchors, the second is appended', async () => {
    const writer = createWriter();
    await writer.init();
    // 58 % of the transcript rows carry an empty content: two rows of the batch
    // claim the identity of the stored top. The store holds ONE copy of that
    // identity (the top itself), so the first match IS that copy and the second
    // is a new row — a sibling block of the same response (#5266 follow-up: the
    // twinned stored top that froze 8 sessions). Held, the batch was never
    // written and the store stayed frozen for good.
    const topTs = '2026-06-01T10:02:00Z';
    mockStored(
      [{
        task_id: 'task-1',
        max_seq: 2,
        n: 3,
        top: { role: 'user', content: '', ts: topTs },
      }],
      [
        row(0, 'stored-0', '2026-06-01T10:00:00Z'),
        row(1, 'stored-1', '2026-06-01T10:01:00Z'),
        row(2, '', topTs),
      ]
    );

    // No row at the stored mark (seq 2): the batch straddles the stored range
    // and goes through the anchored path.
    await writer.upsertMessages([
      row(0, '', topTs),
      row(1, '', topTs),
      row(3, 'would-be-appended', '2026-06-01T10:03:00Z'),
    ]);

    expect(insertedSeqs()).toEqual([3, 4]);
    expect(insertedContents()).toEqual(['', 'would-be-appended']);
    expect(writer.getMetrics()).toMatchObject({
      messageAppendsHeld: 0,
      messageAppendsAmbiguous: 0,
      messageAppendsAnchored: 1,
    });
  });

  // ─── #5266 follow-up: the twinned stored top ──────────────────────────

  /**
   * A multi-block assistant response yields twin rows: same role, same
   * millisecond, empty content (`thinking` / `tool_use`). A refresh that lands
   * on that response stores the twins; the stored top is the LAST of them. The
   * next batch carries the twins again plus what followed — anchoring on the
   * n-th strong match (n = the copies the store holds) places the boundary
   * after the stored top, and the new rows are written.
   */
  test('#5266 follow-up: a twinned stored top (2 stored copies) anchors on the SECOND strong match — the new rows are appended', async () => {
    const writer = createWriter();
    await writer.init();
    const twinTs = '2026-06-01T10:02:00Z';
    const storedAll = [
      row(0, 'stored-0', '2026-06-01T10:00:00Z', 'assistant'),
      row(1, 'stored-1', '2026-06-01T10:01:00Z', 'assistant'),
      row(2, 'stored-2', '2026-06-01T10:02:00Z', 'assistant'),
      row(3, '', twinTs, 'assistant'),
      row(4, '', twinTs, 'assistant'),
    ];
    mockStored(
      [{
        task_id: 'task-1',
        max_seq: 4,
        n: 5,
        top: { role: 'assistant', content: '', ts: twinTs },
      }],
      // The lookback only reaches the top twin: the count must not depend on it.
      [row(4, '', twinTs, 'assistant')],
      storedAll
    );

    // A windowed batch: the two twins, then three new rows. Its seq 4 carries
    // a new row, not the stored top, so it goes through the anchored path.
    await writer.upsertMessages([
      row(0, '', twinTs, 'assistant'),
      row(1, '', twinTs, 'assistant'),
      row(2, 'new-1', '2026-06-01T10:03:00Z', 'assistant'),
      row(3, 'new-2', '2026-06-01T10:04:00Z', 'user'),
      row(4, 'new-3', '2026-06-01T10:05:00Z', 'assistant'),
    ]);

    expect(insertedSeqs()).toEqual([5, 6, 7]);
    expect(insertedContents()).toEqual(['new-1', 'new-2', 'new-3']);
    expect(writer.getMetrics()).toMatchObject({
      messageAppendsHeld: 0,
      messageAppendsAmbiguous: 0,
      messageAppendsAnchored: 1,
    });
  });

  test('#5266 follow-up: a batch carrying FEWER strong copies than the store holds is still HELD as ambiguous', async () => {
    const writer = createWriter();
    await writer.init();
    const twinTs = '2026-06-01T10:02:00Z';
    const storedAll = [
      row(0, 'stored-0', '2026-06-01T10:00:00Z', 'assistant'),
      row(1, '', twinTs, 'assistant'),
      row(2, '', twinTs, 'assistant'),
      row(3, '', twinTs, 'assistant'),
    ];
    mockStored(
      [{
        task_id: 'task-1',
        max_seq: 3,
        n: 4,
        top: { role: 'assistant', content: '', ts: twinTs },
      }],
      storedAll,
      storedAll
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // The store holds THREE twins; the batch carries two and a new row — the
    // missing stored twin may sit between them: the boundary cannot be placed.
    await writer.upsertMessages([
      row(0, '', twinTs, 'assistant'),
      row(1, '', twinTs, 'assistant'),
      row(2, 'new-1', '2026-06-01T10:03:00Z', 'assistant'),
    ]);

    expect(insertCalls()).toHaveLength(0);
    expect(writer.getMetrics()).toMatchObject({
      messageAppendsHeld: 1,
      messageAppendsAmbiguous: 1,
      messageAppendsAnchored: 0,
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('stored top');
    warn.mockRestore();
  });

  test('#5266 follow-up: a strong match past the stored copies is a NEW row — appended, not dropped', async () => {
    const writer = createWriter();
    await writer.init();
    const twinTs = '2026-06-01T10:02:00Z';
    const storedAll = [
      row(0, 'stored-0', '2026-06-01T10:00:00Z', 'assistant'),
      row(1, 'stored-1', '2026-06-01T10:01:00Z', 'assistant'),
      row(2, '', twinTs, 'assistant'),
      row(3, '', twinTs, 'assistant'),
    ];
    mockStored(
      [{
        task_id: 'task-1',
        max_seq: 3,
        n: 4,
        top: { role: 'assistant', content: '', ts: twinTs },
      }],
      storedAll,
      storedAll
    );

    // The store holds two twins. The batch carries three matching rows: the
    // third is a new sibling of the response — the stored copies are spent up
    // to the anchor, so it is appended like the row after it.
    await writer.upsertMessages([
      row(0, '', twinTs, 'assistant'),
      row(1, '', twinTs, 'assistant'),
      row(2, '', twinTs, 'assistant'),
      row(3, 'new-1', '2026-06-01T10:03:00Z', 'assistant'),
    ]);

    expect(insertedSeqs()).toEqual([4, 5]);
    expect(insertedContents()).toEqual(['', 'new-1']);
    expect(writer.getMetrics()).toMatchObject({
      messageAppendsHeld: 0,
      messageAppendsAmbiguous: 0,
      messageAppendsAnchored: 1,
    });
  });

  test('two rows matching the stored top by role and ts alone are AMBIGUOUS too — HELD', async () => {
    const writer = createWriter();
    await writer.init();
    // The stored top is 'stored-top' @10:02. No row of the batch carries that
    // content, but two carry its role and instant with different contents — a
    // row written before the content was cut differently. Two candidates is
    // still two candidates: the batch is held.
    const topTs = '2026-06-01T10:02:00Z';
    mockStored(
      [{
        task_id: 'task-1',
        max_seq: 2,
        n: 3,
        top: { role: 'user', content: 'stored-top', ts: topTs },
      }],
      [
        row(0, 'stored-0', '2026-06-01T10:00:00Z'),
        row(1, 'stored-1', '2026-06-01T10:01:00Z'),
        row(2, 'stored-top', topTs),
      ]
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await writer.upsertMessages([
      row(0, 'cut-1', topTs),
      row(1, 'cut-2', topTs),
      row(3, 'would-be-appended', '2026-06-01T10:03:00Z'),
    ]);

    expect(insertCalls()).toHaveLength(0);
    expect(writer.getMetrics().messageAppendsHeld).toBe(1);
    expect(writer.getMetrics().messageAppendsAmbiguous).toBe(1);
    expect(writer.getMetrics().messageAppendsAnchored).toBe(0);
    warn.mockRestore();
  });

  test('a UNIQUE weak match (role and ts, content cut differently) still anchors', async () => {
    const writer = createWriter();
    await writer.init();
    mockStored(
      [{
        task_id: 'task-1',
        max_seq: 2,
        n: 3,
        top: { role: 'user', content: 'stored-top', ts: '2026-06-01T10:02:00Z' },
      }],
      [
        row(0, 'stored-0', '2026-06-01T10:00:00Z'),
        row(1, 'stored-1', '2026-06-01T10:01:00Z'),
        row(2, 'stored-top', '2026-06-01T10:02:00Z'),
      ]
    );

    // Only one row carries the stored top's role and instant: the anchor is
    // unique, the ambiguity rule does not hold the batch.
    await writer.upsertMessages([
      row(0, 'before', '2026-06-01T10:00:00Z'),
      row(1, 'cut-top', '2026-06-01T10:02:00Z'),
      row(3, 'after-3', '2026-06-01T10:03:00Z'),
    ]);

    expect(insertedContents()).toEqual(['after-3']);
    expect(insertedSeqs()).toEqual([3]);
    expect(writer.getMetrics().messageAppendsAnchored).toBe(1);
    expect(writer.getMetrics().messageAppendsHeld).toBe(0);
  });

  // ─── #5278: the stored top is the only admissible anchor ──────────────

  /** The store holds 'dup' BELOW its top; the batch does not carry the top. */
  function mockStoreWithDupBelowTop(): string {
    const dupTs = '2026-06-01T10:01:00Z';
    mockStored(
      [{
        task_id: 'task-1',
        max_seq: 2,
        n: 3,
        top: { role: 'user', content: 'stored-top', ts: '2026-06-01T10:02:00Z' },
      }],
      [
        row(0, 'stored-0', '2026-06-01T10:00:00Z'),
        // 58 % of the transcript rows carry an empty content: 'dup' is one.
        row(1, '', dupTs),
        row(2, 'stored-top', '2026-06-01T10:02:00Z'),
      ]
    );
    return dupTs;
  }

  /**
   * The form that lost a row without a trace: the batch carries 'dup' twice,
   * around a row that was never stored, and does not carry the stored top. The
   * anchor search used to widen to "any row the store holds" and take the LAST
   * match: 'after' was appended, 'NEW' — before the anchor — was skipped for
   * good, and the append counted as a success. The store has no UPDATE/DELETE
   * and the heal writes only after the stored top: nothing would ever write
   * 'NEW'.
   */
  test('#5278: [dup, NEW, dup, after] is HELD and counted ambiguous — NEW is not dropped in silence', async () => {
    const writer = createWriter();
    await writer.init();
    const dupTs = mockStoreWithDupBelowTop();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // The row at the stored mark (seq 2) is the second 'dup', not the top: the
    // batch goes through the anchored path.
    await writer.upsertMessages([
      row(0, '', dupTs),
      row(1, 'NEW', '2026-06-01T10:03:00Z'),
      row(2, '', dupTs),
      row(3, 'after', '2026-06-01T10:04:00Z'),
    ]);

    expect(insertCalls()).toHaveLength(0);
    expect(writer.getMetrics()).toMatchObject({
      messageAppendsHeld: 1,
      messageAppendsAmbiguous: 1,
      messageAppendsAnchored: 0,
    });
    // The hold is warned about, and the warning names its cause.
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('stored top');
    warn.mockRestore();
  });

  /**
   * The same defect with ONE match — the form a uniqueness rule on the widened
   * search would let through. 'dup' is stored below the top: it is not the
   * boundary. Anchoring on it skipped 'N1' and 'N2', and wrote 'N4' on the seq
   * the heal needs for 'N1' — the hole was then closed for good.
   */
  test('#5278: ONE batch row matching a stored row below the top is not an anchor either — HELD', async () => {
    const writer = createWriter();
    await writer.init();
    const dupTs = mockStoreWithDupBelowTop();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await writer.upsertMessages([
      row(0, 'N1', '2026-06-01T10:03:00Z'),
      row(1, 'N2', '2026-06-01T10:03:30Z'),
      row(2, '', dupTs),
      row(3, 'N4', '2026-06-01T10:04:00Z'),
    ]);

    expect(insertCalls()).toHaveLength(0);
    expect(writer.getMetrics()).toMatchObject({
      messageAppendsHeld: 1,
      messageAppendsAmbiguous: 1,
      messageAppendsAnchored: 0,
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('stored top');
    warn.mockRestore();
  });

  test('#5278: a hold is not a verdict — the next batch that carries the stored top is appended', async () => {
    const writer = createWriter();
    await writer.init();
    const dupTs = mockStoreWithDupBelowTop();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // The top is absent from the batch: nothing is appended.
    await writer.upsertMessages([
      row(0, '', dupTs),
      row(1, 'NEW', '2026-06-01T10:03:00Z'),
      row(3, 'after', '2026-06-01T10:04:00Z'),
    ]);
    expect(insertCalls()).toHaveLength(0);

    // The next batch carries the stored top: it anchors the append, and what
    // follows it is written — 'NEW' first, since it follows the top here.
    await writer.upsertMessages([
      row(0, 'stored-top', '2026-06-01T10:02:00Z'),
      row(1, 'NEW', '2026-06-01T10:03:00Z'),
      row(2, 'after', '2026-06-01T10:04:00Z'),
    ]);

    expect(insertedContents()).toEqual(['NEW', 'after']);
    expect(insertedSeqs()).toEqual([3, 4]);
    expect(writer.getMetrics()).toMatchObject({
      messageAppendsHeld: 1,
      messageAppendsAmbiguous: 1,
      messageAppendsAnchored: 1,
    });
    warn.mockRestore();
  });

  test('#5278: a held batch is readable from the process writer — the surface roosync_diagnose reports', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('UNIFIED_STORE_DUAL_WRITE', '1');
    vi.stubEnv('UNIFIED_STORE_PG_URL', 'postgres://test:test@localhost:5432/unified_store');
    resetWriterInstance();
    try {
      mockStoreWithDupBelowTop();
      const writer = getUnifiedStoreWriter() as PgUnifiedStoreWriter;
      await writer.upsertMessages([
        row(0, '', '2026-06-01T10:01:00Z'),
        row(1, 'NEW', '2026-06-01T10:03:00Z'),
        row(2, '', '2026-06-01T10:01:00Z'),
        row(3, 'after', '2026-06-01T10:04:00Z'),
      ]);

      expect(readMessageAppendCounters()).toEqual({
        anchored: 0, held: 1, ambiguous: 1, preAnchorSkipped: 0, preAnchorAbsent: 0, holeHeld: 0,
      });
    } finally {
      resetWriterInstance();
      vi.unstubAllEnvs();
      error.mockRestore();
      warn.mockRestore();
    }
  });

  test('the stored top is the boundary — a row before it is not written', async () => {
    const writer = createWriter();
    await writer.init();
    // The store holds seq 0..2 and its TOP is the boundary of what it holds.
    // A row of the batch that sits before that boundary has no free seq in
    // the store: writing it would need to overwrite an occupied one.
    mockStored(
      [{
        task_id: 'task-1',
        max_seq: 2,
        n: 3,
        top: { role: 'user', content: 'stored-top', ts: '2026-06-01T10:02:00Z' },
      }],
      [
        row(0, 'early', '2026-06-01T10:00:00Z'),
        row(1, 'stored-1', '2026-06-01T10:01:00Z'),
        row(2, 'stored-top', '2026-06-01T10:02:00Z'),
      ]
    );

    await writer.upsertMessages([
      row(0, 'early', '2026-06-01T10:00:00Z'),
      row(1, 'middle', '2026-06-01T10:01:00Z'),
      row(2, 'stored-top', '2026-06-01T10:02:00Z'),
      row(3, 'new-3', '2026-06-01T10:03:00Z'),
    ]);

    // The anchor is the stored TOP: what follows it is written, what precedes
    // it is not.
    expect(insertedSeqs()).toEqual([3]);
    expect(insertedContents()).toEqual(['new-3']);
  });

  test('a row the store already holds is not written twice', async () => {
    const writer = createWriter();
    await writer.init();
    // A store written before the fix numbers its rows by timestamp, which is
    // not monotone: the stored seq 1 ('m3') sits AFTER the stored top in the
    // transcript's order. It must not be written a second time.
    mockStored(
      [{
        task_id: 'task-1',
        max_seq: 2,
        n: 3,
        top: { role: 'user', content: 'm2', ts: '2026-06-01T10:01:00Z' },
      }],
      [
        row(0, 'm1', '2026-06-01T10:00:00Z'),
        row(1, 'm3', '2026-06-01T10:02:00Z'),
        row(2, 'm2', '2026-06-01T10:01:00Z'),
      ]
    );

    await writer.upsertMessages([
      row(0, 'm1', '2026-06-01T10:00:00Z'),
      row(1, 'm2', '2026-06-01T10:01:00Z'),
      row(2, 'm3', '2026-06-01T10:02:00Z'),
      row(3, 'm4', '2026-06-01T10:03:00Z'),
    ]);

    // 'm3' is already stored (seq 1) → only 'm4' is written, past the top.
    expect(insertedContents()).toEqual(['m4']);
    expect(insertedSeqs()).toEqual([3]);
  });

  /**
   * Review 6293006311 — the live path rewrote a late row stored deeper than its
   * lookback. A store written before the fix ranks its rows by timestamp: a
   * compaction entry with an OLD timestamp ('late', 10:10:30) sits at seq 11,
   * 89 seqs under the top. In file order it comes AFTER the stored top, so it
   * falls after the anchor, and the 64-row lookback did not reach it: it was
   * written again at maxSeq + 1 — permanently, the store has no UPDATE/DELETE.
   */
  test('a late row stored deeper than the lookback is NOT written a second time', async () => {
    const writer = createWriter();
    await writer.init();
    const at = (minute: number, second = 0) =>
      new Date(Date.UTC(2026, 5, 1, 10, minute, second)).toISOString();
    // File order: r0..r99, then 'late' (timestamp 10:10:30), then the new 'r100'.
    const transcript = [
      ...Array.from({ length: 100 }, (_, i) => row(i, `r${i}`, at(i))),
      row(100, 'late', at(10, 30)),
      row(101, 'r100', at(100)),
    ];
    // The store, ranked by timestamp: r0..r10, 'late', r11..r99 — seq 0..100.
    const storedOrder = [
      ...transcript.slice(0, 11),
      transcript[100],
      ...transcript.slice(11, 100),
    ];
    const stored = storedOrder.map((r, seq) => ({ ...r, seq }));
    const top = stored[stored.length - 1];
    const lookback = stored.slice(-64);
    expect(lookback.some(r => r.content === 'late')).toBe(false);
    mockStored(
      [{ task_id: 'task-1', max_seq: 100, n: 101, top: { role: top.role, content: top.content, ts: top.ts } }],
      lookback,
      stored
    );

    // The batch is numbered by file position: at seq 100 it carries 'late', not
    // the stored top — the anchored path.
    await writer.upsertMessages(transcript);

    expect(insertedContents()).toEqual(['r100']);
    expect(insertedSeqs()).toEqual([101]);
    expect(writer.getMetrics().messageAppendsAnchored).toBe(1);
  });

  /**
   * Review of e75ac25a (po-2026) — the live path tested EXISTENCE too: one
   * stored copy hid every identical row past the anchor. Two distinct 'late'
   * entries follow the anchor, the store holds one: the other is written.
   */
  test('a stored copy stands for ONE row: the second identical late row is written', async () => {
    const writer = createWriter();
    await writer.init();
    const at = (minute: number, second = 0) =>
      new Date(Date.UTC(2026, 5, 1, 10, minute, second)).toISOString();
    const transcript = [
      ...Array.from({ length: 100 }, (_, i) => row(i, `r${i}`, at(i))),
      row(100, 'late', at(10, 30)),
      row(101, 'late', at(10, 30)),
      row(102, 'r100', at(100)),
    ];
    // The store, ranked by timestamp: r0..r10, ONE 'late', r11..r99 — seq 0..100.
    const storedOrder = [
      ...transcript.slice(0, 11),
      transcript[100],
      ...transcript.slice(11, 100),
    ];
    const stored = storedOrder.map((r, seq) => ({ ...r, seq }));
    const top = stored[stored.length - 1];
    mockStored(
      [{ task_id: 'task-1', max_seq: 100, n: 101, top: { role: top.role, content: top.content, ts: top.ts } }],
      stored.slice(-64),
      stored
    );

    await writer.upsertMessages(transcript);

    expect(insertedContents()).toEqual(['late', 'r100']);
    expect(insertedSeqs()).toEqual([101, 102]);
  });

  /**
   * A stored copy that already stands for a batch row BEFORE the anchor does not
   * also stand for an identical row after it (same role, instant, empty
   * content — the shape of a multi-block assistant turn).
   */
  test('a stored copy accounted for before the anchor does not hide an identical row after it', async () => {
    const writer = createWriter();
    await writer.init();
    const blank = (seq: number) => row(seq, '', '2026-06-01T10:01:00Z', 'assistant');
    mockStored(
      [{ task_id: 'task-1', max_seq: 3, n: 4, top: { role: 'user', content: 'c', ts: '2026-06-01T10:03:00Z' } }],
      [
        row(0, 'a', '2026-06-01T10:00:00Z'),
        blank(1),
        row(2, 'b', '2026-06-01T10:02:00Z'),
        row(3, 'c', '2026-06-01T10:03:00Z'),
      ]
    );

    // A window renumbered from 0: at the stored top's seq (3) it carries the
    // blank row, not 'c' — the anchored path.
    await writer.upsertMessages([
      blank(0),
      row(1, 'b', '2026-06-01T10:02:00Z'),
      row(2, 'c', '2026-06-01T10:03:00Z'),
      blank(3),
      row(4, 'd', '2026-06-01T10:04:00Z'),
    ]);

    expect(insertedContents()).toEqual(['', 'd']);
    expect(insertedSeqs()).toEqual([4, 5]);
  });

  /**
   * Review of 1869b868 (po-2026) — the role is part of a row's identity. An
   * assistant 'late' and a user 'late' share an instant past the anchor; the
   * store holds the user one. The assistant row comes first in the batch: the
   * user copy does not stand for it.
   */
  test('a stored copy of another role does not stand for a row', async () => {
    const writer = createWriter();
    await writer.init();
    const at = (minute: number, second = 0) =>
      new Date(Date.UTC(2026, 5, 1, 10, minute, second)).toISOString();
    const transcript = [
      ...Array.from({ length: 100 }, (_, i) => row(i, `r${i}`, at(i))),
      row(100, 'late', at(10, 30), 'assistant'),
      row(101, 'late', at(10, 30), 'user'),
      row(102, 'r100', at(100)),
    ];
    // The store, ranked by timestamp: r0..r10, the USER 'late', r11..r99 — seq 0..100.
    const storedOrder = [
      ...transcript.slice(0, 11),
      transcript[101],
      ...transcript.slice(11, 100),
    ];
    const stored = storedOrder.map((r, seq) => ({ ...r, seq }));
    const top = stored[stored.length - 1];
    mockStored(
      [{ task_id: 'task-1', max_seq: 100, n: 101, top: { role: top.role, content: top.content, ts: top.ts } }],
      stored.slice(-64),
      stored
    );

    await writer.upsertMessages(transcript);

    expect(insertedContents()).toEqual(['late', 'r100']);
    expect((insertCalls()[0][1] as unknown[])[3]).toEqual(['assistant', 'user']);
    expect(insertedSeqs()).toEqual([101, 102]);
  });

  /**
   * Review 6293006311 — `sanitizeText` stores NUL as U+FFFD (#3342). A batch row
   * carrying NUL must be recognized as the row the store holds; compared raw,
   * it was not, and was written again.
   */
  test('a row carrying NUL is recognized as its stored copy (U+FFFD) and not written twice', async () => {
    const writer = createWriter();
    await writer.init();
    mockStored(
      [{
        task_id: 'task-1',
        max_seq: 2,
        n: 3,
        top: { role: 'user', content: 'm2', ts: '2026-06-01T10:01:00Z' },
      }],
      [
        row(0, 'm1', '2026-06-01T10:00:00Z'),
        row(1, 'm3\uFFFD', '2026-06-01T10:02:00Z'),
        row(2, 'm2', '2026-06-01T10:01:00Z'),
      ]
    );

    await writer.upsertMessages([
      row(0, 'm1', '2026-06-01T10:00:00Z'),
      row(1, 'm2', '2026-06-01T10:01:00Z'),
      row(2, 'm3\x00', '2026-06-01T10:02:00Z'),
      row(3, 'm4', '2026-06-01T10:03:00Z'),
    ]);

    expect(insertedContents()).toEqual(['m4']);
    expect(insertedSeqs()).toEqual([3]);
  });

  /**
   * #5303 — the UTF-8 encoding of the `text` bind stores a lone UTF-16
   * surrogate as U+FFFD. A batch row carrying one must be recognized as the row
   * the store holds, like a row carrying NUL.
   */
  test('a row carrying a lone surrogate is recognized as its stored copy (U+FFFD) and not written twice', async () => {
    const writer = createWriter();
    await writer.init();
    mockStored(
      [{
        task_id: 'task-1',
        max_seq: 2,
        n: 3,
        top: { role: 'user', content: 'm2', ts: '2026-06-01T10:01:00Z' },
      }],
      [
        row(0, 'm1', '2026-06-01T10:00:00Z'),
        row(1, 'm3\uFFFD', '2026-06-01T10:02:00Z'),
        row(2, 'm2', '2026-06-01T10:01:00Z'),
      ]
    );

    await writer.upsertMessages([
      row(0, 'm1', '2026-06-01T10:00:00Z'),
      row(1, 'm2', '2026-06-01T10:01:00Z'),
      row(2, 'm3\uD83D', '2026-06-01T10:02:00Z'),
      row(3, 'm4', '2026-06-01T10:03:00Z'),
    ]);

    expect(insertedContents()).toEqual(['m4']);
    expect(insertedSeqs()).toEqual([3]);
  });

  /**
   * #5322 — a range that does not start at 0. The three rows the store holds
   * are 3, 4 and 5: the rows at 0 and 1 are ones it does NOT hold, and a batch
   * renumbered from 0 would write its own rows there — where a later batch
   * that fills the range below could leave them inside a hole. They are held.
   */
  test('a NON-contiguous stored range with NO inner hole holds the rows below the lowest seq it holds', async () => {
    const writer = createWriter();
    await writer.init();
    mockStored([{ task_id: 'task-1', max_seq: 5, n: 3 }]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await writer.upsertMessages([
      row(0, 'a', '2026-06-01T10:00:00Z'),
      row(1, 'b', '2026-06-01T10:01:00Z'),
    ]);

    expect(insertedSeqs()).toEqual([]);
    expect(writer.getMetrics().messageAppendsHoleHeld).toBe(2);
    // The warning tells the truth about the fate of those rows: --fill-gaps
    // proves and fills a missing head once the stored edge sits at its own
    // transcript position (roo-extensions#5355).
    const text = String(warn.mock.calls[0][0]);
    expect(text).toContain('below the lowest seq the store holds');
    expect(text).toContain('--fill-gaps proves and fills a missing head');
    expect(text).not.toContain('They wait for the heal of inner holes');
    warn.mockRestore();
  });

  test('a task absent from the store is untouched by the filter', async () => {
    const writer = createWriter();
    await writer.init();
    mockStored([{ task_id: 'other', max_seq: 3, n: 4 }]);

    await writer.upsertMessages([
      row(0, 'a', '2026-06-01T10:00:00Z'),
      row(1, 'b', '2026-06-01T10:01:00Z'),
    ]);

    expect(insertedSeqs()).toEqual([0, 1]);
  });

  // ─── #5278 (reliquat): the rows placed BEFORE the anchor ─────────────

  /**
   * The form the coordinator added to #5278: the store holds s0..top, the batch
   * places a row it never received BEFORE the top. The anchor is correct and
   * unique, the append writes what follows it — and the prefix row used to be
   * lost in silence. That hole is permanent: the header catches up, so the heal
   * no longer selects the session, and the heal itself writes only past the
   * stored top.
   */
  test('#5278: a row before a CORRECT anchor is counted and warned — not skipped in silence', async () => {
    const writer = createWriter();
    await writer.init();
    mockStored(
      [{
        task_id: 'task-1',
        max_seq: 3,
        n: 4,
        top: { role: 'user', content: 'stored-top', ts: '2026-06-01T10:02:00Z' },
      }],
      [
        row(0, 'stored-0', '2026-06-01T10:00:00Z'),
        row(1, 'stored-1', '2026-06-01T10:01:00Z'),
        row(2, 'stored-2', '2026-06-01T10:01:30Z'),
        row(3, 'stored-top', '2026-06-01T10:02:00Z'),
      ]
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await writer.upsertMessages([
      row(0, 'NEVER-STORED', '2026-06-01T10:00:30Z'),
      row(1, 'stored-top', '2026-06-01T10:02:00Z'),
      row(2, 'new-A', '2026-06-01T10:03:00Z'),
      row(3, 'new-B', '2026-06-01T10:04:00Z'),
    ]);

    expect(insertedContents()).toEqual(['new-A', 'new-B']);
    expect(insertedSeqs()).toEqual([4, 5]);
    expect(writer.getMetrics()).toMatchObject({
      messageAppendsAnchored: 1,
      messageAppendsPreAnchorSkipped: 1,
      // No stored row carries the user role at 10:00:30: really absent.
      messageAppendsPreAnchorAbsent: 1,
    });
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0][0]);
    expect(line).toContain('1 row(s)');
    expect(line).toContain('1 absent');
    warn.mockRestore();
  });

  /**
   * The benign cause, on the anchored path: a prefix row the store holds under
   * another serialization (same role, same instant) is a drift — ignoring it is
   * correct, and it is counted apart from the rows that are really absent.
   */
  test('#5278: a DRIFTED prefix row is counted drifted, not absent', async () => {
    const writer = createWriter();
    await writer.init();
    mockStored(
      [{
        task_id: 'task-1',
        max_seq: 3,
        n: 4,
        top: { role: 'user', content: 'stored-top', ts: '2026-06-01T10:02:00Z' },
      }],
      [
        row(0, 'stored-0', '2026-06-01T10:00:00Z'),
        row(1, 'stored-1', '2026-06-01T10:01:00Z'),
        row(2, 'stored-2', '2026-06-01T10:01:30Z'),
        row(3, 'stored-top', '2026-06-01T10:02:00Z'),
      ]
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // A window shifted by one: the row at the mark is not the top, so the
    // anchored path runs. 'cut-differently' carries 'stored-1''s role and
    // instant with another content.
    await writer.upsertMessages([
      row(0, 'cut-differently', '2026-06-01T10:01:00Z'),
      row(1, 'stored-2', '2026-06-01T10:01:30Z'),
      row(2, 'stored-top', '2026-06-01T10:02:00Z'),
      row(3, 'new', '2026-06-01T10:03:00Z'),
    ]);

    expect(insertedContents()).toEqual(['new']);
    expect(insertedSeqs()).toEqual([4]);
    expect(writer.getMetrics()).toMatchObject({
      messageAppendsAnchored: 1,
      messageAppendsPreAnchorSkipped: 1,
      // Same role and instant as a stored row: drift, not absence.
      messageAppendsPreAnchorAbsent: 0,
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('1 drifted');
    warn.mockRestore();
  });

  /**
   * Review 6293006311 (Hermes, 11/12) — a prefix row the store holds AS IT
   * STANDS, but deeper than the lookback: the window omits the rows in
   * between, so the batch row's position says nothing about the stored
   * position. The store was asked about the role and the instant alone, which
   * cannot tell an identical row from one stored under another serialization:
   * the row was counted as a skipped prefix — a false finding — while nothing
   * was lost or reserialized (the reviewer's replay read it as "drifted").
   * The store is asked WITH its content now, and an identical row is not a
   * finding at all.
   */
  test('#5278: a prefix row the store holds AS IT STANDS, deeper than the lookback, is not a finding', async () => {
    const writer = createWriter();
    await writer.init();
    const storedRow = (seq: number): MessageRow =>
      row(seq, `m${seq}`, new Date(Date.parse('2026-06-01T00:00:00Z') + seq * 60_000).toISOString());
    const all = Array.from({ length: 70 }, (_, i) => storedRow(i));
    mockStored(
      [{
        task_id: 'task-1',
        max_seq: 69,
        n: 70,
        top: { role: 'user', content: 'm69', ts: storedRow(69).ts },
      }],
      all.slice(-64),
      all
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // A window that skips the rows in between: m0 sits just before the top in
    // the batch, and the store holds it at seq 0 — far outside the lookback.
    await writer.upsertMessages([
      row(0, 'm0', storedRow(0).ts),
      row(1, 'm69', storedRow(69).ts),
      row(2, 'new', new Date(Date.parse('2026-06-01T00:00:00Z') + 70 * 60_000).toISOString()),
    ]);

    expect(insertedContents()).toEqual(['new']);
    expect(writer.getMetrics()).toMatchObject({
      messageAppendsAnchored: 1,
      // The store holds m0 as it stands: nothing was skipped, nothing is drifted.
      messageAppendsPreAnchorSkipped: 0,
      messageAppendsPreAnchorAbsent: 0,
    });
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  /**
   * The reach bound: only the 63 rows nearest the anchor are examined, so the
   * head of a normal batch is never reported as a skipped prefix. The lookup
   * answers from the tail here, so the 5 batch rows before the window would
   * count as holes if they were examined.
   */
  test('#5278: rows beyond the lookback are not counted — a full transcript is not a finding', async () => {
    const writer = createWriter();
    await writer.init();
    const storedRow = (seq: number): MessageRow =>
      row(seq, `m${seq}`, new Date(Date.parse('2026-06-01T00:00:00Z') + seq * 60_000).toISOString());
    mockStored(
      [{
        task_id: 'task-1',
        max_seq: 69,
        n: 70,
        top: { role: 'user', content: 'm69', ts: storedRow(69).ts },
      }],
      Array.from({ length: 64 }, (_, i) => storedRow(6 + i))
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // A window that starts one row after the conversation's first entry: its
    // positions are not the conversation's seqs, so the anchored path runs.
    const batch = Array.from({ length: 71 }, (_, i) => row(i, `m${i + 1}`, storedRow(i + 1).ts));
    await writer.upsertMessages(batch);

    expect(insertedContents()).toEqual(['m70', 'm71']);
    expect(insertedSeqs()).toEqual([70, 71]);
    expect(writer.getMetrics()).toMatchObject({
      messageAppendsAnchored: 1,
      messageAppendsPreAnchorSkipped: 0,
      messageAppendsPreAnchorAbsent: 0,
    });
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  /**
   * Review 6304240697 (po-2026), case P6: the "held instant" carries the ROLE.
   * A stored USER row at the instant of an absent ASSISTANT row does not make
   * that row "drifted" — no stored row carries the assistant role there. With
   * the role dropped from the key, this row was reported drifted and the
   * absent count lost it; no other test saw that.
   */
  test('#5278: a stored row of ANOTHER role at the same instant does not make a prefix row drifted', async () => {
    const writer = createWriter();
    await writer.init();
    mockStored(
      [{
        task_id: 'task-1',
        max_seq: 3,
        n: 4,
        top: { role: 'user', content: 'stored-top', ts: '2026-06-01T10:02:00Z' },
      }],
      [
        row(0, 'stored-0', '2026-06-01T10:00:00Z'),
        row(1, 'stored-1', '2026-06-01T10:01:00Z'),
        row(2, 'stored-2', '2026-06-01T10:01:30Z'),
        row(3, 'stored-top', '2026-06-01T10:02:00Z'),
      ]
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // The same shifted window as the drift case, but the prefix row is an
    // ASSISTANT row at 'stored-1''s instant — the store holds a USER row there.
    await writer.upsertMessages([
      row(0, 'assistant-never-stored', '2026-06-01T10:01:00Z', 'assistant'),
      row(1, 'stored-2', '2026-06-01T10:01:30Z'),
      row(2, 'stored-top', '2026-06-01T10:02:00Z'),
      row(3, 'new', '2026-06-01T10:03:00Z'),
    ]);

    expect(insertedContents()).toEqual(['new']);
    expect(insertedSeqs()).toEqual([4]);
    expect(writer.getMetrics()).toMatchObject({
      messageAppendsAnchored: 1,
      messageAppendsPreAnchorSkipped: 1,
      messageAppendsPreAnchorAbsent: 1,
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('1 absent');
    warn.mockRestore();
  });

  /**
   * Review 6304240697 (po-2026), case P7: a twin of the hole sits in the batch
   * BEFORE the reach, and the store holds one copy — the twin's own. That copy
   * stands for the twin, not for the hole near the anchor: the hole is
   * counted. Without the `earlier` term the twin's copy was spent on the hole
   * and it went unreported; no other test saw that.
   */
  test('#5278: a twin beyond the reach keeps its stored copy — the hole near the anchor is counted', async () => {
    const writer = createWriter();
    await writer.init();
    const storedRow = (seq: number): MessageRow =>
      row(seq, `m${seq}`, new Date(Date.parse('2026-06-01T00:00:00Z') + seq * 60_000).toISOString());
    const all = Array.from({ length: 70 }, (_, i) => storedRow(i));
    mockStored(
      [{
        task_id: 'task-1',
        max_seq: 69,
        n: 70,
        top: { role: 'user', content: 'm69', ts: storedRow(69).ts },
      }],
      all.slice(-64),
      all
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // m0 (index 0) is beyond the 63-row reach of the anchor (index 70); its
    // twin (index 69, same role, instant and content) sits just before the
    // anchor and was never stored — the store holds ONE copy, at seq 0.
    const batch = [
      ...Array.from({ length: 69 }, (_, i) => storedRow(i)),
      row(0, 'm0', storedRow(0).ts),
      storedRow(69),
      row(0, 'new', new Date(Date.parse('2026-06-01T00:00:00Z') + 70 * 60_000).toISOString()),
    ].map((r, i) => ({ ...r, seq: i }));
    await writer.upsertMessages(batch);

    expect(insertedContents()).toEqual(['new']);
    expect(insertedSeqs()).toEqual([70]);
    expect(writer.getMetrics()).toMatchObject({
      messageAppendsAnchored: 1,
      messageAppendsPreAnchorSkipped: 1,
    });
    warn.mockRestore();
  });
});

// ─── #5322: a batch inside an INNER hole ──────────────────────────────

/**
 * A non-contiguous task (the store holds less than `max_seq + 1` rows) has
 * INNER holes: seqs no row holds, between two stored rows. The store has no
 * UPDATE or DELETE on `messages`, so a row written at a wrong seq stays for
 * good — and it closes the hole to the heal, which fills the holes the store
 * reports.
 *
 * The rule pinned here: a row that falls inside an inner hole is written ONLY
 * for a fill the caller declares as proven (`provenGapFill`). No test of the
 * batch can take its place — the second test shows why.
 */
describe('PgUnifiedStoreWriter — #5322 a batch inside an INNER hole', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockConnect.mockResolvedValue(mockClient);
    mockQuery.mockResolvedValue({ rows: [], rowCount: 0 });
    mockEnd.mockResolvedValue(undefined);
    mockClient.release.mockReset();
    sqlViolations.length = 0;
  });

  /** The console spies of the current test, restored once it is over. */
  const spies: Array<{ mockRestore(): void }> = [];

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
    // The mock answered from the bound parameters; the SQL shapes it expected
    // are asserted here, where `withRetry` cannot swallow the failure.
    expect(sqlViolations).toEqual([]);
  });

  /** Silence the #5322 warning for the current test; the spy is restored after it. */
  function quietWarn() {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    spies.push(spy);
    return spy;
  }

  /** The closed ranges, as a flat list of seqs. */
  function seqs(...ranges: Array<[number, number]>): number[] {
    return ranges.flatMap(([from, to]) => Array.from({ length: to - from + 1 }, (_, i) => from + i));
  }

  /**
   * task-1: stored seq 0..9 and 20..29 — one hole, 10..19, framed by the
   * stored rows 9 and 20. `at(i)` is the instant of the conversation's row i.
   */
  function holeRange() {
    const at = (seq: number) =>
      new Date(Date.parse('2026-06-01T00:00:00Z') + seq * 60_000).toISOString();
    const storedRow = (seq: number): MessageRow => row(seq, `s${seq}`, at(seq));
    const all = [
      ...Array.from({ length: 10 }, (_, i) => storedRow(i)),
      ...Array.from({ length: 10 }, (_, i) => storedRow(i + 20)),
    ];
    return { at, storedRow, all };
  }

  /** What the pre-flight aggregate answers for a task: its range and its top row. */
  function storedOf(taskId: string, rows: MessageRow[]) {
    const top = rows.reduce((highest, r) => (r.seq > highest.seq ? r : highest));
    return {
      task_id: taskId,
      max_seq: top.seq,
      n: rows.length,
      top: { role: top.role, content: top.content, ts: top.ts },
    };
  }

  /** task-1 and its hole, as the mock store holds it. */
  function mockHoleRange() {
    const range = holeRange();
    mockStored([storedOf('task-1', range.all)], range.all, range.all, [{ from: 10, to: 19 }]);
    return range;
  }

  test('a windowed batch writes NOTHING inside an inner hole', async () => {
    const writer = createWriter();
    await writer.init();
    const { at } = mockHoleRange();
    const warn = quietWarn();

    // A windowed skeleton (#4352 g9) is numbered from 0: its positions are its
    // own, not the conversation's — the rows it carries at 10..19 are NOT the
    // conversation's rows 10..19.
    await writer.upsertMessages(
      Array.from({ length: 30 }, (_, i) => row(i, `w${i}`, at(i + 100)))
    );

    // The rows at stored seqs go as before — `DO NOTHING` is what keeps the
    // stored ones. The ten rows the batch places in the hole do not go.
    expect(insertedSeqs()).toEqual(seqs([0, 9], [20, 29]));
    expect(holeQueries()).toEqual(['task-1']);
    expect(writer.getMetrics().messageAppendsHoleHeld).toBe(10);
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0][0]);
    expect(line).toContain('#5322');
    // The warning points at the heal that fills a hole; it promises none.
    expect(line).toContain('--fill-gaps');
    expect(line).not.toContain('healable');
  });

  /**
   * Why no anchor is tested on the batch: the two rows that frame the hole
   * here ARE the stored rows — same role, instant and content, the identity of
   * #5266 — and the rows between them are still not the conversation's. A
   * window carries the head and the tail of a transcript; where a stored row's
   * identity is repeated at the place of the window that lands on the edge of
   * a hole, the anchor holds for a wrong batch. The writer sees the batch
   * only: it cannot tell this one from the true transcript, because the rows
   * that would show the repeat are the ones a window does not carry.
   */
  test('matching the stored rows on BOTH sides of the hole proves nothing — the hole rows are held', async () => {
    const writer = createWriter();
    await writer.init();
    const { at, storedRow } = mockHoleRange();
    quietWarn();

    await writer.upsertMessages([
      ...Array.from({ length: 9 }, (_, i) => row(i, `w${i}`, at(i + 100))),
      storedRow(9),
      ...Array.from({ length: 10 }, (_, i) => row(10 + i, `x${10 + i}`, at(i + 200))),
      storedRow(20),
      ...Array.from({ length: 9 }, (_, i) => row(21 + i, `w${21 + i}`, at(i + 300))),
    ]);

    // The rows at stored seqs go (`DO NOTHING` keeps the stored ones); the
    // ten rows between the two matching neighbours do not.
    expect(insertedSeqs()).toEqual(seqs([0, 9], [20, 29]));
    expect(writer.getMetrics().messageAppendsHoleHeld).toBe(10);
  });

  /**
   * The price of the rule: the conversation's own rows, at their true
   * positions, are held inside the hole as well — they match the stored rows
   * at the hole's edges exactly as the batch above does. A hole is filled by
   * the heal, which proves the place of its rows; it is no longer filled by
   * a refresh.
   */
  test('a batch at the conversation\'s own positions is held too — the writer cannot tell it apart', async () => {
    const writer = createWriter();
    await writer.init();
    const { storedRow } = mockHoleRange();
    quietWarn();

    await writer.upsertMessages(Array.from({ length: 30 }, (_, i) => storedRow(i)));

    expect(insertedSeqs()).toEqual(seqs([0, 9], [20, 29]));
    expect(writer.getMetrics().messageAppendsHoleHeld).toBe(10);
  });

  test('a batch that carries the hole alone is held when nothing declares it', async () => {
    const writer = createWriter();
    await writer.init();
    const { storedRow } = mockHoleRange();
    quietWarn();

    // The heal's own shape — the rows of the hole and nothing else. The shape
    // of a batch is not a proof: it is the declaration that opens the hole.
    await writer.upsertMessages(Array.from({ length: 10 }, (_, i) => storedRow(10 + i)));

    expect(insertCalls()).toHaveLength(0);
    expect(writer.getMetrics().messageAppendsHoleHeld).toBe(10);
  });

  test('a fill the caller declares as proven is written as it is, without reading the holes', async () => {
    const writer = createWriter();
    await writer.init();
    const { storedRow } = mockHoleRange();

    await writer.upsertMessages(
      Array.from({ length: 10 }, (_, i) => storedRow(10 + i)),
      { provenGapFill: true }
    );

    expect(insertedSeqs()).toEqual(seqs([10, 19]));
    expect(writer.getMetrics().messageAppendsHoleHeld).toBe(0);
    // The decision is the caller's proof: the writer does not re-read the holes
    // and second-guess it.
    expect(holeQueries()).toEqual([]);
  });

  /**
   * The heal plans a chunk for ONE hole; a row lands at the hole's first seq
   * before the chunk is written, and the hole is split. A rule that re-read the
   * shape of the hole at write time would hold part of a proven plan. Declared:
   * the chunk goes whole (`DO NOTHING` keeps the row the store took at seq 10).
   * The same chunk without the declaration: held.
   */
  test('a declared fill does not depend on the shape of the hole at write time', async () => {
    const writer = createWriter();
    await writer.init();
    const { storedRow, all } = holeRange();
    const withEdge = [...all, storedRow(10)];
    mockStored([storedOf('task-1', withEdge)], withEdge, withEdge, [{ from: 11, to: 19 }]);
    quietWarn();
    const chunk = Array.from({ length: 10 }, (_, i) => storedRow(10 + i));

    await writer.upsertMessages(chunk, { provenGapFill: true });
    expect(insertedSeqs(0)).toEqual(seqs([10, 19]));
    expect(holeQueries()).toEqual([]);

    await writer.upsertMessages(chunk);
    // Seq 10 is stored now: it is in no hole. The rest sits in the hole 11..19.
    expect(insertedSeqs(1)).toEqual([10]);
    expect(holeQueries()).toEqual(['task-1']);
    expect(writer.getMetrics().messageAppendsHoleHeld).toBe(9);
  });

  test('rows above the stored top of a non-contiguous task are unchanged', async () => {
    const writer = createWriter();
    await writer.init();
    const { storedRow } = mockHoleRange();

    // Past the top, the range misses its end (the heal of #5266), not an
    // inner hole: unchanged, and the holes are not even read.
    await writer.upsertMessages([storedRow(30), storedRow(31), storedRow(32)]);

    expect(insertedSeqs()).toEqual([30, 31, 32]);
    expect(holeQueries()).toEqual([]);
  });

  /**
   * #5356 — the OTHER shape of a batch above the top of a non-contiguous
   * task. The slice of the test above is written at the conversation's own
   * positions; a windowed skeleton (#4352 g9) is not — its positions are the
   * window's. Before the fix, every row above the stored top was kept as it
   * was: the window's positions 301..399 would have been written at seqs
   * 301..399 carrying the transcript's entries 401..499 — ~2 000 rows shifted
   * by the window's offset on the real case, and the store has no
   * UPDATE/DELETE to take them back.
   *
   * The row AT the stored top is what tells the two apart: when it is not the
   * stored top, the batch is a window, and the rows above the top are taken
   * from the anchor — the window is searched for the stored top's identity,
   * and what follows it is renumbered from the stored top. When the window
   * does not carry the stored top, nothing is appended (held), never the
   * window's positions.
   */
  test('a windowed batch above the top of a NON-contiguous task is anchored, not written at its positions', async () => {
    const writer = createWriter();
    await writer.init();
    quietWarn();

    // The store: seqs 0..100 and 151..300 — a hole, 101..150, and a top at
    // 300. Entry `n` is stored at seq `n`.
    const at = (n: number) =>
      new Date(Date.parse('2026-06-01T00:00:00Z') + n * 60_000).toISOString();
    const stored = [
      ...Array.from({ length: 101 }, (_, i) => row(i, `e${i}`, at(i))),
      ...Array.from({ length: 150 }, (_, i) => row(i + 151, `e${i + 151}`, at(i + 151))),
    ];
    mockStored([storedOf('task-1', stored)], stored, stored, [{ from: 101, to: 150 }]);

    // A windowed skeleton numbered from 0: its position p carries the
    // transcript's entry p + 100. The stored top (entry 300) sits at
    // position 200 — and position 300 is NOT that top.
    await writer.upsertMessages(
      Array.from({ length: 400 }, (_, p) => row(p, `e${p + 100}`, at(p + 100)))
    );

    const seqList = insertedSeqs();
    const contents = insertedContents();
    const bySeq = new Map<number, string | null>();
    seqList.forEach((seq, i) => bySeq.set(seq, contents[i]));

    // Above the top, the INSERT carries the transcript's entries 301..499 at
    // their own seqs — not the window's rows 301..399 carrying 401..499.
    expect([...bySeq.keys()].filter(seq => seq > 300).sort((a, b) => a - b))
      .toEqual(seqs([301, 499]));
    expect(bySeq.get(301)).toBe('e301');
    expect(bySeq.get(400)).toBe('e400');
    expect(bySeq.get(499)).toBe('e499');
    // The exact rewrite the defect wrote: window position 301 carried entry 401.
    expect(bySeq.get(301)).not.toBe('e401');

    expect(writer.getMetrics().messageAppendsAnchored).toBe(1);
    // The window's rows landing in the hole are held, as for any batch.
    expect(writer.getMetrics().messageAppendsHoleHeld).toBe(50);
  });

  test('the holes are read for the task they concern: two tasks, two holes, one batch', async () => {
    const writer = createWriter();
    await writer.init();
    const task1 = holeRange();
    // task-2: stored seq 0..4 and 40..44 — one hole, 5..39.
    const rowOf = (taskId: string, seq: number): MessageRow => ({
      ...row(seq, `t ${taskId} ${seq}`, task1.at(seq + 1000)),
      task_id: taskId,
    });
    const task2 = [
      ...Array.from({ length: 5 }, (_, i) => rowOf('task-2', i)),
      ...Array.from({ length: 5 }, (_, i) => rowOf('task-2', i + 40)),
    ];
    mockStored(
      [storedOf('task-1', task1.all), storedOf('task-2', task2)],
      [...task1.all, ...task2],
      [...task1.all, ...task2],
      [{ task_id: 'task-1', from: 10, to: 19 }, { task_id: 'task-2', from: 5, to: 39 }]
    );
    quietWarn();

    await writer.upsertMessages([
      ...Array.from({ length: 30 }, (_, i) => row(i, `w${i}`, task1.at(i + 100))),
      ...Array.from({ length: 45 }, (_, i) => rowOf('task-2', i)),
    ]);

    const keys = (task: string, ...ranges: Array<[number, number]>) =>
      seqs(...ranges).map(seq => `${task}:${seq}`);
    // Each task lost the rows of ITS hole, and only those.
    expect(insertedKeys()).toEqual([
      ...keys('task-1', [0, 9], [20, 29]),
      ...keys('task-2', [0, 4], [40, 44]),
    ]);
    expect(holeQueries()).toEqual(['task-1', 'task-2']);
    expect(writer.getMetrics().messageAppendsHoleHeld).toBe(10 + 35);
  });

  test('the hold does not depend on the order of the rows in the batch', async () => {
    const writer = createWriter();
    await writer.init();
    const { at, storedRow } = mockHoleRange();
    quietWarn();

    // Two rows claim a seq inside the hole, two claim a stored seq.
    const inHole = [storedRow(12), row(12, 'another row at the same seq', at(900))];
    const atStored = [storedRow(25), row(25, 'another row at the same seq', at(901))];
    for (const batch of [[...inHole, ...atStored], [...atStored, ...inHole]]) {
      mockQuery.mockClear();
      await writer.upsertMessages(batch);
      expect(insertedSeqs()).toEqual([25, 25]);
    }
    expect(writer.getMetrics().messageAppendsHoleHeld).toBe(4);
  });

  test('a contiguous task does not read the holes', async () => {
    const writer = createWriter();
    await writer.init();
    const { at, storedRow } = holeRange();
    const whole = Array.from({ length: 30 }, (_, i) => storedRow(i));
    mockStored([storedOf('task-1', whole)], whole, whole, [{ from: 10, to: 19 }]);

    // A window numbered from 0 on a contiguous range is the case of #5266: the
    // batch is aligned on the stored top, not filtered by hole.
    await writer.upsertMessages(
      Array.from({ length: 30 }, (_, i) => row(i, `w${i}`, at(i + 100)))
    );

    expect(holeQueries()).toEqual([]);
    expect(writer.getMetrics().messageAppendsHoleHeld).toBe(0);
  });

  /**
   * `upsertMessages` is in autocommit: the holes are read in one statement and
   * the rows written in the next. A batch is never written ahead of its holes —
   * a hole read that fails fails that attempt whole, and the retry reads again.
   */
  test('nothing is written before the holes are read: a hole read that fails fails the attempt', async () => {
    const writer = new PgUnifiedStoreWriter({
      connectionString: 'postgres://test:test@localhost:5432/unified_store',
      poolMax: 2,
      statementTimeoutMs: 3000,
      baseDelayMs: 0, // the retry stays instant
    });
    await writer.init();
    const { at } = mockHoleRange();
    const answer = mockQuery.getMockImplementation();
    let holeReads = 0;
    mockQuery.mockImplementation((sql: string, params?: unknown[]) => {
      if (typeof sql === 'string' && sql.includes('LEAD(seq)')) {
        holeReads++;
        return holeReads === 1 ? Promise.reject(new Error('statement timeout')) : answer?.(sql, params);
      }
      return answer?.(sql, params);
    });
    quietWarn();

    await writer.upsertMessages(
      Array.from({ length: 30 }, (_, i) => row(i, `w${i}`, at(i + 100)))
    );

    expect(holeReads).toBe(2);
    expect(writer.getMetrics().upsertsRetried).toBe(1);
    // One INSERT only: the attempt that could not read the holes wrote nothing.
    expect(insertCalls()).toHaveLength(1);
    expect(insertedSeqs()).toEqual(seqs([0, 9], [20, 29]));
  });

  test('one warning per task per hour — the counter keeps counting', async () => {
    const writer = createWriter();
    await writer.init();
    const { at } = mockHoleRange();
    const warn = quietWarn();
    const batch = Array.from({ length: 30 }, (_, i) => row(i, `w${i}`, at(i + 100)));

    // The refresh worker re-sends the same skeleton every 2 min.
    await writer.upsertMessages(batch);
    await writer.upsertMessages(batch);

    expect(writer.getMetrics().messageAppendsHoleHeld).toBe(20);
    expect(warn).toHaveBeenCalledTimes(1);
  });
  /**
   * #5322 — the run above the stored top. A batch that skips a seq above the
   * top would open a NEW inner hole around whatever another batch wrote
   * there in between: the holes are read in one statement and the rows are
   * written in the next. The writer keeps the run itself, so the guarantee
   * does not rest on the numbering of the callers.
   */
  test('a batch that skips a seq above the stored top writes only the run from it', async () => {
    const writer = createWriter();
    await writer.init();
    const { storedRow } = mockHoleRange();
    const warn = quietWarn();

    // The stored top is 29. The batch carries 30..32 and then 34, 35: 33 is
    // missing, so the run stops there.
    await writer.upsertMessages([
      storedRow(30),
      storedRow(31),
      storedRow(32),
      storedRow(34),
      storedRow(35),
    ]);

    expect(insertedSeqs()).toEqual([30, 31, 32]);
    // The holes are not read: no row of this batch is at or below the top.
    expect(holeQueries()).toEqual([]);
    expect(writer.getMetrics().messageAppendsHoleHeld).toBe(2);
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0][0]);
    expect(line).toContain('#5322');
    expect(line).toContain('above the stored top');
  });

  /**
   * The interleaving the hole read cannot see: a batch that starts past the
   * top writes NOTHING, so it cannot open a hole around a row another batch
   * wrote there a moment earlier.
   */
  test('a batch that starts past the stored top writes nothing', async () => {
    const writer = createWriter();
    await writer.init();
    const { at } = mockHoleRange();
    quietWarn();

    await writer.upsertMessages([row(84, 'w84', at(900))]);

    expect(insertCalls()).toHaveLength(0);
    expect(writer.getMetrics().messageAppendsHoleHeld).toBe(1);
  });

  test('a batch that starts one seq past the top writes nothing', async () => {
    const writer = createWriter();
    await writer.init();
    const { storedRow } = mockHoleRange();
    const warn = quietWarn();

    // The stored top is 29: the run starts at 30, which the batch does not carry.
    await writer.upsertMessages([storedRow(31), storedRow(32)]);

    expect(insertCalls()).toHaveLength(0);
    expect(writer.getMetrics().messageAppendsHoleHeld).toBe(2);
    // Nothing of the batch landed: the warning must not say that rows were.
    const text = String(warn.mock.calls[0][0]);
    expect(text).toContain('No row of the batch is written');
    expect(text).not.toContain('are written');
  });

  /**
   * The two batches of the interleaving, in the order that would open the
   * hole: the first writes the run from the top, the second would have opened
   * a hole ABOVE it — a row past the run, without the seqs up to it. The
   * second is held, so the hole never appears.
   */
  test('a row past the run another batch wrote is held: no hole opens above that run', async () => {
    const writer = createWriter();
    await writer.init();
    const at = (seq: number) =>
      new Date(Date.parse('2026-06-01T00:00:00Z') + seq * 60_000).toISOString();
    // Stored 0..59 and 70..80 — one hole, 60..69, and a top at 80.
    const stored = [
      ...Array.from({ length: 60 }, (_, i) => row(i, `s${i}`, at(i))),
      ...Array.from({ length: 11 }, (_, i) => row(i + 70, `s${i + 70}`, at(i + 70))),
    ];
    mockStored([storedOf('task-1', stored)], stored, stored, [{ from: 60, to: 69 }]);
    const warn = quietWarn();

    // A: the run from the top, 81..99 — written.
    await writer.upsertMessages(Array.from({ length: 19 }, (_, i) => row(81 + i, `a${81 + i}`, at(1000 + i))));
    expect(insertedSeqs(0)).toEqual(seqs([81, 99]));

    // B: one row past the run A wrote, without the run from it — held, so no
    // hole can open above A's run (100..104 would be missing under 105). The
    // seq is PAST A's run (81..99) on purpose: a seq inside it would collide
    // with a row A wrote, and a real store would discard it (DO NOTHING) — no
    // hole would appear there. This mock has no DO NOTHING and keeps its top
    // at 80, so it tells the two rules apart at either seq; a real store,
    // only at this one.
    await writer.upsertMessages([row(105, 'b105', at(2000))]);
    expect(insertCalls()).toHaveLength(1);
    expect(writer.getMetrics().messageAppendsHoleHeld).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('above the stored top');
  });

  test('the run above the top does not depend on the order of the rows in the batch', async () => {
    const writer = createWriter();
    await writer.init();
    const { storedRow } = mockHoleRange();
    quietWarn();

    const batch = [storedRow(30), storedRow(31), storedRow(32), storedRow(34), storedRow(35)];
    for (const ordered of [batch, [...batch].reverse()]) {
      mockQuery.mockClear();
      await writer.upsertMessages(ordered);
      // The INSERT keeps the order of the batch; the rows held do not depend on it.
      expect([...insertedSeqs()].sort((a, b) => a - b)).toEqual([30, 31, 32]);
    }
    expect(writer.getMetrics().messageAppendsHoleHeld).toBe(4);
  });

  /**
   * The scope boundary: on a CONTIGUOUS task nothing changes. The FIRST hole
   * of a task comes from a batch that skips a seq above the top — outside
   * #5322, which is about a batch meeting a hole that is already there.
   */
  test('on a contiguous task too, a batch that skips a seq above the top writes only the run from it', async () => {
    const writer = createWriter();
    await writer.init();
    const { storedRow } = holeRange();
    const whole = Array.from({ length: 30 }, (_, i) => storedRow(i));
    mockStored([storedOf('task-1', whole)], whole, whole, [{ from: 10, to: 19 }]);
    const warn = quietWarn();

    await writer.upsertMessages([row(30, 'w30', '2026-06-01T10:00:00Z'), row(32, 'w32', '2026-06-01T12:00:00Z')]);

    // The run from the top is 30; 31 is not carried, so 32 is not written:
    // writing it would OPEN a hole around the row another batch wrote at 30.
    expect(insertedSeqs()).toEqual([30]);
    // The run landed: the warning says up to where.
    expect(String(warn.mock.calls[0][0])).toContain('The rows up to seq 30 are written');
    expect(holeQueries()).toEqual([]);
    expect(writer.getMetrics().messageAppendsHoleHeld).toBe(1);
  });

  /**
   * The same on a CONTIGUOUS task: a batch that starts past the top writes
   * NOTHING, so the hole it would have opened around the rows another batch
   * wrote there a moment earlier never appears.
   */
  test('on a contiguous task a batch that starts past the stored top writes nothing', async () => {
    const writer = createWriter();
    await writer.init();
    const { storedRow } = holeRange();
    const whole = Array.from({ length: 30 }, (_, i) => storedRow(i));
    mockStored([storedOf('task-1', whole)], whole, whole, []);
    quietWarn();

    await writer.upsertMessages([row(84, 'w84', '2026-06-01T10:00:00Z')]);

    expect(insertCalls()).toHaveLength(0);
    expect(writer.getMetrics().messageAppendsHoleHeld).toBe(1);
  });
});
