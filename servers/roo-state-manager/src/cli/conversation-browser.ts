/**
 * The two read-only commands of the `rsm` CLI, bound to the MCP tool's own handler.
 *
 * @module cli/conversation-browser
 * @issue roo-extensions#5344
 *
 * Pilot F3 asks one question: is a CLI worth it for `conversation_browser`? The
 * answer is only meaningful if the CLI returns what the tool returns, so there
 * is no second read path here and no re-implementation of the tool's argument
 * handling. Each command loads the conversation cache with the server's own
 * loader and calls `handleConversationBrowser` — the public entry the MCP tool
 * dispatches through — with the same arguments: same normalisation, same
 * validation (#3173, #3187), same hard timeout (#1262), same error wrapping.
 *
 * Read-only, in the strict sense:
 *   - `view` — its single file write (`output_file`) is refused by the parser.
 *   - `list` — its background hygiene (#3721 ghost eviction) rewrites the shared
 *     skeleton index; `RSM_LIST_GHOST_EVICTION=off` switches it off for this
 *     process. The host's behaviour is unchanged (the variable is unset there).
 *     The same test then runs on this process's Map alone
 *     (`evictGhostsInMemory`): the answer drops the entries a host would have
 *     dropped, and the pruning is never persisted.
 *   - Tier 3 archives (`--include-archives`, `--wait-for-archives`) are refused:
 *     the archive cache belongs to a long-lived server process.
 * What remains is the server modules' own logging.
 *
 * What a one-shot process does not have: Worker A's two-minute refresh, the
 * warm Claude-session cache. The cache here is the skeleton index as it stands
 * on disk — the state of a host that just booted.
 */

import { join } from 'path';
import dotenv from 'dotenv';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { StoredConversation } from '../services/unified-store/types.js';
import type { ConversationBrowserWireArgs } from '../tools/conversation/conversation-browser.js';
import type { ListArgs, ViewArgs } from './parse-args.js';

/** Honoured by list-conversations.tool.ts: `off` skips the #3721 ghost eviction and its index rewrite. */
export const GHOST_EVICTION_GUARD_ENV = 'RSM_LIST_GHOST_EVICTION';

export interface ConversationCacheBootstrap {
    cache: Map<string, StoredConversation>;
    env_ms: number;
    import_ms: number;
    index_ms: number;
    cache_size: number;
}

export interface ConversationCacheDependencies {
    /** Loads the server `.env`; returns the time spent, in ms. */
    loadEnv?(serverRoot: string): Promise<number>;
    /** Returns the server's skeleton-index loader. */
    importLoader?(): Promise<{
        loadSkeletonsFromDisk(cache: Map<string, unknown>): Promise<void>;
    }>;
}

function roundMs(from: number): number {
    return Math.round(performance.now() - from);
}

/**
 * The server's own `.env` (`<serverRoot>/.env`, the file index.ts reads), unless
 * `RSM_ENV_FILE` points at another one — a worktree has no `.env` of its own and
 * must not receive a copy of the secret: it reads the main checkout's, in place.
 */
export function envFilePath(
    serverRoot: string,
    env: Readonly<Record<string, string | undefined>> = process.env
): string {
    return env.RSM_ENV_FILE?.trim() || join(serverRoot, '.env');
}

async function defaultLoadEnv(serverRoot: string): Promise<number> {
    const started = performance.now();
    // Read in-process; the file is never echoed.
    dotenv.config({ path: envFilePath(serverRoot), quiet: true });
    return roundMs(started);
}

export async function bootstrapConversationCache(
    serverRoot: string,
    deps: ConversationCacheDependencies = {}
): Promise<ConversationCacheBootstrap> {
    const envMs = await (deps.loadEnv ?? defaultLoadEnv)(serverRoot);

    const importStarted = performance.now();
    const loader = await (deps.importLoader ?? (() => import('../services/background-services.js')))();
    const importMs = roundMs(importStarted);

    const cache = new Map<string, StoredConversation>();
    const indexStarted = performance.now();
    await loader.loadSkeletonsFromDisk(cache as unknown as Map<string, unknown>);
    return {
        cache,
        env_ms: envMs,
        import_ms: importMs,
        index_ms: roundMs(indexStarted),
        cache_size: cache.size
    };
}

export async function runConversationBrowser(
    action: 'list' | 'view',
    args: ListArgs | ViewArgs,
    cache: Map<string, StoredConversation>
): Promise<CallToolResult> {
    // Before the list handler runs, whoever imported it: a one-shot process
    // never rewrites the shared skeleton index.
    process.env[GHOST_EVICTION_GUARD_ENV] = 'off';

    const { handleConversationBrowser } = await import('../tools/conversation/conversation-browser.js');
    // ensureSkeletonCacheIsFresh is called by tree/current only — never by list or view.
    return handleConversationBrowser({ ...args, action } as ConversationBrowserWireArgs, cache, async () => {});
}

/**
 * The tool's own #3721 test, applied to this process's Map and nothing else:
 * entries whose backing file is gone are dropped from the cache before the
 * answer. A host runs the same test in the background of a list call and serves
 * the pruned cache from the NEXT call; a one-shot has no next call, so the run
 * waits for it (14 ms measured on a 118-entry cache, roo-extensions#5344).
 * The pruning is never persisted here — rewriting the shared skeleton index is
 * exactly what the read-only guarantee forbids. Never throws: hygiene must not
 * cost an answer.
 */
export async function evictGhostsInMemory(cache: Map<string, StoredConversation>): Promise<number> {
    try {
        const { evictGoneLocalTasks } = await import('../tools/task/disk-scanner.js');
        const { evicted } = await evictGoneLocalTasks(cache as unknown as Parameters<typeof evictGoneLocalTasks>[0]);
        return evicted.length;
    } catch {
        return 0;
    }
}
