/**
 * Tool definitions — static JSON Schema objects with ZERO handler imports.
 *
 * #1145 perf: Breaking the barrel import chain.
 * registry.ts registerListToolsHandler imports THIS file only (no handlers).
 * registerCallToolHandler uses per-case dynamic imports for each tool.
 *
 * DO NOT import any tool handler modules here.
 * #1470: dashboard schema derived from dashboard-schemas.ts (no handler imports).
 */

import { dashboardToolMetadata } from './roosync/dashboard-schemas.js';

type ToolPropertySchema = {
    type: string;
    enum?: readonly unknown[];
    default?: unknown;
    [key: string]: unknown;
};

/**
 * Flat multi-action schemas are rendered by some clients as one required signature.
 * Keep every non-action field explicitly nullable on the wire so those clients have
 * a lossless “not applicable” value. Defaults belong to action handlers, not here:
 * a schema default from another action would otherwise become a real argument.
 */
function nullableConversationProperties<T extends Record<string, ToolPropertySchema>>(
    properties: T
): Record<keyof T, Record<string, unknown>> {
    return Object.fromEntries(
        Object.entries(properties).map(([name, property]) => {
            const { default: _wireDefault, ...schema } = property;
            const nullable: Record<string, unknown> = {
                ...schema,
                type: [property.type, 'null']
            };

            if (property.enum) {
                nullable.enum = property.type === 'string'
                    ? [...property.enum, '', null]
                    : [...property.enum, null];
            }

            return [name, nullable];
        })
    ) as Record<keyof T, Record<string, unknown>>;
}

// ============================================================
// conversation_browser
// ============================================================
export const conversationBrowserDefinition = {
    name: 'conversation_browser',
    description: 'Navigate, visualize and summarize conversations. Actions: list, tree, current, view, summarize (trace/cluster), rebuild. Gotchas: (1) ALWAYS start with "list" to discover IDs — other actions need task_id. (2) synthesis is disabled (#788), use trace or cluster. (3) For view, use smart_truncation:true for conversations >10K chars. Validated usability criteria (#3174 AC4): view renders within the requested budget and is self-sufficient (no second call needed); list lets you pick a session from its output alone (ago, sizeHuman, workspaceShort, machineId, pagination); summarize reports exact numbers without render noise (no <style> block).',
    inputSchema: {
        type: 'object',
        properties: {
            action: { type: 'string', enum: ['list', 'tree', 'current', 'view', 'summarize', 'rebuild'], description: 'Start with "list" to discover task IDs.' },
            ...nullableConversationProperties({
                // --- list ---
            limit: { type: 'number', minimum: 1, maximum: 10000, description: '[list] Max conversations to return.' },
            page: { type: 'number', minimum: 1, maximum: 1000000, description: '[list] Page number (1-based). Default: 1.' },
            per_page: { type: 'number', minimum: 1, maximum: 100, description: '[list] Results per page (1-100; integers 1-9 are floored to 10 at runtime, #1245). Default: 10. #4002: bounded — NaN/0/floats rejected loudly at runtime.' },
            sortBy: { type: 'string', enum: ['lastActivity', 'messageCount', 'totalSize'] },
            sortOrder: { type: 'string', enum: ['asc', 'desc'] },
            pendingSubtaskOnly: { type: 'boolean' },
            contentPattern: { type: 'string' },
            workspacePathMatch: { type: 'string', enum: ['exact', 'normalized', 'substring'], description: '[list] Workspace matching strategy.' },
            startDate: { type: 'string', description: '[list] Start date filter (ISO 8601 or YYYY-MM-DD).' },
            endDate: { type: 'string', description: '[list] End date filter (ISO 8601 or YYYY-MM-DD).' },
            machineId: { type: 'string', description: '[list] Filter by machine ID.' },
            includeArchives: { type: 'boolean', description: '[list] Include cross-machine GDrive archives (Tier 3).' },
            // #3255 — camelCase on the wire, like the adjacent includeArchives (registry dispatch passes raw args).
            waitForArchives: { type: 'boolean', description: '[list] #3255 — Block until the Tier 3 archive cache is ready (bounded 45s). Default: false = local results render immediately; the response then carries the real tier3.status: ready | loading | deferred | failed (#4151 S3 — a PG-first seat reports deferred, not "loading", when the archive tier is simply not served).' },
            // --- tree ---
            conversation_id: { type: 'string', description: '[tree] Conversation ID.' },
            max_depth: { type: 'number', description: '[tree] Max tree depth.' },
            include_siblings: { type: 'boolean' },
            output_format: { type: 'string', enum: ['json', 'markdown', 'ascii-tree', 'hierarchical'] },
            current_task_id: { type: 'string' },
            truncate_instruction: { type: 'number' },
            show_metadata: { type: 'boolean' },
            // --- current/view ---
            workspace: { type: 'string' },
            task_id: { type: 'string' },
            view_mode: { type: 'string', enum: ['single', 'chain', 'cluster'] },
            detail_level: { type: 'string', enum: ['skeleton', 'summary', 'full'] },
            truncate: { type: 'number', description: '0 = smart truncation.' },
            max_output_length: { type: 'number' },
            smart_truncation: { type: 'boolean' },
            smart_truncation_config: { type: 'object', properties: { gradientStrength: { type: 'number' }, minPreservationRate: { type: 'number' }, maxTruncationRate: { type: 'number' } } },
            messageStart: { type: 'number', minimum: 0, maximum: 1000000, description: '[view] 0-based start index (inclusive). #4002: bounded — NaN no longer bypasses the start > end guard.' },
            messageEnd: { type: 'number', minimum: 0, maximum: 1000000, description: '[view] 0-based end index (exclusive). #4002: bounded — NaN no longer bypasses the start > end guard.' },
            output_file: { type: 'string' },
            // --- summarize ---
            summarize_type: { type: 'string', enum: ['trace', 'cluster'], description: 'trace=stats/timeline, cluster=parent-child. Note: synthesis disabled (#788).' },
            taskId: { type: 'string' },
            source: { type: 'string', enum: ['roo', 'claude', 'all'] },
            filePath: { type: 'string' },
            summarize_output_format: { type: 'string', enum: ['markdown', 'html', 'json'] },
            detailLevel: { type: 'string', enum: ['Full', 'NoTools', 'NoToolParams', 'Compact', 'NoResults', 'Messages', 'Summary', 'UserOnly'], description: 'NoTools = alias of Compact (#881). NoToolParams = tool params masked, results kept (debug).' },
            truncationChars: { type: 'number', description: '0 = no truncation.' },
            compactStats: { type: 'boolean' },
            includeCss: { type: 'boolean', description: 'Opt-in (#3178, défaut false).' },
            generateToc: { type: 'boolean' },
            startIndex: { type: 'number', description: '1-based.' },
            endIndex: { type: 'number' },
            childTaskIds: { type: 'array', items: { type: 'string' } },
            clusterMode: { type: 'string', enum: ['aggregated', 'detailed', 'comparative'] },
            includeClusterStats: { type: 'boolean' },
            crossTaskAnalysis: { type: 'boolean' },
            maxClusterDepth: { type: 'number' },
            clusterSortBy: { type: 'string', enum: ['chronological', 'size', 'activity', 'alphabetical'] },
            includeClusterTimeline: { type: 'boolean' },
            clusterTruncationChars: { type: 'number' },
            showTaskRelationships: { type: 'boolean' },
            // --- rebuild ---
            force_rebuild: { type: 'boolean', description: 'Rebuild all (slow). Default: missing/stale only.' },
            task_ids: { type: 'array', items: { type: 'string' } },
            sources: { type: 'array', items: { type: 'string', enum: ['roo', 'claude', 'archive'] }, description: '[rebuild] Skeleton sources. Default: ["roo"].' },
            reindex: { type: 'boolean', description: '[rebuild] Force Qdrant reindex for all built skeletons.' }
            })
        },
        required: ['action']
    }
};

