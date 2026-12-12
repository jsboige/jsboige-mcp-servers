/**
 * The refused-batch line reaches the journal FILE (roo-extensions#5330).
 *
 * The suite doubles `fs` globally with a mock whose appendFileSync writes
 * nowhere — but that mock does not reach the Logger: `@vibesync/core` resolves
 * to the built package, outside the mock. Here `fs` is spelled out: the line is
 * read back from the seat's journal — the file the issue's second acceptance
 * criterion names: « le journal Logger du siège en cause porte la ligne
 * d'échec correspondante, à la même minute ».
 *
 * @module services/unified-store/__tests__/pg-batch-refused-trace.journal.test
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { readdirSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// The real module, to write and to read — except `unlinkSync`: the Logger runs
// a retention sweep when it is built (7 days by default), and a test must not
// delete anything on the machine that runs it.
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return { ...actual, default: actual, unlinkSync: vi.fn() };
});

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

import { PgUnifiedStoreWriter } from '../PgUnifiedStoreWriter.js';
import type { MessageRow } from '../types.js';

const PG_URL = 'postgres://test:test@localhost:5432/unified_store';
const machineIdBefore = process.env.ROOSYNC_MACHINE_ID;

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

/** Where the Logger writes under a test run: a directory of its own, never the production journal. */
function journalDir(): string {
  return join(tmpdir(), 'roo-state-manager-logs-test');
}

/**
 * Every line of today's journal. The Logger names its segments
 * `roosync-<YYYYMMDD>.log`, then `roosync-<YYYYMMDD>-<N>.log` past 10 MB.
 */
function journalLinesToday(): string[] {
  const prefix = `roosync-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}`;
  const lines: string[] = [];
  for (const segment of readdirSync(journalDir()).filter((name) => name.startsWith(prefix) && name.endsWith('.log'))) {
    for (const line of readFileSync(join(journalDir(), segment), 'utf8').split('\n')) lines.push(line);
  }
  return lines;
}

describe('the refused-batch line is in the seat journal (#5330)', () => {
  beforeEach(() => {
    process.env.ROOSYNC_MACHINE_ID = 'seat-journal-test';
    mockClient.release.mockReset();
    mockPool.connect.mockResolvedValue(mockClient);
    mockQuery.mockReset();
  });

  test('read back from the journal file, stamped with the minute of the refusal', async () => {
    // Unique per run: the journal is shared by every test worker of the seat.
    const marker = `#5330/${process.pid}/${Date.now()}`;
    mockClient.query.mockRejectedValue(
      Object.assign(new Error(`invalid byte sequence for encoding "UTF8": 0x00 (${marker})`), { code: '22021' })
    );
    const writer = new PgUnifiedStoreWriter({ connectionString: PG_URL, baseDelayMs: 0 });

    const before = Date.now();
    await writer.upsertMessages(messageRows(2));
    const after = Date.now();

    const line = journalLinesToday().find((candidate) => candidate.includes(marker));
    expect(line, `marker ${marker} in ${journalDir()}`).toBeDefined();
    expect(line).toContain('[ERROR] [PgUnifiedStoreWriter]');
    expect(line).toContain(
      '[PG-BATCH-REFUSED] label=upsertMessages seat=seat-journal-test role=writer reason=deterministic rows=2'
    );

    // The Logger's own stamp opens the line — [YYYY-MM-DD HH:MM:SS], UTC, to
    // the second — and is the minute a server-side error line is matched on.
    const stampedOn = /^\[(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})\]/.exec(line!);
    expect(stampedOn, line).not.toBeNull();
    const stampedAt = Date.parse(`${stampedOn![1]}T${stampedOn![2]}Z`);
    expect(stampedAt, line).toBeGreaterThanOrEqual(before - 1000);
    expect(stampedAt, line).toBeLessThanOrEqual(after);
  });
});

afterEach(() => {
  if (machineIdBefore === undefined) delete process.env.ROOSYNC_MACHINE_ID;
  else process.env.ROOSYNC_MACHINE_ID = machineIdBefore;
});
