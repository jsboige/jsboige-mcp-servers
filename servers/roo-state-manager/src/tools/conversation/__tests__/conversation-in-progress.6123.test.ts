/**
 * rx#6123 — a conversation in progress is read as it is now, not as it was at the
 * first call.
 *
 * `view` keeps what it read in the shared cache and served every later call from
 * it: on 02/01 the last entry of a live session stayed at 11:39:18Z through three
 * calls while its transcript was written at 11:45:30Z. `summarize` without a
 * `source` read that same copy, cut at 400 characters per message (53 KB for a
 * trace of 215 KB) and without the store's count.
 *
 * Real transcripts on disk, the real detector, view, summarize and registry; only
 * the store's reader and the Roo directories are replaced.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

const { getConversation, getMessages } = vi.hoisted(() => ({
    getConversation: vi.fn(),
    getMessages: vi.fn(),
}));

vi.mock('../../../services/unified-store/reader-factory.js', () => ({
    getUnifiedStoreReader: () => ({
        isNull: () => false,
        init: async () => undefined,
        getConversation,
        getMessages,
    }),
    resetReaderInstance: vi.fn(),
}));

vi.mock('../../../utils/roo-storage-detector.js', () => ({
    RooStorageDetector: class {
        static detectStorageLocations = vi.fn(async () => []);
        static analyzeConversation = vi.fn(async () => null);
    },
}));

import { registerCallToolHandler } from '../../registry.js';
import { refreshCachedCopy, STORE_PROBE_BUDGET_MS } from '../cached-copy.js';
import { ClaudeStorageDetector } from '../../../utils/claude-storage-detector.js';
import { PG_DATA_SOURCE } from '../../../services/unified-store/conversation-list-store.js';
import type { StoredConversation } from '../../../services/unified-store/types.js';

const SESSION = 'aaaabbbb-cccc-dddd-eeee-ffff00006123';
const PROJECT = 'c--project-6123';
const TASK = `claude-${PROJECT}--${SESSION}`;
const REMOTE = 'claude-d--elsewhere--11112222-3333-4444-5555-666677778888';
const BASE_MS = Date.UTC(2027, 0, 2, 11, 0, 0);
const at = (i: number) => new Date(BASE_MS + i * 1000).toISOString();

const line = (i: number, content: string): string => {
    const role = i % 2 === 0 ? 'user' : 'assistant';
    return JSON.stringify({ type: role, message: { role, content }, timestamp: at(i), uuid: `u-${i}` }) + '\n';
};

describe('rx#6123 — a conversation in progress', () => {
    let tempDir: string;
    let transcript: string;
    let cache: Map<string, StoredConversation>;
    let call: (args: Record<string, unknown>) => Promise<string>;
    let analyze: ReturnType<typeof vi.spyOn>;

    beforeEach(async () => {
        tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'in-progress-6123-'));
        const projectPath = path.join(tempDir, PROJECT);
        await fs.mkdir(projectPath, { recursive: true });
        transcript = path.join(projectPath, `${SESSION}.jsonl`);
        await fs.writeFile(transcript, [0, 1, 2].map(i => line(i, `entry-${i}`)).join(''), 'utf-8');

        vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(ClaudeStorageDetector, 'detectStorageLocations').mockResolvedValue([
            { path: tempDir, type: 'local', projectName: PROJECT, projectPath },
        ] as any);
        analyze = vi.spyOn(ClaudeStorageDetector, 'analyzeConversation');
        vi.stubEnv('UNIFIED_STORE_PG_URL', 'postgres://test:test@localhost:5432/test');
        getConversation.mockReset().mockResolvedValue(null);
        getMessages.mockReset().mockResolvedValue([]);

        // What the discovery leaves: a header, no sequence yet.
        cache = new Map<string, StoredConversation>([[TASK, {
            taskId: TASK,
            metadata: { title: 'live', messageCount: 3, actionCount: 0, totalSize: 0, source: 'claude-code', dataSource: 'claude' } as any,
            sequence: [],
        }]]);
        const server = { setRequestHandler: vi.fn() };
        registerCallToolHandler(
            server as any,
            { conversationCache: cache, qdrantIndexQueue: new Set(), isQdrantIndexingEnabled: false, xmlExporterService: {}, exportConfigManager: {} } as any,
            vi.fn(async () => ({ content: [] })) as any,
            vi.fn(async () => {}) as any,
            vi.fn(async () => true) as any,
        );
        const handler = server.setRequestHandler.mock.calls[0][1];
        call = async (args) => {
            const result = await handler({ params: { name: 'conversation_browser', arguments: args } });
            return (result.content ?? []).map((c: any) => c.text ?? '').join('\n');
        };
    });

    afterEach(async () => {
        vi.useRealTimers();
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    });

    const view = (task: string = TASK) => call({ action: 'view', task_id: task, view_mode: 'single', detail_level: 'summary' });

    describe('view of a local session', () => {
        test('the entries written since the last call are served, and the answer says it read again', async () => {
            expect(await view()).toContain('entry-2');

            await fs.appendFile(transcript, line(3, 'written-since'), 'utf-8');
            const second = await view();

            expect(second).toContain('written-since');
            expect(second).toContain('Conversation relue : elle a grandi depuis la lecture précédente (3 → 4 entrées).');
            // Read whole: nothing moved, the earlier positions still hold.
            expect(second).not.toContain('ont glissé');
        }, 60_000);

        test('an unchanged transcript is not read again, and nothing is announced', async () => {
            await view();
            const reads = analyze.mock.calls.length;

            const second = await view();

            expect(analyze.mock.calls.length).toBe(reads);
            expect(second).toContain('entry-2');
            expect(second).not.toContain('Conversation relue');
        }, 60_000);

        test('a long transcript: the answer says that the positions of its last part moved', async () => {
            vi.stubEnv('CLAUDE_SKELETON_TAIL_WINDOW_BYTES', String(8 * 1024));
            await fs.writeFile(transcript, Array.from({ length: 1_000 }, (_, i) => line(i, `entry-${i}`)).join(''), 'utf-8');
            getConversation.mockResolvedValue({ task_id: TASK, msg_count: 1_000 });
            expect(await view()).toContain('Messages: 1000');

            await fs.appendFile(transcript, line(1_000, 'written-since'), 'utf-8');
            getConversation.mockResolvedValue({ task_id: TASK, msg_count: 1_001 });
            const second = await view();

            expect(second).toContain('written-since');
            expect(second).toContain('Messages: 1001');
            expect(second).toContain('ont glissé');
            // Its entries are a fixed count: the growth is told in bytes, and it is a growth.
            const [, from, to] = /\((\d+) → (\d+) octets\)/.exec(second) ?? [];
            expect(Number(to)).toBeGreaterThan(Number(from));
            expect(second).toContain('messageTimestamp');
        }, 60_000);
    });

    describe('view of a session of the store', () => {
        const row = (count: number) => ({
            task_id: REMOTE, machine_id: 'myia-po-2026', harness: 'claude', workspace: 'd:/elsewhere', parent_task_id: null,
            title: 'remote', first_ts: at(0), last_ts: at(count), msg_count: count, metadata: {},
        });
        const messages = (count: number) => Array.from({ length: count }, (_, i) => ({
            task_id: REMOTE, seq: i, role: i % 2 === 0 ? 'user' : 'assistant', content: `remote-${i}`, ts: at(i), tool_calls: null,
        }));
        const stored = (count: number) => {
            getConversation.mockResolvedValue(row(count));
            getMessages.mockResolvedValue(messages(count));
        };

        test('every call says where the text comes from; the body is read again only when the store holds more', async () => {
            stored(2);
            expect(await view(REMOTE)).toContain('Source: unified store (PG, machine myia-po-2026)');
            expect(getMessages).toHaveBeenCalledTimes(1);

            const second = await view(REMOTE);
            expect(second).toContain('Source: unified store (PG, machine myia-po-2026)');
            expect(second).not.toContain('Conversation relue');
            expect(getMessages).toHaveBeenCalledTimes(1);

            stored(3);
            const third = await view(REMOTE);
            expect(third).toContain('remote-2');
            expect(third).toContain('Conversation relue : elle a grandi depuis la lecture précédente (2 → 3 entrées).');
            expect(getMessages).toHaveBeenCalledTimes(2);
        }, 60_000);

        test('a store that does not answer: the copy is served within the budget and called a copy', async () => {
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
            getConversation.mockReturnValue(new Promise(() => {}));
            const copy = {
                taskId: REMOTE,
                metadata: { messageCount: 2, actionCount: 0, totalSize: 0, machineId: 'myia-po-2026', dataSource: PG_DATA_SOURCE, createdAt: at(0), lastActivity: at(2) },
                sequence: [{ role: 'user', content: 'remote-0', timestamp: at(0), isTruncated: false }],
            } as unknown as StoredConversation;

            const pending = refreshCachedCopy(copy, new Map());
            await vi.advanceTimersByTimeAsync(STORE_PROBE_BUDGET_MS);
            const served = await pending;

            expect(served.task).toBe(copy);
            expect(served.notice).toContain('il peut être en retard');
        }, 60_000);
    });

    describe('summarize without a source', () => {
        const trace = () => call({ action: 'summarize', summarize_type: 'trace', taskId: TASK, detailLevel: 'Full' });

        test('reads the transcript at each call, with the text of its messages', async () => {
            const long = `start-${'x'.repeat(1_500)}-end`;
            await fs.appendFile(transcript, line(3, long), 'utf-8');
            await view(); // the copy of the cache exists, cut at 400 characters
            expect(await trace()).toContain(long);

            await fs.appendFile(transcript, line(4, 'written-since'), 'utf-8');
            expect(await trace()).toContain('written-since');
        }, 60_000);

        test('gives the count of the store for a long session, and leaves the copy of `view` alone', async () => {
            vi.stubEnv('CLAUDE_SKELETON_TAIL_WINDOW_BYTES', String(8 * 1024));
            await fs.writeFile(transcript, Array.from({ length: 1_000 }, (_, i) => line(i, `entry-${i}`)).join(''), 'utf-8');
            getConversation.mockResolvedValue({ task_id: TASK, msg_count: 1_000 });

            expect(await trace()).toContain('la conversation compte 1000 messages');
            expect(cache.get(TASK)!.sequence).toHaveLength(0);
            expect(await view()).toContain('Messages: 1000');
        }, 60_000);
    });
});
