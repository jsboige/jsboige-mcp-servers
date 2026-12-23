/**
 * Tests for PgUnifiedStoreWriter — Postgres-backed unified store writer
 *
 * #2426 Phase 2: Tests for the dual-write writer with circuit-breaker + retry.
 * Uses mocked pg.Pool to avoid real DB dependency.
 *
 * @module services/unified-store/__tests__/unified-store-writer.test
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { PgUnifiedStoreWriter } from '../PgUnifiedStoreWriter.js';
import type { ConversationBundle, ConversationRow, MessageRow } from '../types.js';

import { EventEmitter } from 'node:events';

// ─── Mock pg module ──────────────────────────────────────────────────

const mockQuery = vi.fn();
const mockConnect = vi.fn();
const mockEnd = vi.fn();

class MockPoolClient extends EventEmitter {
  query = mockQuery;
  release = vi.fn();
}

const mockClient = new MockPoolClient();
const mockPoolQuery = vi.fn();
const mockPool = new EventEmitter() as EventEmitter & {
  connect: typeof mockConnect;
  query: typeof mockPoolQuery;
  end: typeof mockEnd;
};
mockPool.connect = mockConnect;
mockPool.query = mockPoolQuery;
mockPool.end = mockEnd;

vi.mock('pg', () => ({
  default: {
    Pool: vi.fn(() => mockPool),
  },
}));

// #5312: the writer names a lone surrogate in the journal — the real Logger stays out of these tests.
vi.mock('@vibesync/core/utils/logger', () => ({
  createLogger: vi.fn(() => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() })),
}));

// ─── Helpers ─────────────────────────────────────────────────────────

function createWriter(overrides?: {
  maxRetries?: number;
  baseDelayMs?: number;
}): PgUnifiedStoreWriter {
  return new PgUnifiedStoreWriter({
    connectionString: 'postgres://test:test@localhost:5432/unified_store',
    poolMax: 2,
    statementTimeoutMs: 3000,
    maxRetries: overrides?.maxRetries,
    baseDelayMs: overrides?.baseDelayMs,
  });
}

function createConversationRow(overrides?: Partial<ConversationRow>): ConversationRow {
  return {
    task_id: 'task-123',
    machine_id: 'myia-po-2023',
    harness: 'claude',
    workspace: '/test/workspace',
    parent_task_id: null,
    title: 'Test Task',
    first_ts: '2026-06-01T10:00:00Z',
    last_ts: '2026-06-01T11:00:00Z',
    msg_count: 10,
    metadata: null,
    ...overrides,
  };
}

function createMessageRow(overrides?: Partial<MessageRow>): MessageRow {
  return {
    id: 1,
    task_id: 'task-123',
    message_id: null,
    seq: 0,
    role: 'user',
    content: 'Hello world',
    tool_calls: null,
    ts: '2026-06-01T10:00:00Z',
    ...overrides,
  };
}

// ─── Tests ───────────────────────────────────────────────────────────

describe('PgUnifiedStoreWriter', () => {

  beforeEach(() => {
    vi.clearAllMocks();
    mockConnect.mockResolvedValue(mockClient);
    mockQuery.mockResolvedValue({ rows: [], rowCount: 0 });
    mockEnd.mockResolvedValue(undefined);
    mockClient.release.mockReset();
    mockPool.removeAllListeners();
    mockClient.removeAllListeners();
  });

  // ─── Lifecycle ──────────────────────────────────────────────────

  describe('lifecycle', () => {
    test('init connects to pool and verifies connectivity', async () => {
      const writer = createWriter();
      await writer.init();

      expect(mockConnect).toHaveBeenCalledTimes(1); // connect for SELECT 1 verification
      expect(mockQuery).toHaveBeenCalledWith('SELECT 1');
    });

    test('init is idempotent', async () => {
      const writer = createWriter();
      await writer.init();
      await writer.init();

      // SELECT 1 called only once (second init early-returns)
      const select1Calls = mockQuery.mock.calls.filter(c => c[0] === 'SELECT 1');
      expect(select1Calls.length).toBe(1);
    });

    // #3292 (2026-09-02): a mid-run PG outage killed the backfill script via an
    // unhandled pool 'error' event (idle client socket drop). init() must attach
    // a listener so idle-client errors never crash the process.
    test('init attaches a pool error handler (idle-client errors must not crash)', async () => {
      const writer = createWriter();
      await writer.init();

      expect(mockPool.listenerCount('error')).toBe(1);

      // Invoking the handler with a connection-drop error must not throw —
      // that invocation is what Node does when no listener exists... with one.
      const handler = mockPool.listeners('error')[0] as (err: Error) => void;
      expect(handler).toBeTypeOf('function');
      expect(() => handler(new Error('Connection terminated unexpectedly'))).not.toThrow();
    });

    test('a checked-out client error is observed only during its loan (#5611)', async () => {
      const writer = createWriter();
      await writer.init();
      await writer.ping();

      // pg-pool removes its idle listener on acquire and restores it on release.
      mockPool.emit('acquire', mockClient);
      const onLoan = () => mockClient.emit('error', new Error('Connection terminated unexpectedly'));
      expect(onLoan).not.toThrow();
      expect(mockClient.listenerCount('error')).toBe(1);

      mockPool.emit('release', undefined, mockClient);
      expect(mockClient.listenerCount('error')).toBe(0);
    });

    test('a beacon-session client keeps its error listener for its whole hold (#5611)', async () => {
      const writer = createWriter();
      await writer.init();
      mockQuery.mockResolvedValue({ rows: [{ ok: true }], rowCount: 1 });
      const key = 'workspace-test:beacon-error';
      const holder = JSON.stringify({ machineId: 'test', acquiredAt: '2026-12-22T00:00:00Z' });
      await writer.armRooSyncDashboardLockBeacon(key, holder);

      // The long-lived holder already has its #5359 session-lost listener; the
      // pool-level protection must not add a second one on every acquisition.
      expect(mockClient.listenerCount('error')).toBe(1);
      expect(() => mockClient.emit('error', new Error('Connection terminated unexpectedly'))).not.toThrow();
      await writer.releaseRooSyncDashboardLockBeacon(key, holder);
      await writer.close();
    });


    test('close drains the pool', async () => {
      const writer = createWriter();
      await writer.init();
      await writer.close();

      expect(mockEnd).toHaveBeenCalledTimes(1);
    });

    test('ping returns true when pool is healthy', async () => {
      const writer = createWriter();
      await writer.init();
      const result = await writer.ping();

      expect(result).toBe(true);
    });

    test('ping returns false when pool throws', async () => {
      mockConnect.mockRejectedValue(new Error('Connection refused'));
      // Need to bypass init's connect
      const writer = createWriter();
      await writer.init().catch(() => {});
      mockConnect.mockResolvedValue(mockClient);
      mockQuery.mockRejectedValue(new Error('DB down'));

      const result = await writer.ping();
      expect(result).toBe(false);
    });
  });

  // ─── Upsert Conversation ────────────────────────────────────────

  describe('upsertConversation', () => {
    test('inserts conversation + messages in a transaction', async () => {
      const writer = createWriter();
      await writer.init();

      const bundle: ConversationBundle = {
        conversation: createConversationRow(),
        messages: [
          createMessageRow({ seq: 0, role: 'user' }),
          createMessageRow({ seq: 1, role: 'assistant' }),
        ],
      };

      await writer.upsertConversation(bundle);

      // BEGIN, upsert conversation, upsert messages (UNNEST), COMMIT
      expect(mockQuery).toHaveBeenCalledWith('BEGIN');
      expect(mockQuery).toHaveBeenCalledWith('COMMIT');
      expect(mockClient.release).toHaveBeenCalled();
    });

    test('rolls back on error', async () => {
      const writer = createWriter();
      await writer.init();

      // Make the conversation INSERT fail
      mockQuery.mockImplementation((sql: string) => {
        if (sql.includes('INSERT INTO conversations')) {
          throw new Error('Unique violation');
        }
        return Promise.resolve({ rows: [], rowCount: 0 });
      });

      const bundle: ConversationBundle = {
        conversation: createConversationRow(),
        messages: [],
      };

      // Should not throw (best-effort with retry)
      await writer.upsertConversation(bundle);

      // ROLLBACK should be called
      expect(mockQuery).toHaveBeenCalledWith('ROLLBACK');
    });

    test('skips messages when bundle has no messages', async () => {
      const writer = createWriter();
      await writer.init();

      const bundle: ConversationBundle = {
        conversation: createConversationRow(),
        messages: [],
      };

      await writer.upsertConversation(bundle);

      // Only BEGIN, INSERT conversation, COMMIT — no UNNEST
      const unnestCalls = mockQuery.mock.calls.filter(
        c => typeof c[0] === 'string' && c[0].includes('UNNEST')
      );
      expect(unnestCalls.length).toBe(0);
    });
  });

  // ─── Lazy self-init (regression #2816) ──────────────────────────

  describe('lazy self-init (regression #2816)', () => {
    // #2816: no production path (dual-write hooks, backfill CLI) ever calls
    // writer.init(). Before the fix, a bare upsert threw "Pool not initialized"
    // on every call → circuit breaker opened → the store silently stayed at 0.
    // The upsert methods must self-initialize the pool on first use.
    test('upsertConversationOnly self-initializes when init() was never called', async () => {
      const writer = createWriter();
      // NOTE: deliberately NO writer.init() — mimics the production dual-write path.
      await writer.upsertConversationOnly(createConversationRow());

      // init()'s SELECT 1 ran AND the row was actually inserted (not skipped/thrown).
      expect(mockQuery).toHaveBeenCalledWith('SELECT 1');
      const insertCalls = mockQuery.mock.calls.filter(
        c => typeof c[0] === 'string' && c[0].includes('INSERT INTO conversations')
      );
      expect(insertCalls.length).toBe(1);
      // Counted as a real success, not a swallowed failure.
      expect(writer.getMetrics().upsertsSuccess).toBe(1);
      expect(writer.getMetrics().upsertsFailed).toBe(0);
      expect(writer.getBreakerState()).toBe('CLOSED');
    });

    test('upsertMessages self-initializes when init() was never called', async () => {
      const writer = createWriter();
      // No init() — bare batch write.
      await writer.upsertMessages([createMessageRow({ seq: 0 })]);

      expect(mockQuery).toHaveBeenCalledWith('SELECT 1');
      const unnestCalls = mockQuery.mock.calls.filter(
        c => typeof c[0] === 'string' && c[0].includes('UNNEST')
      );
      expect(unnestCalls.length).toBe(1);
      expect(writer.getMetrics().upsertsFailed).toBe(0);
    });
  });

  // ─── Upsert Conversation Only ───────────────────────────────────

  describe('upsertConversationOnly', () => {
    test('inserts conversation without transaction', async () => {
      const writer = createWriter();
      await writer.init();

      await writer.upsertConversationOnly(createConversationRow());

      // Should NOT call BEGIN/COMMIT (single statement)
      const beginCalls = mockQuery.mock.calls.filter(c => c[0] === 'BEGIN');
      expect(beginCalls.length).toBe(0);

      // Should call INSERT INTO conversations
      const insertCalls = mockQuery.mock.calls.filter(
        c => typeof c[0] === 'string' && c[0].includes('INSERT INTO conversations')
      );
      expect(insertCalls.length).toBe(1);
    });

    /**
     * #5303 — the conversation header's metadata (jsonb) carries the title that
     * claude-storage-detector cuts with substring(0, 80): a cut through a pair left
     * a lone surrogate, the header upsert failed as a data error, and last_ts /
     * msg_count froze while the messages still landed.
     *
     * #5312: under the describe it exercises, so `-t upsertConversationOnly`
     * finds it.
     */
    test('a lone UTF-16 surrogate in the header metadata never reaches the jsonb bind', async () => {
      const writer = createWriter();
      await writer.init();

      await writer.upsertConversationOnly(createConversationRow({
        metadata: { title: 'x'.repeat(79) + '\uD83D', nested: ['\uDE00 tail', 'pair \uD83D\uDE00 ok'] },
      }));

      const insertCall = mockQuery.mock.calls.find(
        c => typeof c[0] === 'string' && c[0].includes('INSERT INTO conversations')
      );
      const metadataParam = insertCall![1][9] as string;
      expect(metadataParam).not.toMatch(/\\ud[89a-f][0-9a-f]{2}/i);
      expect(JSON.parse(metadataParam)).toEqual({
        title: 'x'.repeat(79) + '\uFFFD',
        nested: ['\uFFFD tail', 'pair \uD83D\uDE00 ok'],
      });
    });
  });

  // ─── Upsert Messages ────────────────────────────────────────────

  describe('upsertMessages', () => {
    test('uses UNNEST for batch insert', async () => {
      const writer = createWriter();
      await writer.init();

      const messages = [
        createMessageRow({ seq: 0 }),
        createMessageRow({ seq: 1 }),
        createMessageRow({ seq: 2 }),
      ];

      await writer.upsertMessages(messages);

      const unnestCalls = mockQuery.mock.calls.filter(
        c => typeof c[0] === 'string' && c[0].includes('UNNEST')
      );
      expect(unnestCalls.length).toBe(1);
    });

    test('is no-op when rows is empty', async () => {
      const writer = createWriter();
      await writer.init();

      const queryCountBefore = mockQuery.mock.calls.length;

      await writer.upsertMessages([]);

      // No additional queries should be made (early return)
      expect(mockQuery.mock.calls.length).toBe(queryCountBefore);
    });

    test('handles tool_calls JSON serialization safely', async () => {
      const writer = createWriter();
      await writer.init();

      const messages = [
        createMessageRow({
          seq: 0,
          tool_calls: [{ name: 'read_file', arguments: { path: '/test.ts' } }],
        }),
      ];

      await writer.upsertMessages(messages);

      // The UNNEST query should have been called with JSON-stringified tool_calls
      const unnestCall = mockQuery.mock.calls.find(
        c => typeof c[0] === 'string' && c[0].includes('UNNEST')
      );
      expect(unnestCall).toBeDefined();
      // tool_calls array should be ['{"name":"read_file",...}']
      const toolCallsParam = unnestCall![1][5]; // $6::jsonb[]
      expect(toolCallsParam[0]).toContain('read_file');
    });

    test('handles non-serializable tool_calls gracefully (stores null)', async () => {
      const writer = createWriter();
      await writer.init();

      const circular: any = { name: 'test' };
      circular.self = circular; // circular reference

      const messages = [
        createMessageRow({ seq: 0, tool_calls: circular }),
      ];

      // Should not throw
      await writer.upsertMessages(messages);

      const unnestCall = mockQuery.mock.calls.find(
        c => typeof c[0] === 'string' && c[0].includes('UNNEST')
      );
      expect(unnestCall).toBeDefined();
      // tool_calls should be [null] because JSON.stringify fails on circular
      const toolCallsParam = unnestCall![1][5];
      expect(toolCallsParam[0]).toBeNull();
    });

    /**
     * #5294 — `jsonb` rejects the `\u0000` escape JSON.stringify writes for NUL,
     * and the INSERT is one statement for the whole batch: one NUL in one row's
     * tool_calls failed every row of the batch. The string values get the same
     * NUL → U+FFFD substitution as the text columns (#3342).
     */
    test('a NUL inside tool_calls never reaches the jsonb bind — the batch is sent whole', async () => {
      const writer = createWriter();
      await writer.init();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      await writer.upsertMessages([
        createMessageRow({ seq: 0, tool_calls: [{ name: 'bash', output: 'before\x00after', nested: { lines: ['a\x00'] } }] }),
        createMessageRow({ seq: 1, tool_calls: [{ name: 'read_file', arguments: { path: '/ok.ts' } }] }),
      ]);

      const unnestCall = mockQuery.mock.calls.find(
        c => typeof c[0] === 'string' && c[0].includes('UNNEST')
      );
      const toolCallsParam = unnestCall![1][5] as (string | null)[];
      expect(toolCallsParam).toHaveLength(2);
      expect(toolCallsParam[0]).not.toContain('\\u0000');
      expect(JSON.parse(toolCallsParam[0]!)).toEqual([{ name: 'bash', output: 'before�after', nested: { lines: ['a�'] } }]);
      expect(toolCallsParam[1]).toContain('read_file');
      expect(writer.getMetrics().nulSanitized).toBe(2);
      warn.mockRestore();
    });

    test('a literal backslash-u-0000 text in tool_calls is kept as written', async () => {
      const writer = createWriter();
      await writer.init();

      // Six characters, no NUL: what a tool output that PRINTS the escape carries.
      await writer.upsertMessages([
        createMessageRow({ seq: 0, tool_calls: [{ name: 'bash', output: 'see \\u0000 here' }] }),
      ]);

      const unnestCall = mockQuery.mock.calls.find(
        c => typeof c[0] === 'string' && c[0].includes('UNNEST')
      );
      const toolCallsParam = unnestCall![1][5] as (string | null)[];
      expect(JSON.parse(toolCallsParam[0]!)).toEqual([{ name: 'bash', output: 'see \\u0000 here' }]);
      expect(writer.getMetrics().nulSanitized).toBe(0);
    });

    /**
     * #5303 — JSON.stringify writes a lone UTF-16 surrogate as the escape
     * `\udXXX`; `jsonb` rejects it ("Unicode low surrogate must follow a high
     * surrogate") and the whole batch with it. Measured on the heal of ai-01:
     * 8 batches of 500 rows refused. A complete pair is kept.
     */
    test('a lone UTF-16 surrogate inside tool_calls never reaches the jsonb bind — the batch is sent whole', async () => {
      const writer = createWriter();
      await writer.init();

      await writer.upsertMessages([
        createMessageRow({ seq: 0, tool_calls: [{ name: 'bash', output: 'cut \uD83D', nested: { lines: ['\uDE00 tail', 'pair \uD83D\uDE00 ok'] } }] }),
        createMessageRow({ seq: 1, tool_calls: [{ name: 'read_file', arguments: { path: '/ok.ts' } }] }),
      ]);

      const unnestCall = mockQuery.mock.calls.find(
        c => typeof c[0] === 'string' && c[0].includes('UNNEST')
      );
      const toolCallsParam = unnestCall![1][5] as (string | null)[];
      expect(toolCallsParam).toHaveLength(2);
      expect(toolCallsParam[0]).not.toMatch(/\\ud[89a-f][0-9a-f]{2}/i);
      expect(JSON.parse(toolCallsParam[0]!)).toEqual([
        { name: 'bash', output: 'cut \uFFFD', nested: { lines: ['\uFFFD tail', 'pair \uD83D\uDE00 ok'] } },
      ]);
      expect(toolCallsParam[1]).toContain('read_file');
    });

    /**
     * #5294 — an object KEY carrying a NUL was refused like a value. Measured on
     * the heal of po-2027 (21/12): one assistant row, `tool_calls[0].parameters`
     * with a NUL as the first character of a key, `[PG-ROW-REFUSED]`.
     */
    test('a NUL or a lone surrogate in an object key never reaches the jsonb bind, and no key is lost', async () => {
      const writer = createWriter();
      await writer.init();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const parameters = { '\x00path': 'a\x00', 'cut\uD83D': { '\x00deep': 1 }, '\uFFFDpath': 'kept', ok: true };
      await writer.upsertMessages([createMessageRow({ seq: 0, tool_calls: [{ name: 'bash', parameters }] })]);

      const unnestCall = mockQuery.mock.calls.find(
        c => typeof c[0] === 'string' && c[0].includes('UNNEST')
      );
      const [json] = unnestCall![1][5] as string[];
      expect(json).not.toMatch(/\\u0000|\\ud[89a-f][0-9a-f]{2}/i);
      expect(JSON.parse(json)).toEqual([
        {
          name: 'bash',
          // `\x00path` would land on the existing `\uFFFDpath`: both stay.
          parameters: { '\uFFFDpath\uFFFD': 'a\uFFFD', 'cut\uFFFD': { '\uFFFDdeep': 1 }, '\uFFFDpath': 'kept', ok: true },
        },
      ]);
      expect(writer.getMetrics().nulSanitized).toBe(3);
      // The caller's object is not modified.
      expect(Object.keys(parameters)[0]).toBe('\x00path');
      warn.mockRestore();
    });

    test('a `__proto__` key of the payload survives the renaming of its neighbours', async () => {
      const writer = createWriter();
      await writer.init();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      // JSON.parse makes `__proto__` an own key; a plain `{}` copy would drop it.
      const parameters = JSON.parse('{"__proto__":{"x":1},"\\u0000p":2}');
      await writer.upsertMessages([createMessageRow({ seq: 0, tool_calls: [{ name: 'bash', parameters }] })]);

      const unnestCall = mockQuery.mock.calls.find(
        c => typeof c[0] === 'string' && c[0].includes('UNNEST')
      );
      expect((unnestCall![1][5] as string[])[0]).toBe(
        '[{"name":"bash","parameters":{"__proto__":{"x":1},"\uFFFDp":2}}]'
      );
      warn.mockRestore();
    });

    test('an object whose keys are clean is serialized unchanged, key order included', async () => {
      const writer = createWriter();
      await writer.init();
      const tool_calls = [{ name: 'bash', parameters: { z: 1, a: [null, { b: 'x' }], when: new Date(0) } }];

      await writer.upsertMessages([createMessageRow({ seq: 0, tool_calls })]);

      const unnestCall = mockQuery.mock.calls.find(
        c => typeof c[0] === 'string' && c[0].includes('UNNEST')
      );
      expect((unnestCall![1][5] as string[])[0]).toBe(JSON.stringify(tool_calls));
    });
  });

  // ─── Retry + Circuit Breaker ────────────────────────────────────

  describe('circuit breaker', () => {
    test('retries on transient failure', async () => {
      const writer = createWriter();
      await writer.init();

      let callCount = 0;
      mockQuery.mockImplementation((sql: string) => {
        if (sql.includes('INSERT INTO conversations')) {
          callCount++;
          if (callCount <= 1) throw new Error('Transient error');
          return { rows: [], rowCount: 0 };
        }
        if (sql === 'BEGIN' || sql === 'COMMIT') return { rows: [], rowCount: 0 };
        return { rows: [], rowCount: 0 };
      });

      await writer.upsertConversationOnly(createConversationRow());

      // First attempt failed, retry succeeded
      expect(callCount).toBe(2); // failed once, succeeded on retry
      const metrics = writer.getMetrics();
      expect(metrics.upsertsRetried).toBeGreaterThan(0);
      expect(metrics.upsertsSuccess).toBe(1);
    });

    test('opens circuit breaker after consecutive failures', async () => {
      // baseDelayMs: 0 — eliminates real setTimeout backoff so the test is
      // deterministic under --coverage instrumentation (cf. flaky 301s hang).
      const writer = createWriter({ baseDelayMs: 0 });
      await writer.init();

      // Make all conversation inserts fail
      mockQuery.mockImplementation((sql: string) => {
        if (sql.includes('INSERT INTO conversations')) {
          throw new Error('Connection refused');
        }
        return { rows: [], rowCount: 0 };
      });

      // Trigger 3+ failures to open breaker
      for (let i = 0; i < 4; i++) {
        await writer.upsertConversationOnly(createConversationRow({ task_id: `task-${i}` }));
      }

      const state = writer.getBreakerState();
      expect(state).toBe('OPEN');
    });

    test('circuit breaker skips calls when OPEN', async () => {
      // baseDelayMs: 0 — eliminates real setTimeout backoff so the test is
      // deterministic under --coverage instrumentation (cf. flaky 301s hang).
      const writer = createWriter({ baseDelayMs: 0 });
      await writer.init();

      // Force breaker OPEN by failing repeatedly
      mockQuery.mockImplementation((sql: string) => {
        if (sql.includes('INSERT INTO conversations')) {
          throw new Error('Connection refused');
        }
        return { rows: [], rowCount: 0 };
      });

      for (let i = 0; i < 5; i++) {
        await writer.upsertConversationOnly(createConversationRow({ task_id: `task-${i}` }));
      }

      expect(writer.getBreakerState()).toBe('OPEN');

      const metricsBefore = writer.getMetrics();
      // Another call should be skipped by breaker
      await writer.upsertConversationOnly(createConversationRow({ task_id: 'task-skipped' }));

      const metricsAfter = writer.getMetrics();
      // Failed count should increase (breaker blocks the call = counted as failed)
      expect(metricsAfter.upsertsFailed).toBeGreaterThan(metricsBefore.upsertsFailed);
    });

    test('metrics are accurate', async () => {
      const writer = createWriter();
      await writer.init();

      await writer.upsertConversationOnly(createConversationRow());

      const metrics = writer.getMetrics();
      expect(metrics.upsertsTotal).toBe(1);
      expect(metrics.upsertsSuccess).toBe(1);
      expect(metrics.upsertsFailed).toBe(0);
      expect(metrics.upsertsRetried).toBe(0);
    });
  });

  // ─── #2427 client-side: high-water mark on `seq` ─────────────────────

  describe('upsertMessages — high-water mark (#2427 client-side)', () => {
    /** Route the pre-flight aggregate to `stored`; every other query keeps the default. */
    function mockStored(stored: Array<{ task_id: string; max_seq: number; n: number }>) {
      mockQuery.mockImplementation((sql: string) => {
        if (typeof sql === 'string' && sql.includes('MAX(seq)')) {
          // node-postgres returns bigint/numeric aggregates as strings.
          return Promise.resolve({
            rows: stored.map(s => ({
              task_id: s.task_id,
              max_seq: String(s.max_seq),
              n: String(s.n),
            })),
            rowCount: stored.length,
          });
        }
        return Promise.resolve({ rows: [], rowCount: 0 });
      });
    }

    function insertCalls() {
      return mockQuery.mock.calls.filter(
        c => typeof c[0] === 'string' && c[0].includes('INSERT INTO messages')
      );
    }

    test('a fully-stored batch emits NO insert at all', async () => {
      const writer = createWriter();
      await writer.init();
      mockStored([{ task_id: 'task-123', max_seq: 2, n: 3 }]);

      await writer.upsertMessages([
        createMessageRow({ seq: 0 }),
        createMessageRow({ seq: 1 }),
        createMessageRow({ seq: 2 }),
      ]);

      // This is the defect being fixed: the 2-min refresh worker re-sends the whole
      // sequence and `ON CONFLICT DO NOTHING` discards every row server-side.
      expect(insertCalls()).toHaveLength(0);
      expect(writer.getMetrics().upsertsFailed).toBe(0);
    });

    test('only the tail travels when the store holds a prefix', async () => {
      const writer = createWriter();
      await writer.init();
      mockStored([{ task_id: 'task-123', max_seq: 1, n: 2 }]);

      await writer.upsertMessages([
        createMessageRow({ seq: 0, content: 'old-0' }),
        createMessageRow({ seq: 1, content: 'old-1' }),
        createMessageRow({ seq: 2, content: 'new-2' }),
      ]);

      const calls = insertCalls();
      expect(calls).toHaveLength(1);
      const params = calls[0][1] as unknown[];
      expect(params[2]).toEqual([2]);         // $3 = seq
      expect(params[4]).toEqual(['new-2']);   // $5 = content
    });

    test('a NON-contiguous stored range disables the optimisation — everything is sent', async () => {
      const writer = createWriter();
      await writer.init();
      // max_seq=5 but only 3 rows stored => holes. The high-water assumption does not
      // hold, so the guard must fall back to today's send-everything behaviour rather
      // than skip a row that is genuinely absent.
      mockStored([{ task_id: 'task-123', max_seq: 5, n: 3 }]);

      await writer.upsertMessages([
        createMessageRow({ seq: 0 }),
        createMessageRow({ seq: 1 }),
        createMessageRow({ seq: 2 }),
      ]);

      const calls = insertCalls();
      expect(calls).toHaveLength(1);
      expect((calls[0][1] as unknown[])[2]).toEqual([0, 1, 2]);
    });

    test('a task absent from the store is untouched by the filter', async () => {
      const writer = createWriter();
      await writer.init();
      mockStored([{ task_id: 'other-task', max_seq: 9, n: 10 }]);

      await writer.upsertMessages([
        createMessageRow({ seq: 0 }),
        createMessageRow({ seq: 1 }),
      ]);

      const calls = insertCalls();
      expect(calls).toHaveLength(1);
      expect((calls[0][1] as unknown[])[2]).toEqual([0, 1]);
    });
  });
});
