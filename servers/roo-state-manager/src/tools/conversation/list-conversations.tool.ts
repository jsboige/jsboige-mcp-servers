/**
 * Outil pour lister toutes les conversations avec filtres et tri
 */

import { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { Harness, StoredConversation } from '../../services/unified-store/types.js';
import { SkeletonCacheService } from '../../services/skeleton-cache.service.js';
import {
    getConversationListPgReader,
    loadPgConversationTier,
    withStoredMessageCount,
} from '../../services/unified-store/conversation-list-store.js';
import { scanDiskForNewTasks, evictGoneLocalTasks } from '../task/disk-scanner.js';
import { ClaudeStorageDetector } from '../../utils/claude-storage-detector.js';
import { RooStorageDetector } from '../../utils/roo-storage-detector.js';
import { stripXmlTags, truncateAtBoundary } from '../../utils/text-preview.js';
import { matchesWorkspace } from '../../utils/workspace-match.js';
import { deriveWorkspaceFromClaudeProjectSlug } from '../../utils/claude-project-workspace.js';
import { applyUnifiedHeaderFiltersAndSort } from './unified-header-pipeline.js';
import { isCondensationSummaryTask } from './condensation-tasks.js';
import { resolveDateRangeBounds } from '../../utils/date-filters.js';
import { sanitizeInt } from '@vibesync/core/utils/int-validator';
import { promises as fs } from 'fs';
import path from 'path';
import os from 'os';
// Profiling instrumentation removed (#832) — was generating ~1131 lines of noise in test output

/**
 * Node enrichi pour construire l'arbre hiérarchique
 * Défini explicitement sans étendre StoredConversation pour éviter d'inclure la propriété sequence
 */
interface SkeletonNode {
    taskId: string;
    parentTaskId?: string;
    metadata: {
        title?: string;
        lastActivity: string;
        createdAt: string;
        mode?: string;
        messageCount: number;
        messageCountEstimated?: boolean;
        actionCount: number;
        totalSize: number;
        workspace?: string;
        machineId?: string;
        qdrantIndexedAt?: string;
        dataSource?: string;
        indexingState?: any;
    };
    firstUserMessage?: string;
    lastUserMessage?: string;
    /** Last message of ANY role (user or assistant). Often shows the final state/result of the conversation. */
    lastMessage?: string;
    /** Role of the last message ('user' or 'assistant'). Helps disambiguate in output. */
    lastMessageRole?: 'user' | 'assistant';
    lastAction?: string;
    isCompleted?: boolean;
    completionMessage?: string;
    synthesis?: {
        available: boolean;
        summary?: string;
        generatedAt?: string;
    };
    /** Optional per-role message counts (when extractable) */
    userMessageCount?: number;
    assistantMessageCount?: number;
    /**
     * #4104 — present ONLY when the contentPattern filter is active: excerpt of
     * WHERE the pattern matched, so every returned row visibly carries the motif
     * (deep matches in mid-conversation content are otherwise invisible in the
     * 900/500-char previews).
     */
    contentMatch?: {
        field: string;
        snippet: string;
    };
    children: SkeletonNode[];
}

/**
 * Interface pour les messages API (api_conversation_history.json)
 */
interface ApiMessage {
    role: 'user' | 'assistant' | 'system';
    content: string | Array<{
        type: 'text' | 'tool_use' | 'tool_result';
        text?: string;
        name?: string;
    }>;
    text?: string;
    say?: string;
    timestamp?: string;
}

/**
 * Interface allégée pour list_conversations avec informations essentielles
 */
interface ConversationSummary {
    taskId: string;
    /** #883 / #1244 Couche 3.2 — 'roo' or 'claude'. Prefer metadata.source over taskId prefix. */
    source?: 'roo' | 'claude' | 'zoo' | 'condensation';
    /** #1244 Couche 3.2 — 'local' (hot tier 1/2) or 'archive' (cold tier 3 GDrive). */
    tier?: 'local' | 'archive';
    parentTaskId?: string;
    firstUserMessage?: string;
    lastUserMessage?: string;
    lastMessage?: string;
    lastMessageRole?: 'user' | 'assistant';
    lastAction?: string;
    isCompleted?: boolean;
    completionMessage?: string;
    synthesis?: {
        available: boolean;
        summary?: string;
        generatedAt?: string;
    };
    metadata: {
        title?: string;
        lastActivity: string;
        createdAt: string;
        mode?: string;
        messageCount: number;
        userMessageCount?: number;
        assistantMessageCount?: number;
        actionCount: number;
        totalSize?: number;
        workspace?: string;
        machineId?: string;
    };
    children: ConversationSummary[];
}

/** Max children shown inline in list output.
 *  #1245 round 2: reduced from 10 → 5 to make budget room for richer root-level
 *  firstUserMessage/lastMessage snippets while staying under 50KB total output. */
const MAX_CHILDREN_SHOWN = 5;

// stripXmlTags vit dans utils/text-preview.ts (#3661 \u2014 partag\u00E9 avec les stubs Tier 3)

/**
 * Normalize a string for content-equality comparison: strip BOM, lowercase,
 * collapse whitespace runs to single spaces. Used to detect title vs
 * firstUserMessage redundancy regardless of cosmetic differences.
 */
function normalizeForCompare(s: string | undefined): string {
    if (!s) return '';
    return s.replace(/^\uFEFF/, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * Format a duration as a human-readable relative time.
 * "now", "3m ago", "2h ago", "5d ago", "3w ago", "2mo ago", "1y ago".
 * Returns undefined if the input is invalid/missing.
 */
function formatRelativeTime(iso: string | undefined): string | undefined {
    if (!iso) return undefined;
    const t = new Date(iso).getTime();
    if (Number.isNaN(t)) return undefined;
    const deltaMs = Date.now() - t;
    if (deltaMs < 0) return 'in future';
    const sec = Math.floor(deltaMs / 1000);
    if (sec < 60) return 'now';
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m ago`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr}h ago`;
    const day = Math.floor(hr / 24);
    if (day < 7) return `${day}d ago`;
    const wk = Math.floor(day / 7);
    if (wk < 5) return `${wk}w ago`;
    const mo = Math.floor(day / 30);
    if (mo < 12) return `${mo}mo ago`;
    const yr = Math.floor(day / 365);
    return `${yr}y ago`;
}

/**
 * Format a byte count as a human-readable size: "234 B", "1.2 KB", "3.4 MB", "2.5 GB".
 */
function formatBytes(bytes: number | undefined): string | undefined {
    if (bytes === undefined || bytes === null || bytes < 0) return undefined;
    if (bytes < 1024) return `${bytes} B`;
    const kb = bytes / 1024;
    if (kb < 1024) return `${kb.toFixed(1)} KB`;
    const mb = kb / 1024;
    if (mb < 1024) return `${mb.toFixed(1)} MB`;
    const gb = mb / 1024;
    return `${gb.toFixed(2)} GB`;
}

/**
 * Extract the workspace basename from a full path. "d:/dev/roo-extensions" → "roo-extensions".
 * Returns undefined for empty/invalid input.
 */
function getWorkspaceShort(workspace: string | undefined): string | undefined {
    if (!workspace) return undefined;
    const cleaned = workspace.replace(/[\\/]+$/, ''); // trim trailing slashes
    const parts = cleaned.split(/[\\/]/);
    const last = parts[parts.length - 1];
    return last && last.length > 0 ? last : undefined;
}

// truncateAtBoundary vit dans utils/text-preview.ts (#3661 — partagé avec les stubs Tier 3)

/**
 * Convertit un SkeletonNode vers un objet JSON compact mais informatif pour list output.
 *
 * UX strategy (#1245 — restoring richer output):
 * - Strip XML tags + BOM from messages, word-boundary truncation
 * - Title shown only when distinct from firstUserMessage (BOM-aware dedup)
 * - Metadata enriched with: ago (relative time), sizeHuman, workspaceShort, actionCount
 * - Noise omitted: tier when "local", isCompleted when false, lastUserMessage when == firstMsg
 * - Children: compact format with snippet + ago + mode + completion status
 */
function toConversationSummary(node: SkeletonNode, _depth = 0): Record<string, unknown> {
    // Clean and truncate root messages — #1177: word-boundary truncation.
    // #1245 (round 2): moderate bump (+50-100%) vs previous session, capped to keep
    // total output under 50KB with default per_page=10 (user constraint — above 50KB
    // Claude Code shortens the output to a file reference).
    let firstMsg = stripXmlTags(node.firstUserMessage);
    let lastUMsg = stripXmlTags(node.lastUserMessage);
    let lastAnyMsg = stripXmlTags(node.lastMessage);
    if (firstMsg) firstMsg = truncateAtBoundary(firstMsg, 700);
    if (lastUMsg) lastUMsg = truncateAtBoundary(lastUMsg, 500);
    if (lastAnyMsg) lastAnyMsg = truncateAtBoundary(lastAnyMsg, 500);

    // Drop lastUserMessage when it duplicates firstMsg (Claude tail/head collisions)
    if (lastUMsg && normalizeForCompare(lastUMsg) === normalizeForCompare(firstMsg)) {
        lastUMsg = undefined;
    }
    // Drop lastMessage (any role) when it duplicates firstMsg or lastUserMessage
    if (lastAnyMsg && normalizeForCompare(lastAnyMsg) === normalizeForCompare(firstMsg)) {
        lastAnyMsg = undefined;
    }
    if (lastAnyMsg && lastUMsg && normalizeForCompare(lastAnyMsg) === normalizeForCompare(lastUMsg)) {
        lastAnyMsg = undefined; // already shown as lastUserMessage
    }

    // Build summary — always include key fields for readability
    const summary: Record<string, unknown> = { taskId: node.taskId };

    // #883: Always show source type (roo/claude/zoo)
    // #1244 Couche 3.2 — Prefer metadata.source (set by SkeletonCacheService Tier 2/3)
    // before falling back to taskId prefix detection.
    // #2429 — Added 'zoo-code' source attribution.
    // #5234 — A synthetic condensation summary (`_cond-*`, stored in the Zoo
    // directory by the dashboard's fallback truncation) is neither a Zoo nor a
    // Roo task: it carries its own source, on every tier.
    const metaSource = (node.metadata as any)?.source;
    if (isCondensationSummaryTask(node.taskId)) {
        summary.source = 'condensation';
    } else if (metaSource === 'claude-code' || metaSource === 'claude') {
        summary.source = 'claude';
    } else if (metaSource === 'zoo-code') {
        summary.source = 'zoo';
    } else if (metaSource === 'roo') {
        summary.source = 'roo';
    } else {
        summary.source = node.taskId.startsWith('claude-') ? 'claude' : 'roo';
    }

    // #1244 Couche 3.2 — Tier indicator. Only emitted when 'archive' (default 'local' is noise).
    // #1747 D — archiveToSkeleton porte 'archive', archiveToStub (#3661) porte
    // 'gdrive-archive' : les deux valeurs marquent une entrée froide Tier 3,
    // une seule ne doit pas masquer l'autre (le champ tier n'était jamais émis
    // pour les stubs — mesuré sur ai-01 le 30/09).
    const dataSource = node.metadata?.dataSource;
    if (dataSource === 'archive' || dataSource === 'gdrive-archive') {
        summary.tier = 'archive';
    }

    if (node.parentTaskId) summary.parentTaskId = node.parentTaskId;
    if (firstMsg) summary.firstUserMessage = firstMsg;
    if (lastUMsg) summary.lastUserMessage = lastUMsg;
    // lastMessage (any role) — often more informative than lastUserMessage because
    // it surfaces the final assistant response / action / result of the conversation.
    if (lastAnyMsg) {
        summary.lastMessage = lastAnyMsg;
        if (node.lastMessageRole) summary.lastMessageRole = node.lastMessageRole;
    }
    if (node.lastAction) summary.lastAction = node.lastAction;
    if (node.isCompleted) summary.isCompleted = true; // omit when false (default)
    if (node.completionMessage) summary.completionMessage = node.completionMessage;
    if (node.synthesis?.available) summary.synthesis = node.synthesis;
    // #4104 — contexte de match visible quand le filtre contentPattern a produit
    // cette liste : l'extrait contient toujours le motif, la réponse est
    // auto-évidente (un match profond en milieu de conversation y est sinon
    // invisible — banc #2609 : 10/10 « hors motif »).
    if (node.contentMatch) summary.contentMatch = node.contentMatch;

    // Metadata — keep useful fields, drop noise.
    // Field names preserve backward compat: workspace = full path, totalSize = raw bytes.
    // New friendly fields added alongside: ago, sizeHuman, workspaceShort.
    const meta: Record<string, unknown> = {
        createdAt: node.metadata.createdAt,
        lastActivity: node.metadata.lastActivity,
    };
    const ago = formatRelativeTime(node.metadata.lastActivity);
    if (ago) meta.ago = ago;
    meta.messageCount = node.metadata.messageCount;
    // rx#6061 — no store row to correct it: say that the number is a guess.
    if (node.metadata.messageCountEstimated === true) meta.messageCountEstimated = true;
    // Per-role breakdown when available (extracted from Roo sequence or Claude JSONL scan).
    if (node.userMessageCount !== undefined && node.userMessageCount >= 0) {
        meta.userMessageCount = node.userMessageCount;
    }
    if (node.assistantMessageCount !== undefined && node.assistantMessageCount >= 0) {
        meta.assistantMessageCount = node.assistantMessageCount;
    }
    if (node.metadata.actionCount && node.metadata.actionCount > 0) {
        meta.actionCount = node.metadata.actionCount;
    }
    if (node.metadata.totalSize) {
        meta.totalSize = node.metadata.totalSize;
        const sizeHuman = formatBytes(node.metadata.totalSize);
        if (sizeHuman) meta.sizeHuman = sizeHuman;
        // #1608 R2: Warn agents about large sessions that can saturate GLM context.
        // #3174: name BOTH bounds, not only the character budget. max_output_length caps
        // characters (honored since #3171); messageStart/messageEnd caps how many messages
        // are rendered — the only bound a caller can reason about BEFORE the call, since the
        // char cost of a session is unknown until it is read. Naming one and not the other
        // is what sends the caller back for a second view call.
        if (node.metadata.totalSize > 10_000_000) { // >10 MB
            summary.sizeWarning = `Session is ${sizeHuman} — use smart_truncation: true with max_output_length: 50000, and messageStart/messageEnd to bound how many messages are rendered`;
        }
    }
    if (node.metadata.mode) meta.mode = node.metadata.mode;
    if (node.metadata.workspace) {
        meta.workspace = node.metadata.workspace;
        const wsShort = getWorkspaceShort(node.metadata.workspace);
        if (wsShort && wsShort !== node.metadata.workspace) meta.workspaceShort = wsShort;
    }
    if (node.metadata.machineId) meta.machineId = node.metadata.machineId;

    // Title: include only when distinct from firstUserMessage (BOM-aware dedup)
    if (node.metadata.title) {
        let title = node.metadata.title.replace(/^\uFEFF/, ''); // strip BOM
        if (title.length > 200) title = title.substring(0, 200) + '...';
        const titleN = normalizeForCompare(title);
        const firstMsgN = normalizeForCompare(firstMsg);
        // Redundant if title is a prefix of (or equal to) firstMsg, OR firstMsg starts with title
        const titleRedundant = titleN.length > 0 && firstMsgN.length > 0 && (
            firstMsgN.startsWith(titleN) ||
            (titleN.length >= 20 && firstMsgN.startsWith(titleN.substring(0, Math.min(60, titleN.length))))
        );
        if (!titleRedundant) {
            meta.title = title;
        }
    }
    summary.metadata = meta;

    // Children: show first N as compact objects with rich info
    if (node.children.length > 0) {
        const shown = node.children.slice(0, MAX_CHILDREN_SHOWN).map((child: SkeletonNode) => {
            // Prefer firstUserMessage; fall back to title (BOM-stripped)
            let childMsg = stripXmlTags(child.firstUserMessage);
            if (!childMsg && child.metadata.title) {
                childMsg = child.metadata.title.replace(/^\uFEFF/, '');
            }
            if (childMsg && childMsg.length > 200) {
                childMsg = childMsg.substring(0, 200) + '...';
            }
            const c: Record<string, unknown> = {
                taskId: child.taskId,
                messageCount: child.metadata.messageCount,
            };
            if (childMsg) c.firstUserMessage = childMsg;
            if (child.metadata.mode) c.mode = child.metadata.mode;
            const childAgo = formatRelativeTime(child.metadata.lastActivity);
            if (childAgo) c.ago = childAgo;
            if (child.isCompleted) c.isCompleted = true; // omit when false
            return c;
        });
        summary.children = shown;
        summary.childrenCount = node.children.length;
    }

    return summary;
}

/**
 * Synthesis info returned for a task
 */
interface SynthesisInfo {
    available: boolean;
    summary?: string;
    generatedAt?: string;
}

/**
 * Detects if a synthesis exists for a given task
 *
 * @param skeleton The conversation skeleton to check
 * @returns SynthesisInfo with availability status and summary if available
 */
async function detectSynthesis(skeleton: StoredConversation): Promise<SynthesisInfo> {
    try {
        const synthesis = skeleton.metadata?.synthesis;
        if (!synthesis || synthesis.status !== 'completed') {
            return { available: false };
        }

        // Priority 1: Condensed batch (higher priority)
        if (synthesis.condensedBatchPath) {
            const summary = await readSynthesisFile(synthesis.condensedBatchPath);
            if (summary) {
                return {
                    available: true,
                    summary: truncateSummary(summary, 200),
                    generatedAt: synthesis.lastUpdated
                };
            }
        }

        // Priority 2: Atomic synthesis
        if (synthesis.analysisFilePath) {
            const summary = await readSynthesisFile(synthesis.analysisFilePath);
            if (summary) {
                return {
                    available: true,
                    summary: truncateSummary(summary, 200),
                    generatedAt: synthesis.lastUpdated
                };
            }
        }

        return { available: false };
    } catch (error) {
        console.warn(`[detectSynthesis] Error for ${skeleton.taskId}:`, error);
        return { available: false };
    }
}

/**
 * Reads a synthesis file and extracts the summary
 *
 * @param filePath Path to the synthesis file (relative or absolute)
 * @returns The summary text or null if not found/error
 */
async function readSynthesisFile(filePath: string): Promise<string | null> {
    try {
        let fullPath = filePath;

        // If path is relative, resolve it against the storage location
        if (!path.isAbsolute(filePath)) {
            const storageLocations = await RooStorageDetector.detectStorageLocations();
            if (storageLocations.length === 0) {
                console.warn('[readSynthesisFile] No storage location found');
                return null;
            }

            // Relative paths are relative to storagePath/tasks
            const tasksDir = path.join(storageLocations[0], 'tasks');
            fullPath = path.join(tasksDir, filePath);
        }

        const content = await fs.readFile(fullPath, 'utf-8');
        const analysis = JSON.parse(content);

        // Extract the summary (different fields for different synthesis types)
        // For atomic synthesis: finalTaskSummary
        // For condensed batch: batchSummary
        return analysis.finalTaskSummary || analysis.batchSummary || null;
    } catch (error) {
        console.warn(`[readSynthesisFile] Error reading ${filePath}:`, error);
        return null;
    }
}

/**
 * Truncates a summary to a maximum length
 */
function truncateSummary(summary: string, maxLength: number): string {
    if (summary.length <= maxLength) {
        return summary;
    }
    return summary.substring(0, maxLength) + '...';
}

// #1244 Couche 2.2 — matchesWorkspace vit désormais dans utils/workspace-match.ts
// (#1394), partagé avec le pipeline unifié unified-header-pipeline.ts.

/**
 * roo-extensions#5856 (ai-01, 27/12) — the local Claude scan losing its 5 s
 * race is a state the response must be able to name: the rows then come from
 * the cache, whose `lastActivity`, `messageCount`, previews and rank can be
 * older than the file. A dedicated error keeps that timeout apart from a scan
 * that failed for another reason (the two are reported differently).
 */
class ClaudeScanTimeoutError extends Error {
    constructor() {
        super('Claude session scan timeout (5s)');
        this.name = 'ClaudeScanTimeoutError';
    }
}

/**
 * Définition de l'outil list_conversations
 */
export const listConversationsTool = {
    definition: {
        name: 'list_conversations',
        description: 'Liste toutes les conversations avec filtres et tri.',
        inputSchema: {
            type: 'object',
            properties: {
                limit: { type: 'number', description: 'Hard cap on total results. When only limit is provided (no per_page), it sets page size with no minimum floor. Cap: 100.' },
                page: { type: 'number', description: 'Page number (1-based). Default: 1.' },
                per_page: { type: 'number', description: 'Results per page. Default: 10 (keeps output <50KB so Claude Code displays inline). Min: 10. Max: 100 (opt-in large pages — above ~50KB the host redirects output to a file).' },
                sortBy: { type: 'string', enum: ['lastActivity', 'messageCount', 'totalSize'] },
                sortOrder: { type: 'string', enum: ['asc', 'desc'] },
                hasApiHistory: { type: 'boolean' },
                hasUiMessages: { type: 'boolean' },
                workspace: { type: 'string', description: 'Filtre les conversations par chemin de workspace.' },
                workspacePathMatch: {
                    type: 'string',
                    enum: ['exact', 'normalized', 'substring'],
                    description: '#1244 Couche 2.2 — Strategie de matching du workspace. "exact": comparaison stricte (apres forward-slash + lowercase). "normalized" (defaut): match par basename, tolere les variations de chemin parent (`d:/dev/CoursIA` == `d:/CoursIA`). "substring": test includes lowercase, le plus tolerant.',
                    default: 'normalized'
                },
                pendingSubtaskOnly: {
                    type: 'boolean',
                    description: 'Si true, retourne uniquement les tâches ayant une instruction de sous-tâche non complétée'
                },
                contentPattern: {
                    type: 'string',
                    description: '#4104 — Filtre les tâches contenant ce texte (insensible à la casse). Contrat de recherche : title et truncatedInstruction d\'abord (fast path), puis le CONTENU des messages — sequence en mémoire (sessions Claude locales, archives hydratées), lecture bornée de l\'archive (stubs Tier 3), lecture disque de api_conversation_history (tâches Roo locales). Les lignes du tier unified-store PG ne matchent que par leur label à ce niveau (contenu profond non chargé en list) — elles échouent fermé, jamais retournées hors-motif. Quand ce filtre est actif, chaque nœud retourné porte contentMatch {field, snippet} : un extrait CONTENANT le motif, montrant où il a été trouvé.'
                },
                startDate: {
                    type: 'string',
                    description: '#1244 Couche 2.1 — Date debut (ISO 8601 ou YYYY-MM-DD). Filtre les taches dont lastActivity >= startDate. Combinable avec endDate pour fenetrer une periode.'
                },
                endDate: {
                    type: 'string',
                    description: '#1244 Couche 2.1 — Date fin (ISO 8601 ou YYYY-MM-DD). Filtre les taches dont lastActivity <= endDate. Combinable avec startDate.'
                },
                machineId: {
                    type: 'string',
                    description: '#1244 Couche 2.1 — Filtre par identifiant machine (cross-machine). Permet d\'isoler les conversations d\'une machine specifique (ex: "myia-po-2025") parmi les archives chargees depuis GDrive.'
                },
                includeArchives: {
                    type: 'boolean',
                    description: '#1752 Bug #3 — Inclure les archives cross-machine depuis GDrive (Tier 3). Default: false. Archives lues depuis task-archive/ (sibling de .shared-state, jsboige-mcp-servers#608 / roo-extensions#3562) ; cold start amorti par un snapshot local de stubs (#1747 E).'
                },
                waitForArchives: {
                    type: 'boolean',
                    description: '#3255 — Si true, attend le chargement Tier 3 (budget borne 45s). Default: false = rendu local immediat, archives servies seulement si le cache est deja frais. #4151 S3 : sur un siege PG-first, ce prechargement n\'est plus declenche en side-effect — les archives ne sont lues que si le cache est deja frais, et l\'etat rendu est alors tier3.status=deferred (ni loading, ni failed). waitForArchives=true reste le SEUL moyen explicite de lancer le chargement G:. #4151 : sur un siege PG, la couverture cross-machine peut venir du tier conversation PG — la réponse porte alors tier3.status=ready avec tier3.source=\'pg\' (et tier3.archive_status = l\'état GDrive d\'origine), même si tier3 G: est loading. Clé camelCase sur le wire, comme includeArchives.'
                },
            },
        },
    },
    
    /**
     * Handler pour l'outil list_conversations
     */
    handler: async (
        args: {
            limit?: number,
            page?: number,
            per_page?: number,
            sortBy?: 'lastActivity' | 'messageCount' | 'totalSize',
            sortOrder?: 'asc' | 'desc',
            workspace?: string,
            workspacePathMatch?: 'exact' | 'normalized' | 'substring',
            pendingSubtaskOnly?: boolean,
            contentPattern?: string,
            source?: 'roo' | 'claude' | 'all' | 'condensation',
            // #1244 Couche 2.1 — Filtres date/machine cross-machine
            startDate?: string,
            endDate?: string,
            machineId?: string,
            // #1752 Bug #3 — GDrive archive support
            includeArchives?: boolean,
            // #3255 — opt into the bounded Tier-3 wait (pre-#3255 behavior)
            waitForArchives?: boolean
        },
        conversationCache: Map<string, StoredConversation>
    ): Promise<CallToolResult> => {
        // Profiling removed (#832) — was emitting ~1131 lines of timing noise during tests

        // roo-extensions#5844 — the default is `all`: a seat whose conversations
        // are Claude sessions (nothing in the Roo/Zoo task dirs) rendered 0 rows
        // for a `list` that named no source, and the caller had no way to know
        // the default had excluded them (measured on ai-01 after ms#2463, 26/12).
        // An explicit `source: 'roo'` keeps the #5830 meaning — Roo/Zoo only.
        const source = args.source || 'all';
        // #5234 — the synthetic condensation summaries live in the Roo/Zoo task
        // directories: asking for them reads the same tiers as `source: 'roo'`.
        const includeCondensation = source === 'condensation';
        const includeRoo = source === 'roo' || source === 'all' || includeCondensation;
        const includeClaude = source === 'claude' || source === 'all';
        // roo-extensions#5830 — the PG tier honours `source` in ITS WHERE, so
        // the allow-list must be handed down: the tier used to contribute every
        // row it read, and a `source: 'roo'` list rendered Claude conversations
        // on a PG seat (measured on two seats, 26/12). The mapping mirrors the
        // local tiers: the Roo/Zoo task directories are the `source: 'roo'`
        // population (the dual-write maps a zoo-code task to harness 'zoo'),
        // Claude's own sessions to harness 'claude'. `source: 'all'` asks for
        // everything, so no allow-list rides the query.
        const pgHarnessAllowList: Harness[] | undefined = source === 'all'
            ? undefined
            : includeClaude ? ['claude'] : ['roo', 'zoo'];

        let allSkeletons: StoredConversation[] = [];

        // Tier 3 cold-start (Hybride): set when archives were requested but the cache
        // wasn't ready within budget; surfaced as a `notice` field in the response.
        let archiveNotice: string | undefined;

        // roo-extensions#5856 — the state of the local Claude scan in THIS
        // response. Set only when the scan did not serve the rows (timeout or
        // failure): the caller then knows that the Claude rows it sorts on may
        // be older than their files. Absent when the scan served the rows.
        let claudeScanInfo: {
            status: 'timed_out' | 'failed';
            /** Which tier served the Claude rows of this response. */
            rows: 'cache' | 'none';
            /** One readable line: what the caller must not assume. */
            message: string;
        } | undefined;



        // Include Roo conversations (default behavior)
        if (includeRoo) {
            // #834 PERF: Fire-and-forget disk scan — never block list responses.
            // Previous blocking approach (3s timeout race) caused timeouts on ai-01
            // with 7250+ task directories. Now: scan runs in background, updates
            // cache for the NEXT call. Trade-off: new tasks may take up to
            // DISK_SCAN_CACHE_TTL (5 min) to appear — acceptable for interactive use.
            scanDiskForNewTasks(conversationCache).then(newTasks => {
                for (const task of newTasks) {
                    conversationCache.set(task.taskId, task);
                }
            }).catch(err => {
                console.warn('Background disk scan failed:', err instanceof Error ? err.message : err);
            });

            // #3721: The cache is add-only — entries whose backing file was deleted
            // (ghost sessions) keep being served with stale metadata forever. Evict
            // them in background (cooldown-gated readdirs, never per-entry stat).
            // GDrive-archive entries are spared; a source whose storage can't be
            // enumerated reliably is skipped (fail-open).
            // #5344: a one-shot process (the read-only `rsm` CLI) opts out — it
            // never rewrites the shared skeleton index. Unset in every MCP host.
            if (process.env.RSM_LIST_GHOST_EVICTION !== 'off') {
                evictGoneLocalTasksInBackground(conversationCache);
            }

            // roo-extensions#5830 — the cache is SHARED: it holds Claude sessions
            // too (background services load them, `view`/`tree` write them back).
            // When the caller did not ask for Claude (explicit `source: 'roo'`,
            // or `'condensation'`), drop those entries with the archives' own
            // predicate; `source: 'all'` keeps them (`source: 'claude'` does not
            // read this block at all: it scans Claude directly below).
            allSkeletons = Array.from(conversationCache.values()).filter(skeleton =>
                skeleton.metadata &&
                (includeClaude || !isClaudeTaskId(skeleton.taskId))
            );
        }

        // #1244 Couche 2.2 — Strategie de matching du workspace (defaut: 'normalized')
        const workspaceMatchStrategy = args.workspacePathMatch || 'normalized';

        // Include Claude Code sessions
        if (includeClaude) {
            // roo-extensions#5844 — the local scan only ever stamps its rows
            // `machineId: os.hostname()` (see scanClaudeSessions below), and the
            // machineId filter is an exact lowercase match: a request that names
            // ANOTHER seat's machineId would throw every scanned row away. The
            // scan still cost up to its 5 s timeout (measured on myia-web1: the
            // `/reprise` recipe with `machineId: myia-ai-01` took 5.1 s and found
            // nothing locally) — so skip it. The shared cache, Tier 3 archives
            // and the PG tier still serve that other seat's rows.
            const requestedMachine = args.machineId?.trim().toLowerCase();
            const scansOtherSeat = !!requestedMachine && requestedMachine !== os.hostname().toLowerCase();
            if (!scansOtherSeat) {
                // PERF: Timeout wrapper (5s) prevents Claude session scan from blocking list responses
                // Claude sessions can be 2GB+ across 200+ JSONL files — scan must not block foreground tools
                try {
                    const claudePromise = scanClaudeSessions(args.workspace, workspaceMatchStrategy);
                    const claudeTimeout = new Promise<StoredConversation[]>((_, reject) =>
                        setTimeout(() => reject(new ClaudeScanTimeoutError()), 5000)
                    );
                    const claudeSkeletons = await Promise.race([claudePromise, claudeTimeout]);
                    // roo-extensions#5830 — `source: 'all'` reads both the shared cache
                    // (which already holds the Claude skeletons background services
                    // loaded) and this scan, so the same session enters twice here.
                    // roo-extensions#5856 — every scanned session is appended, cache
                    // copy or not: the cache is add-only and its copy can be older
                    // than the file. Which copy is served is decided once over the
                    // merged tiers (most recent `lastActivity` wins — see
                    // `keepMostRecentPerTaskId`, below), never by the tier order.
                    allSkeletons = allSkeletons.concat(claudeSkeletons);
                } catch (claudeError) {
                    // roo-extensions#5856 (ai-01, 27/12) — the response names the
                    // state: the scan did not serve the rows, so the rows come
                    // from the cache (`source: 'all'` reads it) or from nowhere
                    // (`source: 'claude'` never reads the cache). The message is
                    // the one line a reader needs before sorting on lastActivity.
                    const timedOut = claudeError instanceof ClaudeScanTimeoutError;
                    const rows: 'cache' | 'none' = includeRoo ? 'cache' : 'none';
                    const cause = timedOut
                        ? 'timed out (5 s)'
                        : `failed (${claudeError instanceof Error ? claudeError.message : String(claudeError)})`;
                    claudeScanInfo = {
                        status: timedOut ? 'timed_out' : 'failed',
                        rows,
                        message: rows === 'cache'
                            ? `The local Claude session scan ${cause}: the Claude rows below come from the local cache and may be older than their files (lastActivity, messageCount, previews and rank may be stale).`
                            : `The local Claude session scan ${cause}: no local Claude row could be read in this call.`,
                    };
                    console.warn('⚠️ list_conversations: Claude session scan failed or timed out, using Roo-only:', claudeError instanceof Error ? claudeError.message : claudeError);
                }
            }
        }

        // #1752 Bug #3 + #2033: Include GDrive cross-machine archives (Tier 3).
        // Uses SkeletonCacheService's already-loaded Tier 3 cache instead of
        // re-scanning GDrive on every call — much faster and always warm.
        //
        // #3255: the optional remote tier must never block the local (Tier 1/2)
        // render by default. Default wait budget = 0: archives are served only
        // when the cache is already fresh (the freshness probe resolves instantly
        // either way). `waitForArchives` opts into the bounded 45s wait — the
        // pre-#3255 behavior — for callers who need archives in THIS response.
        // Either way the response carries a deterministic tier3 status instead
        // of the old "Retry shortly" advice with nothing to retry against.
        let tier3Info: {
            status: 'ready' | 'loading' | 'failed' | 'deferred';
            cache_age_ms: number | null;
            /** Which store actually served the cross-machine coverage this response relies on. */
            source?: 'gdrive' | 'pg';
            /** GDrive archive tier state BEFORE the PG overlay — kept when source='pg' so the G: diagnosis (loading vs failed) is not erased (ms#1549 review pt 3). #4151 S3 adds 'deferred': on a PG-first seat the load is not started, so 'failed' ("archives unreachable") would be a lie. */
            archive_status?: 'loading' | 'failed' | 'deferred';
        } | undefined;
        // #4151 S3 — set when the archive read was a PEEK (PG-first seat, no explicit
        // `waitForArchives`): the load is not started here, and the kick-off is
        // deferred to just after the PG tier, so it only happens when G: is still the
        // only cross-machine source.
        let archivePeekOnly = false;
        // #4151 S3 (B1) — le statut du tier G: n'est PAS decide dans ce bloc : le
        // kick-off demarre plus bas (apres les filtres), donc un statut rendu ici
        // dirait « load not started » pendant que la MEME requete le demarre.
        // La resolution se fait apres le kick-off, une fois l'etat reel connu.
        let archiveStatusPending = false;
        let archiveScsInstance: SkeletonCacheService | null = null;
        let tier3CacheAgeMs: number | null = null;
        // Le tier G: a-t-il SERVI cette réponse (cache déjà chaud) ? Un cache
        // chaud n'a besoin d'aucun warm-up.
        let archiveTierReady = false;
        const ARCHIVE_READY_BUDGET_MS = 45000;
        if (args.includeArchives) {
            let tier3Status: 'ready' | 'loading' | 'failed' | 'deferred' = 'failed';
            let cacheAgeMs: number | null = null;
            try {
                const scsInstance = SkeletonCacheService.getInstance();
                archiveScsInstance = scsInstance;
                const waitBudgetMs = args.waitForArchives ? ARCHIVE_READY_BUDGET_MS : 0;
                // #4151 S3 — PG-first seats no longer preload G: as a side effect.
                // `awaitFreshnessWithBudget(0)` is not a probe: it races
                // `ensureFreshCache()` against a 0 ms timer, so the ~11k-archive GDrive
                // scan STARTED on every `includeArchives:true` call even with a zero
                // budget — per host, for a tier the PG conversation tier (S1) already
                // supersedes. Here G: is peeked and never triggered; an explicit
                // `waitForArchives:true` remains the documented way to force the load.
                const archivePeek = getConversationListPgReader() !== null && !args.waitForArchives;
                archivePeekOnly = archivePeek;
                const archiveReady = archivePeek
                    ? scsInstance.isCacheFreshWithoutLoad()
                    : await scsInstance.awaitFreshnessWithBudget(waitBudgetMs);
                cacheAgeMs = scsInstance.getCacheAgeMs();
                if (archiveReady) {
                    tier3Status = 'ready';
                    archiveTierReady = true;
                    // #3661 (stubs) : le cold load pose un stub metadata pour TOUT
                    // l'index (toutes machines) — plus d'hydratation prealable par
                    // machine ici. Les corps se chargent au cas par cas via
                    // ensureConversationHydrated / lecture bornee contentPattern.
                    // #1747 E — lecture IMMEDIATE (pas de getCache(), qui attendrait
                    // la fin du load complet) : on n'arrive ici qu'après un probe
                    // awaitFreshnessWithBudget réussi (cache frais OU semé depuis
                    // le snapshot local pendant que le scan GDrive rattrape).
                    const scsCache = scsInstance.getCacheImmediate();
                    const archiveSkeletons: StoredConversation[] = [];

                    for (const [taskId, skeleton] of scsCache.entries()) {
                        const dataSource = (skeleton as any).metadata?.dataSource;
                        // roo-extensions#5856 — a stub is appended even when the
                        // cache or the disk scan already holds its id: the
                        // per-id arbitration right after this block decides
                        // which copy is served.
                        if (dataSource !== 'gdrive-archive') {
                            continue;
                        }
                        // #1747 follow-up — Tier 3 must honor `source` like Tiers 1/2
                        // (same derivation as the row builder's summary.source):
                        // claude-* archives were served as noise on source=roo and
                        // vice-versa, breaking SDDD sweeps that ask for isolation.
                        if (isClaudeTaskId(taskId) ? !includeClaude : !includeRoo) {
                            continue;
                        }
                        archiveSkeletons.push(skeleton);
                    }

                    if (archiveSkeletons.length > 0) {
                        console.log(`[list_conversations] Loaded ${archiveSkeletons.length} archived tasks from SkeletonCacheService Tier 3`);
                    }
                    allSkeletons = allSkeletons.concat(archiveSkeletons);
                } else {
                    // #4151 S3 (B1) — le statut n'est PAS fige ici : la resolution
                    // (ready / loading / deferred / failed) se fait PLUS BAS, apres
                    // le kick-off, pour que l'etat annonce soit l'etat REEL de la
                    // fin de la requete. Un statut decide ici dirait « load not
                    // started » alors que la MEME requete le demarre.
                    archiveStatusPending = true;
                }
            } catch (archiveError) {
                tier3Status = 'failed';
                archiveNotice = `tier3_status=failed: ${archiveError instanceof Error ? archiveError.message : archiveError} (showing local results only)`;
                console.warn('⚠️ list_conversations: Archive tier read failed (continuing without archives):', archiveError instanceof Error ? archiveError.message : archiveError);
            }
            tier3CacheAgeMs = cacheAgeMs;
            tier3Info = {
                status: tier3Status,
                cache_age_ms: cacheAgeMs,
                // The G: archive scan IS the source when it is the one that served
                // — 'gdrive' was declared but never emitted before (ms#1549 review).
                ...(tier3Status === 'ready' ? { source: 'gdrive' as const } : {}),
            };
        }

        // roo-extensions#5856 — one row per id over the tiers just merged
        // (shared cache, Claude disk scan, Tier 3 archive stubs): the row with
        // the most recent `lastActivity` wins. Before, the tier order alone
        // decided (the cache's copy over a fresher scan or stub, a stub over a
        // fresher scan), so a session that had moved on since the cache loaded
        // it was served, and sorted, at its old rank. It runs before the
        // filters and the counts below, which therefore see distinct ids. The
        // unseated rows are kept for the content filter alone (review P1).
        const deduped = keepMostRecentPerTaskId(allSkeletons);
        allSkeletons = deduped.kept;
        const displacedByTaskId = deduped.displacedByTaskId;

        // Tier PG (unified store) — opt-in behind UNIFIED_STORE_CONVERSATION_READ_PG.
        //
        // ADDITIVE, like Tier 3: it contributes only taskIds no earlier tier
        // produced, and every filter below (workspace, dates, machineId,
        // pendingSubtaskOnly, contentPattern) applies to its rows unchanged.
        // `source` is the exception that rides the query itself (#5830): no
        // filter below re-derives it, so it must be bound in the SQL WHERE.
        // With the gate off, `getConversationListPgReader()` returns null and this
        // block is a single env-var read — the previous behavior, exactly.
        //
        // Why it exists (measured 2026-09-07, same question, machine po-2025):
        // Tier 3 answers cross-machine in 430 rows / 32.1 s; PG answers it in
        // 1,114 rows / 14.0 ms server-side. It is coverage + latency, NOT a fix
        // for a broken filter — the machineId filter works.
        let pgTierInfo: {
            status: 'ready' | 'failed';
            rows_read: number;
            contributed: number;
            truncated: boolean;
            duration_ms: number;
            epoch1970_filtered?: number;
            error?: string;
        } | undefined;
        // #4151 S1 (review pt 1): contribution asserted AFTER the filters — the
        // taskIds the PG tier contributed are captured here, before they run.
        const pgTaskIds = new Set<string>();
        if (getConversationListPgReader()) {
            // Dedup against EVERY tier already loaded (Roo cache + Claude + archives),
            // not just conversationCache: a local skeleton always wins over its PG row,
            // which carries no sequence.
            const alreadyPresent = new Set(allSkeletons.map(s => s.taskId));
            // #2428 levier (a) — la fenetre descend dans le WHERE SQL. Avant,
            // le tier lisait les 5 000 conversations les plus recentes PUIS le
            // filtre de dates s'appliquait en memoire (unified-header-pipeline,
            // plus bas) : toute fenetre plus ancienne que la 5 000e ligne
            // rendait 0 alors que le store portait les lignes (11 081 sur
            // 16 081 inatteignables, mesure 23/10). Les bornes viennent du
            // helper partage, donc le SQL et le filtre JS coupent au meme
            // instant (fin de journee incluse pour un `endDate` YYYY-MM-DD).
            const { start: pgStartDate, end: pgEndDate } = resolveDateRangeBounds(
                args.startDate,
                args.endDate,
            );
            const pgStart = Date.now();
            const pgResult = await loadPgConversationTier(
                {
                    ...(args.machineId && args.machineId.trim().length > 0
                        ? { machineId: args.machineId.trim() }
                        : {}),
                    ...(pgStartDate ? { startDate: pgStartDate } : {}),
                    ...(pgEndDate ? { endDate: pgEndDate } : {}),
                    ...(pgHarnessAllowList ? { harness: pgHarnessAllowList } : {}),
                },
                alreadyPresent,
            );
            const pgDuration = Date.now() - pgStart;
            // rx#6061 — a local skeleton read through a window announces a floor
            // (2 162 for 46 099 stored rows); the PG row it won against carries
            // the session's size. Only a partial read takes it: a complete one
            // keeps its own count.
            if (pgResult.headerCounts && pgResult.headerCounts.length > 0) {
                const storedCounts = new Map(pgResult.headerCounts.map(count => [count.taskId, count.msgCount]));
                allSkeletons = allSkeletons.map(skeleton => {
                    const stored = storedCounts.get(skeleton.taskId);
                    return stored === undefined ? skeleton : withStoredMessageCount(skeleton, stored);
                });
            }
            for (const s of pgResult.skeletons) pgTaskIds.add(s.taskId);
            if (pgResult.skeletons.length > 0) {
                allSkeletons = allSkeletons.concat(pgResult.skeletons);
                console.log(`[list_conversations] PG tier contributed ${pgResult.skeletons.length} conversations (${pgResult.rows_read} rows read, ${pgDuration}ms)`);
            }
            pgTierInfo = {
                status: pgResult.status,
                rows_read: pgResult.rows_read,
                contributed: pgResult.skeletons.length,
                truncated: pgResult.truncated,
                duration_ms: pgDuration,
                ...(pgResult.epoch1970_filtered > 0 ? { epoch1970_filtered: pgResult.epoch1970_filtered } : {}),
                ...(pgResult.error ? { error: pgResult.error } : {}),
            };
        }

        // #5234 — Synthetic condensation summaries (`_cond-*`, dashboard fallback
        // truncation) are not conversations: they are left out of every listing
        // — including `source: 'all'`, whose "Zoo vs Claude" reading they skewed
        // (7 rows of 100 on two seats) — and come back only behind the explicit
        // `source: 'condensation'`. Applied before the header filters so it covers
        // every tier: local cache, Claude scan, Tier 3 archives and PG.
        // #5234 review: the filter runs before `total_count`, so the count left
        // out is surfaced (only when above zero) — a caller counting conversations
        // otherwise gets a smaller total with no sign of it.
        const condensationRowsOmitted = includeCondensation
            ? 0
            : allSkeletons.filter(skeleton => isCondensationSummaryTask(skeleton.taskId)).length;
        allSkeletons = allSkeletons.filter(skeleton =>
            isCondensationSummaryTask(skeleton.taskId) === includeCondensation
        );

        // #4151 S3 — the deferred G: kick-off moved BELOW the filters (review N3):
        // the decision needs to know whether the PG tier ACTUALLY served THIS
        // request (post-filter count), not whether it contributed rows that the
        // filters then removed. A scoped query whose PG rows all fail the filters
        // would otherwise get neither cross-machine rows nor a warm-up, leaving
        // G:-only matches unreachable while the status only said "deferred".

        // #4151 S1 — l'overlay honnête est appliqué APRÈS les filtres (review
        // pts 1-2) : voir le bloc dédié sous le filtre contentPattern.

        // #1394 (Phase 4 #1360) — Filtres de niveau header + tri via la projection
        // UnifiedTask. Parité comportementale avec l'implémentation legacy assertée
        // par le test A/B unified-header-pipeline.test.ts (workspace, fenêtre
        // temporelle, machineId, tri lastActivity/messageCount/totalSize).
        // Les filtres pendingSubtaskOnly et contentPattern restent sur le squelette
        // (dépendants sequence/IO) et s'appliquent après, comme avant.
        const unifiedResult = applyUnifiedHeaderFiltersAndSort(allSkeletons, {
            workspace: args.workspace,
            workspacePathMatch: workspaceMatchStrategy,
            startDate: args.startDate,
            endDate: args.endDate,
            machineId: args.machineId,
            sortBy: args.sortBy,
            sortOrder: args.sortOrder,
        });
        allSkeletons = unifiedResult.skeletons;
        let workspaceFilteredCount = unifiedResult.workspaceFilteredCount;

        // #1244 Couche 2.1 / #3661 review pt 5 — machineId inconnu : une machine
        // absente de l'index Tier 3 rend une liste vide LEGITIME, mais "0 resultat"
        // se lirait comme un corpus vide. Le signal porte la distinction.
        let machineFilterNotice: string | undefined;
        if (args.machineId && args.machineId.trim().length > 0 && allSkeletons.length === 0 && args.includeArchives) {
            try {
                const scsInstance = SkeletonCacheService.getInstance();
                // #4151 S3 (B2) — la revendication « machineId inconnu » n'est
                // autorisee que si l'index Tier 3 a REELLEMENT ete peuple. Sur un
                // siege PG-first qui ne charge jamais G:, l'index est vide et la
                // revendication serait permanente et fausse (avant #4151, le load G:
                // repeuplait l'index et la notice se corrigeait d'elle-meme).
                if (!scsInstance.isTier3IndexLoaded()) {
                    console.warn(
                        `[list_conversations] machineId "${args.machineId.trim()}" : no Tier 3 archive index loaded on this seat ` +
                        `— the "unknown machine" claim is withheld (an empty index proves nothing).`
                    );
                } else {
                    const known = scsInstance.tier3KnowsMachine(args.machineId.trim());
                    if (!known) {
                        machineFilterNotice =
                            `machineId "${args.machineId.trim()}" inconnu des archives Tier 3 — ` +
                            `frappe, ou machine absente du corpus archive (le filtre rend une liste vide).`;
                        console.warn(`[list_conversations] ${machineFilterNotice}`);
                    }
                }
            } catch {
                // best effort — le signal est un enrichissement, pas un contrat
            }
        }

        // Filtre : Tâches en attente de sous-tâche
        if (args.pendingSubtaskOnly === true) {
            const beforeCount = allSkeletons.length;
            
            const pendingTasks: StoredConversation[] = [];
            for (const skeleton of allSkeletons) {
                try {
                    const hasPending = await hasPendingSubtask(skeleton.taskId);
                    if (hasPending) {
                        pendingTasks.push(skeleton);
                    }
                } catch (error) {
                    console.warn(`[FILTER] Error checking pending subtask for ${skeleton.taskId}:`, error);
                }
            }

            allSkeletons = pendingTasks;
        }

        // Filtre : Recherche de contenu
        // #1244 Couche 2.4 — On passe le skeleton entier pour permettre la recherche
        // memoire sur les Tier 2/3 (sequence deja chargee) sans I/O disque inutile.
        if (args.contentPattern && args.contentPattern.trim().length > 0) {
            const matchingTasks: StoredConversation[] = [];
            for (const skeleton of allSkeletons) {
                try {
                    let match = await matchesContentPattern(skeleton, args.contentPattern);
                    if (!match) {
                        // roo-extensions#5856 review P1 — the row kept for its date
                        // can carry fewer messages than the row it unseated (the
                        // Claude disk scan injects only the first and last
                        // messages). The content filter still reads the unseated
                        // rows of that id; the kept row is what is served (its
                        // date, its preview and its rank stay its own).
                        for (const displaced of displacedByTaskId.get(skeleton.taskId) ?? []) {
                            match = await matchesContentPattern(displaced, args.contentPattern);
                            if (match) break;
                        }
                    }
                    if (match) {
                        // #4104 — le contexte du match voyage avec le skeleton
                        // jusqu'au nœud : la réponse devient auto-évidente.
                        (skeleton as any)._contentMatch = match;
                        matchingTasks.push(skeleton);
                    }
                } catch (error) {
                    console.warn(`[FILTER] Error checking content pattern for ${skeleton.taskId}:`, error);
                }
            }

            allSkeletons = matchingTasks;
        }

        // #4151 S1 — la couverture PG REELLEMENT servie par cette requete,
        // comptee APRES les filtres (les lignes PG que les filtres retirent ne
        // sont pas une couverture servie).
        const pgServedCount = pgTierInfo?.status === 'ready'
            ? allSkeletons.filter(s => pgTaskIds.has(s.taskId)).length
            : 0;

        // #4151 S3 — deferred G: kick-off. On a PG-first seat the freshness probe
        // above only PEEKS, so the ~11k-archive load is no longer a side effect of
        // asking for archives. It is started HERE — after the filters, so the
        // decision is made on the coverage actually served (review N3) — and only
        // when the PG tier served NOTHING for this request: G: is then the sole
        // cross-machine source, which is exactly the case the historical warm-up
        // existed for. Fire-and-forget (the caller does not wait), dedups through
        // the service's own loadPromise.
        if (archivePeekOnly && pgServedCount === 0 && !archiveTierReady) {
            SkeletonCacheService.getInstance().triggerBackgroundRefresh();
        }

        // #4151 S3 (B1) — le statut du tier G: est resolu ICI, apres le
        // kick-off : l'etat annonce est donc l'etat REEL de la fin de la
        // requete (le kick-off ci-dessus peut demarrer le load dans cette meme
        // requete — dire « load not started » serait faux).
        if (archiveStatusPending && archiveScsInstance) {
            const scs = archiveScsInstance;
            const loadInProgress = scs.isLoadInProgress();
            const warmupError = scs.getLastBackgroundRefreshError();
            let tier3Status: 'ready' | 'loading' | 'failed' | 'deferred';
            if (warmupError) {
                // N1 — « tente et en echec » ne se confond plus avec « jamais tente ».
                tier3Status = 'failed';
                archiveNotice =
                    `tier3_status=failed: the background GDrive archive warm-up started by this request failed (${warmupError}); ` +
                    `no archive load is running and the cache is not fresh. showing local results only. ` +
                    `waitForArchives=true retries a full load within its budget.`;
            } else if (loadInProgress) {
                tier3Status = 'loading';
                archiveNotice =
                    `tier3_status=loading: GDrive archive cache still warming in background (started by this request, not awaited); ` +
                    `showing local results only. Deterministic options: waitForArchives=true blocks until ready (budget ${ARCHIVE_READY_BUDGET_MS}ms).`;
            } else if (archivePeekOnly && scs.hasLoadAttempted()) {
                // N1 — « warm-up tenté et le cache n'est toujours pas frais » ≠
                // « jamais tenté ». Le service avale l'erreur interne du load
                // (loadSkeletonsFromDisk resolve même en cas d'échec) : le
                // discriminant est la TENTATIVE, pas l'exception.
                tier3Status = 'failed';
                archiveNotice =
                    `tier3_status=failed: a GDrive archive warm-up was attempted earlier and the cache is still not fresh ` +
                    `(no archive load running, corpus unreachable or empty); showing local results only. ` +
                    `waitForArchives=true retries a full load within its budget.`;
            } else if (archivePeekOnly) {
                tier3Status = 'deferred';
                archiveNotice =
                    `tier3_status=deferred: the GDrive archive tier was not awaited in this response and no archive load is running ` +
                    `(PG-first seat: no preload side effect; the PG conversation tier answered this request). ` +
                    `Archives are served from G: only when already warm. ` +
                    `Deterministic options: waitForArchives=true starts the load within the ${ARCHIVE_READY_BUDGET_MS}ms budget.`;
            } else {
                tier3Status = 'failed';
                archiveNotice =
                    `tier3_status=failed: no archive load in progress and cache not fresh (empty cache or archives unreachable); ` +
                    `showing local results only. waitForArchives=true retries a full load within its budget.`;
            }
            console.warn(`[list_conversations] ${archiveNotice}`);
            tier3Info = {
                status: tier3Status,
                cache_age_ms: tier3CacheAgeMs,
            };
        }

        // #4151 S1 — statut honnête, calculé sur ce qui SURVIT aux filtres
        // (review pts 1-3). Le warm-up G: ne convergera jamais à servir la
        // couverture cross-machine sur un siège PG (mesuré 27/10 : G: 32,1 s
        // vs PG 14 ms) ; la réponse doit le dire — sans effacer le diagnostic
        // G: (loading vs failed) ni annoncer une couverture que les filtres
        // viennent de vider.
        if (args.includeArchives && tier3Info && tier3Info.status !== 'ready') {
            const pgTierReady = pgTierInfo !== undefined && pgTierInfo.status === 'ready';
            const pgTruncated = pgTierInfo?.truncated ?? false;
            // Review pt 2 : sur une requête SCOPÉE (machineId/workspace/
            // contentPattern), personne n'a demandé la couverture flotte —
            // la phrase « flotte partielle » n'y décrit pas la réponse.
            const scopedQuery = Boolean(
                (args.machineId && args.machineId.trim().length > 0) ||
                (args.workspace && args.workspace.trim().length > 0) ||
                (args.contentPattern && args.contentPattern.trim().length > 0)
            );
            if (pgTierReady && pgServedCount > 0) {
                // Review pt 3 : le statut G: d'origine (loading|failed) est
                // conservé dans archive_status, le DIAGNOSTIC G: survit en
                // suffixe — mais sa PRESCRIPTION (« re-call once ready », qui ne
                // converge jamais sur un siège PG) est amputée, c'était le cœur
                // du défaut initial.
                tier3Info = { ...tier3Info, status: 'ready', source: 'pg', archive_status: tier3Info.status };
                const gdriveDiagnosis = (archiveNotice ?? '')
                    .split(' Deterministic options:')[0]
                    .trim();
                archiveNotice =
                    `tier3_status=ready (source=pg; gdrive=${tier3Info.archive_status}): cross-machine coverage served by the PG conversation tier ` +
                    `(${pgServedCount} in this response${pgTierInfo!.contributed !== pgServedCount ? `, ${pgTierInfo!.contributed} before filters` : ''}` +
                    `${pgTruncated ? ', list capped — see pg_tier.truncated' : ''}); no GDrive warm-up required.` +
                    (gdriveDiagnosis ? ` gdrive: ${gdriveDiagnosis}` : '');
            } else if (pgTierReady && pgTierInfo!.contributed > 0) {
                // PG a contribué mais AUCUNE de ses lignes ne survit aux filtres
                // (review pt 1) : ne pas réclamer une couverture servie, ne pas
                // non plus crier « flotte partielle » — dire ce qui s'est passé.
                archiveNotice = `${archiveNotice ?? ''} PG tier ready (${pgTierInfo!.contributed} contributed before filters); none of its rows survive this query's filters.`;
            } else if (!scopedQuery && pgServedCount === 0) {
                // Aucune couverture cross-machine servie (G: loading/failed ET
                // aucune ligne PG dans la réponse), requête non scopée :
                // compter les machines sur les résultats FILTRÉS (review pt 2).
                const distinctMachines = new Set(
                    allSkeletons.map(s => s.metadata?.machineId).filter((m): m is string => typeof m === 'string' && m.length > 0)
                ).size;
                archiveNotice = `${archiveNotice ?? ''} Couverture cross-machine non servie : flotte partielle (${distinctMachines} machine${distinctMachines === 1 ? '' : 's'} dans les résultats, sources locales seules).`;
            }
        }

        // Tri — appliqué par applyUnifiedHeaderFiltersAndSort (#1394) sur la
        // projection UnifiedTask (mêmes clés, même comparateur, ordre stable
        // identique ; filtrer après tri préserve l'ordre).


        // Créer les SkeletonNode SANS la propriété sequence MAIS avec toutes les infos importantes
        const skeletonMap = new Map<string, SkeletonNode>(allSkeletons.map(s => {
            const sequence = (s as any).sequence;

            // Variables pour les informations à extraire
            let firstUserMessage: string | undefined = undefined;
            let lastUserMessage: string | undefined = undefined;
            let lastMessage: string | undefined = undefined;
            let lastMessageRole: 'user' | 'assistant' | undefined = undefined;
            let userMessageCount: number | undefined = undefined;
            let assistantMessageCount: number | undefined = undefined;
            let lastAction: string | undefined = undefined;
            let isCompleted = false;
            let completionMessage: string | undefined = undefined;

            // Extraire les informations de la sequence si elle existe (Roo tasks)
            if (sequence && Array.isArray(sequence) && sequence.length > 0) {
                // 1. Premier message utilisateur — #1177: strip XML, truncate at word boundary
                //    #1245 round 2: bump 300 → 900 chars for richer context
                const firstUserMsg = sequence.find((msg: any) => msg.role === 'user');
                if (firstUserMsg && firstUserMsg.content) {
                    const cleaned = stripXmlTags(firstUserMsg.content) || firstUserMsg.content;
                    firstUserMessage = truncateAtBoundary(cleaned, 900);
                }

                // 2. Dernier message utilisateur — #1245: bump 200 → 500 chars
                const userMessages = sequence.filter((msg: any) => msg.role === 'user');
                userMessageCount = userMessages.length;
                if (userMessages.length > 0) {
                    const lastUserMsg = userMessages[userMessages.length - 1];
                    if (lastUserMsg && lastUserMsg.content) {
                        const cleaned = stripXmlTags(lastUserMsg.content) || lastUserMsg.content;
                        lastUserMessage = truncateAtBoundary(cleaned, 500);
                    }
                }

                // 2b. #1245 round 2: dernier message de TOUT rôle (user OR assistant)
                //     Scan en arrière dans la sequence brute pour capturer le dernier message
                //     réel (souvent un assistant, qui porte la réponse/action finale).
                //     On garde lastMessageRole pour désambiguïser l'affichage.
                const assistantMessages = sequence.filter((msg: any) => msg.role === 'assistant');
                assistantMessageCount = assistantMessages.length;
                for (let i = sequence.length - 1; i >= 0; i--) {
                    const m = sequence[i];
                    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
                    // Extract text content (may be string or array of blocks)
                    let textContent: string | undefined;
                    if (typeof m.content === 'string') {
                        textContent = m.content;
                    } else if (Array.isArray(m.content)) {
                        // Find first text block
                        const textBlock = m.content.find((c: any) => c.type === 'text' && c.text);
                        if (textBlock) textContent = textBlock.text;
                    }
                    if (textContent) {
                        const cleaned = stripXmlTags(textContent) || textContent;
                        lastMessage = truncateAtBoundary(cleaned, 500);
                        lastMessageRole = m.role;
                        break;
                    }
                }

                // 3. Last action/tool used — #1177: extract from ActionMetadata or tool_use blocks
                // Check ActionMetadata items (type: 'tool') first, then assistant tool_use blocks
                const actionItems = sequence.filter((msg: any) => msg.type === 'tool' || msg.type === 'command');
                if (actionItems.length > 0) {
                    const lastAct = actionItems[actionItems.length - 1];
                    lastAction = lastAct.name || undefined;
                } else {
                    // Fallback: scan last 5 assistant messages for tool_use
                    const recentAssistant = sequence
                        .filter((msg: any) => msg.role === 'assistant')
                        .slice(-5)
                        .reverse();
                    for (const msg of recentAssistant) {
                        if (msg.content && Array.isArray(msg.content)) {
                            for (let i = msg.content.length - 1; i >= 0; i--) {
                                const c = msg.content[i];
                                if (c.type === 'tool_use' && c.name) {
                                    lastAction = c.name;
                                    break;
                                }
                            }
                            if (lastAction) break;
                        }
                    }
                }

                // 4. Détecter si la conversation est terminée (dernier message de type attempt_completion)
                const lastAssistantMessages = sequence
                    .filter((msg: any) => msg.role === 'assistant')
                    .slice(-3); // Prendre les 3 derniers messages assistant pour chercher attempt_completion

                for (const msg of lastAssistantMessages.reverse()) {
                    if (msg.content && Array.isArray(msg.content)) {
                        for (const content of msg.content) {
                            if (content.type === 'tool_use' && content.name === 'attempt_completion') {
                                isCompleted = true;
                                const result = content.input?.result;
                                if (result) {
                                    completionMessage = result.length > 200
                                        ? result.substring(0, 200) + '...'
                                        : result;
                                }
                                break;
                            }
                        }
                        if (isCompleted) break;
                    }
                }
            }

            // #666 + #1245 round 2: Fallback for Claude sessions — use pre-extracted JSONL metadata.
            // These dynamic fields are set by scanClaudeSessions on the skeleton.
            const claudeAny = s as any;
            // rx#6061 — the scan's sequence holds one to three previews: counting them
            // announced "2 user messages" for a session of thousands.
            if (claudeAny._claudePreviewSequence) {
                userMessageCount = undefined;
                assistantMessageCount = undefined;
            }
            if (!firstUserMessage && claudeAny._claudeFirstUserMessage) {
                firstUserMessage = claudeAny._claudeFirstUserMessage;
            }
            if (!lastUserMessage && claudeAny._claudeLastUserMessage) {
                lastUserMessage = claudeAny._claudeLastUserMessage;
            }
            if (!lastMessage && claudeAny._claudeLastMessage) {
                lastMessage = claudeAny._claudeLastMessage;
                if (claudeAny._claudeLastMessageRole) {
                    lastMessageRole = claudeAny._claudeLastMessageRole;
                }
            }
            if (userMessageCount === undefined && typeof claudeAny._claudeUserCount === 'number') {
                userMessageCount = claudeAny._claudeUserCount;
            }
            if (assistantMessageCount === undefined && typeof claudeAny._claudeAssistantCount === 'number') {
                assistantMessageCount = claudeAny._claudeAssistantCount;
            }

            // #3661: Fallback for Tier 3 archive stubs — preview pre-extracted by
            // archiveToStub() while the full archive was in memory (sequence: []).
            // Same contract as the _claude* fields above.
            if (!firstUserMessage && claudeAny._stubFirstUserMessage) {
                firstUserMessage = claudeAny._stubFirstUserMessage;
            }
            if (!lastUserMessage && claudeAny._stubLastUserMessage) {
                lastUserMessage = claudeAny._stubLastUserMessage;
            }
            if (!lastMessage && claudeAny._stubLastMessage) {
                lastMessage = claudeAny._stubLastMessage;
                if (claudeAny._stubLastMessageRole) {
                    lastMessageRole = claudeAny._stubLastMessageRole;
                }
            }
            if (userMessageCount === undefined && typeof claudeAny._stubUserCount === 'number') {
                userMessageCount = claudeAny._stubUserCount;
            }
            if (assistantMessageCount === undefined && typeof claudeAny._stubAssistantCount === 'number') {
                assistantMessageCount = claudeAny._stubAssistantCount;
            }

            // Last-resort fallback: promote metadata.title to firstUserMessage when no
            // USABLE pre-extracted preview exists — missing OR a bare placeholder
            // ("-", ≤1 char after trim; #3174: slash-command sessions render "-" until
            // the ai-title is exposed). Comes AFTER the _claude*/_stub* fields:
            // a pre-extracted first user message (900 chars) is strictly richer than
            // a title (~100 chars). Still covers Roo tasks loaded via quickAnalyze
            // (sequence: []) where title IS the first user message from the cache.
            const firstIsPlaceholder = !firstUserMessage || firstUserMessage.trim().length <= 1;
            if (firstIsPlaceholder && s.metadata.title) {
                firstUserMessage = s.metadata.title;
            }

            // Deduplicate: skip lastUserMessage if identical to firstUserMessage
            // (happens with Claude sessions where tail chunk finds same message as head)
            if (lastUserMessage && lastUserMessage === firstUserMessage) {
                lastUserMessage = undefined;
            }
            // Deduplicate: skip lastMessage if it just mirrors firstUserMessage (tiny task)
            if (lastMessage && lastMessage === firstUserMessage) {
                lastMessage = undefined;
                lastMessageRole = undefined;
            }

            // Créer explicitement un SkeletonNode avec SEULEMENT les propriétés nécessaires
            // pour éviter de copier des propriétés volumineuses ou des références circulaires
            return [s.taskId, {
                taskId: s.taskId,
                parentTaskId: s.parentTaskId,
                metadata: s.metadata,
                firstUserMessage,
                lastUserMessage,
                lastMessage,
                lastMessageRole,
                userMessageCount,
                assistantMessageCount,
                lastAction,
                isCompleted,
                completionMessage,
                // #4104 — contexte de match visible, uniquement quand contentPattern a filtré
                ...((s as any)._contentMatch ? { contentMatch: (s as any)._contentMatch } : {}),
                // NOTE: La synthèse sera détectée en Phase 2 (après création de skeletonMap)
                children: []
            }];
        }));

        const forest: SkeletonNode[] = [];

        skeletonMap.forEach(node => {
            if (node.parentTaskId && skeletonMap.has(node.parentTaskId)) {
                skeletonMap.get(node.parentTaskId)!.children.push(node);
            } else {
                forest.push(node);
            }
        });

        // --- Pagination ---
        // #1245 round 2: clamp per_page to [10, 100].
        //   - floor 10: user explicit ("pas moins de 10 éléments par page, des pages de 5 ça n'a jamais été utile")
        //   - cap 100: an agent may deliberately want a large page (it will be redirected to a file
        //     above ~50KB — that's fine as an opt-in, just not the default behaviour).
        //   - default 10: keeps the default output comfortably under 50KB so Claude Code displays
        //     content inline; agents can pass per_page=50/100 when they want everything in a file.
        // #1410 fix: `limit` (from conversation_browser) is a hard cap on total results, NOT a page size.
        //   When only `limit` is provided (no `per_page`), it acts as both page size and total cap.
        //   The floor of 10 does NOT apply to `limit` — the caller explicitly asked for fewer.
        const hasExplicitPerPage = args.per_page !== undefined && args.per_page !== null;
        const hasLimit = args.limit !== undefined && args.limit !== null;
        // #4002 — runtime guard: the schema layer is bypassable, and a NaN per_page
        // passed Math.max(NaN, 10) = NaN → totalPages NaN → silent empty list, the
        // exact #4002 symptom. Integers 1-9 stay legal here: the #1245 floor below
        // still raises them to 10 silently (user-approved behaviour, unchanged).
        if (hasExplicitPerPage) {
            const perPageCheck = sanitizeInt('per_page', args.per_page, { min: 1, max: 100 });
            if (!perPageCheck.ok) {
                return { isError: true, content: [{ type: 'text', text: `list_conversations: ${perPageCheck.error}` }] };
            }
        }
        const rawPerPage = (hasExplicitPerPage ? args.per_page : (args.limit || 10)) as number;
        const perPage = hasExplicitPerPage
            ? Math.min(Math.max(rawPerPage, 10), 100)
            : Math.min(rawPerPage, 100);
        const page = Math.max(args.page || 1, 1);
        // #3005: total_count must reflect the real corpus size after filters,
        // NOT be capped by `limit`. Previously, when `limit` was provided,
        // total_count was capped to limit and has_next was always false —
        // making pagination impossible and corpus size reporting incorrect.
        const totalCount = forest.length;
        const totalPages = Math.ceil(totalCount / perPage);
        const startIdx = (page - 1) * perPage;
        const maxItems = hasLimit ? Math.min(args.limit!, perPage) : perPage;
        const paginatedForest = forest.slice(startIdx, startIdx + maxItems);

        // Phase 2: Détecter les synthèses UNIQUEMENT pour les nœuds de la page courante
        // #834: Moved AFTER pagination — was running on ALL 3000+ skeletons before,
        // causing O(N) file I/O even though only ~20 items are displayed
        const synthesisDetectionPromises: Promise<void>[] = [];
        for (const node of paginatedForest) {
            const skeleton = allSkeletons.find(s => s.taskId === node.taskId);
            if (skeleton) {
                synthesisDetectionPromises.push(
                    detectSynthesis(skeleton).then(synthesis => {
                        node.synthesis = synthesis;
                    }).catch(error => {
                        console.warn(`[list_conversations] Synthesis detection failed for ${skeleton.taskId}:`, error);
                        node.synthesis = { available: false };
                    })
                );
            }
            // Also detect synthesis for displayed children (up to MAX_CHILDREN_SHOWN)
            const displayedChildren = node.children.slice(0, MAX_CHILDREN_SHOWN);
            for (const child of displayedChildren) {
                const childSkeleton = allSkeletons.find(s => s.taskId === child.taskId);
                if (childSkeleton) {
                    synthesisDetectionPromises.push(
                        detectSynthesis(childSkeleton).then(synthesis => {
                            child.synthesis = synthesis;
                        }).catch(() => {
                            child.synthesis = { available: false };
                        })
                    );
                }
            }
        }
        await Promise.all(synthesisDetectionPromises);

        // Convertir en objets compacts — omit falsy fields, cap children
        const summaries = paginatedForest.map(node => toConversationSummary(node));


        const result = JSON.stringify({
            conversations: summaries,
            pagination: {
                page,
                per_page: perPage,
                total_count: totalCount,
                total_pages: totalPages,
                has_next: page < totalPages,
            },
            ...(tier3Info ? { tier3: tier3Info } : {}),
            ...(pgTierInfo ? { pg_tier: pgTierInfo } : {}),
            ...(claudeScanInfo ? { claude_scan: claudeScanInfo } : {}),
            ...(condensationRowsOmitted > 0 ? { condensation_rows_omitted: condensationRowsOmitted } : {}),
            ...(archiveNotice ? { notice: archiveNotice } : {}),
            ...(machineFilterNotice ? { machine_filter_notice: machineFilterNotice } : {}),
        }, null, 2);


        return { content: [{ type: 'text', text: result }] };
    }
};

/**
 * Détecte si une tâche a une sous-tâche en attente de completion
 */
async function hasPendingSubtask(taskId: string): Promise<boolean> {
    try {
        const apiMessages = await loadApiMessages(taskId);
        return detectPendingSubtaskInMessages(apiMessages);
    } catch (error) {
        console.warn(`[hasPendingSubtask] Error for task ${taskId}:`, error);
        return false;
    }
}

/**
 * Vérifie si les messages d'une tâche contiennent un motif de texte.
 *
 * #1244 Couche 2.4 — Multi-source contentPattern :
 *  - Tier 2 (Claude) : la sequence est deja en memoire (full skeleton dans le
 *    cache). On cherche directement dedans, sans I/O disque.
 *  - Tier 3 (Archive, #3661 stubs) : si le corps est hydrate, recherche
 *    memoire ; sinon lecture BORNEE de l'archive via `metadata.archiveFilePath`
 *    (match puis jette le corps — aucun retained state). Une recherche par
 *    contenu sur les archives ne rend JAMAIS un faux negatif silencieux.
 *  - Tier 1 (Roo local) : lecture de `api_conversation_history.json` depuis le disque
 *    via `loadApiMessages()`. Comportement historique.
 *
 * Avant le fix, seules les taches Roo avec api_conversation_history sur disque etaient
 * traversees — les sessions Claude et les archives cross-machine etaient invisibles.
 *
 * #4104 — la fonction retourne désormais le CONTEXTE du match ({field, snippet})
 * plutôt qu'un booléen nu : le filtre matche profond (contrat #1244 inchangé),
 * mais un match en milieu de conversation est invisible dans les previews
 * 900/500 chars du SkeletonNode — le consommateur ne pouvait distinguer
 * « filtre appliqué » de « filtre ignoré » (banc #2609 : 10/10 hors motif).
 * L'extrait est fenêtré autour de la PREMIÈRE occurrence et contient donc
 * toujours le motif.
 */
interface ContentMatch {
    /** Where the pattern was found: title | truncatedInstruction | sequence | archive | history */
    field: string;
    /** Window around the first occurrence — always contains the pattern. */
    snippet: string;
}

/** #4104 — fenêtre autour de la première occurrence, budget borné. */
function excerptAround(haystack: string, needleLower: string, field: string, budget = 120): ContentMatch {
    const idx = haystack.toLowerCase().indexOf(needleLower);
    if (idx < 0) return { field, snippet: haystack.slice(0, budget) }; // défensif — jamais atteint sur un match
    const start = Math.max(0, idx - 40);
    const end = Math.min(haystack.length, idx + budget);
    const prefix = start > 0 ? '…' : '';
    const suffix = end < haystack.length ? '…' : '';
    return { field, snippet: prefix + haystack.slice(start, end) + suffix };
}

async function matchesContentPattern(skeleton: StoredConversation, pattern: string): Promise<ContentMatch | null> {
    const normalizedPattern = pattern.toLowerCase().trim();
    if (normalizedPattern.length === 0) return { field: 'none', snippet: '' };

    // 0. Fast path — check cached fields first (no I/O)
    // #251: Avoids disk reads for the majority of cases where the pattern
    // matches in the title or truncated instruction.
    const cachedFields: Array<[string | undefined, string]> = [
        [skeleton.metadata?.title, 'title'],
        [skeleton.truncatedInstruction, 'truncatedInstruction'],
    ];
    for (const [field, name] of cachedFields) {
        if (field && field.toLowerCase().includes(normalizedPattern)) {
            return excerptAround(field, normalizedPattern, name);
        }
    }

    // 1. Sequence deja chargee (Tier 2 Claude / Tier 3 Archive hydratee) — recherche memoire
    const sequence = (skeleton as any).sequence;
    if (Array.isArray(sequence) && sequence.length > 0) {
        for (const msg of sequence) {
            if (!msg || msg.role === undefined) continue;
            const raw = typeof msg.content === 'string' ? msg.content : '';
            if (raw.toLowerCase().includes(normalizedPattern)) {
                return excerptAround(raw, normalizedPattern, 'sequence');
            }
        }
        return null;
    }

    // 1b. #3661 — Tier 3 STUB (corps non hydrate) : lecture disque bornee.
    //     On lit l'archive, on matche, on jette le corps — le stub ne mutate pas,
    //     la recherche ne consomme ni cap ni memoire residente.
    if (skeleton.metadata?.dataSource === 'gdrive-archive' && skeleton.metadata?.archiveFilePath) {
        try {
            const { TaskArchiver } = await import('../../services/task-archiver/index.js');
            const archive = await TaskArchiver.readArchivedTaskFromPath(skeleton.metadata.archiveFilePath);
            if (!archive) return null;
            for (const msg of (archive.messages || [])) {
                const raw = typeof msg?.content === 'string' ? msg.content : '';
                if (raw.toLowerCase().includes(normalizedPattern)) {
                    return excerptAround(raw, normalizedPattern, 'archive');
                }
            }
            return null;
        } catch (error) {
            console.warn(`[matchesContentPattern] Error reading archive ${skeleton.taskId}:`, error);
            return null;
        }
    }

    // 2. Tier 1 (Roo local) — lire api_conversation_history depuis le disque
    //    #251: Only reached if cached fields didn't match — dramatically reduces I/O
    if (!skeleton.taskId.startsWith('claude-')) {
        try {
            const apiMessages = await loadApiMessages(skeleton.taskId);
            for (const msg of apiMessages) {
                const textContent = extractTextFromMessage(msg).toLowerCase();
                if (textContent.includes(normalizedPattern)) {
                    return excerptAround(textContent, normalizedPattern, 'history');
                }
            }
            return null;
        } catch (error) {
            console.warn(`[matchesContentPattern] Error reading Roo task ${skeleton.taskId}:`, error);
            return null;
        }
    }

    // 3. Claude session without cached sequence — pas de fallback fiable
    return null;
}

/**
 * Charge les messages API d'une tâche
 */
async function loadApiMessages(taskId: string): Promise<ApiMessage[]> {
    const locations = await RooStorageDetector.detectStorageLocations();
    const parseErrors: string[] = [];

    for (const loc of locations) {
        const apiHistoryPath = path.join(loc, 'tasks', taskId, 'api_conversation_history.json');
        try {
            let content = await fs.readFile(apiHistoryPath, 'utf-8');
            if (content.charCodeAt(0) === 0xFEFF) {
                content = content.slice(1);
            }
            const data = JSON.parse(content);
            return Array.isArray(data) ? data : (data.messages || []);
        } catch {
            parseErrors.push(apiHistoryPath);
        }
    }

    throw new Error(`Task '${taskId}' api_conversation_history not found in any storage location. Tried: ${parseErrors.join(', ')}`);
}

/**
 * Extrait le texte d'un message API (gère les différents formats)
 */
function extractTextFromMessage(message: ApiMessage): string {
    // Gestion du champ text (format UI)
    if (message.text) {
        return message.text;
    }
    
    // Gestion du champ say (format UI alternatif)
    if (message.say) {
        return message.say;
    }
    
    // Gestion du content (format API standard)
    if (typeof message.content === 'string') {
        return message.content;
    }
    
    if (Array.isArray(message.content)) {
        return message.content
            .filter(c => c.type === 'text' && c.text)
            .map(c => c.text)
            .join(' ');
    }
    
    return '';
}

/**
 * Lightweight metadata extraction from a Claude Code JSONL session file.
 * Reads first 16KB + last 16KB to find first/last user messages and approximate count.
 * Much faster than full parsing — O(1) I/O per file regardless of size.
 */
interface ClaudeSessionMeta {
    firstUserMessage?: string;
    lastUserMessage?: string;
    /** Last message of ANY role (user or assistant) — final state of the conversation. */
    lastMessage?: string;
    lastMessageRole?: 'user' | 'assistant';
    messageCount: number;
    /** Sampled counts from head+tail chunks (under-counts for big files, exact for small ones). */
    sampledUserCount?: number;
    sampledAssistantCount?: number;
    sampledCountsAreExact?: boolean;
}

async function extractClaudeSessionMeta(filePath: string, fileSize: number): Promise<ClaudeSessionMeta> {
    // #1245 round 2: bump 16KB → 48KB so we capture enough first-message content
    // and more accurate counts. 48KB * 2 = 96KB max I/O per file, acceptable for list.
    const CHUNK = 49152; // 48KB
    const result: ClaudeSessionMeta = { messageCount: 0 };
    let handle: import('fs/promises').FileHandle | undefined;

    try {
        handle = await fs.open(filePath, 'r');

        // --- Read first chunk for first user message + cwd ---
        const headBuf = Buffer.alloc(Math.min(CHUNK, fileSize));
        const { bytesRead: headRead } = await handle.read(headBuf, 0, headBuf.length, 0);
        const headText = headBuf.toString('utf-8', 0, headRead);
        const headLines = headText.split('\n').filter(l => l.trim());

        let lineCount = 0;
        let sampledUser = 0;
        let sampledAssistant = 0;
        for (const line of headLines) {
            lineCount++;
            try {
                const entry = JSON.parse(line);
                if (entry.type === 'user') sampledUser++;
                else if (entry.type === 'assistant') sampledAssistant++;
                // Claude Code JSONL format: type="user" with message.content (string or array)
                if (!result.firstUserMessage && entry.type === 'user' && entry.message) {
                    const text = extractClaudeMessageText(entry.message.content);
                    if (text && text.length > 0) {
                        result.firstUserMessage = truncateAtBoundary(text, 900);
                    }
                }
            } catch { /* skip malformed lines */ }
        }

        // --- Read last chunk for last user message + last message (any role) ---
        const fileFullyRead = fileSize <= CHUNK;
        if (fileSize > CHUNK) {
            const tailOffset = Math.max(0, fileSize - CHUNK);
            const tailBuf = Buffer.alloc(Math.min(CHUNK, fileSize - tailOffset));
            const { bytesRead: tailRead } = await handle.read(tailBuf, 0, tailBuf.length, tailOffset);
            const tailText = tailBuf.toString('utf-8', 0, tailRead);
            const tailLines = tailText.split('\n').filter(l => l.trim());
            lineCount += tailLines.length;

            // Also accumulate per-role counts from the tail (still sampled — may double-count
            // the one boundary line but that's one line of error in large files).
            for (const line of tailLines) {
                try {
                    const entry = JSON.parse(line);
                    if (entry.type === 'user') sampledUser++;
                    else if (entry.type === 'assistant') sampledAssistant++;
                } catch { /* skip */ }
            }

            // Scan backwards for last USER message + last message (any role)
            for (let i = tailLines.length - 1; i >= 0; i--) {
                try {
                    const entry = JSON.parse(tailLines[i]);
                    if (!result.lastMessage && (entry.type === 'user' || entry.type === 'assistant') && entry.message) {
                        const text = extractClaudeMessageText(entry.message.content);
                        if (text && text.length > 0) {
                            result.lastMessage = truncateAtBoundary(text, 500);
                            result.lastMessageRole = entry.type as 'user' | 'assistant';
                        }
                    }
                    if (!result.lastUserMessage && entry.type === 'user' && entry.message) {
                        const text = extractClaudeMessageText(entry.message.content);
                        if (text && text.length > 0) {
                            result.lastUserMessage = truncateAtBoundary(text, 500);
                        }
                    }
                    if (result.lastUserMessage && result.lastMessage) break;
                } catch { /* skip */ }
            }
        } else {
            // Small file: head chunk has everything, scan backwards through headLines for last messages
            for (let i = headLines.length - 1; i >= 0; i--) {
                try {
                    const entry = JSON.parse(headLines[i]);
                    if (!result.lastMessage && (entry.type === 'user' || entry.type === 'assistant') && entry.message) {
                        const text = extractClaudeMessageText(entry.message.content);
                        if (text && text.length > 0) {
                            result.lastMessage = truncateAtBoundary(text, 500);
                            result.lastMessageRole = entry.type as 'user' | 'assistant';
                        }
                    }
                    if (!result.lastUserMessage && entry.type === 'user' && entry.message) {
                        const text = extractClaudeMessageText(entry.message.content);
                        if (text && text.length > 0) {
                            result.lastUserMessage = truncateAtBoundary(text, 500);
                        }
                    }
                    if (result.lastUserMessage && result.lastMessage) break;
                } catch { /* skip */ }
            }
        }

        // Message count: exact if the whole file fit in the head chunk, extrapolated otherwise.
        if (fileFullyRead) {
            result.messageCount = sampledUser + sampledAssistant;
            result.sampledCountsAreExact = true;
        } else {
            // Extrapolate from avg bytes/line across sampled chunks
            const avgBytesPerLine = Math.max(100, (CHUNK * 2) / Math.max(lineCount, 1));
            result.messageCount = Math.max(1, Math.round(fileSize / avgBytesPerLine));
            result.sampledCountsAreExact = false;
        }
        result.sampledUserCount = sampledUser;
        result.sampledAssistantCount = sampledAssistant;

    } catch {
        // Fallback — return empty meta
    } finally {
        await handle?.close();
    }

    return result;
}

/**
 * Extract text from a Claude Code message content field.
 * Content can be a string or an array of content blocks [{type:"text", text:"..."}].
 * Strips XML wrapper tags (<command-message>, etc.) for cleaner output.
 */
function extractClaudeMessageText(content: unknown): string | undefined {
    let text: string | undefined;
    if (typeof content === 'string') {
        text = content;
    } else if (Array.isArray(content)) {
        text = content
            .filter((c: any) => c.type === 'text' && c.text)
            .map((c: any) => c.text)
            .join(' ');
    }
    if (!text) return undefined;
    // Strip Claude Code XML wrappers
    text = text
        .replace(/<\/?command-message>/g, '')
        .replace(/<\/?command-name>/g, '')
        .replace(/<\/?ide_selection[^>]*>/g, '')
        .replace(/<\/?system-reminder[^>]*>[\s\S]*?<\/system-reminder>/g, '')
        .trim();
    return text || undefined;
}

/**
 * Extract the workspace (cwd) from the first line of a JSONL file.
 * Reads only the first 4KB to minimize I/O — one read per project, not per file.
 */
async function extractCwdFromJsonl(filePath: string): Promise<string | undefined> {
    let handle: import('fs/promises').FileHandle | undefined;
    try {
        handle = await fs.open(filePath, 'r');
        const buf = Buffer.alloc(4096);
        const { bytesRead } = await handle.read(buf, 0, 4096, 0);
        const firstLine = buf.toString('utf-8', 0, bytesRead).split('\n')[0].trim();
        if (firstLine) {
            const entry = JSON.parse(firstLine);
            if (entry.cwd) {
                return entry.cwd.replace(/\\/g, '/');
            }
        }
    } catch {
        // Ignore — fallback to directory name
    } finally {
        await handle?.close();
    }
    return undefined;
}

/**
 * Metadata extracted from Claude JSONL file edges (first + last few KB).
 * #666: Enriches Claude sessions with real metadata without full file parsing.
 */
interface ClaudeJsonlMetadata {
    cwd?: string;
    firstUserMessage?: string;
    lastUserMessage?: string;
    /** Last message of ANY role (user or assistant) — often the final state/result. */
    lastMessage?: string;
    lastMessageRole?: 'user' | 'assistant';
    approxMessageCount: number;
    title?: string;
    /** Sampled per-role counts from head+tail chunks (exact when file fully scanned). */
    userCount?: number;
    assistantCount?: number;
    countsAreExact?: boolean;
}

/**
 * Extract metadata from a Claude JSONL file by reading only the first and last chunks.
 * This provides cwd, first/last messages (per-role + any-role), and an approximate
 * message count without parsing the entire file (which can be many MB).
 *
 * #1245 round 2:
 *   - CHUNK_SIZE bumped 8KB → 48KB (more content in first message, more accurate counts)
 *   - Added lastMessage (any role) + lastMessageRole
 *   - Added userCount/assistantCount with countsAreExact flag
 *   - Truncation 300 → 900 (first), 200 → 500 (last user + last any)
 *
 * JSONL format: each line is a JSON object with { type, message?, cwd?, timestamp? }
 * User messages have type="user" with message.role="user" and message.content (string or array).
 * Assistant messages have type="assistant" with message.role="assistant" and message.content.
 */
async function extractClaudeJsonlMetadata(filePath: string, fileSize: number): Promise<ClaudeJsonlMetadata> {
    const result: ClaudeJsonlMetadata = { approxMessageCount: 0 };
    let handle: import('fs/promises').FileHandle | undefined;

    try {
        handle = await fs.open(filePath, 'r');
        const CHUNK_SIZE = 49152; // 48KB — enough to capture richer first messages and more accurate counts

        let sampledUser = 0;
        let sampledAssistant = 0;
        let fileFullyRead = false;
        let aiTitle: string | undefined;

        // --- Read first chunk (first 48KB) ---
        const headBuf = Buffer.alloc(Math.min(CHUNK_SIZE, fileSize));
        const { bytesRead: headRead } = await handle.read(headBuf, 0, headBuf.length, 0);
        const headText = headBuf.toString('utf-8', 0, headRead);
        const headLines = headText.split('\n');

        for (const line of headLines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
                const entry = JSON.parse(trimmed);
                // Extract cwd from first entry that has it
                if (!result.cwd && entry.cwd) {
                    result.cwd = entry.cwd.replace(/\\/g, '/');
                }
                // Count messages by role (sampled from head chunk)
                if (entry.type === 'user' && entry.message?.role === 'user') {
                    sampledUser++;
                } else if (entry.type === 'assistant' && entry.message?.role === 'assistant') {
                    sampledAssistant++;
                }
                // Extract first user message
                if (!result.firstUserMessage && entry.type === 'user' && entry.message?.role === 'user') {
                    const content = extractClaudeMessageText(entry.message.content);
                    if (content) {
                        result.firstUserMessage = truncateAtBoundary(content, 900);
                        // Derive title from first user message (skip command invocations)
                        const titleText = content.replace(/<[^>]+>/g, '').trim();
                        if (titleText.length > 3) {
                            result.title = titleText.length > 80 ? titleText.substring(0, 80) + '...' : titleText;
                        }
                    }
                }
                // #3174: ai-title entries (Claude Code's generated session title).
                // Forward scan → the last one seen wins within the head chunk.
                if (entry.type === 'ai-title' && typeof entry.aiTitle === 'string' && entry.aiTitle.trim()) {
                    aiTitle = entry.aiTitle.split('\n')[0].substring(0, 80);
                }
            } catch {
                // Skip unparseable lines (e.g., truncated at chunk boundary)
            }
        }

        // --- Read last chunk (last 48KB) ---
        if (fileSize > CHUNK_SIZE) {
            const tailOffset = Math.max(0, fileSize - CHUNK_SIZE);
            const tailBuf = Buffer.alloc(Math.min(CHUNK_SIZE, fileSize - tailOffset));
            const { bytesRead: tailRead } = await handle.read(tailBuf, 0, tailBuf.length, tailOffset);
            const tailText = tailBuf.toString('utf-8', 0, tailRead);
            const tailLines = tailText.split('\n');

            // Accumulate per-role counts from tail (note: head+tail may overlap on small files,
            // but we already guarded fileSize > CHUNK_SIZE above, so no overlap here)
            let tailUser = 0;
            let tailAssistant = 0;
            let tailAiTitle: string | undefined;

            // Walk backwards to find the last message (any role) and the last user message
            let foundLastAny = false;
            let foundLastUser = false;
            for (let i = tailLines.length - 1; i >= 0; i--) {
                const trimmed = tailLines[i].trim();
                if (!trimmed) continue;
                try {
                    const entry = JSON.parse(trimmed);
                    const isUser = entry.type === 'user' && entry.message?.role === 'user';
                    const isAssistant = entry.type === 'assistant' && entry.message?.role === 'assistant';
                    if (isUser) tailUser++;
                    if (isAssistant) tailAssistant++;

                    // #3174: backward walk → the first ai-title seen is the LAST in
                    // file order, which is the current session title.
                    if (!tailAiTitle && entry.type === 'ai-title' && typeof entry.aiTitle === 'string' && entry.aiTitle.trim()) {
                        tailAiTitle = entry.aiTitle.split('\n')[0].substring(0, 80);
                    }

                    if (!foundLastAny && (isUser || isAssistant)) {
                        const content = extractClaudeMessageText(entry.message.content);
                        if (content) {
                            result.lastMessage = truncateAtBoundary(content, 500);
                            result.lastMessageRole = isUser ? 'user' : 'assistant';
                            foundLastAny = true;
                        }
                    }
                    if (!foundLastUser && isUser) {
                        const content = extractClaudeMessageText(entry.message.content);
                        if (content) {
                            result.lastUserMessage = truncateAtBoundary(content, 500);
                            foundLastUser = true;
                        }
                    }
                    // Keep scanning so per-role counts are accumulated across the whole tail chunk
                } catch {
                    // Skip truncated lines at chunk boundary
                }
            }

            sampledUser += tailUser;
            sampledAssistant += tailAssistant;
            if (tailAiTitle) {
                aiTitle = tailAiTitle; // tail chunk is later in file order than head
            }
        } else {
            // Small file: entire file was in head chunk. Scan backwards through headLines
            // for lastMessage/lastUserMessage.
            fileFullyRead = true;
            let foundLastAny = false;
            let foundLastUser = false;
            for (let i = headLines.length - 1; i >= 0; i--) {
                const trimmed = headLines[i].trim();
                if (!trimmed) continue;
                try {
                    const entry = JSON.parse(trimmed);
                    const isUser = entry.type === 'user' && entry.message?.role === 'user';
                    const isAssistant = entry.type === 'assistant' && entry.message?.role === 'assistant';
                    if (!foundLastAny && (isUser || isAssistant)) {
                        const content = extractClaudeMessageText(entry.message.content);
                        if (content) {
                            result.lastMessage = truncateAtBoundary(content, 500);
                            result.lastMessageRole = isUser ? 'user' : 'assistant';
                            foundLastAny = true;
                        }
                    }
                    if (!foundLastUser && isUser) {
                        const content = extractClaudeMessageText(entry.message.content);
                        if (content) {
                            result.lastUserMessage = truncateAtBoundary(content, 500);
                            foundLastUser = true;
                        }
                    }
                    if (foundLastAny && foundLastUser) break;
                } catch {
                    // Skip unparseable lines
                }
            }
        }

        // #3174: the ai-title is Claude Code's authoritative session title — it
        // wins over the title derived from the first user message (which is empty
        // or wrapper-only for slash-command sessions). Mirrors
        // claude-storage-detector.extractTitle (last entry in file order).
        if (aiTitle) {
            result.title = aiTitle;
        }

        // --- Per-role counts + approximate total message count ---
        result.userCount = sampledUser;
        result.assistantCount = sampledAssistant;
        result.countsAreExact = fileFullyRead;

        if (fileFullyRead) {
            result.approxMessageCount = sampledUser + sampledAssistant;
        } else {
            // Claude JSONL lines average ~500-2000 bytes. Use 1000 as middle ground.
            // Only user+assistant messages matter, roughly 60% of lines.
            const approxTotalLines = Math.max(1, Math.round(fileSize / 1000));
            result.approxMessageCount = Math.max(1, Math.round(approxTotalLines * 0.6));
        }

    } catch {
        // Return whatever we have so far
    } finally {
        await handle?.close();
    }

    return result;
}

/**
 * roo-extensions#5830 — the ONE predicate that tells a Claude Code session from a
 * Roo/Zoo task: the `claude-` prefix `scanClaudeSessions` builds (and that the
 * archives tier already used, #1747). The shared local cache also holds Claude
 * sessions (loaded by background services, written back by view/tree), so the
 * `includeRoo` block must apply the same predicate instead of serving the whole
 * cache: before, a `source: 'roo'` list rendered Claude sessions on a seat whose
 * cache held them (2nd leak, after ms#2463 fixed the PG tier).
 */
function isClaudeTaskId(taskId: string): boolean {
    return taskId.startsWith('claude-');
}

/**
 * roo-extensions#5856 — one row per taskId over the tiers the list merges in
 * memory (shared cache, Claude disk scan, Tier 3 archive stubs): the row with
 * the most recent `metadata.lastActivity` wins.
 *
 * - a row whose date is missing or cannot be read never unseats the row in
 *   place (a readable date unseats an unreadable one);
 * - on equal dates the first row read stays, so the tier order holds.
 *
 * The first occurrence keeps its position: the order of the distinct ids is
 * that of the tiers. The PG tier is outside this rule on purpose — it stays
 * additive (#4151 S1: a local skeleton carries the sequence, a PG row does
 * not); its loader drops an id the earlier tiers produced before this tool
 * sees the row.
 *
 * The unseated rows are kept apart per taskId (`displacedByTaskId`, in the
 * order they were read): the winner may carry fewer messages than the row it
 * unseated — the Claude disk scan injects only the first and last messages
 * into `sequence` — and the content filter must still read the longest
 * sequence known for that id (review P1). They stay out of the list itself and
 * are never copied into the winner: its preview is read from its own sequence.
 */
interface MostRecentPerTaskId {
    kept: StoredConversation[];
    displacedByTaskId: Map<string, StoredConversation[]>;
}

function keepMostRecentPerTaskId(skeletons: StoredConversation[]): MostRecentPerTaskId {
    const latest = new Map<string, { skeleton: StoredConversation; ts: number }>();
    const displacedByTaskId = new Map<string, StoredConversation[]>();
    const displace = (taskId: string, row: StoredConversation) => {
        const rows = displacedByTaskId.get(taskId);
        if (rows) rows.push(row);
        else displacedByTaskId.set(taskId, [row]);
    };
    for (const skeleton of skeletons) {
        const raw = skeleton?.metadata?.lastActivity;
        const ts = typeof raw === 'string' ? Date.parse(raw) : NaN;
        const incumbent = latest.get(skeleton.taskId);
        if (incumbent === undefined) {
            latest.set(skeleton.taskId, { skeleton, ts });
        } else if (!Number.isNaN(ts) && (Number.isNaN(incumbent.ts) || ts > incumbent.ts)) {
            displace(skeleton.taskId, incumbent.skeleton);
            latest.set(skeleton.taskId, { skeleton, ts });
        } else {
            displace(skeleton.taskId, skeleton);
        }
    }
    return {
        kept: Array.from(latest.values(), entry => entry.skeleton),
        displacedByTaskId,
    };
}

// --- Claude session scan cache ---
// Claude sessions are expensive to scan (2GB+, 200+ JSONL files parsed individually).
// #3661 : aligné sur DISK_SCAN_CACHE_TTL (5 min) — à 60 s, la sweep se rejouait
// par client actif chaque minute sur les machines à nombreux hôtes MCP.
const CLAUDE_SCAN_CACHE_TTL = 5 * 60_000; // 5 minutes
let lastClaudeScanTime = 0;
let lastClaudeScanResults: StoredConversation[] | null = null;

// --- #3721 ghost eviction cooldown ---
// evictGoneLocalTasks does a few readdirs (cheap, but not free on 7k+ task dirs).
// Cooldown-gate it so a tight loop of list calls doesn't hammer the disk.
const GHOST_EVICTION_COOLDOWN_MS = 60_000;
let lastGhostEvictionAt = 0;

/**
 * #3721 — Fire-and-forget ghost eviction, cooldown-gated.
 *
 * Removes conversationCache entries whose backing file no longer exists (deleted
 * sessions were served forever with stale metadata — page 1 of a size-sorted
 * list could be 10/10 non-viewable ghosts). When entries were evicted, the
 * skeleton index is rewritten so ghosts don't come back at next boot (the
 * index is otherwise only rewritten when Worker A sees updates — a ghost never
 * updates, so it would persist in the index indefinitely).
 */
function evictGoneLocalTasksInBackground(conversationCache: Map<string, StoredConversation>): void {
    try {
        const now = Date.now();
        if (now - lastGhostEvictionAt < GHOST_EVICTION_COOLDOWN_MS) return;
        lastGhostEvictionAt = now;

        // Background hygiene must NEVER fail the list response — guard + catch-all.
        if (typeof evictGoneLocalTasks !== 'function') return;

        Promise.resolve(evictGoneLocalTasks(conversationCache as any)).then(eviction => {
            if (eviction.evicted.length === 0) return;
            const preview = eviction.evicted.slice(0, 5).join(', ');
            const suffix = eviction.evicted.length > 5 ? ` (+${eviction.evicted.length - 5} more)` : '';
            console.warn(`[#3721] Evicted ${eviction.evicted.length} ghost cache entries (backing file gone): ${preview}${suffix}` +
                (eviction.failOpenRoo || eviction.failOpenClaude ? ' (partial pass: storage enumeration unavailable for a source)' : ''));

            // Persist the pruned cache so the ghosts don't respawn from the index at
            // next boot. saveSkeletonIndex is lock-guarded (#1984) for 12+ hosts.
            import('../../services/background-services.js').then(({ saveSkeletonIndex }) => {
                saveSkeletonIndex(conversationCache as any).catch(err => {
                    console.warn('[#3721] Skeleton index rewrite after eviction failed (non-blocking):', err instanceof Error ? err.message : err);
                });
            }).catch(() => { /* index rewrite is best-effort */ });
        }).catch(err => {
            console.warn('[#3721] Ghost eviction failed (non-blocking):', err instanceof Error ? err.message : err);
        });
    } catch (err) {
        console.warn('[#3721] Ghost eviction could not start (non-blocking):', err instanceof Error ? err.message : err);
    }
}

/**
 * Scan Claude Code sessions from ~/.claude/projects/ and build ConversationSkeletons
 * Each conversation gets a 'claude-' prefix on its taskId to distinguish from Roo tasks.
 *
 * PERF: Uses lightweight fs.stat-based scanning instead of full JSONL parsing.
 * Full content parsing was O(n²) — analyzeConversation re-read ALL project files for each file.
 * Now: one stat per file, metadata from filename/stat only. Content available via view action.
 */
async function scanClaudeSessions(
    workspaceFilter?: string,
    workspaceMatchStrategy: 'exact' | 'normalized' | 'substring' = 'normalized'
): Promise<StoredConversation[]> {
    const now = Date.now();

    // Return cached results if TTL hasn't expired
    if (lastClaudeScanResults !== null && (now - lastClaudeScanTime) < CLAUDE_SCAN_CACHE_TTL) {
        // Apply workspace filter on cached results
        if (workspaceFilter) {
            return lastClaudeScanResults.filter(s =>
                matchesWorkspace(s.metadata?.workspace, workspaceFilter, workspaceMatchStrategy)
            );
        }
        return lastClaudeScanResults;
    }

    const locations = await ClaudeStorageDetector.detectStorageLocations();
    const skeletons: StoredConversation[] = [];
    const seenProjects = new Set<string>();

    for (const location of locations) {
        // Deduplicate by projectPath
        if (seenProjects.has(location.projectPath)) continue;
        seenProjects.add(location.projectPath);

        try {
            // List JSONL files in this project directory
            let files: string[];
            try {
                files = (await fs.readdir(location.projectPath)).filter(f => f.endsWith('.jsonl'));
            } catch {
                continue;
            }

            // Derive workspace: read cwd from first JSONL line (reliable), fallback to the
            // shared slug deriver — same rule as archived sessions, defined once
            // (utils/claude-project-workspace.ts, friction ai-01 04/10).
            let derivedWorkspace: string | undefined;
            if (files.length > 0) {
                derivedWorkspace = await extractCwdFromJsonl(path.join(location.projectPath, files[0]));
            }
            if (!derivedWorkspace) {
                derivedWorkspace = deriveWorkspaceFromClaudeProjectSlug(path.basename(location.projectPath));
            }

            for (const file of files) {
                try {
                    const taskId = `claude-${location.projectName}--${file.replace('.jsonl', '')}`;
                    const filePath = path.join(location.projectPath, file);

                    // PERF: stat + lightweight JSONL metadata extraction
                    // #666: Enriches with firstUserMessage, lastUserMessage, approxMessageCount
                    const fileStat = await fs.stat(filePath);
                    const sessionMeta = await extractClaudeSessionMeta(filePath, fileStat.size);
                    const jsonlMeta = await extractClaudeJsonlMetadata(filePath, fileStat.size);

                    // Use per-file cwd if available, fallback to project-level workspace
                    const fileWorkspace = jsonlMeta.cwd || derivedWorkspace;

                    // Derive a useful title: workspace basename + short session ID
                    const sessionId = file.replace('.jsonl', '');
                    const wsName = (fileWorkspace || derivedWorkspace) ? path.basename(fileWorkspace || derivedWorkspace || '') : 'unknown';
                    const claudeTitle = jsonlMeta.title || `[Claude] ${wsName} — ${sessionId.substring(0, 8)}`;

                    // #1245 round 2: prefer sessionMeta's richer fields, fall back to jsonlMeta
                    const mergedFirstUser = sessionMeta.firstUserMessage || jsonlMeta.firstUserMessage;
                    const mergedLastUser = sessionMeta.lastUserMessage || jsonlMeta.lastUserMessage;
                    const mergedLastAny = sessionMeta.lastMessage || jsonlMeta.lastMessage;
                    const mergedLastRole = sessionMeta.lastMessageRole || jsonlMeta.lastMessageRole;

                    // Per-role counts: prefer sessionMeta sampled counts, fall back to jsonlMeta
                    // rx#6061 — only when the whole file was read: on a longer one they
                    // count the sampled head and tail, and are left out of the answer.
                    const countsAreExact = sessionMeta.messageCount
                        ? sessionMeta.sampledCountsAreExact === true
                        : jsonlMeta.countsAreExact === true;
                    const userCount = countsAreExact
                        ? sessionMeta.sampledUserCount ?? jsonlMeta.userCount
                        : undefined;
                    const assistantCount = countsAreExact
                        ? sessionMeta.sampledAssistantCount ?? jsonlMeta.assistantCount
                        : undefined;

                    const skeleton: StoredConversation = {
                        taskId,
                        sequence: [], // Content loaded on-demand via view action
                        metadata: {
                            title: claudeTitle,
                            createdAt: fileStat.birthtime.toISOString(),
                            lastActivity: fileStat.mtime.toISOString(),
                            messageCount: sessionMeta.messageCount || jsonlMeta.approxMessageCount,
                            // rx#6061 — extrapolated from file LINES: 80 128 announced for a
                            // session of 11 570 messages. The flag lets the store's count win.
                            ...(countsAreExact ? {} : { messageCountEstimated: true }),
                            actionCount: 0,
                            totalSize: fileStat.size,
                            workspace: fileWorkspace,
                            machineId: os.hostname(),
                            dataSource: 'claude',
                        },
                        // #666 + #1245: Store extracted messages + per-role counts for SkeletonNode enrichment (fallback)
                        _claudeFirstUserMessage: mergedFirstUser,
                        _claudeLastUserMessage: mergedLastUser,
                        _claudeLastMessage: mergedLastAny,
                        _claudeLastMessageRole: mergedLastRole,
                        _claudeUserCount: userCount,
                        _claudeAssistantCount: assistantCount,
                    } as StoredConversation & {
                        _claudeFirstUserMessage?: string;
                        _claudeLastUserMessage?: string;
                        _claudeLastMessage?: string;
                        _claudeLastMessageRole?: 'user' | 'assistant';
                        _claudeUserCount?: number;
                        _claudeAssistantCount?: number;
                    };

                    // Inject first/last messages into sequence for toConversationSummary
                    // #1245 round 2: also inject lastMessage (any role) as the FINAL synthetic entry,
                    // so the Roo sequence-extraction code path in the skeletonMap build picks it up
                    // via a reverse scan. Use role='assistant' for non-user last messages so the
                    // existing "last assistant" logic surfaces it.
                    if (mergedFirstUser || mergedLastUser || mergedLastAny) {
                        const seq: any[] = [];
                        if (mergedFirstUser) {
                            seq.push({ role: 'user', content: mergedFirstUser });
                        }
                        if (mergedLastUser && mergedLastUser !== mergedFirstUser) {
                            seq.push({ role: 'user', content: mergedLastUser });
                        }
                        // Final entry = last message of any role, so reverse scans pick it up
                        if (mergedLastAny && mergedLastAny !== mergedLastUser && mergedLastAny !== mergedFirstUser) {
                            seq.push({ role: mergedLastRole || 'assistant', content: mergedLastAny });
                        }
                        (skeleton as any).sequence = seq;
                        // rx#6061 — previews, not the session: nothing to count in there.
                        (skeleton as any)._claudePreviewSequence = true;
                    }

                    skeletons.push(skeleton);
                } catch {
                    // Skip individual file errors silently
                }
            }
        } catch (err) {
            console.warn(`⚠️ scanClaudeSessions: Error scanning project ${location.projectPath}:`, err);
        }
    }

    // Update cache (before workspace filtering — cache the full set)
    lastClaudeScanTime = now;
    lastClaudeScanResults = skeletons;

    // Apply workspace filter (#1244 Couche 2.2 — strategy-aware)
    if (workspaceFilter) {
        return skeletons.filter(s =>
            matchesWorkspace(s.metadata?.workspace, workspaceFilter, workspaceMatchStrategy)
        );
    }

    return skeletons;
}

/**
 * Logique de détection de sous-tâche en attente
 */
function detectPendingSubtaskInMessages(messages: ApiMessage[]): boolean {
    // Parcours inversé pour trouver la dernière instruction de sous-tâche
    let lastSubtaskInstructionIndex = -1;
    
    for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i];
        if (message.role !== 'assistant') continue;
        
        const content = extractTextFromMessage(message);
        
        if (content.includes('<new_task>') || content.includes('<task>')) {
            lastSubtaskInstructionIndex = i;
            break;
        }
    }
    
    // Aucune instruction trouvée
    if (lastSubtaskInstructionIndex === -1) {
        return false;
    }
    
    // Vérification qu'aucun message de completion ne suit
    for (let j = lastSubtaskInstructionIndex + 1; j < messages.length; j++) {
        const followingMessage = messages[j];
        if (followingMessage.role !== 'user') continue;
        
        const followingContent = extractTextFromMessage(followingMessage);
        
        if (followingContent.includes('[new_task completed]') ||
            followingContent.includes('[task completed]')) {
            return false; // La sous-tâche a été complétée
        }
    }
    
    return true; // En attente de completion
}