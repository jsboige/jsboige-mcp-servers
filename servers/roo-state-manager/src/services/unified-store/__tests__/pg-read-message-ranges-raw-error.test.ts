/**
 * roo-extensions#5320 — the heal's cut reads `readMessageRanges` for its
 * SQLSTATE: a statement timeout (`57014`) must reach the caller with its `code`
 * intact, so `isStatementTimeout` can cut the slice in two (#5302).
 *
 * The cut rests on the read letting the pg error through as it is — no
 * `withRetry` envelope around this call (that contract resolves and swallows
 * failures). This pins the raw-error contract: a future retry wrapper would
 * make this test fail instead of silently disabling the cut.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';

const statementTimeout = () =>
  Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });

const mockQuery = vi.fn();
const mockConnect = vi.fn();
const mockPool = { on: vi.fn(), connect: mockConnect, query: mockQuery, end: vi.fn() };

vi.mock('pg', () => ({ default: { Pool: vi.fn(() => mockPool) } }));

import { PgUnifiedStoreWriter } from '../PgUnifiedStoreWriter.js';

function newWriter(): PgUnifiedStoreWriter {
  return new PgUnifiedStoreWriter({ connectionString: 'postgres://t:t@localhost:5432/x' });
}

describe('#5320 — readMessageRanges lets the pg error through with its code', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockConnect.mockResolvedValue({ query: mockQuery, release: vi.fn() });
    // `init()` issues its own `pool.query` statements: they must succeed, or
    // the rejection would come from init and never from the range read.
    mockQuery.mockImplementation(async (sql: unknown) => {
      if (typeof sql === 'string' && sql.includes('GROUP BY c.task_id')) throw statementTimeout();
      return { rows: [] };
    });
  });

  const rangeQueries = () =>
    mockQuery.mock.calls.filter(
      ([sql]) => typeof sql === 'string' && sql.includes('GROUP BY c.task_id')
    );

  test('a 57014 from the pool rejects the caller with the same code — no retry envelope swallows it', async () => {
    const writer = newWriter();

    await expect(writer.readMessageRanges(['claude-proj--session'])).rejects.toMatchObject({
      code: '57014',
    });
    // One round trip on the range read: `withRetry` would have called again,
    // and its resolving contract would have hidden the error from the cut that
    // reads it.
    expect(rangeQueries()).toHaveLength(1);
  });
});