// ============================================================
// task_export
// ============================================================
export const taskExportDefinition = {
    name: 'task_export',
    description: 'Export/diagnose tasks. Actions: markdown (file export), debug (parsing diagnostics).',
    inputSchema: {
        type: 'object',
        properties: {
            action: { type: 'string', enum: ['markdown', 'debug'] },
            conversation_id: { type: 'string' },
            filePath: { type: 'string', description: 'If omitted, returns content.' },
            max_depth: { type: 'number' },
            include_siblings: { type: 'boolean', default: true },
            output_format: { type: 'string', enum: ['ascii-tree', 'markdown', 'hierarchical', 'json'], default: 'ascii-tree' },
            current_task_id: { type: 'string' },
            truncate_instruction: { type: 'number', default: 80 },
            show_metadata: { type: 'boolean', default: false },
            task_id: { type: 'string', description: '[debug] ID de la tâche à analyser en détail.' }
        },
        required: ['action']
    }
};

// ============================================================
// roosync_search
// ============================================================
export const roosyncSearchDefinition = {
    name: 'roosync_search',
    description: "Recherche unifiée dans les tâches Roo (semantic, text, index diagnostics). Gotcha: workspace defaults to MCP server workspace — pass '*' or 'all' for cross-workspace search.",
    inputSchema: {
        type: 'object',
        properties: {
            action: { type: 'string', enum: ['semantic', 'text', 'diagnose'], description: 'semantic=Qdrant vector+auto-fallback, text=cache search, diagnose=index health' },
            search_query: { type: 'string', description: 'Required for semantic/text' },
            conversation_id: { type: 'string' },
            max_results: { type: 'number' },
            workspace: { type: 'string', description: 'Workspace name filter. NO default is applied (#3999) — omitting it searches across ALL workspaces; use "*" or "all" for explicit cross-workspace search.' },
            source: { type: 'string', enum: ['roo', 'claude-code'] },
            chunk_type: { type: 'string', enum: ['message_exchange', 'tool_interaction'] },
            role: { type: 'string', enum: ['user', 'assistant'] },
            tool_name: { type: 'string' },
            has_errors: { type: 'boolean' },
            model: { type: 'string' },
            start_date: { type: 'string', description: 'ISO 8601 or YYYY-MM-DD' },
            end_date: { type: 'string', description: 'ISO 8601 or YYYY-MM-DD' },
            exclude_tool_results: { type: 'boolean', description: 'default true (semantic action only; ignored in text mode): excludes tool_interaction chunks via must_not — pass false, or chunk_type:"tool_interaction", to include tool results' },
            reset_circuit_breaker: { type: 'boolean', description: '#2634: Reset embeddings circuit breaker if armed (diagnose action only)' }
        },
        required: ['action'],
        additionalProperties: false
    }
};

// ============================================================
// roosync_indexing
// ============================================================
export const roosyncIndexingDefinition = {
    name: 'roosync_indexing',
    description: "Manage semantic index, cache, and archiving (index, reset, rebuild, diagnose, archive, status, repair_gaps, repair_workspace, cleanup, garbage_scan, cleanup_orphans, tool_usage_stats, save_snapshot, trend_report, index_code_supplement, probe_code_index, index_code_ws, ws_refresh_status)",
    inputSchema: {
        type: 'object',
        properties: {
            action: { type: 'string', enum: ['index', 'reset', 'rebuild', 'diagnose', 'archive', 'status', 'repair_gaps', 'repair_workspace', 'cleanup', 'garbage_scan', 'cleanup_orphans', 'cleanup_failed', 'tool_usage_stats', 'save_snapshot', 'trend_report', 'index_code_supplement', 'probe_code_index', 'index_code_ws', 'ws_refresh_status'], description: 'index=Qdrant, reset=clear, rebuild=SQLite, diagnose=health, archive=GDrive, status=metrics, repair_gaps=fix, repair_workspace=backfill workspace_name on existing points, cleanup=old vectors, garbage_scan=junk detection, cleanup_orphans=purge, cleanup_failed=operator dead-letter by error class, tool_usage_stats=usage aggregation, save_snapshot=persist weekly stats to shared storage, trend_report=compare snapshots with ↑/↓ trend arrows (fleet=true: fleet-wide aggregate across machines), index_code_supplement=build the sup- collection for files Zoo never indexes — .ps1, .sh, .yml, .mjs/.cjs and hidden dirs (#4352 a3; dry_run defaults to TRUE here), probe_code_index=read-only ws-* contract probe (#4736 P1): resolves the collections codebase_search serves for a workspace and returns points_count + vector config; never writes, index_code_ws=guarded incremental writer for the SERVED ws- collection (#4736 P3): Zoo-parity point ids, stale-point purge by id set difference, per-file hash cache, mono-writer sentinel; explicit bootstrap:true creates the missing PRIMARY ws- collection only when no corpus resolves (#5197), dry_run defaults to TRUE here, hash_path_prefix REQUIRED, ws_refresh_status=read-only status of the HEAD-poll refresh loop (#4736 P4): whether the loop is armed in this host, its announced delay, and the persisted per-seat state; never writes' },
            task_id: { type: 'string', description: 'Required for action=index' },
            repair: { type: 'string', enum: ['headless'], description: "For action=index (#4352 g8): arm the one-shot headless-repair bypass for a task the g7 scan named (missing head pages, min(chunk_index)>1). A plain requeue is a NO-OP on a success task — shouldIndex skips it on TTL/unchanged-content — so the consumer arms repair:'headless' instead of resetting: the task keeps its success state, the skips are bypassed exactly once, and the marker is deleted on completion (success OR failure). Only for scan-named tasks; never a global force." },
            confirm: { type: 'boolean', description: 'Required for action=reset', default: false },
            force: { type: 'boolean', description: 'For action=reset. Wipe even a populated collection above the safety floor, or when the point count cannot be determined (transient Qdrant error). Default: false.', default: false },
            workspace_filter: { type: 'string', description: 'Workspace filter (for rebuild)' },
            // #4352 (a3, 31/10): index_code_supplement shipped on the tool-module
            // schema only (ms#1514) — the served definition is the wire contract, so
            // the action, its four params and the inverted dry_run default live HERE
            // or no conforming client can reach them (8th occurrence of the #1038/
            // #3254 class; guard: tool-definitions.test.ts enum-equality).
            workspace: { type: 'string', description: 'For index_code_supplement (#4352), probe_code_index (#4736) and index_code_ws (#4736 P3): workspace whose code collections are resolved. Resolved like codebase_search when omitted.' },
            hash_path_prefix: { type: 'string', description: "For index_code_ws (#4736 P3), REQUIRED: the ABSOLUTE writer path prefix Zoo Code hashed under (on this corpus: d:\\dev\\roo-extensions). Zoo's segmentHash embeds the absolute path, so point-id parity is only possible under the exact historical prefix. Forward slashes are normalized to backslashes; a wrong prefix is refused by evidence (stored segmentHashes fail to recompute under it)." },
            bootstrap: { type: 'boolean', description: 'For index_code_ws (#5197): when nothing resolves, create the missing PRIMARY ws- collection only. Default false; dry_run remains true unless explicitly false. Existing corpora, probe errors, a foreign writer on any sibling variant, and embedding-space divergence all refuse before creation.', default: false },
            takeover: { type: 'boolean', description: 'For index_code_supplement (#4352) and index_code_ws (#4736 P3). One writer per collection is enforced in code by a sentinel record: set this ONLY to take ownership from another lane (the previous writer is recorded). A takeover does NOT cross an embedding-model change. Default: false.', default: false },
            max_files: { type: 'number', description: 'For index_code_supplement (#4352) and index_code_ws (#4736 P3): cap on files selected per run (0 = all). Default: 0.', default: 0 },
            batch_size: { type: 'number', description: 'For index_code_supplement (#4352) and index_code_ws (#4736 P3): chunks per embedding/upsert batch. Default: 32.', default: 32 },
            max_tasks: { type: 'number', description: '0 = all', default: 0 },
            dry_run: { type: 'boolean', description: 'Simulation mode (rebuild, garbage_scan, cleanup_orphans, repair_workspace). INVERTED default for index_code_supplement (#4352) and index_code_ws (#4736 P3): omitting it means dry_run=TRUE — those actions write to Qdrant only when dry_run is explicitly false.', default: false },
            machine_id: { type: 'string', description: 'Machine filter (for archive)' },
            claude_code_sessions: { type: 'boolean', description: 'For action=archive. Archive Claude Code JSONL sessions to GDrive as cloud copies (#1747, RX46 24/09: sanctuary = access, not confinement). Sessions that grew since their last archive are re-archived. Never touches the source files.', default: false },
            max_sessions: { type: 'number', description: 'For action=archive with claude_code_sessions=true. Max sessions to process (0 = all).', default: 0 },
            source: { type: 'string', enum: ['roo', 'claude-code'], description: "For action=index. Default: 'roo'" },
            max_age_days: { type: 'number', minimum: 1, maximum: 3650, description: 'For cleanup. Max age in days (default: 90, 1-3650). #4002: bounded — issue-dedicated guard separately refused 0 as wipe-total; schema now also refuses 0.', default: 90 },
            workspace_name_filter: { type: 'string', description: 'For cleanup. Optional workspace_name filter.' },
            deep: { type: 'boolean', description: 'For diagnose. Enable deep diagnostic.', default: false },
            sample_size: { type: 'number', description: 'For diagnose with deep=true. Scroll sample size (default 1000, max 5000).', default: 1000 },
            top_n_workspaces: { type: 'number', description: 'For diagnose with deep=true. Top N workspaces (default 20, max 100).', default: 20 },
            garbage_category: { type: 'string', enum: ['death_spiral', 'duplicate', 'low_value', 'all'], description: 'For garbage_scan. Default: all' },
            min_messages: { type: 'number', description: 'For garbage_scan. Min messages threshold (default: 10).', default: 10 },
            max_results: { type: 'number', description: 'For garbage_scan. Max results (default: 100).', default: 100 },
            remove_skeletons: { type: 'boolean', description: 'For garbage_scan with dry_run=false. Delete skeletons. Default: false — opt in explicitly (#3984).', default: false },
            remove_vectors: { type: 'boolean', description: 'For garbage_scan with dry_run=false. Delete Qdrant vectors. Default: false — opt in explicitly (#3984).', default: false },
            confirm_orphan_cleanup: { type: 'boolean', description: 'For cleanup_orphans with dry_run=false. Required confirmation.', default: false },
            max_repair_tasks: { type: 'number', description: 'For repair_gaps. Max tasks per call (default: 50).', default: 50 },
            max_scan_points: { type: 'number', description: 'For repair_workspace. Max points to scan per call (default: 20000).', default: 20000 },
            max_repair_points: { type: 'number', description: 'For repair_workspace. Max points to repair per call (default: 5000).', default: 5000 },
            error_class: { type: 'string', enum: ['all', 'claude_session_not_found', 'file_not_found', 'access_denied', 'permission_denied', 'invalid_format', 'corrupted_data', 'quota_exceeded', 'auth_failed', 'network_timeout', 'service_503', 'rate_limit', 'connection_reset', 'dns_failure', 'embedding_timeout', 'embedding_incomplete', 'qdrant_upsert_failed', 'zero_points_written', 'unknown'], description: 'For cleanup_failed. Filter by error class (default: all).' },
            max_cleanup_tasks: { type: 'number', description: 'For cleanup_failed. Cap on skeletons to reset per call (default: 100).', default: 100 },
            confirm_auth_failed_reset: { type: 'boolean', description: 'For cleanup_failed with error_class=auth_failed and dry_run=false. Required confirmation that the API key was fixed/rotated (anti-self-helix #1767, enforced #3984).', default: false },
            start_date: { type: 'string', description: 'For tool_usage_stats. Start date (ISO 8601 or YYYY-MM-DD). Default: 4 weeks ago.' },
            end_date: { type: 'string', description: 'For tool_usage_stats. End date (ISO 8601 or YYYY-MM-DD). Default: now. Inclusive: the whole end day is counted (day-key comparison, #753).' },
            fleet: { type: 'boolean', description: 'For action=trend_report. Fleet-wide aggregate: per-machine cycle-over-cycle table PLUS a merged fleet view (only machines with ≥2 snapshots contribute to deltas). Default: false (single-machine comparison).', default: false },
            // #4985: the per-class partition of a tool's errors. error_texts lists
            // the text of the errors no rule classified — opt-in, because a tool
            // result text is session content and the weekly snapshot goes to
            // shared storage.
            error_texts: { type: 'boolean', description: 'For tool_usage_stats. List the text of every error no classification rule caught (credential shapes masked). Default: false — a tool result text is session content, and the weekly snapshot this tool feeds goes to shared storage.', default: false },
            tool_name: { type: 'string', description: 'For tool_usage_stats. Narrow to this one tool (bare name or mcp__<server>__<tool>): adds tool_error_rules — its window\'s errors by classification rule — and, with error_texts=true, its unclassified texts and their total. The text listing is capped at 50 rows across all tools, so a small tool\'s leftovers are otherwise drowned out.' }
        },
        required: ['action'],
        // #4005 item 3 — key parity with the handler's own inputSchema, measured
        // 29/11 (#4985): 37 arguments in common; `error_class` and
        // `max_cleanup_tasks` are declared here only, `queued` in the handler
        // only (drift that predates #4985 — its two arguments are on both sides).
        additionalProperties: false
    }
};

