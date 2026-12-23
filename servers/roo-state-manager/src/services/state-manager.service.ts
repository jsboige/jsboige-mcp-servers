/**
 * Service de gestion de l'état global du serveur
 */

import { SkeletonHeader } from '../types/conversation.js';
import { TraceSummaryService } from './TraceSummaryService.js';
import { IndexingDecisionService } from './indexing-decision.js';
import { XmlExporterService } from './XmlExporterService.js';
import { ExportConfigManager } from './ExportConfigManager.js';
import { LLMService } from './synthesis/LLMService.js';
import { NarrativeContextBuilderService } from './synthesis/NarrativeContextBuilderService.js';
import { SynthesisOrchestratorService } from './synthesis/SynthesisOrchestratorService.js';
import { IndexingMetrics } from '../types/indexing.js';
import { ANTI_LEAK_CONFIG } from '../config/server-config.js';
import { tryLoadRooSyncConfig } from '../config/roosync-config.js';

export interface ServerState {
    conversationCache: Map<string, SkeletonHeader>;
    xmlExporterService: XmlExporterService;
    exportConfigManager: ExportConfigManager;
    traceSummaryService: TraceSummaryService;
    llmService: LLMService;
    narrativeContextBuilderService: NarrativeContextBuilderService;
    synthesisOrchestratorService: SynthesisOrchestratorService;
    indexingDecisionService: IndexingDecisionService;
    indexingMetrics: IndexingMetrics;

    // Services de background pour l'architecture à 2 niveaux
    // Worker A: Skeleton refresh
    skeletonRefreshInterval: NodeJS.Timeout | null;
    lastSkeletonRefreshAt: number;
    /**
     * #2427 defect B: Claude-specific refresh cursor, persisted alongside the shared one.
     * The shared `lastSkeletonRefreshAt` gates BOTH the Roo scan and the Claude scan and is
     * persisted unconditionally at the end of every tick — so a Claude dual-write that failed
     * (PG outage, misconfig) still moved the cursor and the session was permanently lost.
     * This cursor is persisted ONLY when the tick's Claude dual-writes all succeeded, so a
     * failed batch re-scans (and re-attempts the write) on the next tick. Optional for
     * backward compatibility with pre-#2427 state (and test fixtures that omit it).
     */
    lastClaudeRefreshAt?: number;
    /**
     * #5616: Claude sessions whose dual-write the writer refused for good
     * (`deterministic`: PostgreSQL refuses the payload itself, the same rows
     * would be refused at every tick). Freezing the cursor for those would hold
     * back every other Claude session forever, so they are NOT a freeze: the
     * cursor advances, the session is retried only when its transcript changes
     * (new mtime past the cursor), and it is named here (taskId -> ISO instant
     * of the last refusal) so the Worker A status can publish it. An entry
     * leaves when a later write of that session succeeds. Optional for older
     * test fixtures.
     */
    deterministicRefusedClaudeSessions?: Record<string, string>;
    /**
     * #5616 review: Claude sessions whose dual-write left message rows HELD by
     * the #5312 split (statement budget spent, nothing refused about them).
     * The write answered ok:true with a held count, so this is NOT a refusal
     * and the cursor is NOT frozen: the session is named here (taskId -> ISO
     * instant of its last held write) so it is not confused with a refused one,
     * and the Worker A status publishes it. An entry leaves on the next write
     * of that session that holds nothing. Optional for older test fixtures.
     */
    heldClaudeSessions?: Record<string, string>;
    // Worker B: Qdrant indexation (driven by skeleton state)
    qdrantIndexQueue: Set<string>;
    // #4352 W4: leader-published queue observability. Only the leader's queue
    // drains, so only the leader's numbers are meaningful — it publishes them
    // to a machine-local status file (see getIndexerQueueStatusPath).
    // oldestEnqueuedAt resets when the queue EMPTIES (conservative on partial
    // drains: never younger than reality); lastIndexedAt bumps after each
    // successful indexTaskInQdrant. Optional so older test-state mocks work.
    qdrantIndexOldestEnqueuedAt?: number | null;
    qdrantIndexLastIndexedAt?: number | null;
    /**
     * #4352 (amend1 grain 2, 08/11): a batch pass is currently running in the
     * Worker B tick. `setInterval` does not await the async tick callback, so
     * without this flag a pass longer than the tick interval let the next tick
     * fire mid-pass — the in-flight task had been popped from the queue, the
     * idle re-arm re-queued it, and a second concurrent pass started on the
     * same task (measured on ai-01 08/11: pass starts 18:16-18:51Z all on
     * ticks while lastIndexedAt stayed frozen at 18:12:52Z). Optional so
     * older test-state mocks work; `qdrantIndexPassStartedAt` feeds the
     * "tick skipped" measurement line (epoch ms, null when no pass runs).
     */
    qdrantIndexPassInFlight?: boolean;
    qdrantIndexPassStartedAt?: number | null;
    qdrantIndexInterval: NodeJS.Timeout | null;
    isQdrantIndexingEnabled: boolean;
    // #2352: Leader-election — only one MCP instance indexes at a time
    isIndexLeader: boolean;
    // #3661: Worker A leader-election — only one MCP instance per machine runs
    // the 2-min skeleton refresh worker + startup scans. Distinct from isIndexLeader
    // (which gates the Qdrant embeddings) — see roosync-worker-a-leader-*.lock vs
    // roosync-indexer-leader-*.lock.
    isWorkerALeader: boolean;
    /**
     * #2427: the leader-only startup stack (auto-réparation + Worker B bootstrap)
     * has been paid by this process — guards `bringUpLeaderStackOnce` so a leader
     * that steps down and re-becomes leader mid-run never re-pays the startup
     * scans (the N× cost #3661 removed).
     */
    leaderStackStarted: boolean;
    // #2352: Task-space partitioning — null = disabled (all machines index everything)
    fleetRoster: string[] | null;
    machineId: string;

