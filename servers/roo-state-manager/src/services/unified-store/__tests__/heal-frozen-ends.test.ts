/**
 * #5266 — the heal of a frozen session.
 *
 * The store holds the first rows of a session and its header kept moving: the
 * end was never written. The heal finds the last row the store holds in the
 * transcript and writes what follows it, in file order, past the stored top.
 * Dry-run by default; bounded by `maxRowsPerSession`.
 *
 * Real transcript in a temp dir, in-memory writer.
 *
 * @module services/unified-store/__tests__/heal-frozen-ends.test
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { NullUnifiedStoreWriter, type MessageSeqGap, type UnifiedStoreMessageRange, type UnifiedStoreSeqRange, type UpsertMessagesOptions } from '../UnifiedStoreWriter.js';
import { fillSeqGaps, healFrozenSession, healFrozenSessions } from '../heal-frozen-ends.js';
import { ClaudeStorageDetector } from '../../../utils/claude-storage-detector.js';
import type { MessageRow } from '../types.js';

const BASE_MS = Date.UTC(2026, 0, 1, 0, 0, 0);
const ts = (i: number) => new Date(BASE_MS + i * 60_000).toISOString();
const HOURS = 3_600_000;

function line(i: number): string {
    const role = i % 2 === 0 ? 'user' : 'assistant';
    return JSON.stringify({ type: role, message: { role, content: `msg-${i}` }, timestamp: ts(i), uuid: `u-${i}` });
}

function storedRow(seq: number, i: number): MessageRow {
    const role = i % 2 === 0 ? 'user' : 'assistant';
    return { task_id: 'claude-proj--session', message_id: null, seq, role, content: `msg-${i}`, tool_calls: null, ts: ts(i) };
}

/** The writer the heal needs: an in-memory `messages` table with one header. */
class FakeWriter extends NullUnifiedStoreWriter {
    rows: MessageRow[] = [];
    headerLastTs: string | null = null;
    writes: MessageRow[][] = [];
    /** #5322: what each write DECLARED — `provenGapFill` only for an inner-hole fill. */
    declared: Array<UpsertMessagesOptions | undefined> = [];

    override async readMessageRanges(taskIds: string[]): Promise<UnifiedStoreMessageRange[]> {
        const seqs = this.rows.map(r => r.seq);
        const stamps = this.rows.map(r => r.ts).sort();
        return taskIds.map(task_id => ({
            task_id,
            rows: this.rows.length,
            max_seq: seqs.length ? Math.max(...seqs) : 0,
            min_seq: seqs.length ? Math.min(...seqs) : 0,
            first_msg_ts: stamps[0] ?? null,
            last_msg_ts: stamps[stamps.length - 1] ?? null,
            header_last_ts: this.headerLastTs,
            header_msg_count: null,
        }));
    }

    override async readMessageTail(_taskId: string, limit: number): Promise<MessageRow[]> {
        return this.rows.slice(-limit);
    }

    /** The stored rows of a task at these instants, at or below `maxSeq` — anywhere in the task. */
    override async readMessagesAt(taskId: string, stamps: string[], maxSeq: number): Promise<MessageRow[]> {
        const instants = new Set(stamps.map(stamp => Date.parse(stamp)));
        return this.rows.filter(row =>
            row.task_id === taskId && row.seq <= maxSeq && instants.has(Date.parse(row.ts)));
    }

    /** What the store holds of a task inside a seq range (#5266 review): the heal reads its plan back here. */
    override async readMessageSeqRange(taskId: string, fromSeq: number, toSeq: number): Promise<UnifiedStoreSeqRange> {
        const rows = this.rows
            .filter(row => row.task_id === taskId && row.seq >= fromSeq && row.seq <= toSeq)
            .sort((a, b) => a.seq - b.seq);
        return { rows: rows.length, first: rows[0] ?? null, last: rows[rows.length - 1] ?? null };
    }

    /** #5303: the INNER holes between stored seqs — the ends are not holes. */
    override async readMessageSeqGaps(taskId: string): Promise<MessageSeqGap[]> {
        const seqs = this.rows
            .filter(row => row.task_id === taskId)
            .map(row => row.seq)
            .sort((a, b) => a - b);
        const gaps: MessageSeqGap[] = [];
        for (let at = 1; at < seqs.length; at++) {
            if (seqs[at] > seqs[at - 1] + 1) gaps.push({ from: seqs[at - 1] + 1, to: seqs[at] - 1 });
        }
        return gaps;
    }

    override async upsertMessages(rows: MessageRow[], options?: UpsertMessagesOptions): Promise<void> {
        this.writes.push(rows);
        this.declared.push(options);
        this.rows.push(...rows);
    }
}

/**
 * A writer whose `upsertMessages` RESOLVES without writing — what the real
 * writer does when `withRetry` swallows a failure: the caller sees a resolved
 * promise and no row was written.
 */
class SilentWriter extends FakeWriter {
    override async upsertMessages(rows: MessageRow[]): Promise<void> {
        this.writes.push(rows);
        // Nothing lands in the store.
    }
}

/**
 * The heal's write lands nothing, and ANOTHER writer appends as many rows of
 * its own to the same task between the two reads (a refresh of the same
 * session). The task's row count grows by the plan's size — by none of the
 * plan's rows.
 */
class RacingWriter extends FakeWriter {
    override async upsertMessages(rows: MessageRow[]): Promise<void> {
        this.writes.push(rows);
        this.rows.push(...rows.map(row => ({ ...row, seq: 10_000 + row.seq, content: `another writer's row ${row.seq}` })));
    }
}

/**
 * Another writer took the planned seqs FIRST with rows of its own: the heal's
 * INSERT then conflicts (`ON CONFLICT (task_id, seq) DO NOTHING`) and lands
 * nothing, while the planned seq range is full.
 */
class SquattingWriter extends FakeWriter {
    override async upsertMessages(rows: MessageRow[]): Promise<void> {
        this.writes.push(rows);
        this.rows.push(...rows.map(row => ({ ...row, content: `written by someone else at seq ${row.seq}` })));
    }
}

/**
 * The real writer's boundary: a NUL byte becomes U+FFFD on the way in (#3342),
 * and the UTF-8 encoding of the bind writes a lone UTF-16 surrogate as U+FFFD
 * too (#5303).
 */
class SanitizingWriter extends FakeWriter {
    override async upsertMessages(rows: MessageRow[]): Promise<void> {
        this.writes.push(rows);
        this.rows.push(...rows.map(row =>
            row.content ? { ...row, content: Buffer.from(row.content, 'utf8').toString('utf8').replace(/\x00/g, '\uFFFD') } : row));
    }
}