// ============================================================
// codebase_search
// ============================================================
export const codebaseSearchDefinition = {
    name: 'codebase_search',
    description: 'Recherche sémantique dans le code par concept. ALWAYS pass workspace explicitly — auto-detection hard-fails if MCP roots/WORKSPACE_PATH unavailable (#1861). Use English keywords matching code vocabulary, not natural language. Validated usability criterion (#3174 AC4): results are navigable — a real file:line pointing at the source, not a data/config copy (source ranks above data/config copies since #1180 and fixtures since #3172).',
    inputSchema: {
        type: 'object',
        properties: {
            query: { type: 'string', description: 'Semantic query in English (concept, not exact text). Ex: "rate limiting for embeddings", "authentication middleware"' },
            workspace: { type: 'string', description: 'REQUIRED: Absolute workspace path. Auto-detection may fail — always pass explicitly. Ex: "C:/dev/roo-extensions".' },
            directory_prefix: { type: 'string', description: 'Directory filter. Ex: "src/services"' },
            limit: { type: 'number', description: 'Max results (default: 15, max: 50)' },
            min_score: { type: 'number', description: 'Min similarity 0-1 (default: 0.5)' }
        },
        required: ['query', 'workspace'], // #3999: le contrat annoncé par la description workspace (« REQUIRED, always pass explicitly ») devient effectif — l'auto-détection (#1861) pointe vers le répertoire du serveur MCP
        additionalProperties: false // #4005 item 3 — CodebaseSearchArgs parity verified (5/5 keys)
    }
};

// ============================================================
// read_vscode_logs
// ============================================================
export const readVscodeLogsDefinition = {
    name: 'read_vscode_logs',
    description: 'Read latest VS Code Extension Host, Renderer, and Roo-Code logs.',
    inputSchema: {
        type: 'object',
        properties: {
            lines: { type: 'number', minimum: 1, maximum: 10000, default: 100, description: '#4002: bounded — slice(-NaN) and unbounded loops are rejected.' },
            filter: { type: 'string', description: 'Keyword or regex' },
            maxSessions: { type: 'number', minimum: 1, maximum: 100, description: 'Use 3-5 for MCP startup errors. #4002: bounded.', default: 1 }
        }
    }
};

