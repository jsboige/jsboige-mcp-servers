/**
 * MCP Tool unifié pour les opérations de recherche RooSync
 *
 * CONS-11: Consolidation Search/Indexing
 * - Remplace: search_tasks_by_content (semantic + text fallback + diagnose mode)
 * - Approche: Action-based dispatcher
 *
 * @version 1.0.0
 * @author CONS-11 Implementation
 */

import { Tool } from '@modelcontextprotocol/sdk/types.js';
import { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { statSync } from 'fs';
import type { StoredConversation } from '../../services/unified-store/types.js';
import { createPublicationMasker } from '@vibesync/core/utils/secret-redaction';
import { filenameAnchorOnDisk, filenameAnchorsOf, namedPathOf, type FilenameAnchor } from './filename-anchors.js';
import { statNamedPath, type NamedPathStat } from '../../services/code-index/git-visible.js';
import { getCachedRoots, resolveWorkspace } from '../../utils/workspace-resolver.js';
import { isHttpCaller } from '../../transport/caller-context.js';

// Import des handlers existants
import { searchTasksByContentTool, SearchTasksByContentArgs, extractSemanticErrorMode, INFRASTRUCTURE_ERROR_MODES, TEXT_FALLBACK_NOT_ABSENCE } from './search-semantic.tool.js';
import { handleSearchTasksSemanticFallback, SearchFallbackArgs } from './search-fallback.tool.js';
import { failureComponent } from './search-error-classifier.js';

/**
 * Arguments du tool roosync_search unifié
 */
export interface RooSyncSearchArgs {
    /** Action de recherche */
    action: 'semantic' | 'text' | 'diagnose';

    /** Requête de recherche (requis pour semantic et text) */
    search_query?: string;

    /** ID de conversation pour filtrer */
    conversation_id?: string;

    /** Nombre max de résultats */
    max_results?: number;

    /** #936: Curseur de pagination — ignorer les N premiers résultats classés (requêtes larges). Clamp [0, 10000]. */
    offset?: number;

    /** Filtre par workspace */
    workspace?: string;

    /** #604: Filtre par source (roo, claude-code ou zoo-code — #2191) */
    source?: 'roo' | 'claude-code' | 'zoo-code';

    // #636: Advanced search filters
    /** Filter by chunk type */
    chunk_type?: 'message_exchange' | 'tool_interaction';

    /** Filter by message role */
    role?: 'user' | 'assistant';

    /** Filter by tool name (for tool_interaction chunks) */
    tool_name?: string;

    /** Filter chunks that contain errors */
    has_errors?: boolean;

    /** Filter by LLM model used */
    model?: string;

    // #636 Phase 2: Temporal filters
    /** Filter results after this date (ISO 8601 or YYYY-MM-DD) */
    start_date?: string;

    /** Filter results before this date (ISO 8601 or YYYY-MM-DD) */
    end_date?: string;

    // #636 Phase 3: Convenience filter
    /** Exclude tool calls and tool results, including those stored as message_exchange. */
    exclude_tool_results?: boolean;

    /** #2634: Reset the embeddings circuit breaker if armed (diagnose action only) */
    reset_circuit_breaker?: boolean;
}

/**
 * Définition du tool MCP roosync_search
 */
export const roosyncSearchTool: Tool = {
    name: 'roosync_search',
    description: 'Search Roo tasks (semantic vector search, text search, or index diagnostic)',
    inputSchema: {
        type: 'object',
        properties: {
            action: {
                type: 'string',
                enum: ['semantic', 'text', 'diagnose'],
                description: 'Action: semantic (Qdrant vector search over message content; when the embedding or vector backend is down the call degrades to text and the response LEADS with a "⚠️ SEMANTIC DEGRADED" banner, payload fallback_used: true), text (cache search: titles and first instructions; message content only for tasks loaded in full, so 0 results is not absence), diagnose (index health)'
            },
            search_query: {
                type: 'string',
                description: 'Search query (required for semantic/text)'
            },
            conversation_id: {
                type: 'string',
                description: 'Conversation ID filter (optional)'
            },
            max_results: {
                type: 'number',
                description: 'Max results to return (default: 10, max: 100)'
            },
            offset: {
                type: 'number',
                description: '#936: Pagination cursor — skip the first N ranked results (broad queries). Clamp [0, 10000].'
            },
            workspace: {
                type: 'string',
                description: 'Workspace filter. Default: MCP workspace. "*" or "all" = global.'
            },
            source: {
                type: 'string',
                enum: ['roo', 'claude-code', 'zoo-code'],
                description: 'Filter by source (Roo, Claude Code or Zoo Code — #2191)'
            },
            chunk_type: {
                type: 'string',
                enum: ['message_exchange', 'tool_interaction'],
                description: 'Filter by chunk type (messages vs tool calls)'
            },
            role: {
                type: 'string',
                enum: ['user', 'assistant'],
                description: 'Filter by message role'
            },
            tool_name: {
                type: 'string',
                description: 'Filter by tool name'
            },
            has_errors: {
                type: 'boolean',
                description: 'Filter chunks with error patterns'
            },
            model: {
                type: 'string',
                description: 'Filter by LLM model'
            },
            start_date: {
                type: 'string',
                description: 'Filter after date (ISO 8601)'
            },
            end_date: {
                type: 'string',
                description: 'Filter before date (ISO 8601)'
            },
            exclude_tool_results: {
                type: 'boolean',
                // ONE canonical string, duplicated verbatim in `tool-definitions.ts`
                // (the copy served over ListTools) and asserted EQUAL by the parity
                // test — two copies that merely agree in spirit are how ms#1564's
                // repair:"headless" shipped a wire that lied (ms#1568 review, info).
                description: 'default true (semantic action only; ignored in text mode): excludes tool_interaction chunks via must_not — pass false, or chunk_type:"tool_interaction", to include tool results'
            },
            reset_circuit_breaker: {
                type: 'boolean',
                description: '#2634: Reset embeddings circuit breaker if armed (diagnose action only)'
            }
        },
        required: ['action']
    }
};

/**
 * Masks secrets in a search result, at the one exit of the tool.
 *
 * The write side masks what it indexes (`sanitizePayload`, ms#822), but a chunk
 * indexed before that still carries its original text, and the text fallback
 * never goes through the index. Same masker as the dashboards and the messages;
 * text that was masked when it was indexed comes out unchanged.
 *
 * A JSON block is masked value by value: on the serialized text, a pattern that
 * accepts an optional quote would take the closing one and break the JSON.
 */
export function maskSearchResult(result: CallToolResult): CallToolResult {
    if (!Array.isArray(result?.content)) return result;
    const mask = createPublicationMasker();
    let masked = false;
    const content = result.content.map(item => {
        if (item.type !== 'text' || typeof item.text !== 'string') return item;
        let text: string;
        try {
            let changed = false;
            const parsed = JSON.parse(item.text, (_key, value) => {
                if (typeof value !== 'string') return value;
                const out = mask(value);
                if (out !== value) changed = true;
                return out;
            });
            if (!changed) return item;
            text = JSON.stringify(parsed, null, item.text.includes('\n') ? 2 : undefined);
        } catch {
            text = mask(item.text);
            if (text === item.text) return item;
        }
        masked = true;
        return { ...item, text };
    });
    return masked ? { ...result, content } : result;
}

/**
 * #6075: the `named_path` field — when the query names a file, the answer says what the
 * index holds.
 *
 * Measured on po-2024 (the replay of #5564, 27/12): three `roosync_search` calls about
 * `.tmp/cycle-20261227-1356/34937_table_lot5.md` returned plausible passages and a
 * success, without a word on the file. The index holds conversations: a conversation
 * that mentions a file is not the file, and a `.tmp/` file is in no conversation's index.
 * The caller read the page as a miss of the search.
 *
 * The names are read with the reader of `codebase_search` (one reader, not two).
 * `on_disk` is tested under the FOLDER of the call, and the field says which (`under`);
 * when no folder stands behind the call it is `"not_checked"`, never `false`.
 *
 * Step 2 (ai-01, 01/01, due 05/01): the folder of the call is also the CLIENT'S OWN
 * ROOT when `workspace` is absent, `*`, `all`, or the name of that root. Measured by
 * ai-01 on its 348 real calls of 02/12 to 01/01: none passed a folder of its own disk,
 * so `on_disk` answered "not_checked" every time and point 2 of the issue was never
 * said. A `false` now names the folder it was looked under: a path spelled from a
 * submodule (`src/tools/search/x.ts`) exists deeper in the tree.
 */
interface NamedPathField {
    /** The path the query names: the relative path it spelled, or the bare name. */
    path: string;
    on_disk: boolean | 'not_checked';
    /** The folder the disk was looked under; null when it was not looked at. */
    under: string | null;
    note: string;
    /** The other files the query names. */
    also?: Array<{ path: string; on_disk: boolean | 'not_checked' }>;
}

const NAMED_PATH_NOTE = 'this index holds conversations, not files: read the file directly; the passages below only mention it';

/** The note of a SPELLED path that is nowhere under the folder it was looked for — the one case `on_disk` says false. */
function namedPathAbsentNote(under: string): string {
    return `no file at that path under "${under}": this index holds conversations, not files, and the passages below only mention it `
        + '(a past state, another machine, or a misspelled path; the tree was not searched deeper — a path spelled from a submodule or a package folder may exist behind it)';
}

/**
 * The note of a name the disk said nothing of — it says why. A bare name may not be a
 * file at all (`myia.io`, `tar.zst`, `seat.fault.c`: 4 of the 14 real names of ai-01), so
 * the caller is not sent to "read the file" without a condition.
 */
function namedPathNotCheckedNote(anchor: FilenameAnchor, stat: NamedPathStat, looked: FolderOfTheCall): string {
    const read = anchor.path === null ? 'if this names a file, read it directly' : 'read the file directly';
    let reason: string;
    if (looked.folder === null) {
        reason = looked.why;
    } else if (stat === 'absent') {
        // Only a bare name gets here: a spelled path that is absent says false.
        reason = `a bare name is looked for at the root of "${looked.folder}" alone, and none is there — it may sit one folder down, or not be a file at all`;
    } else if (namedPathOf(anchor).includes('*')) {
        reason = 'a name written with a wildcard is not looked for';
    } else {
        reason = `the disk did not answer under "${looked.folder}"`;
    }
    return `this index holds conversations, not files: ${read}; the passages below only mention it (on_disk is not checked: ${reason})`;
}

/** The workspace of the call when it is a local folder: a drive path or a POSIX root — not a share, a name, `*`. */
function localFolderOf(workspace: string | undefined): string | null {
    if (!workspace || workspace === '*' || workspace === 'all') return null;
    if (!/^(?:[A-Za-z]:[\\/]|\/(?!\/))/.test(workspace)) return null;
    try {
        return statSync(workspace).isDirectory() ? workspace : null;
    } catch {
        return null;
    }
}

/** A NAME — one segment, no separator: `roo-extensions`, not `C:/dev/roo-extensions` nor `src/x`. */
const WORKSPACE_NAME_RE = /^[^\\/:]+$/;

/** The last segment of a root: the name its workspace is known by. */
function lastSegmentOf(root: string): string {
    return root.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).pop() ?? '';
}