    // 🛡️ CACHE ANTI-FUITE - Protection contre 220GB de trafic réseau (LEGACY)
    qdrantIndexCache: Map<string, number>;
    lastQdrantConsistencyCheck: number;

    // #2766 S2+ Dead-letter queue — permanent failures live here, separated
    // from the active qdrantIndexQueue so they no longer livelock the active
    // queue. The refresh worker skips perm-failed tasks; the index worker
    // moves them here instead of silently dropping them. The status tool
    // groups dead-letter entries by errorClass for triage.
    deadLetterQueue: Set<string>;
    deadLetterDetails: Map<string, DeadLetterEntry>;
    /**
     * #4352: when the indexing leader last re-armed a failed task, or set aside a
     * « session not found » task whose file is absent (epoch ms). Bounds the
     * automatic re-arm to one request per task per cooldown. Created on first use.
     */
    failedRearmRequestedAt?: Map<string, number>;
}

export interface DeadLetterEntry {
    taskId: string;
    error: string;
    errorClass: string;
    retryCount: number;
    lastAttempt: string; // ISO datetime
    movedAt: string;     // ISO datetime when added to dead-letter
}

export class StateManager {
    private state: ServerState;

    constructor() {
        // Initialisation des services de synthèse selon le pattern de dependency injection
        // Phase 1 : Configuration par défaut simplifiée pour validation de structure
        const defaultLLMOptions = {
            models: [{
                modelId: 'gpt-4',
                displayName: 'GPT-4',
                provider: 'openai' as const,
                modelName: 'gpt-4',
                maxTokens: 8192,
                costPerInputToken: 0.00003,
                costPerOutputToken: 0.00006,
                parameters: { temperature: 0.7 }
            }],
            defaultModelId: 'gpt-4',
            defaultTimeout: 30000,
            maxRetries: 3,
            retryDelay: 1000,
            enableCaching: true
        };

        const defaultContextOptions = {
            synthesisBaseDir: './synthesis',
            condensedBatchesDir: './synthesis/batches',
            maxContextSizeBeforeCondensation: 100000,
            defaultMaxDepth: 5
        };

        const defaultOrchestratorOptions = {
            synthesisOutputDir: './synthesis/output',
            maxContextSize: 150000,
            maxConcurrency: 3,
            defaultLlmModel: 'gpt-4'
        };

        const conversationCache = new Map<string, SkeletonHeader>();
        const exportConfigManager = new ExportConfigManager();

        const llmService = new LLMService(defaultLLMOptions);
        const narrativeContextBuilderService = new NarrativeContextBuilderService(defaultContextOptions, conversationCache as any);
        const synthesisOrchestratorService = new SynthesisOrchestratorService(
            narrativeContextBuilderService,
            llmService,
            defaultOrchestratorOptions
        );

        const rooSyncCfg = tryLoadRooSyncConfig();

        this.state = {
            conversationCache,
            xmlExporterService: new XmlExporterService(),
            exportConfigManager,
            traceSummaryService: new TraceSummaryService(exportConfigManager),
            llmService,
            narrativeContextBuilderService,
            synthesisOrchestratorService,
            indexingDecisionService: new IndexingDecisionService(),
            indexingMetrics: {
                totalTasks: 0,
                skippedTasks: 0,
                indexedTasks: 0,
                failedTasks: 0,
                retryTasks: 0,
                bandwidthSaved: 0,
                lastIndexedAt: undefined
            },
            skeletonRefreshInterval: null,
            lastSkeletonRefreshAt: 0,
            // #2427 defect B: Claude cursor starts at 0 (full catch-up scan on first tick).
            lastClaudeRefreshAt: 0,
            qdrantIndexQueue: new Set(),
            qdrantIndexInterval: null,
            // Fuite bande passante po-2025 (2026-08-14): ROO_INDEXING_ENABLED=false coupe
            // Worker A (skeleton refresh) ET Worker B (Qdrant) — machines a connexion facturee.
            isQdrantIndexingEnabled: process.env.ROO_INDEXING_ENABLED !== 'false',
            isIndexLeader: false,
            // #3661: Worker A leader-election (skeleton refresh + startup scans). Distinct
            // from #2352 (`isIndexLeader` — Qdrant embeddings). Only the leader per
            // machine runs the 2-min refresh worker; followers skip the loop and observe
            // state writes from the leader via the unified store.
            isWorkerALeader: false,
            // #2427: startup stack not paid yet — set by `bringUpLeaderStackOnce`.
            leaderStackStarted: false,
            fleetRoster: rooSyncCfg?.fleetRoster ?? null,
            machineId: rooSyncCfg?.machineId ?? (process.env.ROOSYNC_MACHINE_ID || 'local').toLowerCase(),
            qdrantIndexCache: new Map(),
            lastQdrantConsistencyCheck: 0,
            deadLetterQueue: new Set(),
            deadLetterDetails: new Map(),
        };
    }

    getState(): ServerState {
        return this.state;
    }

    getConversationCache(): Map<string, SkeletonHeader> {
        return this.state.conversationCache;
    }

    getTraceSummaryService(): TraceSummaryService {
        return this.state.traceSummaryService;
    }

    getIndexingDecisionService(): IndexingDecisionService {
        return this.state.indexingDecisionService;
    }

    getXmlExporterService(): XmlExporterService {
        return this.state.xmlExporterService;
    }

    getExportConfigManager(): ExportConfigManager {
        return this.state.exportConfigManager;
    }

    getSynthesisOrchestratorService(): SynthesisOrchestratorService {
        return this.state.synthesisOrchestratorService;
    }
}