describe('heal-frozen-ends — #5266', () => {
    let tempDir: string;
    let filePath: string;

    beforeEach(async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'heal-5266-'));
        filePath = path.join(tempDir, 'session.jsonl');
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    });

    async function transcript(count: number): Promise<string> {
        await fs.writeFile(filePath, Array.from({ length: count }, (_, i) => line(i)).join('\n') + '\n', 'utf-8');
        return filePath;
    }

  test('writes the end the store never received, past the stored top', async () => {
    await transcript(20);
    const writer = new FakeWriter();
    writer.rows = Array.from({ length: 10 }, (_, i) => storedRow(i, i));
    writer.headerLastTs = ts(19);

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true });

    expect(report.status).toBe('healed');
    expect(report.rowsBefore).toBe(10);
    expect(report.rowsAfter).toBe(20);
    expect(report.rowsPlanned).toBe(10);
    expect(report.displacedRows).toBe(0);
    expect(report.lagHours).toBeGreaterThan(0);
    // The rows are numbered from the stored top and keep the file order.
    expect(writer.rows.slice(10).map(r => [r.seq, r.content])).toEqual(
      Array.from({ length: 10 }, (_, k) => [10 + k, `msg-${10 + k}`])
    );
  });

  test('dry-run is the default: it plans and writes nothing', async () => {
    await transcript(20);
    const writer = new FakeWriter();
    writer.rows = Array.from({ length: 10 }, (_, i) => storedRow(i, i));
    writer.headerLastTs = ts(19);

    const report = await healFrozenSession('claude-proj--session', filePath, writer);

    expect(writer.writes).toHaveLength(0);
    expect(writer.rows).toHaveLength(10);
    expect(report.rowsPlanned).toBe(10);
    expect(report.status).toBe('healed');
    expect(report.rowsAfter).toBeUndefined();
  });

  test('bounded: no more than maxRowsPerSession rows are written, and the run says so', async () => {
    await transcript(20);
    const writer = new FakeWriter();
    writer.rows = Array.from({ length: 10 }, (_, i) => storedRow(i, i));
    writer.headerLastTs = ts(19);

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true, maxRowsPerSession: 4 });

    expect(report.status).toBe('partial');
    expect(writer.rows).toHaveLength(14);
    expect(report.rowsPlanned).toBe(4);
    // Re-running continues from the new top.
    const again = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true });
    expect(again.status).toBe('healed');
    expect(writer.rows).toHaveLength(20);
  });

  test('a row the store already holds is not written a second time', async () => {
    // A store written before the fix numbers its rows by timestamp: 'msg-2'
    // (seq 1) sits after the stored top 'msg-1' (seq 2) in the file order.
    await transcript(5);
    const writer = new FakeWriter();
    writer.rows = [storedRow(0, 0), storedRow(1, 2), storedRow(2, 1)];
    writer.headerLastTs = ts(4);

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true });

    expect(report.status).toBe('healed');
    expect(writer.rows.slice(3).map(r => [r.seq, r.content])).toEqual([[3, 'msg-3'], [4, 'msg-4']]);
  });

  /**
   * Review 6293006311 — the heal's tail is 256 rows. A store written before the
   * fix ranks its rows by timestamp: a compaction entry with an OLD timestamp
   * sits deep under the top (seq 11 of 301), past the tail, while in the file
   * it comes AFTER the stored top. It must not be planned a second time.
   */
  test('a late row stored deeper than the tail is not written a second time', async () => {
    const late = JSON.stringify({
      type: 'user', message: { role: 'user', content: 'late' },
      timestamp: new Date(BASE_MS + 10 * 60_000 + 30_000).toISOString(), uuid: 'u-late',
    });
    // File order: msg-0..msg-299, 'late' (timestamp between msg-10 and msg-11), msg-300..msg-309.
    const lines = [
      ...Array.from({ length: 300 }, (_, i) => line(i)),
      late,
      ...Array.from({ length: 10 }, (_, k) => line(300 + k)),
    ];
    await fs.writeFile(filePath, lines.join('\n') + '\n', 'utf-8');
    const writer = new FakeWriter();
    // The store, ranked by timestamp: msg-0..msg-10, 'late', msg-11..msg-299 — seq 0..300.
    const lateRow: MessageRow = {
      task_id: 'claude-proj--session', message_id: null, seq: 11, role: 'user', content: 'late',
      tool_calls: null, ts: new Date(BASE_MS + 10 * 60_000 + 30_000).toISOString(),
    };
    writer.rows = [
      ...Array.from({ length: 11 }, (_, i) => storedRow(i, i)),
      lateRow,
      ...Array.from({ length: 289 }, (_, k) => storedRow(12 + k, 11 + k)),
    ];
    writer.headerLastTs = ts(309);
    expect(writer.rows.slice(-256).some(r => r.content === 'late')).toBe(false);

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true });

    expect(report.status).toBe('healed');
    expect(report.rowsPlanned).toBe(10);
    expect(writer.rows.filter(r => r.content === 'late')).toHaveLength(1);
    expect(writer.rows.slice(301).map(r => [r.seq, r.content])).toEqual(
      Array.from({ length: 10 }, (_, k) => [301 + k, `msg-${300 + k}`])
    );
  });

  /**
   * Review of e75ac25a (po-2026) — identical rows are legitimate: the deep
   * lookup tested EXISTENCE, so one stored copy hid every row that looks like
   * it. Two distinct 'late' entries (same role, instant and content) follow the
   * anchor; the store holds one of them, deep under the tail. One copy is
   * missing, and it is planned: 11 rows, two 'late' in the store.
   */
  test('a stored copy stands for ONE row: the second identical late row is planned', async () => {
    const lateAt = new Date(BASE_MS + 10 * 60_000 + 30_000).toISOString();
    const lateLine = (uuid: string) => JSON.stringify({
      type: 'user', message: { role: 'user', content: 'late' }, timestamp: lateAt, uuid,
    });
    const lines = [
      ...Array.from({ length: 300 }, (_, i) => line(i)),
      lateLine('u-late-1'),
      lateLine('u-late-2'),
      ...Array.from({ length: 10 }, (_, k) => line(300 + k)),
    ];
    await fs.writeFile(filePath, lines.join('\n') + '\n', 'utf-8');
    const writer = new FakeWriter();
    const lateRow: MessageRow = {
      task_id: 'claude-proj--session', message_id: null, seq: 11, role: 'user', content: 'late',
      tool_calls: null, ts: lateAt,
    };
    writer.rows = [
      ...Array.from({ length: 11 }, (_, i) => storedRow(i, i)),
      lateRow,
      ...Array.from({ length: 289 }, (_, k) => storedRow(12 + k, 11 + k)),
    ];
    writer.headerLastTs = ts(309);

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true });

    expect(report.status).toBe('healed');
    expect(report.rowsPlanned).toBe(11);
    expect(writer.rows.filter(r => r.content === 'late')).toHaveLength(2);
    expect(writer.rows.slice(301).map(r => [r.seq, r.content])).toEqual([
      [301, 'late'],
      ...Array.from({ length: 10 }, (_, k) => [302 + k, `msg-${300 + k}`]),
    ]);
  });

  /**
   * The other side of the same count: a stored copy that already stands for a
   * row BEFORE the anchor does not also stand for an identical row after it.
   * The store holds one 'same' (seq 1), the transcript two — one on each side
   * of the anchor 'msg-2'. The one past the anchor is missing.
   */
  test('a stored copy accounted for before the anchor does not hide an identical row after it', async () => {
    const same = (uuid: string) => JSON.stringify({
      type: 'assistant', message: { role: 'assistant', content: 'same' }, timestamp: ts(1), uuid,
    });
    await fs.writeFile(filePath, [line(0), same('u-same-1'), line(2), same('u-same-2'), line(4)].join('\n') + '\n', 'utf-8');
    const writer = new FakeWriter();
    writer.rows = [
      storedRow(0, 0),
      { task_id: 'claude-proj--session', message_id: null, seq: 1, role: 'assistant', content: 'same', tool_calls: null, ts: ts(1) },
      storedRow(2, 2),
    ];
    writer.headerLastTs = ts(4);

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true });

    expect(report.status).toBe('healed');
    expect(report.rowsPlanned).toBe(2);
    expect(writer.rows.slice(3).map(r => [r.seq, r.content])).toEqual([[3, 'same'], [4, 'msg-4']]);
  });

  /**
   * Review of 1869b868 (po-2026) — the role is part of a row's identity. A user
   * row and an assistant row share an instant and a content past the anchor;
   * the store holds the user one (ranked by its instant under the top). The
   * assistant row comes first in the file: its stored "copy" is not one.
   */
  test('a stored copy of another role does not stand for a row', async () => {
    const same = (role: 'user' | 'assistant', uuid: string) => JSON.stringify({
      type: role, message: { role, content: 'same' }, timestamp: ts(1), uuid,
    });
    await fs.writeFile(filePath, [line(0), line(1), line(2), same('assistant', 'u-a'), same('user', 'u-u'), line(4)].join('\n') + '\n', 'utf-8');
    const writer = new FakeWriter();
    writer.rows = [
      storedRow(0, 0),
      { task_id: 'claude-proj--session', message_id: null, seq: 1, role: 'user', content: 'same', tool_calls: null, ts: ts(1) },
      storedRow(2, 1),
      storedRow(3, 2),
    ];
    writer.headerLastTs = ts(4);

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true });

    expect(report.status).toBe('healed');
    expect(report.rowsPlanned).toBe(2);
    expect(writer.rows.slice(4).map(r => [r.seq, r.role, r.content])).toEqual([[4, 'assistant', 'same'], [5, 'user', 'msg-4']]);
  });

  /**
   * Review of 1869b868 (po-2026) — the rows up to the anchor are counted over
   * the whole stream. Chunks of 2 put the pre-anchor copy in the first chunk
   * and the anchor with the identical row past it in the second: a count
   * restarted per chunk would let the stored copy stand for that row too.
   */
  test('the copies before the anchor are counted across chunks', async () => {
    const same = (uuid: string) => JSON.stringify({
      type: 'assistant', message: { role: 'assistant', content: 'same' }, timestamp: ts(1), uuid,
    });
    await fs.writeFile(filePath, [line(0), same('u-same-1'), line(2), same('u-same-2'), line(4)].join('\n') + '\n', 'utf-8');
    const writer = new FakeWriter();
    writer.rows = [
      storedRow(0, 0),
      { task_id: 'claude-proj--session', message_id: null, seq: 1, role: 'assistant', content: 'same', tool_calls: null, ts: ts(1) },
      storedRow(2, 2),
    ];
    writer.headerLastTs = ts(4);

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true, chunkRows: 2 });

    expect(report.status).toBe('healed');
    expect(report.rowsPlanned).toBe(2);
    expect(writer.rows.slice(3).map(r => [r.seq, r.content])).toEqual([[3, 'same'], [4, 'msg-4']]);
  });

  /**
   * Review of 1869b868 (po-2026) — the stored copies are looked up among the
   * rows stored BEFORE the run. Two identical rows past the anchor, both
   * missing, in different chunks: the run writes the first one before it
   * reaches the second, and its own write is no proof that the second is held.
   */
  test("the run's own writes do not stand for a later identical row", async () => {
    const dup = (uuid: string) => JSON.stringify({
      type: 'assistant', message: { role: 'assistant', content: 'dup' }, timestamp: ts(3), uuid,
    });
    await fs.writeFile(filePath, [line(0), line(1), line(2), dup('u-dup-1'), dup('u-dup-2'), line(5)].join('\n') + '\n', 'utf-8');
    const writer = new FakeWriter();
    writer.rows = Array.from({ length: 3 }, (_, i) => storedRow(i, i));
    writer.headerLastTs = ts(5);

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true, chunkRows: 1 });

    expect(report.status).toBe('healed');
    expect(report.rowsPlanned).toBe(3);
    expect(writer.rows.slice(3).map(r => [r.seq, r.content])).toEqual([[3, 'dup'], [4, 'dup'], [5, 'msg-5']]);
  });

  test('a row carrying NUL is recognized as its stored copy (U+FFFD) and not planned again', async () => {
    const lines = Array.from({ length: 5 }, (_, i) => line(i));
    lines[2] = JSON.stringify({ type: 'user', message: { role: 'user', content: 'x\x00y' }, timestamp: ts(2), uuid: 'u-2' });
    await fs.writeFile(filePath, lines.join('\n') + '\n', 'utf-8');
    const writer = new FakeWriter();
    // The stored copy of line 2 carries U+FFFD where the transcript has NUL
    // (#3342), and sits under the stored top 'msg-1'.
    writer.rows = [storedRow(0, 0), { ...storedRow(1, 2), content: 'x\uFFFDy' }, storedRow(2, 1)];
    writer.headerLastTs = ts(4);

    const report = await healFrozenSession('claude-proj--session', filePath, writer);

    expect(report.status).toBe('healed');
    expect(report.rowsPlanned).toBe(2);
  });

  test('the lines the reader sets aside are reported and do not make the run partial', async () => {
    const lines = Array.from({ length: 6 }, (_, i) => line(i));
    // Session metadata without a timestamp (the kind measured by the million on
    // ai-01), and one line that does not parse.
    lines.splice(3, 0, JSON.stringify({ type: 'last-prompt', lastPrompt: 'x' }), '{"type": "user", "message": ');
    await fs.writeFile(filePath, lines.join('\n') + '\n', 'utf-8');
    const writer = new FakeWriter();
    writer.rows = Array.from({ length: 3 }, (_, i) => storedRow(i, i));
    writer.headerLastTs = ts(5);

    const report = await healFrozenSession('claude-proj--session', filePath, writer);

    expect(report.skippedLines).toBe(2);
    expect(report.status).toBe('healed');
    expect(report.rowsPlanned).toBe(3);
  });

  test('a task the store holds no header for is `not-in-store`, not `no-transcript`', async () => {
    await transcript(3);
    const writer = new FakeWriter();
    vi.spyOn(writer, 'readMessageRanges').mockResolvedValue([]);

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true });

    expect(report.status).toBe('not-in-store');
    expect(writer.writes).toHaveLength(0);
  });

  test('the anchor is matched on ts and role alone when the stored content was cut differently', async () => {
    await transcript(12);
    const writer = new FakeWriter();
    writer.rows = Array.from({ length: 6 }, (_, i) => storedRow(i, i));
    writer.rows[5] = { ...storedRow(5, 5), content: 'msg-5…(cut differently)' };
    writer.headerLastTs = ts(11);

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true });

    expect(report.status).toBe('healed');
    expect(writer.rows.slice(6).map(r => r.content)).toEqual(['msg-6', 'msg-7', 'msg-8', 'msg-9', 'msg-10', 'msg-11']);
  });

  test('a session whose end the store already holds is reported, not rewritten', async () => {
    await transcript(10);
    const writer = new FakeWriter();
    writer.rows = Array.from({ length: 10 }, (_, i) => storedRow(i, i));
    writer.headerLastTs = ts(11);

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true });

    expect(report.status).toBe('already-complete');
    expect(writer.writes).toHaveLength(0);
  });

  test('a stored top the transcript does not hold is reported — nothing is written blind', async () => {
    await transcript(10);
    const writer = new FakeWriter();
    writer.rows = Array.from({ length: 10 }, (_, i) => storedRow(i, i));
    writer.rows[9] = storedRow(9, 999);
    writer.headerLastTs = ts(11);

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true });

    expect(report.status).toBe('no-anchor');
    expect(writer.writes).toHaveLength(0);
  });

  test('a session without a stored row is written from the transcript, from seq 0', async () => {
    await transcript(6);
    const writer = new FakeWriter();
    writer.headerLastTs = ts(5);

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true });

    expect(report.status).toBe('healed');
    expect(writer.rows.map(r => r.seq)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  test('no transcript on this seat: reported, nothing written', async () => {
    const writer = new FakeWriter();
    writer.rows = Array.from({ length: 3 }, (_, i) => storedRow(i, i));
    writer.headerLastTs = new Date(BASE_MS + 48 * HOURS).toISOString();

    const report = await healFrozenSession('claude-proj--session', null, writer, { apply: true });

    expect(report.status).toBe('no-transcript');
    expect(writer.writes).toHaveLength(0);
  });

  test('a store that does not answer is an error, never "nothing to heal"', async () => {
    const writer = new FakeWriter();
    vi.spyOn(writer, 'readMessageRanges').mockRejectedValue(new Error('connection refused'));

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true });

    expect(report.status).toBe('error');
    expect(report.error).toContain('connection refused');
  });

  test('a write that lands nothing is NOT "healed" — the store is the witness', async () => {
    await transcript(20);
    const writer = new SilentWriter();
    writer.rows = Array.from({ length: 10 }, (_, i) => storedRow(i, i));
    writer.headerLastTs = ts(19);

    // The write resolves (as `withRetry` does when it swallows a failure) but
    // no row reached the store: the session is still frozen.
    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true });

    expect(report.status).toBe('write-failed');
    expect(report.status).not.toBe('healed');
    expect(writer.rows).toHaveLength(10);
    expect(report.rowsBefore).toBe(10);
    expect(report.rowsAfter).toBe(10);
    expect(report.rowsPlanned).toBe(10);
    expect(report.error).toContain('none of the 10 planned rows reached it');
  });

  test('a dry-run keeps describing the PLAN — the status does not depend on a write', async () => {
    await transcript(20);
    const writer = new SilentWriter();
    writer.rows = Array.from({ length: 10 }, (_, i) => storedRow(i, i));
    writer.headerLastTs = ts(19);

    // Dry-run: nothing is written, and the status still describes the plan.
    const report = await healFrozenSession('claude-proj--session', filePath, writer);

    expect(report.status).toBe('healed');
    expect(report.rowsPlanned).toBe(10);
    expect(report.rowsAfter).toBeUndefined();
    expect(writer.writes).toHaveLength(0);
  });

  // ─── #5645 / ms#2249: the anchor is the n-th copy, by the STORED copy count ───

  /** A transcript line carrying the stored top's identity (msg-19: ts(19), assistant). */
  function twinOfTop(uuid: string): string {
    return JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'msg-19' }, timestamp: ts(19), uuid });
  }

  /**
   * The sessions of #5645, in small. The transcript holds msg-0..msg-19, then
   * `transcriptTwins` copies of msg-19's identity (a compaction replayed the
   * entry), then msg-20..msg-39. The store holds msg-0..msg-19 and
   * `storedTwins` copies of msg-19 after it — its top is one of the copies.
   * The store can hold more or fewer copies than the transcript carries: only
   * the STORED count picks the anchor among the transcript's matches.
   */
  async function twinnedTop(transcriptTwins: number, storedTwins: number): Promise<FakeWriter> {
    const lines = [
      ...Array.from({ length: 20 }, (_, i) => line(i)),
      ...Array.from({ length: transcriptTwins }, (_, k) => twinOfTop(`twin-${k}`)),
      ...Array.from({ length: 20 }, (_, i) => line(20 + i)),
    ];
    await fs.writeFile(filePath, lines.join('\n') + '\n', 'utf-8');
    const writer = new FakeWriter();
    writer.rows = [
      ...Array.from({ length: 20 }, (_, i) => storedRow(i, i)),
      ...Array.from({ length: storedTwins }, (_, k) => ({ ...storedRow(19, 19), seq: 20 + k })),
    ];
    writer.headerLastTs = ts(39);
    return writer;
  }

  test('#5645 (a) two stored copies, two matches: the anchor is the SECOND — healed, displaced=0', async () => {
    // Chunks of 8 put the two copies (lines 19 and 20) in different chunks.
    const writer = await twinnedTop(1, 1);

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true, chunkRows: 8 });

    expect(report.status).toBe('healed');
    expect(report.rowsPlanned).toBe(20);
    expect(report.displacedRows).toBe(0);
    expect(report.spareCopyRows).toBe(0);
    // Lines 21..40 at seqs 21..40, and no third copy of the top.
    expect(writer.rows).toHaveLength(41);
    expect(writer.rows.filter(row => row.content === 'msg-19')).toHaveLength(2);
    expect(writer.rows.slice(21).map(row => [row.seq, row.content])).toEqual(
      Array.from({ length: 20 }, (_, k) => [21 + k, `msg-${20 + k}`])
    );
  });

  test('#5645 (b) ONE stored copy, two matches: the anchor is the FIRST — the second twin is written once', async () => {
    // The store stopped at the top (seq 19, line 19). The twin at line 20 was
    // never stored: a missing twin is not a duplicate — it is written, once,
    // with the rows that follow it.
    const writer = await twinnedTop(1, 0);

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true, chunkRows: 8 });

    expect(report.status).toBe('healed');
    expect(report.rowsPlanned).toBe(21);
    expect(report.displacedRows).toBe(0);
    expect(report.spareCopyRows).toBe(0);
    expect(writer.rows).toHaveLength(41);
    expect(writer.rows.filter(row => row.content === 'msg-19')).toHaveLength(2);
    expect(writer.rows.slice(20).map(row => [row.seq, row.content])).toEqual([
      [20, 'msg-19'],
      ...Array.from({ length: 20 }, (_, k) => [21 + k, `msg-${20 + k}`]),
    ]);
  });

  test('#5645 (c) THREE stored copies, two matches: fewer matches than copies — ambiguous, nothing written', async () => {
    // The store holds a copy of the top the transcript does not carry: the
    // boundary is not proven, and taking the last match would skip its rows.
    const writer = await twinnedTop(1, 2);

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true, chunkRows: 8 });

    expect(report.status).toBe('ambiguous-anchor');
    expect(report.error).toContain('carried by 2 rows');
    expect(report.error).toContain('3 copies');
    expect(report.rowsPlanned).toBe(0);
    expect(writer.writes).toHaveLength(0);
    expect(writer.rows).toHaveLength(22);
  });

  test('#5645 — more matches than stored copies: the anchor is the match the stored rows under the top precede, and msg-299 is written once', async () => {
    // The scenario review 6272330245 (H1) refused, same input, and the limit
    // the reviewer kept from it (review 6470945603, coordinator 23/12): 300
    // rows are stored — ONE copy of the top among them, at seq 299 — and the
    // transcript repeats the top's exact identity EARLY (line 10). With one
    // stored copy the anchor is the match the rows stored UNDER the top
    // (seqs 44..298, the tail's 255 rows) precede in the transcript: line 299
    // and only line 299 — line 10 is not preceded by them. The early twin is
    // past the anchor, the stored rows that follow it are already stored, and
    // the store's top is never written a second time.
    const lines = Array.from({ length: 320 }, (_, i) => line(i));
    lines[10] = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'msg-299' }, timestamp: ts(299), uuid: 'u-10' });
    await fs.writeFile(filePath, lines.join('\n') + '\n', 'utf-8');
    const writer = new FakeWriter();
    writer.rows = Array.from({ length: 300 }, (_, i) => storedRow(i, i));
    writer.headerLastTs = ts(319);

    // Small chunks, so the two copies sit in different ones: the fit is made
    // over the whole stream, across chunks, not inside one chunk.
    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true, chunkRows: 50 });

    expect(report.status).toBe('healed');
    expect(report.rowsPlanned).toBe(20);
    expect(report.spareCopyRows).toBe(0);
    expect(report.displacedRows).toBe(0);
    expect(writer.rows).toHaveLength(320);
    expect(writer.rows.filter(row => row.content === 'msg-299')).toHaveLength(1);
    expect(writer.rows.filter(row => row.content === 'msg-150')).toHaveLength(1);
    expect(writer.rows.slice(300).map(row => [row.seq, row.content])).toEqual(
      Array.from({ length: 20 }, (_, k) => [300 + k, `msg-${300 + k}`])
    );
  });

  test('#5645 — ONE stored copy, several matches, none preceded by the rows under the top: ambiguous, nothing written', async () => {
    // The store stopped at seq 19 (msg-19) and holds msg-0..msg-18 under it.
    // The transcript carries msg-19 twice, but neither match is preceded by
    // those rows: the first has nothing before it, the second has the twin and
    // msg-1..msg-18. Neither is the boundary, so nothing is written.
    const writer = new FakeWriter();
    writer.rows = Array.from({ length: 20 }, (_, i) => storedRow(i, i));
    writer.headerLastTs = ts(29);
    const lines = [
      twinOfTop('early'),
      ...Array.from({ length: 19 }, (_, i) => line(1 + i)),
      ...Array.from({ length: 10 }, (_, i) => line(20 + i)),
    ];
    await fs.writeFile(filePath, lines.join('\n') + '\n', 'utf-8');

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true, chunkRows: 8 });

    expect(report.status).toBe('ambiguous-anchor');
    expect(report.error).toContain('carried by 2 rows');
    expect(report.error).toContain('1 copy of it');
    expect(report.error).toContain('no match is preceded by the rows the store holds under its top');
    expect(report.rowsPlanned).toBe(0);
    expect(writer.writes).toHaveLength(0);
    expect(writer.rows).toHaveLength(20);
  });

  test('#5645 — ONE stored copy, two matches, both preceded by the rows under the top: ambiguous, nothing written', async () => {
    // A periodic transcript: msg-0, msg-1, msg-2 twice. The store holds one
    // copy of the top (msg-2, seq 2) under msg-0, msg-1. Both matches are
    // preceded by that pair — the fit cannot tell them apart, so none is taken.
    const writer = new FakeWriter();
    writer.rows = [storedRow(0, 0), storedRow(1, 1), storedRow(2, 2)];
    writer.headerLastTs = ts(4);
    const row = (i: number, uuid: string) => JSON.stringify({
      type: i % 2 === 0 ? 'user' : 'assistant',
      message: { role: i % 2 === 0 ? 'user' : 'assistant', content: `msg-${i}` },
      timestamp: ts(i),
      uuid,
    });
    const lines = [row(0, 'a-0'), row(1, 'a-1'), row(2, 'a-2'), row(0, 'b-0'), row(1, 'b-1'), row(2, 'b-2'), row(3, 'c-3'), row(4, 'c-4')];
    await fs.writeFile(filePath, lines.join('\n') + '\n', 'utf-8');

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true, chunkRows: 2 });

    expect(report.status).toBe('ambiguous-anchor');
    expect(report.error).toContain('carried by 2 rows');
    expect(report.error).toContain('2 matches are preceded by the rows the store holds under its top');
    expect(report.rowsPlanned).toBe(0);
    expect(writer.writes).toHaveLength(0);
    expect(writer.rows).toHaveLength(3);
  });

  test('#5645 — ONE stored copy and ONE row under the top: the match that row precedes is the anchor — healed', async () => {
    // The boundary of the fit window: the store holds msg-18, then the top
    // (msg-19). The transcript carries the top twice: line 0 has nothing
    // before it, line 2 is preceded by msg-18 — the one row stored under the
    // top. The window of one key must still be filled and read.
    const writer = new FakeWriter();
    writer.rows = [storedRow(18, 18), storedRow(19, 19)];
    writer.headerLastTs = ts(21);
    const lines = [twinOfTop('early'), line(18), line(19), line(20), line(21)];
    await fs.writeFile(filePath, lines.join('\n') + '\n', 'utf-8');

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true, chunkRows: 2 });

    expect(report.status).toBe('healed');
    expect(report.rowsPlanned).toBe(2);
    expect(report.displacedRows).toBe(0);
    expect(writer.rows).toHaveLength(4);
    expect(writer.rows.slice(2).map(row => [row.seq, row.content])).toEqual([
      [20, 'msg-20'],
      [21, 'msg-21'],
    ]);
  });

  test('#5645 — ONE stored copy with nothing stored under the top: no match can be told apart — ambiguous', async () => {
    // The store holds the top alone (seq 19): there is no row under it to
    // compare the transcript against, and the transcript carries it twice.
    const writer = new FakeWriter();
    writer.rows = [storedRow(19, 19)];
    writer.headerLastTs = ts(21);
    const lines = [twinOfTop('a'), twinOfTop('b'), line(20), line(21)];
    await fs.writeFile(filePath, lines.join('\n') + '\n', 'utf-8');

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true, chunkRows: 2 });

    expect(report.status).toBe('ambiguous-anchor');
    expect(report.error).toContain('the store holds no row under its top');
    expect(report.rowsPlanned).toBe(0);
    expect(writer.writes).toHaveLength(0);
    expect(writer.rows).toHaveLength(1);
  });

  test('#5645 — ONE exact match stays the anchor whatever the store holds, and costs no round trip (the writer\'s order)', async () => {
    // The store holds the top's identity twice (seqs 19, 20) and the transcript
    // carries it once (line 19). The writer settles a single strong match
    // before it ever counts (`strong.length === 1`), so does the heal: the
    // anchor is that match, and the stored copies are not read.
    const lines = Array.from({ length: 40 }, (_, i) => line(i));
    await fs.writeFile(filePath, lines.join('\n') + '\n', 'utf-8');
    const writer = new FakeWriter();
    writer.rows = [
      ...Array.from({ length: 20 }, (_, i) => storedRow(i, i)),
      { ...storedRow(19, 19), seq: 20 },
    ];
    writer.headerLastTs = ts(39);
    const readAt = vi.spyOn(writer, 'readMessagesAt');

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true, chunkRows: 8 });

    expect(report.status).toBe('healed');
    expect(report.rowsPlanned).toBe(20);
    expect(writer.rows.slice(21).map(row => [row.seq, row.content])).toEqual(
      Array.from({ length: 20 }, (_, k) => [21 + k, `msg-${20 + k}`])
    );
    // Pass 2 reads the stored copies of its candidates by instant: nothing
    // among them shares the top's instant.
    expect(readAt.mock.calls.every(call => !call[1].includes(ts(19)))).toBe(true);
  });

  test('#5645 — several matches and NO stored copy at the top\'s instant: no n to anchor on — ambiguous, nothing written', async () => {
    // The store's two reads disagree: its tail holds the top (msg-19), its
    // instant lookup holds no copy of it. There is no n — the first match and
    // the last are both guesses.
    const writer = await twinnedTop(1, 1);
    const readAt = writer.readMessagesAt.bind(writer);
    vi.spyOn(writer, 'readMessagesAt').mockImplementation(async (taskId: string, stamps: string[], maxSeq: number) =>
      (await readAt(taskId, stamps, maxSeq)).filter(row => row.content !== 'msg-19'));

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true, chunkRows: 8 });

    expect(report.status).toBe('ambiguous-anchor');
    expect(report.error).toContain('carried by 2 rows');
    expect(report.error).toContain('0 copies');
    expect(report.rowsPlanned).toBe(0);
    expect(writer.writes).toHaveLength(0);
    expect(writer.rows).toHaveLength(21);
  });

  // ─── #5266 (coordinator, 22/12): the n-th match is TAKEN only when proven against the store ───

  test('#5266 — a copy replayed further on: the n-th match is not the boundary — ambiguous, nothing written', async () => {
    // The store holds two copies of the top (seqs 19, 20), side by side. In
    // the transcript the second copy sits four rows later, and the rows
    // between were never stored under the top. The 2nd match would skip them;
    // the 1st would write the replay a third time. Neither is the boundary.
    const lines = [
      ...Array.from({ length: 20 }, (_, i) => line(i)),
      line(20), line(21), line(22),
      twinOfTop('replay'),
      line(23),
    ];
    await fs.writeFile(filePath, lines.join('\n') + '\n', 'utf-8');
    const writer = new FakeWriter();
    writer.rows = [
      ...Array.from({ length: 20 }, (_, i) => storedRow(i, i)),
      { ...storedRow(19, 19), seq: 20 },
    ];
    writer.headerLastTs = ts(23);

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true, chunkRows: 8 });

    expect(report.status).toBe('ambiguous-anchor');
    expect(report.error).toContain('carried by 2 rows');
    expect(report.error).toContain('2 copies');
    expect(report.error).toContain('cannot be proven to be the rows the store holds under its top');
    expect(report.rowsPlanned).toBe(0);
    expect(writer.writes).toHaveLength(0);
    expect(writer.rows).toHaveLength(21);
  });

  test('#5266 — copies not adjacent, the rows between stored under the top: proven against the tail — healed', async () => {
    // Same shape, but the store holds the two rows that sit between the
    // copies: its last five rows ARE the transcript's rows from the first
    // copy to the third. The 3rd match is the boundary, and only what the
    // store never received is written.
    const lines = [
      ...Array.from({ length: 20 }, (_, i) => line(i)),
      twinOfTop('twin-a'),
      line(20), line(21),
      twinOfTop('twin-b'),
      line(22), line(23),
    ];
    await fs.writeFile(filePath, lines.join('\n') + '\n', 'utf-8');
    const writer = new FakeWriter();
    writer.rows = [
      ...Array.from({ length: 20 }, (_, i) => storedRow(i, i)),
      { ...storedRow(19, 19), seq: 20 },
      storedRow(21, 20),
      storedRow(22, 21),
      { ...storedRow(19, 19), seq: 23 },
    ];
    writer.headerLastTs = ts(23);

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true, chunkRows: 8 });

    expect(report.status).toBe('healed');
    expect(report.rowsPlanned).toBe(2);
    expect(report.displacedRows).toBe(0);
    expect(report.spareCopyRows).toBe(0);
    expect(writer.rows).toHaveLength(26);
    expect(writer.rows.filter(row => row.content === 'msg-19')).toHaveLength(3);
    expect(writer.rows.slice(24).map(row => [row.seq, row.content])).toEqual([
      [24, 'msg-22'],
      [25, 'msg-23'],
    ]);
  });

  test('#5266 — contiguous copies in the transcript that the store does not hold side by side: adjacency alone is no proof — ambiguous', async () => {
    // Three copies in a row in the transcript; the store kept the third
    // further down, past two rows. The first three matches are adjacent, yet
    // the 3rd is not where the store stopped: adjacency is not the proof, the
    // stored rows are.
    const lines = [
      ...Array.from({ length: 20 }, (_, i) => line(i)),
      twinOfTop('twin-a'),
      twinOfTop('twin-b'),
      line(20), line(21), line(22), line(23),
    ];
    await fs.writeFile(filePath, lines.join('\n') + '\n', 'utf-8');
    const writer = new FakeWriter();
    writer.rows = [
      ...Array.from({ length: 20 }, (_, i) => storedRow(i, i)),
      { ...storedRow(19, 19), seq: 20 },
      storedRow(21, 20),
      storedRow(22, 21),
      { ...storedRow(19, 19), seq: 23 },
    ];
    writer.headerLastTs = ts(23);

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true, chunkRows: 8 });

    expect(report.status).toBe('ambiguous-anchor');
    expect(report.error).toContain('carried by 3 rows');
    expect(report.error).toContain('3 copies');
    expect(report.error).toContain('cannot be proven to be the rows the store holds under its top');
    expect(report.rowsPlanned).toBe(0);
    expect(writer.writes).toHaveLength(0);
    expect(writer.rows).toHaveLength(24);
  });

  test('#5266 — copies further apart than the stored tail reaches: the boundary cannot be proven — ambiguous', async () => {
    // The first copy is line 19, the second line 40: 22 rows from one to the
    // other, and the store holds 21. Nothing can be compared: refused, like a
    // mismatch.
    const lines = [
      ...Array.from({ length: 40 }, (_, i) => line(i)),
      twinOfTop('far'),
      line(40),
    ];
    await fs.writeFile(filePath, lines.join('\n') + '\n', 'utf-8');
    const writer = new FakeWriter();
    writer.rows = [
      ...Array.from({ length: 20 }, (_, i) => storedRow(i, i)),
      { ...storedRow(19, 19), seq: 20 },
    ];
    writer.headerLastTs = ts(40);

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true, chunkRows: 8 });

    expect(report.status).toBe('ambiguous-anchor');
    expect(report.error).toContain('carried by 2 rows');
    expect(report.error).toContain('cannot be proven to be the rows the store holds under its top');
    expect(report.rowsPlanned).toBe(0);
    expect(writer.writes).toHaveLength(0);
    expect(writer.rows).toHaveLength(21);
  });

  test('#5266 — the stored copies are counted over the WHOLE task, never in the tail: more copies than the tail holds is refused, not miscounted', async () => {
    // 301 stored copies, 301 matches. A count made in the 256-row tail would
    // say 256 and anchor 45 copies too early, in the middle of the stored
    // ones. The count is read by instant over the whole task (301), and a
    // span the tail cannot cover is refused: nothing is written.
    const writer = await twinnedTop(300, 300);
    const readAt = vi.spyOn(writer, 'readMessagesAt');

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true, chunkRows: 64 });

    expect(report.status).toBe('ambiguous-anchor');
    expect(report.error).toContain('carried by 301 rows');
    expect(report.error).toContain('301 copies');
    expect(report.error).toContain('cannot be proven to be the rows the store holds under its top');
    const countRead = readAt.mock.calls.findIndex(call => call[1].includes(ts(19)));
    expect(countRead).toBeGreaterThanOrEqual(0);
    expect(await readAt.mock.results[countRead].value).toHaveLength(301);
    expect(writer.writes).toHaveLength(0);
    expect(writer.rows).toHaveLength(320);
  });

  test('a stored top that TWO rows match on ts and role alone is ambiguous too', async () => {
    // The stored top was cut differently than the transcript holds it (no
    // exact match), and two rows share its ts and role: the weaker identity
    // cannot tell which of them is the boundary.
    const lines = Array.from({ length: 20 }, (_, i) => line(i));
    lines[3] = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'msg-3' }, timestamp: ts(9), uuid: 'u-3' });
    await fs.writeFile(filePath, lines.join('\n') + '\n', 'utf-8');
    const writer = new FakeWriter();
    writer.rows = Array.from({ length: 10 }, (_, i) => storedRow(i, i));
    writer.rows[9] = { ...storedRow(9, 9), content: 'msg-9…(cut differently)' };
    writer.headerLastTs = ts(19);

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true });

    expect(report.status).toBe('ambiguous-anchor');
    expect(report.error).toContain('2 rows');
    expect(writer.writes).toHaveLength(0);
    expect(writer.rows).toHaveLength(10);
  });

  test('a UNIQUE exact match is the anchor even when another row shares its ts and role', async () => {
    // The row at line 3 shares the stored top's ts and role, not its content;
    // the top itself (msg-9) is in the transcript exactly once. Chunks of 4
    // put the weaker candidate in an earlier chunk than the exact one.
    const lines = Array.from({ length: 20 }, (_, i) => line(i));
    lines[3] = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'msg-3' }, timestamp: ts(9), uuid: 'u-3' });
    await fs.writeFile(filePath, lines.join('\n') + '\n', 'utf-8');
    const writer = new FakeWriter();
    writer.rows = Array.from({ length: 10 }, (_, i) => storedRow(i, i));
    writer.headerLastTs = ts(19);

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true, chunkRows: 4 });

    expect(report.status).toBe('healed');
    expect(report.rowsPlanned).toBe(10);
    // The boundary is the exact row: nothing the store holds sits past it.
    expect(report.displacedRows).toBe(0);
    expect(writer.rows.slice(10).map(r => [r.seq, r.content])).toEqual(
      Array.from({ length: 10 }, (_, k) => [10 + k, `msg-${10 + k}`])
    );
  });

  test('#5320 — a transcript row the store already holds elsewhere is counted, not planned (spareCopyRows)', async () => {
    await transcript(20);
    const writer = new FakeWriter();
    // The store holds rows 0..5, 7..9 and — in place of msg-6 — an earlier copy
    // of the transcript's msg-12, elsewhere in the task. Row 12 sits past the
    // anchor and is already stored: it is not written again, which leaves a
    // skip inside the written range while the stored count still matches the
    // anchor's position (displacedRows = 0, so only the new counter tells this
    // run from a clean one).
    writer.rows = [
      ...Array.from({ length: 6 }, (_, i) => storedRow(i, i)),
      { ...storedRow(6, 12), seq: 6 },
      ...Array.from({ length: 3 }, (_, k) => storedRow(7 + k, 7 + k)),
    ];
    writer.headerLastTs = ts(19);

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true });

    expect(report.status).toBe('healed');
    expect(report.spareCopyRows).toBe(1);
    expect(report.rowsPlanned).toBe(9);
    expect(report.displacedRows).toBe(0);
  });

  test('a dry-run reports an ambiguous anchor as well — nothing is written either way', async () => {
    const lines = Array.from({ length: 20 }, (_, i) => line(i));
    lines[3] = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'msg-3' }, timestamp: ts(9), uuid: 'u-3' });
    await fs.writeFile(filePath, lines.join('\n') + '\n', 'utf-8');
    const writer = new FakeWriter();
    writer.rows = Array.from({ length: 10 }, (_, i) => storedRow(i, i));
    writer.rows[9] = { ...storedRow(9, 9), content: 'msg-9…(cut differently)' };
    writer.headerLastTs = ts(19);

    const report = await healFrozenSession('claude-proj--session', filePath, writer);

    expect(report.status).toBe('ambiguous-anchor');
    expect(report.rowsPlanned).toBe(0);
    expect(writer.writes).toHaveLength(0);
  });

  // ─── review 6272330245 (F3): the PLANNED rows are the witness, not the task's growth ───

  test('rows another writer appended do not pass for the plan', async () => {
    await transcript(20);
    const writer = new RacingWriter();
    writer.rows = Array.from({ length: 10 }, (_, i) => storedRow(i, i));
    writer.headerLastTs = ts(19);

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true });

    // The task grew by the plan's size — and by none of the plan's rows.
    expect(report.rowsAfter).toBe(20);
    expect(report.status).toBe('write-failed');
    expect(report.status).not.toBe('healed');
    expect(report.rowsLanded).toBe(0);
    expect(report.error).toContain('none of the 10 planned rows reached it');
  });

  test('rows that merely SIT at the planned seqs are not the plan', async () => {
    await transcript(20);
    const writer = new SquattingWriter();
    writer.rows = Array.from({ length: 10 }, (_, i) => storedRow(i, i));
    writer.headerLastTs = ts(19);

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true });

    // The planned seq range is full, and none of its rows is a planned one.
    expect(report.status).toBe('write-failed');
    expect(report.rowsLanded).toBe(0);
    expect(report.error).toContain('not the planned rows');
  });

  test('a NUL the store replaced with U+FFFD (#3342) is still the planned row', async () => {
    const lines = Array.from({ length: 20 }, (_, i) => line(i));
    lines[10] = JSON.stringify({ type: 'user', message: { role: 'user', content: 'msg-10\u0000tail' }, timestamp: ts(10), uuid: 'u-10' });
    await fs.writeFile(filePath, lines.join('\n') + '\n', 'utf-8');
    const writer = new SanitizingWriter();
    writer.rows = Array.from({ length: 10 }, (_, i) => storedRow(i, i));
    writer.headerLastTs = ts(19);

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true });

    expect(writer.rows[10].content).toBe('msg-10\uFFFDtail');
    expect(report.status).toBe('healed');
    expect(report.rowsLanded).toBe(10);
  });

  test('a lone surrogate the store wrote as U+FFFD (#5303) is still the planned row', async () => {
    const lines = Array.from({ length: 20 }, (_, i) => line(i));
    lines[10] = JSON.stringify({ type: 'user', message: { role: 'user', content: 'msg-10\uD83Dtail' }, timestamp: ts(10), uuid: 'u-10' });
    await fs.writeFile(filePath, lines.join('\n') + '\n', 'utf-8');
    const writer = new SanitizingWriter();
    writer.rows = Array.from({ length: 10 }, (_, i) => storedRow(i, i));
    writer.headerLastTs = ts(19);

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true });

    expect(writer.rows[10].content).toBe('msg-10\uFFFDtail');
    expect(report.status).toBe('healed');
    expect(report.rowsLanded).toBe(10);
  });

  test('a plan that cannot be read back is an error — never "healed" on its own say-so', async () => {
    await transcript(20);
    const writer = new FakeWriter();
    writer.rows = Array.from({ length: 10 }, (_, i) => storedRow(i, i));
    writer.headerLastTs = ts(19);
    vi.spyOn(writer, 'readMessageSeqRange').mockRejectedValue(new Error('connection refused'));

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true });

    expect(report.status).toBe('error');
    expect(report.error).toContain('connection refused');
    expect(report.rowsLanded).toBeUndefined();
  });

  test('a transcript that cannot be read to its end proves nothing — the anchor seen once is not written on', async () => {
    await transcript(20);
    const writer = new FakeWriter();
    writer.rows = Array.from({ length: 10 }, (_, i) => storedRow(i, i));
    writer.headerLastTs = ts(19);
    // The read delivers one chunk — the stored top is in it, once — and dies.
    // A second copy may sit in the part that was never read.
    const read = ClaudeStorageDetector.streamSessionChunks;
    const spy = vi.spyOn(ClaudeStorageDetector, 'streamSessionChunks');
    spy.mockImplementation(async (filePath, options, onChunk) =>
      read.call(ClaudeStorageDetector, filePath, { ...options, chunkEntries: 10 }, async (sequence) => {
        await onChunk(sequence);
        return false;
      }));

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true });

    expect(report.status).toBe('error');
    expect(report.error).toContain('could not be read to its end');
    expect(writer.writes).toHaveLength(0);
    expect(writer.rows).toHaveLength(10);
    // Pass 1 is all there was: nothing was written on an unproven anchor.
    expect(spy).toHaveBeenCalledTimes(1);
  });

  // ─── review 6276077899: a read that failed before the first row is no conclusion ───

  test('zero rows from a FAILED read is an error; zero rows from a transcript read WHOLE is "no-anchor"', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const frozen = (): FakeWriter => {
      const writer = new FakeWriter();
      writer.rows = Array.from({ length: 10 }, (_, i) => storedRow(i, i));
      writer.headerLastTs = ts(19);
      return writer;
    };
    const wholeWriter = frozen();
    const failedWriter = frozen();

    // The transcript was read to its end and carries no message: the anchor is
    // proven absent. A finding, not a failure.
    await fs.writeFile(filePath, '', 'utf-8');
    const readWhole = await healFrozenSession('claude-proj--session', filePath, wholeWriter, { apply: true });
    // The path was listed and the file cannot be read (gone, locked, refused):
    // the stream fails before its first row. The anchor is neither absent nor
    // present — and zero rows used to pass for "absent", which exits 0.
    const unreadable = await healFrozenSession('claude-proj--session', path.join(tempDir, 'gone.jsonl'), failedWriter, { apply: true });

    expect(readWhole.status).toBe('no-anchor');
    expect(readWhole.error).toBeUndefined();
    expect(unreadable.status).toBe('error');
    expect(unreadable.error).toContain('could not be read to its end');
    expect(unreadable.rowsPlanned).toBe(0);
    expect(wholeWriter.writes).toHaveLength(0);
    expect(failedWriter.writes).toHaveLength(0);
  });

  test('no stored row and a transcript that cannot be read is an error — not "already-complete"', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const writer = new FakeWriter();
    writer.headerLastTs = ts(5);

    const report = await healFrozenSession('claude-proj--session', path.join(tempDir, 'gone.jsonl'), writer, { apply: true });

    expect(report.status).toBe('error');
    expect(report.error).toContain('could not be read to its end');
    expect(writer.writes).toHaveLength(0);
  });

  test('a second walk that fails before a row to write is found is an error — not "already-complete"', async () => {
    await transcript(20);
    const writer = new FakeWriter();
    writer.rows = Array.from({ length: 10 }, (_, i) => storedRow(i, i));
    writer.headerLastTs = ts(19);
    // The anchor is proven unique over the whole file; by the second walk the
    // file cannot be read any more, before its first chunk reaches the heal.
    const read = ClaudeStorageDetector.streamSessionChunks;
    let walk = 0;
    const spy = vi.spyOn(ClaudeStorageDetector, 'streamSessionChunks');
    spy.mockImplementation(async (file, options, onChunk) => {
      walk++;
      if (walk === 1) return read.call(ClaudeStorageDetector, file, options, onChunk);
      return { entries: 0, invalid: 0, complete: false };
    });

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true });

    expect(report.status).toBe('error');
    expect(report.error).toContain('could not be read to its end');
    expect(writer.writes).toHaveLength(0);
    expect(writer.rows).toHaveLength(10);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  test('a read that fails AFTER rows were planned is `partial` and names its cause — the `maxRows` bound is `partial` and says nothing', async () => {
    await transcript(20);
    // Pass 1 reads the whole file. Pass 2 delivers three chunks of five lines
    // — the anchor (line 9) and the five rows past it — and dies.
    const read = ClaudeStorageDetector.streamSessionChunks;
    let walk = 0;
    const spy = vi.spyOn(ClaudeStorageDetector, 'streamSessionChunks');
    spy.mockImplementation(async (file, options, onChunk) => {
      walk++;
      if (walk % 2 === 1) return read.call(ClaudeStorageDetector, file, options, onChunk);
      let chunks = 0;
      return read.call(ClaudeStorageDetector, file, { ...options, chunkEntries: 5 }, async (sequence) => {
        await onChunk(sequence);
        chunks++;
        return chunks < 3;
      });
    });
    const frozen = (): FakeWriter => {
      const writer = new FakeWriter();
      writer.rows = Array.from({ length: 10 }, (_, i) => storedRow(i, i));
      writer.headerLastTs = ts(19);
      return writer;
    };

    const planned = frozen();
    const dryRun = await healFrozenSession('claude-proj--session', filePath, planned);
    expect(dryRun.status).toBe('partial');
    expect(dryRun.error).toContain('could not be read to its end');
    expect(dryRun.rowsPlanned).toBe(5);
    expect(planned.writes).toHaveLength(0);

    const written = frozen();
    const live = await healFrozenSession('claude-proj--session', filePath, written, { apply: true });
    expect(live.status).toBe('partial');
    expect(live.error).toContain('could not be read to its end');
    expect(written.rows).toHaveLength(15);

    // The bound stops the same walk on purpose: same status, nothing to
    // investigate, and the cause stays unsaid.
    spy.mockRestore();
    const bounded = frozen();
    const stopped = await healFrozenSession('claude-proj--session', filePath, bounded, { apply: true, maxRowsPerSession: 4 });
    expect(stopped.status).toBe('partial');
    expect(stopped.error).toBeUndefined();
  });

  test('#5645 — two exact copies on a read that fails later place no anchor: an error, not the ambiguity it used to prove', async () => {
    // 300 rows are stored, one copy of the top among them, and the transcript
    // repeats the stored top's exact identity early (line 10). The read dies
    // right after the chunk that holds the second copy (line 299). Before
    // #5645 that proved the anchor ambiguous: two copies, no way to pick one.
    // The n-th copy rule picks one by COUNTS (one stored copy here), and an
    // unread part can always add a match: a file that was not read whole
    // places no anchor. The run is an error — nothing written.
    const lines = Array.from({ length: 320 }, (_, i) => line(i));
    lines[10] = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'msg-299' }, timestamp: ts(299), uuid: 'u-10' });
    await fs.writeFile(filePath, lines.join('\n') + '\n', 'utf-8');
    const writer = new FakeWriter();
    writer.rows = Array.from({ length: 300 }, (_, i) => storedRow(i, i));
    writer.headerLastTs = ts(319);
    const read = ClaudeStorageDetector.streamSessionChunks;
    let chunks = 0;
    vi.spyOn(ClaudeStorageDetector, 'streamSessionChunks').mockImplementation(async (file, options, onChunk) =>
      read.call(ClaudeStorageDetector, file, { ...options, chunkEntries: 50 }, async (sequence) => {
        await onChunk(sequence);
        chunks++;
        return chunks < 6;
      }));

    const report = await healFrozenSession('claude-proj--session', filePath, writer, { apply: true });

    expect(report.status).toBe('error');
    expect(report.error).toContain('could not be read to its end');
    expect(writer.writes).toHaveLength(0);
    expect(writer.rows).toHaveLength(300);
  });
});

