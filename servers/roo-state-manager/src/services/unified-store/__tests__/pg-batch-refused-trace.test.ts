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
import type {
  ConversationBundle,
  ConversationRow,
  MessageRow,
  RooSyncDashboardMessageRow,
  RooSyncDashboardRow,
} from '../types.js';
import { join } from 'path';
import { hostname } from 'os';

const PG_URL = 'postgres://test:test@localhost:5432/unified_store';
const VINTAGE = 'build-d7c9e1a3bbfe84c3';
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

/** A dashboard row and its journal rows — the mock client refuses the first query, so the shape stays minimal. */
function dashboardRow(): RooSyncDashboardRow {
  return { key: 'workspace-seat-a' } as unknown as RooSyncDashboardRow;
}

function dashboardMessages(count: number): RooSyncDashboardMessageRow[] {
  return Array.from({ length: count }, (_, seq) => ({ message_id: `m-${seq}` }) as unknown as RooSyncDashboardMessageRow);
}

/**
 * The one line written, read the way the writer documents it: the `key=value`
 * tokens sit before the first ` — `, the first occurrence of a key wins, and
 * everything after that separator is the server's message.
 */
function tracedLine(index = 0): {
  line: string;
  message: string;
  context: Record<string, unknown>;
  tokens: Record<string, string>;
} {
  const [line, context] = loggerError.mock.calls[index] as [string, Record<string, unknown>];
  const separator = line.indexOf(' — ');
  if (separator < 0) throw new Error(`the refused-batch line carries no " — " separator: ${line}`);
  const tokens: Record<string, string> = {};
  for (const match of line.slice(0, separator).matchAll(/(\w+)=(\S+)/g)) {
    if (!(match[1] in tokens)) tokens[match[1]] = match[2];
  }
  return { line, message: line.slice(separator + ' — '.length), context, tokens };
}