// ============================================================
// claudish_traffic (#3391)
// ============================================================
// #5208 -- the ONLY source of the name/description/inputSchema of this tool:
// ListTools serves it (allToolDefinitions) and the tool object spreads it
// (claudish-traffic.ts). The description that lived on the tool object was
// never served, so the #4769 / #5201 corrections reached no client.
export const claudishTrafficDefinition = {
    name: 'claudish_traffic',
    description: 'Lecture fiable des traces du proxy claudish (docker logs --timestamps) : histogramme de trafic TOUJOURS rendu jusqu\u2019à l\u2019heure courante, split cron/interactif par machine, ligne déclarative "GAP: traffic STOPPED at <ts>" quand le trafic est arrêté — répond "ce trafic persiste-t-il ?" sans second appel ni grep (#3391, #3174). handler=NativeHandler = seul chemin facturé Anthropic (ComposedHandler = remappé, non facturé). reqN est remis à zéro à chaque bannière de démarrage process. [resp]/[ttft] ne portent pas machine= — les comptages sont request-based. Zéro requête sur conteneur joignable = sidecar NOMINAL silencieux, PAS une panne — SAUF (a) corpus rotationné : docker sert l’ancien fichier à `--since` sans prévenir, l’outil sonde alors en `--tail` et rend UNKNOWN plutôt qu’un NOMINAL ou un GAP faux ; (b) sidecar en mode RELAIS (#4769) : il transmet au hub et n’écrit AUCUNE ligne [Request] (le routage se fait sur le hub) — l’outil le détecte (bascule `[Relay] … relay resumed` / `→ AUTONOMOUS`, et flux [ttft] sans [Request] ; le repli par requête `→ this request served LOCALLY` n’est PAS une bascule, #5201) et rend un verdict `RELAY:` avec le décompte des [ttft] par modèle DEMANDÉ (le modèle servi vit dans les logs du hub) ; un zéro [Request] n’y est PAS un silence. Ne throw jamais.',
    inputSchema: {
        type: 'object',
        properties: {
            bucket_minutes: { type: 'number', minimum: 1, maximum: 1440, description: 'REQUIRED. Histogram bucket size in minutes, integer (1-1440; e.g. 5, 30). Buckets are rendered up to the current time. #4002: bounded at the schema AND validated at runtime (defence in depth).' },
            since: { type: 'string', description: 'docker logs --since window: "30m", "2h", "1h30m", or absolute ISO timestamp WITH timezone ("2026-10-01T12:00:00Z" — Z or ±HH:MM offset; a TZ-naive value is rejected, #4006: it would be read in the server local time). Default "2h". Hub emits 5-6k lines/h.', default: '2h' },
            container: { type: 'string', description: 'Container name. Default "claudish-proxy"; if the default is absent and exactly one other claudish* container runs here, it is auto-selected (with a visible note). An explicitly-passed name is never substituted — candidates are listed instead.', default: 'claudish-proxy' },
            machine: { type: 'string', description: 'Filter to a single machine tag (x-claudish-machine).' },
            docker_context: { type: 'string', description: 'EXPERIMENTAL: docker --context to query a remote hub. Empty/null = local default context (#1169).' },
            max_output_length: { type: 'number', minimum: 500, maximum: 1000000, description: 'Hard bound on rendered output chars (default 20000; values below 500 are rejected). #4002: bounded.', default: 20000 }
        },
        required: ['bucket_minutes']
    }
};

// ============================================================
// get_mcp_best_practices
// ============================================================
// [REMOVED #1935 Cluster D] getMcpBestPracticesDefinition — fused into roosync_diagnose(action: "best-practices")
// CallTool redirect in registry.ts preserved for backward compat.

// ============================================================
// export_data
// ============================================================
export const exportDataDefinition = {
    name: 'export_data',
    description: 'Export data as XML, JSON, CSV, Markdown, or debug parsing. Targets: task (XML, debug), conversation (all formats), project (XML). Required IDs per combination: conversation json/csv/debug take taskId; conversation xml/markdown take conversationId; task xml/debug take taskId; project takes projectPath. #2307: conversation json/csv with an empty sequence (oversized session above the discovery cap, or Tier-3 stub) fails with EMPTY_CONVERSATION_SEQUENCE instead of an empty "successful" document. Gotcha: large exports (full conversations/projects) can timeout — prefer filePath output and/or jsonVariant:light + truncationChars for big targets.',
    inputSchema: {
        type: 'object',
        properties: {
            target: { type: 'string', enum: ['task', 'conversation', 'project'] },
            format: { type: 'string', enum: ['xml', 'json', 'csv', 'markdown', 'debug'] },
            taskId: { type: 'string', description: 'Required for task target, or conversation with json/csv/debug' },
            conversationId: { type: 'string', description: 'Required for conversation with xml/markdown' },
            projectPath: { type: 'string', description: 'Required for project' },
            filePath: { type: 'string', description: '#2307: Output file path — RELATIVE, resolved against the MCP server process CWD (the submodule tree), NOT the agent workspace. Absolute Windows paths are rejected by the path guard (drive letter ":"). If omitted, returns content inline.' },
            includeContent: { type: 'boolean', description: 'XML only' },
            prettyPrint: { type: 'boolean', default: true },
            maxDepth: { type: 'integer', description: 'XML/markdown' },
            startDate: { type: 'string', description: 'ISO 8601' },
            endDate: { type: 'string', description: 'ISO 8601' },
            jsonVariant: { type: 'string', enum: ['light', 'full'], description: 'light=skeleton, full' },
            csvVariant: { type: 'string', enum: ['conversations', 'messages', 'tools'] },
            truncationChars: { type: 'number', description: '0 = no truncation' },
            startIndex: { type: 'number', description: '1-based' },
            endIndex: { type: 'number' },
            outputFormat: { type: 'string', enum: ['ascii-tree', 'markdown', 'hierarchical', 'json'], description: 'Markdown sub-format' },
            includeSiblings: { type: 'boolean', default: true },
            currentTaskId: { type: 'string' },
            truncateInstruction: { type: 'number', default: 80 },
            showMetadata: { type: 'boolean', default: false }
        },
        required: ['target', 'format']
    }
};

// ============================================================
// export_config
// ============================================================
export const exportConfigDefinition = {
    name: 'export_config',
    description: 'Manage export configuration. Actions: get, set, reset.',
    inputSchema: {
        type: 'object',
        properties: {
            action: { type: 'string', enum: ['get', 'set', 'reset'] },
            config: { type: 'object', description: 'Required for action=set' }
        },
        required: ['action']
    }
};

// ============================================================
// view_task_details
// ============================================================
export const viewTaskDetailsDefinition = {
    name: 'view_task_details',
    description: 'View full technical details (action metadata) for a task',
    inputSchema: {
        type: 'object',
        properties: {
            task_id: { type: 'string' },
            action_index: { type: 'number', description: '0-based' },
            truncate: { type: 'number', description: '0 = complete.', default: 0 }
        },
        required: ['task_id']
    }
};

// ============================================================
// get_raw_conversation
// ============================================================
export const getRawConversationDefinition = {
    name: 'get_raw_conversation',
    description: 'Get raw conversation JSON content (no condensation).',
    inputSchema: {
        type: 'object',
        properties: {
            taskId: { type: 'string' }
        },
        required: ['taskId']
    }
};

// ============================================================
// analyze_roosync_problems
// ============================================================
// [REMOVED #1935 Cluster D] analyzeRooSyncProblemsDefinition — fused into roosync_diagnose(action: "analyze")
// CallTool redirect in registry.ts preserved for backward compat.

// ============================================================
// RooSync tools — static metadata objects (22 tools in roosyncTools array)
// ============================================================

export const roosyncInitDefinition = {
    name: 'roosync_init',
    description: 'Initialize RooSync infrastructure (dashboard, roadmap, directories)',
    inputSchema: {
        type: 'object',
        properties: {
            force: { type: 'boolean' },
            createRoadmap: { type: 'boolean' }
        },
        additionalProperties: false
    }
};

// [REMOVED #1935 Cluster E] roosyncGetStatusDefinition — fused into roosync_inventory(type: "status")
// CallTool redirect in registry.ts preserved for backward compat.

export const roosyncCompareConfigDefinition = {
    name: 'roosync_compare_config',
    description: 'Compare configs between machines. Levels: Config (CRITICAL), Environment (CRITICAL/WARNING), Hardware (IMPORTANT), Software (WARNING), System (INFO). #3044: default detail=values surfaces source_value/target_value per diff (secrets masked, ~200 chars truncated) plus harmonization_candidates grouping present/absent vs divergent values for direct arbitration. #3545: granularity "claude-settings" compares ~/.claude/settings.json (picker CC) live-vs-published with coverage statuses (missing/empty/invalid/stale → "non couvert", never phantom diffs) and campaign exemptions honored. #3975: granularity "boot-resilience" compares Docker autostart (service StartType, Desktop sign-in, scheduled tasks with LastRunTime/LastTaskResult), autologon and Windows Update reboot policy — detects a machine that will not survive its next reboot.',
    inputSchema: {
        type: 'object',
        properties: {
            source: { type: 'string', description: 'Default: local machineId (alias "local-machine"). Remote machines: real machineId, e.g. "myia-ai-01"' },
            target: { type: 'string', description: 'Default: first other machine in roster (sorted). "local-machine" or real machineId — NOT "remote"' },
            force_refresh: { type: 'boolean' },
            granularity: { type: 'string', enum: ['mcp', 'mode', 'settings', 'claude-settings', 'claude', 'modes-yaml', 'boot-resilience', 'full'] },
            filter: { type: 'string', description: 'Path filter e.g. "jupyter"' },
            detail: { type: 'string', enum: ['values', 'paths'], description: 'Default: values. values = each diff carries source_value/target_value (masked, truncated) + harmonization_candidates section. paths = historical lightweight render (paths + description only).' }
        },
        additionalProperties: false
    }
};

