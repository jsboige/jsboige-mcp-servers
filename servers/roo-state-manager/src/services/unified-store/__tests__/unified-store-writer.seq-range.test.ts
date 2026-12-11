/**
 * #5266 — `readMessageSeqRange`: the read the heal decides its status from.
 *
 * The heal writes at absolute positions and reads back the seq range its plan
 * occupies (review 6272330245, F3). The row count of the whole task cannot
 * tell its rows from another writer's; the range answers it. The reader
 * answers with a bounded summary — a count and the two boundary rows — never
 * the rows themselves: a planned end can be 100 000 rows.
 *
 * Mocked pool, the pattern of unified-store-writer.frozen-end.test.ts.
 *
 * @module services/unified-store/__tests__/unified-store-writer.seq-range.test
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

/** A row as the driver returns it: `timestamptz` is a Date. */
function pgRow(seq: number, role: string, content: string) {
  return {
    task_id: 'task-1',
    message_id: null,
    seq,
    role,
    content,
    tool_calls: null,
    ts: new Date(Date.UTC(2026, 0, 1, 0, seq)),
  };
}

const iso = (seq: number) => new Date(Date.UTC(2026, 0, 1, 0, seq)).toISOString();

describe('PgUnifiedStoreWriter.readMessageSeqRange — #5266 the heal reads its plan back', () => {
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

  test('answers with the count of the range and its two boundary rows, on one connection', async () => {
    mockQuery.mockImplementation((sql: string, params?: unknown[]) => {
      if (sql.includes('COUNT(*)')) {
        return Promise.resolve({ rows: [{ rows: 30, first_seq: 300, last_seq: 329 }] });
      }
      if (sql.includes('seq = $2')) {
        const seq = Number(params?.[1]);
        return Promise.resolve({ rows: [pgRow(seq, seq === 300 ? 'user' : 'assistant', `msg-${seq}`)] });
      }
      return Promise.resolve({ rows: [] });
    });
    const writer = await readyWriter();

    const range = await writer.readMessageSeqRange('task-1', 300, 329);

    expect(range.rows).toBe(30);
    expect(range.first).toEqual({
      task_id: 'task-1', message_id: null, seq: 300, role: 'user', content: 'msg-300', tool_calls: null, ts: iso(300),
    });
    expect(range.last).toEqual({
      task_id: 'task-1', message_id: null, seq: 329, role: 'assistant', content: 'msg-329', tool_calls: null, ts: iso(329),
    });
    // One round trip for the count, one for each end — nothing fetches the range.
    expect(mockQuery.mock.calls.map(call => [call[0], call[1]])).toEqual([
      [expect.stringContaining('COUNT(*)'), ['task-1', 300, 329]],
      [expect.stringContaining('seq = $2'), ['task-1', 300]],
      [expect.stringContaining('seq = $2'), ['task-1', 329]],
    ]);
    expect(mockConnect).toHaveBeenCalledTimes(1);
    expect(mockClient.release).toHaveBeenCalledTimes(1);
  });

  test('the count is bound to the task: the range is asked for inside one task', async () => {
    mockQuery.mockResolvedValue({ rows: [{ rows: 0, first_seq: null, last_seq: null }] });
    const writer = await readyWriter();

    await writer.readMessageSeqRange('task-1', 300, 329);

    const [countSql, countParams] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(countSql).toContain('task_id = $1');
    expect(countSql).toContain('seq >= $2 AND seq <= $3');
    expect(countParams).toEqual(['task-1', 300, 329]);
  });

  test('an empty range is empty — its ends are not looked up', async () => {
    mockQuery.mockResolvedValue({ rows: [{ rows: 0, first_seq: null, last_seq: null }] });
    const writer = await readyWriter();

    const range = await writer.readMessageSeqRange('task-1', 300, 329);

    expect(range).toEqual({ rows: 0, first: null, last: null });
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });

  test('an inverted range answers without asking the store', async () => {
    const writer = await readyWriter();

    const range = await writer.readMessageSeqRange('task-1', 330, 329);

    expect(range).toEqual({ rows: 0, first: null, last: null });
    expect(mockQuery).not.toHaveBeenCalled();
    expect(mockConnect).not.toHaveBeenCalled();
  });

  test('it throws when the store does not answer, and gives the connection back', async () => {
    // Reader semantics: a failed read is never "nothing landed".
    const writer = await readyWriter();
    mockQuery.mockRejectedValue(new Error('connection refused'));

    await expect(writer.readMessageSeqRange('task-1', 300, 329)).rejects.toThrow('connection refused');
    expect(mockClient.release).toHaveBeenCalledTimes(1);
  });
});
