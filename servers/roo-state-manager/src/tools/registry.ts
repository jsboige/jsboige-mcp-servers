/**
 * Registre central des outils MCP
 *
 * Ce fichier centralise l'enregistrement de tous les outils du serveur MCP.
 * Il gère le mapping entre les noms d'outils et leurs handlers.
 *
 * #1145 perf: Barrel import broken — ListTools uses static tool-definitions.ts
 * (zero handler imports), CallTool uses per-case dynamic imports.
 * Startup: tool-definitions.ts loads in <1ms. Handler modules load on first call.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema, CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { ServerState } from '../services/state-manager.service.js';
import { allToolDefinitions } from './tool-definitions.js';
import { InventoryArgsSchema } from './roosync/inventory.js';
import { GenericError, GenericErrorCode } from '@vibesync/core/types/errors';
import * as path from 'path';
import { existsSync } from 'fs';
import { CACHE_CONFIG } from '../config/server-config.js';
import { createLogger } from '@vibesync/core/utils/logger';
import { getToolTimeoutMs } from '@vibesync/core/config/tool-timeouts';
import { formatErrorForLog } from '../utils/error-format.js';
import { getServerCapabilities, type Capability } from '@vibesync/core/utils/server-capabilities';
import { resolveFullConversationSkeleton, hydrateTier3SkeletonFromCache } from '../utils/server-helpers.js';
import { startEventLoopLagMonitor } from '../utils/event-loop-lag.js';
import { ensureBackfillMarkersFresh } from '@vibesync/core/services/unified-store/pg-backfill-marker';

// 511396f0: Lazy-loaded heavy modules — these pull deep ESM dependency chains
// (roo-storage-detector → glob, cache-manager, skeleton-*; background-services → task-indexer, etc.)
// Static imports added 7.8s to startup. Lazy loaders defer until first tool call.
let _rooStorageDetector: typeof import('../utils/roo-storage-detector.js') | null = null;
async function getRooStorageDetector() {
	if (!_rooStorageDetector) _rooStorageDetector = await import('../utils/roo-storage-detector.js');
	return _rooStorageDetector;
}
let _claudeStorageDetector: typeof import('../utils/claude-storage-detector.js') | null = null;
async function getClaudeStorageDetector() {
	if (!_claudeStorageDetector) _claudeStorageDetector = await import('../utils/claude-storage-detector.js');
	return _claudeStorageDetector;
}
let _autoHeartbeatModule: typeof import('../utils/auto-heartbeat.js') | null = null;
async function getAutoHeartbeat() {
	if (!_autoHeartbeatModule) _autoHeartbeatModule = await import('../utils/auto-heartbeat.js');
	return _autoHeartbeatModule;
}
let _bgServices: typeof import('../services/background-services.js') | null = null;
async function getBackgroundServices() {
	if (!_bgServices) _bgServices = await import('../services/background-services.js');
	return _bgServices;
}

const registryLogger = createLogger('ToolRegistry');

// #2267 / #3205: the per-tool table and `getToolTimeoutMs` moved to
// ../config/tool-timeouts.js, next to the GLOBAL guard from index.ts that races
// this one. They governed the same call from two files that never imported each
// other, so nothing could compare them and the outer one silently preempted this
// budget for roosync_dashboard (300s vs 720s). Re-exported here so every existing
// importer — registry.test.ts among them — keeps resolving it from this module.
export { getToolTimeoutMs } from '@vibesync/core/config/tool-timeouts';

// #1665: Export registry logger globally for tests
(global as any).registryLogger = registryLogger;

// #1635: Tool → required capability mapping.
// Tools not listed here have no capability dependency (always available).
export const TOOL_CAPABILITIES: Record<string, Capability[]> = {
	// RooSync/sharedPath-dependent tools
	roosync_read: ['sharedPath'],
	roosync_send: ['sharedPath'],
	roosync_manage: ['sharedPath'],
	roosync_attachments: ['sharedPath'],
	roosync_messages: ['sharedPath'], // #1841 Cluster G: consolidated messaging
	roosync_dashboard: ['sharedPath'],
	roosync_update_dashboard: ['sharedPath'],
	roosync_refresh_dashboard: ['sharedPath'],
	roosync_get_status: ['sharedPath'],
	roosync_inventory: ['sharedPath'],
	roosync_health_view: ['sharedPath'], // #2224: backward-compat redirect → inventory(type: "health")
	roosync_config: ['sharedPath'],
	roosync_compare_config: ['sharedPath'],
	roosync_harmonization: ['sharedPath'], // #3545 — campagne d'harmonisation (store partagé)
	// [REMOVED CONS-8 #603] roosync_list_diffs, roosync_decision — dead tools
	// (roosync_init rewired to the real handler #2406, ms#1392 — no longer dead)
	roosync_diagnose: ['sharedPath'],
	roosync_baseline: ['sharedPath'],
	roosync_indexing: ['sharedPath'],
	roosync_mcp_management: ['sharedPath'],
	roosync_storage_management: ['sharedPath'],
	conversation_browser: ['sharedPath'],
	export_data: ['sharedPath'],
	maintenance: ['sharedPath'],
	storage_info: ['sharedPath'],
	// Qdrant-dependent tools
	roosync_search: ['qdrant', 'embeddings'],
	codebase_search: ['qdrant', 'embeddings'],
};

/**
 * Enregistre le handler pour ListTools
 * Uses static tool-definitions.ts — zero handler imports, instant startup.
 */