export const roosyncListDiffsDefinition = {
    name: 'roosync_list_diffs',
    description: 'List detected config differences between machines',
    inputSchema: {
        type: 'object',
        properties: {
            filterType: { type: 'string', enum: ['all', 'config', 'files', 'settings'], default: 'all' },
            forceRefresh: { type: 'boolean', default: false }
        },
        additionalProperties: false
    }
};

// [REMOVED #603 P3] roosync_decision definition — orphaned const deleted with the dead-code tail
// (#1863 FUSION A1 had already removed roosync_decision_info; usage measured null before deletion)

export const roosyncBaselineDefinition = {
    name: 'roosync_baseline',
    description: 'Baseline management: update, version, restore, export, list_versions, current_version.',
    inputSchema: {
        type: 'object',
        properties: {
            action: { type: 'string', enum: ['update', 'version', 'restore', 'export', 'list_versions', 'current_version'] },
            machineId: { type: 'string', description: 'Machine ID or profile name' },
            mode: { type: 'string', enum: ['standard', 'profile'], description: 'Update mode' },
            aggregationConfig: { type: 'object', description: 'Aggregation config (profile mode only)' },
            version: { type: 'string', description: 'Baseline version (semver)' },
            createBackup: { type: 'boolean', default: true },
            updateReason: { type: 'string', description: 'Reason for change' },
            updatedBy: { type: 'string', description: 'Author' },
            message: { type: 'string', description: 'Git tag message' },
            pushTags: { type: 'boolean', default: true },
            createChangelog: { type: 'boolean', default: true, description: 'Update CHANGELOG-baseline.md; entry dated YYYY-MM-DD in machine LOCAL time (#4001)' },
            source: { type: 'string', description: 'Restore source: backup file path (sync-config.ref.backup.* under .rollback/). Git tag sources (baseline-v*) are rejected — restore-from-tag unsupported (#2983/#4001)', pattern: '^(?!baseline-v)' },
            targetVersion: { type: 'string', description: 'Target version for restore' },
            restoredBy: { type: 'string', description: 'Author of restore operation' },
            format: { type: 'string', enum: ['json', 'yaml', 'csv'], description: 'Export format (required for export)' },
            outputPath: { type: 'string', description: 'Output path for exported file' },
            includeHistory: { type: 'boolean', default: false, description: 'Include modification history in export' },
            includeMetadata: { type: 'boolean', default: true, description: 'Include full metadata in export' },
            prettyPrint: { type: 'boolean', default: true, description: 'Pretty-print output for readability' }
        },
        required: ['action'],
        additionalProperties: false
    }
};

export const roosyncConfigDefinition = {
    name: 'roosync_config',
    description: 'Config management. Actions: collect (local), publish (GDrive), apply (from GDrive), apply_profile, rollback (workspace-template only, #3111). Targets: modes, mcp, profiles, roomodes, model-configs, rules, settings, claude-config, claude-settings (masked snapshot of ~/.claude/settings.json for COMPARISON only — apply requires an explicit canon, #3545), modes-yaml, workspace-template (#3111 — create-only workspace scaffolding; apply is create-only, never overwrites, dryRun defaults to TRUE, and requires workspacePath), mcp:<name>. Target "all" (collect only, exclusive): returns the unified MachineConfig built from this machine real files (cases 7/14 of #603), secrets masked by value.',
    inputSchema: {
        type: 'object',
        properties: {
            action: { type: 'string', enum: ['collect', 'publish', 'apply', 'apply_profile', 'rollback'] },
            machineId: { type: 'string' },
            dryRun: { type: 'boolean' },
            scope: { type: 'string', enum: ['user', 'project', 'settings'], description: 'user=~/.claude.json, project=.mcp.json, settings=~/.claude/settings.json' },
            targets: { type: 'array', items: { type: 'string' }, description: 'Default: ["modes", "mcp"]. claude-settings = masked snapshot (collect/publish). Apply of claude-settings requires claude-settings/canon.json in the package (explicit allow-listed keys) — a comparison snapshot is rejected as apply payload (#3545). "all" = unified MachineConfig (collect only, exclusive with the other targets) (#4611). workspace-template (#3111) = create-only workspace models; apply/rollback require workspacePath; dryRun defaults to TRUE for apply.' },
            workspacePath: { type: 'string', description: 'Required for action=apply/rollback with target workspace-template (#3111). Absolute destination workspace. Apply is create-only (existing files never overwritten) and dryRun defaults to TRUE — set dryRun:false to actually write.' },
            packagePath: { type: 'string', description: 'Publish only. Omit with targets for collect+publish atomically' },
            version: { type: 'string', description: 'Required for publish. Default for apply: "latest"' },
            description: { type: 'string', description: 'Required for publish' },
            backup: { type: 'boolean', default: true },
            profileName: { type: 'string', description: 'Required for apply_profile' },
            sourceMachineId: { type: 'string', description: 'For model-configs.json' },
            validate: { type: 'boolean', description: 'Validate config is effectively applied after write (default: false)' },
            targetExtension: { type: 'string', enum: ['roo', 'zoo'], description: 'Target extension for vscdb writes. "roo" = RooVeterinaryInc.roo-cline, "zoo" = ZooCodeOrganization.zoo-code. Default: "roo" (#2543)' }
        },
        required: ['action'],
        additionalProperties: false
    }
};

// #3545 — Primitive campagne d'harmonisation flotte (~/.claude/settings.json)
export const roosyncHarmonizationDefinition = {
    name: 'roosync_harmonization',
    description: 'Fleet harmonization campaign primitive (#3545): explicit immutable versioned canon for ~/.claude/settings.json, machine:workspace DM dispatch, live-read confirmations bound to canon hash, idempotent reminders (cooldown, failures never marked sent), per-machine exceptions, re-drift detection, close gating. Actions: create, dispatch, remind, apply (LOCAL machine only), confirm (live re-read — a claimed hash never counts), status (which machine is NOT harmonized, in one call), list, close. No daemon: reminders ride the existing coordinator cadence.',
    inputSchema: {
        type: 'object',
        properties: {
            action: { type: 'string', enum: ['create', 'dispatch', 'remind', 'apply', 'confirm', 'status', 'list', 'close'] },
            campaign_id: { type: 'string', description: 'Required for all actions except create/list. E.g. "hc-claude-settings-2026.09.08-1"' },
            target_file: { type: 'string', enum: ['claude-settings'], description: 'create only' },
            canon: {
                type: 'object',
                description: 'create only. Explicit allow-listed keys => scalar values; secrets and non-allow-listed paths rejected. Allowed: env.ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU,FABLE}_MODEL, env.ANTHROPIC_CUSTOM_MODEL_OPTION, env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, env.*_TIMEOUT, model, modelMap.{opus,sonnet,haiku,fable} (#3545). env.ANTHROPIC_BASE_URL is OBSERVE-ONLY: reported per seat by compare/snapshot, never allowed in canon.keys or exceptions (#4347)',
                properties: {
                    version: { type: 'string' },
                    mode: { type: 'string', enum: ['ensure-present', 'enforce-value'] },
                    keys: { type: 'object', additionalProperties: { type: ['string', 'number', 'boolean'] } },
                    description: { type: 'string' }
                },
                required: ['version', 'mode', 'keys']
            },
            fleet: { type: 'array', items: { type: 'string' }, description: 'create only. "machine" or "machine:workspace" entries' },
            exceptions: { type: 'object', additionalProperties: { type: 'array', items: { type: 'string' } }, description: 'create only. machineId => exempted key paths' },
            force: { type: 'boolean', description: 'dispatch: resend; remind: ignore cooldown; close: close despite missing confirmations (reason required)' },
            cooldown_hours: { type: 'number', description: 'remind: default 12' },
            dry_run: { type: 'boolean', description: 'apply: no write, no backup' },
            backup: { type: 'boolean', description: 'apply: default true' },
            claimed_hash: { type: 'string', description: 'NEVER counted as confirmation — live re-read prevails' },
            reason: { type: 'string', description: 'close: required with force' },
            include_closed: { type: 'boolean', description: 'list: include closed campaigns' }
        },
        required: ['action'],
        additionalProperties: false
    }
};

