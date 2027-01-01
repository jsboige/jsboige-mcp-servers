/**
 * rx#6061 — the heal measures the headers that announce less than the store
 * holds, and raises them when it writes.
 *
 * The header of a session whose skeleton was read through a window (#4352 g9)
 * announces the extract's count (2 162) for 46 099 stored rows. The heal's
 * measure pass already reads every session's range — the header's count and
 * the stored top are in hand — so the measure costs nothing and the raise is a
 * write, behind `--apply`.
 *
 * Real transcript in a temp dir, in-memory writer.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { NullUnifiedStoreWriter, type UnifiedStoreMessageRange, type UnifiedStoreSeqRange } from '../UnifiedStoreWriter.js';
import { healFrozenSessions } from '../heal-frozen-ends.js';
import type { MessageRow } from '../types.js';

const BASE_MS = Date.UTC(2026, 0, 1, 0, 0, 0);
const ts = (i: number) => new Date(BASE_MS + i * 60_000).toISOString();

function storedRow(seq: number, i: number): MessageRow {
    const role = i % 2 === 0 ? 'user' : 'assistant';
    return { task_id: 'claude-proj--session', message_id: null, seq, role, content: `msg-${i}`, tool_calls: null, ts: ts(i) };
}

/** The writer the heal needs: an in-memory `messages` table and one header. */
class FakeWriter extends NullUnifiedStoreWriter {
    rows: MessageRow[] = [];
    headerMsgCount: number | null = null;
    headerLastTs: string | null = null;
    /** What the raise was asked for, and what it answered. */
    raised: string[] = [];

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
            header_msg_count: this.headerMsgCount,
        }));
    }

    override async raiseHeaderMessageCount(taskId: string): Promise<number | null> {
        this.raised.push(taskId);
        const stored = this.rows.length ? Math.max(...this.rows.map(r => r.seq)) + 1 : 0;
        if (this.headerMsgCount !== null && stored <= this.headerMsgCount) return null;
        this.headerMsgCount = stored;
        return stored;
    }

    override async upsertMessages(rows: MessageRow[]): Promise<void> {
        // The real writer upserts by (task_id, seq) — the dense-run rule (#5322).
        for (const row of rows) {
            const at = this.rows.findIndex(r => r.task_id === row.task_id && r.seq === row.seq);
            if (at >= 0) this.rows[at] = row;
            else this.rows.push(row);
        }
    }

    override async readMessageTail(taskId: string, limit: number): Promise<MessageRow[]> {
        return this.rows.filter(row => row.task_id === taskId).sort((a, b) => a.seq - b.seq).slice(-limit);
    }

    override async readMessageSeqRange(taskId: string, fromSeq: number, toSeq: number): Promise<UnifiedStoreSeqRange> {
        const rows = this.rows
            .filter(row => row.task_id === taskId && row.seq >= fromSeq && row.seq <= toSeq)
            .sort((a, b) => a.seq - b.seq);
        return { rows: rows.length, first: rows[0] ?? null, last: rows[rows.length - 1] ?? null };
    }
}

describe('rx#6061 — the heal measures and raises the announced count', () => {
    let tempDir: string;
    let transcriptPath: string;

    beforeEach(async () => {
        tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'heal-6061-'));
        transcriptPath = path.join(tempDir, 'session.jsonl');
        const lines = Array.from({ length: 60 }, (_, i) => JSON.stringify({
            type: i % 2 === 0 ? 'user' : 'assistant',
            message: { role: i % 2 === 0 ? 'user' : 'assistant', content: `msg-${i}` },
            timestamp: ts(i),
            uuid: `u-${i}`,
        }));
        await fs.writeFile(transcriptPath, lines.join('\n') + '\n', 'utf-8');
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    });

    function writerWith(rows: number, headerMsgCount: number | null): FakeWriter {
        const writer = new FakeWriter();
        writer.rows = Array.from({ length: rows }, (_, i) => storedRow(i, i));
        writer.headerMsgCount = headerMsgCount;
        writer.headerLastTs = ts(59);
        return writer;
    }

    test('a header announcing less than the stored rows is measured, and raised when it writes', async () => {
        const writer = writerWith(50, 10);

        const { totals } = await healFrozenSessions({
            writer,
            taskIds: ['claude-proj--session'],
            resolveTranscript: () => transcriptPath,
            apply: true,
            // Asked for by name (the CLI's --task): the lag floor is skipped.
            explicitTasks: true,
        });

        expect(totals.headersUnderAnnounced).toEqual([
            { taskId: 'claude-proj--session', announced: 10, stored: 50 },
        ]);
        // Raised once by the measure (10 → 50), before the heal wrote its rows.
        expect(totals.headersRaised).toBe(1);
        expect(writer.raised).toContain('claude-proj--session');
        // After the heal wrote the end (50 → 60 rows), the header announces
        // exactly what the store holds — the count the heal's own write raised.
        expect(totals.byStatus.healed).toBe(1);
        expect(writer.rows).toHaveLength(60);
        expect(writer.headerMsgCount).toBe(60);
    });

    test('a dry run measures the header and writes nothing', async () => {
        const writer = writerWith(50, 10);

        const { totals } = await healFrozenSessions({
            writer,
            taskIds: ['claude-proj--session'],
            resolveTranscript: () => transcriptPath,
        });

        expect(totals.headersUnderAnnounced).toHaveLength(1);
        expect(totals.headersRaised).toBe(0);
        expect(writer.raised).toEqual([]);
        expect(writer.headerMsgCount).toBe(10);
    });

    test('a header announcing at least the stored rows is left alone', async () => {
        const writer = writerWith(50, 50);

        const { totals } = await healFrozenSessions({
            writer,
            taskIds: ['claude-proj--session'],
            resolveTranscript: () => transcriptPath,
            apply: true,
        });

        expect(totals.headersUnderAnnounced).toEqual([]);
        expect(totals.headersRaised).toBe(0);
        expect(writer.raised).toEqual([]);
    });
});
