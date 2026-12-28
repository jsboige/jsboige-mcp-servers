/**
 * #5616 — the WRITE of a session's missing blocks.
 *
 * Real transcript in a temp dir (the real extractor yields the reference rows),
 * in-memory fake of the PG client: BEGIN/COMMIT/ROLLBACK with a snapshot, the
 * same statements the module sends to PostgreSQL (locked read, `+ big` shift,
 * `UNNEST` mapping, `UNNEST` insert, count/min/max, ordered read-back), the
 * unique `(task_id, seq)` constraint checked row by row, and PostgreSQL's
 * refusal of a NUL byte in any text parameter.
 *
 * Every number asserted here is computed from the case, never copied from a
 * real session.
 *
 * @module services/unified-store/__tests__/write-block-backfill.test
 */

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import { existsSync, readFileSync } from 'fs';
import * as path from 'path';
import * as os from 'os';
import type { MessageRow } from '../types.js';
import { mapConversationSliceToRows } from '../dual-write.js';
import { ClaudeStorageDetector } from '../../../utils/claude-storage-detector.js';
import { writeBlockBackfill, type BlockBackfillClient } from '../write-block-backfill.js';

const BASE_MS = Date.UTC(2026, 0, 1, 0, 0, 0);
const ts = (i: number) => new Date(BASE_MS + Math.round(i * 60_000)).toISOString();
const TASK = 'claude-proj--session';

/** A plain turn of the transcript. */
function line(i: number, at = i, content = `msg-${i}`): string {
  const role = i % 2 === 0 ? 'user' : 'assistant';
  return JSON.stringify({ type: role, message: { role, content }, timestamp: ts(at), uuid: `u-${i}-${at}` });
}

/** A plain session: 10 turns, one minute apart. */
const PLAIN = Array.from({ length: 10 }, (_, i) => line(i));

let tempDir: string;
let plain: MessageRow[];
const transcriptFile = () => path.join(tempDir, 'proj', 'session.jsonl');
const backupFile = () => path.join(tempDir, 'backup-session.jsonl');
/** Ten days after the fixture's instants: well past the 24 h quiet window. */
const QUIET_NOW = BASE_MS + 10 * 24 * 3_600_000;

/** Read a transcript with the REAL extractor: these rows are the reference. */
async function referenceRows(lines: string[]): Promise<{ rows: MessageRow[]; file: string }> {
  const project = path.join(tempDir, 'proj');
  await fs.mkdir(project, { recursive: true });
  const file = path.join(project, 'session.jsonl');
  await fs.writeFile(file, lines.join('\n') + '\n', 'utf-8');
  const rows: MessageRow[] = [];
  const stream = await ClaudeStorageDetector.streamSessionChunks(file, { chunkEntries: 2000 }, (sequence) => {
    for (const row of mapConversationSliceToRows(TASK, sequence, 0)) rows.push(row);
    return true;
  });
  expect(stream.complete, 'the reference transcript must read whole').toBe(true);
  return { rows, file };
}

/** The store: the rows a windowed skeleton would have kept, numbered from 0. */
function stored(kept: Array<number | MessageRow>, reference: MessageRow[]): MessageRow[] {
  return kept.map((item, seq) => ({
    ...(typeof item === 'number' ? reference[item] : item),
    task_id: TASK,
    message_id: null,
    seq,
    tool_calls: null,
  }));
}

// ─── the fake PG client ──────────────────────────────────────────────

interface StoredRow {
  task_id: string;
  message_id: string | null;
  seq: number;
  role: string;
  content: string | null;
  tool_calls: unknown;
  ts: Date;
}

interface FakeOptions {
  /** the conversation header's last_ts (a date string), null by default. */
  headerLastTs?: string | null;
  /** corrupt one inserted row's text before it is stored. */
  corruptInsert?: boolean;
  /** throw on INSERT, as a transport error would. */
  failInsert?: boolean;
  /** called right before the first UPDATE (the backup must exist by then). */
  beforeWrite?: () => void;
}

function toStoredRow(r: MessageRow): StoredRow {
  return {
    task_id: r.task_id,
    message_id: r.message_id ?? null,
    seq: r.seq,
    role: r.role,
    content: r.content ?? null,
    tool_calls: r.tool_calls ?? null,
    ts: new Date(r.ts),
  };
}