export type ToolDomain = 'all' | 'vibesync' | 'conversations';

const VIBESYNC_TOOLS = new Set([
    'roosync_dashboard', 'roosync_messages', 'roosync_config', 'roosync_compare_config',
    'roosync_baseline', 'roosync_inventory', 'roosync_mcp_management',
    'roosync_harmonization', 'roosync_claudish_cascade', 'claudish_traffic',
]);
const CONVERSATION_TOOLS = new Set([
    'conversation_browser', 'codebase_search', 'roosync_search', 'roosync_indexing',
    'export_data', 'roosync_storage_management', 'roosync_diagnose', 'read_vscode_logs',
]);

export function isToolInDomain(name: string, domain: ToolDomain): boolean {
    return domain === 'all' || (domain === 'vibesync' ? VIBESYNC_TOOLS : CONVERSATION_TOOLS).has(name);
}

export function registerListToolsHandler(server: Server, domain: ToolDomain = 'all'): void {
    // #1861: Inject server reference for workspace auto-detection (listRoots)
    import('../utils/workspace-resolver.js').then(({ setServerReference }) => {
        setServerReference(server);
    }).catch(() => {});

    server.setRequestHandler(ListToolsRequestSchema, async () => {
        // The historical entry point publishes the whole list, the one the budget guard measures.
        if (domain === 'all') return { tools: allToolDefinitions as any[] };
        return {
            tools: (allToolDefinitions as any[]).filter(tool => isToolInDomain(tool.name, domain)),
        };
    });
}

/**
 * Enregistre le handler pour CallTool avec tous les outils
 * Each case does its own dynamic import — only loads the module it needs.
 */
