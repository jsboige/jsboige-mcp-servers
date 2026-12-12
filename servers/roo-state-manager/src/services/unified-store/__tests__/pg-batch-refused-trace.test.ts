/**
 * The durable trace of a batch PostgreSQL refused (roo-extensions#5330).
 *
 * A terminal failure used to print to stderr only — which no seat keeps — and
 * move counters only tests read. It now leaves one line in the journal Logger.
 * These tests pin the line's content and when it is written; that it reaches
 * the journal FILE is pinned by pg-batch-refused-trace.journal.test.ts.
 *
 * @module services/unified-store/__tests__/pg-batch-refused-trace.test
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const mockQuery = vi.fn();
const mockClient = {
  query: mockQuery,
  release: vi.fn(),
};

const mockPool = {
  on: vi.fn(),
  connect: vi.fn(),
  query: vi.fn(),
  end: vi.fn(),
};

vi.mock('pg', () => ({
  default: {
    Pool: vi.fn(() => mockPool),
  },
}));

const loggerError = vi.fn();

vi.mock('@vibesync/core/utils/logger', () => ({
  createLogger: vi.fn(() => ({ error: loggerError, warn: vi.fn(), info: vi.fn(), debug: vi.fn() })),
}));

import { PgUnifiedStoreWriter } from '../PgUnifiedStoreWriter.js';
import type { ConversationBundle, ConversationRow, MessageRow } from '../types.js';

const PG_URL = 'postgres://test:test@localhost:5432/unified_store';
const machineIdBefore = process.env.ROOSYNC_MACHINE_ID;

function setSeat(id: string): void {
  process.env.ROOSYNC_MACHINE_ID = id;
}

/** A SQLSTATE class-22 error, as pg surfaces it: deterministic, retrying cannot help. */
function dataError(suffix = ''): Error & { code: string } {
  return Object.assign(new Error(`invalid byte sequence for encoding "UTF8": 0x00${suffix}`), { code: '22021' });
}

function createWriter(overrides?: { maxRetries?: number }): PgUnifiedStoreWriter {
  return new PgUnifiedStoreWriter({
    connectionString: PG_URL,
    poolMax: 2,
    statementTimeoutMs: 3000,
    baseDelayMs: 0, // no real backoff: the retries stay instant
    ...overrides,
  });
}

function conversationRow(): ConversationRow {
  return {
    task_id: 'task-5330',
    machine_id: 'myia-po-2026',
    harness: 'claude',
    workspace: '/test/workspace',
    parent_task_id: null,
    title: 'Refused batch',
    first_ts: '2026-12-11T10:00:00Z',
    last_ts: '2026-12-11T10:06:49Z',
    msg_count: 3,
    metadata: null,
  };
}

function messageRows(count: number): MessageRow[] {
  return Array.from({ length: count }, (_, seq) => ({
    id: seq + 1,
    task_id: 'task-5330',
    message_id: null,
    seq,
    role: 'user',
    content: 'row',
    tool_calls: null,
    ts: '2026-12-11T10:00:00Z',
  }));
}

function bundle(messages: number): ConversationBundle {
  return { conversation: conversationRow(), messages: messageRows(messages) };
}

/** The one line written, with its parts as `key=value` tokens. */
function tracedLine(): { line: string; context: Record<string, unknown>; tokens: Record<string, string> } {
  const [line, context] = loggerError.mock.calls[0] as [string, Record<string, unknown>];
  const tokens: Record<string, string> = {};
  for (const match of line.matchAll(/(\w+)=(\S+)/g)) tokens[match[1]] = match[2];
  return { line, context, tokens };
}

