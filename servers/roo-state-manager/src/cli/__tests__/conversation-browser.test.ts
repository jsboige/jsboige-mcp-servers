/**
 * `rsm` conversation-browser binding — what the CLI hands to the MCP tool (#5344).
 *
 * @module cli/__tests__/conversation-browser
 * @issue roo-extensions#5344
 *
 * The tool module is mocked here: these tests drive the binding. That the
 * binding returns the tool's own answer has its own file
 * (conversation-browser.parity.test.ts), with the real handler.
 */

import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

const { toolSpy, evictSpy } = vi.hoisted(() => ({ toolSpy: vi.fn(), evictSpy: vi.fn() }));

vi.mock('../../tools/conversation/conversation-browser.js', () => ({ handleConversationBrowser: toolSpy }));
// The #3721 test reads this seat's storage: the binding drives it, never runs it.
vi.mock('../../tools/task/disk-scanner.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../tools/task/disk-scanner.js')>()),
    evictGoneLocalTasks: evictSpy
}));

import {
    GHOST_EVICTION_GUARD_ENV,
    bootstrapConversationCache,
    envFilePath,
    evictGhostsInMemory,
    runConversationBrowser
} from '../conversation-browser.js';

const answer: CallToolResult = { content: [{ type: 'text', text: 'ok' }] };

describe('rsm conversation-browser binding', () => {
    afterEach(() => {
        delete process.env[GHOST_EVICTION_GUARD_ENV];
    });

    describe('envFilePath', () => {
        it('defaults to the server .env — the file index.ts reads', () => {
            expect(envFilePath('D:/srv')).toBe(join('D:/srv', '.env'));
            expect(envFilePath('D:/srv', {})).toBe(join('D:/srv', '.env'));
        });

        it('RSM_ENV_FILE points elsewhere — read in place, never copied', () => {
            expect(envFilePath('D:/wt', { RSM_ENV_FILE: ' D:/main/.env ' })).toBe('D:/main/.env');
            expect(envFilePath('D:/wt', { RSM_ENV_FILE: '   ' })).toBe(join('D:/wt', '.env'));
            expect(envFilePath('D:/wt', { RSM_ENV_FILE: undefined })).toBe(join('D:/wt', '.env'));
        });
    });

    describe('bootstrapConversationCache', () => {
        it('loads the environment, then the server module, then the skeleton index into the cache it returns', async () => {
            const order: string[] = [];
            const loader = {
                loadSkeletonsFromDisk: vi.fn(async (cache: Map<string, unknown>) => {
                    order.push('index');
                    cache.set('task-1', {});
                })
            };

            const boot = await bootstrapConversationCache('D:/srv', {
                loadEnv: async (serverRoot: string) => {
                    order.push(`env:${serverRoot}`);
                    return 7;
                },
                importLoader: async () => {
                    order.push('import');
                    return loader;
                }
            });

            expect(order).toEqual(['env:D:/srv', 'import', 'index']);
            expect(boot.cache.size).toBe(1);
            // The very map that is returned is the one the loader filled.
            expect(loader.loadSkeletonsFromDisk.mock.calls[0][0]).toBe(boot.cache);
            expect(boot).toMatchObject({ env_ms: 7, cache_size: 1 });
            expect(boot.import_ms).toEqual(expect.any(Number));
            expect(boot.index_ms).toEqual(expect.any(Number));
        });

        it('an index that cannot be loaded stops the run — nothing is served from an empty cache silently', async () => {
            await expect(bootstrapConversationCache('D:/srv', {
                loadEnv: async () => 0,
                importLoader: async () => ({
                    loadSkeletonsFromDisk: async () => { throw new Error('index unreadable'); }
                })
            })).rejects.toThrow('index unreadable');
        });
    });

    describe('runConversationBrowser', () => {
        it("hands the action, the flags and the cache to the MCP tool's own handler", async () => {
            toolSpy.mockResolvedValue(answer);
            const cache = new Map();

            const result = await runConversationBrowser('view', { task_id: 't1', view_mode: 'chain' }, cache);

            expect(toolSpy).toHaveBeenCalledWith({ action: 'view', task_id: 't1', view_mode: 'chain' }, cache, expect.any(Function));
            expect(result).toBe(answer);
        });

        it('a list without flags passes the action alone', async () => {
            toolSpy.mockResolvedValue(answer);

            await runConversationBrowser('list', {}, new Map());

            expect(toolSpy).toHaveBeenCalledWith({ action: 'list' }, expect.any(Map), expect.any(Function));
        });

        it('sets the ghost-eviction guard before the handler runs', async () => {
            let seen: string | undefined = 'not read';
            toolSpy.mockImplementation(async () => {
                seen = process.env[GHOST_EVICTION_GUARD_ENV];
                return answer;
            });

            await runConversationBrowser('list', { limit: 1 }, new Map());

            expect(seen).toBe('off');
        });

        it('propagates a handler that throws — nothing is turned into a success', async () => {
            toolSpy.mockRejectedValue(new Error('tool module failed to load'));

            await expect(runConversationBrowser('list', {}, new Map())).rejects.toThrow('tool module failed to load');
        });
    });

    describe('evictGhostsInMemory', () => {
        it("runs the tool's own #3721 test on the cache it is given, and says how many entries it dropped", async () => {
            evictSpy.mockResolvedValue({ evicted: ['g1', 'g2', 'g3'], skippedRemote: 0, failOpenRoo: false, failOpenClaude: false });
            const cache = new Map();

            await expect(evictGhostsInMemory(cache)).resolves.toBe(3);
            expect(evictSpy).toHaveBeenCalledTimes(1);
            expect(evictSpy).toHaveBeenCalledWith(cache);
        });

        it('a scanner that fails costs nothing: 0, never an exception on the answer path', async () => {
            evictSpy.mockRejectedValue(new Error('readdir EACCES'));

            await expect(evictGhostsInMemory(new Map())).resolves.toBe(0);
        });
    });
});