describe('healFrozenSessions — #5266 the frozen ones only', () => {
    let tempDir: string;
    let filePath: string;

    beforeEach(async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'heal-5266-'));
        filePath = path.join(tempDir, 'session.jsonl');
        await fs.writeFile(filePath, Array.from({ length: 40 }, (_, i) => line(i)).join('\n') + '\n', 'utf-8');
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        vi.useRealTimers();
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    });

  test('only the sessions frozen for long enough are processed, the most frozen first', async () => {
    const writer = new FakeWriter();
    // What the store holds, per task: the first 10 rows of each. The heal
    // reads BACK the rows it planned, in their seq range (#5266 review), so the
    // store has to hold the rows it is given — the fake's own `upsertMessages`
    // does, and its own `readMessageSeqRange` answers that read.
    for (const taskId of ['a', 'b', 'c']) {
      writer.rows.push(...Array.from({ length: 10 }, (_, i) => ({ ...storedRow(i, i), task_id: taskId })));
    }
    const lagHoursOf = new Map<string, number>([['a', 72], ['b', 30], ['c', 2]]);
    vi.spyOn(writer, 'readMessageRanges').mockImplementation(async (taskIds: string[]) =>
      taskIds.map((taskId): UnifiedStoreMessageRange => {
        const rows = writer.rows.filter(row => row.task_id === taskId);
        return {
          task_id: taskId,
          rows: rows.length,
          max_seq: rows.length ? Math.max(...rows.map(row => row.seq)) : 0,
          min_seq: 0,
          first_msg_ts: ts(0),
          last_msg_ts: ts(9),
          header_last_ts: new Date(BASE_MS + 9 * 60_000 + (lagHoursOf.get(taskId) ?? 48) * HOURS).toISOString(),
          header_msg_count: 40,
        };
      }));
    // Every task is stored as its first 10 rows.
    vi.spyOn(writer, 'readMessageTail').mockImplementation(async (taskId: string) =>
      writer.rows.filter(row => row.task_id === taskId).slice(-256));
    const order: string[] = [];

    const { reports, totals } = await healFrozenSessions({
      writer,
      taskIds: ['c', 'b', 'a'],
      resolveTranscript: (taskId) => { order.push(taskId); return filePath; },
      apply: true,
    });

    // 'c' is 2 h behind: under the 24 h floor, not frozen.
    expect(order).toEqual(['a', 'b']);
    expect(reports.map(r => r.taskId)).toEqual(['a', 'b']);
    expect(reports.every(r => r.status === 'healed')).toBe(true);
    expect(totals.scanned).toBe(3);
    expect(totals.processed).toBe(2);
    expect(totals.byStatus.healed).toBe(2);
    expect(totals.byStatus['not-frozen']).toBe(0);
    expect(totals.rowsPlanned).toBe(60);
    // What the store took of the plan — measured in the planned seq ranges.
    expect(totals.rowsWritten).toBe(60);
    // #5322: the append past the stored top declares nothing — a declared fill
    // is the inner-hole fill only.
    expect(writer.declared.every(options => options === undefined)).toBe(true);
    expect(writer.declared.length).toBeGreaterThan(0);
  });

  test('limit bounds the run; a store that does not answer is reported as errors', async () => {
    const writer = new FakeWriter();
    vi.spyOn(writer, 'readMessageRanges').mockRejectedValue(new Error('connection refused'));

    const { totals, reports } = await healFrozenSessions({
      writer,
      taskIds: ['a', 'b'],
      resolveTranscript: () => null,
      apply: true,
      limit: 5,
    });

    expect(reports).toHaveLength(2);
    expect(totals.byStatus.error).toBe(2);
    expect(totals.processed).toBe(0);
  });

  test('a transcript that cannot be read counts as `error` for the run — the count the CLI exits on', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const writer = new FakeWriter();
    for (const taskId of ['whole', 'failed']) {
      writer.rows.push(...Array.from({ length: 10 }, (_, i) => ({ ...storedRow(i, i), task_id: taskId })));
    }
    vi.spyOn(writer, 'readMessageRanges').mockImplementation(async (taskIds: string[]) =>
      taskIds.map((taskId): UnifiedStoreMessageRange => ({
        task_id: taskId,
        rows: 10,
        max_seq: 9,
        min_seq: 0,
        first_msg_ts: ts(0),
        last_msg_ts: ts(9),
        header_last_ts: new Date(BASE_MS + 9 * 60_000 + 48 * HOURS).toISOString(),
        header_msg_count: 40,
      })));
    vi.spyOn(writer, 'readMessageTail').mockImplementation(async (taskId: string) =>
      writer.rows.filter(row => row.task_id === taskId).slice(-256));
    const readWhole = path.join(tempDir, 'read-whole.jsonl');
    await fs.writeFile(readWhole, '', 'utf-8');

    const { totals } = await healFrozenSessions({
      writer,
      taskIds: ['whole', 'failed'],
      resolveTranscript: (taskId) => (taskId === 'whole' ? readWhole : path.join(tempDir, 'gone.jsonl')),
      apply: true,
    });

    // Same zero rows, two verdicts: the transcript read whole is a finding, the
    // one that could not be read is an error.
    expect(totals.byStatus['no-anchor']).toBe(1);
    expect(totals.byStatus.error).toBe(1);
    expect(totals.rowsPlanned).toBe(0);
    expect(writer.writes).toHaveLength(0);
  });
  /**
   * Review 6293006311 — an epoch artefact (a timestamp read in the wrong unit,
   * decades of "lag") sorted FIRST and took the place of the real frozen
   * session under `--limit 1`. The probe leaves those out; so does the heal.
   */
  test('an epoch artefact is left out and counted — `--limit 1` takes the real frozen session', async () => {
    const writer = new FakeWriter();
    for (const taskId of ['artefact', 'frozen']) {
      writer.rows.push(...Array.from({ length: 10 }, (_, i) => ({ ...storedRow(i, i), task_id: taskId })));
    }
    vi.spyOn(writer, 'readMessageRanges').mockImplementation(async (taskIds: string[]) =>
      taskIds.map((taskId): UnifiedStoreMessageRange => {
        const rows = writer.rows.filter(row => row.task_id === taskId);
        return {
          task_id: taskId,
          rows: rows.length,
          max_seq: rows.length ? Math.max(...rows.map(row => row.seq)) : 0,
          min_seq: 0,
          first_msg_ts: ts(0),
          last_msg_ts: ts(9),
          header_last_ts: new Date(BASE_MS + 9 * 60_000 + (taskId === 'artefact' ? 20_000 * 24 : 48) * HOURS).toISOString(),
          header_msg_count: 20,
        };
      }));
    vi.spyOn(writer, 'readMessageTail').mockImplementation(async (taskId: string) =>
      writer.rows.filter(row => row.task_id === taskId).slice(-256));
    vi.spyOn(writer, 'readMessagesAt').mockResolvedValue([]);

    const { reports, totals } = await healFrozenSessions({
      writer,
      taskIds: ['artefact', 'frozen'],
      resolveTranscript: () => filePath,
      limit: 1,
    });

    expect(reports.map(r => r.taskId)).toEqual(['frozen']);
    expect(totals.epochArtifacts).toBe(1);
    expect(totals.processed).toBe(1);
  });

  test('a task asked for by name never ends in silence: `not-frozen` and `not-in-store` carry their reason', async () => {
    const writer = new FakeWriter();
    writer.rows = Array.from({ length: 10 }, (_, i) => ({ ...storedRow(i, i), task_id: 'recent' }));
    vi.spyOn(writer, 'readMessageRanges').mockImplementation(async (taskIds: string[]) =>
      taskIds.filter(taskId => taskId === 'recent').map((taskId): UnifiedStoreMessageRange => ({
        task_id: taskId,
        rows: 10,
        max_seq: 9,
        min_seq: 0,
        first_msg_ts: ts(0),
        last_msg_ts: ts(9),
        header_last_ts: new Date(BASE_MS + 9 * 60_000 + 2 * HOURS).toISOString(),
        header_msg_count: 10,
      })));

    const explained = await healFrozenSessions({
      writer,
      taskIds: ['recent', 'unknown'],
      resolveTranscript: () => null,
      explainSkipped: true,
    });

    expect(explained.reports.map(r => [r.taskId, r.status])).toEqual([['recent', 'not-frozen'], ['unknown', 'not-in-store']]);
    expect(explained.reports[0].error).toContain('under the 24 h floor');
    expect(explained.totals.byStatus['not-frozen']).toBe(1);
    expect(explained.totals.byStatus['not-in-store']).toBe(1);
    expect(explained.totals.processed).toBe(0);

    // Without the option (a whole seat), the run stays quiet about them.
    const quiet = await healFrozenSessions({ writer, taskIds: ['recent', 'unknown'], resolveTranscript: () => null });
    expect(quiet.reports).toHaveLength(0);
  });

  test('#5266 — a task asked for by name skips the lag floor: header level with the last stored row, two rows to add → healed; the seat scan keeps leaving it out', async () => {
    // Measured on ai-01 (22/12): three sessions whose header and rows were
    // refused together — header `last_ts` equal to the last stored row — were
    // answered `not-frozen` under `--task` even with `--min-lag-hours 0`.
    const writer = new FakeWriter();
    writer.rows = Array.from({ length: 20 }, (_, i) => storedRow(i, i));
    writer.headerLastTs = ts(19);
    await fs.writeFile(filePath, Array.from({ length: 22 }, (_, i) => line(i)).join('\n') + '\n');

    const asked = await healFrozenSessions({
      writer,
      taskIds: ['claude-proj--session'],
      resolveTranscript: () => filePath,
      explicitTasks: true,
      explainSkipped: true,
    });

    expect(asked.reports.map(r => [r.taskId, r.status])).toEqual([['claude-proj--session', 'healed']]);
    expect(asked.reports[0].rowsPlanned).toBe(2);
    expect(asked.totals.byStatus['not-frozen']).toBe(0);
    expect(writer.writes).toHaveLength(0);

    // The same session on a whole-seat scan stays behind the floor: the floor
    // is what saves reading thousands of files there.
    const scanned = await healFrozenSessions({
      writer,
      taskIds: ['claude-proj--session'],
      resolveTranscript: () => filePath,
      explainSkipped: true,
    });

    expect(scanned.reports.map(r => [r.taskId, r.status])).toEqual([['claude-proj--session', 'not-frozen']]);
    expect(scanned.reports[0].error).toContain('under the 24 h floor');
    expect(scanned.totals.processed).toBe(0);
  });

  // ─── #5302: a measure slice a statement timeout cuts in two ───

  /** The real writer's statement timeout, as `pg` raises it: SQLSTATE 57014. */
  const statementTimeout = () =>
    Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });

  /** Ten stored rows, the header `lagHours` behind the last one. */
  const rangeOf = (taskId: string, lagHours = 2): UnifiedStoreMessageRange => ({
    task_id: taskId,
    rows: 10,
    max_seq: 9,
        min_seq: 0,
    first_msg_ts: ts(0),
    last_msg_ts: ts(9),
    header_last_ts: new Date(BASE_MS + 9 * 60_000 + lagHours * HOURS).toISOString(),
    header_msg_count: 40,
  });

  /**
   * A store whose measure query costs the sum of the sessions asked for — it
   * aggregates every stored row of each of them — and times out past `bound`.
   */
  function costlyStore(
    costOf: (taskId: string) => number,
    bound: number,
    lagHoursOf: (taskId: string) => number = () => 2
  ) {
    const writer = new FakeWriter();
    const calls: string[][] = [];
    vi.spyOn(writer, 'readMessageRanges').mockImplementation(async (taskIds: string[]) => {
      calls.push(taskIds);
      if (taskIds.reduce((sum, taskId) => sum + costOf(taskId), 0) > bound) throw statementTimeout();
      return taskIds.map((taskId) => rangeOf(taskId, lagHoursOf(taskId)));
    });
    return { writer, calls };
  }

  test('a slice that times out is cut in two until every session is measured', async () => {
    // 450 sessions: three slices of the heal's 200, the last one short. A
    // long session costs as much as the whole bound: alone the store answers
    // it, with one neighbour it does not — like the slices of ai-01 (11/12),
    // where 400 sessions were reported `error` for 19 frozen ends among them.
    const taskIds = Array.from({ length: 450 }, (_, i) => `s${i}`);
    const long = new Set(['s10', 's150', 's260', 's399', 's449']);
    const lagHoursOf = (taskId: string) => Number(taskId.slice(1)) % 48;
    const { writer, calls } = costlyStore(taskId => (long.has(taskId) ? 60 : 1), 60, lagHoursOf);

    const { reports, totals } = await healFrozenSessions({
      writer, taskIds, resolveTranscript: () => null, explainSkipped: true,
    });

    // One report per session, and none of them `error`.
    expect(reports).toHaveLength(450);
    expect(new Set(reports.map(r => r.taskId)).size).toBe(450);
    expect(totals.byStatus.error).toBe(0);
    expect(totals.scanned).toBe(450);
    expect(totals.slicesSplit).toBeGreaterThan(0);
    // The measure is each session's own: the lags the store answered, the
    // frozen ones kept and the most frozen first — the long ones included.
    const frozenLags = taskIds.map(lagHoursOf).filter(lag => lag >= 24).sort((a, b) => b - a);
    const kept = reports.filter(r => r.status === 'no-transcript');
    expect(kept.map(r => lagHoursOf(r.taskId))).toEqual(frozenLags);
    expect(totals.byStatus['not-frozen']).toBe(450 - frozenLags.length);
    expect(totals.processed).toBe(frozenLags.length);
    // A long session was asked for alone — and answered.
    expect(calls.filter(ids => ids.length === 1 && long.has(ids[0]))).toHaveLength(long.size);
  });

  test('a session that times out even alone is `error` — it alone, in a bounded number of round trips', async () => {
    const taskIds = Array.from({ length: 205 }, (_, i) => `s${i}`);
    const dead = new Set(['s7', 's203']);
    const { writer, calls } = costlyStore(taskId => (dead.has(taskId) ? 1000 : 1), 60);

    const { reports, totals } = await healFrozenSessions({ writer, taskIds, resolveTranscript: () => null, explainSkipped: true });

    const failed = reports.filter(r => r.status === 'error');
    expect(failed.map(r => r.taskId).sort()).toEqual(['s203', 's7']);
    expect(failed.every(r => r.error?.includes('statement timeout'))).toBe(true);
    expect(totals.byStatus.error).toBe(2);
    expect(totals.byStatus['not-frozen']).toBe(203);
    expect(totals.scanned).toBe(205);
    expect(reports).toHaveLength(205);
    // A slice of N is at most 2N - 1 round trips, cuts included (200, then 5).
    expect(calls.length).toBeLessThanOrEqual(399 + 9);
  });

  test('a half the store stops answering mid-cut is `error` as it is — its sister half is still measured', async () => {
    const writer = new FakeWriter();
    vi.spyOn(writer, 'readMessageRanges').mockImplementation(async (taskIds: string[]) => {
      if (taskIds.length > 2) throw statementTimeout();
      if (taskIds.includes('a0')) throw new Error('connection refused');
      return taskIds.map((taskId) => rangeOf(taskId));
    });

    const { reports } = await healFrozenSessions({
      writer, taskIds: ['a0', 'a1', 'b0', 'b1'], resolveTranscript: () => null, explainSkipped: true,
    });

    expect(reports.map(r => [r.taskId, r.status])).toEqual([['a0', 'error'], ['a1', 'error'], ['b0', 'not-frozen'], ['b1', 'not-frozen']]);
  });

  test.each([
    ['the store is down', () => new Error('connection refused')],
    ['the pool gave up connecting', () => new Error('timeout exceeded when trying to connect')],
    ['the connection timed out', () => new Error('Connection terminated due to connection timeout')],
  ])('a store that does not answer (%s) is not cut: one round trip per slice, every session `error`', async (_case, failure) => {
    // A timeout that is not the slice's doing: a smaller slice would only
    // wait as long, 450 times.
    const taskIds = Array.from({ length: 450 }, (_, i) => `s${i}`);
    const writer = new FakeWriter();
    const read = vi.spyOn(writer, 'readMessageRanges').mockRejectedValue(failure());

    const { reports, totals } = await healFrozenSessions({ writer, taskIds, resolveTranscript: () => null });

    expect(read).toHaveBeenCalledTimes(3);
    expect(totals.byStatus.error).toBe(450);
    expect(totals.slicesSplit).toBe(0);
    expect(totals.scanned).toBe(450);
    expect(reports).toHaveLength(450);
    expect(reports.every(r => r.status === 'error')).toBe(true);
  });

  test('a statement timeout is read on its message as well — a code lost on the way still cuts', async () => {
    const writer = new FakeWriter();
    vi.spyOn(writer, 'readMessageRanges').mockImplementation(async (taskIds: string[]) => {
      if (taskIds.length > 1) throw new Error('canceling statement due to statement timeout');
      return taskIds.map((taskId) => rangeOf(taskId));
    });

    const { reports, totals } = await healFrozenSessions({
      writer, taskIds: ['a', 'b', 'c'], resolveTranscript: () => null, explainSkipped: true,
    });

    // [a, b, c] → [a] and [b, c] → [b] and [c]: two cuts, three answers.
    expect(totals.slicesSplit).toBe(2);
    expect(totals.byStatus.error).toBe(0);
    expect(reports.map(r => [r.taskId, r.status])).toEqual([['a', 'not-frozen'], ['b', 'not-frozen'], ['c', 'not-frozen']]);
  });

  test('the halves are measured one after the other — never two queries at once on a store at its bound', async () => {
    const writer = new FakeWriter();
    const order: string[] = [];
    let inFlight = 0;
    let mostInFlight = 0;
    vi.spyOn(writer, 'readMessageRanges').mockImplementation(async (taskIds: string[]) => {
      order.push(taskIds.join(','));
      mostInFlight = Math.max(mostInFlight, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      if (taskIds.length > 1) throw statementTimeout();
      return taskIds.map((taskId) => rangeOf(taskId));
    });

    await healFrozenSessions({ writer, taskIds: ['a', 'b', 'c', 'd'], resolveTranscript: () => null });

    expect(mostInFlight).toBe(1);
    expect(order).toEqual(['a,b,c,d', 'a,b', 'a', 'b', 'c,d', 'c', 'd']);
  });

  // ─── #5320 — the measure says it is alive, and the run has an outer bound ───

  test('every cut writes one progress line — depth, slice size, first task — before its halves run', async () => {
    const writer = new FakeWriter();
    const lines: string[] = [];
    const order: string[] = [];
    vi.spyOn(writer, 'readMessageRanges').mockImplementation(async (taskIds: string[]) => {
      order.push(taskIds.join(','));
      if (taskIds.length > 1) throw statementTimeout();
      return taskIds.map((taskId) => rangeOf(taskId));
    });

    const { totals } = await healFrozenSessions({
      writer, taskIds: ['a', 'b', 'c'], resolveTranscript: () => null, explainSkipped: true,
      onMeasureCut: (line) => lines.push(line),
    });

    // [a,b,c] → [a] + [b,c] → [b] + [c]: two cuts, one line each, before the
    // halves they announce.
    expect(totals.slicesSplit).toBe(2);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('depth=1');
    expect(lines[0]).toContain('slice=3');
    expect(lines[0]).toContain('first=a');
    expect(lines[1]).toContain('depth=2');
    expect(lines[1]).toContain('slice=2');
    expect(lines[1]).toContain('first=b');
    expect(order).toEqual(['a,b,c', 'a', 'b,c', 'b', 'c']);
  });

  test('without an injected channel the cut line goes to stderr — an unattended run is not silent', async () => {
    const writer = new FakeWriter();
    vi.spyOn(writer, 'readMessageRanges').mockImplementation(async (taskIds: string[]) => {
      if (taskIds.length > 1) throw statementTimeout();
      return taskIds.map((taskId) => rangeOf(taskId));
    });
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    await healFrozenSessions({ writer, taskIds: ['a', 'b'], resolveTranscript: () => null });

    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('[heal] measure cut'));
  });

  test('maxDurationMs already spent stops before the first measure — unreached sessions are counted, none invented', async () => {
    const writer = new FakeWriter();
    const read = vi.spyOn(writer, 'readMessageRanges');

    const { reports, totals } = await healFrozenSessions({
      writer, taskIds: ['a', 'b', 'c'], resolveTranscript: () => null, explainSkipped: true, maxDurationMs: 0,
    });

    expect(read).not.toHaveBeenCalled();
    expect(reports).toHaveLength(0);
    expect(totals.scanned).toBe(0);
    expect(totals.processed).toBe(0);
    expect(totals.notReached).toBe(3);
    expect(totals.notHealed).toBe(0);
    expect(totals.stoppedByDeadline).toBe(true);
    // The bound did not invent a verdict for a session the store never saw.
    expect(totals.byStatus['not-frozen']).toBe(0);
    expect(totals.byStatus['not-in-store']).toBe(0);
  });

  // ─── review of ms#2189 — the bound reaches the cut tree, and an overrun is said ───

  /**
   * A clock the test moves: no real waiting, and a bound a round trip of the
   * measure can cross. The run starts at `BASE_MS`.
   */
  function fakeClock() {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_MS);
    return { advance: (ms: number) => vi.advanceTimersByTime(ms) };
  }

  test('the bound stops the cut tree: a half it keeps from the store is `notReached`, never `error`', async () => {
    const clock = fakeClock();
    const writer = new FakeWriter();
    const asked: string[][] = [];
    const askedAt: number[] = [];
    vi.spyOn(writer, 'readMessageRanges').mockImplementation(async (taskIds: string[]) => {
      askedAt.push(Date.now() - BASE_MS);
      asked.push(taskIds);
      clock.advance(60);
      if (taskIds.length > 1) throw statementTimeout();
      return taskIds.map((taskId) => rangeOf(taskId));
    });
    const cuts: string[] = [];

    const { reports, totals } = await healFrozenSessions({
      writer, taskIds: ['a', 'b', 'c', 'd'], resolveTranscript: () => null, explainSkipped: true, maxDurationMs: 100,
      onMeasureCut: (line) => cuts.push(line),
    });

    // [a,b,c,d] at 0 ms and [a,b] at 60 ms are cut; the bound then falls before
    // [a], and neither [a], [b] nor [c,d] reaches the store. Read in the loop
    // over the slices alone, the bound waited for the whole tree.
    expect(asked).toEqual([['a', 'b', 'c', 'd'], ['a', 'b']]);
    expect(askedAt.every((at) => at < 100)).toBe(true);
    expect(cuts).toHaveLength(2);
    expect(totals.slicesSplit).toBe(2);
    expect(totals.scanned).toBe(0);
    expect(totals.notReached).toBe(4);
    expect(reports).toHaveLength(0);
    expect(totals.byStatus.error).toBe(0);
    expect(totals.stoppedByDeadline).toBe(true);
  });

  test('inside a long cut tree the bound is read before every round trip — each session is measured or `notReached`, never both, never `error`', async () => {
    const clock = fakeClock();
    const taskIds = Array.from({ length: 450 }, (_, i) => `s${i}`);
    const writer = new FakeWriter();
    const askedAt: number[] = [];
    const answered: string[][] = [];
    // Slices of two are answered whole, anything larger is cut, and each round
    // trip costs 1 ms of the 300 ms bound: the first slice of 200 is measured
    // whole (255 round trips), the bound falls inside the second one's tree.
    vi.spyOn(writer, 'readMessageRanges').mockImplementation(async (taskIds: string[]) => {
      askedAt.push(Date.now() - BASE_MS);
      clock.advance(1);
      if (taskIds.length > 2) throw statementTimeout();
      answered.push(taskIds);
      return taskIds.map((taskId) => rangeOf(taskId));
    });
    // The tree cuts a few hundred times: one stderr line each is noise here.
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    const { reports, totals } = await healFrozenSessions({
      writer, taskIds, resolveTranscript: () => null, explainSkipped: true, maxDurationMs: 300,
    });

    // The store is never asked once the bound is crossed.
    expect(askedAt).toHaveLength(300);
    expect(Math.max(...askedAt)).toBe(299);
    // What was answered is measured — once each, and nothing else is.
    expect(new Set(answered.flat()).size).toBe(totals.scanned);
    expect(reports.map(r => r.taskId).sort()).toEqual(answered.flat().sort());
    expect(reports.every(r => r.status === 'not-frozen')).toBe(true);
    // Every session is one or the other: measured, or never asked for.
    expect(totals.scanned + totals.notReached).toBe(450);
    expect(totals.notReached).toBeGreaterThan(0);
    expect(totals.notReached).toBeLessThan(450);
    expect(totals.byStatus.error).toBe(0);
    expect(totals.stoppedByDeadline).toBe(true);
  });

  test('a bound crossed during the ONLY slice still says so — every session measured, none invented', async () => {
    const clock = fakeClock();
    const writer = new FakeWriter();
    vi.spyOn(writer, 'readMessageRanges').mockImplementation(async (taskIds: string[]) => {
      clock.advance(400); // the one slice outlives the bound — and answers whole
      return taskIds.map((taskId) => rangeOf(taskId));
    });

    const { reports, totals } = await healFrozenSessions({
      writer, taskIds: ['a', 'b'], resolveTranscript: () => null, explainSkipped: true, maxDurationMs: 100,
    });

    expect(reports.map(r => [r.taskId, r.status])).toEqual([['a', 'not-frozen'], ['b', 'not-frozen']]);
    expect(totals.scanned).toBe(2);
    expect(totals.notReached).toBe(0);
    expect(totals.notHealed).toBe(0);
    // No loop stopped here: read on the `break`s alone, the flag stays false.
    expect(totals.stoppedByDeadline).toBe(true);
  });

  test('the bound also stops between sessions — measured, then not healed: `notHealed` says how many', async () => {
    const clock = fakeClock();
    const writer = new FakeWriter();
    vi.spyOn(writer, 'readMessageRanges').mockImplementation(async (taskIds: string[]) => {
      clock.advance(400); // the measure outlives the bound: frozen, and known
      return taskIds.map((taskId) => rangeOf(taskId, 48));
    });

    const { reports, totals } = await healFrozenSessions({
      writer, taskIds: ['a', 'b'], resolveTranscript: () => 'no-such-file.jsonl', maxDurationMs: 100,
    });

    expect(totals.scanned).toBe(2);
    expect(totals.notReached).toBe(0);
    expect(totals.notHealed).toBe(2);
    expect(totals.processed).toBe(0);
    expect(reports).toHaveLength(0);
    expect(totals.stoppedByDeadline).toBe(true);
  });

  test('a session healed, then the bound: the next one is counted `notHealed`, and never read', async () => {
    const clock = fakeClock();
    const writer = new FakeWriter();
    // Two frozen sessions, each stored as its first 10 rows; the seat holds one
    // 40-line transcript for both.
    for (const taskId of ['a', 'b']) {
      writer.rows.push(...Array.from({ length: 10 }, (_, i) => ({ ...storedRow(i, i), task_id: taskId })));
    }
    const rangeFrozen = (taskId: string): UnifiedStoreMessageRange => ({ ...rangeOf(taskId, 48), max_seq: 9 });
    vi.spyOn(writer, 'readMessageRanges').mockImplementation(async (taskIds: string[]) => taskIds.map(rangeFrozen));
    const readTail = (taskId: string) => writer.rows.filter(row => row.task_id === taskId).slice(-256);
    vi.spyOn(writer, 'readMessageTail').mockImplementation(async (taskId: string) => {
      clock.advance(400); // the heal of 'a' outlives the bound
      return readTail(taskId);
    });
    const readBack: string[] = [];

    const { reports, totals } = await healFrozenSessions({
      writer, taskIds: ['a', 'b'], resolveTranscript: (taskId) => { readBack.push(taskId); return filePath; }, apply: true, maxDurationMs: 100,
    });

    expect(reports.map(r => [r.taskId, r.status])).toEqual([['a', 'healed']]);
    expect(readBack).toEqual(['a']);
    expect(totals.processed).toBe(1);
    expect(totals.notReached).toBe(0);
    expect(totals.notHealed).toBe(1);
    expect(totals.stoppedByDeadline).toBe(true);
    // 'b' was never written: nothing of it reached the store.
    expect(writer.rows.filter(row => row.task_id === 'b')).toHaveLength(10);
  });

  test('a bound crossed during the LAST session\'s heal still says so — healed, and not a run that finished inside its bound', async () => {
    const clock = fakeClock();
    const writer = new FakeWriter();
    writer.rows.push(...Array.from({ length: 10 }, (_, i) => storedRow(i, i)));
    vi.spyOn(writer, 'readMessageRanges').mockImplementation(async (taskIds: string[]) => taskIds.map((taskId) => rangeOf(taskId, 48)));
    const readTail = writer.readMessageTail.bind(writer);
    vi.spyOn(writer, 'readMessageTail').mockImplementation(async (taskId: string, limit: number) => {
      clock.advance(400); // the heal outlives the bound — and completes
      return readTail(taskId, limit);
    });

    const { reports, totals } = await healFrozenSessions({
      writer, taskIds: ['a'], resolveTranscript: () => filePath, apply: true, maxDurationMs: 100,
    });

    expect(reports.map(r => [r.taskId, r.status])).toEqual([['a', 'healed']]);
    expect(totals.processed).toBe(1);
    expect(totals.notReached).toBe(0);
    expect(totals.notHealed).toBe(0);
    expect(totals.stoppedByDeadline).toBe(true);
  });

  test('a progress sink that throws does not abort the measure — the cuts go to stderr from there, every session is still measured', async () => {
    const writer = new FakeWriter();
    vi.spyOn(writer, 'readMessageRanges').mockImplementation(async (taskIds: string[]) => {
      if (taskIds.length > 1) throw statementTimeout();
      return taskIds.map((taskId) => rangeOf(taskId));
    });
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    const { reports, totals } = await healFrozenSessions({
      writer, taskIds: ['a', 'b', 'c'], resolveTranscript: () => null, explainSkipped: true,
      onMeasureCut: () => { throw new Error('the log is closed'); },
    });

    expect(reports.map(r => r.taskId)).toEqual(['a', 'b', 'c']);
    expect(totals.byStatus.error).toBe(0);
    expect(totals.slicesSplit).toBe(2);
    // Said once, and the cut the sink lost is still written.
    const lines = stderr.mock.calls.map(call => String(call[0]));
    expect(lines.filter(line => line.includes('onMeasureCut threw (the log is closed)'))).toHaveLength(1);
    expect(lines.filter(line => line.includes('[heal] measure cut: depth=')).length).toBeGreaterThanOrEqual(1);
  });
});

