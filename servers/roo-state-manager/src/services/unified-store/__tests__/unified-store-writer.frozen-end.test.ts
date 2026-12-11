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
 * The pre-flight aggregate: the stored range AND the stored top row (the
 * identity a batch is aligned with).
 */
function mockStored(
  stored: Array<{
    task_id: string;
    max_seq: number;
    n: number;
    top?: { role: string; content: string | null; ts: string } | null;
  }>,
  tail: MessageRow[] = [],
  /**
   * Every stored row — what the lookup by instant reads (#5266 review
   * 6293006311). Defaults to the tail: a test that does not need a store deeper
   * than its lookback is unchanged.
   */
  all: MessageRow[] = tail
) {
  mockQuery.mockImplementation((sql: string, params?: unknown[]) => {
    if (typeof sql === 'string' && sql.includes('MAX(seq)')) {
      return Promise.resolve({
        rows: stored.map(s => ({
          task_id: s.task_id,
          max_seq: String(s.max_seq),
          n: String(s.n),
          max_ts: s.top?.ts ?? null,
          top_role: s.top?.role ?? null,
          top_content: s.top?.content ?? null,
          top_ts: s.top?.ts ?? null,
        })),
        rowCount: stored.length,
      });
    }
    // The stored tail (the anchor candidates).
    if (typeof sql === 'string' && sql.includes('seq >= $2 AND seq <= $3')) {
      return Promise.resolve({ rows: tail, rowCount: tail.length });
    }
    // The stored rows at given instants, at or below a seq — anywhere in the task.
    if (typeof sql === 'string' && sql.includes('ts = ANY($2::timestamptz[])')) {
      const instants = new Set((params?.[1] as string[]).map(stamp => Date.parse(stamp)));
      const maxSeq = params?.[2] as number;
      const rows = all.filter(r => instants.has(Date.parse(r.ts)) && r.seq <= maxSeq);
      return Promise.resolve({ rows, rowCount: rows.length });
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
function insertedSeqs(): number[] {
  const calls = insertCalls();
  if (calls.length === 0) return [];
  return (calls[0][1] as unknown[])[2] as number[];
}

function insertedContents(): (string | null)[] {
  const calls = insertCalls();
  if (calls.length === 0) return [];
  return (calls[0][1] as unknown[])[4] as (string | null)[];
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
      [{ ...row(storeMaxSeq, storedTop.content, storedTop.ts) }]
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
    expect(writer.getMetrics().messageAppendsAnchored).toBe(0);
    warn.mockRestore();
  });

  test('two rows matching the stored top are AMBIGUOUS — the batch is HELD, not guessed', async () => {
    const writer = createWriter();
    await writer.init();
    // 58 % of the transcript rows carry an empty content: two rows of the batch
    // claim the identity of the stored top. Taking the last one would silently
    // drop the rows between the two — and the store has no UPDATE/DELETE to
    // repair that. The batch is held; the heal writes at absolute positions.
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
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // No row at the stored mark (seq 2): the batch straddles the stored range
    // and goes through the anchored path.
    await writer.upsertMessages([
      row(0, '', topTs),
      row(1, '', topTs),
      row(3, 'would-be-appended', '2026-06-01T10:03:00Z'),
    ]);

    expect(insertCalls()).toHaveLength(0);
    expect(writer.getMetrics().messageAppendsHeld).toBe(1);
    expect(writer.getMetrics().messageAppendsAmbiguous).toBe(1);
    expect(writer.getMetrics().messageAppendsAnchored).toBe(0);
    warn.mockRestore();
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

  test('a NON-contiguous stored range keeps today behaviour (everything is sent)', async () => {
    const writer = createWriter();
    await writer.init();
    mockStored([{ task_id: 'task-1', max_seq: 5, n: 3 }]);

    await writer.upsertMessages([
      row(0, 'a', '2026-06-01T10:00:00Z'),
      row(1, 'b', '2026-06-01T10:01:00Z'),
    ]);

    expect(insertedSeqs()).toEqual([0, 1]);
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
});