/** How long the field waits for the roots of the client: one that does not answer leaves `not_checked`. */
const CLIENT_ROOTS_TIMEOUT_MS = 2_000;

/**
 * The roots the client of this call declared, as `codebase_search` knows them (#5875),
 * then the workspace its launcher injected. The first is its own root. Empty when nothing
 * answers: the disk is then not looked at.
 */
async function clientRoots(): Promise<string[]> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        // Asks the client for its roots; a client that has none throws, which is an answer.
        await Promise.race([
            resolveWorkspace().catch(() => null),
            new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), CLIENT_ROOTS_TIMEOUT_MS); }),
        ]);
    } finally {
        clearTimeout(timer);
    }
    const injected = process.env.WORKSPACE_PATH ? [process.env.WORKSPACE_PATH] : [];
    return [...new Set([...getCachedRoots(), ...injected])];
}

/** The folder of the call, or the reason none stands behind it — the note says that reason. */
type FolderOfTheCall = { folder: string; why: null } | { folder: null; why: string };

/**
 * #6075, step 2: the folder the disk is looked under — the folder of the call.
 *  - `workspace` when it is a local folder: that folder;
 *  - absent, `*`, `all`: the client's own root;
 *  - the NAME of the client's own root (last segment, any case): that root;
 *  - anything else (the name of another workspace, a path that is no folder of this disk,
 *    a client that answers nothing): none — the disk is not looked at.
 *
 * The HTTP daemon serves many clients, and its own environment holds for none of them
 * (#4149): a folder is then looked at only when the call passes one.
 */
