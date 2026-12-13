/**
 * #5344 — `RSM_LIST_GHOST_EVICTION=off`: a one-shot process never rewrites the
 * skeleton index.
 *
 * The `rsm` CLI (pilot F3) reuses the list handler, whose background hygiene
 * (#3721) evicts ghost sessions and rewrites `_skeleton_index.json` when it
 * evicted any. The variable switches that off for the process that sets it.
 * An MCP host never sets it: its eviction must be exactly what it was.
 *
 * The `off` case runs FIRST: the tool module keeps a 60 s cooldown between two
 * evictions, and the unset case must meet a module that has not evicted yet.
 *
 * @module tools/conversation/__tests__/list-conversations-ghost-eviction-guard
 * @issue roo-extensions#5344
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockEvict } = vi.hoisted(() => ({
    mockEvict: vi.fn(async () => ({ evicted: [], skippedRemote: 0, failOpenRoo: true, failOpenClaude: true }))
}));

// Chemins de mock relatifs au fichier de TEST (#2642).
vi.mock('../../task/disk-scanner.js', () => ({
    scanDiskForNewTasks: vi.fn(() => Promise.resolve([])),
    evictGoneLocalTasks: (...args: unknown[]) => mockEvict(...args)
}));

import { RooStorageDetector } from '../../../utils/roo-storage-detector.js';
import type { StoredConversation } from '../../../services/unified-store/types.js';
import { listConversationsTool } from '../list-conversations.tool.js';

const GUARD = 'RSM_LIST_GHOST_EVICTION';

function cache(): Map<string, StoredConversation> {
    return new Map([
        ['task-1', {
            taskId: 'task-1',
            sequence: [],
            metadata: {
                lastActivity: '2026-12-01T00:00:00.000Z',
                createdAt: '2026-12-01T00:00:00.000Z',
                messageCount: 1,
                actionCount: 0,
                totalSize: 10
            }
        }]
    ]);
}

describe('#5344 — RSM_LIST_GHOST_EVICTION', () => {
    beforeEach(() => {
        mockEvict.mockClear();
        vi.spyOn(RooStorageDetector, 'detectStorageLocations').mockResolvedValue([]);
    });

    afterEach(() => {
        vi.restoreAllMocks();
        delete process.env[GUARD];
    });

    it('off: list never starts the ghost eviction — the skeleton index is not rewritten', async () => {
        process.env[GUARD] = 'off';

        const result = await listConversationsTool.handler({ source: 'roo' }, cache());

        // The list itself is not affected.
        expect(result.isError).not.toBe(true);
        expect(mockEvict).not.toHaveBeenCalled();
    });

    it('unset: the MCP host keeps the #3721 eviction', async () => {
        delete process.env[GUARD];

        await listConversationsTool.handler({ source: 'roo' }, cache());

        expect(mockEvict).toHaveBeenCalledTimes(1);
    });
});