/** The stderr line printed when the journal Logger could not be written. */
function fallbackLine(): string {
  const call = vi
    .mocked(console.error)
    .mock.calls.find((entry) => String(entry[0]).includes('(journal Logger unavailable)'));
  expect(call, 'the fallback line was printed').toBeDefined();
  return String(call?.[0]);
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
    expect(line.split(' — '), 'the separator the read rule names, exactly once').toHaveLength(2);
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

  test('a call that hands over no row list says so — it never invents a count', async () => {
    mockClient.query.mockRejectedValue(dataError());
    const writer = createWriter();

    await writer.upsertConversationOnly(conversationRow());

    expect(tracedLine().tokens).toMatchObject({ label: 'upsertConversationOnly', rows: 'n/a' });
  });

  test('a dashboard sync counts the dashboard row and its messages, in both variants', async () => {
    mockClient.query.mockRejectedValue(dataError());
    const writer = createWriter();

    await writer.syncRooSyncDashboard(dashboardRow(), dashboardMessages(4));
    expect(await writer.syncRooSyncDashboardChecked(dashboardRow(), dashboardMessages(4))).toMatchObject({
      ok: false,
      reason: 'deterministic',
    });

    expect(loggerError).toHaveBeenCalledTimes(2);
    expect(tracedLine().tokens).toMatchObject({ label: 'syncRooSyncDashboard', rows: '5' });
    expect(loggerError.mock.calls[1][0]).toContain(' label=syncRooSyncDashboard ');
    expect(loggerError.mock.calls[1][0]).toContain(' rows=5 ');
  });

  test('a dashboard archival counts the message ids it was given', async () => {
    mockPool.query.mockRejectedValue(dataError()); // the archival runs on the pool, not on a client
    const writer = createWriter();

    expect(await writer.archiveRooSyncDashboardMessages('workspace-seat-a', ['m-0', 'm-1', 'm-2'])).toBe(0);

    expect(tracedLine().tokens).toMatchObject({ label: 'archiveRooSyncDashboardMessages', rows: '3' });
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

  test('#5616: a breaker skip is traced once per opening of the breaker, not once per call', async () => {
    mockClient.query.mockRejectedValue(Object.assign(new Error('connection reset by peer'), { code: 'ECONNRESET' }));
    const writer = createWriter({ maxRetries: 0 }); // one attempt per batch: 3 failures open the breaker

    for (let batch = 0; batch < 3; batch++) {
      await writer.upsertConversationOnly(conversationRow());
    }
    expect(writer.getBreakerState(), 'breaker after 3 failures').toBe('OPEN');
    expect(loggerError).toHaveBeenCalledTimes(3);

    const firstSkip = await writer.upsertConversationOnly(conversationRow()); // skipped before any query
    const secondSkip = await writer.upsertConversationOnly(conversationRow());

    expect(firstSkip).toEqual({ ok: false, reason: 'breaker-skip', detail: 'circuit breaker OPEN' });
    expect(secondSkip).toEqual({ ok: false, reason: 'breaker-skip', detail: 'circuit breaker OPEN' });
    expect(loggerError, 'ONE line per opening: the second skip adds none').toHaveBeenCalledTimes(4);
    expect(tracedLine(3).tokens).toMatchObject({ label: 'upsertConversationOnly', reason: 'breaker-skip', rows: 'n/a' });
    expect(tracedLine(3).message).toContain('circuit breaker OPEN');
    expect(mockQuery, 'nothing reached the server').toHaveBeenCalledTimes(3);
  });

  test('a journal that cannot be written never replaces the outcome', async () => {
    mockClient.query.mockRejectedValue(dataError());
    loggerError.mockImplementationOnce(() => {
      throw new Error('journal unavailable');
    });
    const writer = createWriter();

    await expect(writer.upsertConversationOnly(conversationRow())).resolves.toEqual({
      ok: false,
      reason: 'deterministic',
      detail: expect.stringContaining('invalid byte sequence'),
    });

    expect(writer.getMetrics().upsertsFailed, 'the failure is still counted').toBe(1);
    expect(fallbackLine()).toContain(
      '[PG-BATCH-REFUSED] label=upsertConversationOnly seat=seat-a role=writer reason=deterministic rows=n/a vintage=unknown (journal Logger unavailable)'
    );
    // The server's message stays with the caller's own stderr line: reading it
    // may be what failed.
    expect(fallbackLine()).not.toContain('invalid byte sequence');
  });

  test('a seat that cannot be read does not replace the outcome either: the fallback is guarded too', async () => {
    const writer = createWriter();
    await writer.init(); // the pool is named while the seat can still be read
    delete process.env.ROOSYNC_MACHINE_ID; // no id: the seat falls back to the hostname…
    const readHostname = vi.mocked(hostname);
    const hostnameBefore = readHostname.getMockImplementation();
    readHostname.mockImplementation(() => {
      throw new Error('hostname unreadable'); // …which cannot be read either
    });
    mockClient.query.mockRejectedValue(dataError());

    try {
      await expect(writer.upsertMessages(messageRows(2))).resolves.toEqual({
        ok: false,
        reason: 'deterministic',
        detail: expect.stringContaining('invalid byte sequence'),
      });
    } finally {
      if (hostnameBefore) readHostname.mockImplementation(hostnameBefore);
      else readHostname.mockReset();
    }

    expect(writer.getMetrics().upsertsFailed, 'the failure is still counted').toBe(1);
    expect(loggerError, 'nothing reached the journal').not.toHaveBeenCalled();
    expect(fallbackLine()).toBe(
      '[PG-BATCH-REFUSED] label=upsertMessages role=writer reason=deterministic rows=2 (journal Logger unavailable)'
    );
  });

  test('the fallback line carries the build the process serves, not a fixed word', async () => {
    const entryBefore = process.argv[1];
    process.argv[1] = join('srv', 'roo-state-manager', VINTAGE, 'index.js');
    try {
      mockClient.query.mockRejectedValue(dataError());
      loggerError.mockImplementationOnce(() => {
        throw new Error('journal unavailable');
      });

      await createWriter().upsertMessages(messageRows(1));

      expect(fallbackLine()).toBe(
        `[PG-BATCH-REFUSED] label=upsertMessages seat=seat-a role=writer reason=deterministic rows=1 vintage=${VINTAGE} (journal Logger unavailable)`
      );
    } finally {
      process.argv[1] = entryBefore;
    }
  });

  test('the line carries the build the process serves, read at the moment of the refusal', async () => {
    const entryBefore = process.argv[1];
    process.argv[1] = join('srv', 'roo-state-manager', VINTAGE, 'index.js');
    try {
      mockClient.query.mockRejectedValue(dataError());
      await createWriter().upsertMessages(messageRows(1));

      expect(tracedLine().tokens.vintage).toBe(VINTAGE);
    } finally {
      process.argv[1] = entryBefore;
    }
  });

  test('a seat whose machine id carries spaces is still one token on the line', async () => {
    setSeat('x role=reader y');
    mockClient.query.mockRejectedValue(dataError());

    await createWriter().upsertMessages(messageRows(1));

    const { line, tokens } = tracedLine();
    expect(tokens).toMatchObject({ seat: 'x-role-reader-y', role: 'writer' });
    expect(line).not.toContain(' role=reader');
  });

  test('a message that quotes tokens, or breaks the line, forges nothing', async () => {
    // Class-22 messages quote the offending literal, and a literal comes from
    // the data: a refusal line that can be forged is no attribution.
    mockClient.query.mockRejectedValue(
      Object.assign(
        new Error('invalid input syntax for type interval: " seat=evil role=reader "\n[PG-BATCH-REFUSED] label=other seat=evil'),
        { code: '22007' },
      ),
    );

    await createWriter().upsertMessages(messageRows(2));

    const { line, message, tokens } = tracedLine();
    expect(tokens).toMatchObject({ label: 'upsertMessages', seat: 'seat-a', role: 'writer', rows: '2' });
    expect(line).not.toMatch(/[\r\n]/); // one journal line, not a second one
    expect(message).toContain(' seat=evil role=reader '); // the quote stays, after the separator
  });

  test('every control, format and line-separator character of the message is flattened — not only CR and LF', async () => {
    // TAB, NUL, ESC, NEL, LINE SEPARATOR, PARAGRAPH SEPARATOR, RIGHT-TO-LEFT
    // OVERRIDE, ZERO WIDTH SPACE — written by code point: an editing tool can
    // turn the escapes themselves into the characters.
    const exotic = [0x09, 0x00, 0x1b, 0x85, 0x2028, 0x2029, 0x202e, 0x200b].map((cp) =>
      String.fromCharCode(cp),
    );
    mockClient.query.mockRejectedValue(
      Object.assign(new Error(`value too long${exotic.join('')}for type character varying(8)`), { code: '22001' }),
    );

    await createWriter().upsertMessages(messageRows(1));

    const { line, message } = tracedLine();
    expect(message).toBe('value too long for type character varying(8)');
    // One line, with nothing in it that could break, reorder or hide a part of it.
    expect(line).toMatch(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u);
  });

  test('every run of control characters is flattened — a second one cannot carry a forged line', async () => {
    // Two runs separated by ordinary text: a flattening that stops after the
    // first leaves the second on disk — and the forged line that follows it.
    // Written by code point: an editing tool can turn the escapes into the
    // characters.
    const tab = String.fromCharCode(0x09);
    const lf = String.fromCharCode(0x0a);
    const cr = String.fromCharCode(0x0d);
    mockClient.query.mockRejectedValue(
      Object.assign(
        new Error(
          `first line${tab}column${lf}[2099-01-01 00:00:00] [ERROR] [PgUnifiedStoreWriter] forged seat=evil role=reader${cr}${lf}end`,
        ),
        { code: '22001' },
      ),
    );

    await createWriter().upsertMessages(messageRows(1));

    const { line, message } = tracedLine();
    expect(message).toBe(
      'first line column [2099-01-01 00:00:00] [ERROR] [PgUnifiedStoreWriter] forged seat=evil role=reader end',
    );
    expect(line).toMatch(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u);
  });

  test('the journal Logger is built on the first traced event only — never at load, never for a write that leaves no trace', async () => {
    vi.resetModules(); // a fresh writer: its module-level logger starts unbuilt
    const freshLogger = await import('@vibesync/core/utils/logger');
    const createLoggerFresh = vi.mocked(freshLogger.createLogger);
    const { PgUnifiedStoreWriter: FreshWriter } = await import('../PgUnifiedStoreWriter.js');
    const writer = new FreshWriter({ connectionString: PG_URL, baseDelayMs: 0 });

    expect(createLoggerFresh, 'importing the writer builds no logger').not.toHaveBeenCalled();

    mockClient.query.mockResolvedValue({ rows: [], rowCount: 0 });
    await writer.upsertConversationOnly(conversationRow());
    expect(createLoggerFresh, 'a write that succeeds builds no logger').not.toHaveBeenCalled();

    mockClient.query.mockRejectedValue(dataError());
    await writer.upsertConversationOnly(conversationRow());
    await writer.upsertConversationOnly(conversationRow());
    expect(createLoggerFresh, 'one logger per process, however many refusals').toHaveBeenCalledTimes(1);
  });
});

/** Journal rows of one dashboard, in batch order; `repeats` appends the key of each listed row a second time. */
function dashboardRows(key: string, count: number, repeats: number[] = []): RooSyncDashboardMessageRow[] {
  const rows = Array.from({ length: count }, (_, seq) => ({
    dashboard_key: key,
    message_id: `m-${seq}`,
    content: `row ${seq}`,
  }));
  for (const seq of repeats) rows.push({ dashboard_key: key, message_id: `m-${seq}`, content: `row ${seq} again` });
  return rows as RooSyncDashboardMessageRow[];
}

/** The `key=value` tokens of a journal line, read the way the writer documents it (see `tracedLine`). */
function tokensOf(line: string): Record<string, string> {
  const separator = line.indexOf(' — ');
  if (separator < 0) throw new Error(`the line carries no " — " separator: ${line}`);
  const tokens: Record<string, string> = {};
  for (const match of line.slice(0, separator).matchAll(/(\w+)=(\S+)/g)) {
    if (!(match[1] in tokens)) tokens[match[1]] = match[2];
  }
  return tokens;
}

describe('a refused dashboard write names its dashboard (roo-extensions#5461)', () => {
  beforeEach(() => {
    setSeat('seat-a');
    mockConnectOk();
    loggerError.mockReset();
  });

  test('the sync, in both variants, prints one key= token right after rows=', async () => {
    mockClient.query.mockRejectedValue(dataError());
    const writer = createWriter();

    await writer.syncRooSyncDashboard(dashboardRow(), dashboardMessages(4));
    expect(await writer.syncRooSyncDashboardChecked(dashboardRow(), dashboardMessages(4))).toMatchObject({
      ok: false,
      reason: 'deterministic',
    });

    expect(loggerError).toHaveBeenCalledTimes(2);
    for (const call of loggerError.mock.calls) {
      expect(tokensOf(call[0]), call[0]).toMatchObject({
        label: 'syncRooSyncDashboard',
        seat: 'seat-a',
        role: 'writer',
        reason: 'deterministic',
        rows: '5',
        key: 'workspace-seat-a',
      });
      expect(call[0]).toContain(' rows=5 key=workspace-seat-a vintage=unknown — ');
    }
  });

  test('the refusal that revealed the defect — retries exhausted on SQLSTATE 21000 — is the line that names the dashboard', async () => {
    // A batch that proposed one conflict key twice: not a class-22 error, so
    // the batch was sent again, and refused again, at every retry.
    mockClient.query.mockRejectedValue(
      Object.assign(new Error('ON CONFLICT DO UPDATE command cannot affect row a second time'), { code: '21000' }),
    );
    const writer = createWriter();

    const outcome = await writer.syncRooSyncDashboardChecked(dashboardRow(), dashboardMessages(20));

    expect(outcome).toMatchObject({
      ok: false,
      reason: 'exhausted',
      detail: 'ON CONFLICT DO UPDATE command cannot affect row a second time',
    });
    const { line, context, tokens } = tracedLine();
    expect(tokens, line).toMatchObject({
      label: 'syncRooSyncDashboard',
      reason: 'exhausted',
      rows: '21',
      key: 'workspace-seat-a',
    });
    expect(context).toMatchObject({ sqlstate: '21000' });
  });

  test('a write that carries no dashboard prints no token', async () => {
    mockClient.query.mockRejectedValue(dataError());

    await createWriter().upsertMessages(messageRows(2));

    const { line, tokens } = tracedLine();
    expect(tokens).toMatchObject({ label: 'upsertMessages', rows: '2' });
    expect(line).not.toContain(' key=');
  });

  test('a dashboard key with spaces, or forged tokens, is still one token on the line', async () => {
    // The key is the dashboard's name in the store — data, like a task id.
    const forged = 'workspace seat\n[PG-BATCH-REFUSED] label=other seat=evil role=reader';
    mockClient.query.mockRejectedValue(dataError());

    await createWriter().syncRooSyncDashboard({ key: forged } as unknown as RooSyncDashboardRow, dashboardMessages(1));

    const { line, tokens } = tracedLine();
    expect(tokens).toMatchObject({ label: 'syncRooSyncDashboard', seat: 'seat-a', role: 'writer', key: 'workspace-seat-[PG-BATCH-REFUSED]-label=other-seat=evil-role=reader' });
    expect(line).not.toMatch(/[\r\n]/); // one journal line, not a second one
    expect(line).not.toContain(' role=reader ');
  });

  test('the fallback carries the key: a journal that cannot be written does not lose the dashboard', async () => {
    mockClient.query.mockRejectedValue(dataError());
    loggerError.mockImplementationOnce(() => {
      throw new Error('journal unavailable');
    });

    await createWriter().syncRooSyncDashboard(dashboardRow(), dashboardMessages(4));

    expect(fallbackLine()).toBe(
      '[PG-BATCH-REFUSED] label=syncRooSyncDashboard seat=seat-a role=writer reason=deterministic rows=5 key=workspace-seat-a vintage=unknown (journal Logger unavailable)'
    );
  });

  test('the fallback without a seat carries the key too', async () => {
    const writer = createWriter();
    await writer.init(); // the pool is named while the seat can still be read
    delete process.env.ROOSYNC_MACHINE_ID;
    const readHostname = vi.mocked(hostname);
    const hostnameBefore = readHostname.getMockImplementation();
    readHostname.mockImplementation(() => {
      throw new Error('hostname unreadable');
    });
    mockClient.query.mockRejectedValue(dataError());

    try {
      await writer.syncRooSyncDashboard(dashboardRow(), dashboardMessages(4));
    } finally {
      if (hostnameBefore) readHostname.mockImplementation(hostnameBefore);
      else readHostname.mockReset();
    }

    expect(fallbackLine()).toBe(
      '[PG-BATCH-REFUSED] label=syncRooSyncDashboard role=writer reason=deterministic rows=5 key=workspace-seat-a (journal Logger unavailable)'
    );
  });
});

describe('a dashboard sync that dropped duplicates is counted and named (roo-extensions#5461)', () => {
  beforeEach(() => {
    setSeat('seat-a');
    mockConnectOk();
    loggerError.mockReset();
    vi.mocked(console.warn).mockClear();
  });

  function dedupLine(): { line: string; tokens: Record<string, string> } {
    const call = loggerError.mock.calls.find((entry) => String(entry[0]).startsWith('[PG-DASHBOARD-DEDUP]'));
    expect(call, 'the dedup line was written').toBeDefined();
    return { line: String(call![0]), tokens: tokensOf(String(call![0])) };
  }

  test('the last occurrence is kept, the dropped rows are counted, the dashboard is named', async () => {
    mockClient.query.mockResolvedValue({ rows: [], rowCount: 0 });
    const writer = createWriter();

    const outcome = await writer.syncRooSyncDashboardChecked(dashboardRow(), dashboardRows('workspace-seat-a', 3, [1]));

    expect(outcome).toMatchObject({ ok: true, reason: 'written' });
    const insert = mockClient.query.mock.calls.find((call) => String(call[0]).includes('INSERT INTO roosync_dashboard_messages'));
    expect(insert, 'the journal batch was sent').toBeDefined();
    expect((insert![1] as unknown[])[1]).toEqual(['m-0', 'm-1', 'm-2']); // $2: one proposal per conflict key
    expect((insert![1] as unknown[])[4]).toEqual(['row 0', 'row 1 again', 'row 2']); // $5: the last occurrence
    expect(writer.getMetrics()).toMatchObject({ upsertsSuccess: 1, upsertsFailed: 0, dashboardDuplicatesDropped: 1 });

    expect(loggerError).toHaveBeenCalledTimes(1);
    const { line, tokens } = dedupLine();
    expect(tokens, line).toMatchObject({
      label: 'syncRooSyncDashboard',
      seat: 'seat-a',
      role: 'writer',
      key: 'workspace-seat-a',
      dropped: '1',
      kept: '3',
    });
    expect(line).not.toContain('row 0'); // the rows' content is not on the line
  });

  test('an id that arrives as a number and its string form are one key — the pair is read as printed', async () => {
    // By contract the id is a string; a number is a caller that breaks the
    // type. `$2::text[]` would hand both to the server as '5': one proposal,
    // and the row that brought the number is counted like any duplicate.
    mockClient.query.mockResolvedValue({ rows: [], rowCount: 0 });
    const rows = dashboardRows('workspace-seat-a', 2);
    rows.push({ ...rows[0], message_id: 5 as unknown as string, content: 'numeric' });
    rows.push({ ...rows[0], message_id: '5', content: 'text' });
    const writer = createWriter();

    const outcome = await writer.syncRooSyncDashboardChecked(dashboardRow(), rows);

    expect(outcome).toMatchObject({ ok: true, reason: 'written' });
    const insert = mockClient.query.mock.calls.find((call) => String(call[0]).includes('INSERT INTO roosync_dashboard_messages'));
    expect(insert, 'the journal batch was sent').toBeDefined();
    expect((insert![1] as unknown[])[1]).toEqual(['m-0', 'm-1', '5']); // $2: one proposal for the pair
    expect((insert![1] as unknown[])[4]).toEqual(['row 0', 'row 1', 'text']); // $5: the last occurrence, at the first's place
    expect(writer.getMetrics().dashboardDuplicatesDropped).toBe(1);
  });

  test('one line per dashboard per hour — the counter counts every sync', async () => {
    mockClient.query.mockResolvedValue({ rows: [], rowCount: 0 });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const writer = createWriter();

    try {
      await writer.syncRooSyncDashboard(dashboardRow(), dashboardRows('workspace-seat-a', 2, [0]));
      await writer.syncRooSyncDashboard(dashboardRow(), dashboardRows('workspace-seat-a', 2, [0, 1]));
      expect(loggerError, 'the same dashboard, inside the hour: one line').toHaveBeenCalledTimes(1);
      expect(dedupLine().tokens).toMatchObject({ dropped: '1', kept: '2' });

      await writer.syncRooSyncDashboard({ key: 'workspace-seat-b' } as unknown as RooSyncDashboardRow, dashboardRows('workspace-seat-b', 2, [1]));
      expect(loggerError, 'another dashboard: its own line').toHaveBeenCalledTimes(2);
      expect(tokensOf(String(loggerError.mock.calls[1][0]))).toMatchObject({ key: 'workspace-seat-b', dropped: '1' });

      clock.mockReturnValue(1_700_000_000_000 + 3_600_000);
      await writer.syncRooSyncDashboard(dashboardRow(), dashboardRows('workspace-seat-a', 2, [0]));
    } finally {
      clock.mockRestore(); // only this spy: the pool double stays what the next test's beforeEach made it
    }
    expect(loggerError, 'the hour has passed: the dashboard is named again').toHaveBeenCalledTimes(3);

    // 1 + 2 + 1 + 1: the counter does not follow the line's budget.
    expect(writer.getMetrics().dashboardDuplicatesDropped).toBe(5);
  });

  test('a batch without a duplicate leaves no line and moves no counter', async () => {
    mockClient.query.mockResolvedValue({ rows: [], rowCount: 0 });
    const writer = createWriter();

    await writer.syncRooSyncDashboard(dashboardRow(), dashboardRows('workspace-seat-a', 3));

    expect(loggerError).not.toHaveBeenCalled();
    expect(writer.getMetrics().dashboardDuplicatesDropped).toBe(0);
  });

  test('a sync the server refuses dropped nothing it kept: counted and named nowhere', async () => {
    mockClient.query.mockRejectedValue(dataError());
    const writer = createWriter();

    await writer.syncRooSyncDashboard(dashboardRow(), dashboardRows('workspace-seat-a', 3, [1]));

    expect(writer.getMetrics().dashboardDuplicatesDropped).toBe(0);
    expect(loggerError).toHaveBeenCalledTimes(1);
    expect(String(loggerError.mock.calls[0][0])).not.toContain('[PG-DASHBOARD-DEDUP]');
  });

  test('a journal that cannot be written never replaces the outcome — the fallback carries the key and the counts', async () => {
    mockClient.query.mockResolvedValue({ rows: [], rowCount: 0 });
    loggerError.mockImplementationOnce(() => {
      throw new Error('journal unavailable');
    });
    const writer = createWriter();

    const outcome = await writer.syncRooSyncDashboardChecked(dashboardRow(), dashboardRows('workspace-seat-a', 3, [1]));

    expect(outcome).toMatchObject({ ok: true, reason: 'written' });
    expect(writer.getMetrics().dashboardDuplicatesDropped, 'the count is still taken').toBe(1);
    const call = vi.mocked(console.warn).mock.calls.find((entry) => String(entry[0]).startsWith('[PG-DASHBOARD-DEDUP]'));
    expect(call, 'the fallback line was printed').toBeDefined();
    expect(String(call![0])).toBe(
      '[PG-DASHBOARD-DEDUP] label=syncRooSyncDashboard role=writer key=workspace-seat-a dropped=1 kept=3 (journal Logger unavailable)'
    );
  });

  test('a dashboard key with spaces, or forged tokens, is one token on the dedup line too', async () => {
    mockClient.query.mockResolvedValue({ rows: [], rowCount: 0 });
    const forged = 'workspace seat\n[PG-DASHBOARD-DEDUP] label=other seat=evil role=reader';

    await createWriter().syncRooSyncDashboard({ key: forged } as unknown as RooSyncDashboardRow, dashboardRows(forged, 2, [0]));

    const { line, tokens } = dedupLine();
    expect(tokens).toMatchObject({ seat: 'seat-a', role: 'writer', key: 'workspace-seat-[PG-DASHBOARD-DEDUP]-label=other-seat=evil-role=reader' });
    expect(line).not.toMatch(/[\r\n]/);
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