async function folderOfTheCall(workspace: string | undefined): Promise<FolderOfTheCall> {
    const given = localFolderOf(workspace);
    if (given) return { folder: given, why: null };
    if (isHttpCaller()) {
        return { folder: null, why: 'through the HTTP daemon no folder of the caller is known, and the call names no folder of this disk' };
    }
    // What reaches here is no folder of this disk: absent, `*`, `all`, a name, or a path.
    const name = workspace && workspace !== '*' && workspace !== 'all' ? workspace.trim() : null;
    if (name !== null && !WORKSPACE_NAME_RE.test(name)) {
        return { folder: null, why: `"${workspace}" is not a folder of this disk` };
    }
    const roots = await clientRoots();
    if (name === null) {
        const own = roots[0] ? localFolderOf(roots[0]) : null;
        return own
            ? { folder: own, why: null }
            : { folder: null, why: 'the call gives no folder, and no root of the client answered on this disk' };
    }
    const named = roots.find(root => lastSegmentOf(root).toLowerCase() === name.toLowerCase());
    const folder = named ? localFolderOf(named) : null;
    return folder
        ? { folder, why: null }
        : { folder: null, why: `"${name}" is not a root of this client: the folder of that workspace is not known here` };
}

async function namedPathFieldOf(query: string | undefined, workspace: string | undefined): Promise<NamedPathField | null> {
    const anchors = filenameAnchorsOf(query ?? '');
    // A query that names no file does not ask the client for its roots.
    if (anchors.length === 0) return null;
    const looked = await folderOfTheCall(workspace);
    const under = looked.folder;
    const statOf = (anchor: FilenameAnchor): NamedPathStat => (
        under ? statNamedPath([under], namedPathOf(anchor)) : 'not_checked'
    );
    // The name that spells a path goes first: it is the one the caller can read directly.
    const first = anchors.find((a) => a.path !== null) ?? anchors[0];
    const stat = statOf(first);
    const on_disk = filenameAnchorOnDisk(first, stat);
    const others = anchors.filter((a) => a !== first);
    return {
        path: namedPathOf(first),
        on_disk,
        under,
        note: on_disk === true ? NAMED_PATH_NOTE
            : under !== null && on_disk === false ? namedPathAbsentNote(under)
                : namedPathNotCheckedNote(first, stat, looked),
        ...(others.length > 0 ? { also: others.map((a) => ({ path: namedPathOf(a), on_disk: filenameAnchorOnDisk(a, statOf(a)) })) } : {}),
    };
}