export function registerCallToolHandler(
    server: Server,
    state: ServerState,
    handleTouchMcpSettings: () => Promise<CallToolResult>,
    // #519: handleExportConversationJson et handleExportConversationCsv retirés (CONS-10 legacy)
    ensureSkeletonCacheIsFresh: (args?: { workspace?: string }) => Promise<boolean>,
    saveSkeletonToDisk: (skeleton: any) => Promise<void>,
    domain: ToolDomain = 'all'
): void {
    server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
        const { name, arguments: args } = request.params;
        if (!isToolInDomain(name, domain)) {
            return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
        }
        // Temporary cast: cache holds SkeletonHeader but many callees still expect StoredConversation.
        // Safe because those callees only read header fields. Will be fixed in follow-up refactor.
        const cache = state.conversationCache as any as Map<string, import('../services/unified-store/types.js').StoredConversation>;

        const toolCallStart = Date.now();
        const loopLag = startEventLoopLagMonitor();
        let result: CallToolResult;

        // #1635: Capability guard — check degraded capabilities before executing tool.
        const requiredCaps = TOOL_CAPABILITIES[name];
        if (requiredCaps) {
            const caps = getServerCapabilities();
            const degraded = requiredCaps.filter(c => !caps.isAvailable(c));
            if (degraded.length > 0) {
                const reasons = degraded
                    .map(c => `${c}: ${caps.getDegradedReason(c)}`)
                    .join('; ');
                registryLogger.warn(`Tool "${name}" blocked — degraded capabilities: ${reasons}`);
                return {
                    content: [{
                        type: 'text',
                        text: `⚠️ Tool "${name}" indisponible — mode dégradé.\n\n` +
                            `Capacité(s) manquante(s): ${degraded.join(', ')}\n` +
                            `Raison: ${reasons}\n\n` +
                            `Vérifiez le fichier .env du serveur et redémarrez.`,
                    }],
                    isError: true,
                };
            }
        }

        // #4131 Phase D — a cold host (one-shot `claude -p`, fresh MCP spawn)
        // can receive its first write before initializeBackfillMarkers()
        // resolves: the PRIMARY gates then read the marker as 'unknown' and the
        // write lands on the G: files instead of PG (measured on ai-01, 03/11
        // 04:35:18Z and 05:28:34Z — two sends from hosts started that second).
        // Reads already await the marker (roosync-channel-read.ts) and so does
        // the send CLI (#1624); this closes the tool path. Warm host: a
        // synchronous check. Cold host: one lookup bounded at 3 s, joined with
        // the startup one. A failure leaves the gates on their cached answer.
        if (requiredCaps?.includes('sharedPath')) {
            try {
                await ensureBackfillMarkersFresh();
            } catch (error) {
                registryLogger.warn('[backfill-marker] pre-dispatch refresh failed — gates keep their cached answer', formatErrorForLog(error));
            }
        }

        const toolTimeoutMs = getToolTimeoutMs(name);

        try {
        // #2267: Wrap tool execution in Promise.race with per-tool timeout.
        // Prevents indefinite hangs (22h observed) from stuck GDrive reads,
        // dead transport bridges, or unresponsive Qdrant.
        result = await Promise.race([
            (async () => {
                switch (name) {
           // CONS-13: Outil Storage consolidé
           case 'storage_info': {
               const m = await import('./storage/index.js');
               result = await m.handleStorageInfo(args as any);
               break;
           }
           // #519: Anciens outils storage retirés (detect_storage, get_storage_stats)
            case 'touch_mcp_settings':
                result = await handleTouchMcpSettings();
                break;
            // CONS-13: Outil Maintenance consolidé
            case 'maintenance': {
                const m = await import('./maintenance/index.js');
                result = await m.handleMaintenance(args as any, cache, state);
                break;
            }
            // [REMOVED] build_skeleton_cache — #625 dead code cleanup (not in alwaysAllow)
            // CONS-X (#457): Outil consolidé conversation_browser
            case 'conversation_browser': {
                const m = await import('./conversation/conversation-browser.js');
                result = await m.handleConversationBrowser(
                    args as any,
                    cache,
                    async () => { await ensureSkeletonCacheIsFresh(); },
                    CACHE_CONFIG.DEFAULT_WORKSPACE,  // contextWorkspace: utilise process.cwd() ou WORKSPACE_PATH
                    async (id: string) => {
                        // 0. rx#6123 — a local Claude session is read from its transcript,
                        //    as with `source: "claude"`: the copy of the cache is cut at
                        //    400 characters per message and stays at its first read.
                        //    Not written to the cache (budget of `summarize`, see 4.).
                        if (id.startsWith('claude-')) {
                            try {
                                const { readLocalClaudeConversation } = await import('./summary/roosync-summarize.tool.js');
                                const local = await readLocalClaudeConversation(id, 2000);
                                if ((local?.sequence ?? []).length > 0) return local;
                            } catch { /* the steps below still serve the copy */ }
                        }
                        // 1. Try RAM cache first
                        const cached = cache.get(id);
                        if (cached) {
                            // #1244 Couche 2.3 — Source unifiee : Tier 2 (Claude) et Tier 3 (Archive)
                            // stockent des squelettes COMPLETS (avec sequence) directement dans le cache.
                            // Seul Tier 1 (Roo local) stocke des SkeletonHeader et necessite loadFullSkeleton.
                            // On detecte la presence d'un sequence non-vide pour court-circuiter loadFullSkeleton
                            // sur les tiers chauds — sinon les archives etaient perdues car loadFullSkeleton
                            // ne lit que `<storage>/tasks/.skeletons/<id>.json` (Tier 1 disk).
                            const cachedAny = cached as any;
                            const hasFullSequence = Array.isArray(cachedAny.sequence) && cachedAny.sequence.length > 0;
                            if (hasFullSequence) {
                                return cached as any;
                            }
                            // #1110: Cache holds headers only (Tier 1 Roo) — load full skeleton on demand
                            if (cached.metadata.messageCount > 0) {
                                const { loadFullSkeleton } = await getBackgroundServices();
                                const full = await loadFullSkeleton(id, cache);
                                if (full) return full;
                                // Fall through to disk scan if full skeleton load fails
                            } else {
                                // #2307 (resolver frere): un id claude-* indexe a 0 peut avoir grandi
                                // depuis l'indexation - consulter le detector AVANT de rendre un
                                // squelette vide (meme ordre que le fix export ms#1469). Echec muet
                                // (null / sequence vide) -> comportement inchange (header rendu).
                                if (id.startsWith('claude-')) {
                                    try {
                                        const { ClaudeStorageDetector } = await getClaudeStorageDetector();
                                        const skeleton = await ClaudeStorageDetector.findConversationById(id);
                                        if (skeleton && (skeleton.sequence ?? []).length > 0) {
                                            cache.set(id, skeleton);
                                            return skeleton;
                                        }
                                    } catch { /* Claude fallback failed - header vide rendu */ }
                                }
                                // Empty conversation — return header as skeleton (no sequence needed)
                                return { ...cached, sequence: [] } as any;
                            }
                        }
                        // 2. Claude Code sessions (taskId starts with 'claude-')
                        if (id.startsWith('claude-')) {
                            try {
                                const { ClaudeStorageDetector } = await getClaudeStorageDetector();
                                const skeleton = await ClaudeStorageDetector.findConversationById(id);
                                if (skeleton) {
                                    cache.set(id, skeleton);
                                    return skeleton;
                                }
                            } catch { /* Claude fallback failed */ }
                            // #3661 AC8 — un claude-* absent du store local peut vivre en
                            // archive Tier 3 (conversation Claude d'une AUTRE machine) :
                            // ne pas court-circuiter le peek Tier 3 ci-dessous.
                        }
                        // 2b. #3661 AC8 — Tier 3 stub (archive GDrive) : le corps
                        //     vit dans le SkeletonCacheService, pas dans conversationCache.
                        //     Peek + hydratation à la demande — pré-#1163 le corps
                        //     résidait en RAM ; depuis les stubs, le view d'une
                        //     archive listée rendait null sans cette branche.
                        const tier3 = await hydrateTier3SkeletonFromCache(id, cache);
                        if (tier3) return tier3;
                        // 3. Fallback: scan disk for Roo conversations
                        // #2191 fail-fast: un id claude-* ne peut JAMAIS vivre dans
                        // tasks/ Roo (ids Roo = timestamps hex). Après un miss
                        // Claude-local (étape 2) et un miss Tier 3 (étape 2b), ce
                        // scan n'est que du travail impossible: detectStorageLocations()
                        // globe globalStorage — des secondes à dizaines de secondes sur
                        // un siège Roo chargé — pour un existsSync qui ne peut pas
                        // matcher, tandis que le timeout dur #1262 (30 s) frappe avant
                        // le CONVERSATION_NOT_FOUND net du summarize. Sauter rend
                        // l'échec immédiat.
                        if (!id.startsWith('claude-')) {
                            try {
                                const { RooStorageDetector } = await getRooStorageDetector();
                               const locations = await RooStorageDetector.detectStorageLocations();
                                for (const loc of locations) {
                                    // #1325: detectStorageLocations returns base paths, need 'tasks' segment
                                    const taskPath = path.join(loc, 'tasks', id);
                                    if (existsSync(taskPath)) {
                                        const skeleton = await RooStorageDetector.analyzeConversation(id, taskPath);
                                        if (skeleton) {
                                            cache.set(id, skeleton);
                                            return skeleton;
                                        }
                                    }
                                }
                            } catch { /* disk fallback failed */ }
                        }
                        // 4. #5233 — palier PG (session d'une autre machine) : le
                        //    même chargeur que `view` (#2191), même gate. Budget
                        //    de contenu 2000 = celui de la source claude pour
                        //    trace/cluster. Un miss ou une panne PG rend null,
                        //    comportement d'avant.
                        //    Revue ai-01 c0374 : ce squelette BUDGÉTÉ n'entre PAS
                        //    dans le cache partagé — `view` le lirait tel quel
                        //    (contenu coupé, sans la ligne de provenance PG) au
                        //    lieu de son chargement PG non coupé
                        //    (renderFromUnifiedStore), et saveSkeletonIndex
                        //    pourrait le persister. Rendu à l'appelant seul.
                        try {
                            const { loadPgConversationBody } = await import('../services/unified-store/conversation-list-store.js');
                            const pgSkeleton = await loadPgConversationBody(id, { maxContentLength: 2000 });
                            if (pgSkeleton) {
                                return pgSkeleton;
                            }
                        } catch { /* PG unavailable — historical miss */ }
                        return null;
                    },
                    async (rootId: string) => {
                        // Fonction findChildTasks pour le mode cluster
                        // #2191 fail-fast (même garde que getSkeleton): un rootId
                        // claude-* ne peut pas être une tâche Roo locale — le scan
                        // disque est du travail impossible, le cache RAM reste la
                        // seule source d'enfants pour un root Claude.
                        if (!rootId.startsWith('claude-')) {
                            try {
                                const { RooStorageDetector } = await getRooStorageDetector();
                               const locations = await RooStorageDetector.detectStorageLocations();
                                for (const loc of locations) {
                                    // #1325: detectStorageLocations returns base paths, need 'tasks' segment
                                    const taskPath = path.join(loc, 'tasks', rootId);
                                    if (existsSync(taskPath)) {
                                        const skeleton = await RooStorageDetector.analyzeConversation(rootId, taskPath);
                                        if (skeleton && !cache.has(rootId)) {
                                            cache.set(rootId, skeleton);
                                        }
                                    }
                                }
                            } catch { /* ignore disk errors */ }
                        }
                        const allTasks = Array.from(cache.values());
                        return allTasks.filter(task => task.metadata?.parentTaskId === rootId);
                    },
                    state // Pass serverState for rebuild action
                );
                break;
            }
            // #1841 Cluster H: task_export deprecated — redirects to export_data(format: "markdown"/"debug")
            case 'task_export': {
                const taskArgs = args as any;
                // Map task_export action → export_data target/format
                const mappedArgs: any = {
                    ...taskArgs,
                    target: taskArgs.action === 'debug' ? 'task' : 'conversation',
                    format: taskArgs.action || 'markdown',
                    // Map snake_case params to camelCase
                    conversationId: taskArgs.conversation_id,
                    maxDepth: taskArgs.max_depth,
                    includeSiblings: taskArgs.include_siblings,
                    currentTaskId: taskArgs.current_task_id,
                    truncateInstruction: taskArgs.truncate_instruction,
                    showMetadata: taskArgs.show_metadata,
                    outputFormat: taskArgs.output_format,
                    taskId: taskArgs.task_id,
                };
                delete mappedArgs.action;
                delete mappedArgs.conversation_id;
                delete mappedArgs.max_depth;
                delete mappedArgs.include_siblings;
                delete mappedArgs.current_task_id;
                delete mappedArgs.truncate_instruction;
                delete mappedArgs.show_metadata;
                delete mappedArgs.output_format;
                delete mappedArgs.task_id;

                const m = await import('./export/export-data.js');
                result = await m.handleExportData(
                    mappedArgs,
                    cache,
                    state.xmlExporterService,
                    async (options?: { workspace?: string }) => { await ensureSkeletonCacheIsFresh(options); },
                    // #3007: resolve full skeleton (cache header-only → disk load) instead of
                    // returning the SkeletonHeader without its sequence.
                    async (id: string) => resolveFullConversationSkeleton(id, cache)
                );
                break;
            }
            case 'view_task_details': {
                const m = await import('./conversation/view-details.tool.js');
                result = await m.viewTaskDetailsTool.handler(args as any, cache);
                break;
            }
            // CONS-11: Outil unifié roosync_search
            case 'roosync_search': {
                const m = await import('./search/roosync-search.tool.js');
                const mFallback = await import('./search/search-fallback.tool.js');
                const mDiagnose = await import('./indexing/diagnose-index.tool.js');
                result = await m.handleRooSyncSearch(
                    args as any,
                    cache,
                    ensureSkeletonCacheIsFresh,
                    mFallback.handleSearchTasksSemanticFallback,
                    () => mDiagnose.handleDiagnoseSemanticIndex(cache)
                );
                break;
            }
            // #452 Phase 2: Recherche sémantique dans le code workspace
            case 'codebase_search': {
                const m = await import('./search/search-codebase.tool.js');
                result = await m.handleCodebaseSearch(args as any);
                break;
            }
            // CONS-11: Outil unifié roosync_indexing
            case 'roosync_indexing': {
                const m = await import('./indexing/roosync-indexing.tool.js');
                const mMaint = await import('./maintenance/index.js');
                result = await m.handleRooSyncIndexing(
                    args as any,
                    cache,
                    ensureSkeletonCacheIsFresh,
                    saveSkeletonToDisk,
                    state.qdrantIndexQueue,
                    (enabled: boolean) => { state.isQdrantIndexingEnabled = enabled; },
                    mMaint.handleRebuildTaskIndex,
                    {
                        qdrantIndexQueue: state.qdrantIndexQueue,
                        qdrantIndexInterval: state.qdrantIndexInterval,
                        isQdrantIndexingEnabled: state.isQdrantIndexingEnabled,
                        indexingMetrics: state.indexingMetrics,
                        // #2766 S2+: dead-letter surfaces to the status tool.
                        deadLetterQueue: state.deadLetterQueue,
                        deadLetterDetails: state.deadLetterDetails,
                        // #3279: #3014 added is_leader/leader_pid/leader_lock_age_ms to the
                        // status output, reading them off this object through casts
                        // (`(state as { machineId?: string }).machineId`). This literal never
                        // supplied them, and the parameter's declared type (IndexingState) is
                        // the per-task shape that holds neither — so a cast asserted a shape
                        // nothing checked, at both ends. Measured on ai-01 2026-08-27: a live
                        // leader lock (PID 38276, renewed 1.3 min earlier) rendered as
                        // is_leader:false / leader_pid:null, i.e. identical to "no leader at
                        // all", and the explanatory follower hint never fired. `is_leader` was
                        // `undefined === true` — false on every machine, leader included.
                        // The #3014 unit tests stayed green throughout because they build
                        // their own state literal and pass these two fields themselves: they
                        // prove the tool RENDERS what it is given, never that the wiring
                        // DELIVERS it. roosync-indexing.wiring.test.ts guards this literal.
                        machineId: state.machineId,
                        isIndexLeader: state.isIndexLeader,
                        // #4352 W4: the oldest-enqueued marker must WRITE
                        // THROUGH to the host state — this literal copies
                        // scalars by value, so a plain field would strand the
                        // stamp on a discarded copy (the #3279 trap, read/write
                        // variant). Accessors alias the field instead.
                        get qdrantIndexOldestEnqueuedAt() { return state.qdrantIndexOldestEnqueuedAt; },
                        set qdrantIndexOldestEnqueuedAt(value: number | null | undefined) { state.qdrantIndexOldestEnqueuedAt = value; },
                    }
                );
                break;
            }
            // [REMOVED] search_tasks_by_content — #625 dead code cleanup (not in alwaysAllow)
            case 'debug_analyze_conversation': {
                const m = await import('./conversation/debug-analyze.tool.js');
                result = await m.debugAnalyzeTool.handler(args as any, cache);
                break;
            }
            // CONS-9: debug_task_parsing retiré (remplacé par task_export action='debug')
            case 'read_vscode_logs': {
                const m = await import('./read-vscode-logs.js');
                result = await m.readVscodeLogs.handler(args as any);
                break;
            }
            case 'claudish_traffic': {
                const m = await import('./claudish-traffic.js');
                result = await m.claudishTraffic.handler(args as any);
                break;
            }
            case 'manage_mcp_settings': {
                const m = await import('./manage-mcp-settings.js');
                result = await m.manageMcpSettings.handler(args as any);
                break;
            }
            case 'index_task_semantic': {
                const m = await import('./indexing/index.js');
                result = await m.indexTaskSemanticTool.handler(
                    args as any,
                    cache,
                    ensureSkeletonCacheIsFresh
                );
                break;
            }
            case 'reset_qdrant_collection': {
                const m = await import('./indexing/index.js');
                result = await m.resetQdrantCollectionTool.handler(
                    args as any,
                    cache,
                    saveSkeletonToDisk,
                    state.qdrantIndexQueue,
                    (enabled: boolean) => { state.isQdrantIndexingEnabled = enabled; },
                    state // #4352 W4: stamps the oldest-enqueued marker on reindex enqueues
                );
                break;
            }
            case 'rebuild_and_restart_mcp': {
                const m = await import('./rebuild-and-restart.js');
                result = await m.rebuildAndRestart.handler(args as any);
                break;
            }
            case 'get_mcp_best_practices': {
                // #1935 Cluster D: backward compat — call original handler directly
                const m = await import('./get_mcp_best_practices.js');
                result = await m.getMcpBestPractices.handler({ mcp_name: (args as any)?.mcp_name });
                break;
            }
            // #814: rebuild_task_index redirects to new implementation (backward compat)
            case 'rebuild_task_index': {
                const m = await import('./maintenance/index.js');
                result = await m.handleRebuildTaskIndex(args as any);
                break;
            }
            case 'diagnose_conversation_bom': {
                const m = await import('./repair/index.js');
                result = await m.diagnoseConversationBomTool.handler(args as any);
                break;
            }
            case 'repair_conversation_bom': {
                const m = await import('./repair/index.js');
                result = await m.repairConversationBomTool.handler(args as any);
                break;
            }

           // CONS-10: Outils Export consolidés (6→2)
           case 'export_data': {
               const m = await import('./export/export-data.js');
               result = await m.handleExportData(
                   args as any,
                   cache,
                   state.xmlExporterService,
                   async (options?: { workspace?: string }) => { await ensureSkeletonCacheIsFresh(options); },
                   // #3007: resolve full skeleton (cache header-only → disk load) instead of
                   // returning the SkeletonHeader without its sequence.
                   async (id: string) => resolveFullConversationSkeleton(id, cache)
               );
               break;
           }
           case 'export_config': {
               const m = await import('./export/export-config.js');
               result = await m.handleExportConfig(args as any, state.exportConfigManager);
               break;
           }

           // CLEANUP-2: Legacy summary tools handlers retirés (generate_trace_summary, generate_cluster_summary, get_conversation_synthesis)
           // Remplacés par roosync_summarize (CONS-12) ; capacité reprise par conversation_browser(action: "summarize")
           // #519: Legacy export tools handlers retirés (CONS-10) - utiliser export_data et export_config
            case 'get_raw_conversation': {
                const m = await import('./conversation/get-raw.tool.js');
                result = await m.getRawConversationTool.handler(args as any);
                break;
            }
          // CLEANUP-2: getConversationSynthesisTool handler retiré (capacité reprise par conversation_browser(action: "summarize"))
          // CONS-9: export_task_tree_markdown retiré (remplacé par task_export action='markdown')

          // Diagnostic Tools - WP4
          // #1935 Cluster D: analyze_roosync_problems redirects to roosync_diagnose(action: "analyze")
          case 'analyze_roosync_problems': {
              try {
                  const m = await import('./roosync/diagnose.js');
                  const redirectArgs = { ...args, action: 'analyze' as const };
                  const diagResult = await m.roosyncDiagnose(redirectArgs as any);
                  result = { content: [{ type: 'text', text: JSON.stringify(diagResult, null, 2) }] };
              } catch (error) {
                  result = { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
              }
              break;
          }

          // RooSync tools - Batch 6 synchronization
          // #1935 Cluster E: roosync_get_status redirects to roosync_inventory(type: "status")
          case 'roosync_get_status': {
              try {
                  const m = await import('./roosync/inventory.js');
                  // Map legacy parameter: machineFilter → machineId for inventory schema
                  const legacyArgs = args as Record<string, unknown>;
                  const redirectArgs = InventoryArgsSchema.parse({
                      type: 'status',
                      machineId: legacyArgs.machineId ?? legacyArgs.machineFilter,
                      resetCache: legacyArgs.resetCache,
                      detail: legacyArgs.detail,
                      includeDetails: legacyArgs.includeDetails,
                  });
                  const invResult = await m.inventoryTool.execute(redirectArgs, {} as any);
                  if (invResult.success) {
                      result = { content: [{ type: 'text', text: JSON.stringify(invResult.data, null, 2) }] };
                  } else {
                      result = { content: [{ type: 'text', text: `Error: ${invResult.error?.message}` }], isError: true };
                  }
              } catch (error) {
                  result = { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
              }
              break;
          }
          // #2224: roosync_health_view standalone → redirect to roosync_inventory(type: "health")
          case 'roosync_health_view': {
              try {
                  const m = await import('./roosync/inventory.js');
                  const legacyArgs = args as Record<string, unknown>;
                  const redirectArgs = InventoryArgsSchema.parse({
                      type: 'health',
                      machineId: legacyArgs.machineId,
                      includeEnvCheck: legacyArgs.includeEnvCheck,
                      format: legacyArgs.format,
                  });
                  const invResult = await m.inventoryTool.execute(redirectArgs, {} as any);
                  if (invResult.success) {
                      const data = invResult.data as any;
                      const text = data?.markdownContent ?? JSON.stringify(data, null, 2);
                      result = { content: [{ type: 'text', text }] };
                  } else {
                      result = { content: [{ type: 'text', text: `Error: ${invResult.error?.message}` }], isError: true };
                  }
              } catch (error) {
                  result = { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
              }
              break;
          }
          case 'roosync_compare_config': {
              try {
                  const m = await import('./roosync/compare-config.js');
                  const roosyncResult = await m.roosyncCompareConfig(args as any);
                  result = { content: [{ type: 'text', text: JSON.stringify(roosyncResult, null, 2) }] };
              } catch (error) {
                  result = { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
              }
              break;
          }
          // [REMOVED CONS-8 #603] roosync_list_diffs — thin wrapper, use compare_config
          case 'roosync_list_diffs': {
              result = {
                  content: [{ type: 'text', text: JSON.stringify({
                      status: 'deprecated',
                      message: 'roosync_list_diffs removed (CONS-8 #603). Thin wrapper with no unique logic.',
                      alternative: 'Use roosync_compare_config to compare configs between machines.'
                  }) }],
                  isError: false
              };
              break;
          }
          // #2406 (audit 02/10, P2) : rebranché — le stub CONS-8 #603 « all machines
          // initialized » était faux depuis l'arrivée de web2 (28/09) : le RSM ne
          // peut pas équiper une machine neuve. L'implémentation réelle (dashboard,
          // enregistrement machine, inventaire PowerShell) n'avait jamais quitté le tree.
          case 'roosync_init': {
              try {
                  const m = await import('./roosync/roosync_init.js');
                  const roosyncResult = await m.roosyncInit(args as any);
                  result = { content: [{ type: 'text', text: JSON.stringify(roosyncResult, null, 2) }] };
              } catch (error) {
                  result = { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
              }
              break;
          }
          case 'roosync_diagnose': {
              try {
                  const m = await import('./roosync/diagnose.js');
                  const roosyncResult = await m.roosyncDiagnose(args as any);
                  result = { content: [{ type: 'text', text: JSON.stringify(roosyncResult, null, 2) }] };
              } catch (error) {
                  result = { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
              }
              break;
          }
          // [REMOVED #603 P3] roosync_decision tombstone — usage measured null (greps, alwaysAllow,
          // git log -S, transcripts), dead-code tail (decision.ts/info/helpers + tests) deleted.
          // A stale client calling it now falls to the default unknown-tool path.
          // Consolidated tools: CallTool handlers for CONS-2/3/4/6 consolidated tools
          case 'roosync_baseline': {
              try {
                  const m = await import('./roosync/baseline.js');
                  const roosyncResult = await m.roosync_baseline(args as any);
                  result = { content: [{ type: 'text', text: JSON.stringify(roosyncResult, null, 2) }] };
              } catch (error) {
                  result = { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
              }
              break;
          }
          case 'roosync_config': {
              try {
                  const m = await import('./roosync/config.js');
                  const roosyncResult = await m.roosyncConfig(args as any);
                  result = { content: [{ type: 'text', text: JSON.stringify(roosyncResult, null, 2) }] };
              } catch (error) {
                  result = { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
              }
              break;
          }
          // #3545 — campagne d'harmonisation flotte (canon, dispatch, confirmations, relances, drift)
          case 'roosync_harmonization': {
              try {
                  const m = await import('./roosync/harmonization.js');
                  const roosyncResult = await m.roosyncHarmonization(args as any);
                  result = { content: [{ type: 'text', text: JSON.stringify(roosyncResult, null, 2) }] };
              } catch (error) {
                  result = { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
              }
              break;
          }
          case 'roosync_claudish_cascade': {
              try {
                  const m = await import('./roosync/claudish-cascade.js');
                  const cascadeResult = await m.roosyncClaudishCascade(args);
                  result = { content: [{ type: 'text', text: JSON.stringify(cascadeResult, null, 2) }] };
              } catch (error) {
                  result = { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
              }
              break;
          }
          case 'roosync_inventory': {
              try {
                  const m = await import('./roosync/inventory.js');
                  const invResult = await m.inventoryTool.execute(args as any, {} as any);
                  if (invResult.success) {
                      result = { content: [{ type: 'text', text: JSON.stringify(invResult.data, null, 2) }] };
                  } else {
                      result = { content: [{ type: 'text', text: `Error: ${invResult.error?.message}` }], isError: true };
                  }
              } catch (error) {
                  result = { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
              }
              break;
          }
          // #1863 FUSION A2: roosync_machines removed — redirects to roosync_inventory(type: "machines")
          // #1609: roosync_heartbeat retiré — auto-heartbeat now triggered on any tool call
          // #1320: Lifecycle state machine → re-câblé comme action de roosync_diagnose (#512 arbitrage A)
          // Redirect backward-compat callers to roosync_diagnose(action: "lifecycle", ...)
          case 'roosync_report_lifecycle': {
              try {
                  const m = await import('./roosync/diagnose.js');
                  const lcArgs = { ...args, action: 'lifecycle' as const };
                  const lcResult = await m.roosyncDiagnose(lcArgs as any);
                  result = { content: [{ type: 'text', text: JSON.stringify(lcResult, null, 2) }] };
              } catch (error) {
                  result = { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
              }
              break;
          }
          // CONS-1: Outils messagerie consolidés (6→3)
           case 'roosync_send': {
               try {
                   const m = await import('./roosync/send.js');
                   result = await m.roosyncSend(args as any) as CallToolResult;
               } catch (error) {
                   result = { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
               }
               break;
           }
           case 'roosync_read': {
               try {
                   const m = await import('./roosync/read.js');
                   result = await m.roosyncRead(args as any) as CallToolResult;
               } catch (error) {
                   result = { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
               }
               break;
           }
           case 'roosync_manage': {
               try {
                   const m = await import('./roosync/manage.js');
                   result = await m.roosyncManage(args as any) as CallToolResult;
               } catch (error) {
                   result = { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
               }
               break;
           }
          // #1841 Cluster G: Outil consolide messagerie (4→1: send+read+manage+attachments)
           case 'roosync_messages': {
               try {
                   const m = await import('./roosync/messages.js');
                   result = await m.roosyncMessages(args as any) as CallToolResult;
               } catch (error) {
                   result = { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
               }
               break;
           }
          // #1863 FUSION A3: roosync_cleanup_messages removed — redirects to roosync_manage(action: "bulk_mark_read"/"bulk_archive")
          // [REMOVED] 6 legacy messaging wrappers — #625 dead code cleanup (not in alwaysAllow)
           // roosync_send_message, roosync_read_inbox, roosync_get_message,
           // roosync_mark_message_read, roosync_archive_message, roosync_reply_message
           // Replaced by: roosync_send, roosync_read, roosync_manage
           // CONS-7: Outil consolidé gestion pièces jointes
           case 'roosync_attachments': {
               try {
                   const m = await import('./roosync/roosync-attachments.tool.js');
                   result = await m.roosyncAttachments(args as any) as CallToolResult;
               } catch (error) {
                   result = { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
               }
               break;
           }
           // #1935 Cluster B: Backward-compat redirect → roosync_dashboard(action: "refresh")
           case 'roosync_refresh_dashboard': {
               try {
                   const m = await import('./roosync/dashboard.js');
                   const dashboardResult = await m.roosyncDashboard({ ...args, action: 'refresh' } as any);
                   result = { content: [{ type: 'text', text: JSON.stringify(dashboardResult, null, 2) }] };
               } catch (error) {
                   result = { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
               }
               break;
           }
           // #1935 Cluster B: Backward-compat redirect → roosync_dashboard(action: "update")
           case 'roosync_update_dashboard': {
               try {
                   const m = await import('./roosync/dashboard.js');
                   const updateArgs = { ...args, action: 'update' };
                   // Map old 'machine' param to machineId
                   if ((args as any).machine && !(args as any).machineId) {
                       (updateArgs as any).machineId = (args as any).machine;
                   }
                   const dashboardResult = await m.roosyncDashboard(updateArgs as any);
                   result = { content: [{ type: 'text', text: JSON.stringify(dashboardResult, null, 2) }] };
               } catch (error) {
                   result = { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
               }
               break;
           }
           // #675: Dashboards markdown partagés cross-machine
           case 'roosync_dashboard': {
               try {
                   const m = await import('./roosync/dashboard.js');
                   const dashboardResult = await m.roosyncDashboard(args as any);
                   // #1832: Return raw markdown when format=markdown (default) for read/read_overview
                   if (dashboardResult.markdownContent) {
                       result = { content: [{ type: 'text', text: dashboardResult.markdownContent }] };
                   } else {
                       result = { content: [{ type: 'text', text: JSON.stringify(dashboardResult, null, 2) }] };
                   }
               } catch (error) {
                   result = { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
               }
               break;
           }
           // CONS-#443 Groupe 2: Consolidation sync events (sync_on_offline + sync_on_online → roosync_sync_event)
           case 'roosync_sync_event': {
               try {
                   const m = await import('./roosync/sync-event.js');
                   const syncEventResult = await m.roosyncSyncEvent(args as any);
                   result = { content: [{ type: 'text', text: JSON.stringify(syncEventResult, null, 2) }] };
               } catch (error) {
                   result = { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
               }
               break;
           }
           // CONS-#443 Groupe 3: Consolidation MCP management (manage_mcp_settings + rebuild_and_restart_mcp + touch_mcp_settings → roosync_mcp_management)
           case 'roosync_mcp_management': {
               try {
                   const m = await import('./roosync/mcp-management.js');
                   const mcpManagementResult = await m.roosyncMcpManagement(args as any);
                   result = { content: [{ type: 'text', text: JSON.stringify(mcpManagementResult, null, 2) }] };
               } catch (error) {
                   result = { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
               }
               break;
           }
           // #595/#603: roosync_modes_management removed — modes-management.ts is an internal API only.
           // Use roosync_config(targets: ["modes-yaml"]) for mode config sync instead.
           // CONS-#443 Groupe 4: Consolidation Storage management (storage_info + maintenance → roosync_storage_management)
           case 'roosync_storage_management': {
               try {
                   const m = await import('./roosync/storage-management.js');
                   const storageManagementResult = await m.roosyncStorageManagement(args as any, cache, state);
                   result = { content: [{ type: 'text', text: JSON.stringify(storageManagementResult, null, 2) }] };
               } catch (error) {
                   result = { content: [{ type: 'text', text: `Error: ${(error as Error).message}` }], isError: true };
               }
               break;
           }
          // [REMOVED CONS-8 #603] roosync_claim — never adopted (#1836), no harness integration
          case 'roosync_claim': {
              result = {
                  content: [{ type: 'text', text: JSON.stringify({
                      status: 'deprecated',
                      message: 'roosync_claim removed (CONS-8 #603). Pre-claim enforcement was never adopted by the harness.',
                      alternative: 'Use dashboard [CLAIMED] tags for manual coordination (per .claude/rules/agent-claim-discipline.md).'
                  }) }],
                  isError: false
              };
              break;
          }
           default:
               throw new GenericError(`Tool not found: ${name}`, GenericErrorCode.INVALID_ARGUMENT);
           }
           // result was set by the switch cases via closure
           return result!;
            })(),
            new Promise<never>((_, reject) =>
                setTimeout(() => reject(new Error(
                    `Tool "${name}" timed out after ${toolTimeoutMs / 1000}s — ` +
                    `the work was NOT cancelled and may still be running in this host: re-read its state ` +
                    `before calling again. Possible cause: a long write, a stuck GDrive read, a dead ` +
                    `transport bridge, or an unresponsive Qdrant. See #2267.`
                )), toolTimeoutMs)
            ),
        ]);

        } catch (error) {
            const elapsed = Date.now() - toolCallStart;
            const errInfo = formatErrorForLog(error);
            registryLogger.error(`Tool call FAILED: ${name}`, {
                tool: name,
                elapsed: `${elapsed}ms`,
                loopLagMax: `${loopLag.read()}ms`,
                error: errInfo.message,
                stack: errInfo.stack
            });
            throw error;
        }

        // Log successful tool calls with duration
        const elapsed = Date.now() - toolCallStart;
        const isError = result?.isError === true;
        const loopLagMax = `${loopLag.read()}ms`;
        if (isError) {
            registryLogger.warn(`Tool call returned error: ${name}`, { tool: name, elapsed: `${elapsed}ms`, loopLagMax });
        } else if (elapsed > 5000) {
            registryLogger.warn(`Tool call SLOW: ${name}`, { tool: name, elapsed: `${elapsed}ms`, loopLagMax });
        } else {
            registryLogger.info(`Tool call OK: ${name}`, { tool: name, elapsed: `${elapsed}ms`, loopLagMax });
        }

        // #1609: Auto-heartbeat on any successful tool call
        const { autoHeartbeat } = await getAutoHeartbeat();
        await autoHeartbeat(name);

        return result;
    });
}
