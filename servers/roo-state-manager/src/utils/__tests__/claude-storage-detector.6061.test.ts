/**
 * rx#6061 — a skeleton that read only part of its source says so.
 *
 * The count a Claude skeleton announces was the count of its EXTRACT: a file
 * past the window (#4352 g9) is read as its head plus its last window, and the
 * extract's 2 162 messages were announced for a session of 46 099 (ai-01,
 * 01/01). The detector cannot know the real size — the file is not read whole,
 * on purpose — but it can say that its count is a floor, and the store (the
 * only place that holds the session) then replaces it.
 *
 * These tests pin the flag. On `main` the field does not exist: they fail.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { ClaudeStorageDetector } from '../claude-storage-detector.js';

const BASE_MS = Date.UTC(2026, 9, 1, 0, 0, 0);
const ts = (i: number) => new Date(BASE_MS + i * 1000).toISOString();

function messageLine(i: number): string {
    const role = i % 2 === 0 ? 'user' : 'assistant';
    return JSON.stringify({
        type: role,
        message: { role, content: `msg-${i}` },
        timestamp: ts(i),
        uuid: `u-${i}`,
    });
}

describe('ClaudeStorageDetector — rx#6061 the count of a partial read is a floor', () => {
    let tempDir: string;
    let projectDir: string;

    beforeEach(async () => {
        tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-6061-'));
        projectDir = path.join(tempDir, 'c--project-6061');
        await fs.mkdir(projectDir, { recursive: true });
        vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(async () => {
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    });

    async function writeSession(lines: string[]): Promise<string> {
        const filePath = path.join(projectDir, 'session.jsonl');
        await fs.writeFile(filePath, lines.join('\n') + '\n', 'utf-8');
        return filePath;
    }

    it('a file read whole announces its own count, with no flag', async () => {
        const n = 400;
        await writeSession(Array.from({ length: n }, (_, i) => messageLine(i)));

        const skeleton = await ClaudeStorageDetector.analyzeConversation('rsm-6061', projectDir);

        expect(skeleton).not.toBeNull();
        expect(skeleton!.metadata.messageCount).toBe(n);
        expect(skeleton!.metadata.partialRead).toBeUndefined();
    });

    it('a file past the window is flagged: its count is the extract, not the session', async () => {
        const n = 5_000;
        const lines = Array.from({ length: n }, (_, i) => messageLine(i));
        await writeSession(lines);
        const size = (await fs.stat(path.join(projectDir, 'session.jsonl'))).size;
        vi.stubEnv('CLAUDE_SKELETON_TAIL_WINDOW_BYTES', String(64 * 1024));
        expect(size).toBeGreaterThan(4 * 64 * 1024);

        const skeleton = await ClaudeStorageDetector.analyzeConversation('rsm-6061', projectDir);

        expect(skeleton).not.toBeNull();
        // The flag: the count is a floor.
        expect(skeleton!.metadata.partialRead).toBe(true);
        // The count is what was READ — the session holds more, and nothing here
        // pretends otherwise.
        expect(skeleton!.metadata.messageCount).toBeLessThan(n);
        expect(skeleton!.metadata.messageCount).toBeGreaterThan(0);
    });

    it('a file past the entry cap (the ring buffer) is flagged too', async () => {
        // Under the byte window, over the 20 000 entries the skeleton keeps.
        const n = 25_000;
        await writeSession(Array.from({ length: n }, (_, i) => messageLine(i)));

        const skeleton = await ClaudeStorageDetector.analyzeConversation('rsm-6061', projectDir);

        expect(skeleton).not.toBeNull();
        expect(skeleton!.metadata.partialRead).toBe(true);
        expect(skeleton!.metadata.messageCount).toBeLessThan(n);
        // The tail is still there: the session's last activity is not lost.
        expect(skeleton!.metadata.lastActivity).toBe(ts(n - 1));
    });
});