export const roosyncClaudishCascadeDefinition = {
    name: 'roosync_claudish_cascade',
    description: 'Claudish cascade synchronisation (#4427) — the INSTRUMENT, never the policy: it publishes, compares and applies the CLAUDISH_FAILOVER_* canon across the fleet. Three states are never merged: INTENDED (published canon), WRITTEN (the .env on disk — what compose will read at the next create), RUNNING (the env the container received) and CONSUMER (the [Failover] line its parser accepted — the only proof of acceptance). Actions: publish (validates, then writes an immutable versioned canon; republishing a version with DIFFERENT content is refused), list, compare (INTENDED vs WRITTEN vs RUNNING, concrete values, with coverage states), apply (writes the LOCAL .env line by line, everything else byte-for-byte; dry_run DEFAULTS TO TRUE — writing requires dry_run:false), collect (reads the container RUNNING env, allow-listed keys only — an unreadable container is a verdict, never an empty payload), confirm (LIVE re-read: a claimed hash never counts; a muted consumer is NOT covered), status. Every action that evaluates the canon (publish, compare, status, apply, confirm) reports unrepresentable_notes: notes the runtime will NOT read where the canon puts them. The runtime reads _NOTE POSITIONALLY since claudish 34941b09 (an empty slot is a placeholder for a step without a note; older runtimes filtered empty slots — the claudish version of the other seats is NOT measured here, the model follows main); the writer still stops at the first step without a note, so a note after a hole is not written yet (the positional write is a follow-up grain) and a note containing ">" is split. The field is ABSENT when every note is read as written, and it never moves a verdict. Never reads, publishes or writes credentials, proxy keys, relay upstreams, ports, binds or capture paths; only allow-listed cascade keys cross the boundary. Never restarts or recreates a container — deployment stays with the seat owner.',
    inputSchema: {
        type: 'object',
        properties: {
            action: { type: 'string', enum: ['collect', 'publish', 'compare', 'apply', 'confirm', 'status', 'list'] },
            payload: { type: 'object', description: 'publish only. The cascade payload (schemaVersion 1, roles uppercase, provenance hub-live + readAt). Validated before any write; the canonical hash is recomputed.' },
            version: { type: 'string', description: 'publish only. Version label. Omitted = content-addressed (h<hash8>). A published version is IMMUTABLE: same label with a different payload is refused.' },
            env_path: { type: 'string', description: 'compare/status/apply. Path to the seat .env. Required — the tool never guesses a config file location.' },
            container: { type: 'string', description: 'collect/confirm/status/compare. Container name, supplied by the caller — never read from the environment.' },
            dry_run: { type: 'boolean', description: 'apply. Defaults to TRUE: no write, no backup. Writing the seat .env requires dry_run:false explicitly.' },
            backup: { type: 'boolean', description: 'apply (real write). Default true: backs up the previous values of the keys the plan writes (never the whole .env).' },
            max_age_ms: { type: 'number', description: 'Freshness policy for the published canon (default 24 h). A stale or unreadable canon is never read as fresh.' },
            claimed_hash: { type: 'string', description: 'confirm. Accepted for compatibility, always IGNORED: only the live re-read counts.' },
            now: { type: 'string', description: 'ISO 8601 clock override (tests).' }
        },
        required: ['action'],
        additionalProperties: false
    }
};

export const roosyncInventoryDefinition = {
    name: 'roosync_inventory',
    description: 'Machine inventory, heartbeat status, system snapshot, cluster health (drift/score/capabilities). type="status" for compact RooSync status. type="health" for unified CLUSTER health with score (#2224) — distinct from the skeleton-cache health of roosync_diagnose action "health". Gotcha: use includeDetails:true for full metrics including tool usage stats.',
    inputSchema: {
        type: 'object',
        properties: {
            type: { type: 'string', enum: ['machine', 'heartbeat', 'all', 'machines', 'status', 'health'], description: 'Inventory type to query. "health" = unified cluster health view with score (#2224)' },
            machineId: { type: 'string', description: 'Machine ID filter (default: hostname)' },
            includeHeartbeats: { type: 'boolean', description: 'Include heartbeat data' },
            status: { type: 'string', enum: ['unknown', 'idle', 'all'], description: 'Filter by status (type=machines)' },
            includeDetails: { type: 'boolean', description: 'Full details or tool usage stats' },
            detail: { type: 'string', enum: ['compact', 'full'], description: 'compact or full (adds claims + pipeline stages)' },
            resetCache: { type: 'boolean', description: 'Force cache reset (status only)' },
            summary: { type: 'boolean', description: 'Return compact markdown summary instead of full JSON' },
            format: { type: 'string', enum: ['json', 'markdown'], description: 'Output format for type="health". Default: json' },
            includeEnvCheck: { type: 'boolean', description: 'Include env var checks in type="health". Default: true' }
        },
        required: ['type'],
        additionalProperties: false
    }
};

// #1863 FUSION A2: roosync_machines removed — use roosync_inventory(type: "machines")
// #1609: roosync_heartbeat retiré — auto-heartbeat now triggered on any tool call

// #1320: Lifecycle state machine → re-câblé comme action de roosync_diagnose (#512 arbitrage A)
// Standalone tool retiré — RSM sert 18 outils (16 + roosync_harmonization #3545 + roosync_claudish_cascade #4427).

export const roosyncMcpManagementDefinition = {
    name: 'roosync_mcp_management',
    description: 'MCP server management: manage (read/write/backup/update/toggle), rebuild (build+restart), touch (force reload). Gotcha: rebuild retries 3x on EBUSY (Windows native .node locks).',
    inputSchema: {
        type: 'object',
        properties: {
            action: { type: 'string', enum: ['manage', 'rebuild', 'touch'] },
            subAction: { type: 'string', enum: ['read', 'write', 'backup', 'update_server', 'update_server_field', 'toggle_server', 'sync_always_allow'], description: 'update_server=REPLACE, update_server_field=MERGE' },
            server_name: { type: 'string' },
            server_config: { type: 'object' },
            settings: { type: 'object' },
            backup: { type: 'boolean', default: true },
            tools: { type: 'array', items: { type: 'string' } },
            mcp_name: { type: 'string', description: 'Required for rebuild' },
            targetExtension: { type: 'string', enum: ['roo', 'zoo'], description: 'Target extension for path resolution (read AND write). "roo" = RooVeterinaryInc.roo-cline, "zoo" = ZooCodeOrganization.zoo-code. When omitted, auto-detects via filesystem probe (#2766 S2). (#3006)' }
        },
        required: ['action'],
        additionalProperties: false
    }
};

export const roosyncStorageManagementDefinition = {
    name: 'roosync_storage_management',
    description: 'Storage inspection and maintenance. Actions: storage (detect/stats), maintenance (cache_rebuild/diagnose_bom/repair_bom/rebuild_index). Gotcha: BOM repair via maintenance→repair_bom for corrupted JSONL files.',
    inputSchema: {
        type: 'object',
        properties: {
            action: { type: 'string', enum: ['storage', 'maintenance'] },
            storageAction: { type: 'string', enum: ['detect', 'stats'] },
            maintenanceAction: { type: 'string', enum: ['cache_rebuild', 'diagnose_bom', 'repair_bom', 'rebuild_index'], description: 'rebuild_index: reconstruit l\'index SQLite des tâches VS Code (dry_run défaut)' },
            force_rebuild: { type: 'boolean', description: 'For maintenanceAction=cache_rebuild. Destructive: rebuilds ALL skeleton files (slow, backup .bak taken first). Default: false (smart rebuild, missing/stale only).', default: false },
            workspace_filter: { type: 'string' },
            task_ids: { type: 'array', items: { type: 'string' } },
            fix_found: { type: 'boolean' },
            dry_run: { type: 'boolean', description: 'For maintenance (repair_bom, cache_rebuild, rebuild_index). Default: true — simulation; pass dry_run=false to execute (#3984).', default: true },
            max_tasks: { type: 'number', description: 'Max tâches à traiter, 0 = toutes (maintenanceAction: rebuild_index)' }
        },
        required: ['action'],
        additionalProperties: false
    }
};