function fakeClient(initial: MessageRow[], opts: FakeOptions = {}) {
  const state = {
    rows: initial.map(toStoredRow),
    snapshot: null as StoredRow[] | null,
    inTx: false,
    commits: 0,
    rollbacks: 0,
    writes: 0,
    statements: [] as string[],
  };

  const assertUnique = () => {
    const seen = new Set<number>();
    for (const r of state.rows) {
      if (seen.has(r.seq)) throw new Error('duplicate key value violates unique constraint "messages_task_id_seq_key"');
      seen.add(r.seq);
    }
  };

  const assertStorable = (params: unknown[]) => {
    const walk = (v: unknown) => {
      if (typeof v === 'string') {
        if (v.includes('\x00')) throw new Error('invalid byte sequence for encoding "UTF8": 0x00');
      } else if (Array.isArray(v)) {
        for (const item of v) walk(item);
      }
    };
    walk(params);
  };

  const query = async (sql: string, params: unknown[] = []): Promise<{ rows: Record<string, unknown>[] }> => {
    const s = sql.replace(/\s+/g, ' ').trim();
    state.statements.push(s);
    if (s === 'BEGIN') {
      state.inTx = true;
      state.snapshot = state.rows.map((r) => ({ ...r }));
      return { rows: [] };
    }
    if (s === 'COMMIT') {
      if (!state.inTx) throw new Error('COMMIT outside a transaction');
      state.inTx = false;
      state.snapshot = null;
      state.commits++;
      return { rows: [] };
    }
    if (s === 'ROLLBACK') {
      if (state.snapshot) state.rows = state.snapshot;
      state.inTx = false;
      state.snapshot = null;
      state.rollbacks++;
      return { rows: [] };
    }
    if (!state.inTx) throw new Error(`statement outside a transaction: ${s}`);
    const taskId = params[0] as string;

    if (s.includes('FROM conversations')) {
      return { rows: [{ last_ts: opts.headerLastTs ? new Date(opts.headerLastTs) : null }] };
    }
    if (/^SELECT .* FROM messages WHERE task_id = \$1 ORDER BY seq FOR UPDATE$/.test(s)) {
      return {
        rows: state.rows
          .filter((r) => r.task_id === taskId)
          .sort((a, b) => a.seq - b.seq)
          .map((r) => ({ message_id: r.message_id, seq: r.seq, role: r.role, content: r.content, tool_calls: r.tool_calls, ts: new Date(r.ts) })),
      };
    }
    if (/^SELECT COUNT\(\*\)::int AS c, MIN\(seq\) AS mn, MAX\(seq\) AS mx FROM messages WHERE task_id = \$1$/.test(s)) {
      const seqs = state.rows.filter((r) => r.task_id === taskId).map((r) => r.seq);
      return {
        rows: [{
          c: seqs.length,
          mn: seqs.length ? Math.min(...seqs) : null,
          mx: seqs.length ? Math.max(...seqs) : null,
        }],
      };
    }
    if (/^SELECT .* FROM messages WHERE task_id = \$1 ORDER BY seq$/.test(s)) {
      return {
        rows: state.rows
          .filter((r) => r.task_id === taskId)
          .sort((a, b) => a.seq - b.seq)
          .map((r) => ({ message_id: r.message_id, seq: r.seq, role: r.role, content: r.content, tool_calls: r.tool_calls, ts: new Date(r.ts) })),
      };
    }
    if (s.startsWith('UPDATE messages SET seq = seq + $2 WHERE task_id = $1')) {
      assertStorable(params);
      if (state.writes === 0) opts.beforeWrite?.();
      state.writes++;
      const big = params[1] as number;
      for (const r of state.rows) {
        if (r.task_id !== taskId) continue;
        r.seq += big;
        assertUnique();
      }
      return { rows: [] };
    }
    if (s.startsWith('UPDATE messages m SET seq = v.new_seq FROM UNNEST($2::integer[], $3::integer[])')) {
      assertStorable(params);
      state.writes++;
      const shifted = params[1] as number[];
      const mapped = params[2] as number[];
      for (let k = 0; k < shifted.length; k++) {
        const r = state.rows.find((x) => x.task_id === taskId && x.seq === shifted[k]);
        if (!r) throw new Error(`the mapping names a shifted seq the store does not hold: ${shifted[k]}`);
        r.seq = mapped[k];
        assertUnique();
      }
      return { rows: [] };
    }
    if (s.startsWith('INSERT INTO messages (task_id, message_id, seq, role, content, tool_calls, ts)')) {
      assertStorable(params);
      if (opts.failInsert) throw new Error('simulated insert failure');
      state.writes++;
      const [taskIds, messageIds, seqs, roles, contents, toolCalls, timestamps] = params as [
        string[], (string | null)[], number[], string[], (string | null)[], (string | null)[], string[],
      ];
      for (let k = 0; k < taskIds.length; k++) {
        if (state.rows.some((r) => r.task_id === taskIds[k] && r.seq === seqs[k])) {
          throw new Error('duplicate key value violates unique constraint "messages_task_id_seq_key"');
        }
        const bad = opts.corruptInsert && k === taskIds.length - 1;
        state.rows.push({
          task_id: taskIds[k],
          message_id: messageIds[k],
          seq: seqs[k],
          role: roles[k],
          content: bad ? `${contents[k] ?? ''} CORRUPTED` : contents[k],
          tool_calls: toolCalls[k] === null ? null : JSON.parse(toolCalls[k] as string),
          ts: new Date(timestamps[k]),
        });
      }
      assertUnique();
      return { rows: [] };
    }
    throw new Error(`the fake does not know this statement: ${s}`);
  };

  return {
    client: { query } as BlockBackfillClient,
    state,
    rowsOf: (taskId: string) =>
      state.rows.filter((r) => r.task_id === taskId).sort((a, b) => a.seq - b.seq),
  };
}

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rsm-block-write-test-'));
  plain = (await referenceRows(PLAIN)).rows;
});

