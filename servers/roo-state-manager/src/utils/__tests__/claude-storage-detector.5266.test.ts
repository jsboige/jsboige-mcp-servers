/**
 * #5266 — the order a transcript is written in, and a way to read all of it.
 *
 * A Claude Code transcript is append-only, but its timestamps are not monotone
 * (a compaction appends entries carrying an older timestamp). `fileOrder` tags
 * each message with its position in the file so the store can keep that order,
 * and `streamSessionChunks` reads a whole transcript in bounded chunks — the
 * windowed skeleton cannot say what the store missed between two windows.
 *
 * Real files in a temp dir.
 *
 * @module utils/__tests__/claude-storage-detector.5266.test
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { ClaudeStorageDetector } from '../claude-storage-detector.js';

const BASE_MS = Date.UTC(2026, 0, 1, 0, 0, 0);
const ts = (i: number) => new Date(BASE_MS + i * 1000).toISOString();

function messageLine(i: number, timestamp: string = ts(i)): string {
    const role = i % 2 === 0 ? 'user' : 'assistant';
    return JSON.stringify({
        type: role,
        message: { role, content: `msg-${i}` },
        timestamp,
        uuid: `u-${i}`,
    });
}

/** A tool result that continues the assistant message before it. */
function toolResultLine(i: number): string {
    return JSON.stringify({
        type: 'tool_result',
        timestamp: ts(i),
        uuid: `r-${i}`,
        toolResult: { name: 'read_file', result: { ok: true } },
    });
}

function messages(skeleton: { sequence: Array<Record<string, unknown>> }): Array<Record<string, unknown>> {
    return skeleton.sequence.filter(item => typeof item.role === 'string');
}

function marker(item: { content?: unknown }): number {
    return Number(/^msg-(\d+)$/.exec(String(item.content ?? ''))?.[1]);
}

describe('ClaudeStorageDetector — #5266 file order and whole-file streaming', () => {
    let tempDir: string;
    let projectDir: string;
    let filePath: string;

    beforeEach(async () => {
        tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-5266-'));
        projectDir = path.join(tempDir, 'c--5266-project');
        await fs.mkdir(projectDir, { recursive: true });
        filePath = path.join(projectDir, 'session.jsonl');
        vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(async () => {
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    });

    async function writeSession(lines: string[]): Promise<void> {
        await fs.writeFile(filePath, lines.join('\n') + '\n', 'utf-8');
    }

    it('tags every message with its position in the file', async () => {
        await writeSession(Array.from({ length: 40 }, (_, i) => messageLine(i)));

        const skeleton = await ClaudeStorageDetector.analyzeConversation('claude-c--5266-project--session', projectDir);

        const tagged = messages(skeleton!);
        expect(tagged).toHaveLength(40);
        expect(tagged.map(m => m.fileOrder)).toEqual(Array.from({ length: 40 }, (_, i) => i));
    });

    it('a windowed skeleton keeps the FILE order of the entries it kept', async () => {
        // 3 000 entries; the window is shrunk so the file is read as head + tail.
        const n = 3_000;
        const lines = Array.from({ length: n }, (_, i) => messageLine(i));
        // The last entry carries an OLD timestamp (what a compaction appends):
        // by timestamp it sorts early, by file position it is the last.
        lines[n - 1] = messageLine(n - 1, ts(3));
        await writeSession(lines);
        vi.stubEnv('CLAUDE_SKELETON_TAIL_WINDOW_BYTES', String(16 * 1024));

        const skeleton = await ClaudeStorageDetector.analyzeConversation('claude-c--5266-project--session', projectDir);
        expect(skeleton).not.toBeNull();

        const tagged = messages(skeleton!);
        expect(tagged.length).toBeLessThan(n);
        expect(tagged.length).toBeGreaterThan(50);
        // fileOrder is the position among the KEPT entries, 0..kept-1.
        expect(tagged.map(m => m.fileOrder).sort((a, b) => Number(a) - Number(b)))
            .toEqual(tagged.map((_, i) => i));
        // Sorted by fileOrder the late entry is last, though its timestamp is early.
        const byFile = [...tagged].sort((a, b) => Number(a.fileOrder) - Number(b.fileOrder));
        expect(marker(byFile[byFile.length - 1])).toBe(n - 1);
        // The sequence every other consumer reads is still sorted by timestamp.
        for (let i = 1; i < tagged.length; i++) {
            expect(Date.parse(String(tagged[i].timestamp))).toBeGreaterThanOrEqual(Date.parse(String(tagged[i - 1].timestamp)));
        }
    });

    it('streamSessionChunks reads the WHOLE file, the omitted middle included', async () => {
        const n = 3_000;
        await writeSession(Array.from({ length: n }, (_, i) => messageLine(i)));
        vi.stubEnv('CLAUDE_SKELETON_TAIL_WINDOW_BYTES', String(16 * 1024));

        // The windowed skeleton omits the middle — that is the point of the window.
        const skeleton = await ClaudeStorageDetector.analyzeConversation('claude-c--5266-project--session', projectDir);
        expect(messages(skeleton!).length).toBeLessThan(n);

        const chunks: number[][] = [];
        const stream = await ClaudeStorageDetector.streamSessionChunks(
            filePath,
            { chunkEntries: 1_000 },
            (sequence) => { chunks.push(sequence.filter(item => typeof (item as { role?: unknown }).role === 'string').map(item => marker(item as { content?: unknown }))); }
        );

        expect(stream.entries).toBe(n);
        expect(stream.invalid).toBe(0);
        expect(stream.complete).toBe(true);
        expect(chunks).toHaveLength(3);
        expect(chunks.flat()).toEqual(Array.from({ length: n }, (_, i) => i));
    });

    it('a chunk is never cut between a message and the action that continues it', async () => {
        // 99 messages, then a message followed by its tool result at the cut.
        const lines = Array.from({ length: 99 }, (_, i) => messageLine(i));
        lines.push(messageLine(99));
        lines.push(toolResultLine(99));
        lines.push(messageLine(100), messageLine(101));
        await writeSession(lines);

        const chunks: Array<Array<Record<string, unknown>>> = [];
        await ClaudeStorageDetector.streamSessionChunks(filePath, { chunkEntries: 100 }, (sequence) => {
            chunks.push(sequence as Array<Record<string, unknown>>);
        });

        expect(chunks.length).toBeGreaterThanOrEqual(2);
        const first = chunks[0];
        // msg-99 and its action travel together.
        expect(first.some(item => marker(item) === 99)).toBe(true);
        expect(first.some(item => item.type === 'tool')).toBe(true);
        // The next chunk starts with a message, not with an orphan action.
        expect(typeof chunks[1][0].role).toBe('string');
    });

    it('onChunk returning false stops the stream and reports it incomplete', async () => {
        await writeSession(Array.from({ length: 250 }, (_, i) => messageLine(i)));

        let seen = 0;
        const stream = await ClaudeStorageDetector.streamSessionChunks(filePath, { chunkEntries: 100 }, () => {
            seen++;
            return seen < 2;
        });

        expect(seen).toBe(2);
        expect(stream.complete).toBe(false);
        expect(stream.entries).toBeLessThan(250);
        expect(stream.entries).toBeGreaterThanOrEqual(200);
    });
});
