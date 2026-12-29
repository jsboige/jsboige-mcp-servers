/**
 * #5233 (pt 3) — an unknown bare UUID must not render another task's trace.
 *
 * Measured by po-2024 on 12/12: `summarize` with `source: "claude"` on a bare
 * UUID rendered an empty trace of ANOTHER task, without an error. Cause: the
 * Claude getter fell back to `allLocations` whenever no project matched the id,
 * and `ClaudeStorageDetector.analyzeConversation` aggregates the whole project
 * directory for any id that is not `claude-<project>--<session>` (#2734, #2191).
 * The getter now opens only the project that OWNS the id — the predicate `view`
 * already applies (#852/#937) — and an id of any other shape resolves to
 * « introuvable ».
 *
 * Real JSONL files in a temp dir, real detector, real trace handler: the
 * "before" shape is reproduced by calling the detector directly.
 *
 * @module tools/summary/__tests__/roosync-summarize-bare-uuid
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

import { ClaudeStorageDetector } from '../../../utils/claude-storage-detector.js';
import { RooStorageDetector } from '../../../utils/roo-storage-detector.js';
import { createConversationGetter, handleRooSyncSummarize } from '../roosync-summarize.tool.js';

const SESSION_A = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const SESSION_B = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
const BARE_UUID = 'cccccccc-3333-4333-8333-cccccccccccc';
const PROJECT = 'c--proj-alpha';

const BASE_MS = Date.UTC(2026, 11, 12, 10, 0, 0);
const ts = (i: number) => new Date(BASE_MS + i * 1000).toISOString();

function sessionLines(tag: string, count: number): string {
    return Array.from({ length: count }, (_, i) => JSON.stringify({
        type: i % 2 === 0 ? 'user' : 'assistant',
        message: { role: i % 2 === 0 ? 'user' : 'assistant', content: `${tag}-msg-${i}` },
        timestamp: ts(i),
        uuid: `${tag}-u-${i}`,
    })).join('\n') + '\n';
}

function messageContents(skeleton: { sequence: Array<Record<string, unknown>> }): string[] {
    return skeleton.sequence
        .filter(item => typeof item.role === 'string')
        .map(item => String(item.content ?? ''));
}

describe('#5233 — the Claude getter never opens a project that does not own the id', () => {
    let tempDir: string;

    beforeEach(async () => {
        tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bare-uuid-5233-'));
        const projectDir = path.join(tempDir, PROJECT);
        await fs.mkdir(projectDir, { recursive: true });
        // Two sessions of the same project: 4 + 2 messages.
        await fs.writeFile(path.join(projectDir, `${SESSION_A}.jsonl`), sessionLines('alpha-a', 4), 'utf-8');
        await fs.writeFile(path.join(projectDir, `${SESSION_B}.jsonl`), sessionLines('alpha-b', 2), 'utf-8');

        vi.spyOn(ClaudeStorageDetector, 'detectStorageLocations').mockResolvedValue([{
            path: tempDir,
            type: 'local',
            projectName: PROJECT,
            projectPath: projectDir,
        }]);
        vi.spyOn(RooStorageDetector, 'detectStorageLocations').mockResolvedValue([]);
        vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    });

    test('control — the detector DOES aggregate the project for a bare UUID (the hazard)', async () => {
        // The premise of the bug, on the real detector: any id that is not
        // `claude-<project>--<session>` reads every session of the project.
        const aggregated = await ClaudeStorageDetector.analyzeConversation(
            BARE_UUID,
            path.join(tempDir, PROJECT)
        );

        expect(aggregated).not.toBeNull();
        const contents = messageContents(aggregated!);
        expect(contents).toHaveLength(6); // 4 from session A + 2 from session B
        expect(contents.some(c => c.startsWith('alpha-a-'))).toBe(true);
        expect(contents.some(c => c.startsWith('alpha-b-'))).toBe(true);
    });

    test('summarize source=claude on an unknown bare UUID → « introuvable », project not even opened', async () => {
        const analyze = vi.spyOn(ClaudeStorageDetector, 'analyzeConversation');

        await expect(handleRooSyncSummarize({
            type: 'trace',
            taskId: BARE_UUID,
            source: 'claude',
        } as any)).rejects.toThrow(/introuvable/);

        expect(analyze).not.toHaveBeenCalled();
    });

    test('the getter returns null for the bare UUID — no false trace handed out', async () => {
        const analyze = vi.spyOn(ClaudeStorageDetector, 'analyzeConversation');
        const getter = createConversationGetter('claude', { maxContentLength: 2000 });

        expect(await getter(BARE_UUID)).toBeNull();
        expect(analyze).not.toHaveBeenCalled();
    });

    test('a well-formed id whose project is unknown → null too (no all-locations fallback)', async () => {
        const analyze = vi.spyOn(ClaudeStorageDetector, 'analyzeConversation');
        const getter = createConversationGetter('claude', { maxContentLength: 2000 });

        expect(await getter(`claude-c--proj-unknown--${SESSION_A}`)).toBeNull();
        expect(analyze).not.toHaveBeenCalled();
    });

    test('regression — the per-session id opens ONLY its own session', async () => {
        const getter = createConversationGetter('claude', { maxContentLength: 2000 });

        const skeleton = await getter(`claude-${PROJECT}--${SESSION_A}`);

        expect(skeleton).not.toBeNull();
        const contents = messageContents(skeleton!);
        expect(contents).toHaveLength(4);
        expect(contents.every(c => c.startsWith('alpha-a-'))).toBe(true);
        expect(contents.some(c => c.startsWith('alpha-b-'))).toBe(false);
    });

    test('the per-session id still renders a trace through handleRooSyncSummarize', async () => {
        const out = await handleRooSyncSummarize({
            type: 'trace',
            taskId: `claude-${PROJECT}--${SESSION_B}`,
            source: 'claude',
        } as any);

        expect(typeof out).toBe('string');
        expect(out).not.toMatch(/introuvable/);
        // Session B only — 2 messages; the aggregated project would report 6.
        expect(out).toMatch(/Nombre total d'échanges :\*\* 2\b/);
    });
});
