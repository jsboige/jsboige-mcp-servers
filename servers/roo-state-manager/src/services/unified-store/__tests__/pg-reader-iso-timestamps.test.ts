/**
 * #5896 — the reader hands the typed rows the ISO strings the types declare.
 *
 * The `pg` driver hands a `timestamptz` back as a JS `Date`, while
 * `MessageRow.ts` declares `ts: string` and `ConversationRow` declares
 * `first_ts`/`last_ts`/`ingested_at` as strings. A consumer that treats them
 * as strings (`.startsWith`, a comparison against an ISO literal) threw a
 * `TypeError`, and `JSON.stringify` hid it: a `Date` serializes as its ISO
 * string, so the JSON/MCP surfaces looked fine and only the in-process
 * consumers saw it.
 *
 * The rows are fed through the READER (a mocked `pg` pool, the pattern of
 * unified-store-reader.test.ts): a Date-valued row and a string-valued row,
 * for the messages and for the conversation.
 *
 * @module services/unified-store/__tests__/pg-reader-iso-timestamps.test
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';
import { PgUnifiedStoreReader } from '../PgUnifiedStoreReader.js';

// ─── Mock pg module (the pattern of unified-store-reader.test.ts) ────────────

const mockQuery = vi.fn();
const mockConnect = vi.fn();
const mockEnd = vi.fn();

const mockClient = { query: mockQuery, release: vi.fn() };
const mockPoolQuery = vi.fn();

const mockPool = {
  on: vi.fn(),
  connect: mockConnect,
  query: mockPoolQuery,
  end: mockEnd,
};

vi.mock('pg', () => ({
  default: { Pool: vi.fn(() => mockPool) },
}));

function createReader(): PgUnifiedStoreReader {
  return new PgUnifiedStoreReader({
    connectionString: 'postgres://test:test@localhost:5432/unified_store',
    poolMax: 2,
    statementTimeoutMs: 3000,
  });
}

/** A message row as the driver hands it back. */
function messageRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    task_id: 'task-123',
    message_id: null,
    seq: 0,
    role: 'user',
    content: 'Hello world',
    tool_calls: null,
    ts: '2026-06-01T10:00:00.000Z',
    ...overrides,
  };
}

/** A conversation row as the driver hands it back. */
function conversationRow(overrides: Record<string, unknown> = {}) {
  return {
    task_id: 'task-123',
    machine_id: 'myia-po-2023',
    harness: 'claude',
    workspace: '/test/workspace',
    parent_task_id: null,
    title: 'Test Task',
    first_ts: '2026-06-01T10:00:00.000Z',
    last_ts: '2026-06-01T11:00:00.000Z',
    msg_count: 10,
    metadata: null,
    ingested_at: '2026-06-01T10:00:00.000Z',
    ...overrides,
  };
}

describe('PgUnifiedStoreReader — the timestamps are the ISO strings the types declare (#5896)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockConnect.mockResolvedValue(mockClient);
    mockQuery.mockResolvedValue({ rows: [], rowCount: 0 });
    mockPoolQuery.mockResolvedValue({ rows: [], rowCount: 0 });
    mockEnd.mockResolvedValue(undefined);
    mockClient.release.mockReset();
  });

  test('a message row the driver hands back as a Date is read back as its ISO string', async () => {
    mockPoolQuery.mockResolvedValue({
      rows: [messageRow({ ts: new Date('2026-06-01T10:00:00.123Z') })],
      rowCount: 1,
    });

    const reader = createReader();
    await reader.init();
    const rows = await reader.getMessages('task-123');

    expect(rows).toHaveLength(1);
    expect(typeof rows[0].ts).toBe('string');
    expect(rows[0].ts).toBe('2026-06-01T10:00:00.123Z');
    // the consumer that treated `ts` as a string can now treat it as one
    expect(() => rows[0].ts.startsWith('2026-06-01')).not.toThrow();
  });

  test('a message row the driver hands back as a string is read back UNCHANGED', async () => {
    mockPoolQuery.mockResolvedValue({
      rows: [messageRow({ ts: '2026-06-01T10:00:00.123456+02:00' })],
      rowCount: 1,
    });

    const reader = createReader();
    await reader.init();
    const rows = await reader.getMessages('task-123');

    expect(rows[0].ts).toBe('2026-06-01T10:00:00.123456+02:00');
    // the microseconds a `Date` cannot hold are NOT cut on the way out
    expect(rows[0].ts).toContain('.123456');
  });

  test('a conversation row the driver hands back as Dates is read back as ISO strings', async () => {
    mockPoolQuery.mockResolvedValue({
      rows: [
        conversationRow({
          first_ts: new Date('2026-06-01T10:00:00.000Z'),
          last_ts: new Date('2026-06-01T11:00:00.000Z'),
          ingested_at: new Date('2026-06-01T09:00:00.000Z'),
        }),
      ],
      rowCount: 1,
    });

    const reader = createReader();
    await reader.init();
    const row = await reader.getConversation('task-123');

    expect(row).not.toBeNull();
    expect(row!.first_ts).toBe('2026-06-01T10:00:00.000Z');
    expect(row!.last_ts).toBe('2026-06-01T11:00:00.000Z');
    expect(row!.ingested_at).toBe('2026-06-01T09:00:00.000Z');
    for (const value of [row!.first_ts, row!.last_ts, row!.ingested_at]) {
      expect(typeof value).toBe('string');
    }
  });

  test('a conversation row the driver hands back as strings is read back UNCHANGED, and an absent instant stays absent', async () => {
    mockPoolQuery.mockResolvedValue({
      rows: [
        conversationRow({
          first_ts: '2026-06-01T10:00:00.000000+02:00',
          last_ts: null,
          ingested_at: undefined,
        }),
      ],
      rowCount: 1,
    });

    const reader = createReader();
    await reader.init();
    const row = await reader.getConversation('task-123');

    expect(row!.first_ts).toBe('2026-06-01T10:00:00.000000+02:00');
    expect(row!.last_ts).toBeNull();
    expect(row!.ingested_at).toBeUndefined();
  });

  test('the rows the LIST tier reads carry the same ISO strings (the list maps the conversation row too)', async () => {
    mockPoolQuery.mockResolvedValue({
      rows: [
        conversationRow({
          first_ts: new Date('2026-06-01T10:00:00.000Z'),
          last_ts: new Date('2026-06-01T11:00:00.000Z'),
          ingested_at: new Date('2026-06-01T09:00:00.000Z'),
          first_user_message: 'Hello world',
        }),
      ],
      rowCount: 1,
    });

    const reader = createReader();
    await reader.init();
    const rows = await reader.listConversations();

    expect(rows).toHaveLength(1);
    expect(rows[0].first_ts).toBe('2026-06-01T10:00:00.000Z');
    expect(rows[0].last_ts).toBe('2026-06-01T11:00:00.000Z');
    expect(rows[0].ingested_at).toBe('2026-06-01T09:00:00.000Z');
  });
});