export const roosyncDiagnoseDefinition = {
    name: 'roosync_diagnose',
    description: 'RooSync diagnostics and debug. Actions: env, debug, reset, test, health (skeleton cache Tier1/2/3 stats — the measured source is named in the message — plus the PostgreSQL conversation tier state/count that `list` serves; NOT cluster health, for cluster use roosync_inventory type="health"), lifecycle (agent state machine #1320), recovery (recovery-before-escalation decision #1320 — classify an error, get the auto-heal action to execute once before escalating), analyze (roadmap), best-practices (MCP guide), reload (re-read .env credentials/endpoints into THIS live process — use after a fleet key rotation instead of restarting the session; only lazily-read keys are reloadable, everything else still needs a restart). Gotcha: analyze auto-detects roadmap path via getSharedStatePath() — pass roadmapPath only if non-standard.',
    inputSchema: {
        type: 'object',
        properties: {
            action: { type: 'string', enum: ['env', 'debug', 'reset', 'test', 'health', 'lifecycle', 'recovery', 'analyze', 'best-practices', 'reload'] },
            checkDiskSpace: { type: 'boolean' },
            verbose: { type: 'boolean' },
            clearCache: { type: 'boolean' },
            confirm: { type: 'boolean' },
            message: { type: 'string' },
            roadmapPath: { type: 'string', description: 'Auto-detected if omitted' },
            generateReport: { type: 'boolean' },
            mcp_name: { type: 'string', description: 'MCP name for best-practices action' },
            // lifecycle action params (#1320)
            state: { type: 'string', enum: ['BOOTSTRAPPING', 'READY', 'CLAIMED', 'WORKING', 'REPORTING', 'IDLE', 'ERROR', 'RECOVERING'], description: 'Target lifecycle state (action: lifecycle)' },
            machineId: { type: 'string', description: 'Machine ID (default: hostname)' },
            reason: { type: 'string', description: 'Reason for lifecycle transition' },
            // recovery action params (#1320 — Recovery-Before-Escalation)
            errorMessage: { type: 'string', description: 'Error message to classify (action: recovery — returns matched auto-heal action or no_match)' },
            success: { type: 'boolean', description: 'Outcome of the executed recovery action (action: recovery, with outcomeAction)' },
            outcomeAction: { type: 'string', enum: ['rebuild_mcp', 'rebase_git', 'reset_submodule', 'retry_once'], description: 'Executed recovery action to record the outcome of (action: recovery)' },
            limit: { type: 'number', description: 'Max recovery history entries (action: recovery, no errorMessage/outcomeAction)' }
        },
        required: ['action'],
        additionalProperties: false
    }
};

// #1836 Phase 1: Pre-claim enforcement tool
export const roosyncClaimDefinition = {
    name: 'roosync_claim',
    description: 'Pre-claim enforcement — prevents concurrent agent collisions. Actions: claim, release, extend, list, check. Claims auto-expire after eta*1.5.',
    inputSchema: {
        type: 'object',
        properties: {
            action: { type: 'string', enum: ['claim', 'release', 'extend', 'list', 'check'] },
            issue_number: { type: 'string', description: 'Required for claim/check/release/extend' },
            agent: { type: 'string' },
            eta_minutes: { type: 'number', description: 'Required for claim' },
            branch: { type: 'string' },
            claim_id: { type: 'string', description: 'Required for release/extend' },
            additional_minutes: { type: 'number' }
        },
        required: ['action'],
        additionalProperties: false
    }
};

// [#1935 Cluster B] DEPRECATED: roosync_refresh_dashboard + roosync_update_dashboard
// Removed from tools/list. Callers should use roosync_dashboard(action: "refresh"|"update").
// Backward-compat CallTool handlers remain in registry.ts (redirect to roosyncDashboard).

export const roosyncSendDefinition = {
    name: 'roosync_send',
    description: 'Send, reply, or amend RooSync messages (legacy — prefer roosync_messages)',
    inputSchema: {
        type: 'object',
        properties: {
            action: { type: 'string', enum: ['send', 'reply', 'amend'], description: 'send, reply, or amend' },
            to: { type: 'string', description: 'machine or machine:workspace' },
            subject: { type: 'string' },
            body: { type: 'string' },
            priority: { type: 'string', enum: ['LOW', 'MEDIUM', 'HIGH', 'URGENT'] },
            tags: { type: 'array', items: { type: 'string' } },
            thread_id: { type: 'string' },
            reply_to: { type: 'string' },
            message_id: { type: 'string' },
            new_content: { type: 'string' },
            reason: { type: 'string' },
            auto_destruct: { type: 'boolean' },
            destruct_after_read_by: { type: 'array', items: { type: 'string' } },
            destruct_after: { type: 'string', description: 'TTL: 30m, 2h, 1d' },
            attachments: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' }, filename: { type: 'string' } } } }
        }
    }
};

export const roosyncReadDefinition = {
    name: 'roosync_read',
    description: "Read RooSync inbox, message details, or attachments (legacy — prefer roosync_messages)",
    inputSchema: {
        type: 'object',
        properties: {
            mode: { type: 'string', enum: ['inbox', 'message', 'attachments'] },
            status: { type: 'string', enum: ['unread', 'read', 'all'] },
            limit: { type: 'number' },
            page: { type: 'number', description: '1-based' },
            per_page: { type: 'number' },
            message_id: { type: 'string', description: 'Required for mode=message/attachments' },
            mark_as_read: { type: 'boolean' },
            deep: { type: 'boolean', description: '#3292 inbox: scan the ENTIRE pool instead of the cold-start recent slice' },
            workspace: { type: 'string', description: 'Override workspace filter' },
            to_machine: { type: 'string', description: 'Override machine filter' }
        },
        required: ['mode']
    }
};

export const roosyncManageDefinition = {
    name: 'roosync_manage',
    description: 'Manage RooSync messages lifecycle: mark_read, archive, bulk ops, cleanup, stats (legacy — prefer roosync_messages)',
    inputSchema: {
        type: 'object',
        properties: {
            action: { type: 'string', enum: ['mark_read', 'archive', 'bulk_mark_read', 'bulk_archive', 'cleanup', 'stats'] },
            message_id: { type: 'string', description: 'Required for mark_read/archive' },
            from: { type: 'string' },
            priority: { type: 'string', enum: ['LOW', 'MEDIUM', 'HIGH', 'URGENT'] },
            before_date: { type: 'string', description: 'ISO-8601 filter' },
            subject_contains: { type: 'string' },
            tag: { type: 'string' }
        },
        required: ['action']
    }
};

// #1863 FUSION A3: roosync_cleanup_messages removed — use roosync_manage(action: "bulk_mark_read"/"bulk_archive")
export const roosyncAttachmentsDefinition = {
    name: 'roosync_attachments',
    description: "Manage RooSync attachments: list, get, delete (legacy — prefer roosync_messages)",
    inputSchema: {
        type: 'object',
        properties: {
            action: { type: 'string', enum: ['list', 'get', 'delete'] },
            message_id: { type: 'string' },
            uuid: { type: 'string', description: 'Required for get/delete' },
            targetPath: { type: 'string', description: 'Required for get' }
        },
        required: ['action']
    }
};