afterEach(async () => {
  await fs.rm(tempDir, { recursive: true, force: true });
});

// ─── the write ───────────────────────────────────────────────────────

describe('write-block-backfill — the write, one transaction (#5616)', () => {
  test('a missing block is written back at its place, the rows above move up, and the whole task reads back in order', async () => {
    // the store kept rows 0..3 and 6..9: the transcript's rows 4 and 5 are missing between the anchors 3 and 6
    const kept = [0, 1, 2, 3, 6, 7, 8, 9];
    const rows = stored(kept, plain);
    let backupSeenAtFirstWrite: boolean | null = null;
    const fake = fakeClient(rows, {
      beforeWrite: () => {
        backupSeenAtFirstWrite = existsSync(backupFile());
      },
    });

    const result = await writeBlockBackfill(TASK, {
      client: fake.client,
      transcriptPath: transcriptFile(),
      backupPath: backupFile(),
      now: () => QUIET_NOW,
    });

    expect(result.status).toBe('written');
    expect(result.reason).toBeUndefined();
    expect(result.storeRows).toBe(8);
    expect(result.transcriptRows).toBe(10);
    expect(result.plannedBlocks).toBe(1);
    expect(result.rowsInserted).toBe(2);
    expect(result.renumberedRows).toBe(4); // stored rows above the block: seq 4..7
    expect(result.backupPath).toBe(backupFile());
    expect(result.backupRows).toBe(8);
    expect(fake.state.commits).toBe(1);
    expect(fake.state.rollbacks).toBe(0);

    // the backup existed BEFORE the first write
    expect(backupSeenAtFirstWrite).toBe(true);

    // the store holds the transcript, in order, text by text
    const after = fake.rowsOf(TASK);
    expect(after.map((r) => r.seq)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    for (let k = 0; k < 10; k++) {
      expect(after[k].role).toBe(plain[k].role);
      expect(after[k].content).toBe(plain[k].content);
      expect(after[k].ts.getTime()).toBe(Date.parse(plain[k].ts));
      expect(after[k].message_id).toBe(plain[k].message_id ?? null);
    }
  });

  test('the backup file: one header line and one line per stored row, original seq, restorable', async () => {
    const kept = [0, 1, 2, 3, 6, 7, 8, 9];
    const rows = stored(kept, plain);
    const fake = fakeClient(rows);

    const result = await writeBlockBackfill(TASK, {
      client: fake.client,
      transcriptPath: transcriptFile(),
      backupPath: backupFile(),
      now: () => QUIET_NOW,
    });
    expect(result.status).toBe('written');

    const lines = readFileSync(backupFile(), 'utf-8').trim().split('\n');
    expect(lines).toHaveLength(9);
    const header = JSON.parse(lines[0]);
    expect(header).toMatchObject({ backup: 'messages', task_id: TASK, rows: 8 });
    for (let k = 0; k < 8; k++) {
      const row = JSON.parse(lines[k + 1]);
      expect(row.seq).toBe(k);
      expect(row.role).toBe(plain[kept[k]].role);
      expect(row.content).toBe(plain[kept[k]].content);
      expect(Date.parse(row.ts)).toBe(Date.parse(plain[kept[k]].ts));
      expect(row.message_id).toBeNull();
    }
  });

  test('an existing backup file is never overwritten: exclusive creation refuses and nothing is written', async () => {
    const rows = stored([0, 1, 2, 3, 6, 7, 8, 9], plain);
    await fs.writeFile(backupFile(), 'precious', 'utf-8');
    const fake = fakeClient(rows);

    const result = await writeBlockBackfill(TASK, {
      client: fake.client,
      transcriptPath: transcriptFile(),
      backupPath: backupFile(),
      now: () => QUIET_NOW,
    });

    expect(result.status).toBe('error');
    expect(result.reason).toContain('EEXIST');
    expect(fake.state.writes).toBe(0);
    expect(fake.state.commits).toBe(0);
    expect(await fs.readFile(backupFile(), 'utf-8')).toBe('precious');
    expect(fake.rowsOf(TASK).map((r) => r.seq)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });
});

// ─── what is refused, and nothing written ────────────────────────────

describe('write-block-backfill — what is refused, and nothing written (#5616)', () => {
  test('a session touched less than 24 h ago is refused', async () => {
    const rows = stored([0, 1, 2, 3, 6, 7, 8, 9], plain);
    const fake = fakeClient(rows);

    // the last stored row is stamped BASE + 9 min; one minute later is inside the window
    const result = await writeBlockBackfill(TASK, {
      client: fake.client,
      transcriptPath: transcriptFile(),
      backupPath: backupFile(),
      now: () => BASE_MS + 10 * 60_000,
    });

    expect(result.status).toBe('refused');
    expect(result.reason).toContain('touched');
    expect(result.reason).toContain('24 h');
    expect(result.rowsInserted).toBe(0);
    expect(result.backupPath).toBeNull();
    expect(existsSync(backupFile())).toBe(false);
    expect(fake.state.writes).toBe(0);
    expect(fake.rowsOf(TASK).map((r) => r.seq)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  test('a fresh conversation header is a touch too: the header last_ts inside the window refuses', async () => {
    const rows = stored([0, 1, 2, 3, 6, 7, 8, 9], plain);
    const fake = fakeClient(rows, { headerLastTs: new Date(QUIET_NOW - 3_600_000).toISOString() });

    const result = await writeBlockBackfill(TASK, {
      client: fake.client,
      transcriptPath: transcriptFile(),
      backupPath: backupFile(),
      now: () => QUIET_NOW,
    });

    expect(result.status).toBe('refused');
    expect(result.reason).toContain('touched');
    expect(fake.state.writes).toBe(0);
    expect(existsSync(backupFile())).toBe(false);
  });

  test('a plan with a refused block (edges-apart) writes nothing and leaves no backup', async () => {
    const { rows: ref } = await referenceRows([line(0), line(1, 0.5, 'msg-X'), line(2)]);
    const stranger: MessageRow = { ...ref[0], role: 'assistant', content: 'msg-W', ts: ts(0.25) };
    const rows = stored([0, stranger, 2], ref);
    const fake = fakeClient(rows);

    const result = await writeBlockBackfill(TASK, {
      client: fake.client,
      transcriptPath: transcriptFile(),
      backupPath: backupFile(),
      now: () => QUIET_NOW,
    });

    expect(result.status).toBe('refused');
    expect(result.reason).toContain('refused block');
    expect(result.report?.refusedBlocks).toBe(1);
    expect(result.report?.refusedByRefusal['edges-apart']).toBe(1);
    expect(result.rowsInserted).toBe(0);
    expect(fake.state.writes).toBe(0);
    expect(existsSync(backupFile())).toBe(false);
    expect(fake.rowsOf(TASK).map((r) => r.content)).toEqual(rows.map((r) => r.content));
  });

  test('a store that is not the contiguous 0..n-1 is refused before any plan (a hole is --fill-gaps\' business)', async () => {
    const rows = stored([0, 1, 2, 3], plain).map((r) => (r.seq >= 2 ? { ...r, seq: r.seq + 1 } : r));
    const fake = fakeClient(rows);

    const result = await writeBlockBackfill(TASK, {
      client: fake.client,
      transcriptPath: transcriptFile(),
      backupPath: backupFile(),
      now: () => QUIET_NOW,
    });

    expect(result.status).toBe('refused');
    expect(result.reason).toContain('contiguous');
    expect(fake.state.writes).toBe(0);
    expect(existsSync(backupFile())).toBe(false);
  });

  test('no transcript on this seat, or no stored row at all: refused', async () => {
    const fake = fakeClient(stored([0, 1, 2, 3, 6, 7, 8, 9], plain));
    const noTranscript = await writeBlockBackfill(TASK, {
      client: fake.client,
      transcriptPath: null,
      backupPath: backupFile(),
      now: () => QUIET_NOW,
    });
    expect(noTranscript.status).toBe('refused');
    expect(noTranscript.reason).toContain('no transcript');

    const empty = fakeClient([]);
    const noRows = await writeBlockBackfill(TASK, {
      client: empty.client,
      transcriptPath: transcriptFile(),
      backupPath: backupFile(),
      now: () => QUIET_NOW,
    });
    expect(noRows.status).toBe('refused');
    expect(noRows.reason).toContain('no row');
    expect(empty.state.writes).toBe(0);
  });

  test('the store already holds every row of the transcript: nothing to do, no backup, no write', async () => {
    const fake = fakeClient(stored([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], plain));

    const result = await writeBlockBackfill(TASK, {
      client: fake.client,
      transcriptPath: transcriptFile(),
      backupPath: backupFile(),
      now: () => QUIET_NOW,
    });

    expect(result.status).toBe('nothing-to-do');
    expect(result.rowsInserted).toBe(0);
    expect(result.plannedBlocks).toBe(0);
    expect(result.backupPath).toBeNull();
    expect(fake.state.writes).toBe(0);
    expect(fake.state.commits).toBe(0);
    expect(existsSync(backupFile())).toBe(false);
  });
});

// ─── rollback ────────────────────────────────────────────────────────

describe('write-block-backfill — any doubt rolls back (#5616)', () => {
  test('an inserted row that does not read back as the transcript row: ROLLBACK, the store is restored', async () => {
    const rows = stored([0, 1, 2, 3, 6, 7, 8, 9], plain);
    const fake = fakeClient(rows, { corruptInsert: true });

    const result = await writeBlockBackfill(TASK, {
      client: fake.client,
      transcriptPath: transcriptFile(),
      backupPath: backupFile(),
      now: () => QUIET_NOW,
    });

    expect(result.status).toBe('error');
    expect(result.reason).toContain('did not verify');
    expect(fake.state.rollbacks).toBe(1);
    expect(fake.state.commits).toBe(0);
    // the backup was written beforehand: the rows it saved are the ones the store gets back
    expect(result.backupPath).toBe(backupFile());
    expect(result.rowsInserted).toBe(0);
    const restored = fake.rowsOf(TASK);
    expect(restored.map((r) => r.seq)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(restored.map((r) => r.content)).toEqual(rows.map((r) => r.content));
  });

  test('an INSERT that throws: ROLLBACK, the store is restored, the error is named', async () => {
    const rows = stored([0, 1, 2, 3, 6, 7, 8, 9], plain);
    const fake = fakeClient(rows, { failInsert: true });

    const result = await writeBlockBackfill(TASK, {
      client: fake.client,
      transcriptPath: transcriptFile(),
      backupPath: backupFile(),
      now: () => QUIET_NOW,
    });

    expect(result.status).toBe('error');
    expect(result.reason).toContain('simulated insert failure');
    expect(fake.state.rollbacks).toBe(1);
    expect(fake.state.commits).toBe(0);
    const restored = fake.rowsOf(TASK);
    expect(restored.map((r) => r.seq)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(restored.map((r) => r.content)).toEqual(rows.map((r) => r.content));
  });
});

// ─── what the store can hold ─────────────────────────────────────────

describe('write-block-backfill — the text written is storable (#3342/#5303)', () => {
  test('a NUL byte in a missing row is written as U+FFFD — PostgreSQL refuses NUL, and the row reads back', async () => {
    const { rows: ref } = await referenceRows([
      line(0), line(1), line(2, 2, 'has a \u0000 inside'), line(3), line(4),
    ]);
    const rows = stored([0, 1, 3, 4], ref);
    const fake = fakeClient(rows);

    const result = await writeBlockBackfill(TASK, {
      client: fake.client,
      transcriptPath: transcriptFile(),
      backupPath: backupFile(),
      now: () => QUIET_NOW,
    });

    expect(result.status).toBe('written');
    expect(result.rowsInserted).toBe(1);
    const after = fake.rowsOf(TASK);
    expect(after[2].content).not.toContain('\u0000');
    expect(after[2].content).toBe((ref[2].content ?? '').replace(/\u0000/g, '\uFFFD'));
  });
});