/** True for a text block that parses as one JSON object — the only shape the field can go into. */
function isJsonObjectText(text: string): boolean {
    try {
        const parsed = JSON.parse(text);
        return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
    } catch {
        return false;
    }
}

/**
 * #6075: the field goes into the first JSON object of the answer, ahead of the passages
 * ("the passages below"), and nothing else moves: the block is not re-serialised, its
 * text keeps every byte it had. An error, or an answer with no JSON object, is returned as is.
 */
function withNamedPath(result: CallToolResult, field: NamedPathField | null): CallToolResult {
    if (!field || result?.isError || !Array.isArray(result?.content)) return result;
    const index = result.content.findIndex(item => 'text' in item && typeof item.text === 'string' && isJsonObjectText(item.text));
    if (index < 0) return result;
    const block = result.content[index] as { type: 'text'; text: string };
    const pretty = block.text.includes('\n');
    const value = JSON.stringify(field, null, pretty ? 2 : undefined).replace(/\n/g, '\n  ');
    // The object may be empty (`{}`): the field is then its only key, with no comma after it.
    const open = block.text.indexOf('{');
    const rest = block.text.slice(open + 1);
    const empty = /^\s*}$/.test(rest);
    const text = block.text.slice(0, open + 1)
        + (pretty ? '\n  ' : '')
        + `"named_path": ${value}${empty ? '' : ','}`
        + rest;
    return { ...result, content: result.content.map((item, i) => (i === index ? { type: 'text', text } : item)) };
}