describe('a refused batch leaves one durable line (#5330)', () => {
  beforeEach(() => {
    setSeat('seat-a');
    mockConnectOk();
    loggerError.mockReset();
  });

  test('a class-22 refusal names the seat, the role, the label and the batch size', async () => {
    mockClient.query.mockRejectedValue(dataError());
    const writer = createWriter();

    const before = Date.now();
    await writer.upsertMessages(messageRows(3)); // resolves: a failure never blocks the caller
    const after = Date.now();

    expect(loggerError).toHaveBeenCalledTimes(1);
    const { line, context, tokens } = tracedLine();
    expect(line).toContain('[PG-BATCH-REFUSED]');
    expect(tokens, line).toMatchObject({
      label: 'upsertMessages',
      seat: 'seat-a',
      role: 'writer',
      reason: 'deterministic',
      rows: '3',
      vintage: 'unknown', // the test runner is not a vintaged build
    });
    expect(line).toContain('invalid byte sequence for encoding "UTF8": 0x00');
    // The stamp is the moment of the refusal, to the millisecond.
    expect(context).toMatchObject({ sqlstate: '22021' });
    const stamped = Date.parse(String(context.ts));
    expect(stamped, String(context.ts)).toBeGreaterThanOrEqual(before);
    expect(stamped, String(context.ts)).toBeLessThanOrEqual(after);
  });

  test('the refusal does not trip the breaker: the database is healthy, the payload is not', async () => {
    mockClient.query.mockRejectedValue(dataError());
    const writer = createWriter();

    await writer.upsertMessages(messageRows(1));

    expect(writer.getBreakerState()).toBe('CLOSED');
    expect(writer.getMetrics()).toMatchObject({ upsertsFailed: 1, upsertsSuccess: 0 });
  });

  test('a conversation bundle counts the header row and its messages', async () => {
    mockClient.query.mockRejectedValue(dataError());
    const writer = createWriter();

    await writer.upsertConversation(bundle(5));

    expect(tracedLine().tokens).toMatchObject({ label: 'upsertConversation', rows: '6' });
  });

  test('a call that is not a batch says so — it never invents a count', async () => {
    mockClient.query.mockRejectedValue(dataError());
    const writer = createWriter();

    await writer.upsertConversationOnly(conversationRow());

    expect(tracedLine().tokens).toMatchObject({ label: 'upsertConversationOnly', rows: 'n/a' });
  });

  test('the seat on the line is the live one, not the one the writer was built under', async () => {
    mockClient.query.mockRejectedValue(dataError());
    const writer = createWriter();
    await writer.upsertConversationOnly(conversationRow());

    setSeat('seat-b');
    await writer.upsertConversationOnly(conversationRow());

    expect(loggerError).toHaveBeenCalledTimes(2);
    expect(tracedLine().tokens.seat).toBe('seat-a');
    const second = loggerError.mock.calls[1][0] as string;
    expect(second, second).toContain(' seat=seat-b ');
  });

  test('a transient failure the retry heals leaves no line: nothing was refused in the end', async () => {
    mockClient.query
      .mockRejectedValueOnce(Object.assign(new Error('connection reset by peer'), { code: 'ECONNRESET' }))
      .mockResolvedValue({ rows: [], rowCount: 0 });
    const writer = createWriter();

    await writer.upsertConversationOnly(conversationRow());

    expect(loggerError).not.toHaveBeenCalled();
    expect(writer.getMetrics()).toMatchObject({ upsertsSuccess: 1, upsertsFailed: 0, upsertsRetried: 1 });
  });

  test('retries exhausted: one line per batch, not one per attempt', async () => {
    mockClient.query.mockRejectedValue(Object.assign(new Error('connection reset by peer'), { code: 'ECONNRESET' }));
    const writer = createWriter({ maxRetries: 2 });

    await writer.upsertConversationOnly(conversationRow());

    expect(writer.getMetrics().upsertsRetried, '2 retries ran').toBe(2);
    expect(loggerError).toHaveBeenCalledTimes(1);
    const { line, context, tokens } = tracedLine();
    expect(tokens, line).toMatchObject({ label: 'upsertConversationOnly', reason: 'exhausted', rows: 'n/a' });
    expect(context).toMatchObject({ sqlstate: 'ECONNRESET' });
  });

  test('a breaker skip is not traced: nothing reached the server', async () => {
    mockClient.query.mockRejectedValue(Object.assign(new Error('connection reset by peer'), { code: 'ECONNRESET' }));
    const writer = createWriter({ maxRetries: 0 }); // one attempt per batch: 3 failures open the breaker

    for (let batch = 0; batch < 3; batch++) {
      await writer.upsertConversationOnly(conversationRow());
    }
    expect(writer.getBreakerState(), 'breaker after 3 failures').toBe('OPEN');
    expect(loggerError).toHaveBeenCalledTimes(3);

    await writer.upsertConversationOnly(conversationRow()); // skipped before any query

    expect(loggerError).toHaveBeenCalledTimes(3);
    expect(mockQuery).toHaveBeenCalledTimes(3);
  });

  test('a journal that cannot be written never replaces the outcome', async () => {
    mockClient.query.mockRejectedValue(dataError());
    loggerError.mockImplementationOnce(() => {
      throw new Error('journal unavailable');
    });
    const writer = createWriter();

    await expect(writer.upsertConversationOnly(conversationRow())).resolves.toBeUndefined();

    expect(writer.getMetrics().upsertsFailed, 'the failure is still counted').toBe(1);
    expect(vi.mocked(console.error)).toHaveBeenCalledWith(expect.stringContaining('(journal Logger unavailable)'));
  });
});

function mockConnectOk(): void {
  mockClient.release.mockReset();
  mockPool.connect.mockResolvedValue(mockClient);
  mockPool.end.mockResolvedValue(undefined);
  mockQuery.mockReset();
}

afterEach(() => {
  if (machineIdBefore === undefined) delete process.env.ROOSYNC_MACHINE_ID;
  else process.env.ROOSYNC_MACHINE_ID = machineIdBefore;
});
