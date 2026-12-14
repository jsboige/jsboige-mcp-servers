/**
 * The CLI answers what the MCP tool answers (#5344) — the pilot's whole premise.
 *
 * @module cli/__tests__/conversation-browser.parity
 * @issue roo-extensions#5344
 *
 * Same fixture, same cache, two doors: `runConversationBrowser` (the CLI) and
 * `handleConversationBrowser` (what the MCP tool dispatches through). The text
 * must be identical, byte for byte, for a list, a view and a refusal. The real
 * handlers run; only the seat's own storage is kept out (no disk scan, no
 * storage location), so the answer depends on the fixture alone.
 *
 * The last test is the read-only proof at the tool's level: the CLI call never
 * starts the #3721 ghost eviction, the MCP call on the same cache still does.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

const { mockEvict } = vi.hoisted(() => ({
    mockEvict: vi.fn(async () => ({ evicted: [], skippedRemote: 0, failOpenRoo: true, failOpenClaude: true }))
}));

vi.mock('../../tools/task/disk-scanner.js', () => ({
    scanDiskForNewTasks: vi.fn(() => Promise.resolve([])),
    evictGoneLocalTasks: (...args: unknown[]) => mockEvict(...args)
}));

import { RooStorageDetector } from '../../utils/roo-storage-detector.js';
import { ClaudeStorageDetector } from '../../utils/claude-storage-detector.js';
import type { StoredConversation } from '../../services/unified-store/types.js';
import { handleConversationBrowser } from '../../tools/conversation/conversation-browser.js';
import { GHOST_EVICTION_GUARD_ENV, runConversationBrowser } from '../conversation-browser.js';

const at = (hour: number) => `2025-01-01T${String(hour).padStart(2, '0')}:00:00.000Z`;

function skeleton(
    taskId: string,
    parentTaskId: string | undefined,
    title: string,
    lastActivity: string,
    content: string,
    totalSize = 100
): StoredConversation {
    return {
        taskId,
        parentTaskId,
        metadata: {
            title,
            lastActivity,
            createdAt: lastActivity,
            messageCount: 1,
            actionCount: 0,
            totalSize
        },
        sequence: [{ role: 'user', content, timestamp: lastActivity, isTruncated: false }]
    };
}

/** Three roots — by activity and by size, not in the same order — and two children of the first. */
function fixture(): Map<string, StoredConversation> {
    return new Map([
        ['root', skeleton('root', undefined, 'Root Task', at(10), 'root content', 100)],
        ['child1', skeleton('child1', 'root', 'Child 1', at(11), 'child1 content', 50)],
        ['child2', skeleton('child2', 'root', 'Child 2', at(12), 'child2 content', 60)],
        ['second', skeleton('second', undefined, 'Second Task', at(9), 'second content', 10)],
        ['third', skeleton('third', undefined, 'Third Task', at(13), 'third content', 20)]
    ]);
}

const textOf = (result: CallToolResult): string =>
    result.content.map((item) => (item.type === 'text' ? item.text : '')).join('\n');

type Listed = { taskId: string; children?: { taskId: string }[]; childrenCount?: number };
const listOf = (result: CallToolResult): Listed[] => (JSON.parse(textOf(result)) as { conversations: Listed[] }).conversations;
const idsOf = (result: CallToolResult): string[] => listOf(result).map((conversation) => conversation.taskId);

describe('#5344 — the rsm CLI answers what the MCP tool answers', () => {
    beforeEach(() => {
        mockEvict.mockClear();
        delete process.env[GHOST_EVICTION_GUARD_ENV];
        // The seat's own storage stays out: the answer depends on the fixture alone.
        vi.spyOn(RooStorageDetector, 'detectStorageLocations').mockResolvedValue([]);
        vi.spyOn(ClaudeStorageDetector, 'detectStorageLocations').mockResolvedValue([]);
    });

    afterEach(() => {
        vi.restoreAllMocks();
        delete process.env[GHOST_EVICTION_GUARD_ENV];
    });

    it('list: the same text, with the conversations in it', async () => {
        const viaCli = await runConversationBrowser('list', { limit: 10 }, fixture());
        const viaMcp = await handleConversationBrowser({ action: 'list', limit: 10 }, fixture(), async () => {});

        expect(textOf(viaCli)).toBe(textOf(viaMcp));
        expect(viaCli.isError).toBe(viaMcp.isError);
        // Not two identical error messages: a real answer — most recent first,
        // children nested under their parent as in the MCP tool's own list.
        expect(idsOf(viaCli)).toEqual(['third', 'root', 'second']);
        const root = listOf(viaCli)[1];
        expect(root?.childrenCount).toBe(2);
        expect(root?.children?.map((child) => child.taskId).sort()).toEqual(['child1', 'child2']);
    });

    it.each([
        [{ sortBy: 'totalSize', sortOrder: 'asc' }, ['second', 'third', 'root']],
        [{ limit: 2 }, ['third', 'root']],
        [{ machineId: 'nowhere' }, []]
    ])('list %j: the same text', async (args, ids) => {
        const viaCli = await runConversationBrowser('list', args, fixture());
        const viaMcp = await handleConversationBrowser({ action: 'list', ...args }, fixture(), async () => {});

        expect(textOf(viaCli)).toBe(textOf(viaMcp));
        expect(viaCli.isError).not.toBe(true);
        expect(idsOf(viaCli)).toEqual(ids);
    });

    it('view: the same text, with the conversation chain in it', async () => {
        const viaCli = await runConversationBrowser('view', { task_id: 'child1', view_mode: 'chain' }, fixture());
        const viaMcp = await handleConversationBrowser(
            { action: 'view', task_id: 'child1', view_mode: 'chain' },
            fixture(),
            async () => {}
        );

        expect(textOf(viaCli)).toBe(textOf(viaMcp));
        expect(viaCli.isError).not.toBe(true);
        expect(textOf(viaCli)).toContain('Task: Root Task');
        expect(textOf(viaCli)).toContain('Task: Child 1');
        expect(textOf(viaCli)).not.toContain('Task: Child 2');
    });

    it('a refusal is the same refusal (#3187)', async () => {
        const viaCli = await runConversationBrowser('view', { task_id: 'child1', view_mode: 'wide' as never }, fixture());
        const viaMcp = await handleConversationBrowser(
            { action: 'view', task_id: 'child1', view_mode: 'wide' as never },
            fixture(),
            async () => {}
        );

        expect(viaCli.isError).toBe(true);
        expect(textOf(viaCli)).toBe(textOf(viaMcp));
        expect(textOf(viaCli)).toContain('Valeur invalide pour "view_mode"');
    });

    it('read-only: the CLI call never evicts ghosts, while the MCP call on the same cache does (#3721)', async () => {
        // CLI first: the tool module's 60 s cooldown must not be the reason nothing is evicted.
        await runConversationBrowser('list', {}, fixture());
        expect(process.env[GHOST_EVICTION_GUARD_ENV]).toBe('off');
        expect(mockEvict).not.toHaveBeenCalled();

        delete process.env[GHOST_EVICTION_GUARD_ENV];
        await handleConversationBrowser({ action: 'list' }, fixture(), async () => {});
        expect(mockEvict).toHaveBeenCalledTimes(1);
    });
});
