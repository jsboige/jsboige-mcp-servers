/**
 * The per-row fallback of the message INSERT (roo-extensions#5312).
 *
 * One statement carried a whole batch, so one row the server rejected failed
 * every row of it — measured on ai-01, 11/12: holes of whole batches. Outside
 * a transaction, the refused batch is now sent again in halves: what the server
 * takes is written, the row it refuses alone is named in the journal and never
 * written. The same change counts the lone surrogates `jsonbSafe` writes as
 * U+FFFD, which were silent, and names their conversation.
 *
 * No PostgreSQL runs here: the client is a double. It answers like the server
 * does for a row's refusal — a statement is refused when it carries a refused
 * seq, the same statement without it passes — and it keeps what it took, so the
 * writer's selection reads back what the earlier writes of a test stored. What
 * these tests prove is the writer's walk, its bounds and its lines under that
 * answer; not what PostgreSQL refuses a row for.
 *
 * @module services/unified-store/__tests__/unified-store-writer.row-refusal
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
const TASK = 'task-5312';
const TS = '2026-12-14T10:00:00.000Z';
const machineIdBefore = process.env.ROOSYNC_MACHINE_ID;

// ─── The characters of #5303, by code point ─────────────────────────
// Written as escapes, an editing tool can turn them into the characters.

const HIGH_ALONE = String.fromCharCode(0xd83d);
const LOW_ALONE = String.fromCharCode(0xde00);
const PAIR = HIGH_ALONE + LOW_ALONE;
const REPLACED = String.fromCharCode(0xfffd);

// ─── The server ─────────────────────────────────────────────────────

type Outcome = 'accepted' | 'refused' | 'error';

/** One INSERT the client sent: the rows it carried (`task#seq`) and what the server answered. */
interface Statement {
  sql: string;
  keys: string[];
  outcome: Outcome;
}

/** What the double's store holds of one message — what the selection's range read answers. */
interface StoredRow {
  role: string;
  content: string | null;
  ts: string;
}

interface Server {
  /** Every INSERT the client sent, in order. */
  statements: Statement[];
  /** `task#seq` → the row; written when a statement is taken. */
  store: Map<string, StoredRow>;
}

interface ServerOptions {
  /** The rows the server cannot take, as `task#seq`. */
  refused?: string[];
  /** The error it refuses a row with. A fresh one per refused statement; the keys are the statement's. */
  refusal?: (keys: string[]) => Error & { code: string };
  /** One statement, by its rank among the INSERTs, fails for another reason (a timeout by default). */
  failOnceAt?: number;
  failOnceWith?: Error;
  /** Every INSERT fails with this error (a server that never takes the statement). */
  failAllWith?: Error;
}

/** A class-22 error, as pg surfaces it: deterministic, retrying cannot help. */
function dataError(): Error & { code: string } {
  return Object.assign(new Error('invalid input syntax for type jsonb'), { code: '22P02' });
}

/** What PostgreSQL answers a message whose conversation header it does not hold. */
function foreignKeyError(): Error & { code: string } {
  return Object.assign(new Error('insert or update on table "messages" violates foreign key constraint'), {
    code: '23503',
  });
}

function statementTimeout(): Error & { code: string } {
  return Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
}

const seqOf = (key: string): number => Number(key.slice(key.lastIndexOf('#') + 1));

/** The range read of the selection (`selectNewMessageRows`), over what the double's store holds of TASK. */
function storedRange(store: Map<string, StoredRow>): Record<string, string>[] {
  const seqs = [...store.keys()]
    .filter(key => key.startsWith(`${TASK}#`))
    .map(seqOf)
    .sort((a, b) => a - b);
  if (seqs.length === 0) return [];
  const top = store.get(`${TASK}#${seqs[seqs.length - 1]}`)!;
  return [
    {
      task_id: TASK,
      max_seq: String(seqs[seqs.length - 1]),
      min_seq: String(seqs[0]),
      n: String(seqs.length),
      max_ts: TS,
      top_role: top.role,
      top_content: top.content ?? '',
      top_ts: top.ts,
    },
  ];
}

/** The holes read of the selection (`readInnerHoles`), over what the double's store holds of TASK. */
function storedHoles(store: Map<string, StoredRow>): Record<string, string>[] {
  const seqs = [...store.keys()]
    .filter(key => key.startsWith(`${TASK}#`))
    .map(seqOf)
    .sort((a, b) => a - b);
  const holes: Record<string, string>[] = [];
  for (let i = 1; i < seqs.length; i++) {
    if (seqs[i] > seqs[i - 1] + 1) holes.push({ gap_from: String(seqs[i - 1] + 1), gap_to: String(seqs[i] - 1) });
  }
  return holes;
}

