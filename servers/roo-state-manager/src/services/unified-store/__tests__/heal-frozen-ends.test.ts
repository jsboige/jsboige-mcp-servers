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
import { NullUnifiedStoreWriter, type UnifiedStoreMessageRange } from '../UnifiedStoreWriter.js';
import { healFrozenSession, healFrozenSessions } from '../heal-frozen-ends.js';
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

    override async readMessageRanges(taskIds: string[]): Promise<UnifiedStoreMessageRange[]> {
        const seqs = this.rows.map(r => r.seq);
        const stamps = this.rows.map(r => r.ts).sort();
        return taskIds.map(task_id => ({
            task_id,
            rows: this.rows.length,
            max_seq: seqs.length ? Math.max(...seqs) : 0,
            first_msg_ts: stamps[0] ?? null,
            last_msg_ts: stamps[stamps.length - 1] ?? null,
            header_last_ts: this.headerLastTs,
            header_msg_count: null,
        }));
    }

    override async readMessageTail(_taskId: string, limit: number): Promise<MessageRow[]> {
        return this.rows.slice(-limit);
    }

    override async upsertMessages(rows: MessageRow[]): Promise<void> {
        this.writes.push(rows);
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
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    });

  test('only the sessions frozen for long enough are processed, the most frozen first', async () => {
    const writer = new FakeWriter();
    // What the store holds, per task. The heal reads the range again AFTER the
    // writes to decide its status (#5266), so the count has to follow what was
    // written — a constant count would make every write look like a failure.
    const rowsPerTask = new Map<string, number>([['a', 10], ['b', 10], ['c', 10]]);
    const range = (taskId: string, lagHours: number): UnifiedStoreMessageRange => ({
      task_id: taskId,
      rows: rowsPerTask.get(taskId) ?? 10,
      max_seq: (rowsPerTask.get(taskId) ?? 10) - 1,
      first_msg_ts: ts(0),
      last_msg_ts: ts(9),
      header_last_ts: new Date(BASE_MS + 9 * 60_000 + lagHours * HOURS).toISOString(),
      header_msg_count: 40,
    });
    vi.spyOn(writer, 'readMessageRanges').mockImplementation(async (taskIds: string[]) =>
      taskIds.map(id => range(id, id === 'a' ? 72 : id === 'b' ? 30 : id === 'c' ? 2 : 48)));
    // Every task is stored as its first 10 rows.
    vi.spyOn(writer, 'readMessageTail').mockImplementation(async () => Array.from({ length: 10 }, (_, i) => storedRow(i, i)));
    vi.spyOn(writer, 'upsertMessages').mockImplementation(async (rows: MessageRow[]) => {
      const taskId = rows[0]?.task_id ?? '';
      rowsPerTask.set(taskId, (rowsPerTask.get(taskId) ?? 0) + rows.length);
    });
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
});