// #1841 Cluster G: Outil consolide messagerie (4→1: send+read+manage+attachments)
export const roosyncMessagesDefinition = {
    name: 'roosync_messages',
    description: 'Messagerie inter-machines (CONS-8). Actions: send/reply/amend, inbox/message, mark_read/archive, bulk_*, cleanup/stats, attachments_list/get/delete. Gotcha: for cross-machine coordination, prefer roosync_dashboard (workspace) — messages are point-to-point, not broadcast.',
    inputSchema: {
        type: 'object' as const,
        properties: {
            action: {
                type: 'string',
                enum: [
                    'send', 'reply', 'amend',
                    'inbox', 'message',
                    'mark_read', 'archive', 'bulk_mark_read', 'bulk_archive', 'cleanup', 'stats',
                    'attachments_list', 'attachments_get', 'attachments_delete'
                ],
                description: 'Action to perform'
            },
            to: { type: 'string', description: 'machine or machine:workspace' },
            subject: { type: 'string' },
            body: { type: 'string' },
            priority: { type: 'string', enum: ['', 'LOW', 'MEDIUM', 'HIGH', 'URGENT'], description: 'Priority — send/reply (server defaults to MEDIUM when omitted; do NOT pre-fill) + inbox filter (exact equality) + bulk filters. On action=inbox, omit it, or send "" when your binding requires every field; a real value filters. #3351 suite 07/09' },
            tags: { type: 'array', items: { type: 'string' } },
            thread_id: { type: 'string' },
            reply_to: { type: 'string', description: 'Reference message ID — uniquement pour action="send" (thread un nouveau message sur un message existant). NE PAS utiliser pour action="reply"/"amend"/"mark_read" : voir message_id. #3029' },
            message_id: { type: 'string', description: 'ID du message cible — requis pour actions reply/amend/mark_read/archive/message/attachments_list/get/delete. Alias rétro-compatible de reply_to accepté pour reply/amend. #3029' },
            messageId: { type: 'string', description: '#1170 — clé d\'idempotence pour action="send" ET action="reply" (miroir du messageId dashboard append #3276). Caractères [A-Za-z0-9._:-], 1-128 (l\'id devient un nom de fichier). Si un message du même expéditeur porte déjà cet id, la 2e opération est absorbée (deduplicated) — un retry après timeout client ne fabrique plus de jumeau. L\'id est persisté tel quel. EXCLU de action="amend" (rejet bruyant : amend mute un message existant, son retry au contenu identique est naturellement convergent).' },
            new_content: { type: 'string' },
            reason: { type: 'string' },
            auto_destruct: { type: 'boolean' },
            destruct_after_read_by: { type: 'array', items: { type: 'string' } },
            destruct_after: { type: 'string', description: 'TTL: 30m, 2h, 1d' },
            attachments: {
                type: 'array',
                items: {
                    type: 'object',
                    properties: { path: { type: 'string' }, filename: { type: 'string' } },
                    required: ['path']
                }
            },
            status: { type: 'string', enum: ['unread', 'read', 'all'] },
            limit: { type: 'number' },
            page: { type: 'number', description: '1-based' },
            per_page: { type: 'number' },
            mark_as_read: { type: 'boolean' },
            deep: { type: 'boolean', description: '#3292 inbox: scan the ENTIRE pool instead of the cold-start recent slice (default false = ~100 most recent served synchronously, rest hydrating in background)' },
            workspace: { type: 'string' },
            to_machine: { type: 'string' },
            from: { type: 'string', description: 'Filter by sender — case-insensitive substring (inbox #3351 + bulk)' },
            before_date: { type: 'string', pattern: '^(\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?Z)?$', description: 'Bulk only (bulk_mark_read/bulk_archive) — rejected on inbox (#3351). ISO-8601 UTC timestamp, Z suffix required — offset-less datetimes parse in the server local TZ and the filter window would slide per machine (#3996). On other actions, omit it, or send "" when your binding requires every field' },
            subject_contains: { type: 'string', description: 'Filter by subject — case-insensitive substring (inbox #3351 + bulk)' },
            tag: { type: 'string', description: 'Bulk only (bulk_mark_read/bulk_archive) — rejected on inbox (#3351)' },
            uuid: { type: 'string', description: 'UUID piece jointe (requis pour attachments_get/delete). Pour attachments_get, alternative #3256 : message_id + filename si l UUID est inconnu' },
            filename: { type: 'string', description: '#3256 — alternative a uuid pour attachments_get : nom du fichier, resolu via les refs du message_id fourni' },
            targetPath: { type: 'string' },
            as: { type: 'string', description: '#3591 Caller identity assertion for gateway seats (mcp-remote chain resolves the caller server-side as the proxy host). Format "machine" or "machine:workspace". Honored only if the server env ROOSYNC_TRUSTED_CALLER_IDS lists it — entry "machine" (whole machine) or "machine:workspace" (that single lane only) — otherwise rejected. Applies to send/reply/amend (from), message/mark_read/archive (access check), inbox/bulk/cleanup/stats (default machine). Rejected on attachments_*.' },
            format: { type: 'string', enum: ['json', 'markdown'], description: 'Output format for inbox/message actions (default: markdown)' }
        },
        required: ['action'],
        additionalProperties: false
    }
};

// #1470: Derived from Zod schema in dashboard-schemas.ts (single source of truth)
export const roosyncDashboardDefinition = dashboardToolMetadata;

// ============================================================
// allToolDefinitions — the complete ordered list for ListTools
// This mirrors the order in the current registerListToolsHandler.
// ============================================================
export const allToolDefinitions = [
    // CONS-X (#457): conversation_browser
    conversationBrowserDefinition,
    // [REMOVED #1841 Cluster H] taskExportDefinition — fused into export_data(format: "markdown"/"debug"), redirect in registry.ts
    // CONS-11: Search/Indexing
    roosyncSearchDefinition,
    roosyncIndexingDefinition,
    // #452 Phase 2: codebase_search
    codebaseSearchDefinition,
    readVscodeLogsDefinition,
    claudishTrafficDefinition,
    // [REMOVED #1841] getMcpBestPracticesDefinition — converted to static doc: docs/mcp-best-practices.md, redirect in registry.ts
    // CONS-10: Export
    exportDataDefinition,
    // [REMOVED #1841] exportConfigDefinition — rarely used, config accessible via export_data settings, redirect in registry.ts
    // [REMOVED #1841] viewTaskDetailsDefinition — conversation_browser(action: "view", detail_level: "Full") provides equivalent, redirect in registry.ts
    // [REMOVED #1841] getRawConversationDefinition — export_data(format: "json", target: "task") provides equivalent, redirect in registry.ts
    // WP4: Diagnostic
    // [REMOVED #1935 Cluster D] analyzeRooSyncProblemsDefinition — fused into roosync_diagnose(action: "analyze")
    // [REMOVED CONS-8 #603] roosyncInitDefinition — dead code (all machines initialized), redirect in registry.ts
    // [REMOVED #1935 Cluster E] roosyncGetStatusDefinition — fused into roosync_inventory(type: "status")
    roosyncCompareConfigDefinition,
    // [REMOVED CONS-8 #603] roosyncListDiffsDefinition — thin wrapper, use roosync_compare_config instead, redirect in registry.ts
    // [REMOVED CONS-8 #603] roosyncDecisionDefinition — pipeline mort (never operationalized), redirect in registry.ts
    roosyncBaselineDefinition,
    roosyncConfigDefinition,
    // #3545 — campagne d'harmonisation flotte (canon + confirmations + relances)
    roosyncHarmonizationDefinition,
    // #4427 PR3 — cascade Claudish : canon publié, comparaison par surface, apply du .env du siège
    roosyncClaudishCascadeDefinition,
    roosyncInventoryDefinition,
    // #1320: Lifecycle → re-câblé comme action de roosync_diagnose (#512 arbitrage A). Pas d'outil standalone.
    // #1609: roosyncHeartbeatDefinition retiré — auto-heartbeat on any tool call
    roosyncMcpManagementDefinition,
    roosyncStorageManagementDefinition,
    roosyncDiagnoseDefinition,
    // [REMOVED CONS-8 #603] roosyncClaimDefinition — never adopted (#1836), redirect in registry.ts
    // [REMOVED #1935 Cluster B] roosyncRefreshDashboardDefinition — fused into roosync_dashboard(action: "refresh"), redirect in registry.ts
    // [REMOVED #1935 Cluster B] roosyncUpdateDashboardDefinition — fused into roosync_dashboard(action: "update"), redirect in registry.ts
    // [REMOVED #1841 Cluster G] roosyncSendDefinition — fused into roosync_messages(action: "send"/"reply"/"amend"), redirect in registry.ts
    // [REMOVED #1841 Cluster G] roosyncReadDefinition — fused into roosync_messages(action: "inbox"/"message"), redirect in registry.ts
    // [REMOVED #1841 Cluster G] roosyncManageDefinition — fused into roosync_messages(action: "mark_read"/"archive"/"bulk_*"/"cleanup"/"stats"), redirect in registry.ts
    // [REMOVED #1841 Cluster G] roosyncAttachmentsDefinition — fused into roosync_messages(action: "attachments_*"), redirect in registry.ts
    roosyncMessagesDefinition,
    roosyncDashboardDefinition
];
