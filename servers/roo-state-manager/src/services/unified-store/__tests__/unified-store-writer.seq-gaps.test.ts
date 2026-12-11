/**
 * #5303 — `readMessageSeqGaps`: the INNER holes of a task's message rows.
 *
 * A rejected batch leaves its seqs missing while later batches land: the store
 * holds a hole strictly between two stored rows, and the end heal cannot reach
 * it (its anchor is already past it). `LEAD(seq)` over the task's rows answers
 * every hole in one pass; the missing end at the top is not one (no next row).
 *
 * Mocked pool, the pattern of unified-store-writer.seq-range.test.ts.
 *
 * @module services/unified-store/__tests__/unified-store-writer.seq-gaps.test
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { PgUnifiedStoreWriter } from '../PgUnifiedStoreWriter.js';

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

/** A connected writer. The pool probe of `init()` is not the reader's business. */
async function readyWriter(): Promise<PgUnifiedStoreWriter> {
  const writer = new PgUnifiedStoreWriter({
    connectionString: 'postgres://test:test@localhost:5432/unified_store',
    poolMax: 2,
    statementTimeoutMs: 3000,
  });
  await writer.init();
  vi.clearAllMocks();
  return writer;
}

describe('PgUnifiedStoreWriter.readMessageSeqGaps — #5303 the inner holes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockConnect.mockResolvedValue(mockClient);
    mockQuery.mockResolvedValue({ rows: [], rowCount: 0 });
    mockEnd.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('answers with the closed ranges between stored seqs, in seq order, on one connection', async () => {
    // Stored seqs 0..2, 5..6, 9..10 — holes 3..4 and 7..8.
    mockQuery.mockResolvedValue({
      rows: [
        { gap_from: 3, gap_to: 4 },
        { gap_from: 7, gap_to: 8 },
      ],
    });
    const writer = await readyWriter();

    const gaps = await writer.readMessageSeqGaps('task-1');

    expect(gaps).toEqual([{ from: 3, to: 4 }, { from: 7, to: 8 }]);
    const [sql, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    // A single indexed pass: the next stored seq decides whether a hole exists.
    expect(sql).toContain('LEAD(seq)');
    expect(sql).toContain('next_seq > seq + 1');
    // The hole is CLOSED on both sides: the seqs strictly between the two
    // stored rows (review of ms#2150 — off-by-one bounds survived before).
    expect(sql).toContain('seq + 1 AS gap_from');
    expect(sql).toContain('next_seq - 1 AS gap_to');
    expect(sql).toContain('task_id = $1');
    expect(params).toEqual(['task-1']);
    expect(mockConnect).toHaveBeenCalledTimes(1);
    expect(mockClient.release).toHaveBeenCalledTimes(1);
  });

  test('the driver counts come back as numbers, not strings', async () => {
    mockQuery.mockResolvedValue({ rows: [{ gap_from: '3', gap_to: '4' }] });
    const writer = await readyWriter();

    const gaps = await writer.readMessageSeqGaps('task-1');

    expect(gaps).toEqual([{ from: 3, to: 4 }]);
  });

  test('a task with no hole answers with an empty list', async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    const writer = await readyWriter();

    await expect(writer.readMessageSeqGaps('task-1')).resolves.toEqual([]);
  });

  test('it throws when the store does not answer, and gives the connection back', async () => {
    // Reader semantics: a failed read is never "no hole".
    const writer = await readyWriter();
    mockQuery.mockRejectedValue(new Error('connection refused'));

    await expect(writer.readMessageSeqGaps('task-1')).rejects.toThrow('connection refused');
    expect(mockClient.release).toHaveBeenCalledTimes(1);
  });
});