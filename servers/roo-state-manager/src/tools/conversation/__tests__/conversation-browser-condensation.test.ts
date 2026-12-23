/**
 * #5234 — a synthetic condensation task is not a conversation.
 *
 * dashboard.ts writes `_cond-<dashboard key>-<stamp>` into the Roo/Zoo storage
 * (#2825 volet A) so the indexer makes a truncated dashboard searchable. The
 * body is the archived dashboard table: `view` and `summarize` rendered it as
 * if it were a session. Both now refuse and point to the dashboard archive;
 * `source: 'condensation'` is a `list` filter and is refused elsewhere.
 *
 * Real files in a temp dir for the `task_metadata.json` the refusal reads.
 *
 * @module tools/conversation/__tests__/conversation-browser-condensation
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

const { mockViewHandler, mockHandleSummarize, mockListHandler } = vi.hoisted(() => ({
    mockViewHandler: vi.fn(),
    mockHandleSummarize: vi.fn(),
    mockListHandler: vi.fn(),
}));

vi.mock('../../view-conversation-tree.js', () => ({
    viewConversationTree: { handler: mockViewHandler }
}));

vi.mock('../../summary/roosync-summarize.tool.js', () => ({
    handleRooSyncSummarize: mockHandleSummarize
}));

vi.mock('../list-conversations.tool.js', () => ({
    listConversationsTool: { handler: mockListHandler }
}));

import { handleConversationBrowser, ConversationBrowserArgs } from '../conversation-browser.js';
import { condensationDashboardAddress, condensationDashboardKeyFromId, isCondensationSummaryTask } from '../condensation-tasks.js';
import { RooStorageDetector } from '../../../utils/roo-storage-detector.js';
import type { StoredConversation } from '../../../services/unified-store/types.js';

const STAMP = '2026-12-23T04-50-41';
const KEY = 'workspace-roo-extensions';
const COND_ID = `_cond-${KEY}-${STAMP}`;
const ARCHIVE_FILE = `${KEY}-${STAMP}-fallback.md`;

function getText(result: any): string {
    const content = result.content?.[0];
    return content?.type === 'text' ? content.text : '';
}

describe('#5234 — conversation_browser and the synthetic condensation tasks', () => {
    let tempDir: string;
    let storageRoot: string;
    let cache: Map<string, StoredConversation>;
    let ensureCache: () => Promise<void>;

    beforeEach(async () => {
        vi.clearAllMocks();
        tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cond-5234-'));
        storageRoot = path.join(tempDir, 'storage');
        // Exactly what dashboard.ts writes for a fallback truncation.
        const taskDir = path.join(storageRoot, 'tasks', COND_ID);
        await fs.mkdir(taskDir, { recursive: true });
        await fs.writeFile(path.join(taskDir, 'task_metadata.json'), JSON.stringify({
            taskId: COND_ID,
            title: `[Condensation summary] ${KEY}`,
            workspace: 'system',
            source: 'condensation-fallback',
            condensation: {
                originalDashboardKey: KEY,
                messageCount: 40,
                fallbackTruncation: true,
                circuitBreakerOpen: true,
                archivePath: path.join(tempDir, 'dashboards', 'archive', ARCHIVE_FILE),
            },
            messageCount: 1,
            actionCount: 0,
            createdAt: `${STAMP}.000Z`,
            lastActivity: `${STAMP}.000Z`,
        }, null, 2), 'utf-8');

        vi.spyOn(RooStorageDetector, 'detectStorageLocations').mockResolvedValue([storageRoot]);
        cache = new Map();
        ensureCache = vi.fn(async () => {});
        mockViewHandler.mockResolvedValue({ content: [{ type: 'text', text: 'view result' }] });
        mockHandleSummarize.mockResolvedValue('summary text');
        mockListHandler.mockResolvedValue({ content: [{ type: 'text', text: '{"conversations":[]}' }] });
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    });

    describe('view', () => {
        test('refuses a _cond-* id and names the dashboard archive — the view handler is never called', async () => {
            const result = await handleConversationBrowser(
                { action: 'view', task_id: COND_ID } as ConversationBrowserArgs,
                cache,
                ensureCache
            );

            expect(result.isError).toBe(true);
            const text = getText(result);
            expect(text).toContain(COND_ID);
            expect(text).toContain('tâche synthétique de condensation');
            expect(text).toContain(`le tableau « ${KEY} »`);
            expect(text).not.toContain('approximatif');
            // The complete call, ready to copy: `read_archive` requires `type`.
            expect(text).toContain(
                `roosync_dashboard(action: "read_archive", type: "workspace", workspace: "roo-extensions", archiveFile: "${ARCHIVE_FILE}")`
            );
            expect(mockViewHandler).not.toHaveBeenCalled();
        });

        test('a real task id still reaches the view handler', async () => {
            const result = await handleConversationBrowser(
                { action: 'view', task_id: '6b175c67-1f2a-4c3d-9e4f-0a1b2c3d4e5f' } as ConversationBrowserArgs,
                cache,
                ensureCache
            );

            expect(result.isError).toBeFalsy();
            expect(mockViewHandler).toHaveBeenCalledWith(
                expect.objectContaining({ task_id: '6b175c67-1f2a-4c3d-9e4f-0a1b2c3d4e5f' }),
                cache
            );
        });
    });

    describe('summarize', () => {
        test('refuses a _cond-* id (taskId) — no summary type renders the archived table', async () => {
            const result = await handleConversationBrowser(
                { action: 'summarize', summarize_type: 'trace', taskId: COND_ID } as ConversationBrowserArgs,
                cache,
                ensureCache
            );

            expect(result.isError).toBe(true);
            expect(getText(result)).toContain(
                `roosync_dashboard(action: "read_archive", type: "workspace", workspace: "roo-extensions", archiveFile: "${ARCHIVE_FILE}")`
            );
            expect(getText(result)).toContain('l\'action « summarize »');
            expect(mockHandleSummarize).not.toHaveBeenCalled();
        });

        test('refuses the same id through the task_id alias, for cluster too', async () => {
            const result = await handleConversationBrowser(
                { action: 'summarize', summarize_type: 'cluster', task_id: COND_ID } as ConversationBrowserArgs,
                cache,
                ensureCache
            );

            expect(result.isError).toBe(true);
            expect(getText(result)).toContain('tâche synthétique de condensation');
            expect(mockHandleSummarize).not.toHaveBeenCalled();
        });

        test('a real id still reaches the summarize handler, under the narrowed source', async () => {
            await handleConversationBrowser(
                { action: 'summarize', summarize_type: 'trace', taskId: 'roo-task-1' } as ConversationBrowserArgs,
                cache,
                ensureCache
            );
            await handleConversationBrowser(
                { action: 'summarize', summarize_type: 'trace', taskId: 'claude-c--proj--6b175c67-1f2a-4c3d-9e4f-0a1b2c3d4e5f', source: 'all' } as ConversationBrowserArgs,
                cache,
                ensureCache
            );

            expect(mockHandleSummarize).toHaveBeenCalledTimes(2);
            expect(mockHandleSummarize.mock.calls[0][0]).toMatchObject({ taskId: 'roo-task-1', source: 'roo' });
            expect(mockHandleSummarize.mock.calls[1][0]).toMatchObject({
                taskId: 'claude-c--proj--6b175c67-1f2a-4c3d-9e4f-0a1b2c3d4e5f',
                source: 'claude'
            });
        });
    });

    describe('a synthetic row stored on another seat (served by the PG tier)', () => {
        test('the refusal still names the dashboard, read from the id alone', async () => {
            const remoteId = '_cond-machine-myia-web1-2026-12-22T10-00-00';
            const result = await handleConversationBrowser(
                { action: 'view', task_id: remoteId } as ConversationBrowserArgs,
                cache,
                ensureCache
            );

            expect(result.isError).toBe(true);
            const text = getText(result);
            expect(text).toContain('le tableau « machine-myia-web1 » (nom tiré de l\'id, approximatif)');
            expect(text).toContain(
                'roosync_dashboard(action: "read_archive", type: "machine", machineId: "myia-web1")'
            );
            expect(text).toContain('sans archiveFile');
            expect(text).not.toContain('archiveFile:');
            expect(text).toContain('corriger si le vrai nom diffère');
            expect(mockViewHandler).not.toHaveBeenCalled();
        });

        test('a global board read from the id alone still prints type "global"', async () => {
            const result = await handleConversationBrowser(
                { action: 'view', task_id: '_cond-global-2026-12-22T10-00-00' } as ConversationBrowserArgs,
                cache,
                ensureCache
            );

            expect(result.isError).toBe(true);
            const text = getText(result);
            expect(text).toContain('le tableau « global »');
            expect(text).toContain('roosync_dashboard(action: "read_archive", type: "global")');
            expect(text).not.toContain('approximatif');
            expect(mockViewHandler).not.toHaveBeenCalled();
        });

        test('a workspace key with a dot is flagged approximate — the id only carries the sanitised key', async () => {
            const result = await handleConversationBrowser(
                { action: 'view', task_id: '_cond-workspace-my_project-2026-12-22T10-00-00' } as ConversationBrowserArgs,
                cache,
                ensureCache
            );

            expect(result.isError).toBe(true);
            const text = getText(result);
            expect(text).toContain('nom tiré de l\'id, approximatif');
            expect(text).toContain(
                'roosync_dashboard(action: "read_archive", type: "workspace", workspace: "my_project")'
            );
            expect(mockViewHandler).not.toHaveBeenCalled();
        });
    });

    describe('source: "condensation"', () => {
        test('is passed to list, the only action that honours it', async () => {
            const result = await handleConversationBrowser(
                { action: 'list', source: 'condensation' } as ConversationBrowserArgs,
                cache,
                ensureCache
            );

            expect(result.isError).toBeFalsy();
            expect(mockListHandler).toHaveBeenCalledWith(
                expect.objectContaining({ source: 'condensation' }),
                cache
            );
        });

        test('is refused by view — never ignored in silence', async () => {
            const result = await handleConversationBrowser(
                { action: 'view', task_id: 'roo-task-1', source: 'condensation' } as ConversationBrowserArgs,
                cache,
                ensureCache
            );

            expect(result.isError).toBe(true);
            expect(getText(result)).toContain('"condensation"');
            expect(getText(result)).toContain('"list"');
            expect(mockViewHandler).not.toHaveBeenCalled();
        });

        test('is refused by summarize — never ignored in silence', async () => {
            const result = await handleConversationBrowser(
                { action: 'summarize', summarize_type: 'trace', taskId: 'roo-task-1', source: 'condensation' } as ConversationBrowserArgs,
                cache,
                ensureCache
            );

            expect(result.isError).toBe(true);
            expect(getText(result)).toContain('"list"');
            expect(mockHandleSummarize).not.toHaveBeenCalled();
        });
    });
});

describe('#5234 — condensation-tasks helpers', () => {
    test('isCondensationSummaryTask keys on the minted prefix only', () => {
        expect(isCondensationSummaryTask('_cond-global-2026-12-22T00-00-00')).toBe(true);
        expect(isCondensationSummaryTask('roo-task-1')).toBe(false);
        expect(isCondensationSummaryTask('claude-c--_cond-x--6b175c67-1f2a-4c3d-9e4f-0a1b2c3d4e5f')).toBe(false);
        expect(isCondensationSummaryTask('x_cond-global')).toBe(false);
        expect(isCondensationSummaryTask(undefined)).toBe(false);
        expect(isCondensationSummaryTask(null)).toBe(false);
    });

    test('condensationDashboardKeyFromId strips the minted stamp', () => {
        expect(condensationDashboardKeyFromId('_cond-workspace-roo-extensions-2026-12-23T04-50-41')).toBe('workspace-roo-extensions');
        expect(condensationDashboardKeyFromId('_cond-global-2026-12-22T00-00-00')).toBe('global');
        // Greedy key: a date-shaped part of the key stays in the key.
        expect(condensationDashboardKeyFromId('_cond-a-2026-01-01T00-00-00-2026-12-23T04-50-41')).toBe('a-2026-01-01T00-00-00');
    });

    test('condensationDashboardKeyFromId yields nothing for an id that is not minted', () => {
        expect(condensationDashboardKeyFromId('_cond-../../etc-passwd')).toBeUndefined();
        expect(condensationDashboardKeyFromId('_cond-no-stamp')).toBeUndefined();
        expect(condensationDashboardKeyFromId('roo-task-1')).toBeUndefined();
        expect(condensationDashboardKeyFromId('')).toBeUndefined();
    });

    test('condensationDashboardAddress maps the three dashboard key shapes', () => {
        expect(condensationDashboardAddress('global')).toEqual({ type: 'global' });
        expect(condensationDashboardAddress('machine-myia-web1')).toEqual({ type: 'machine', scope: 'myia-web1' });
        expect(condensationDashboardAddress('workspace-roo-extensions')).toEqual({ type: 'workspace', scope: 'roo-extensions' });
        expect(condensationDashboardAddress('my_project')).toBeUndefined();
        expect(condensationDashboardAddress(undefined)).toBeUndefined();
        expect(condensationDashboardAddress('')).toBeUndefined();
    });

    test('an ill-formed _cond-* id is refused without touching the storage', async () => {
        const detect = vi.spyOn(RooStorageDetector, 'detectStorageLocations');
        try {
            const result = await handleConversationBrowser(
                { action: 'view', task_id: '_cond-..-..-etc-passwd' } as ConversationBrowserArgs,
                new Map(),
                vi.fn(async () => {})
            );

            expect(result.isError).toBe(true);
            expect(getText(result)).toContain('tâche synthétique de condensation');
            expect(getText(result)).not.toContain('le tableau «');
            expect(detect).not.toHaveBeenCalled();
        } finally {
            detect.mockRestore();
        }
    });
});