/**
 * A writer whose `upsertMessages` lands every planned row EXCEPT a middle one
 * (a batch the store rejected in part). The head and the tail of the hole match
 * the plan; only the count tells the hole is still there.
 */
class PartialLandingWriter extends FakeWriter {
    override async upsertMessages(rows: MessageRow[]): Promise<void> {
        this.writes.push(rows);
        this.rows.push(...rows.filter(row => row.content !== 'msg-4'));
    }
}

/**
 * Review of ms#2150: the hole fills to its full count, but ONE boundary seq
 * holds another writer's row. Only the boundary check tells it from the plan.
 */
class BoundarySquatWriter extends FakeWriter {
    constructor(private readonly squatSeq: number) { super(); }
    override async upsertMessages(rows: MessageRow[]): Promise<void> {
        this.writes.push(rows);
        this.rows.push(...rows.map(row =>
            row.seq === this.squatSeq ? { ...row, content: `written by someone else at seq ${row.seq}` } : row));
    }
}

describe('fillSeqGaps — #5303 the INNER holes between two stored rows', () => {
    let tempDir: string;
    let filePath: string;

    beforeEach(async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fill-5303-'));
        filePath = path.join(tempDir, 'session.jsonl');
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    });

    /** One transcript line whose role, instant and content the test chooses. */
    function customLine(role: 'user' | 'assistant', content: string, at: number, uuid: string): string {
        return JSON.stringify({ type: role, message: { role, content }, timestamp: ts(at), uuid });
    }

    async function writeLines(lines: string[]): Promise<void> {
        await fs.writeFile(filePath, lines.join('\n') + '\n', 'utf-8');
    }

    test('fills one hole exactly: the N rows between the stored neighbours, at the hole\'s seqs', async () => {
        await writeLines(Array.from({ length: 8 }, (_, i) => line(i)));
        const writer = new FakeWriter();
        // seq 3..4 are the hole: the batch that carried msg-3 and msg-4 was rejected.
        writer.rows = [
            storedRow(0, 0), storedRow(1, 1), storedRow(2, 2),
            storedRow(5, 5), storedRow(6, 6), storedRow(7, 7),
        ];

        const report = await fillSeqGaps('claude-proj--session', {
            writer, transcriptPath: filePath, apply: true,
        });

        expect(report.status).toBe('filled');
        expect(report.gaps).toEqual([{ from: 3, to: 4, status: 'filled', rowsPlanned: 2, rowsLanded: 2 }]);
        expect(report.rowsPlanned).toBe(2);
        expect(report.rowsLanded).toBe(2);
        expect(writer.writes).toHaveLength(1);
        expect(writer.writes[0].map(row => [row.seq, row.content])).toEqual([[3, 'msg-3'], [4, 'msg-4']]);
        // #5322: the fill reaches the writer DECLARED — the one way a row is
        // written inside an inner hole.
        expect(writer.declared).toEqual([{ provenGapFill: true }]);
        // Read back at the hole's own seqs: the plan is there, and in order.
        expect(writer.rows.filter(row => row.seq >= 3 && row.seq <= 4).map(row => [row.seq, row.content]))
            .toEqual([[3, 'msg-3'], [4, 'msg-4']]);
        // Nothing stored was rewritten: the neighbours are untouched.
        expect(writer.rows.filter(row => row.seq === 2 || row.seq === 5).map(row => row.content))
            .toEqual(['msg-2', 'msg-5']);
    });

    test('fills a missing head: the rows under the store\'s lowest seq, proven by the edge at its own position', async () => {
        await writeLines(Array.from({ length: 8 }, (_, i) => line(i)));
        const writer = new FakeWriter();
        // The store's lowest row is seq 3: the head 0..2 was never written.
        writer.rows = [storedRow(3, 3), storedRow(4, 4), storedRow(5, 5), storedRow(6, 6), storedRow(7, 7)];

        const report = await fillSeqGaps('claude-proj--session', { writer, transcriptPath: filePath, apply: true });

        expect(report.status).toBe('filled');
        expect(report.gaps).toEqual([{ from: 0, to: 2, status: 'filled', rowsPlanned: 3, rowsLanded: 3 }]);
        expect(report.rowsPlanned).toBe(3);
        expect(report.rowsLanded).toBe(3);
        expect(writer.writes).toHaveLength(1);
        expect(writer.writes[0].map(row => [row.seq, row.content])).toEqual([[0, 'msg-0'], [1, 'msg-1'], [2, 'msg-2']]);
        // The head's rows are written by the same declared path as a hole fill.
        expect(writer.declared).toEqual([{ provenGapFill: true }]);
        // Read back under the edge: the plan is there, in order.
        expect(writer.rows.filter(row => row.seq >= 0 && row.seq <= 2).map(row => [row.seq, row.content]))
            .toEqual([[0, 'msg-0'], [1, 'msg-1'], [2, 'msg-2']]);
        // Nothing stored was rewritten: the edge is untouched.
        expect(writer.rows.filter(row => row.seq === 3).map(row => row.content)).toEqual(['msg-3']);
    });

    test('writes nothing when the stored edge is not the transcript\'s entry at its own seq — a head cannot be placed', async () => {
        // One extra line shifts the file: msg-3 is entry 4, not entry 3.
        await writeLines([customLine('user', 'extra', 0, 'u-extra'), ...Array.from({ length: 8 }, (_, i) => line(i))]);
        const writer = new FakeWriter();
        writer.rows = [storedRow(3, 3), storedRow(4, 4), storedRow(5, 5), storedRow(6, 6), storedRow(7, 7)];

        const report = await fillSeqGaps('claude-proj--session', { writer, transcriptPath: filePath, apply: true });

        expect(report.status).toBe('partial');
        expect(report.gaps).toEqual([
            expect.objectContaining({ from: 0, to: 2, status: 'gap-unaligned', rowsPlanned: 0 }),
        ]);
        expect(writer.writes).toHaveLength(0);
    });

    test('a stored edge the transcript carries twice is ambiguous — nothing is written', async () => {
        // msg-3 sits at its own position AND appears again at the end.
        await writeLines([...Array.from({ length: 8 }, (_, i) => line(i)), line(3)]);
        const writer = new FakeWriter();
        writer.rows = [storedRow(3, 3), storedRow(4, 4), storedRow(5, 5), storedRow(6, 6), storedRow(7, 7)];

        const report = await fillSeqGaps('claude-proj--session', { writer, transcriptPath: filePath, apply: true });

        expect(report.status).toBe('partial');
        expect(report.gaps).toEqual([
            expect.objectContaining({ from: 0, to: 2, status: 'ambiguous-gap', rowsPlanned: 0 }),
        ]);
        expect(writer.writes).toHaveLength(0);
    });

    test('a head longer than one chunk is written at its own seqs, in order', async () => {
        await writeLines(Array.from({ length: 10 }, (_, i) => line(i)));
        const writer = new FakeWriter();
        writer.rows = [storedRow(5, 5), storedRow(6, 6), storedRow(7, 7), storedRow(8, 8), storedRow(9, 9)];

        const report = await fillSeqGaps('claude-proj--session', {
            writer, transcriptPath: filePath, apply: true, chunkRows: 2,
        });

        expect(report.status).toBe('filled');
        expect(report.gaps).toEqual([{ from: 0, to: 4, status: 'filled', rowsPlanned: 5, rowsLanded: 5 }]);
        // The transcript's rows are numbered per chunk: the plan renumbers them.
        expect(writer.writes.map(chunk => chunk.map(row => row.seq))).toEqual([[0, 1], [2, 3], [4]]);
        expect(writer.rows.filter(row => row.seq >= 0 && row.seq <= 4).map(row => [row.seq, row.content]))
            .toEqual([[0, 'msg-0'], [1, 'msg-1'], [2, 'msg-2'], [3, 'msg-3'], [4, 'msg-4']]);
    });

    test('fills two holes of one task in one pass, each at its own seqs', async () => {
        await writeLines(Array.from({ length: 11 }, (_, i) => line(i)));
        const writer = new FakeWriter();
        writer.rows = [
            storedRow(0, 0), storedRow(1, 1), storedRow(2, 2),
            storedRow(5, 5), storedRow(6, 6),
            storedRow(9, 9), storedRow(10, 10),
        ];
        const stream = vi.spyOn(ClaudeStorageDetector, 'streamSessionChunks');

        const report = await fillSeqGaps('claude-proj--session', { writer, transcriptPath: filePath, apply: true });

        expect(report.status).toBe('filled');
        expect(report.gaps).toEqual([
            { from: 3, to: 4, status: 'filled', rowsPlanned: 2, rowsLanded: 2 },
            { from: 7, to: 8, status: 'filled', rowsPlanned: 2, rowsLanded: 2 },
        ]);
        expect(report.rowsPlanned).toBe(4);
        expect(writer.rows
            .filter(row => (row.seq >= 3 && row.seq <= 4) || (row.seq >= 7 && row.seq <= 8))
            .map(row => [row.seq, row.content]))
            .toEqual([[3, 'msg-3'], [4, 'msg-4'], [7, 'msg-7'], [8, 'msg-8']]);
        // ONE walk of the transcript served both holes.
        expect(stream).toHaveBeenCalledTimes(1);
    });

    test('a span that holds N+1 transcript rows is not placed: gap-unaligned, nothing written', async () => {
        // The original plan skipped a row inside the span: msg-2 and msg-5 now
        // sit three rows apart, not two. The arithmetic does not close, and that
        // refusal is the safety — a wrong row at seq 3 would stay forever.
        await writeLines([
            line(0), line(1), line(2),
            customLine('assistant', 'extra-a', 100, 'u-extra-a'),
            customLine('user', 'extra-b', 101, 'u-extra-b'),
            customLine('assistant', 'extra-c', 102, 'u-extra-c'),
            line(5), line(6), line(7),
        ]);
        const writer = new FakeWriter();
        writer.rows = [
            storedRow(0, 0), storedRow(1, 1), storedRow(2, 2),
            storedRow(5, 5), storedRow(6, 6), storedRow(7, 7),
        ];

        const report = await fillSeqGaps('claude-proj--session', { writer, transcriptPath: filePath, apply: true });

        expect(report.status).toBe('partial');
        expect(report.gaps).toEqual([
            expect.objectContaining({ from: 3, to: 4, status: 'gap-unaligned', rowsPlanned: 0 }),
        ]);
        expect(report.gaps[0].error).toContain('nothing was written');
        expect(writer.writes).toHaveLength(0);
        expect(writer.rows).toHaveLength(6);
    });

    test('a stored pair the transcript carries twice with N rows between is ambiguous — nothing written', async () => {
        await writeLines([
            line(0), line(1), line(2),
            customLine('assistant', 'span-a', 100, 'u-span-a'),
            customLine('user', 'span-b', 101, 'u-span-b'),
            line(5),
            // The pair msg-2 / msg-5, N rows apart, a SECOND time.
            customLine('user', 'msg-2', 2, 'u-2-copy'),
            customLine('assistant', 'span-c', 102, 'u-span-c'),
            customLine('user', 'span-d', 103, 'u-span-d'),
            customLine('assistant', 'msg-5', 5, 'u-5-copy'),
            line(6), line(7),
        ]);
        const writer = new FakeWriter();
        writer.rows = [
            storedRow(0, 0), storedRow(1, 1), storedRow(2, 2),
            storedRow(5, 5), storedRow(6, 6), storedRow(7, 7),
        ];

        const report = await fillSeqGaps('claude-proj--session', { writer, transcriptPath: filePath, apply: true });

        expect(report.status).toBe('partial');
        expect(report.gaps).toEqual([
            expect.objectContaining({ from: 3, to: 4, status: 'ambiguous-gap', rowsPlanned: 0 }),
        ]);
        expect(report.gaps[0].error).toContain('seq 2 occurs 2 times in the transcript');
        expect(writer.writes).toHaveLength(0);
        expect(writer.rows).toHaveLength(6);
    });

    test('a transcript read that does not reach its end proves no count: nothing written', async () => {
        await writeLines(Array.from({ length: 8 }, (_, i) => line(i)));
        const writer = new FakeWriter();
        writer.rows = [
            storedRow(0, 0), storedRow(1, 1), storedRow(2, 2),
            storedRow(5, 5), storedRow(6, 6), storedRow(7, 7),
        ];
        // The first chunk already holds the one alignment (row 5 closes it);
        // the read then dies. Another copy of the pair may sit unread.
        const read = ClaudeStorageDetector.streamSessionChunks;
        vi.spyOn(ClaudeStorageDetector, 'streamSessionChunks').mockImplementation(async (file, options, onChunk) =>
            read.call(ClaudeStorageDetector, file, { ...options, chunkEntries: 6 }, async (sequence) => {
                await onChunk(sequence);
                return false;
            }));

        const report = await fillSeqGaps('claude-proj--session', { writer, transcriptPath: filePath, apply: true });

        expect(report.status).toBe('error');
        expect(report.error).toContain('could not be read to its end');
        expect(report.gaps.every(entry => entry.status === 'unproven')).toBe(true);
        expect(writer.writes).toHaveLength(0);
        expect(writer.rows).toHaveLength(6);
    });

    test('dry-run is the default: it plans and writes nothing', async () => {
        await writeLines(Array.from({ length: 8 }, (_, i) => line(i)));
        const writer = new FakeWriter();
        writer.rows = [
            storedRow(0, 0), storedRow(1, 1), storedRow(2, 2),
            storedRow(5, 5), storedRow(6, 6), storedRow(7, 7),
        ];

        const report = await fillSeqGaps('claude-proj--session', { writer, transcriptPath: filePath });

        expect(report.status).toBe('filled');
        expect(report.gaps).toEqual([{ from: 3, to: 4, status: 'planned', rowsPlanned: 2 }]);
        expect(report.rowsPlanned).toBe(2);
        expect(report.rowsLanded).toBe(0);
        expect(writer.writes).toHaveLength(0);
        expect(writer.rows).toHaveLength(6);
    });

    test('a write that lands nothing is NOT filled — the store is the witness', async () => {
        await writeLines(Array.from({ length: 8 }, (_, i) => line(i)));
        const writer = new SilentWriter();
        writer.rows = [
            storedRow(0, 0), storedRow(1, 1), storedRow(2, 2),
            storedRow(5, 5), storedRow(6, 6), storedRow(7, 7),
        ];

        const report = await fillSeqGaps('claude-proj--session', { writer, transcriptPath: filePath, apply: true });

        expect(report.status).toBe('partial');
        expect(report.gaps).toEqual([
            expect.objectContaining({ from: 3, to: 4, status: 'write-failed', rowsPlanned: 2, rowsLanded: 0 }),
        ]);
        expect(report.gaps[0].error).toContain('none of the 2 planned rows reached the store');
        expect(writer.rows).toHaveLength(6);
    });

    test('a write that lands the head and the tail but not the middle is write-failed: the count proves it', async () => {
        // Hole 3..5 (three rows). The store takes msg-3 and msg-5 and refuses
        // msg-4: the hole's two boundaries match the plan, its count does not.
        await writeLines(Array.from({ length: 8 }, (_, i) => line(i)));
        const writer = new PartialLandingWriter();
        writer.rows = [
            storedRow(0, 0), storedRow(1, 1), storedRow(2, 2),
            storedRow(6, 6), storedRow(7, 7),
        ];

        const report = await fillSeqGaps('claude-proj--session', { writer, transcriptPath: filePath, apply: true });

        expect(report.status).toBe('partial');
        expect(report.gaps).toEqual([
            expect.objectContaining({ from: 3, to: 5, status: 'write-failed', rowsPlanned: 3, rowsLanded: 2 }),
        ]);
        expect(report.gaps[0].error).toContain('only 2 of the 3 planned rows');
        expect(writer.rows.filter(row => row.seq === 4)).toHaveLength(0);
    });

    test('a task whose rows have no hole is `no-gaps` — the transcript is not even read', async () => {
        await writeLines(Array.from({ length: 8 }, (_, i) => line(i)));
        const writer = new FakeWriter();
        writer.rows = Array.from({ length: 8 }, (_, i) => storedRow(i, i));
        const stream = vi.spyOn(ClaudeStorageDetector, 'streamSessionChunks');

        const report = await fillSeqGaps('claude-proj--session', { writer, transcriptPath: filePath, apply: true });

        expect(report.status).toBe('no-gaps');
        expect(report.gaps).toEqual([]);
        expect(report.rowsPlanned).toBe(0);
        expect(writer.writes).toHaveLength(0);
        expect(stream).not.toHaveBeenCalled();
    });

    test('a hole over the maxRows bound is refused before any row is held', async () => {
        await writeLines(Array.from({ length: 8 }, (_, i) => line(i)));
        const writer = new FakeWriter();
        writer.rows = [
            storedRow(0, 0), storedRow(1, 1), storedRow(2, 2),
            storedRow(5, 5), storedRow(6, 6), storedRow(7, 7),
        ];
        const stream = vi.spyOn(ClaudeStorageDetector, 'streamSessionChunks');

        const report = await fillSeqGaps('claude-proj--session', {
            writer, transcriptPath: filePath, apply: true, maxRows: 1,
        });

        expect(report.status).toBe('partial');
        expect(report.gaps).toEqual([
            expect.objectContaining({ from: 3, to: 4, status: 'gap-too-large', rowsPlanned: 0 }),
        ]);
        expect(report.gaps[0].error).toContain('over the 1 bound');
        expect(writer.writes).toHaveLength(0);
        expect(stream).not.toHaveBeenCalled();
    });

    test('a task the store holds no header for is `not-in-store`; a missing transcript is `no-transcript`', async () => {
        await writeLines(Array.from({ length: 8 }, (_, i) => line(i)));
        const missing = new FakeWriter();
        vi.spyOn(missing, 'readMessageRanges').mockResolvedValue([]);

        const notInStore = await fillSeqGaps('claude-proj--session', {
            writer: missing, transcriptPath: filePath, apply: true,
        });

        const writer = new FakeWriter();
        writer.rows = [
            storedRow(0, 0), storedRow(1, 1), storedRow(2, 2),
            storedRow(5, 5), storedRow(6, 6), storedRow(7, 7),
        ];
        const noTranscript = await fillSeqGaps('claude-proj--session', {
            writer, transcriptPath: null, apply: true,
        });

        expect(notInStore.status).toBe('not-in-store');
        expect(noTranscript.status).toBe('no-transcript');
        expect(writer.writes).toHaveLength(0);
    });

    test('a store that does not answer is an error, never "no gaps"', async () => {
        const writer = new FakeWriter();
        vi.spyOn(writer, 'readMessageSeqGaps').mockRejectedValue(new Error('connection refused'));

        const report = await fillSeqGaps('claude-proj--session', {
            writer, transcriptPath: filePath, apply: true,
        });

        expect(report.status).toBe('error');
        expect(report.error).toContain('connection refused');
        expect(report.gaps).toEqual([]);
        expect(writer.writes).toHaveLength(0);
    });

    // ── Review of ms#2150: a single place is not a proof on its own ──
    // The original plan skipped one row inside the span: the store's rows
    // after the hole are one transcript row late (k = 1), so the true L..R
    // distance is N+2 and NO true span exists. A twin of a neighbour then
    // makes ONE false place. The proof is that each neighbour occurs once.

    test('a twin of L right after it is not the span: L occurs twice, ambiguous', async () => {
        // Transcript: msg-0 msg-1 msg-2 [twin of msg-2] msg-3 msg-4 msg-5 msg-6.
        // Store: 0..2, then msg-5 at seq 5 and msg-6 at seq 6 — hole 3..4.
        // The pair (twin of msg-2, msg-5) sits 3 rows apart once: before this
        // review it wrote [msg-3, msg-4] at seq 3..4, where the twin belongs.
        await writeLines([
            line(0), line(1), line(2),
            customLine('user', 'msg-2', 2, 'u-2-twin'),
            line(3), line(4), line(5), line(6),
        ]);
        const writer = new FakeWriter();
        writer.rows = [storedRow(0, 0), storedRow(1, 1), storedRow(2, 2), storedRow(5, 5), storedRow(6, 6)];

        const report = await fillSeqGaps('claude-proj--session', { writer, transcriptPath: filePath, apply: true });

        expect(report.status).toBe('partial');
        expect(report.gaps).toEqual([
            expect.objectContaining({ from: 3, to: 4, status: 'ambiguous-gap', rowsPlanned: 0 }),
        ]);
        expect(report.gaps[0].error).toContain('seq 2 occurs 2 times in the transcript');
        expect(writer.writes).toHaveLength(0);
        expect(writer.rows).toHaveLength(5);
    });

    test('a twin of R right before it is not the span: R occurs twice, ambiguous', async () => {
        // Transcript: msg-0 msg-1 msg-2 msg-3 [skipped] [twin of msg-5] msg-5 msg-6.
        // The pair (msg-2, twin of msg-5) sits 3 rows apart once: before this
        // review it wrote [msg-3, skipped] at seq 3..4, where the twin belongs.
        await writeLines([
            line(0), line(1), line(2), line(3),
            customLine('user', 'skipped', 4, 'u-skipped'),
            customLine('assistant', 'msg-5', 5, 'u-5-twin'),
            line(5), line(6),
        ]);
        const writer = new FakeWriter();
        writer.rows = [storedRow(0, 0), storedRow(1, 1), storedRow(2, 2), storedRow(5, 5), storedRow(6, 6)];

        const report = await fillSeqGaps('claude-proj--session', { writer, transcriptPath: filePath, apply: true });

        expect(report.status).toBe('partial');
        expect(report.gaps).toEqual([
            expect.objectContaining({ from: 3, to: 4, status: 'ambiguous-gap', rowsPlanned: 0 }),
        ]);
        expect(report.gaps[0].error).toContain('seq 5 occurs 2 times in the transcript');
        expect(writer.writes).toHaveLength(0);
        expect(writer.rows).toHaveLength(5);
    });

    test('twins at the same instant around L are refused even where the surroundings match (re-review W1, P1)', async () => {
        // The original plan skipped `skip` inside the span (k = 1). Four
        // identical empty rows straddle L and the span's first row: the false
        // place (span shifted by one) passes both stored context rows. It used
        // to write [s1, skip, s3] at seq 5..7, whose truth is [X, s1, s3].
        const stored = (seq: number, role: 'user' | 'assistant', content: string, at: number): MessageRow =>
            ({ task_id: 'claude-proj--session', message_id: null, seq, role, content, tool_calls: null, ts: ts(at) });
        await writeLines([
            customLine('user', 'm0', 0, 'u0'), customLine('assistant', 'm1', 1, 'u1'),
            customLine('assistant', '', 2, 'u2'), customLine('assistant', '', 2, 'u3'),
            customLine('assistant', '', 2, 'u4'), customLine('assistant', '', 2, 'u5'),
            customLine('user', 's1', 3, 'u6'), customLine('assistant', 'skip', 4, 'u7'), customLine('user', 's3', 5, 'u8'),
            customLine('assistant', 'm6', 6, 'u9'), customLine('user', 'm7', 7, 'u10'), customLine('assistant', 'm8', 8, 'u11'),
        ]);
        const writer = new FakeWriter();
        writer.rows = [
            stored(0, 'user', 'm0', 0), stored(1, 'assistant', 'm1', 1),
            stored(2, 'assistant', '', 2), stored(3, 'assistant', '', 2), stored(4, 'assistant', '', 2),
            stored(8, 'assistant', 'm6', 6), stored(9, 'user', 'm7', 7), stored(10, 'assistant', 'm8', 8),
        ];

        const report = await fillSeqGaps('claude-proj--session', { writer, transcriptPath: filePath, apply: true });

        expect(report.gaps).toEqual([
            expect.objectContaining({ from: 5, to: 7, status: 'ambiguous-gap', rowsPlanned: 0 }),
        ]);
        expect(report.gaps[0].error).toContain('seq 4 occurs 4 times in the transcript');
        expect(writer.writes).toHaveLength(0);
    });

    test('a neighbour the transcript does not hold is gap-unaligned: nothing to place the hole on', async () => {
        await writeLines([line(0), line(1), line(2), line(3), line(4), line(6), line(7)]);
        const writer = new FakeWriter();
        writer.rows = [storedRow(0, 0), storedRow(1, 1), storedRow(2, 2), storedRow(5, 5), storedRow(6, 6), storedRow(7, 7)];

        const report = await fillSeqGaps('claude-proj--session', { writer, transcriptPath: filePath, apply: true });

        expect(report.gaps).toEqual([
            expect.objectContaining({ from: 3, to: 4, status: 'gap-unaligned', rowsPlanned: 0 }),
        ]);
        expect(report.gaps[0].error).toContain('the row stored at seq 5 is not in the transcript');
        expect(writer.writes).toHaveLength(0);
    });

    // The rows AROUND a single pair: a stored row next to the neighbours that
    // does not follow the transcript there refuses the place (conservative —
    // the store's numbering is shifted right beside the hole).

    test('a single pair whose stored row before L differs from the transcript there is gap-unaligned', async () => {
        // An extra row sits between msg-1 and msg-2 in the transcript; the
        // store holds msg-1 at seq 1 and msg-2 at seq 2 all the same.
        await writeLines([
            line(0), line(1), customLine('user', 'extra', 100, 'u-extra'),
            line(2), line(3), line(4), line(5), line(6), line(7),
        ]);
        const writer = new FakeWriter();
        writer.rows = [storedRow(0, 0), storedRow(1, 1), storedRow(2, 2), storedRow(5, 5), storedRow(6, 6), storedRow(7, 7)];

        const report = await fillSeqGaps('claude-proj--session', { writer, transcriptPath: filePath, apply: true });

        expect(report.gaps).toEqual([
            expect.objectContaining({ from: 3, to: 4, status: 'gap-unaligned', rowsPlanned: 0 }),
        ]);
        expect(report.gaps[0].error).toContain('do not match the rows around that place');
        expect(writer.writes).toHaveLength(0);
    });

    test('a single pair whose stored row after R differs from the transcript there is gap-unaligned', async () => {
        await writeLines([
            line(0), line(1), line(2), line(3), line(4), line(5),
            customLine('user', 'extra', 100, 'u-extra'), line(6), line(7),
        ]);
        const writer = new FakeWriter();
        writer.rows = [storedRow(0, 0), storedRow(1, 1), storedRow(2, 2), storedRow(5, 5), storedRow(6, 6), storedRow(7, 7)];

        const report = await fillSeqGaps('claude-proj--session', { writer, transcriptPath: filePath, apply: true });

        expect(report.gaps).toEqual([
            expect.objectContaining({ from: 3, to: 4, status: 'gap-unaligned', rowsPlanned: 0 }),
        ]);
        expect(report.gaps[0].error).toContain('do not match the rows around that place');
        expect(writer.writes).toHaveLength(0);
    });

    test('the SECOND stored row on each side is checked too (CONTEXT_ROWS = 2)', async () => {
        // The extra row sits one step further out than above: the first
        // context row on that side matches, only the second one does not.
        await writeLines([
            line(0), customLine('user', 'extra', 100, 'u-extra'),
            line(1), line(2), line(3), line(4), line(5), line(6), line(7),
        ]);
        const leftWriter = new FakeWriter();
        leftWriter.rows = [storedRow(0, 0), storedRow(1, 1), storedRow(2, 2), storedRow(5, 5), storedRow(6, 6), storedRow(7, 7)];
        const left = await fillSeqGaps('claude-proj--session', { writer: leftWriter, transcriptPath: filePath, apply: true });

        await writeLines([
            line(0), line(1), line(2), line(3), line(4), line(5), line(6),
            customLine('user', 'extra', 100, 'u-extra'), line(7),
        ]);
        const rightWriter = new FakeWriter();
        rightWriter.rows = [storedRow(0, 0), storedRow(1, 1), storedRow(2, 2), storedRow(5, 5), storedRow(6, 6), storedRow(7, 7)];
        const right = await fillSeqGaps('claude-proj--session', { writer: rightWriter, transcriptPath: filePath, apply: true });

        for (const report of [left, right]) {
            expect(report.gaps).toEqual([
                expect.objectContaining({ from: 3, to: 4, status: 'gap-unaligned', rowsPlanned: 0 }),
            ]);
            expect(report.gaps[0].error).toContain('do not match the rows around that place');
        }
        expect(leftWriter.writes).toHaveLength(0);
        expect(rightWriter.writes).toHaveLength(0);
    });

    test('a neighbour with no stored row beyond it (another hole right there) is context-unproven', async () => {
        // Holes 3..4 and 6..7 share the neighbour msg-5: past it on each side
        // there is only the other hole, so neither place can be checked.
        await writeLines(Array.from({ length: 10 }, (_, i) => line(i)));
        const writer = new FakeWriter();
        writer.rows = [storedRow(0, 0), storedRow(1, 1), storedRow(2, 2), storedRow(5, 5), storedRow(8, 8), storedRow(9, 9)];

        const report = await fillSeqGaps('claude-proj--session', { writer, transcriptPath: filePath, apply: true });

        expect(report.status).toBe('partial');
        expect(report.gaps).toEqual([
            expect.objectContaining({ from: 3, to: 4, status: 'context-unproven', rowsPlanned: 0 }),
            expect.objectContaining({ from: 6, to: 7, status: 'context-unproven', rowsPlanned: 0 }),
        ]);
        expect(report.gaps[0].error).toContain('no row at seq 6');
        expect(report.gaps[1].error).toContain('no row at seq 4');
        expect(writer.writes).toHaveLength(0);
    });

    test('a hole whose left neighbour is seq 0 is context-unproven: the store edge leaves nothing to check', async () => {
        await writeLines(Array.from({ length: 6 }, (_, i) => line(i)));
        const writer = new FakeWriter();
        writer.rows = [storedRow(0, 0), storedRow(3, 3), storedRow(4, 4), storedRow(5, 5)];

        const report = await fillSeqGaps('claude-proj--session', { writer, transcriptPath: filePath, apply: true });

        expect(report.status).toBe('partial');
        expect(report.gaps).toEqual([
            expect.objectContaining({ from: 1, to: 2, status: 'context-unproven', rowsPlanned: 0 }),
        ]);
        expect(report.gaps[0].error).toContain('no row at seq -1');
        expect(writer.writes).toHaveLength(0);
    });

    test('a full hole whose FIRST seq holds another writer\'s row is write-failed: the head check proves it', async () => {
        await writeLines(Array.from({ length: 8 }, (_, i) => line(i)));
        const writer = new BoundarySquatWriter(3);
        writer.rows = [storedRow(0, 0), storedRow(1, 1), storedRow(2, 2), storedRow(6, 6), storedRow(7, 7)];

        const report = await fillSeqGaps('claude-proj--session', { writer, transcriptPath: filePath, apply: true });

        expect(report.status).toBe('partial');
        expect(report.gaps).toEqual([
            expect.objectContaining({ from: 3, to: 5, status: 'write-failed', rowsPlanned: 3, rowsLanded: 0 }),
        ]);
        expect(report.gaps[0].error).toContain('they are not the planned rows');
    });

    test('a full hole whose LAST seq holds another writer\'s row is write-failed: the tail check proves it', async () => {
        await writeLines(Array.from({ length: 8 }, (_, i) => line(i)));
        const writer = new BoundarySquatWriter(5);
        writer.rows = [storedRow(0, 0), storedRow(1, 1), storedRow(2, 2), storedRow(6, 6), storedRow(7, 7)];

        const report = await fillSeqGaps('claude-proj--session', { writer, transcriptPath: filePath, apply: true });

        expect(report.status).toBe('partial');
        expect(report.gaps).toEqual([
            expect.objectContaining({ from: 3, to: 5, status: 'write-failed', rowsPlanned: 3, rowsLanded: 3 }),
        ]);
        expect(report.gaps[0].error).toContain('their last row is not the planned one');
    });
});