/** Start a server that answers like PostgreSQL for a row's refusal, and keeps what it takes. */
function startServer(options: ServerOptions = {}): Server {
  const refused = new Set(options.refused ?? []);
  const server: Server = { statements: [], store: new Map() };
  mockQuery.mockImplementation((sql: string, params?: unknown[]) => {
    if (typeof sql !== 'string') return Promise.resolve({ rows: [], rowCount: 0 });
    if (sql.includes('INSERT INTO messages')) {
      const taskIds = params![0] as string[];
      const seqs = params![2] as number[];
      const roles = params![3] as string[];
      const contents = params![4] as (string | null)[];
      const timestamps = params![6] as string[];
      const keys = seqs.map((seq, i) => `${taskIds[i]}#${seq}`);
      const statement: Statement = { sql, keys, outcome: 'accepted' };
      server.statements.push(statement);
      if (options.failAllWith) {
        statement.outcome = 'error';
        return Promise.reject(options.failAllWith);
      }
      if (server.statements.length - 1 === options.failOnceAt) {
        statement.outcome = 'error';
        return Promise.reject(options.failOnceWith ?? statementTimeout());
      }
      if (keys.some(key => refused.has(key))) {
        statement.outcome = 'refused';
        return Promise.reject(options.refusal ? options.refusal(keys) : dataError());
      }
      keys.forEach((key, i) => server.store.set(key, { role: roles[i], content: contents[i], ts: timestamps[i] }));
      return Promise.resolve({ rows: [], rowCount: keys.length });
    }
    if (sql.includes('t.max_seq')) return Promise.resolve({ rows: storedRange(server.store) });
    if (sql.includes('gap_from')) return Promise.resolve({ rows: storedHoles(server.store) });
    return Promise.resolve({ rows: [], rowCount: 0 });
  });
  return server;
}

// ─── Rows ───────────────────────────────────────────────────────────

function messageRows(count: number, overrides?: (seq: number) => Partial<MessageRow>): MessageRow[] {
  return Array.from({ length: count }, (_, seq) => ({
    id: seq + 1,
    task_id: TASK,
    message_id: null,
    seq,
    role: 'user',
    content: `row ${seq}`,
    tool_calls: null,
    ts: TS,
    ...overrides?.(seq),
  }));
}

const allRefused = (count: number): string[] => messageRows(count).map(row => `${TASK}#${row.seq}`);

function conversationRow(overrides?: Partial<ConversationRow>): ConversationRow {
  return {
    task_id: TASK,
    machine_id: 'myia-web1',
    harness: 'claude',
    workspace: '/test/workspace',
    parent_task_id: null,
    title: 'One bad row',
    first_ts: TS,
    last_ts: TS,
    msg_count: 8,
    metadata: null,
    ...overrides,
  };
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

// ─── Reading the walk and the lines ─────────────────────────────────

/** The seqs the server took, by statement, in the order it took them. */
function taken(statements: Statement[]): number[][] {
  return statements
    .filter(statement => statement.outcome === 'accepted')
    .map(statement => statement.keys.map(seqOf));
}

/** Whether a statement the server took carried this seq. */
const wasTaken = (statements: Statement[], seq: number): boolean =>
  taken(statements).some(rows => rows.includes(seq));

/** Whether a statement the server refused carried this seq and nothing else. */
const wasRefusedAlone = (statements: Statement[], seq: number): boolean =>
  statements.some(
    statement => statement.outcome === 'refused' && statement.keys.length === 1 && seqOf(statement.keys[0]) === seq
  );

/** A journal line, read the way the writer documents it (see pg-batch-refused-trace.test). */
interface Line {
  line: string;
  message: string;
  tokens: Record<string, string>;
  context: Record<string, unknown>;
}

function journal(marker: string): Line[] {
  return loggerError.mock.calls
    .map(([line, context]) => ({ line: String(line), context: (context ?? {}) as Record<string, unknown> }))
    .filter(({ line }) => line.startsWith(marker))
    .map(({ line, context }) => {
      const separator = line.indexOf(' — ');
      if (separator < 0) throw new Error(`the ${marker} line carries no " — " separator: ${line}`);
      const tokens: Record<string, string> = {};
      for (const match of line.slice(0, separator).matchAll(/(\w+)=(\S+)/g)) {
        if (!(match[1] in tokens)) tokens[match[1]] = match[2];
      }
      return { line, message: line.slice(separator + ' — '.length), tokens, context };
    });
}

/** The markers of every journal line, in order. */
const markers = (): string[] => loggerError.mock.calls.map(([line]) => String(line).split(' ')[0]);

interface Spy {
  mock: { calls: unknown[][] };
  mockClear(): void;
  mockRestore(): void;
}

let errorSpy: Spy;
let warnSpy: Spy;

/** The stderr lines printed when the journal Logger could not be written. */
function stderrFallbackLines(): string[] {
  return errorSpy.mock.calls
    .map(call => String(call[0]))
    .filter(line => line.includes('(journal Logger unavailable)'));
}

/** The stderr lines printed when the journal Logger could not be written for a surrogate line. */
function surrogateFallbackLines(): string[] {
  return warnSpy.mock.calls
    .map(call => String(call[0]))
    .filter(line => line.startsWith('[PG-SURROGATE-SUBSTITUTED]'));
}

const BUDGET = 64; // SPLIT_MAX_STATEMENTS
const EARLY_STOP = 4; // SPLIT_SYSTEMATIC_REFUSED

beforeEach(() => {
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {}) as unknown as Spy;
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {}) as unknown as Spy;
});

afterEach(() => {
  errorSpy.mockRestore();
  warnSpy.mockRestore();
});

function resetSeat(): void {
  process.env.ROOSYNC_MACHINE_ID = 'seat-a';
  mockClient.release.mockReset();
  mockPool.connect.mockResolvedValue(mockClient);
  mockPool.end.mockResolvedValue(undefined);
  mockQuery.mockReset();
  loggerError.mockReset();
  errorSpy.mockClear();
  warnSpy.mockClear();
}