/**
 * Handler unifié pour roosync_search : dispatche, puis masque la sortie.
 */
export async function handleRooSyncSearch(
    ...params: Parameters<typeof dispatchRooSyncSearch>
): Promise<CallToolResult> {
    return maskSearchResult(await dispatchRooSyncSearch(...params));
}

/** Dispatche vers le handler approprié selon l'action. */
async function dispatchRooSyncSearch(
    args: RooSyncSearchArgs,
    conversationCache: Map<string, StoredConversation>,
    ensureCacheFreshCallback: (args?: { workspace?: string }) => Promise<boolean>,
    fallbackHandler: (args: any, cache: Map<string, StoredConversation>) => Promise<CallToolResult>,
    diagnoseHandler?: () => Promise<CallToolResult>
): Promise<CallToolResult> {
    // Validation de l'action
    if (!args.action) {
        return {
            isError: true,
            content: [{ type: 'text', text: 'Le paramètre "action" est requis. Valeurs possibles: semantic, text, diagnose' }]
        };
    }

    if (!['semantic', 'text', 'diagnose'].includes(args.action)) {
        return {
            isError: true,
            content: [{ type: 'text', text: `Action "${args.action}" invalide. Valeurs possibles: semantic, text, diagnose` }]
        };
    }

    switch (args.action) {
        case 'semantic': {
            if (!args.search_query) {
                return {
                    isError: true,
                    content: [{ type: 'text', text: 'Le paramètre "search_query" est requis pour action=semantic' }]
                };
            }

            // #883: Workspace filtering is optional — no default imposed.
            // The caller (agent) passes workspace if they want to filter.
            // Accepts full paths ("d:\roo-extensions") or basenames ("roo-extensions").
            // Special values "*" or "all" = explicit global search (no filter).
            let effectiveWorkspace: string | undefined = args.workspace;
            if (effectiveWorkspace === '*' || effectiveWorkspace === 'all') {
                effectiveWorkspace = undefined;
            }

            // #2473: Clamp max_results to [1, 100] to prevent unbounded Qdrant queries
            const clampedMaxResults = Math.min(Math.max(args.max_results || 10, 1), 100);
            // #936: Pagination cursor for broad queries — clamp to Qdrant's sane bounds
            const clampedOffset = Math.min(Math.max(args.offset || 0, 0), 10000);
            // #6075: the file the query names, if any (null = the query names none). The
            // promise is built here and awaited after the search: the client is asked for
            // its roots in parallel (#6075 step 2), never ahead of the search.
            const namedPath = namedPathFieldOf(args.search_query, args.workspace).catch(() => null);

            // #249: Try semantic with retry (handled inside search-semantic.tool.ts),
            // then auto-fallback to text search if semantic fails, WITH a warning flag.
            // This replaces #1496 strict_mode=true which blocked fallback entirely.
            // Agents now get results even when semantic is down, but are warned.
            const semanticArgs: SearchTasksByContentArgs = {
                search_query: args.search_query,
                conversation_id: args.conversation_id,
                max_results: clampedMaxResults,
                // #936: forward the pagination cursor to the Qdrant search
                offset: clampedOffset,
                workspace: effectiveWorkspace,
                source: args.source,
                diagnose_index: false,
                strict_mode: true,
                // #636: Advanced filters
                chunk_type: args.chunk_type,
                role: args.role,
                tool_name: args.tool_name,
                has_errors: args.has_errors,
                model: args.model,
                // #636 Phase 2: Temporal filters
                start_date: args.start_date,
                end_date: args.end_date,
                // #636 Phase 3: Convenience filter.
                // #2609 (web1 c.715, measured live 2026-10-28): DEFAULT true on the
                // semantic path — without the flag, tool-result echoes of the very
                // query occupy ranks 1-3 (the 0.85 machine-output malus is not enough),
                // while exclude_tool_results:true returns the actual decision passages
                // (cadence arbitrations, with drill-down handles). An explicit false
                // opts back into the unfiltered legacy behaviour.
                // The test is `=== undefined`, NOT `??`: an explicit `null` reaches us
                // through JSON and means "unfiltered" (the handler reads the flag by
                // truthiness), so `??` would turn it on and change that behaviour
                // (ms#1568 review, item 2). Only an ABSENT flag defaults.
                exclude_tool_results: args.exclude_tool_results === undefined ? true : args.exclude_tool_results,
                // #2634: Forward circuit-breaker reset so the agent-facing tool can trigger it
                reset_circuit_breaker: args.reset_circuit_breaker,
            };
            const semanticResult = await searchTasksByContentTool.handler(
                semanticArgs,
                conversationCache,
                ensureCacheFreshCallback,
                fallbackHandler,
                diagnoseHandler
            );

            // #249: If semantic succeeded, return it — carrying the file the query names (#6075)
            if (!semanticResult.isError) return withNamedPath(semanticResult, await namedPath);

            // #249 keeps the fallback for EVERY semantic failure (an agent must
            // still get an answer), but the classified mode travels with the
            // degraded payload: `unknown` means a non-attributable failure, which
            // the eval harness grades FAIL instead of INCONCLUSIVE.
            const semanticErrorMode = extractSemanticErrorMode(semanticResult);

            // #249: Semantic failed after retry — auto-fallback to text search with warning
            console.warn(`[WARN] #249: Semantic search failed, auto-falling back to text search`);
            await ensureCacheFreshCallback({ workspace: effectiveWorkspace });
            const fallbackArgs: SearchFallbackArgs = {
                query: args.search_query,
                workspace: effectiveWorkspace,
                source: args.source,
                // #2548: Propagate max_results to prevent unbounded dumps
                max_results: clampedMaxResults,
                // #936: propagate the pagination cursor to text mode as well
                offset: clampedOffset,
                // #2548 + #2920: flag ONLY the filters text mode cannot evaluate.
                // has_errors/start_date/end_date are now applied by the fallback, so
                // including them here would emit a "not applied" warning about filters
                // that were in fact applied.
                filters_requested: !!(
                    args.chunk_type || args.role || args.tool_name ||
                    // Same `=== undefined` rule as the forwarding site above: an explicit
                    // null means unfiltered, so it must not raise this warning.
                    args.model || (args.exclude_tool_results === undefined ? true : args.exclude_tool_results)
                ),
                // #2920: skeleton-derivable filters, applied in text mode.
                has_errors: args.has_errors,
                start_date: args.start_date,
                end_date: args.end_date
            };
            const textResult = await handleSearchTasksSemanticFallback(fallbackArgs, conversationCache);

            // #4287: degradation must be VISIBLE — the response LEADS with a readable
            // warning instead of burying it as late keys in the JSON payload. The text
            // fallback itself stays (deliberate choice, #249); only the surface changes:
            // block 0 = human-readable warning, block 1 = structured payload so JSON
            // consumers keep parsing content[1] with the #1496 metadata intact.
            // #2609 review (D2): a `null` mode means the failure was NOT classified —
            // it is NOT evidence of a backend outage. Only a KNOWN infrastructure mode
            // attributes the failure to a backend; every other case (null,
            // or a classified non-infrastructure mode such as `unknown`) states no cause.
            // #4438: a known infrastructure mode names the component that ACTUALLY
            // failed — Qdrant is not the embeddings lane, and the banner must not send
            // the operator there. Same distinction `diagnose` draws through
            // `qdrant_connection` / `openai_connection`.
            // #5823: the banner also says that an empty or off-topic text page is not
            // absence — the text fallback matches titles and first instructions only.
            const isInfrastructureMode = semanticErrorMode !== null
                && INFRASTRUCTURE_ERROR_MODES.has(semanticErrorMode);
            const failedComponent = failureComponent(semanticErrorMode);
            const degradedWarning = (isInfrastructureMode
                // #4880: a SLOW Qdrant is not an unreachable one — the banner said
                // "unreachable" while diagnose measured qdrant_connection: success
                // and /healthz answered in 20 ms (ai-01 23/11).
                ? (semanticErrorMode === 'qdrant_backend_slow'
                    ? '⚠️ SEMANTIC DEGRADED — qdrant (vector store) reachable but too slow on this search (timed out): results are TEXT search only. ' +
                      'Run roosync_search(action: "diagnose") to inspect the collection latency; retrying once the server is warm may succeed.'
                    : failedComponent === 'qdrant'
                    ? '⚠️ SEMANTIC DEGRADED — qdrant (vector store) unreachable: results are TEXT search only. ' +
                      'Run roosync_search(action: "diagnose") to inspect the qdrant endpoint (QDRANT_URL / the public ingress).'
                    : failedComponent === 'embeddings'
                    ? '⚠️ SEMANTIC DEGRADED — embedding backend unreachable: results are TEXT search only. ' +
                      'Run roosync_search(action: "diagnose") to inspect the embedding endpoint.'
                    : failedComponent === 'auth'
                    ? '⚠️ SEMANTIC DEGRADED — authentication with the search backend failed (401/403): results are TEXT search only. ' +
                      'Run roosync_search(action: "diagnose") to inspect the backend credentials.'
                    : failedComponent === 'resources'
                    ? '⚠️ SEMANTIC DEGRADED — search backend resources exhausted (too many open files / out of memory): results are TEXT search only. ' +
                      'Run roosync_search(action: "diagnose") to inspect the host resources.'
                    : '⚠️ SEMANTIC DEGRADED — search backend unreachable: results are TEXT search only. ' +
                      'Run roosync_search(action: "diagnose") to inspect the backend state.')
                : `⚠️ SEMANTIC DEGRADED — semantic search failed with an UNCLASSIFIED error (${semanticErrorMode ?? 'unknown mode'}): ` +
                  'results are TEXT search only and the failure is NOT attributable to a backend outage. ' +
                  'Run roosync_search(action: "diagnose") and report the mode.')
                + TEXT_FALLBACK_NOT_ABSENCE;

            // Enrich the structured block wherever a fallback warning placed it.
            const content = [...(textResult.content ?? [])];
            const payloadIndex = content.findIndex(item => {
                if (!('text' in item) || typeof item.text !== 'string') return false;
                try { JSON.parse(item.text); return true; } catch { return false; }
            });
            if (payloadIndex >= 0) {
                const block = content[payloadIndex] as { type: 'text'; text: string };
                const parsed = JSON.parse(block.text);
                parsed.semantic_degraded = true;
                parsed.semantic_error = 'Semantic search failed after retry — results are from text search only. Run roosync_search(action: "diagnose") to check backend state.';
                parsed.fallback_used = true;
                // #2609 review (D1): the reason is DERIVED from the classified mode —
                // the payload may not assert a cause the human warning denies.
                // #4438: the reason names the component too — `embedding_api_error` on a
                // Qdrant outage was the same misattribution as the banner, in the field
                // the agents parse.
                parsed.fallback_reason = semanticErrorMode === null
                    ? 'semantic_error_unclassified'
                    : (failedComponent === 'embeddings'
                        ? 'embedding_api_error'
                        : (failedComponent === 'qdrant' ? 'qdrant_api_error' : semanticErrorMode));
                parsed.original_search_mode = 'semantic';
                parsed.actual_search_mode = 'text';
                if (semanticErrorMode !== null) parsed.semantic_error_mode = semanticErrorMode;
                content[payloadIndex] = { type: 'text', text: JSON.stringify(parsed, null, 2) };
            }
            return withNamedPath({
                ...textResult,
                content: [{ type: 'text', text: degradedWarning }, ...content]
            }, await namedPath);
        }

        case 'text': {
            if (!args.search_query) {
                return {
                    isError: true,
                    content: [{ type: 'text', text: 'Le paramètre "search_query" est requis pour action=text' }]
                };
            }
            const namedPath = namedPathFieldOf(args.search_query, args.workspace).catch(() => null);
            // #1324: Translate workspace "all"/"*" to undefined (same as semantic path)
            let textWorkspace: string | undefined = args.workspace;
            if (textWorkspace === '*' || textWorkspace === 'all') {
                textWorkspace = undefined;
            }
            // Appeler directement le fallback textuel
            await ensureCacheFreshCallback({ workspace: textWorkspace });
            const fallbackArgs: SearchFallbackArgs = {
                query: args.search_query,
                workspace: textWorkspace,
                source: args.source,
                // #2548: Propagate max_results
                max_results: Math.min(Math.max(args.max_results || 10, 1), 100),
                // #936: propagate the pagination cursor (text mode slices after ranking)
                offset: Math.min(Math.max(args.offset || 0, 0), 10000),
                // #2920: see the semantic-fallback site above — only the
                // non-applicable filters are flagged, the other three are applied.
                filters_requested: !!(
                    args.chunk_type || args.role || args.tool_name ||
                    args.model || args.exclude_tool_results
                ),
                has_errors: args.has_errors,
                start_date: args.start_date,
                end_date: args.end_date
            };
            return withNamedPath(
                await handleSearchTasksSemanticFallback(fallbackArgs, conversationCache),
                await namedPath,
            );
        }

        case 'diagnose': {
            // Déléguer au handler sémantique en mode diagnostic
            // #4005: Use a query representative of the diagnose action (index health check).
            // Previous hardcoded 'diagnose' string was meaningless for semantic measurement.
            const diagnoseArgs: SearchTasksByContentArgs = {
                search_query: args.search_query || '_index_diagnostic_probe_',
                diagnose_index: true,
                // #2634: Forward circuit-breaker reset (action: "diagnose" path)
                reset_circuit_breaker: args.reset_circuit_breaker,
            };
            return await searchTasksByContentTool.handler(
                diagnoseArgs,
                conversationCache,
                ensureCacheFreshCallback,
                fallbackHandler,
                diagnoseHandler
            );
        }

        default:
            return {
                isError: true,
                content: [{ type: 'text', text: `Action non supportée: ${(args as any).action}` }]
            };
    }
}