function restoreSeat(): void {
  if (machineIdBefore === undefined) delete process.env.ROOSYNC_MACHINE_ID;
  else process.env.ROOSYNC_MACHINE_ID = machineIdBefore;
}

// ─── Tests ───────────────────────────────────────────────────────────

describe('a batch with one refused row keeps the others (#5312)', () => {
  beforeEach(resetSeat);
  afterEach(restoreSeat);

  test('a batch with one row the server rejects keeps the others', async () => {
    const { statements } = startServer({ refused: [`${TASK}#5`] });
    const writer = createWriter();

    await writer.upsertMessages(messageRows(8));

    // The test the issue asks for: the seven rows the server can take are written.
    for (const seq of [0, 1, 2, 3, 4, 6, 7]) {
      expect(wasTaken(statements, seq), `seq ${seq} is written`).toBe(true);
    }
    expect(wasTaken(statements, 5), 'the refused row is never written').toBe(false);
    expect(wasRefusedAlone(statements, 5), 'the refused row was sent alone, and refused').toBe(true);

    // The batch is neither lost nor retried: the database is healthy.
    expect(writer.getMetrics()).toMatchObject({
      upsertsTotal: 1,
      upsertsSuccess: 1,
      upsertsFailed: 0,
      upsertsRetried: 0,
      breakerOpens: 0,
      messageRowsRefused: 1,
      messageRowsSplitHeld: 0,
    });
    expect(writer.getBreakerState()).toBe('CLOSED');
  });

  test.each([0, 7])('the refused row is the seq %s of the batch: the rows on its other side are still written', async bad => {
    const { statements } = startServer({ refused: [`${TASK}#${bad}`] });

    await createWriter().upsertMessages(messageRows(8));

    for (let seq = 0; seq < 8; seq++) {
      expect(wasTaken(statements, seq), `seq ${seq}`).toBe(seq !== bad);
    }
  });

  test('two refused rows are named apart; the rows between them are written', async () => {
    const { statements } = startServer({ refused: [`${TASK}#2`, `${TASK}#5`] });
    const writer = createWriter();

    await writer.upsertMessages(messageRows(8));

    for (const seq of [0, 1, 3, 4, 6, 7]) expect(wasTaken(statements, seq), `seq ${seq}`).toBe(true);
    expect(wasTaken(statements, 2)).toBe(false);
    expect(wasTaken(statements, 5)).toBe(false);
    const lines = journal('[PG-ROW-REFUSED]');
    expect(lines.map(({ tokens }) => tokens.seq), 'one line per refused row, in row order').toEqual(['2', '5']);
    expect(writer.getMetrics()).toMatchObject({ messageRowsRefused: 2, upsertsSuccess: 1, upsertsFailed: 0 });
  });

  test('most rows refused, one taken: the taken one is kept and the three others named', async () => {
    const { statements } = startServer({ refused: [`${TASK}#0`, `${TASK}#2`, `${TASK}#3`] });
    const writer = createWriter();

    await writer.upsertMessages(messageRows(4));

    expect(wasTaken(statements, 1), 'the one row the server takes is written').toBe(true);
    expect(journal('[PG-ROW-REFUSED]').map(({ tokens }) => tokens.seq)).toEqual(['0', '2', '3']);
    expect(journal('[PG-BATCH-REFUSED]')[0].tokens).toMatchObject({ accepted: '1', refused: '3', held: '0' });
    expect(writer.getMetrics()).toMatchObject({ upsertsSuccess: 1, upsertsFailed: 0, messageRowsRefused: 3 });
  });

  test('every half is the same statement over slices of one binding: the first INSERT carries the whole batch', async () => {
    const { statements } = startServer({ refused: [`${TASK}#5`] });

    await createWriter().upsertMessages(messageRows(8));

    expect(statements[0].keys).toHaveLength(8);
    expect(new Set(statements.map(statement => statement.sql)).size, 'one statement text').toBe(1);
    expect(statements[0].sql).toContain('ON CONFLICT (task_id, seq) DO NOTHING');
  });

  test('a refused row is a hole: the next batch sends the rows around it again and holds that one', async () => {
    const server = startServer({ refused: [`${TASK}#5`] });
    const writer = createWriter();

    await writer.upsertMessages(messageRows(8));
    const afterFirst = server.statements.length;
    await writer.upsertMessages(messageRows(8));

    // Second write: one statement, the seven stored rows again (DO NOTHING) — not the refused one.
    const second = server.statements.slice(afterFirst);
    expect(second).toHaveLength(1);
    expect(second[0].keys.map(seqOf)).toEqual([0, 1, 2, 3, 4, 6, 7]);
    expect(markers(), 'the refused row is named once, by the write that refused it').toEqual([
      '[PG-BATCH-REFUSED]',
      '[PG-ROW-REFUSED]',
    ]);
    expect(writer.getMetrics()).toMatchObject({ messageRowsRefused: 1, messageAppendsHoleHeld: 1, upsertsSuccess: 2 });
  });
});

describe('the fallback keeps three bounds', () => {
  beforeEach(resetSeat);
  afterEach(restoreSeat);

  test('a batch the server refuses whole (a foreign key) fails as before: nothing written, no row named', async () => {
    const { statements } = startServer({ refused: allRefused(16), refusal: foreignKeyError });
    const writer = createWriter();

    await writer.upsertMessages(messageRows(16));

    expect(taken(statements), 'no statement was taken').toEqual([]);
    // Per attempt: the batch, then the walk down to the first single row (4 probes),
    // then three more single rows — and it stops. Nothing is sent past that.
    expect(statements, 'INSERTs over the three attempts').toHaveLength(3 * (1 + 4 + 1 + 2 + 1));
    // Class 23 is not the engine's deterministic class: retries, then a recorded failure, as before.
    expect(writer.getMetrics()).toMatchObject({
      upsertsSuccess: 0,
      upsertsFailed: 1,
      upsertsRetried: 2,
      breakerOpens: 0,
      messageRowsRefused: 0,
      messageRowsSplitHeld: 0,
    });
    expect(writer.getBreakerState()).toBe('CLOSED');

    const batches = journal('[PG-BATCH-REFUSED]');
    expect(batches, 'one line per batch, not one per attempt').toHaveLength(1);
    expect(batches[0].tokens).toMatchObject({ reason: 'exhausted', rows: '16' });
    expect(batches[0].line, 'no outcome tokens: nothing was split').not.toContain(' accepted=');
    expect(batches[0].context).toMatchObject({ sqlstate: '23503' });
    expect(journal('[PG-ROW-REFUSED]'), 'no row is named').toEqual([]);
  });

  test('a batch refused whole on a class-22 error fails fast, as before: one line, no outcome', async () => {
    const { statements } = startServer({ refused: allRefused(16) });
    const writer = createWriter();

    await writer.upsertMessages(messageRows(16));

    expect(statements).toHaveLength(1 + 4 + 1 + 2 + 1);
    expect(writer.getMetrics()).toMatchObject({ upsertsFailed: 1, upsertsRetried: 0, messageRowsRefused: 0 });
    expect(writer.getBreakerState()).toBe('CLOSED');
    const batches = journal('[PG-BATCH-REFUSED]');
    expect(batches).toHaveLength(1);
    expect(batches[0].tokens).toMatchObject({ reason: 'deterministic', rows: '16' });
    expect(batches[0].line).not.toContain(' accepted=');
    expect(journal('[PG-ROW-REFUSED]')).toEqual([]);
  });

  test.each([1, 2, 3])(
    'a batch of %i row(s) the server refuses whole fails as before: nothing taken is not a row’s doing',
    async count => {
      const { statements } = startServer({ refused: allRefused(count) });
      const writer = createWriter();

      await writer.upsertMessages(messageRows(count));

      expect(taken(statements)).toEqual([]);
      expect(statements[0].keys).toHaveLength(count);
      expect(statements, 'the batch, then the probes that end without a single taken row').toHaveLength(
        2 * count - 1
      );
      expect(writer.getMetrics()).toMatchObject({
        upsertsSuccess: 0,
        upsertsFailed: 1,
        upsertsRetried: 0,
        messageRowsRefused: 0,
      });
      const batches = journal('[PG-BATCH-REFUSED]');
      expect(batches).toHaveLength(1);
      expect(batches[0].tokens).toMatchObject({ reason: 'deterministic', rows: String(count) });
      expect(batches[0].line).not.toContain(' accepted=');
      expect(journal('[PG-ROW-REFUSED]')).toEqual([]);
    }
  );

  test('past its statement budget the fallback stops: the rows it did not reach are a suffix of the batch', async () => {
    const rows = 200;
    const { statements } = startServer({
      refused: messageRows(rows)
        .filter(row => row.seq % 2 === 0)
        .map(row => `${TASK}#${row.seq}`),
    });
    const writer = createWriter();

    const outcome = await writer.upsertMessages(messageRows(rows));

    const [{ tokens }] = journal('[PG-BATCH-REFUSED]');
    const accepted = Number(tokens.accepted);
    const refused = Number(tokens.refused);
    const held = Number(tokens.held);
    // #5616 review: refused rows AND held rows — the outcome stays a refusal
    // (a row was not written), and carries the held suffix count alongside.
    expect(outcome).toMatchObject({ ok: false, reason: 'deterministic', held });
    expect(typeof (outcome as { detail?: unknown }).detail).toBe('string');
    expect(tokens.statements).toBe(String(BUDGET));
    expect(statements, 'the batch statement, then the budget').toHaveLength(1 + BUDGET);
    expect(accepted + refused + held, 'every row of the batch is accounted for').toBe(rows);
    expect(refused, 'some rows were refused for good').toBeGreaterThan(EARLY_STOP);
    expect(held, 'the budget ran out').toBeGreaterThan(0);
    expect(journal('[PG-ROW-REFUSED]')).toHaveLength(refused);
    expect(writer.getMetrics()).toMatchObject({
      upsertsSuccess: 1,
      upsertsFailed: 0,
      messageRowsRefused: refused,
      messageRowsSplitHeld: held,
    });

    // Left to right: the rows the walk settled (taken by a statement, or refused
    // alone and named) are a prefix of the batch, so the held rows are a suffix of
    // it and open no hole above them.
    const acceptedRows = statements
      .slice(1)
      .filter(statement => statement.outcome === 'accepted')
      .flatMap(statement => statement.keys.map(seqOf));
    const refusedRows = journal('[PG-ROW-REFUSED]').map(({ tokens }) => Number(tokens.seq));
    expect(acceptedRows).toHaveLength(accepted);
    expect(refusedRows).toHaveLength(refused);
    const settled = [...acceptedRows, ...refusedRows].sort((a, b) => a - b);
    expect(settled).toEqual(Array.from({ length: accepted + refused }, (_, seq) => seq));
    expect(rows - settled.length, 'the held rows are the suffix the walk never reached').toBe(held);
  });

  test('a failure that is not a row refusal stops the fallback at once and goes back to the retry engine', async () => {
    // The batch is refused for seq 5; the statement after the first taken half times out.
    const { statements } = startServer({ refused: [`${TASK}#5`], failOnceAt: 2 });
    const writer = createWriter();

    await writer.upsertMessages(messageRows(8));

    expect(statements[1].keys.map(seqOf), 'the first half was taken').toEqual([0, 1, 2, 3]);
    expect(statements[2].outcome).toBe('error');
    expect(statements[2].keys.map(seqOf)).toEqual([4, 5, 6, 7]);
    // Nothing more was sent on that attempt. On the retry the selection reads
    // the four rows the first attempt wrote (contiguous 0..3) and sends the four others.
    expect(statements).toHaveLength(8);
    expect(statements[3].keys.map(seqOf), 'the retry sends what is not stored yet').toEqual([4, 5, 6, 7]);
    for (const seq of [0, 1, 2, 3, 4, 6, 7]) expect(wasTaken(statements, seq), `seq ${seq}`).toBe(true);
    expect(wasTaken(statements, 5)).toBe(false);
    expect(writer.getMetrics()).toMatchObject({
      upsertsSuccess: 1,
      upsertsFailed: 0,
      upsertsRetried: 1,
      messageRowsRefused: 1,
    });
    const batches = journal('[PG-BATCH-REFUSED]');
    expect(batches, 'the refusal line of the attempt that finished').toHaveLength(1);
    expect(batches[0].tokens).toMatchObject({
      reason: 'deterministic',
      rows: '8',
      accepted: '3',
      refused: '1',
      held: '0',
      statements: '4',
    });
    expect(journal('[PG-ROW-REFUSED]')).toHaveLength(1);
    expect(journal('[PG-ROW-REFUSED]')[0].tokens.seq).toBe('5');
  });

  test('a statement timeout on the whole batch is not a row refusal: nothing is split', async () => {
    const { statements } = startServer({ failAllWith: statementTimeout() });
    const writer = createWriter();

    await writer.upsertMessages(messageRows(8));

    expect(statements, 'one statement per attempt, the batch').toHaveLength(3);
    for (const statement of statements) expect(statement.keys).toHaveLength(8);
    expect(taken(statements)).toEqual([]);
    expect(writer.getMetrics()).toMatchObject({
      upsertsSuccess: 0,
      upsertsFailed: 1,
      upsertsRetried: 2,
      messageRowsRefused: 0,
    });
    const batches = journal('[PG-BATCH-REFUSED]');
    expect(batches).toHaveLength(1);
    expect(batches[0].tokens).toMatchObject({ reason: 'exhausted', rows: '8' });
    expect(batches[0].line).not.toContain(' accepted=');
    expect(journal('[PG-ROW-REFUSED]')).toEqual([]);
  });

  test('inside a transaction the batch is not split: the write is rolled back whole', async () => {
    const { statements } = startServer({ refused: [`${TASK}#1`] });
    const writer = createWriter();

    await writer.upsertConversation({ conversation: conversationRow(), messages: messageRows(3) });

    expect(statements, 'the refused statement aborted the transaction: nothing else can run on it').toHaveLength(1);
    const sentSql = mockQuery.mock.calls.map(([sql]) => sql);
    expect(sentSql).toContain('BEGIN');
    expect(sentSql).toContain('ROLLBACK');
    expect(sentSql).not.toContain('COMMIT');
    expect(writer.getMetrics()).toMatchObject({ upsertsFailed: 1, messageRowsRefused: 0 });
    const batches = journal('[PG-BATCH-REFUSED]');
    expect(batches).toHaveLength(1);
    expect(batches[0].tokens).toMatchObject({ label: 'upsertConversation', rows: '4' });
    expect(batches[0].line).not.toContain(' accepted=');
    expect(journal('[PG-ROW-REFUSED]')).toEqual([]);
  });
});

describe('the lines of a split batch', () => {
  beforeEach(resetSeat);
  afterEach(restoreSeat);

  test('the batch line says what became of the batch; the row line names the row with the error that refused it alone', async () => {
    startServer({
      refused: [`${TASK}#5`],
      refusal: keys =>
        Object.assign(
          new Error(`invalid input syntax for type jsonb, carried ${keys.join(' ')}${String.fromCharCode(0x0a)}DETAIL: KEY (tool_calls)`),
          { code: '22P02' }
        ),
    });

    await createWriter().upsertMessages(messageRows(8, seq => ({ message_id: `msg-${seq}` })));

    expect(markers(), 'the batch, then its row').toEqual(['[PG-BATCH-REFUSED]', '[PG-ROW-REFUSED]']);
    const [batch] = journal('[PG-BATCH-REFUSED]');
    const [row] = journal('[PG-ROW-REFUSED]');
    expect(batch.tokens, batch.line).toMatchObject({
      label: 'upsertMessages',
      seat: 'seat-a',
      role: 'writer',
      reason: 'deterministic',
      rows: '8', // what the caller handed over
      accepted: '7',
      refused: '1',
      held: '0',
      statements: '6',
    });
    expect(batch.context).toMatchObject({ sqlstate: '22P02' });
    expect(batch.line.split(' — ')).toHaveLength(2);
    // The batch line carries the error of the statement that carried the whole batch…
    expect(batch.message).toBe(
      'invalid input syntax for type jsonb, carried ' + allRefused(8).join(' ') + ' DETAIL: KEY (tool_calls)'
    );

    expect(row.tokens, row.line).toMatchObject({
      label: 'upsertMessages',
      seat: 'seat-a',
      role: 'writer',
      task: TASK,
      seq: '5',
      message_id: 'msg-5',
    });
    expect(row.context).toMatchObject({ sqlstate: '22P02' });
    // …and the row line the error of the statement that refused the row ALONE.
    expect(row.message).toBe(
      `invalid input syntax for type jsonb, carried ${TASK}#5 DETAIL: KEY (tool_calls)`
    );
    expect(row.line).not.toMatch(/[\r\n]/);
    expect(row.line, 'never the content').not.toContain('row 5');
  });

  test('a task id with a space, a line break and a tab is one token: the row cannot forge a token or a line', async () => {
    const exotic = `task 5312${String.fromCharCode(0x0a)}x${String.fromCharCode(0x09)}y`;
    startServer({ refused: [`${exotic}#5`] });

    await createWriter().upsertMessages(messageRows(8, () => ({ task_id: exotic })));

    const [row] = journal('[PG-ROW-REFUSED]');
    expect(row.tokens).toMatchObject({ task: 'task-5312-x-y', seq: '5', role: 'writer' });
    expect(row.line).not.toMatch(/[\r\n\t]/);
    expect(journal('[PG-BATCH-REFUSED]')[0].tokens.accepted).toBe('7');
  });

  test('a task id longer than 128 characters is cut: the line stays a line', async () => {
    const longTask = 't'.repeat(300);
    startServer({ refused: [`${longTask}#0`] });

    // Two rows: the second is taken, so the batch is split and the row is named.
    await createWriter().upsertMessages(messageRows(2, () => ({ task_id: longTask })));

    expect(journal('[PG-ROW-REFUSED]')[0].tokens.task).toBe('t'.repeat(128));
  });

  test('#5616 review: a split that only HELD rows (refused = 0) answers written with the held count, never deterministic', async () => {
    // The real walk descends to single rows, so `refused = 0, held > 0` cannot be
    // reached through the server double: the split is stubbed to answer exactly that.
    startServer({ refused: allRefused(5) });
    const writer = createWriter();
    const splitSpy = vi.spyOn(writer as any, 'splitRefusedMessages').mockResolvedValue({
      systematic: false,
      accepted: 2,
      held: 3,
      statements: BUDGET,
      refused: [],
    });

    try {
      const outcome = await writer.upsertMessages(messageRows(5));

      expect(splitSpy, 'the batch was refused whole with a class-22 error, so the split ran').toHaveBeenCalledTimes(1);
      expect(outcome, 'nothing was refused: the write succeeded, carrying the held count').toEqual({
        ok: true,
        reason: 'written',
        held: 3,
      });
      expect(writer.getMetrics()).toMatchObject({
        upsertsSuccess: 1,
        upsertsFailed: 0,
        messageRowsRefused: 0,
        messageRowsSplitHeld: 3,
      });
      expect(journal('[PG-ROW-REFUSED]'), 'no row was refused').toEqual([]);
    } finally {
      splitSpy.mockRestore();
    }
  });

  test('#5616: a refused row answers deterministic, not written; a journal that cannot be written never replaces the outcome', async () => {
    startServer({ refused: [`${TASK}#5`] });
    loggerError.mockImplementation(() => {
      throw new Error('journal unavailable');
    });
    const writer = createWriter();

    // #5616: one row was NOT written — the batch answers `deterministic` (the
    // session is named, the cursor is not frozen), with the row's own error.
    await expect(writer.upsertMessages(messageRows(8))).resolves.toEqual({
      ok: false,
      reason: 'deterministic',
      detail: expect.stringContaining('invalid input syntax for type jsonb'),
    });

    expect(writer.getMetrics()).toMatchObject({ upsertsSuccess: 1, messageRowsRefused: 1 });
    expect(stderrFallbackLines()).toEqual([
      '[PG-BATCH-REFUSED] label=upsertMessages seat=seat-a role=writer reason=deterministic rows=8 vintage=unknown ' +
        'accepted=7 refused=1 held=0 statements=6 (journal Logger unavailable)',
      `[PG-ROW-REFUSED] label=upsertMessages role=writer task=${TASK} seq=5 message_id=none (journal Logger unavailable)`,
    ]);
  });
});

describe('a lone surrogate is counted and its conversation is named (#5312)', () => {
  beforeEach(resetSeat);
  afterEach(restoreSeat);

  /** A tool call that carries two lone surrogates and one complete pair. */
  const cutToolCall = (): unknown[] => [
    { name: 'bash', output: `cut ${HIGH_ALONE}`, nested: { lines: [`${LOW_ALONE} tail`, `pair ${PAIR} ok`] } },
  ];
  const boundToolCalls = (): (string | null)[] =>
    mockQuery.mock.calls
      .filter(([sql]) => typeof sql === 'string' && sql.includes('UNNEST'))
      .map(([, params]) => params![5] as (string | null)[])
      .flat();

  test('each lone surrogate of a jsonb bind counts; a complete pair does not', async () => {
    startServer();
    const writer = createWriter();

    await writer.upsertMessages(
      messageRows(2, seq => ({
        tool_calls: seq === 0 ? cutToolCall() : [{ name: 'read', arguments: { path: `${PAIR}` } }],
      }))
    );

    expect(writer.getMetrics().loneSurrogateSanitized).toBe(2);
    expect(JSON.parse(boundToolCalls()[0]!)).toEqual([
      { name: 'bash', output: `cut ${REPLACED}`, nested: { lines: [`${REPLACED} tail`, `pair ${PAIR} ok`] } },
    ]);
  });

  test('the conversation is named once per hour; the counter counts every write', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 11, 14, 10, 0, 0));
    try {
      startServer();
      const writer = createWriter();
      const carried = () => ({ tool_calls: cutToolCall() });

      await writer.upsertMessages(messageRows(1, carried)); // new row 0
      await writer.upsertMessages(messageRows(2, carried)); // new row 1
      clock.mockReturnValue(Date.UTC(2026, 11, 14, 11, 0, 1));
      await writer.upsertMessages(messageRows(3, carried)); // new row 2

      expect(writer.getMetrics().loneSurrogateSanitized, 'three new rows, two surrogates each').toBe(6);
      const named = journal('[PG-SURROGATE-SUBSTITUTED]');
      expect(named).toHaveLength(2);
      expect(named[0].tokens, named[0].line).toMatchObject({
        label: 'upsertMessages',
        seat: 'seat-a',
        role: 'writer',
        task: TASK,
        substitutions: '2',
      });
      expect(named[1].tokens.substitutions).toBe('2');
      expect(named[0].line.split(' — ')).toHaveLength(2);
      expect(journal('[PG-BATCH-REFUSED]'), 'a write that succeeded is not a refused batch').toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });

  test('two conversations of one batch are named apart', async () => {
    startServer();

    await createWriter().upsertMessages(
      messageRows(2, seq => ({ task_id: `${TASK}-${seq}`, tool_calls: cutToolCall() }))
    );

    expect(journal('[PG-SURROGATE-SUBSTITUTED]').map(({ tokens }) => tokens.task)).toEqual([`${TASK}-0`, `${TASK}-1`]);
  });

  test('the conversation header names its conversation under its own label', async () => {
    startServer();
    const writer = createWriter();

    await writer.upsertConversationOnly(conversationRow({ metadata: { title: `cut ${HIGH_ALONE}` } }));

    expect(writer.getMetrics().loneSurrogateSanitized).toBe(1);
    const [named] = journal('[PG-SURROGATE-SUBSTITUTED]');
    expect(named.tokens, named.line).toMatchObject({
      label: 'upsertConversationOnly',
      task: TASK,
      substitutions: '1',
    });
  });

  test('a whole conversation (header and messages) is named once, for what the committed write wrote', async () => {
    startServer();
    const writer = createWriter();

    await writer.upsertConversation({
      conversation: conversationRow({ metadata: { title: `cut ${HIGH_ALONE}` } }),
      messages: messageRows(2, () => ({ tool_calls: cutToolCall() })),
    });

    expect(mockQuery.mock.calls.map(([sql]) => sql)).toContain('COMMIT');
    expect(writer.getMetrics().loneSurrogateSanitized).toBe(5);
    const named = journal('[PG-SURROGATE-SUBSTITUTED]');
    expect(named).toHaveLength(1);
    expect(named[0].tokens, named[0].line).toMatchObject({ label: 'upsertConversation', task: TASK, substitutions: '5' });
  });

  test('a transaction the server refuses counts and names nothing', async () => {
    startServer({ refused: [`${TASK}#1`] });
    const writer = createWriter();

    await writer.upsertConversation({
      conversation: conversationRow({ metadata: { title: `cut ${HIGH_ALONE}` } }),
      messages: messageRows(2, () => ({ tool_calls: cutToolCall() })),
    });

    expect(mockQuery.mock.calls.map(([sql]) => sql)).toContain('ROLLBACK');
    expect(writer.getMetrics().loneSurrogateSanitized).toBe(0);
    expect(journal('[PG-SURROGATE-SUBSTITUTED]')).toEqual([]);
  });

  test('a tool_calls value that cannot be serialized counts for nothing: none of it is written', async () => {
    startServer();
    const writer = createWriter();

    await writer.upsertMessages(messageRows(1, () => ({ tool_calls: [...cutToolCall(), BigInt(1)] })));

    expect(writer.getMetrics().loneSurrogateSanitized).toBe(0);
    expect(journal('[PG-SURROGATE-SUBSTITUTED]')).toEqual([]);
    expect(boundToolCalls()).toEqual([null]);
  });

  test('a bind the server refused for good wrote nothing: it counts and names nothing', async () => {
    startServer({ refused: allRefused(4) });
    const writer = createWriter();

    await writer.upsertMessages(messageRows(4, () => ({ tool_calls: cutToolCall() })));

    expect(journal('[PG-SURROGATE-SUBSTITUTED]')).toEqual([]);
    expect(writer.getMetrics()).toMatchObject({ upsertsFailed: 1, loneSurrogateSanitized: 0 });
  });

  test('in a split batch the refused row’s surrogates are not counted; the others are, once', async () => {
    startServer({ refused: [`${TASK}#5`] });
    const writer = createWriter();

    await writer.upsertMessages(messageRows(8, () => ({ tool_calls: cutToolCall() })));

    expect(writer.getMetrics().loneSurrogateSanitized).toBe(14);
    const named = journal('[PG-SURROGATE-SUBSTITUTED]');
    expect(named).toHaveLength(1);
    expect(named[0].tokens.substitutions, 'one line for the whole write, not one per half').toBe('14');
  });

  test('a row the store already holds is sent again: its surrogates count for nothing', async () => {
    startServer({ refused: [`${TASK}#3`] });
    const writer = createWriter();
    const rows = messageRows(6, () => ({ tool_calls: cutToolCall() }));

    await writer.upsertMessages(rows);
    expect(writer.getMetrics().loneSurrogateSanitized).toBe(10);

    // The hole at seq 3 makes the next batch send the five stored rows again.
    await writer.upsertMessages(rows);

    expect(writer.getMetrics().loneSurrogateSanitized, 'nothing new was written').toBe(10);
    expect(journal('[PG-SURROGATE-SUBSTITUTED]')).toHaveLength(1);
  });

  test('a timeout in the middle of a split: every row is counted once, and the retry writes the rest', async () => {
    startServer({ refused: [`${TASK}#5`], failOnceAt: 2 });
    const writer = createWriter();

    await writer.upsertMessages(messageRows(8, () => ({ tool_calls: cutToolCall() })));

    // Four rows on the first attempt (before the timeout), three on the retry: the refused row never.
    expect(writer.getMetrics().loneSurrogateSanitized).toBe(14);
    const named = journal('[PG-SURROGATE-SUBSTITUTED]');
    expect(named).toHaveLength(1);
    expect(named[0].tokens.substitutions, 'the first attempt wrote four rows').toBe('8');
    const [batch] = journal('[PG-BATCH-REFUSED]');
    expect(batch.tokens).toMatchObject({ accepted: '3', refused: '1', held: '0', statements: '4' });
    expect(journal('[PG-ROW-REFUSED]').map(({ tokens }) => tokens.seq)).toEqual(['5']);
  });

  test('a write with no lone surrogate counts nothing and builds no Logger', async () => {
    vi.resetModules(); // a fresh writer: its module-level logger starts unbuilt
    const freshLogger = await import('@vibesync/core/utils/logger');
    const createLoggerFresh = vi.mocked(freshLogger.createLogger);
    const { PgUnifiedStoreWriter: FreshWriter } = await import('../PgUnifiedStoreWriter.js');
    const writer = new FreshWriter({
      connectionString: PG_URL,
      poolMax: 2,
      statementTimeoutMs: 3000,
      baseDelayMs: 0,
    });
    startServer();

    await writer.upsertMessages(
      messageRows(2, () => ({ tool_calls: [{ name: 'read', arguments: { path: `${PAIR}` } }] }))
    );
    await writer.upsertConversationOnly(conversationRow({ metadata: { title: `pair ${PAIR}` } }));

    expect(createLoggerFresh).not.toHaveBeenCalled();
    expect(writer.getMetrics().loneSurrogateSanitized).toBe(0);
    expect(loggerError).not.toHaveBeenCalled();
  });

  test('the journal Logger is built on the first traced event only, and once', async () => {
    vi.resetModules();
    const freshLogger = await import('@vibesync/core/utils/logger');
    const createLoggerFresh = vi.mocked(freshLogger.createLogger);
    const { PgUnifiedStoreWriter: FreshWriter } = await import('../PgUnifiedStoreWriter.js');
    const writer = new FreshWriter({
      connectionString: PG_URL,
      poolMax: 2,
      statementTimeoutMs: 3000,
      baseDelayMs: 0,
    });

    // First event: a refused batch.
    startServer({ refused: [`${TASK}#5`] });
    await writer.upsertMessages(messageRows(8));
    expect(createLoggerFresh, 'built on the first traced line').toHaveBeenCalledTimes(1);

    // Then a lone surrogate, and another refused batch: the same Logger.
    startServer();
    await writer.upsertMessages(messageRows(8, seq => ({ seq: seq + 8, tool_calls: cutToolCall() })));
    expect(createLoggerFresh).toHaveBeenCalledTimes(1);
    startServer({ refused: [`${TASK}#20`] });
    await writer.upsertMessages(messageRows(21, seq => ({ seq: seq + 16 })));
    expect(createLoggerFresh, 'one logger per process, however many lines').toHaveBeenCalledTimes(1);
  });

  test('when the journal cannot be written the stderr line still names the conversation', async () => {
    loggerError.mockImplementation(() => {
      throw new Error('journal unavailable');
    });
    startServer();

    await createWriter().upsertMessages(messageRows(1, () => ({ tool_calls: cutToolCall() })));

    expect(surrogateFallbackLines()).toEqual([
      `[PG-SURROGATE-SUBSTITUTED] label=upsertMessages role=writer task=${TASK} substitutions=2 (journal Logger unavailable)`,
    ]);
  });
});
