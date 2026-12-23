/**
 * Services de background pour l'architecture à 2 niveaux
 * Niveau 1: Reconstruction temps réel des squelettes
 * Niveau 2: Indexation Qdrant asynchrone non-bloquante
 */

import { promises as fs } from 'fs';
import path from 'path';
import os from 'os';
import lockfile from 'proper-lockfile';
import { SkeletonHeader } from '../types/conversation.js';
import { RooStorageDetector } from '../utils/roo-storage-detector.js';
import { ServerState } from './state-manager.service.js';
import { ANTI_LEAK_CONFIG } from '../config/server-config.js';
import { TaskIndexer, getHostIdentifier } from './task-indexer.js';
import { getCircuitBreakerState, isCircuitBreakerBlocking, getEmbeddingMetrics, emptyStats, loopLog, type IndexTaskStats } from './task-indexer/VectorIndexer.js';
import { REBUILD_BACKOFF_MIN_MS_DEFAULT, REBUILD_BACKOFF_MAX_MS_DEFAULT, IndexingErrorClass, getReindexChangedAfterMs, getFailedRearmCooldownMs } from '../types/indexing.js';
import { matchesPattern } from '../utils/matches-pattern.js';
import { SkeletonCacheService } from './skeleton-cache.service.js';
import { isLocallyIndexable } from './task-partition.js';
import { dualWriteConversationToStore, type DualWriteResult } from './unified-store/dual-write.js';
import { isMeteredConnection } from './metered-connection.js';
// #3661: Worker A election lives in its own dependency-free module so the
// N-process acceptance test can spawn contenders that run the PRODUCTION
// primitive instead of a copy of it.
import { tryAcquireWorkerALeaderLock, ensureWorkerALeadershipForTick } from './worker-a-lock.js';
// #5324: the leader publishes its message-append counters for the other processes of the machine.
import { writeWorkerAStatus } from './worker-a-status.js';
// #4352: PID liveness probe shared by both leader elections (node builtins only).
import { isProcessAlive } from './pid-liveness.js';
import { markLeaderLockAttempted } from './lock-participation.js';
// #4352 W3: shared read-back helper, deduplicated from the local copy that
// mirrored worker-a-lock.ts (file ai-01 2026-11-08a, item 1).
import { readLockForAtomicity } from './lock-atomicity.js';

// REMOVED: import * as toolExports — was unused, added 6s to startup by importing ALL tools
import type { StoredConversation } from './unified-store/types.js';
import { RooStorageDetectorError, RooStorageDetectorErrorCode, GenericErrorCode } from '@vibesync/core/types/errors';
// #1140: Lazy import — RooSyncService loads 17 heavy modules (~6s).
// Only needed when HEARTBEAT_AUTO_START=true (disabled by default).
// import { RooSyncService } from './RooSyncService.js';

/**
 * Extract the SkeletonHeader from a full StoredConversation.
 * Only metadata, prefixes, and flags — no sequence.
 */
export function toHeader(skeleton: StoredConversation): SkeletonHeader {
    return {
        taskId: skeleton.taskId,
        parentTaskId: skeleton.parentTaskId,
        metadata: skeleton.metadata,
        isCompleted: skeleton.isCompleted,
        truncatedInstruction: skeleton.truncatedInstruction,
        childTaskInstructionPrefixes: skeleton.childTaskInstructionPrefixes,
    };
}

/** Index filename — lightweight metadata for all skeletons, loaded at startup */
const SKELETON_INDEX_FILENAME = '_skeleton_index.json';

/**
 * Structure of the skeleton index file.
 * Entries are SkeletonHeaders — no sequence data.
 */
interface SkeletonIndex {
    version: number;
    generatedAt: string;
    count: number;
    entries: SkeletonHeader[];
}

/**
 * #1110 FIX: Load skeleton INDEX at startup — metadata only, no sequences.
 *
 * Strategy:
 *  1. Load _skeleton_index.json (single file, ~1-2MB for 7000+ tasks) → instant
 *  2. Populate cache with lightweight skeletons (sequence: [])
 *  3. Full skeletons loaded on-demand by view/summarize, or by background worker
 *
 * Result: startup <1s instead of 90s+ on slow machines.
 */
export async function loadSkeletonsFromDisk(conversationCache: Map<string, SkeletonHeader>): Promise<void> {
    try {
        const startTime = Date.now();
        console.log('[Startup] Loading skeleton index...');
        const storageLocations = await RooStorageDetector.detectStorageLocations();

        if (storageLocations.length === 0) {
            console.warn('Aucun emplacement de stockage Roo trouvé');
            return;
        }

        const tasksDir = path.join(storageLocations[0], 'tasks');
        const skeletonsCacheDir = path.join(tasksDir, '.skeletons');
        const indexPath = path.join(skeletonsCacheDir, SKELETON_INDEX_FILENAME);

        const loadedFromIndex = await loadSkeletonsFromIndex(indexPath, conversationCache);

        const elapsed = Date.now() - startTime;

        if (loadedFromIndex) {
            console.log(`[Startup] Loaded ${conversationCache.size} skeleton metadata from index in ${elapsed}ms`);
        } else {
            // No index yet — first run or index corrupted.
            // Don't block startup. Background worker will build the cache and generate the index.
            console.log(`[Startup] No skeleton index found (${elapsed}ms). Background worker will populate cache.`);
        }
    } catch (error) {
        console.error('[Startup] Failed to load skeleton index:', error);
    }
}

/**
 * Load skeleton metadata from the index file.
 * Returns true if successful, false if index is missing/corrupted.
 */
async function loadSkeletonsFromIndex(
    indexPath: string,
    conversationCache: Map<string, SkeletonHeader>
): Promise<boolean> {
    try {
        let content = await fs.readFile(indexPath, 'utf8');
        if (content.charCodeAt(0) === 0xFEFF) {
            content = content.slice(1);
        }
        const index: SkeletonIndex = JSON.parse(content);
        if (!index.entries || !Array.isArray(index.entries)) {
            console.warn('[Index] Invalid index format');
            return false;
        }

        for (const entry of index.entries) {
            if (entry.taskId) {
                conversationCache.set(entry.taskId, entry);
            }
        }

        return conversationCache.size > 0;
    } catch {
        return false;
    }
}

/**
 * Load a single full skeleton from disk (with sequence).
 * Called on-demand when view/summarize needs the full conversation data.
 */
export async function loadFullSkeleton(
    taskId: string,
    conversationCache: Map<string, SkeletonHeader>
): Promise<StoredConversation | null> {
    try {
        const storageLocations = await RooStorageDetector.detectStorageLocations();
        if (storageLocations.length === 0) return null;

        const skeletonsCacheDir = path.join(storageLocations[0], 'tasks', '.skeletons');
        const filePath = path.join(skeletonsCacheDir, `${taskId}.json`);

        let content = await fs.readFile(filePath, 'utf8');
        if (content.charCodeAt(0) === 0xFEFF) {
            content = content.slice(1);
        }
        const skeleton: StoredConversation = JSON.parse(content);

        // #1325: Validate that the loaded skeleton actually has a sequence.
        // saveSkeletonToDisk can create header-only files when no existing
        // file was present — these lack a sequence and should not be trusted.
        if (!Array.isArray(skeleton.sequence) || skeleton.sequence.length === 0) {
            return null;
        }

        // Update cache with header only — sequence stays on disk
        conversationCache.set(taskId, toHeader(skeleton));
        // #2427 defect A (L164 pass, verification requested by dispatch): skeletons
        // persisted by the pre-fix refresh worker carry no metadata.source, so this
        // generic path would dual-write them back to harness='roo'. The claude- task-id
        // prefix is the discriminator (same convention as the discovery/scan workers).
        if (taskId.startsWith('claude-') && !skeleton.metadata?.source) {
            if (!skeleton.metadata) skeleton.metadata = {} as any;
            skeleton.metadata.source = 'claude-code';
        }
        // #692: dual-write the FULL skeleton (not the cached header) to the unified store.
        // loadFullSkeleton has the complete skeleton in scope; the header is cache-only.
        dualWriteConversationToStore(taskId, skeleton).catch(() => {});
        return skeleton;
    } catch {
        return null;
    }
}

/**
 * #4352 g6b — recency of an indexingState, for the two-writer merge.
 * A reset strips every timestamp except `lastResetAt`, so all of them count —
 * EXCEPT `nextReindexAfter`: it is a deadline in the FUTURE, not the time of
 * a write. A success stamps `lastIndexedAt: now` AND `nextReindexAfter:
 * now+7d` (indexing-decision.ts:190), and a failure spreads the previous
 * state, so a stale `failed`/`success` carries a future deadline that would
 * outrank any reset stamped `lastResetAt: now` — the reset would be undone
 * on the next Worker A save (ms#1546 r2: 727/946 successes on ai-01's live
 * index carry a future `nextReindexAfter`). A genuinely newer success still
 * wins the merge through `lastIndexedAt`/`lastIndexAttempt`, which ARE write
 * times.
 */
function indexingStateRecency(state: any): number {
    if (!state || typeof state !== 'object') return 0;
    let newest = 0;
    for (const field of ['lastResetAt', 'lastIndexAttempt', 'lastErrorAt', 'lastIndexedAt']) {
        const value = state[field];
        if (typeof value !== 'string') continue;
        const parsed = Date.parse(value);
        if (Number.isFinite(parsed) && parsed > newest) newest = parsed;
    }
    return newest;
}

/**
 * #4352 g6b — read the on-disk index entries by taskId (empty map on absence
 * or corruption: a bad file must not block a save).
 */
async function readSkeletonIndexEntries(indexPath: string): Promise<Map<string, any>> {
    const byTaskId = new Map<string, any>();
    try {
        const raw = await fs.readFile(indexPath, 'utf8');
        const parsed = JSON.parse(raw);
        for (const entry of parsed?.entries ?? []) {
            if (entry?.taskId) byTaskId.set(entry.taskId, entry);
        }
    } catch {
        // absent / unreadable / not yet written — nothing to merge from
    }
    return byTaskId;
}

/**
 * Generate or update the skeleton index file from current cache.
 * #1984: Uses proper-lockfile + atomic rename to prevent race conditions
 * between 12+ concurrent MCP instances.
 *
 * #4352 g6b: the write is a read-modify-write on `indexingState`. The file has
 * TWO elected writers (Worker A leader on refresh, indexing leader on request
 * consumption) and each writes from its OWN cache. A stale worker's full
 * overwrite used to undo a reset the other writer had just persisted (measured
 * ai-01 03:47:48Z: 6/6 back to `failed` right after the requests). The on-disk
 * `indexingState` therefore wins whenever it is newer than the one being
 * written — only that field; entry presence still follows the caller's cache.
 */
export async function saveSkeletonIndex(
    conversationCache: Map<string, SkeletonHeader>
): Promise<void> {
    try {
        const storageLocations = await RooStorageDetector.detectStorageLocations();
        if (storageLocations.length === 0) return;

        const skeletonsCacheDir = path.join(storageLocations[0], 'tasks', '.skeletons');
        await fs.mkdir(skeletonsCacheDir, { recursive: true });
        const indexPath = path.join(skeletonsCacheDir, SKELETON_INDEX_FILENAME);

        // Cache already contains SkeletonHeaders — serialize directly
        const entries = Array.from(conversationCache.values());

        // #1984: Acquire file lock before writing to prevent concurrent writes
        let release: (() => Promise<void>) | undefined;
        try {
            // Ensure file exists for lockfile (it needs a real file to lock)
            try { await fs.access(indexPath); } catch { await fs.writeFile(indexPath, '{}', 'utf8'); }
            release = await lockfile.lock(indexPath, { retries: 3, stale: 15000 });
        } catch (lockError: any) {
            // Lock acquisition failed — proceed without lock rather than blocking
            console.warn(`[#1984] Lock acquisition failed for skeleton index: ${lockError?.message || lockError}`);
        }

        try {
            // #4352 g6b: merge the newer on-disk `indexingState` into what we
            // are about to write (read under the same lock as the write).
            const diskEntries = await readSkeletonIndexEntries(indexPath);
            const mergedEntries = entries.map((entry: any) => {
                const disk = entry?.taskId ? diskEntries.get(entry.taskId) : undefined;
                const diskState = disk?.metadata?.indexingState;
                if (!diskState) return entry;
                const cacheState = entry?.metadata?.indexingState;
                if (!cacheState) return entry;
                if (indexingStateRecency(diskState) <= indexingStateRecency(cacheState)) return entry;
                const kept: any = {
                    ...entry,
                    metadata: { ...entry.metadata, indexingState: diskState },
                };
                if (disk.metadata.qdrantIndexedAt === undefined) {
                    delete kept.metadata.qdrantIndexedAt;
                } else {
                    kept.metadata.qdrantIndexedAt = disk.metadata.qdrantIndexedAt;
                }
                return kept;
            });

            const index: SkeletonIndex = {
                version: 1,
                generatedAt: new Date().toISOString(),
                count: mergedEntries.length,
                entries: mergedEntries as any,
            };

            const content = JSON.stringify(index);

            // #1984: Atomic write via temp file + rename
            const tmpPath = path.join(skeletonsCacheDir, `${SKELETON_INDEX_FILENAME}.tmp-${process.pid}`);
            await fs.writeFile(tmpPath, content, 'utf8');
            await fs.rename(tmpPath, indexPath);
            console.log(`[Index] Saved skeleton index (atomic): ${mergedEntries.length} entries (${Math.round(content.length / 1024)}KB)`);
        } finally {
            if (release) {
                try { await release(); } catch { /* ignore unlock errors */ }
            }
        }
    } catch (error: any) {
        console.warn('[Index] Failed to save skeleton index:', error?.message || error);
    }
}

/**
 * #1072: Maximum number of tasks to scan during proactive repair.
 * On machines with thousands of tasks, scanning all of them blocks startup.
 * The remaining tasks will be handled by the periodic skeleton refresh worker.
 */
const MAX_PROACTIVE_REPAIR_TASKS = 200;

/**
 * Fuite bande passante po-2025 (handover Maintenance 2026-08-14) : persistance
 * machine-locale du curseur de refresh des squelettes.
 *
 * `lastSkeletonRefreshAt` ne vivait qu'en memoire (positionne dans un `.then()`
 * fire-and-forget) : chaque redemarrage re-analysait tout l'espace de taches, et
 * un `loadSkeletonsFromDisk()` qui rejette laissait le curseur a 0 POUR TOUJOURS —
 * le worker de 2 min re-analysait alors chaque tache a chaque tick (mesure :
 * 11 Mo/s de lecture disque soutenue sur po-2025).
 *
 * Co-localise avec l'index de squelettes (`tasks/.skeletons/`) pour partager sa
 * duree de vie. Ecriture atomique (tmp + rename) : des instances MCP concurrentes
 * peuvent se courir sus, mais la valeur est un timestamp monotone — le dernier
 * gagnant est correct.
 */
const INDEXER_STATE_FILENAME = 'indexer-state.json';

async function getIndexerStatePath(): Promise<string | null> {
    const storageLocations = await RooStorageDetector.detectStorageLocations();
    if (storageLocations.length === 0) return null;
    return path.join(storageLocations[0], 'tasks', '.skeletons', INDEXER_STATE_FILENAME);
}

/** Persiste le curseur. Ne rejette jamais (fire-and-forget safe). */
export async function persistIndexerCursor(lastSkeletonRefreshAt: number, lastClaudeRefreshAt?: number): Promise<void> {
    try {
        const statePath = await getIndexerStatePath();
        if (!statePath) return;
        await fs.mkdir(path.dirname(statePath), { recursive: true });
        const tmpPath = `${statePath}.tmp-${process.pid}`;
        // #2427 defect B: the Claude cursor rides in the same file (optional field) so a
        // single atomic write keeps both consistent. Omitted when undefined → pre-#2427
        // files (lastSkeletonRefreshAt only) are read back with lastClaudeRefreshAt=0,
        // which triggers a one-time full Claude catch-up scan. That is the safe default.
        const payload: Record<string, number> = { version: 1, lastSkeletonRefreshAt };
        if (typeof lastClaudeRefreshAt === 'number') payload.lastClaudeRefreshAt = lastClaudeRefreshAt;
        await fs.writeFile(tmpPath, JSON.stringify(payload), 'utf8');
        await fs.rename(tmpPath, statePath);
    } catch (error: any) {
        console.warn('[Indexer-State] Cursor persist failed (non-blocking):', error?.message || error);
    }
}

/**
 * Charge le curseur persiste. Renvoie 0 si absent/corrompu (full scan = defaut sur),
 * ne rejette jamais.
 */
export async function loadPersistedIndexerCursor(): Promise<number> {
    return (await loadPersistedIndexerCursors()).lastSkeletonRefreshAt;
}

/**
 * #2427 defect B: charge les deux curseurs (partagé Roo + spécifique Claude) depuis le
 * même fichier. lastClaudeRefreshAt est 0 pour un fichier pré-#2427 (champ absent) → le
 * premier tick fait un catch-up scan Claude complet, qui ré-écrit les sessions manquantes.
 * Ne rejette jamais.
 */
export async function loadPersistedIndexerCursors(): Promise<{ lastSkeletonRefreshAt: number; lastClaudeRefreshAt: number }> {
    try {
        const statePath = await getIndexerStatePath();
        if (!statePath) return { lastSkeletonRefreshAt: 0, lastClaudeRefreshAt: 0 };
        const data = JSON.parse(await fs.readFile(statePath, 'utf8'));
        return {
            lastSkeletonRefreshAt: typeof data.lastSkeletonRefreshAt === 'number' ? data.lastSkeletonRefreshAt : 0,
            lastClaudeRefreshAt: typeof data.lastClaudeRefreshAt === 'number' ? data.lastClaudeRefreshAt : 0,
        };
    } catch {
        return { lastSkeletonRefreshAt: 0, lastClaudeRefreshAt: 0 };
    }
}

/**
 * Auto-réparation proactive des métadonnées manquantes au démarrage
 */
export async function startProactiveMetadataRepair(): Promise<void> {
    console.log('[Auto-Repair] 🔧 Démarrage du scan proactif de réparation des métadonnées...');

    try {
        const locations = await RooStorageDetector.detectStorageLocations();
        if (locations.length === 0) {
            console.log('[Auto-Repair] ℹ️ Aucun emplacement de stockage trouvé. Scan terminé.');
            return;
        }

        let repairedCount = 0;
        const tasksToRepair: { taskId: string, taskPath: string }[] = [];

        // 1. Détecter toutes les tâches nécessitant une réparation
        for (const loc of locations) {
            const tasksPath = path.join(loc, 'tasks');
            try {
                const taskIds = await fs.readdir(tasksPath);

                for (const taskId of taskIds) {
                    if (taskId === '.skeletons') continue;

                    const taskPath = path.join(tasksPath, taskId);
                    const metadataPath = path.join(taskPath, 'task_metadata.json');

                    try {
                        const stats = await fs.stat(taskPath);
                        if (!stats.isDirectory()) continue;

                        const files = await fs.readdir(taskPath);
                        if (files.length === 0) continue;

                        try {
                            await fs.access(metadataPath);
                        } catch {
                            // #3661 : ne réparer que si une conversation exploitable existe —
                            // un dossier réduit à un ui_messages.json de 0 octet produirait un
                            // squelette vide dont le repair écrirait task_metadata.json.
                            let hasUsableConversation = false;
                            for (const convFile of ['ui_messages.json', 'api_conversation_history.json']) {
                                if (!files.includes(convFile)) continue;
                                const st = await fs.stat(path.join(taskPath, convFile)).catch(() => null);
                                if (st && st.size > 0) { hasUsableConversation = true; break; }
                            }
                            if (hasUsableConversation) tasksToRepair.push({ taskId, taskPath });
                        }
                    } catch (error) {
                        console.debug(`[Auto-Repair] Erreur lors de l'analyse de ${taskId}:`, error);
                    }
                }
            } catch (error) {
                console.warn(`[Auto-Repair] ⚠️ Erreur lors de la lecture de ${tasksPath}:`, error);
            }
        }

        if (tasksToRepair.length === 0) {
            console.log('[Auto-Repair] ✅ Tous les squelettes sont cohérents. Scan terminé.');
            return;
        }

        // #1072 FIX: Cap the number of tasks to repair at startup
        const totalFound = tasksToRepair.length;
        if (tasksToRepair.length > MAX_PROACTIVE_REPAIR_TASKS) {
            console.log(`[Auto-Repair] ⚠️ ${totalFound} tâches trouvées, limitées à ${MAX_PROACTIVE_REPAIR_TASKS} (le reste sera traité par le worker périodique)`);
            tasksToRepair.length = MAX_PROACTIVE_REPAIR_TASKS;
        }

        console.log(`[Auto-Repair] 📋 Trouvé ${totalFound} tâches nécessitant une réparation, traitement de ${tasksToRepair.length}.`);

        // 2. Traiter la réparation en parallèle (avec une limite)
        const concurrencyLimit = 5;
        let processedCount = 0;
        let stoppedByMemoryPressure = false;
        for (let i = 0; i < tasksToRepair.length; i += concurrencyLimit) {
            const batch = tasksToRepair.slice(i, i + concurrencyLimit);
            await Promise.all(batch.map(async (task) => {
                try {
                    const skeleton = await RooStorageDetector.analyzeConversation(task.taskId, task.taskPath);
                    if (skeleton && skeleton.metadata) {
                        const metadataFilePath = path.join(task.taskPath, 'task_metadata.json');
                        await fs.writeFile(metadataFilePath, JSON.stringify(skeleton.metadata, null, 2), 'utf-8');
                        repairedCount++;
                    } else {
                        console.debug(`[Auto-Repair] ⚠️ Impossible de générer le squelette pour ${task.taskId}`);
                    }
                } catch (e) {
                     console.debug(`[Auto-Repair] ❌ Échec de réparation pour ${task.taskId}:`, e);
                }
            }));
            processedCount = i + batch.length;
            console.log(`[Auto-Repair] 📊 Lot traité, ${repairedCount}/${tasksToRepair.length} réparées jusqu'à présent...`);

            // #975 OOM FIX: Memory pressure guard — stop repair if heap exceeds 1.5 GB
            const memUsage = process.memoryUsage();
            if (memUsage.heapUsed > 1.5 * 1024 * 1024 * 1024) {
                console.warn(`[Auto-Repair] ⚠️ Memory pressure detected (${Math.round(memUsage.heapUsed / 1024 / 1024)}MB heap used). Pausing repair — ${tasksToRepair.length - processedCount} tasks remaining.`);
                stoppedByMemoryPressure = true;
                break;
            }
        }

        // #975 OOM FIX: Hint GC after heavy repair loop
        if (global.gc) {
            global.gc();
        }

        if (stoppedByMemoryPressure) {
            console.log(`[Auto-Repair] ⚠️ Scan interrompu par pression mémoire. ${repairedCount} métadonnées réparées sur ${tasksToRepair.length} prévues.`);
        } else {
            console.log(`[Auto-Repair] ✅ Scan terminé. ${repairedCount} métadonnées réparées avec succès.`);
        }

    } catch (error) {
        console.error('[Auto-Repair] ❌ Erreur critique lors du scan:', error);
    }
}

/**
 * #604: Discover and load Claude Code sessions into the conversation cache
 * Scans ~/.claude/projects/ for JSONL files and creates skeletons
 */
export async function loadClaudeCodeSessions(conversationCache: Map<string, SkeletonHeader>): Promise<void> {
    try {
        const { ClaudeStorageDetector } = await import('../utils/claude-storage-detector.js');
        const locations = await ClaudeStorageDetector.detectStorageLocations();

        if (locations.length === 0) {
            console.log('[Claude] No Claude Code project directories found');
            return;
        }

        let loaded = 0;
        let projectDirs = 0;
        // P3 fix: per-session taskIds (`claude-{project}--{sessionUuid}`) match the
        // skeleton refresh worker (background-services.ts line ~512) and TaskIndexer
        // path resolution (#937). The previous per-project format (`claude-{project}`)
        // produced orphan skeletons never resolved by the indexer.
        for (const location of locations) {
            projectDirs++;
            try {
                const files = (await fs.readdir(location.projectPath)).filter(f => f.endsWith('.jsonl'));
                if (files.length === 0) continue;
                const projectBasename = path.basename(location.projectPath);

                for (const file of files) {
                    const sessionUuid = file.replace(/\.jsonl$/, '');
                    const taskId = `claude-${projectBasename}--${sessionUuid}`;

                    if (conversationCache.has(taskId)) continue;

                    try {
                        const skeleton = await ClaudeStorageDetector.analyzeConversation(
                            taskId, location.projectPath
                        );
                        if (skeleton && (skeleton.sequence ?? []).length > 0) {
                            if (!skeleton.metadata) skeleton.metadata = {} as any;
                            skeleton.metadata.source = 'claude-code'; // Qdrant filtering
                            skeleton.metadata.dataSource = 'claude';  // indexTaskInQdrant() source detection
                            conversationCache.set(taskId, toHeader(skeleton));
                            // #692: dual-write the FULL skeleton (not the cached header) to the unified store
                            dualWriteConversationToStore(taskId, skeleton).catch(() => {});
                            loaded++;
                        }
                    } catch (error) {
                        console.warn(`[Claude] Failed to load session ${taskId}:`, error);
                    }
                }
            } catch (error) {
                console.warn(`[Claude] Failed to read project dir ${location.projectPath}:`, error);
            }
        }

        console.log(`[Claude] Loaded ${loaded} Claude Code sessions into cache (from ${projectDirs} project dirs)`);
    } catch (error) {
        console.warn('[Claude] Claude Code session discovery failed (non-blocking):', error);
    }
}

/**
 * #1953: Clean up stale .tmp and .lock orphan files in shared-state directories.
 * ADR 008 made HeartbeatService entirely in-memory — the heartbeats/ directory
 * still contains .tmp files from the pre-ADR 008 disk-based system.
 * Also cleans stale .lock files from interrupted FileLockManager operations.
 */
async function cleanupStaleTempFiles(): Promise<void> {
    const sharedPath = process.env.ROOSYNC_SHARED_PATH;
    if (!sharedPath) return;

    const dirsToClean = ['heartbeats', 'presence', 'dashboards'];
    let totalRemoved = 0;

    for (const dir of dirsToClean) {
        const dirPath = path.join(sharedPath, dir);
        try {
            const entries = await fs.readdir(dirPath);
            for (const entry of entries) {
                if (entry.endsWith('.tmp') || entry.endsWith('.lock') || /^\.tmp-/.test(entry)) {
                    try {
                        await fs.unlink(path.join(dirPath, entry));
                        totalRemoved++;
                    } catch { /* already gone — ignore */ }
                }
            }
        } catch { /* directory missing or inaccessible — skip */ }
    }

    if (totalRemoved > 0) {
        console.log(`[#1953] Cleaned ${totalRemoved} stale .tmp/.lock files from shared state`);
    }
}

/** #883: Interval for skeleton refresh worker (2 minutes) */
export const SKELETON_REFRESH_INTERVAL_MS = 2 * 60 * 1000;

/**
 * #2427: bring up the leader-only startup stack — auto-réparation then Worker B
 * (`initializeQdrantIndexingService`: consistency pass + outdated-index scan + the
 * #2352 per-tick indexing process). Runs EXACTLY ONCE per process, from whichever
 * of its two call sites fires first: the boot leader branch, or the tick's
 * `became-leader` transition (a mid-run leader refreshed skeletons but never
 * indexed before #2427 — Worker B was boot-leader-only, so it died with the boot
 * leader and nothing ever restarted it). The guard keeps a boot leader that steps
 * down and re-becomes leader from re-paying the startup scans (the N× cost #3661
 * removed). Worker B's own #2352 election dedupes across processes as before.
 */
function bringUpLeaderStackOnce(state: ServerState): void {
    if (state.leaderStackStarted) return;
    state.leaderStackStarted = true;

    // Auto-réparation proactive: fire-and-forget with timeout
    startProactiveMetadataRepair().catch((error: any) => {
        console.warn('[Auto-Repair] Background repair failed (non-blocking):', error?.message || error);
    });

    // Niveau 2: Initialisation du service d'indexation Qdrant asynchrone (Worker B)
    initializeQdrantIndexingService(state).catch((error: any) => {
        console.warn('[Qdrant] Background indexing init failed (non-blocking):', error?.message || error);
    });
}

/**
 * #883 Worker A: Periodic incremental skeleton refresh
 * Scans for tasks modified since last check and updates skeletons in cache.
 * When a skeleton is updated (lastActivity changes), queues it for Qdrant indexation.
 */
export function startSkeletonRefreshWorker(state: ServerState): void {
    if (state.skeletonRefreshInterval) {
        clearInterval(state.skeletonRefreshInterval);
    }

    state.skeletonRefreshInterval = setInterval(async () => {
        try {
            // #3661: renew the Worker A lock on EVERY tick, and step down if the
            // renewal fails. The lock's stale threshold (10 min) is 5× this 2-min
            // cadence, so a boot-only acquisition goes stale while its leader is
            // still alive — a later starter then steals it and runs a second
            // refresh/repair/startup-scan stack, i.e. the N× cost this PR exists
            // to remove. Same shape as the #2352 Qdrant leader at the indexing
            // tick; a follower returns before doing any work.
            //
            // Only TRANSITIONS are logged: 'follower' is the steady state on every
            // one of the N processes (and was already announced at boot), so
            // logging it each tick would flood the output it is meant to serve.
            const leadership = await ensureWorkerALeadershipForTick(state);
            if (leadership === 'became-leader') {
                console.log(`🔑 [WorkerA-Lead] PID ${process.pid} became Worker A leader (mid-run election)`);
                // #2427: a mid-run leader must run what a boot leader runs. This
                // process was a follower at boot, so Worker B never started on it —
                // without this it would refresh skeletons forever but never index.
                // No-op for a process that already paid the stack (guard inside).
                bringUpLeaderStackOnce(state);
            } else if (leadership === 'stepped-down') {
                console.warn(`⚠️ [WorkerA-Lead] PID ${process.pid} lost leadership (lock stolen). Stepped down; retrying next tick.`);
            }
            if (leadership === 'follower' || leadership === 'stepped-down') {
                return;
            }

            const startTime = Date.now();
            // #596: ROO_INDEX_FORCE forces a full rescan (bypass mtime incremental filter)
            // so previously unseen files (e.g., old Claude Code sessions) get discovered.
            const forceRescan = process.env.ROO_INDEX_FORCE === '1' || process.env.ROO_INDEX_FORCE === 'true';
            const lastCheck = forceRescan ? 0 : (state.lastSkeletonRefreshAt || 0);
            // #2427 defect B: the Claude scan is gated on its OWN cursor (persisted only
            // when the tick's Claude dual-writes all succeeded), NOT on the shared one.
            // This makes the Claude scan retry any session whose dual-write failed, instead
            // of permanently losing it behind an unconditionally-advanced cursor.
            const lastClaudeCheck = forceRescan ? 0 : (state.lastClaudeRefreshAt || 0);
            // #2427 defect B: collect the Claude dual-write promises so the tick can decide
            // whether the Claude cursor is safe to advance. Roo writes stay fire-and-forget
            // (their cursor semantics are unchanged and out of this defect's scope).
            // #5616: each write carries its taskId — a refusal is named in the log
            // and, for `deterministic`, in the Worker A status.
            const claudeWrites: Array<{ taskId: string; result: Promise<DualWriteResult> }> = [];
            let claudeScannedCount = 0;
            let updatedCount = 0;
            let newCount = 0;

            // --- Scan Roo tasks ---
            const storageLocations = await RooStorageDetector.detectStorageLocations();
            for (const location of storageLocations) {
                try {
                    const tasksDir = path.join(location, 'tasks');
                    const entries = await fs.readdir(tasksDir, { withFileTypes: true });

                    for (const entry of entries) {
                        if (!entry.isDirectory() || entry.name === '.skeletons') continue;

                        try {
                            // Check if api_conversation_history.json was modified since last scan
                            const historyPath = path.join(tasksDir, entry.name, 'api_conversation_history.json');
                            const stat = await fs.stat(historyPath);
                            const mtimeMs = stat.mtime.getTime();

                            if (mtimeMs <= lastCheck) continue; // Not modified since last check

                            const existingSkeleton = state.conversationCache.get(entry.name);
                            const existingLastActivity = existingSkeleton?.metadata?.lastActivity
                                ? new Date(existingSkeleton.metadata.lastActivity).getTime()
                                : 0;

                            // Only rebuild if the file is actually newer than our cached skeleton
                            if (mtimeMs > existingLastActivity) {
                                const taskPath = path.join(tasksDir, entry.name);
                                const skeleton = await RooStorageDetector.analyzeConversation(entry.name, taskPath);
                                if (skeleton) {
                                    const newHeader = toHeader(skeleton);
                                    // #1984: Preserve existing indexingState when refreshing
                                    // analyzeConversation may not carry indexingState from .skeleton files
                                    if (existingSkeleton?.metadata?.indexingState && !newHeader.metadata?.indexingState) {
                                        if (!newHeader.metadata) newHeader.metadata = {} as any;
                                        newHeader.metadata.indexingState = existingSkeleton.metadata.indexingState;
                                    }
                                    state.conversationCache.set(entry.name, newHeader);
                                    // #692: dual-write the FULL skeleton (in scope above) to the unified store.
                                    // The cache holds a toHeader() partial; the dual-write needs the complete skeleton.
                                    dualWriteConversationToStore(entry.name, skeleton).catch(() => {});
                                    // Queue for Qdrant indexation if lastActivity > lastIndexedAt
                                    // #2227: Use newHeader (not skeleton) — skeleton doesn't carry indexingState
                                    const lastIndexed = newHeader.metadata?.indexingState?.lastIndexedAt;
                                    const indexStatus = newHeader.metadata?.indexingState?.indexStatus;
                                    // P2 fix: in FORCE mode, skip tasks already indexed success whose
                                    // file hasn't changed since lastIndexedAt — otherwise this worker
                                    // re-queues identical tasks every 2 min, producing the
                                    // EMB-METRICS called=0 enqueue/dequeue cycle (preflight dedup
                                    // skips them all, markIndexingSuccess refreshes the timestamp,
                                    // next cycle re-queues again).
                                    // #2766 S2+: All dead-letter + perm-failed guards consolidated
                                    // into shouldRequeueForRefresh() for unit-testability.
                                    const lastActivityMs = new Date(newHeader.metadata.lastActivity).getTime();
                                    const shouldRequeue = shouldRequeueForRefresh({
                                        taskId: entry.name,
                                        state,
                                        indexStatus,
                                        lastIndexed,
                                        fileMtimeMs: mtimeMs,
                                        lastActivityMs,
                                        forceRescan,
                                    });
                                    // #4352: a task found by this LOCAL scan is indexed here — no fleet hash gate.
                                    if (shouldRequeue) {
                                        noteIndexEnqueue(state);
                                        state.qdrantIndexQueue.add(entry.name);
                                    }
                                    if (existingSkeleton) { updatedCount++; } else { newCount++; }
                                }
                            }
                        } catch {
                            // Skip individual task errors (file not found, etc.)
                        }
                    }
                } catch {
                    // Skip storage location errors
                }
            }

            // --- Scan Claude Code sessions ---
            try {
                const { ClaudeStorageDetector } = await import('../utils/claude-storage-detector.js');
                const claudeLocations = await ClaudeStorageDetector.detectStorageLocations();
                const seenProjects = new Set<string>();

                for (const location of claudeLocations) {
                    if (seenProjects.has(location.projectPath)) continue;
                    seenProjects.add(location.projectPath);

                    try {
                        const files = (await fs.readdir(location.projectPath)).filter(f => f.endsWith('.jsonl'));
                        for (const file of files) {
                            try {
                                const filePath = path.join(location.projectPath, file);
                                const stat = await fs.stat(filePath);
                                // #2427 defect B: gate on the Claude cursor, not the shared one.
                                if (stat.mtime.getTime() <= lastClaudeCheck) continue;
                                claudeScannedCount++;

                                // #937 FIX: Use project-dir--UUID format so TaskIndexer can resolve the path
                                const projectBasename = path.basename(location.projectPath);
                                const sessionUuid = file.replace('.jsonl', '');
                                const taskId = `claude-${projectBasename}--${sessionUuid}`;
                                const existingSkeleton = state.conversationCache.get(taskId);
                                const existingLastActivity = existingSkeleton?.metadata?.lastActivity
                                    ? new Date(existingSkeleton.metadata.lastActivity).getTime()
                                    : 0;

                                if (stat.mtime.getTime() > existingLastActivity) {
                                    const skeleton = await ClaudeStorageDetector.analyzeConversation(taskId, location.projectPath);
                                    if (skeleton && (skeleton.sequence ?? []).length > 0) {
                                        if (!skeleton.metadata) skeleton.metadata = {} as any;
                                        // #2427 defect A: without metadata.source, dual-write defaults
                                        // harness back to 'roo' (DO UPDATE harness = EXCLUDED.harness —
                                        // last writer wins). Exact mirror of loadClaudeCodeSessions.
                                        skeleton.metadata.source = 'claude-code'; // Qdrant filtering
                                        skeleton.metadata.dataSource = 'claude';
                                        const newHeader = toHeader(skeleton);
                                        // #1984: Preserve existing indexingState when refreshing
                                        if (existingSkeleton?.metadata?.indexingState && !newHeader.metadata?.indexingState) {
                                            if (!newHeader.metadata) newHeader.metadata = {} as any;
                                            newHeader.metadata.indexingState = existingSkeleton.metadata.indexingState;
                                        }
                                        state.conversationCache.set(taskId, newHeader);
                                        // #692: dual-write the FULL Claude skeleton (in scope above) to the unified store.
                                        // The cache holds a toHeader() partial; the dual-write needs the complete skeleton.
                                        // #2427 defect B: collect the promise (result-read) instead of pure
                                        // fire-and-forget, so a failed write freezes the Claude cursor and the
                                        // session is retried next tick instead of being permanently lost.
                                        claudeWrites.push({
                                            taskId,
                                            result: dualWriteConversationToStore(taskId, skeleton).catch(() => ({ ok: false })),
                                        });
                                        // #2227: Use newHeader (not skeleton) — skeleton doesn't carry indexingState
                                        const lastIndexed = newHeader.metadata?.indexingState?.lastIndexedAt;
                                        const indexStatus = newHeader.metadata?.indexingState?.indexStatus;
                                        // P2 fix + #2766 S2+ dead-letter guard (same as Roo branch).
                                        // Consolidated via shouldRequeueForRefresh() for testability.
                                        const lastActivityMs = new Date(newHeader.metadata.lastActivity).getTime();
                                        const shouldRequeue = shouldRequeueForRefresh({
                                            taskId,
                                            state,
                                            indexStatus,
                                            lastIndexed,
                                            fileMtimeMs: stat.mtime.getTime(),
                                            lastActivityMs,
                                            forceRescan,
                                        });
                                        // #4352: a session found by this LOCAL scan is indexed here — no fleet hash gate.
                                        if (shouldRequeue) {
                                            noteIndexEnqueue(state);
                                            state.qdrantIndexQueue.add(taskId);
                                        }
                                        if (existingSkeleton) { updatedCount++; } else { newCount++; }
                                    }
                                }
                            } catch {
                                // Skip individual file errors
                            }
                        }
                    } catch {
                        // Skip project dir errors
                    }
                }
            } catch {
                // Claude detection not critical
            }

            // #4352 g9: changes held back by the minimum reindex interval come due here.
            for (const taskId of findHeldChangesDue(state)) {
                noteIndexEnqueue(state);
                state.qdrantIndexQueue.add(taskId);
            }

            // #2427 defect B: settle the tick's Claude dual-writes BEFORE persisting any
            // cursor. The Claude cursor advances ONLY if every write succeeded; a single
            // failure freezes it so the failed session(s) re-scan (and retry the write)
            // on the next tick. This replaces the unconditional cursor advance that
            // permanently lost every session scanned during a PG outage / misconfig.
            const claudeResults = await Promise.all(claudeWrites.map((w) => w.result));
            // #5616: three outcomes, three treatments.
            //  - written (or a legacy `undefined`): done.
            //  - `deterministic`: PostgreSQL refused the payload itself (class 22
            //    data error); the same rows would be refused at every tick. Freezing
            //    the cursor for it would hold back every other Claude session
            //    forever, so it is NOT a freeze: the session is named in the log and
            //    in the Worker A status, the cursor advances, and the session is
            //    retried only when its transcript changes (new mtime past the cursor).
            //  - any other `ok:false` — `exhausted`, `breaker-skip`, a reasonless
            //    failure or a thrown call: the store is away. Freeze and retry next tick.
            const claudeFailed: Array<{ taskId: string; reason?: string; error?: string }> = [];
            const claudeDeterministic: string[] = [];
            const deterministicNow: Record<string, string> = { ...(state.deterministicRefusedClaudeSessions ?? {}) };
            // #5616 review: a fourth, distinct record — `ok:true` with `held > 0` means the
            // #5312 split held some message rows (statement budget spent, nothing refused).
            // The write succeeded: the cursor advances, and the session is named on its own
            // held line + in the Worker A status so it cannot be mistaken for a refusal.
            const claudeHeld: string[] = [];
            const heldNow: Record<string, string> = { ...(state.heldClaudeSessions ?? {}) };
            claudeResults.forEach((r, index) => {
                const taskId = claudeWrites[index].taskId;
                if (!(r && typeof r === 'object' && r.ok === false)) {
                    delete deterministicNow[taskId];
                    const held = r && typeof r === 'object' && typeof (r as { held?: unknown }).held === 'number'
                        ? (r as { held: number }).held : 0;
                    if (held > 0) {
                        claudeHeld.push(taskId);
                        heldNow[taskId] = new Date().toISOString();
                    } else {
                        delete heldNow[taskId];
                    }
                    return;
                }
                delete heldNow[taskId];
                if (r.reason === 'deterministic') {
                    claudeDeterministic.push(taskId);
                    deterministicNow[taskId] = new Date().toISOString();
                    return;
                }
                claudeFailed.push({ taskId, reason: r.reason, error: r.error });
            });
            state.deterministicRefusedClaudeSessions = deterministicNow;
            state.heldClaudeSessions = heldNow;

            state.lastSkeletonRefreshAt = startTime;
            if (claudeFailed.length === 0) {
                state.lastClaudeRefreshAt = startTime;
                persistIndexerCursor(startTime, startTime);
            } else {
                // Freeze the Claude cursor at its prior value; persist the shared Roo cursor
                // alone so the Roo scan still advances. Next tick re-scans Claude from the
                // frozen point and retries the failed write(s).
                persistIndexerCursor(startTime, state.lastClaudeRefreshAt ?? 0);
                console.warn(
                    `[Skeleton-Worker] ${claudeFailed.length}/${claudeWrites.length} Claude dual-write(s) failed — ` +
                    `Claude cursor frozen at ${state.lastClaudeRefreshAt ?? 0} (will retry next tick): ` +
                    claudeFailed.map((f) => `${f.taskId} (${f.reason ?? `error: ${f.error ?? 'unknown'}`})`).join(', ')
                );
            }
            if (claudeDeterministic.length > 0) {
                console.warn(
                    `[Skeleton-Worker] ${claudeDeterministic.length} Claude dual-write(s) refused for good (deterministic) — ` +
                    `Claude cursor NOT frozen; retried only when the transcript changes: ${claudeDeterministic.join(', ')}`
                );
            }
            if (claudeHeld.length > 0) {
                console.warn(
                    `[Skeleton-Worker] ${claudeHeld.length} Claude dual-write(s) left message rows held (statement budget spent; not refused) — ` +
                    `Claude cursor NOT frozen; heal with --task: ${claudeHeld.join(', ')}`
                );
            }
            const elapsed = Date.now() - startTime;

            if (updatedCount > 0 || newCount > 0) {
                console.log(`[Skeleton-Worker] Refresh: ${newCount} new, ${updatedCount} updated, ${state.qdrantIndexQueue.size} queued for Qdrant (${elapsed}ms)`);

                // #1110: Regenerate skeleton index for fast next-startup
                saveSkeletonIndex(state.conversationCache).catch((err: any) => {
                    console.warn('[Skeleton-Worker] Index save failed (non-blocking):', err?.message || err);
                });
            }
        } catch (error) {
            console.error('[Skeleton-Worker] Error during refresh:', error);
        } finally {
            // #5324: only the leader's appends make the machine's population, so only
            // the leader publishes — guarded by the flag because a follower and a
            // stepped-down leader return above and must never overwrite the leader's
            // counts with their own.
            if (state.isWorkerALeader) {
                await writeWorkerAStatus(state.machineId, state.deterministicRefusedClaudeSessions ?? {}, state.heldClaudeSessions ?? {});
            }
        }
    }, SKELETON_REFRESH_INTERVAL_MS);

    // #1110: Generate initial index after first population
    // Wait 30s for background loading to complete, then save index
    setTimeout(() => {
        if (state.conversationCache.size > 0) {
            saveSkeletonIndex(state.conversationCache).catch((err: any) => {
                console.warn('[Skeleton-Worker] Initial index save failed:', err?.message || err);
            });
        }
    }, 30_000);

    console.log(`🔄 Worker A (skeleton refresh) started — interval: ${SKELETON_REFRESH_INTERVAL_MS / 1000}s`);
}

/**
 * Initialise les services background
 *
 * #1110 FIX: ZERO blocking I/O at startup.
 *  - BLOCKING PHASE: Nothing. Server is ready instantly.
 *  - ALL I/O is non-blocking: skeleton index, Claude sessions, repair, Qdrant, heartbeat.
 *  - The skeleton index is loaded lazily on first tool call that needs it
 *    (via ensureSkeletonCacheLoaded), not at startup.
 */
export async function initializeBackgroundServices(state: ServerState): Promise<void> {
    try {
        console.log('🚀 Initialisation des services background (zero blocking I/O)...');

        // #1747 — Activate skeleton-cache Tier 2 (Claude local) and Tier 3 (GDrive archives).
        // Default ON; rollback via SKELETON_CLAUDE_TIER=false / SKELETON_ARCHIVE_TIER=false in .env.
        const enableClaudeTier = process.env.SKELETON_CLAUDE_TIER !== 'false';
        const enableArchiveTier = process.env.SKELETON_ARCHIVE_TIER !== 'false';
        // #3661 — Effective prewarm decision. Default OFF: a host pre-warms only when the
        // machine opts in with `SKELETON_PREWARM=true`, and `ROO_AUTO_DISABLE_PREWARM=1`
        // still forces it off. The opt-out was per machine and never reached the seats:
        // po-2023 ran 11 hosts at 3.5-3.9 GB each (27/10), and the memory starvation took
        // its WSL VM down. Tiers stay enabled either way; prewarm only controls the eager
        // hydration. Lazy access to Tier 2/3 remains via awaitFreshnessWithBudget
        // (graceful degrade to local results + notice).
        const explicitPrewarm = process.env.SKELETON_PREWARM;
        const autoDisable = process.env.ROO_AUTO_DISABLE_PREWARM === '1' || process.env.ROO_AUTO_DISABLE_PREWARM === 'true';
        const prewarmOptIn = explicitPrewarm === 'true' || explicitPrewarm === '1';
        const enablePrewarm = prewarmOptIn && !autoDisable;
        SkeletonCacheService.configure({ enableClaudeTier, enableArchiveTier });
        const prewarmReason = autoDisable
            ? 'ROO_AUTO_DISABLE_PREWARM=1'
            : prewarmOptIn
                ? `SKELETON_PREWARM=${explicitPrewarm}`
                : explicitPrewarm === 'false'
                    ? 'SKELETON_PREWARM=false'
                    : 'default-OFF';
        console.log(`🗂️  Skeleton cache tiers: Tier1=ON Tier2=${enableClaudeTier ? 'ON' : 'OFF'} Tier3=${enableArchiveTier ? 'ON' : 'OFF'} prewarm=${enablePrewarm ? 'ON' : 'OFF'} (reason: ${prewarmReason})`);

        // #3661 — Boot instrumentation: emits a single-line JSON snapshot of boot decisions
        // when ROO_INSTRUMENT_BOOT=1 is set on the machine. Useful for A/B measurement across
        // N client processes on the same host. See `docs/harness/reference/skeleton-cache-multiplicity.md`.
        if (process.env.ROO_INSTRUMENT_BOOT === '1' || process.env.ROO_INSTRUMENT_BOOT === 'true') {
            try {
                const instrLine = JSON.stringify({
                    ts: new Date().toISOString(),
                    event: 'boot',
                    pid: process.pid,
                    machineId: state.machineId,
                    prewarm: enablePrewarm,
                    prewarmReason,
                    workerALeader: false, // set later when election runs
                    qdrantLeader: false,  // set later when election runs
                    tiers: { tier1: true, tier2: enableClaudeTier, tier3: enableArchiveTier },
                    autoDisablePrewarm: autoDisable,
                });
                console.log(`[BOOT-INSTR] ${instrLine}`);
            } catch {
                /* instrumentation is non-critical */
            }
        }

        // Tier 3 cold-start: pre-warm SkeletonCacheService (incl. Tier 3 GDrive archives)
        // in background. The archive tier was ONLY loaded lazily on the first
        // includeArchives:true call — cold-loading ~11k archives synchronously inside the
        // 30s conversation_browser timeout (TIMEOUT on first cross-machine browse).
        // Warming it here (fire-and-forget) lets the first includeArchives call find the
        // cache ready, or await the in-progress load via awaitFreshnessWithBudget (which
        // degrades gracefully to local results + notice instead of hard-failing).
        //
        // The pre-warm is a LATENCY optimization, and its cost is paid PER HOST: every MCP
        // host hydrates its own private copy of the same corpus. Measured on ai-01 (A/B,
        // same instrument, 70 s after boot): 3217 MB with both tiers pre-warmed, 1092 MB
        // without Tier 3, 142 MB with neither -- i.e. Tier 3 = 2125 MB/host, Tier 2 =
        // 950 MB/host, while the MCP server itself is 142 MB. On a machine running many
        // concurrent hosts (ai-01: 30 hosts = 72 GB of private commit) the trade stops
        // making sense: 2.1 GB resident in every host to save ~30 s once, on the first
        // cross-machine browse.
        //
        // SKELETON_PREWARM=false skips ONLY the eager hydration. The tiers stay ENABLED --
        // configure() above is untouched, so the #1747 visibility fix is preserved -- and
        // load lazily on first use via awaitFreshnessWithBudget, which degrades to local
        // results + notice rather than failing. Default is OFF: a machine opts in with
        // SKELETON_PREWARM=true.
        if (enablePrewarm) {
            SkeletonCacheService.getInstance().warmCache().catch((err: any) => {
                console.warn('[Skeleton-Worker] Skeleton cache pre-warm failed (non-blocking):', err?.message || err);
            });
        }

        // ===== ALL NON-BLOCKING (fire-and-forget) =====

        // Fuite po-2025 : hydrater le curseur persiste AVANT tout worker. Sans cela,
        // un chargement initial lent/rejete laisse lastSkeletonRefreshAt=0 et le worker
        // de 2 min re-analyse tout a chaque tick (boucle 11 Mo/s disque).
        if (!state.lastSkeletonRefreshAt) {
            const cursors = await loadPersistedIndexerCursors();
            state.lastSkeletonRefreshAt = cursors.lastSkeletonRefreshAt;
            // #2427 defect B: hydrate the Claude cursor too (0 for pre-#2427 files →
            // the first tick runs a one-time Claude catch-up scan).
            state.lastClaudeRefreshAt = cursors.lastClaudeRefreshAt;
        }

        // #3661: Worker A leader-election (skeleton refresh + startup scans).
        // Distinct lock from #2352's Qdrant indexing — separate cycles so an indexing
        // leader crash does not paralyse the refresh, and vice-versa. Without this,
        // every MCP process on a high-multiplicity machine runs the SAME 2-min refresh
        // + the SAME startup scans N times — paying N× disk I/O and N× queue contention.
        //
        // Fail-closed: if the lock acquisition fails for an unexpected reason, we treat
        // this process as a follower and skip Worker A (coherent with #2352 convention).
        // Followers observe state writes from the leader via the unified store; they
        // do not run the leader-only startup scans. They DO arm the refresh interval
        // (#2427 — see the arming branch below).
        //
        // #2427: the election runs BEFORE the background skeleton load attaches its
        // .then: that callback stamps the cursor leader-only, so isWorkerALeader must
        // already be final when it fires — otherwise a fast-resolving load could race
        // the election's await and observe the default follower state.
        try {
            state.isWorkerALeader = await tryAcquireWorkerALeaderLock(state.machineId);
            if (state.isWorkerALeader) {
                console.log(`🔑 [WorkerA-Lead] PID ${process.pid} is Worker A leader — refresh + startup scans`);
            } else {
                console.log(`🔄 [WorkerA-Lead] PID ${process.pid} is Worker A follower — startup scans skipped (machine-local dedup)`);
            }
        } catch (error: any) {
            console.warn(`⚠️ [WorkerA-Lead] Election failed for PID ${process.pid}: ${error?.message || error}. Treating as follower (fail-closed).`);
            state.isWorkerALeader = false;
        }

        // #3661: Boot instrumentation for the Worker A election outcome.
        if (process.env.ROO_INSTRUMENT_BOOT === '1' || process.env.ROO_INSTRUMENT_BOOT === 'true') {
            try {
                console.log(`[BOOT-INSTR] ${JSON.stringify({
                    ts: new Date().toISOString(),
                    event: 'worker-a-election',
                    pid: process.pid,
                    machineId: state.machineId,
                    isWorkerALeader: state.isWorkerALeader,
                })}`);
            } catch {
                /* non-critical */
            }
        }

        // Load skeleton index in background — first tool call that needs it
        // will find it already loaded (or will trigger lazy load via ensureSkeletonCacheLoaded)
        loadSkeletonsFromDisk(state.conversationCache).then(() => {
            // Mark refresh timestamp AFTER index is loaded, so the first worker tick
            // only picks up tasks modified AFTER this point — NOT all 7620 tasks.
            // Without this, lastSkeletonRefreshAt=0 causes the worker to re-analyze everything.
            //
            // #2427: LEADER-ONLY, with the Claude cursor riding along. A follower
            // writing here would (a) stamp a cursor AHEAD of the leader's real one —
            // a later mid-run leader hydrating from the file would skip every task
            // changed in between — and (b) send lastClaudeRefreshAt back to its
            // boot-time value (the pre-defect-B erase, reborn at boot). The
            // election ran before this load was attached, so isWorkerALeader is final.
            if (state.isWorkerALeader) {
                state.lastSkeletonRefreshAt = Date.now();
                persistIndexerCursor(state.lastSkeletonRefreshAt, state.lastClaudeRefreshAt);
            }
            // Once index is loaded, discover Claude sessions too
            // #3661 (grain Tier 2 N×) : la sweep Claude startup échappe à
            // l'élection Worker A ET au prewarm-off — chaque hôte paie un
            // readdir + lecture de chaque .jsonl de chaque projet. Quand le
            // prewarm est désactivé (auto haute-multiplicité ou kill-switch
            // SKELETON_PREWARM=false), sauter AUSSI cette hydratation eager :
            // la visibilité Tier 2 reste assurée par les lectures lazy
            // (#1752 view/view_task_details via findConversationById) et par
            // scanClaudeSessions (list source=claude, TTL 5 min).
            // The Worker A leader still sweeps: the boot catch-up of Claude sessions
            // into Qdrant (scanForOutdatedQdrantIndex, leader-only) iterates this cache,
            // so one host per machine pays the sweep instead of none.
            if (!enablePrewarm && !state.isWorkerALeader) {
                console.log('[Startup] Claude session sweep skipped (prewarm disabled, follower — the Worker A leader carries it; Tier 2 lazy reads preserved)');
                return;
            }
            return loadClaudeCodeSessions(state.conversationCache);
        }).then(async () => {
            // #1747 sub-issue B: Log tier summary after all background loading completes
            const instance = SkeletonCacheService.getInstance();
            const stats = await instance.getCacheTierStats();
            console.log(
                `✅ Skeleton cache loaded: Tier1(Roo)=${stats.tier1_roo} ` +
                `Tier2(Claude)=${stats.config.enableClaudeTier ? stats.tier2_claude : 'OFF'} ` +
                `Tier3(Archives)=${stats.config.enableArchiveTier ? stats.tier3_archives : 'OFF'} ` +
                `— Total: ${stats.total}`
            );

            // #2165 ARCHITECTURE NOTE:
            // Both loadSkeletonsFromDisk and initializeQdrantIndexingService are fire-and-forget
            // at startup (see lines ~598 and ~640). If scanForOutdatedQdrantIndex runs before
            // the skeleton cache populates, totalTasks stays at 0 and indexing stalls forever.
            // This conditional re-scan only fires when the initial scan missed the cache,
            // avoiding unnecessary double-scans on every startup.
            // #3661: gate on isWorkerALeader — the leader already runs scanForOutdatedQdrantIndex
            // in initializeQdrantIndexingService; followers skip the post-load re-scan to avoid N×.
            if (state.conversationCache.size > 0 && state.isQdrantIndexingEnabled
                && state.isWorkerALeader && state.indexingMetrics.totalTasks === 0) {
                try {
                    await scanForOutdatedQdrantIndex(state);
                    console.log(`[Post-Load] Re-scanned ${state.indexingMetrics.totalTasks} skeletons for Qdrant indexing (initial scan missed cache)`);
                } catch (error: any) {
                    console.error('[Post-Load] Re-scan failed, indexing may be incomplete:', error?.message || error);
                }
            }
        }).catch((error: any) => {
            console.warn('[Startup] Background skeleton/Claude load failed (non-blocking):', error?.message || error);
            // Fuite po-2025 : armer le curseur AUSSI en cas de rejet. Le .then() ci-dessus
            // ne s'execute jamais si loadSkeletonsFromDisk rejette — le curseur restait a 0
            // et le worker re-analysait l'integralite des taches a chaque cycle de 2 min.
            // On n'ecrase pas une valeur hydratee plus ancienne (fenetre de rattrapage).
            // #2427: leader-only + both fields, for the same reasons as the success path.
            if (state.isWorkerALeader && !state.lastSkeletonRefreshAt) {
                state.lastSkeletonRefreshAt = Date.now();
                persistIndexerCursor(state.lastSkeletonRefreshAt, state.lastClaudeRefreshAt);
            }
        });

        // Fuite po-2025 : kill-switch dur. ROO_INDEXING_ENABLED=false coupe les DEUX
        // workers d'indexation (refresh squelettes = scan disque + re-analyse, Qdrant =
        // trafic embeddings) — pour les machines a connexion facturee. Defaut : ON.
        if (!state.isQdrantIndexingEnabled) {
            console.log('⛔ [Indexing] ROO_INDEXING_ENABLED=false — skeleton refresh + Qdrant indexing desactivés');
        } else {
            if (state.isWorkerALeader) {
                // #3661/#2427: Leader — the startup stack (auto-réparation + Worker B),
                // exactly once per process; the guard matters because a leader that
                // steps down and re-becomes leader mid-run must not re-pay it.
                bringUpLeaderStackOnce(state);
            } else {
                // #3661: Follower — the STARTUP SCANS stay leader-only (their N× cost
                // is what #3661 removed); followers serve lazy reads only.
                console.log(`🔄 [WorkerA-Lead] Startup scans skipped (follower — leader carries them)`);
            }

            // #883/#2427 Worker A: EVERY process arms the 2-min refresh interval.
            // Its first act is the per-tick election: a follower pays one lock read
            // per tick and returns; on a machine whose boot leader died, a follower
            // STEALS the stale lock and resumes refresh (+ Worker B, via the
            // became-leader transition). Before #2427 this start lived in the
            // leader-only branch, making the stale-steal path in worker-a-lock.ts
            // dead code on every follower — measured live (#2427 c.5974617239):
            // dead-pid lock never stolen, machine leaderless indefinitely.
            startSkeletonRefreshWorker(state);
        }

        // Heartbeat: ADR 008 passive model — no auto-start needed.
        // Every MCP tool call IS the heartbeat. Status derived from timestamps.

        // #1953: Clean up stale .tmp/.lock orphan files from pre-ADR 008 heartbeat system
        cleanupStaleTempFiles().catch(() => { /* non-blocking */ });

        console.log('✅ Services background lancés');
    } catch (error: any) {
        console.error('❌ Erreur lors de l\'initialisation des services background:', error);
        throw error;
    }
}

/**
 * #1987 Phase 3a: Load noise filter blacklist from shared state.
 * File: $ROOSYNC_SHARED_STATE_PATH/qdrant-blacklist.json
 * Format: { "version": 1, "blacklistedTaskIds": ["id1", "id2", ...] }
 * Non-blocking: if file missing or malformed, proceeds with empty blacklist.
 */
async function loadNoiseFilterBlacklist(state: ServerState): Promise<void> {
    try {
        const sharedPath = process.env.ROOSYNC_SHARED_PATH;
        if (!sharedPath) {
            console.log('[NoiseFilter] No ROOSYNC_SHARED_PATH, blacklist disabled');
            return;
        }

        const blacklistPath = path.join(sharedPath, 'qdrant-blacklist.json'); // sharedPath already points to .shared-state
        const content = await fs.readFile(blacklistPath, 'utf8');

        const cleaned = content.charCodeAt(0) === 0xFEFF ? content.slice(1) : content;
        const data = JSON.parse(cleaned);

        if (data.blacklistedTaskIds && Array.isArray(data.blacklistedTaskIds)) {
            state.indexingDecisionService.noiseFilter.loadBlacklist(data.blacklistedTaskIds);
            console.log(`[NoiseFilter] Loaded ${data.blacklistedTaskIds.length} blacklisted task IDs`);
        }
    } catch (error: any) {
        if (error?.code === 'ENOENT') {
            console.log('[NoiseFilter] No blacklist file found, proceeding without blacklist');
        } else {
            console.warn(`[NoiseFilter] Failed to load blacklist: ${error?.message || error}`);
        }
    }
}

/**
 * Initialise le service d'indexation Qdrant asynchrone
 */
async function initializeQdrantIndexingService(state: ServerState): Promise<void> {
    try {
        console.log('🔍 Initialisation du service d\'indexation Qdrant...');

        // #1987 Phase 3a: Load blacklist from shared state
        await loadNoiseFilterBlacklist(state);

        // FIX #1199: Split verification and scanning into separate phases with defensive error handling
        // Phase 1: Verify consistency (non-critical, safe to skip if Qdrant is down)
        try {
            await verifyQdrantConsistency(state);
        } catch (error: any) {
            console.warn('⚠️  Vérification cohérence Qdrant échouée (non-critique):', error?.message || error);
            // Continue anyway - this is not critical for startup
        }

        // Phase 2: Scan for outdated indices (non-critical, safe to skip if Qdrant is down)
        try {
            await scanForOutdatedQdrantIndex(state);
        } catch (error: any) {
            console.warn('⚠️  Scan Qdrant échoué (non-critique):', error?.message || error);
            // Continue anyway - this is not critical for startup
        }

        // Phase 3: Start background process (always safe - doesn't contact Qdrant immediately)
        // #2352: Attempt leader-election at startup
        state.isIndexLeader = await tryAcquireLeaderLock(state.machineId);
        if (state.isIndexLeader) {
            console.log(`🔑 [Leader-Election] PID ${process.pid} is indexing leader at startup`);
        } else {
            console.log(`🔄 [Leader-Election] PID ${process.pid} is follower — will attempt takeover if leader goes stale`);
        }
        // #4352: the hash partition no longer gates indexing (isLocallyIndexable) — say so,
        // instead of announcing a shard that the indexer does not apply.
        const rosterSize = state.fleetRoster?.length ?? 0;
        console.log(`🎯 [Partition] Task-space partition retired (#4352): this machine indexes its own sessions; ROO_FLEET_ROSTER ${rosterSize > 0 ? `= ${rosterSize} machines (mention guard only)` : 'unset'}`);
        startQdrantIndexingBackgroundProcess(state);

        console.log('✅ Service d\'indexation Qdrant initialisé (indexation en arrière-plan activée)');
    } catch (error: any) {
        console.error('⚠️  Erreur lors de l\'initialisation du service d\'indexation Qdrant (non-bloquant):', error?.message || error);
        // Even if this fails, we still want to proceed and let the background process handle it gracefully
        // Fuite po-2025 : respecter le kill-switch sur le chemin d'erreur aussi —
        // l'ancien `= true` dur reactivait l'indexation sur les machines opted-out.
        state.isQdrantIndexingEnabled = process.env.ROO_INDEXING_ENABLED !== 'false';
        console.error('⚠️  Service d\'indexation continuera en arrière-plan avec gestion des erreurs renforcée');
    }
}

/**
 * #1072: Maximum queue size for initial Qdrant indexation scan.
 * Prevents the queue from exploding on machines with massive Qdrant inconsistencies.
 * The background worker processes the queue progressively.
 */
const MAX_INITIAL_INDEX_QUEUE = 500;

/**
 * Scanner pour identifier les squelettes ayant besoin d'une réindexation
 */
async function scanForOutdatedQdrantIndex(state: ServerState): Promise<void> {
    let indexCount = 0;
    let skipCount = 0;
    let retryCount = 0;
    let failedCount = 0;
    let migratedCount = 0;

    console.log(`🔍 Début du scan d'indexation avec mécanisme d'idempotence...`);

    for (const [taskId, skeleton] of state.conversationCache.entries()) {
        state.indexingMetrics.totalTasks++;

        // #4352: index what this machine holds. The #2352 fleet hash dropped 8 tasks in 9:
        // the indexer reads only local files, so a task hashed to another machine was
        // indexed by nobody. Only cold-tier archive skeletons (another machine's files,
        // both markers as in list-conversations) are skipped.
        if (!isLocallyIndexable(skeleton)) {
            skipCount++;
            state.indexingMetrics.skippedTasks++;
            continue;
        }

        // Migration automatique des anciens formats
        if (state.indexingDecisionService.migrateLegacyIndexingState(skeleton)) {
            migratedCount++;
            await saveSkeletonToDisk(skeleton);
        }

        // Décision d'indexation avec nouvelle logique
        const decision = state.indexingDecisionService.shouldIndex(skeleton);

        // Sauvegarder si une migration legacy a eu lieu durant shouldIndex
        if (decision.requiresSave) {
            await saveSkeletonToDisk(skeleton);
            migratedCount++;
        }

        if (decision.shouldIndex) {
            // #1072 FIX: Cap the initial queue size to prevent explosion
            if (state.qdrantIndexQueue.size >= MAX_INITIAL_INDEX_QUEUE) {
                skipCount++;
                continue; // Will be picked up by periodic refresh worker
            }
            noteIndexEnqueue(state);
            state.qdrantIndexQueue.add(taskId);
            if (decision.action === 'retry') {
                retryCount++;
                state.indexingMetrics.retryTasks++;
            } else {
                indexCount++;
            }
        } else {
            skipCount++;
            state.indexingMetrics.skippedTasks++;
            console.log(`[SKIP] ${taskId}: ${decision.reason}`);

            if (skeleton.metadata?.indexingState?.indexStatus === 'failed') {
                failedCount++;
                state.indexingMetrics.failedTasks++;
            }
        }
    }

    // Rapport de scan détaillé
    console.log(`📊 Scan terminé avec mécanisme d'idempotence:`);
    console.log(`   ✅ À indexer: ${indexCount} tâches`);
    console.log(`   🔄 À retenter: ${retryCount} tâches`);
    console.log(`   ⏭️  Skippées: ${skipCount} tâches (anti-fuite)`);
    console.log(`   ❌ Échecs permanents: ${failedCount} tâches`);
    console.log(`   🔄 Migrations legacy: ${migratedCount} tâches`);

    const totalToProcess = indexCount + retryCount;
    if (totalToProcess > 1000) {
        console.log(`⚠️  Queue importante détectée: ${totalToProcess} tâches à traiter`);
        const parsedOpsPerMin = parseInt(process.env.EMBEDDING_OPS_PER_MINUTE || '10', 10);
        // #4352 (a6): same reading as VectorIndexer — non-numeric runs at the default 10, <=0 disables.
        const opsPerMin = Number.isFinite(parsedOpsPerMin) ? parsedOpsPerMin : 10;
        if (opsPerMin <= 0) {
            console.log(`💡 Rate limiting des embeddings désactivé (EMBEDDING_OPS_PER_MINUTE <= 0)`);
        } else {
            console.log(`💡 Traitement progressif avec rate limiting intelligent (${opsPerMin} requêtes d'embeddings/min)`);
            // #4352 (a6): the limit counts embedding requests, and a task sends one or more of them.
            console.log(`⏱️  Temps estimé: au moins ${Math.ceil(totalToProcess / opsPerMin)} minutes (1 requête par tâche)`);
        }
    }

    // Estimation de la bande passante économisée
    const estimatedSavings = skipCount * 50000;
    state.indexingMetrics.bandwidthSaved += estimatedSavings;
    console.log(`💰 Bande passante économisée: ~${Math.round(estimatedSavings / 1024 / 1024)}MB grâce aux skips`);
}

/**
 * Vérifie la cohérence entre les squelettes locaux et l'index Qdrant
 * FIX #1199: Made completely non-blocking - errors don't propagate, just logged as warnings
 */
async function verifyQdrantConsistency(state: ServerState): Promise<void> {
    try {
        const now = Date.now();
        if (now - state.lastQdrantConsistencyCheck < ANTI_LEAK_CONFIG.CONSISTENCY_CHECK_INTERVAL) {
            console.log('⏳ Vérification Qdrant ignorée (dernière < 24h) - Protection anti-fuite');
            return;
        }

        console.log('🔍 Vérification de la cohérence Qdrant vs Squelettes (timeout: 10s)...');

        const taskIndexer = new TaskIndexer();
        const currentHostId = getHostIdentifier();
        console.log(`🖥️  Machine actuelle: ${currentHostId}`);

        let localIndexedCount = 0;
        for (const [taskId, skeleton] of state.conversationCache.entries()) {
            if (skeleton.metadata?.qdrantIndexedAt) {
                localIndexedCount++;
            }
        }

        // FIX #1199: Wrap countPointsByHostOs with timeout to prevent hanging
        let qdrantCount: number | null = null;
        try {
            const countPromise = taskIndexer.countPointsByHostOs(currentHostId);
            qdrantCount = await Promise.race([
                countPromise,
                new Promise<number>((_, reject) =>
                    setTimeout(() => reject(new Error('Qdrant count timeout after 10s')), 10000)
                )
            ]);
        } catch (error: any) {
            console.warn(`⚠️  Impossible de compter les points Qdrant (timeout ou connexion échouée): ${error?.message || error}`);
            // Return gracefully - Qdrant is unreachable, but we don't want to crash the server
            return;
        }

        if (qdrantCount === null) {
            // #4928: no per-host number for this collection — `host_os` carries no payload
            // index, or the read did not complete. The engine's "unknown" estimate is the
            // same for every host, so comparing it warned on every seat. Not a verdict,
            // so the check is not dated either.
            console.log(`⏭️  Cohérence Qdrant-Squelettes non vérifiée : pas de nombre par hôte pour cette collection (champ host_os sans index de payload, ou lecture non aboutie) — #4928`);
            return;
        }

        state.lastQdrantConsistencyCheck = now;

        console.log(`📊 Cohérence Qdrant:`);
        console.log(`   - Squelettes locaux indexés: ${localIndexedCount}`);
        // #4928: countPointsByHostOs asks Qdrant for a cardinality ESTIMATE (exact: false),
        // so this number is approximate -- label it instead of implying a full count.
        console.log(`   - Points Qdrant (machine ${currentHostId}): ${qdrantCount} (estimation)`);

        const discrepancy = Math.abs(localIndexedCount - qdrantCount);
        const threshold = Math.max(50, Math.floor(localIndexedCount * 0.25));

        if (discrepancy > threshold) {
            console.warn(`⚠️  Incohérence détectée: écart de ${discrepancy} entre squelettes et Qdrant`);
            console.log(`📊 Seuil de tolérance: ${threshold} (25% de ${localIndexedCount})`);
            console.log(`✨ Pas d'inquiétude: les tâches manquantes seront indexées par le scan automatique`);
        } else {
            console.log(`✅ Cohérence Qdrant-Squelettes validée (écart acceptable: ${discrepancy})`);
        }

    } catch (error: any) {
        console.warn('⚠️  Erreur lors de la vérification de cohérence Qdrant (non-bloquant):', error?.message || error);
        // Don't re-throw - we want this to be completely non-blocking
    }
}

/** Nombre de tâches traitées par cycle d'indexation (batch processing) */
export const QDRANT_INDEX_BATCH_SIZE = 5;

/**
 * #4352: whether this process indexes Claude Code sessions in the background.
 *
 * On by default; `ROO_INDEX_CLAUDE_SESSIONS=false` (or `0`) opts a machine out.
 * The #1985 sanctuary made it opt-in because resumed sessions duplicated their
 * vectors; #937 (per-session task ids, UUIDv5 chunk ids) and #2369 (contentHash
 * dedup) removed that cause. Opt-in also failed silently: the flag is read per
 * PROCESS while the indexing leader is elected per MACHINE, so a machine indexed
 * its Claude sessions only when a process carrying the flag won the lock. On
 * ai-01 the MCP-Proxy-RSM child won it at boot without the flag (24/10), and
 * mcp-wrapper drops `[SKIP]` lines from stderr, so every skip left no trace.
 */
export function isClaudeSessionIndexingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
    const value = (env.ROO_INDEX_CLAUDE_SESSIONS ?? '').trim().toLowerCase();
    return value !== 'false' && value !== '0';
}

/**
 * #2352: Leader-election for Qdrant indexing.
 * Only one MCP instance per machine runs embeddings at a time.
 * Lock is a machine-local file under os.tmpdir() (keyed by machineId) containing { pid, timestamp }.
 * Stale after LEADER_LOCK_STALE_MS — allows takeover if leader process crashes.
 */
const LEADER_LOCK_STALE_MS = 15 * 60 * 1000; // 15 min (3× the 5-min indexing interval)

/**
 * #2352: Returns the MACHINE-LOCAL leader-lock path for Qdrant indexing.
 *
 * Fix (fleet consensus 2026-06-17, ai-01 sign-off): keyed on `machineId` under
 * `os.tmpdir()`, NOT on `RooStorageDetector.detectStorageLocations()[0]`. The old
 * per-storage-path keying meant every MCP host that detected a DIFFERENT storage
 * location (Roo globalStorage vs Zoo globalStorage, or different client builds)
 * elected itself leader of its own lock file → N concurrent indexers on the ONE
 * shared `roo_tasks_semantic_index` collection → Qdrant congestion collapse.
 * `os.tmpdir()` is machine-local and never GDrive-synced (unlike ROOSYNC_SHARED_PATH,
 * which would replicate the lock cross-machine and re-split leaders) → all hosts on a
 * machine compete for a SINGLE lock regardless of detected storage → exactly one
 * indexing leader per machine (with ROO_FLEET_ROSTER partitioning = one leader per
 * ~1/6 shard fleet-wide, the #2352 intent).
 */
export async function getLeaderLockPath(machineId: string): Promise<string> {
    const safeId = (machineId || 'local').replace(/[^a-z0-9-]/gi, '-').toLowerCase();
    return path.join(os.tmpdir(), `roosync-indexer-leader-${safeId}.lock`);
}

/**
 * #4352 W4 (file ai-01 2026-11-08a, item 2) — machine-local file where the
 * indexing LEADER publishes its queue state, so any follower's `status` can
 * answer "is this machine's queue moving?" (a follower's own queue_size is 0
 * by design — the g3 request file is what carries its work to the leader).
 *
 * Same keying and same reasons as the leader lock: os.tmpdir() is machine-local
 * and never GDrive-synced. Written via tmp+rename so a concurrent reader never
 * observes a truncated JSON. Read by readIndexerQueueStatus (never throws).
 */
export async function getIndexerQueueStatusPath(machineId: string): Promise<string> {
    const safeId = (machineId || 'local').replace(/[^a-z0-9-]/gi, '-').toLowerCase();
    return path.join(os.tmpdir(), `roosync-indexer-status-${safeId}.json`);
}

/** Minimal state slice noteIndexEnqueue touches. ServerState satisfies it, and
 *  so do the narrower tool-level state interfaces (roosync-indexing's
 *  IndexingState) once they carry the optional marker field. */
export interface IndexEnqueueNotable {
    qdrantIndexQueue: Set<string>;
    qdrantIndexOldestEnqueuedAt?: number | null;
}

/** #4352 W4: call before EVERY qdrantIndexQueue.add — stamps the oldest-enqueued
 *  marker when the queue was empty (a marker already set is kept: on a partial
 *  drain the true oldest surviving item is OLDER than the marker, so the marker
 *  stays conservative — never claims younger than reality).
 *  Exported so the tests pin the production marker semantics, not a copy. */
export function noteIndexEnqueue(state: IndexEnqueueNotable): void {
    if (state.qdrantIndexQueue.size === 0) {
        state.qdrantIndexOldestEnqueuedAt = Date.now();
    }
}

/** #4352 W4: best-effort publication of the leader's queue state. Never
 *  throws — observability must not be able to kill the indexing tick.
 *  Exported so the tests check the file this code writes, not a copy. */
export async function writeIndexerQueueStatus(state: ServerState): Promise<void> {
    try {
        const statusPath = await getIndexerQueueStatusPath(state.machineId);
        const payload = {
            machineId: state.machineId,
            pid: process.pid,
            queueSize: state.qdrantIndexQueue.size,
            oldestEnqueuedAt: state.qdrantIndexOldestEnqueuedAt ?? null,
            lastIndexedAt: state.qdrantIndexLastIndexedAt ?? null,
            updatedAt: Date.now(),
            intervalMs: ANTI_LEAK_CONFIG.MAX_BACKGROUND_INTERVAL,
        };
        const tmpPath = `${statusPath}.tmp-${process.pid}`;
        await fs.writeFile(tmpPath, JSON.stringify(payload), 'utf-8');
        await fs.rename(tmpPath, statusPath);
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`⚠️ [Indexer-Status] failed to publish queue status: ${message}`);
    }
}

export interface IndexerQueueStatus {
    machineId: unknown;
    pid: number;
    queueSize: number;
    oldestEnqueuedAt: number | null;
    lastIndexedAt: number | null;
    updatedAt: number;
    intervalMs: number;
    /** Reader-computed freshness: age of updatedAt vs 3× the publish interval. */
    ageMs: number;
    stale: boolean;
}

/**
 * #4352 W4: read the leader's published queue status for this machine.
 * Returns null when the file is absent (leader on an older build, or no
 * leader ever ran since boot), unreadable, or corrupt — never throws.
 * `stale` = updatedAt older than 3× the leader's interval (leader died
 * without releasing: its lock will be stolen within LEADER_LOCK_STALE_MS).
 */
export async function readIndexerQueueStatus(machineId: string): Promise<IndexerQueueStatus | null> {
    try {
        const statusPath = await getIndexerQueueStatusPath(machineId);
        const content = await fs.readFile(statusPath, 'utf-8');
        const data = JSON.parse(content);
        if (
            typeof data.pid !== 'number' ||
            typeof data.queueSize !== 'number' ||
            typeof data.updatedAt !== 'number' ||
            typeof data.intervalMs !== 'number'
        ) {
            return null;
        }
        const intervalMs = data.intervalMs > 0 ? data.intervalMs : 60_000;
        const ageMs = Date.now() - data.updatedAt;
        return {
            machineId: data.machineId,
            pid: data.pid,
            queueSize: data.queueSize,
            oldestEnqueuedAt: typeof data.oldestEnqueuedAt === 'number' ? data.oldestEnqueuedAt : null,
            lastIndexedAt: typeof data.lastIndexedAt === 'number' ? data.lastIndexedAt : null,
            updatedAt: data.updatedAt,
            intervalMs,
            ageMs,
            stale: ageMs > 3 * intervalMs,
        };
    } catch {
        return null;
    }
}

/**
 * #4352 g3 — cross-process queueing of "index this task" requests.
 *
 * `qdrantIndexQueue` and `deadLetterQueue` are IN-MEMORY Sets, per process, and
 * only the leader drains (the interval returns early on a follower). A follower
 * that enqueued locally would hand the task to a queue nobody drains, and its
 * `deadLetterQueue.delete()` would empty a Set the leader never reads — a lying
 * success receipt (g3 review, ai-01 27/10). The request is therefore PERSISTED
 * in a machine-local file next to the leader lock (same keying, same reason:
 * os.tmpdir() is machine-local and never GDrive-synced) and the leader's
 * interval consumes it: it lifts ITS OWN dead-letter pin and enqueues on the
 * queue it actually drains.
 *
 * Append-only JSONL: concurrent followers never rewrite the file, so there is
 * no cross-process read-modify-write. The consumer renames the file away before
 * reading (unique destination per consumer), so appends landing in the same
 * instant go to a fresh file instead of being lost.
 */
export async function getIndexRequestsPath(machineId: string): Promise<string> {
    const safeId = (machineId || 'local').replace(/[^a-z0-9-]/gi, '-').toLowerCase();
    return path.join(os.tmpdir(), `roosync-index-requests-${safeId}.jsonl`);
}

/**
 * #4352 g3/g6 — persist an index request for the machine's indexing leader.
 * Safe from a follower: the leader's tick consumes it (≤ one interval).
 *
 * g6 (extended, c.6460303351): the leader resets the skeleton's indexingState
 * in ITS OWN cache when it consumes a request, persists, and only then
 * enqueues. Without the reset the leader's decision drops the task as `failed`
 * (indexing-decision.ts:72-77) and the delegated request is a no-op — the
 * follower printed `reset_indexing_state:true` in its own memory only, and
 * `saveSkeletonToDisk` silently returns for claude-* skeletons (guard #1325),
 * so nothing ever reached the leader's rewrite of `_skeleton_index.json`.
 * One request type serves both `index` (re-index from a follower) and
 * `cleanup_failed` (reset + retry in one request).
 *
 * g8: a request may carry `repair:"headless"` — for a task the g7 scan named
 * (missing head pages), the consumer arms the one-shot bypass of the
 * success/TTL/unchanged skips instead of the failed/retry reset, so a
 * `success` task with a hole can actually be re-indexed (measured 28/10: the
 * skips made the requeue a no-op on 2/5 sample tasks).
 */
export async function requestQueuedIndex(taskId: string, machineId: string, repair?: 'headless'): Promise<void> {
    await requestQueuedIndexBatch([taskId], machineId, repair);
}

/** #4352 g6 — batch flavour: one append for a whole run (N tasks, 1 write). */
export async function requestQueuedIndexBatch(taskIds: string[], machineId: string, repair?: 'headless'): Promise<void> {
    if (taskIds.length === 0) return;
    const requestsPath = await getIndexRequestsPath(machineId);
    const requestedAt = Date.now();
    const body = taskIds
        .map(taskId => JSON.stringify({
            taskId, requestedAt, requestedByPid: process.pid,
            ...(repair !== undefined ? { repair } : {}),
        }))
        .join('\n') + '\n';
    await fs.appendFile(requestsPath, body);
}

/** #4352 g3 — does a request file exist? Wakes leadership acquisition (#2352 gap). */
export async function hasPendingIndexRequests(machineId: string): Promise<boolean> {
    try {
        await fs.access(await getIndexRequestsPath(machineId));
        return true;
    } catch {
        return false;
    }
}

/**
 * #4352 g3/g6 — leader-side consumption: lift LOCAL dead-letter pins, enqueue on
 * the LOCAL queue, clear the request file. Never throws (a tick must not die on
 * a corrupt request file — a bad line is skipped, the rest still applies).
 * Returns the task ids actually consumed.
 *
 * g6 (extended): each consumed request resets the skeleton's indexingState in
 * the LEADER's cache — the only cache whose rewrite reaches
 * `_skeleton_index.json` — lifts the dead-letter pin, and enqueues for the
 * retry, in that order. The reset must happen BEFORE the enqueue, else the
 * leader's decision drops the task as `failed` (indexing-decision.ts:72-77).
 * The consumed resets are persisted immediately via saveSkeletonIndex (the
 * refresh-path save is conditional on updatedCount>0, so waiting for it could
 * lose the reset) and AWAITED before the consumed file is unlinked — a crash
 * in between must not consume the request without persisting it.
 *
 * Review guards (ai-01, ms#1546 CHANGES):
 * - reset only `failed`/`retry` — a delegated index on a healthy task must not
 *   wipe its success state;
 * - a task absent from this cache keeps its line (bounded re-queue) instead of
 *   being dropped — the worker skips absent tasks and nothing would retry.
 */
export const MAX_INDEX_REQUEST_ATTEMPTS = 20;

export async function consumePendingIndexRequests(state: ServerState): Promise<string[]> {
    const requestsPath = await getIndexRequestsPath(state.machineId);
    const consumedPath = `${requestsPath}.consuming-${process.pid}-${Date.now()}`;
    try {
        await fs.rename(requestsPath, consumedPath);
    } catch (error: any) {
        if (error?.code === 'ENOENT') return []; // nothing pending
        console.warn(`⚠️ [#4352 g3] Unable to claim pending index requests: ${error?.message ?? error}`);
        return [];
    }
    const consumed: string[] = [];
    const deferred: any[] = [];
    let consumedResets = 0;
    let consumedRepairs = 0;
    let dropped = 0;
    try {
        const content = await fs.readFile(consumedPath, 'utf-8');
        for (const line of content.split('\n')) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            let parsed: any;
            try {
                parsed = JSON.parse(trimmed);
            } catch {
                continue; // corrupt line — skip, keep consuming the rest
            }
            const taskId = typeof parsed?.taskId === 'string' ? parsed.taskId : '';
            if (!taskId) continue;
            const skeleton = state.conversationCache?.get(taskId);
            if (!skeleton) {
                // Keep the line until the task is known (bounded): the worker
                // skips absent tasks with no retry, so dropping it here would
                // lose a request for a session the scan cursor has not reached.
                const attempts = (typeof parsed?.attempts === 'number' ? parsed.attempts : 0) + 1;
                if (attempts > MAX_INDEX_REQUEST_ATTEMPTS) dropped++;
                else deferred.push({ ...parsed, attempts });
                continue;
            }
            state.deadLetterQueue?.delete(taskId);
            state.deadLetterDetails?.delete(taskId);
            // Reset in the leader's own cache BEFORE enqueuing — mirror of the
            // follower's synchronous path (`reset_indexing_state:true`), which
            // until now never reached the leader.
            const indexingState = (skeleton.metadata as any)?.indexingState;
            if (indexingState && (indexingState.indexStatus === 'failed' || indexingState.indexStatus === 'retry')) {
                const { IndexingDecisionService } = await import('./indexing-decision.js');
                new IndexingDecisionService().resetIndexingState(skeleton);
                consumedResets++;
            } else if (parsed?.repair === 'headless') {
                // #4352 g8: a `success` task (or a legacy/absent state) named by
                // the g7 scan gets the one-shot bypass armed — NOT a reset, which
                // the ms#1546 review guard deliberately withholds from healthy
                // tasks. Without this arm, shouldIndex skips the task on
                // TTL/unchanged-content and the headless hole is permanent.
                const { IndexingDecisionService } = await import('./indexing-decision.js');
                new IndexingDecisionService().armHeadlessRepair(skeleton);
                consumedRepairs++;
            }
            noteIndexEnqueue(state);
            // #4352 g9: NO per-item add here — `Set.add` appends, and the drain
            // (see QDRANT_INDEX_BATCH_SIZE slice) follows insertion order, so a
            // consumed operator request landed at the BACK of the queue and
            // waited ~k/5 passes behind the scan backlog (~5 h each, measured
            // ai-01, issue #4352 c.6747563570). Consumed requests are placed at
            // the FRONT once, after the loop.
            if (!consumed.includes(taskId)) consumed.push(taskId);
        }
        if (consumedResets > 0 || consumedRepairs > 0) {
            // Persist BEFORE the unlink (see doc comment). saveSkeletonIndex
            // never throws — it catches internally and logs. g8: an armed
            // repair marker must reach disk with the same guarantee as a reset,
            // or a crash between consume and drain loses the bypass.
            await saveSkeletonIndex(state.conversationCache);
        }
    } catch (error: any) {
        console.warn(`⚠️ [#4352 g3] Unable to read consumed index requests: ${error?.message ?? error}`);
    } finally {
        await fs.unlink(consumedPath).catch(() => {});
    }
    if (deferred.length > 0) {
        const body = deferred.map(request => JSON.stringify(request)).join('\n') + '\n';
        await fs.appendFile(requestsPath, body).catch((err: any) => {
            console.warn(`⚠️ [#4352 g6b] Unable to re-queue ${deferred.length} deferred request(s): ${err?.message ?? err}`);
        });
        console.log(`⏳ [#4352 g6b] Deferred ${deferred.length} request(s) — task not yet in the leader's cache`);
    }
    if (dropped > 0) {
        console.warn(`⚠️ [#4352 g6b] Dropped ${dropped} request(s) after ${MAX_INDEX_REQUEST_ATTEMPTS} attempts — the task never appeared in the cache`);
    }
    if (consumed.length > 0) {
        // #4352 g9: operator requests take priority over the scan backlog.
        // Consumed IDs first, then whatever was already queued; a task present
        // in both keeps its consumed (front) position — Set preserves the
        // first insertion.
        // Rebuild IN PLACE (clear + re-add): tool handlers receive the SAME Set
        // object as a parameter and call `.add()` on it after awaits
        // (roosync-indexing.tool.ts index path, reset-collection.tool.ts reset
        // loop) — reassigning `state.qdrantIndexQueue` would orphan their
        // reference and silently lose those tasks (ms#1721 review, ai-01).
        const backlog = Array.from(state.qdrantIndexQueue.values());
        state.qdrantIndexQueue.clear();
        for (const id of [...consumed, ...backlog]) state.qdrantIndexQueue.add(id);
        console.log(`📨 [#4352 g3/g6/g8/g9] Leader consumed ${consumed.length} request(s)${consumedResets > 0 ? ` (${consumedResets} reset before requeue)` : ''}${consumedRepairs > 0 ? ` (${consumedRepairs} headless repair armed)` : ''}: ${consumed.join(', ')} → placed at the FRONT of the index queue (backlog behind: ${backlog.length})`);
    }
    return consumed;
}

/**
 * #3014: Read-only inspection of the leader lock. Returns the PID holding the
 * lock and the lock's age, WITHOUT attempting to acquire/renew it. Used by the
 * status tool to distinguish a healthy non-leader (queue plateau is normal —
 * this process is a follower; the leader elsewhere carries the drain) from a
 * blocked leader (queue plate while this process IS leader). Before #3014 the
 * status output exposed `is_running` (a setInterval handle exists) but never
 * `is_leader` / `leader_pid` / lock age — the two materially different states
 * produced identical output (the diagnostic trap that cost ai-01 5 reads / 4
 * cycles on a system that was working).
 *
 * Returns null when the lock is absent, unreadable, or corrupt (never throws).
 * A `leader_lock_age_ms` greater than LEADER_LOCK_STALE_MS signals an orphan
 * lock the next cycle would steal.
 */
export async function readLeaderLockInfo(machineId: string): Promise<{ leaderPid: number; lockAgeMs: number; claudeIndexing: boolean | null } | null> {
    try {
        const lockPath = await getLeaderLockPath(machineId);
        const content = await fs.readFile(lockPath, 'utf-8');
        const data = JSON.parse(content);
        if (typeof data.pid !== 'number' || typeof data.timestamp !== 'number') {
            return null;
        }
        // #4352: null = a leader built before the field existed, policy unknown.
        const claudeIndexing = typeof data.claudeIndexing === 'boolean' ? data.claudeIndexing : null;
        return { leaderPid: data.pid, lockAgeMs: Date.now() - data.timestamp, claudeIndexing };
    } catch {
        return null;
    }
}

/**
 * Try to acquire or renew the leader lock. Non-blocking (single attempt).
 * Returns true if this process is the leader.
 * Exported so the tests check the lock this code writes, not a copy (#4352).
 */
export async function tryAcquireLeaderLock(machineId: string): Promise<boolean> {
    // #4352 W2: participation flag — the shutdown release only runs in processes
    // that actually entered this election (saves the dynamic-import budget of
    // processes that never tried to lead).
    markLeaderLockAttempted();
    const lockPath = await getLeaderLockPath(machineId);

    // #4352: the leader publishes its Claude-session policy so a follower's status can show it.
    const lockData = { pid: process.pid, timestamp: Date.now(), claudeIndexing: isClaudeSessionIndexingEnabled() };

    try {
        // Try to create the lock file exclusively
        await fs.writeFile(lockPath, JSON.stringify(lockData), { flag: 'wx' });
        return true; // Created → we are the leader
    } catch (error: any) {
        if (error.code !== 'EEXIST') {
            // Unexpected error (permissions, disk full) — assume leader to avoid blocking indexing
            console.warn(`⚠️ [Leader-Election] Unexpected error acquiring lock: ${error.message}. Assuming leader.`);
            return true;
        }

        // Lock exists — check if it's ours or stale
        try {
            const content = await fs.readFile(lockPath, 'utf-8');
            const existing = JSON.parse(content);

            // If it's our PID, renew the timestamp
            if (existing.pid === process.pid) {
                await fs.writeFile(lockPath, JSON.stringify(lockData));
                return true;
            }

            // #4352: a DEAD holder is stolen immediately, without waiting out the
            // staleness window. Measured on ai-01 07/11: two leaders died within
            // 25 min (PID 33052 at the 13:10:54Z hot-swap, PID 8772 ~13:30Z) and
            // the machine stayed leaderless 24-28 min per death while the lock
            // pointed at a dead PID the whole time. Liveness only ACCELERATES the
            // steal — the stale-threshold net below stays for recycled PIDs
            // (isProcessAlive doc reserve: "alive" never proves identity).
            if (!isProcessAlive(existing.pid)) {
                await fs.writeFile(lockPath, JSON.stringify(lockData));
                // #4352 W1 (ms#1683 review): the steal is NOT atomic — two
                // contenders can both see a dead holder and both overwrite
                // (plain writeFile). Re-read after the write: whoever's pid the
                // file actually carries wins, the loser demotes to follower.
                const stolen = await readLockForAtomicity(lockPath);
                if (stolen === null || stolen.pid === process.pid) {
                    console.log(`🔑 [Leader-Election] Stolen lock from DEAD PID ${existing.pid} (age ${Math.round((Date.now() - existing.timestamp) / 1000)}s, before stale threshold). PID ${process.pid} is now leader.`);
                    return true;
                }
                console.log(`🔑 [Leader-Election] Lost an atomic steal race for DEAD PID ${existing.pid} — ${stolen.pid} wrote last. Staying follower.`);
                return false;
            }

            // Check staleness
            const age = Date.now() - existing.timestamp;
            if (age > LEADER_LOCK_STALE_MS) {
                // Stale — steal the lock. W1: same read-back for the
                // stale-threshold steal (same race, same remedy).
                await fs.writeFile(lockPath, JSON.stringify(lockData));
                const stolen = await readLockForAtomicity(lockPath);
                if (stolen === null || stolen.pid === process.pid) {
                    console.log(`🔑 [Leader-Election] Stolen stale lock (previous PID ${existing.pid}, age ${Math.round(age / 1000)}s). PID ${process.pid} is now leader.`);
                    return true;
                }
                console.log(`🔑 [Leader-Election] Lost an atomic steal race for stale lock (previous PID ${existing.pid}) — ${stolen.pid} wrote last. Staying follower.`);
                return false;
            }

            // Active lock held by another process
            return false;
        } catch {
            // Corrupt/unreadable lock — overwrite
            await fs.writeFile(lockPath, JSON.stringify(lockData));
            return true;
        }
    }
}

/**
 * #4352: release the leader lock on clean shutdown (SIGTERM/SIGINT/SIGHUP/
 * stdin-close), but ONLY if it still carries OUR pid — a lock held by another
 * process (we lost the election, or someone stole our expired lock) must
 * survive us. Never throws: a failed release costs at most one stale window,
 * which the steal paths above already cover. Wired from gracefulShutdown in
 * index.ts; exported for the tests to check the lock THIS code touches.
 */
export async function releaseLeaderLockIfOurs(
    machineId: string,
    options: { lockPath?: string } = {}
): Promise<boolean> {
    try {
        const lockPath = options.lockPath ?? (await getLeaderLockPath(machineId));
        const content = await fs.readFile(lockPath, 'utf-8');
        const existing = JSON.parse(content);
        if (existing.pid !== process.pid) {
            return false;
        }
        await fs.unlink(lockPath);
        console.log(`🔓 [Leader-Election] Lock released on clean shutdown (PID ${process.pid}).`);
        return true;
    } catch {
        return false;
    }
}

/**
 * Démarre le processus d'indexation Qdrant en arrière-plan
 * Traite jusqu'à QDRANT_INDEX_BATCH_SIZE tâches par intervalle (batch processing)
 */
export function startQdrantIndexingBackgroundProcess(state: ServerState): void {
    if (state.qdrantIndexInterval) {
        clearInterval(state.qdrantIndexInterval);
    }

    state.qdrantIndexInterval = setInterval(async () => {
        // #2195: Emit per-cycle embedding metrics snapshot at every interval (including
        // empty/blocked cycles) so observability stays live even when no indexing happens.
        // Counts are cumulative since MCP boot; rates are derived by subtracting two snapshots.
        const m = getEmbeddingMetrics();
        console.log(
            `[EMB-METRICS] called=${m.embeddings_called_total} ` +
            // #4352 g6 (ai-01 review 29/10): `called` counts SUB-CHUNKS (batch path:
            // `+= batch.length`), the pacer counts REQUESTS. Without this counter a
            // bounded-pass check built on `called` is up to 16x too generous, i.e.
            // blind. `requests` counts ATTEMPTS (a rejected call consumed its slot
            // all the same). Same boot-cumulative semantics — subtract two snapshots.
            `requests=${m.embeddings_requests_total} ` +
            `cached=${m.embeddings_cached_hit_total} ` +
            `preflight_skipped=${m.embeddings_preflight_skipped_total} ` +
            `post_skipped=${m.embeddings_post_dedup_skipped_total} ` +
            `breaker_blocked=${m.embeddings_circuit_breaker_blocked_total} ` +
            `preflight_fail=${m.preflight_batches_qdrant_unreachable_total} ` +
            // #4352 g6 (feu vert ai-01 29/10): a long pass is the pacer, not a
            // stall — but only `rate_limited=` makes that visible per cycle,
            // instead of inferring it from `called` deltas after the fact.
            `rate_limited=${m.embeddings_rate_limit_waited_total} ` +
            `cache_size=${m.embeddings_cache_size}`
        );

        // #4352 (amend1 grain 2, 08/11): re-entrancy guard. `setInterval` does NOT
        // await this async callback — a pass longer than the tick interval let the
        // NEXT tick fire mid-pass. The in-flight task had already been popped from
        // the queue, so `isIdleForRearm` below saw an empty queue and re-armed the
        // very task being indexed (measured on ai-01 08/11: pass starts at
        // 18:16-18:51Z all on ticks while lastIndexedAt stayed frozen at 18:12:52Z;
        // d5be00ef piled up concurrent passes, none of which completed). While a
        // pass is in flight: keep publishing the leader heartbeat (W4 — a live
        // leader on a long pass must not look stale to followers) but skip the
        // idle re-arm AND a second batch — one pass owns the pipeline.
        if (state.qdrantIndexPassInFlight) {
            if (state.isIndexLeader) {
                if (await tryAcquireLeaderLock(state.machineId)) {
                    await writeIndexerQueueStatus(state);
                } else {
                    state.isIndexLeader = false;
                    console.warn(`⚠️ [Leader-Election] PID ${process.pid} lost leadership while a pass is in flight (lock held elsewhere). Stepping down.`);
                }
            }
            loopLog(`⏱️ [#4352-loop] tick skipped: previous pass still in flight (${Date.now() - (state.qdrantIndexPassStartedAt ?? 0)}ms)`);
            return;
        }

        // #4352: stuck failed/retry tasks are re-armed with idle capacity only. The
        // request written here is consumed just below, in this same tick. An idle
        // leader never reaches the lock renewal further down (it returns on the empty
        // queue), so its belief is checked here first: a stolen lock means stepping
        // down instead of feeding its own local queue.
        if (isIdleForRearm(state)) {
            if (await tryAcquireLeaderLock(state.machineId)) {
                await rearmFailedTasks(state);
            } else {
                state.isIndexLeader = false;
                console.warn(`⚠️ [Leader-Election] PID ${process.pid} lost leadership while idle (lock held by another process). Stepping down.`);
            }
        }

        // #4352 g3: consume index requests persisted by FOLLOWERS. This must run
        // BEFORE the empty-queue early return: a pending request IS the work, and
        // on an all-idle fleet no process would ever reach the leader election
        // below (it only runs when this process has local work) — the request
        // would sleep forever. A pending request therefore wakes acquisition.
        if (await hasPendingIndexRequests(state.machineId)) {
            if (!state.isIndexLeader) {
                const won = await tryAcquireLeaderLock(state.machineId);
                if (won) {
                    state.isIndexLeader = true;
                    console.log(`🔑 [Leader-Election] PID ${process.pid} became indexing leader to serve a queued request`);
                }
            }
            if (state.isIndexLeader) {
                await consumePendingIndexRequests(state);
            }
        }

        // #4352 W4 (review ms#1690 W1): heartbeat publication — EVERY leader
        // tick, placed BEFORE all early returns below (empty queue, breaker
        // open, metered link). A live but idle leader keeps refreshing
        // updatedAt, so a follower's `stale=true` means the leader is gone,
        // not quiet. Followers never publish — only the leader's queue
        // drains, only its numbers are meaningful.
        //
        // #4352 W4 follow-up (queue 20261108b, grain 1): VERIFY before
        // publishing. The lock renewal sits AFTER the early return below, so
        // on the indexing-disabled path (and empty-queue + breaker-open) an
        // ex-leader whose lock was stolen kept publishing forever — and a
        // real leader in another same-machine host (same machineId, same
        // tmpdir → same status file) alternated pid/queueSize with it.
        // Renew-or-demote first: the renew is the same call the idle re-arm
        // path already makes every tick.
        if (state.isIndexLeader) {
            if (await tryAcquireLeaderLock(state.machineId)) {
                await writeIndexerQueueStatus(state);
            } else {
                state.isIndexLeader = false;
                console.warn(`⚠️ [Leader-Election] PID ${process.pid} lost leadership before status publication (lock held elsewhere). Stepping down.`);
            }
        }

        if (!state.isQdrantIndexingEnabled || state.qdrantIndexQueue.size === 0) {
            return;
        }

        // #2352: Leader-election — only the leader does indexing
        if (!state.isIndexLeader) {
            // Try to become leader (non-blocking)
            const won = await tryAcquireLeaderLock(state.machineId);
            if (won) {
                state.isIndexLeader = true;
                console.log(`🔑 [Leader-Election] PID ${process.pid} became indexing leader`);
            } else {
                return; // Another instance is leader — skip indexing
            }
        } else {
            // Already leader — renew lock
            const renewed = await tryAcquireLeaderLock(state.machineId);
            if (!renewed) {
                state.isIndexLeader = false;
                console.warn(`⚠️ [Leader-Election] PID ${process.pid} lost leadership (lock stolen). Stepping down.`);
                return;
            }
        }
        // #2165: Global back-off. If the Qdrant circuit breaker is OPEN, every
        // indexTask() call would extract chunks and (before this fix) compute
        // embeddings only to have the upsert rejected — hammering the embedding
        // server. With the breaker open, skip the ENTIRE cycle: leave the queue
        // intact so tasks are retried once Qdrant recovers, and burn zero GPU.
        if (isCircuitBreakerBlocking()) {
            const snap = getCircuitBreakerState();
            console.warn(
                `🚫 [Qdrant-Worker] Circuit breaker OPEN — skipping indexing cycle ` +
                `(${state.qdrantIndexQueue.size} tasks queued, retry in ~${Math.round(snap.msUntilHalfOpen / 1000)}s). ` +
                `No embeddings computed this cycle.`
            );
            return;
        }

        // Bandwidth leak 26/10: ROO_INDEXING_ENABLED is set by hand at boot, so a
        // laptop moved onto a phone hotspot kept indexing over the billed link.
        // Pause while Windows reports the link as metered; the queue stays intact
        // and drains once the machine is back on an unmetered link.
        if (await isMeteredConnection()) {
            console.warn(
                `📵 [Qdrant-Worker] Metered connection — skipping indexing cycle ` +
                `(${state.qdrantIndexQueue.size} tasks queued). Override: ROO_INDEXING_ON_METERED=true.`
            );
            return;
        }

        // Traiter un batch de tâches par intervalle (au lieu d'une seule)
        const taskIds = Array.from(state.qdrantIndexQueue.values()).slice(0, QDRANT_INDEX_BATCH_SIZE);
        // #4352 g6 (feu vert ai-01 29/10): the tick is occupied for the whole
        // batch (sequential `await`), and its duration is governed by the
        // embedding pacer — a 10 min pass is the pacer, not a stall. Making the
        // pass duration explicit per tick turns g6 from guesswork into a
        // subtraction: pass_ms vs (ops × 6s) at EMBEDDING_OPS_PER_MINUTE=10.
        const passStartedAt = Date.now();
        // #4352 (amend1 grain 2, 08/11): mark the pass in flight for the whole
        // batch — see the re-entrancy guard at the top of the tick. try/finally:
        // an exception in the drain loop must not leave the flag stuck at true
        // (that would freeze the worker forever).
        state.qdrantIndexPassInFlight = true;
        state.qdrantIndexPassStartedAt = passStartedAt;
        try {
            for (const taskId of taskIds) {
                // #2766 S2+ Dead-letter guard: skip tasks that are already in the
                // dead-letter. Belt-and-braces against the refresh worker briefly
                // re-adding a perm-failed task between cycles (mitigated by the
                // refresh worker fix, but this keeps the active queue fast-draining
                // even during the fix rollout window).
                // Optional-chaining guards against older state mocks that pre-date
                // #2766 S2+ (the field is always present on a live ServerState).
                if (state.deadLetterQueue?.has(taskId)) {
                    state.qdrantIndexQueue.delete(taskId);
                    continue;
                }
                state.qdrantIndexQueue.delete(taskId);
                const taskStartedAt = Date.now();
                const outcome = await indexTaskInQdrant(taskId, state);
                // #4352 (amend1 grain 1, 08/11): ONE measurement line per task,
                // through the file logger — success OR failure class. A pass that
                // never completes was invisible per task ("pass done" is
                // completion-gated): d5be00ef sat queued since 18:11:42Z with no
                // line at all. These lines land in roosync-YYYYMMDD.log whatever
                // the host process does with stderr.
                // #4352 grain code (GO ai-01 20261111-1205): the per-task line
                // carries the attempt's counters — pending vs indexed vs missing
                // vs batches acked — so a pass that lands nothing says WHY on
                // its own line, whatever the host process does with stderr.
                const statsSuffix = outcome.stats
                    ? ` (pending=${outcome.stats.pending}, indexed=${outcome.stats.pointsIndexed}, missing=${outcome.stats.missingVectors}, batches=${outcome.stats.batchesAcked})`
                    : '';
                loopLog(`⏱️ [#4352-loop] task ${taskId}: ${outcome.outcome}${outcome.errorClass ? ` [${outcome.errorClass}]` : ''}${statsSuffix} in ${Date.now() - taskStartedAt}ms`);
                // #4352 W4: published observability — the leader's status file says
                // when it last completed an index task (a follower has no drain of
                // its own, so only the leader's number is meaningful).
                state.qdrantIndexLastIndexedAt = Date.now();

                // #2165: If a task tripped the breaker, stop the rest of this batch
                // immediately — the remaining tasks would all hit the open breaker
                // and (re-)extract chunks for nothing. They stay queued for next cycle.
                if (isCircuitBreakerBlocking()) {
                    console.warn(`🚫 [Qdrant-Worker] Circuit breaker opened mid-batch — aborting remaining ${taskIds.length - taskIds.indexOf(taskId) - 1} task(s) this cycle.`);
                    break;
                }
            }
        } finally {
            state.qdrantIndexPassInFlight = false;
            state.qdrantIndexPassStartedAt = null;
        }
        // #4352 W4: the queue fully drained — the oldest-enqueued marker loses
        // its meaning until the next enqueue re-stamps it.
        if (state.qdrantIndexQueue.size === 0) {
            state.qdrantIndexOldestEnqueuedAt = null;
        }
        if (taskIds.length > 0) {
            // #4352 (amend1 grain 1, 08/11): through the file logger, like every
            // [#4352-loop] line — console.log goes to stderr, which the leader's
            // Claude-session host does not journal (0 occurrence measured 08/11).
            loopLog(`⏱️ [#4352-loop] pass done: ${taskIds.length} task(s) in ${Date.now() - passStartedAt}ms`);
        }
        // #4352 W4: end-of-tick publication (covers the drain just performed).
        // The heartbeat publication right after the leadership check covers the
        // early-return paths (breaker open, metered link) — between the two,
        // every tick of a live leader refreshes the file.
        await writeIndexerQueueStatus(state);
    }, ANTI_LEAK_CONFIG.MAX_BACKGROUND_INTERVAL);

    console.log('🔄 Service d\'indexation Qdrant en arrière-plan démarré');
}

/**
 * #4352 g5: run one indexing task under an INACTIVITY watchdog instead of a
 * wall-clock total.
 *
 * The legacy cap (`INDEX_TASK_TIMEOUT_MS`, default 300 s) measured TOTAL time:
 * a monolithic session in steady progress still died at the cap — 16 sessions
 * expired at 600 s on 27/10 while their batches kept landing — and the
 * `Promise.race` loser kept running: the orphan went on embedding in the
 * background while the task was already marked failed, so the retry raced a
 * second run of the same task.
 *
 * The default now fails a task only when NO batch has been acknowledged for
 * `INDEX_TASK_INACTIVITY_MS` (default 180 s). A session that keeps progressing
 * never times out, whatever its total size. When the watchdog fires it also
 * ABORTS the run, so the orphan fences itself at its next checkpoint instead of
 * competing with the retry; the windows already written are kept and the
 * pre-flight dedup makes the next attempt resume after them (a4/a6).
 *
 * The timeout error carries `details.written` — the points this attempt actually
 * wrote — so the caller can spare the retry budget of a pass that progressed
 * (#4531 follow-up 1: the progress-aware rule must not depend on which throw
 * ended the attempt).
 *
 * Kill-switch: `INDEX_TASK_INACTIVITY_MS=0` restores the legacy wall-clock race
 * (which does not abort its loser — exactly the old behaviour, including its
 * known defect).
 */
export async function runIndexingWithInactivityWatchdog<T>(
    taskId: string,
    start: (options: { signal: AbortSignal; onProgress: () => void; stats: IndexTaskStats }) => Promise<T>,
    /**
     * #4352 grain code (GO ai-01 20261111-1205): the stats object is now owned
     * by the CALLER (defaults to a fresh one for direct callers). #4531
     * follow-up 1 made the watchdog seed it so what the attempt wrote survived
     * the abort — but on SUCCESS the object died inside the watchdog and the
     * caller's loop line never saw the counters. The caller passes its own
     * reference now; the #4531 `details.written` contract is unchanged (same
     * object, same mutation-in-place).
     */
    stats: IndexTaskStats = emptyStats(),
): Promise<T> {
    const inactivityMs = Number.parseInt(process.env.INDEX_TASK_INACTIVITY_MS ?? '180000', 10);
    if (!Number.isFinite(inactivityMs) || inactivityMs <= 0) {
        // Kill-switch: legacy wall-clock race, unchanged (no abort — the orphan
        // keeps running; that defect is the reason g5 exists).
        const taskTimeoutMs = parseInt(process.env.INDEX_TASK_TIMEOUT_MS || '300', 10) * 1000;
        const controller = new AbortController();
        const run = start({ signal: controller.signal, onProgress: () => {}, stats });
        run.catch(() => {});
        await Promise.race([
            run,
            new Promise<never>((_, reject) =>
                setTimeout(() => reject(new Error(
                    `Indexing timeout for ${taskId} after ${taskTimeoutMs}ms — session too large or embedding backlog`
                )), taskTimeoutMs).unref()
            ),
        ]);
        return await run;
    }
    const controller = new AbortController();
    let deadline = Date.now() + inactivityMs;
    const onProgress = () => { deadline = Date.now() + inactivityMs; };
    let watchdog: ReturnType<typeof setInterval> | undefined;
    try {
        const run = start({ signal: controller.signal, onProgress, stats });
        // After the watchdog fires, the aborted run is EXPECTED to reject at its
        // next checkpoint; handle that late rejection here so it does not surface
        // as an unhandled error on a promise the race already abandoned.
        run.catch(() => {});
        await Promise.race([
            run,
            new Promise<never>((_, reject) => {
                watchdog = setInterval(() => {
                    if (Date.now() >= deadline) {
                        const err = Object.assign(
                            new Error(
                                `Indexing timeout for ${taskId} — no batch acknowledged for ${inactivityMs}ms ` +
                                `(inactivity watchdog #4352 g5; ${stats.pointsIndexed} point(s) written and kept, the retry resumes after them)`
                            ),
                            // #4531 follow-up 1: same `details.written` contract as the
                            // `Embedding incomplete` throw — the caller's catch uses it
                            // to spare the retry budget of an attempt that progressed.
                            { details: { written: stats.pointsIndexed } }
                        );
                        controller.abort(err);
                        reject(err);
                    }
                }, Math.max(1000, Math.min(15000, Math.floor(inactivityMs / 4))));
                watchdog.unref?.();
            }),
        ]);
        return await run;
    } finally {
        if (watchdog) clearInterval(watchdog);
    }
}

/**
 * #2191 — source d'indexation dérivée des métadonnées du squelette.
 *
 * `metadata.source` porte l'attribution posée par la découverte
 * (`detectSourceFromPath` : 'roo' | 'claude-code' | 'zoo-code',
 * roo-storage-detector) ; `metadata.dataSource` ne porte QUE le marqueur
 * `'claude'` des sessions Claude Code (ailleurs : un chemin de tâche, ou un
 * marqueur d'archive). L'ancienne dérivation ne lisait que `dataSource` : toute
 * tâche Zoo partait en `'roo'`, et le point Qdrant héritait de la mauvaise
 * source — `VectorIndexer` écrit `payload.source = source` (le paramètre
 * écrase la source du chunk), donc `roosync_search` ne pouvait plus la filtrer
 * correctement. L'attribution du store unifié, elle, était déjà correcte :
 * `dualWriteConversationToStore` lit `skeleton.metadata.source` directement.
 */
export function deriveIndexSource(
    metadata?: Partial<Pick<NonNullable<StoredConversation['metadata']>, 'source' | 'dataSource'>>
): 'roo' | 'claude-code' | 'zoo-code' {
    if (metadata?.source === 'zoo-code') return 'zoo-code';
    if (metadata?.source === 'claude-code' || metadata?.dataSource === 'claude') return 'claude-code';
    return 'roo';
}

/**
 * Indexe une tâche spécifique dans Qdrant
 */
/**
 * #4352 (amend1 grain 1, 08/11): how one indexTaskInQdrant attempt ended. The
 * Worker B drain loop logs ONE `[#4352-loop] task ...` line per task through
 * the file logger — success or failure class — so a pass that never completes
 * is visible per task, not only at "pass done" (d5be00ef sat queued for hours
 * with no line at all because every line was completion-gated).
 */
export interface IndexTaskOutcome {
    outcome:
        | 'indexed'            // success — points written
        | 'retry_fail'         // transient failure, retry budget charged
        | 'permanent_fail'     // dead-letter
        | 'deferred_breaker'   // transient infra — re-queued, budget untouched
        | 'skipped'            // shouldIndex=false / machine opt-out
        | 'missing_skeleton'   // not in cache
        | 'missing_on_disk';   // in cache but file gone
    errorClass?: string;       // set on retry_fail/permanent_fail
    /**
     * #4352 grain code (GO ai-01 20261111-1205): the attempt's own counters,
     * carried to the drain loop so the `[#4352-loop] task ...` line says WHY a
     * pass wrote nothing instead of only that it ended. Present on outcomes
     * that ran an attempt ('indexed', 'retry_fail', 'permanent_fail'); absent
     * on early exits (skipped/missing_skeleton/...) where no attempt ran.
     */
    stats?: IndexTaskStats;
}

export async function indexTaskInQdrant(taskId: string, state: ServerState): Promise<IndexTaskOutcome> {
    // #4352 grain code (GO ai-01 20261111-1205): caller-owned stats — the
    // attempt's counters must survive BOTH exit paths (success AND catch), so
    // the drain loop's `[#4352-loop]` line can say why a pass wrote nothing,
    // and the zero-points guard below can key on pending vs pointsIndexed.
    const stats = emptyStats();
    try {
        const skeleton = state.conversationCache.get(taskId);
        if (!skeleton) {
            console.warn(`[WARN] Skeleton for task ${taskId} not found in cache. Skipping indexing.`);
            return { outcome: 'missing_skeleton' };
        }

        const decision = state.indexingDecisionService.shouldIndex(skeleton);

        if (decision.requiresSave) {
            await saveSkeletonToDisk(skeleton);
            console.log(`[MIGRATION] Task ${taskId}: Migration legacy sauvegardée`);
        }

        if (!decision.shouldIndex) {
            console.log(`[SKIP] Task ${taskId}: ${decision.reason} - Protection anti-fuite`);
            // #2766 S2+ Dead-letter: if this task is already known as perm-failed,
            // remove it from the active queue (the drain loop already popped it,
            // but it could be re-added by the refresh worker) and register it
            // in the dead-letter so operators can see it instead of wondering why
            // the queue won't drain. NOTE: the refresh worker is fixed to skip
            // indexStatus='failed' tasks, so this is the only place where dead-letter
            // entries get inserted for cache-resident perm-failed tasks.
            if (skeleton.metadata?.indexingState?.indexStatus === 'failed') {
                registerDeadLetter(state, taskId, skeleton, /*reason*/ decision.reason);
            }
            return { outcome: 'skipped' };
        }

        // Rebuild backoff — when a task is reindexed because of an index-version
        // migration, sleep a random jitter to spread fleet-wide load on the shared
        // embedding API. Live/new tasks (action='index'|'retry') process immediately.
        if (decision.action === 'rebuild') {
            const minMs = Number.parseInt(process.env.ROO_INDEX_REBUILD_BACKOFF_MIN_MS ?? '', 10) || REBUILD_BACKOFF_MIN_MS_DEFAULT;
            const maxMs = Number.parseInt(process.env.ROO_INDEX_REBUILD_BACKOFF_MAX_MS ?? '', 10) || REBUILD_BACKOFF_MAX_MS_DEFAULT;
            const lo = Math.min(minMs, maxMs);
            const hi = Math.max(minMs, maxMs);
            const jitter = lo + Math.floor(Math.random() * (hi - lo + 1));
            console.log(`[REBUILD] Task ${taskId}: backoff ${jitter}ms before reindex (${decision.reason})`);
            await new Promise(resolve => setTimeout(resolve, jitter));
        }

        console.log(`[INDEX] Task ${taskId}: ${decision.reason}`);

        // #604/#2191: source depuis les métadonnées du squelette — `metadata.source`
        // d'abord (attribution de la découverte, y compris 'zoo-code'), marqueur
        // `dataSource === 'claude'` en repli.
        const source = deriveIndexSource(skeleton.metadata);

        // #1985 → #4352: Claude Code sessions are indexed unless the machine opts out
        // (ROO_INDEX_CLAUDE_SESSIONS=false). Manual roosync_indexing(action: "index") is
        // unaffected. Why the default flipped: isClaudeSessionIndexingEnabled().
        if (source === 'claude-code' && !isClaudeSessionIndexingEnabled()) {
            console.log(`[SKIP] Task ${taskId}: Claude Code session — background indexing disabled on this machine (ROO_INDEX_CLAUDE_SESSIONS=false).`);
            return { outcome: 'skipped' };
        }

        const taskIndexer = new TaskIndexer();
        // Extract workspace/title from skeleton metadata for Claude Code sessions
        // so that codebase_search can filter by workspace_name (#2554 workspace_name bug)
        const indexingMetadata = (source === 'claude-code' && skeleton.metadata)
            ? { workspace: skeleton.metadata.workspace, title: skeleton.metadata.title }
            : undefined;
        // #4352 g5: inactivity watchdog (default) — see runIndexingWithInactivityWatchdog.
        // #4352 grain code: stats is OUR reference — the watchdog fills it in place.
        await runIndexingWithInactivityWatchdog(taskId, (options) =>
            taskIndexer.indexTask(taskId, source, indexingMetadata, options), stats);

        // #4352 grain code (GO ai-01 20261111-1205): a pass that had sub-chunks
        // to embed (pending > 0) and wrote ZERO points is NOT a success.
        // markIndexingSuccess would arm the reindex TTL and the empty "success"
        // would self-perpetuate — the web1 canary signature (session visible on
        // old chunks, no new point landing pass after pass, no error raised:
        // the `Embedding incomplete` throw only fires when missingVectors > 0).
        // Transient failure: the retry budget is charged, backoff applies, and
        // the next attempt's pre-flight dedups either skip everything (pending
        // 0 → success) or embed what is actually missing.
        // Guard rail: pending == 0 (nothing to embed after both dedups) stays a
        // success — that is the "already indexed" case, not a defect.
        // ms#1736 review suite 1 (ai-01): the guard keys on
        // postEmbedDedupSkipped, NOT on dedupSkipped — dedupSkipped also
        // accumulates the pre-flight dedups (chunk_id then contentHash), which
        // run BEFORE `pending` is fixed. A 30k-chunk pre-flight sweep makes
        // dedupSkipped dwarf `pending` even when zero of the pending
        // sub-chunks were deduped, disarming the guard exactly when the
        // zero-write anomaly it exists to catch shows up. Only the
        // post-embedding dedup (#1985) can account for a pending sub-chunk:
        // postEmbedDedupSkipped >= pending is the "already indexed" case
        // (success), postEmbedDedupSkipped < pending with 0 written is a real
        // zero-write anomaly.
        if (stats.pending > 0 && stats.pointsIndexed === 0 && stats.postEmbedDedupSkipped < stats.pending) {
            const zeroPointsMessage =
                `Zero points written for task ${taskId}: ${stats.pending} sub-chunk(s) pending after pre-flight dedup ` +
                `but none landed in Qdrant (points written=${stats.pointsIndexed}, missing vectors=${stats.missingVectors}, ` +
                `batches acked=${stats.batchesAcked}, post-embedding dedup skipped=${stats.postEmbedDedupSkipped}, ` +
                `pre-flight dedup skipped=${stats.dedupSkipped - stats.postEmbedDedupSkipped}, chunks extracted=${stats.chunksExtracted})`;
            state.indexingDecisionService.markIndexingFailure(skeleton, zeroPointsMessage, false);
            if (skeleton.metadata?.indexingState) {
                skeleton.metadata.indexingState.errorClass = 'zero_points_written';
            }
            // ms#1734 review suite 2 (ai-01): align with the throw path — once
            // the zero-write retry budget is exhausted (3rd attempt),
            // markIndexingFailure flips the skeleton to 'failed' and the task
            // must land in the dead-letter like any other terminal failure, or
            // operators never see it in `roosync_indexing` status.
            if (skeleton.metadata?.indexingState?.indexStatus === 'failed') {
                registerDeadLetter(state, taskId, skeleton, zeroPointsMessage, 'zero_points_written');
            }
            await saveSkeletonToDisk(skeleton);
            state.indexingMetrics.failedTasks++;
            console.error(`[RETRY_FAIL] Task ${taskId}: [zero_points_written] ${zeroPointsMessage} - not marked indexed, TTL not armed`);
            return { outcome: 'retry_fail', errorClass: 'zero_points_written', stats };
        }

        if (stats.pending > 0 && stats.pointsIndexed === 0 && stats.postEmbedDedupSkipped >= stats.pending) {
            console.log(
                `[#4352-suite] Task ${taskId}: ${stats.postEmbedDedupSkipped} point(s) removed by post-embedding dedup ` +
                `with ${stats.pending} pending — already indexed, counted as success`
            );
        }

        state.indexingDecisionService.markIndexingSuccess(skeleton);
        await saveSkeletonToDisk(skeleton);

        state.qdrantIndexCache.set(taskId, Date.now());
        state.indexingMetrics.indexedTasks++;
        state.indexingMetrics.lastIndexedAt = new Date().toISOString();

        console.log(`[SUCCESS] Task ${taskId} successfully indexed in Qdrant.`);

        // Archive cross-machine sur GDrive (non-bloquant)
        try {
            const { TaskArchiver } = await import('./task-archiver/index.js');
            const conversation = await RooStorageDetector.findConversationById(taskId);
            if (conversation?.path && skeleton) {
                await TaskArchiver.archiveTask(taskId, conversation.path, skeleton as any);
            }
        } catch (archiveError) {
            console.warn(`[ARCHIVE] Non-blocking archive failed for ${taskId}:`, archiveError);
        }

        return { outcome: 'indexed', stats };

    } catch (error: any) {
        if (error.message && error.message.includes('not found in any storage location')) {
            console.warn(`[WARN] Task ${taskId} is in cache but not on disk. Skipping indexing.`);
            return { outcome: 'missing_on_disk' };
        } else if (error?.code === GenericErrorCode.CIRCUIT_BREAKER_OPEN) {
            // #2165: The circuit breaker was OPEN (or Qdrant was unreachable during
            // pre-flight dedup) — indexTask() bailed out BEFORE computing any
            // embeddings. This is a transient infra condition, NOT a task-level
            // failure. Do NOT call markIndexingFailure(): that would burn the task's
            // retry budget and could mark it permanently 'failed' after 3 cycles of
            // Qdrant being slow, even though the task content is perfectly fine.
            // Just re-queue it for the next cycle (which itself back-offs while the
            // breaker is open) — no skeleton write, no retry-counter mutation.
            noteIndexEnqueue(state);
            state.qdrantIndexQueue.add(taskId);
            console.warn(`[DEFERRED] Task ${taskId}: ${error.message} — re-queued, retry counter untouched.`);
            return { outcome: 'deferred_breaker' };
        } else {
            // #4352 (amend1 grain 1): classify BEFORE the skeleton check — the
            // outcome return below needs the class even when the cache entry
            // vanished mid-attempt (classification depends only on the error).
            const classification = classifyIndexingError(error);
            const skeleton = state.conversationCache.get(taskId);
            if (skeleton) {
                const isPermanentError = classification.isPermanent;
                // #2766 S2+: Also surface the granular error class on the skeleton's
                // indexingState so the status tool can group failures by root cause.
                // markIndexingFailure() only takes (error, isPermanent); we manually
                // attach errorClass AFTER so the existing failure path stays intact.
                // #4531: an attempt that wrote new points has progressed — pass the
                // count so the retry budget is not charged. Only `written` counts
                // (the `Embedding incomplete` detail, measured after the dedup):
                // 0 or absent keeps today's arithmetic, and the 4th argument is
                // omitted in that case so the call shape stays unchanged.
                const writtenThisAttempt =
                    typeof error?.details?.written === 'number' ? error.details.written : 0;
                if (writtenThisAttempt > 0) {
                    state.indexingDecisionService.markIndexingFailure(
                        skeleton, error.message, isPermanentError, writtenThisAttempt
                    );
                } else {
                    state.indexingDecisionService.markIndexingFailure(skeleton, error.message, isPermanentError);
                }
                if (skeleton.metadata?.indexingState) {
                    skeleton.metadata.indexingState.errorClass = classification.errorClass;
                }
                // #2766 S2+ Dead-letter: perm-failed tasks live in deadLetterQueue so
                // operators can see them and the active queue stops livelocking.
                if (isPermanentError) {
                    registerDeadLetter(state, taskId, skeleton, error.message, classification.errorClass);
                }
                await saveSkeletonToDisk(skeleton);

                state.indexingMetrics.failedTasks++;

                if (isPermanentError) {
                    console.error(`[PERMANENT_FAIL] Task ${taskId}: [${classification.errorClass}] ${error.message} - Marqué pour skip définitif`);
                } else {
                    console.error(`[RETRY_FAIL] Task ${taskId}: [${classification.errorClass}] ${error.message} - Programmé pour retry avec backoff`);
                }
            }

            console.error(`[ERROR] Failed to index task ${taskId} in Qdrant:`, error);
            // #4352 grain code: the throw path carries the partial counters too —
            // a failed attempt that DID write points is visible in the loop line.
            return { outcome: classification.isPermanent ? 'permanent_fail' : 'retry_fail', errorClass: classification.errorClass, stats };
        }
    }
}

/**
 * #2766 S2+ — Add a task to the dead-letter queue.
 *
 * Idempotent: if the task is already in the dead-letter, this is a no-op
 * (the existing entry is preserved). This avoids duplicate entries when
 * the same task hits the skip path multiple times during a slow MCP boot.
 *
 * The dead-letter is in-memory only (like qdrantIndexQueue) — operators get
 * it via the `roosync_indexing` `status` tool. Persisting to disk is out of
 * scope for this PR; the persistent `indexingState.indexStatus='failed'`
 * flag on the skeleton remains the source of truth across restarts, and
 * the dead-letter entries are rebuilt at boot from the cache on demand.
 */
export function registerDeadLetter(
    state: ServerState,
    taskId: string,
    skeleton: SkeletonHeader,
    errorMessage: string,
    explicitErrorClass?: string,
): void {
    // Guard against older state mocks that pre-date #2766 S2+ — initialize
    // lazily so we never crash on missing fields. The live ServerState always
    // has these fields populated by the StateManager constructor.
    if (!state.deadLetterQueue) {
        state.deadLetterQueue = new Set<string>();
    }
    if (!state.deadLetterDetails) {
        state.deadLetterDetails = new Map();
    }

    if (state.deadLetterQueue.has(taskId)) {
        return; // Already dead-lettered — don't overwrite the first-failure snapshot.
    }

    const idx = skeleton.metadata?.indexingState;
    // #4440: this fallback used to trust `idx?.errorClass`, which belongs to an
    // EARLIER attempt whenever the message was rewritten without a class —
    // reconcile against the message instead of letting the older value win.
    const errorClass = explicitErrorClass
        ?? reconcileErrorClass(errorMessage, idx?.errorClass).errorClass;
    const movedAt = new Date().toISOString();
    state.deadLetterQueue.add(taskId);
    state.deadLetterDetails.set(taskId, {
        taskId,
        error: errorMessage,
        errorClass,
        retryCount: idx?.indexRetryCount ?? 0,
        lastAttempt: idx?.lastIndexAttempt ?? movedAt,
        movedAt,
    });
}

/**
 * #2766 S2+ — Pure decision helper for the refresh worker.
 *
 * Returns true if the task should be re-queued for Qdrant indexing.
 * Extracted from the embedded re-queue conditional in `startSkeletonRefreshWorker`
 * so it can be unit-tested without spinning up the full interval-based worker.
 *
 * Rules:
 *  1. If the task is already in the dead-letter (perm-failed), NEVER re-queue.
 *  2. If FORCE mode is on AND the task is already a success AND the file
 *     hasn't changed since lastIndexedAt, skip (avoid #2227 cycle).
 *  3. If the task has no lastIndexedAt OR its lastActivity > lastIndexedAt,
 *     it's a candidate for re-queue (the caller found it by a local scan, so
 *     this machine indexes it — no fleet hash gate since #4352).
 *
 * The perm-failed guard is the #2766 S2+ fix: WITHOUT it, the refresh worker
 * re-queues every cycle and the index worker silently drops it via
 * shouldIndex() → skip, producing livelock.
 */
export function shouldRequeueForRefresh(args: {
    taskId: string;
    state: ServerState;
    indexStatus: string | undefined;
    lastIndexed: string | undefined;
    fileMtimeMs: number;
    lastActivityMs: number;
    forceRescan: boolean;
    nowMs?: number;
}): boolean {
    // Rule 1: dead-lettered tasks stay dead-lettered. Optional-chaining
    // guards against older state mocks that pre-date #2766 S2+.
    if (args.state.deadLetterQueue?.has(args.taskId)) {
        return false;
    }

    // Rule 2: avoid #2227 cycle for already-successfully-indexed tasks in FORCE mode.
    if (args.forceRescan
        && args.indexStatus === 'success'
        && args.lastIndexed
        && args.fileMtimeMs <= new Date(args.lastIndexed).getTime()) {
        return false;
    }

    // Rule 3: content-changed OR never-indexed candidates.
    const contentChanged = !args.lastIndexed
        || args.lastActivityMs > new Date(args.lastIndexed).getTime();

    // #2766 S2+ core fix: perm-failed tasks MUST NOT be re-queued.
    // indexStatus='failed' means the task is in dead-letter territory; the
    // refresh worker must skip it, otherwise the active queue livelocks.
    if (args.indexStatus === 'failed') {
        return false;
    }

    // #4352 g9: a changed success task still inside the minimum reindex interval
    // is not queued now — shouldIndex() would only skip it. findHeldChangesDue()
    // queues it on the first tick after the interval has elapsed.
    if (contentChanged && args.indexStatus === 'success' && args.lastIndexed) {
        const changedAfterMs = getReindexChangedAfterMs();
        const sinceIndexed = (args.nowMs ?? Date.now()) - new Date(args.lastIndexed).getTime();
        if (changedAfterMs > 0 && sinceIndexed < changedAfterMs) {
            return false;
        }
    }

    return contentChanged;
}

/** #4352 g9: at most this many held changes are queued per refresh tick. */
export const MAX_HELD_CHANGES_PER_TICK = 4;

/**
 * #4352 g9: success tasks whose content changed after their last indexing and
 * whose minimum reindex interval has now elapsed. The refresh loops only revisit
 * a file whose mtime moved past their cursor, so a session that stopped writing
 * inside the interval would otherwise keep its last part out of the index until
 * the next restart scan. Bounded per tick: the first tick after a deploy finds
 * every change the TTL was holding.
 */
export function findHeldChangesDue(state: ServerState, nowMs: number = Date.now()): string[] {
    const changedAfterMs = getReindexChangedAfterMs();
    if (changedAfterMs <= 0 || !state.indexingDecisionService) return [];
    const due: string[] = [];
    for (const [taskId, header] of state.conversationCache) {
        if (due.length >= MAX_HELD_CHANGES_PER_TICK) break;
        const idx = header.metadata?.indexingState;
        if (idx?.indexStatus !== 'success' || !idx.lastIndexedAt) continue;
        const lastIndexed = new Date(idx.lastIndexedAt).getTime();
        if (!(new Date(header.metadata.lastActivity).getTime() > lastIndexed)) continue;
        if (nowMs - lastIndexed < changedAfterMs) continue;
        if (state.qdrantIndexQueue.has(taskId) || state.deadLetterQueue?.has(taskId)) continue;
        if (!isLocallyIndexable(header)) continue;
        if (!state.indexingDecisionService.shouldIndex(header).shouldIndex) continue;
        due.push(taskId);
    }
    return due;
}

/** #4352: at most this many failed tasks are re-armed per idle indexing tick. */
export const MAX_FAILED_REARM_PER_TICK = 4;

/**
 * #4352: the re-arm only uses idle capacity. It runs in the indexing leader,
 * whose cache holds the freshest failure state, and only while that leader's
 * queue is empty and the breaker is closed, so fresh sessions never wait behind
 * re-armed ones. The leader drains 5 tasks per 5-min tick, sequentially, at the
 * embedding pacer's rate. The first version re-armed 4 tasks per 2-min Worker A
 * tick (up to 120/h): on a seat with 472 failures (po-2025, 05/11), hundreds of
 * old sessions would have queued ahead of fresh work.
 */
export function isIdleForRearm(
    state: ServerState,
    breakerBlocking: () => boolean = isCircuitBreakerBlocking
): boolean {
    return state.isIndexLeader && state.isQdrantIndexingEnabled && state.qdrantIndexQueue.size === 0 && !breakerBlocking();
}

/**
 * #4352: a failed task may be re-armed unless its class is permanent.
 * `claude_session_not_found` is the exception, because before #4352 any
 * indexing error of a Claude session surfaced as « session not found »: on
 * ai-01 on 05/11, the files of all 72 tasks in that class were on disk. Such a
 * task is re-armed only when its session file is on disk here
 * (`claudeSessionPresentLocally`): on a seat that does not hold the session,
 * the class is genuine and retrying cannot succeed.
 */
export function isRearmableFailureClass(errorClass: IndexingErrorClass): boolean {
    return !PERMANENT_ERROR_CLASSES.has(errorClass) || errorClass === 'claude_session_not_found';
}

/**
 * #4352: is the Claude session behind `taskId` on disk on this machine? Same
 * resolution as the Claude branch of `TaskIndexer.indexTask`: `claude-{dir}` is a
 * project directory, `claude-{dir}--{uuid}` is `{uuid}.jsonl` inside it. A
 * detector failure answers « absent », so the re-arm stays conservative.
 */
export async function claudeSessionPresentLocally(taskId: string): Promise<boolean> {
    if (!taskId.startsWith('claude-')) return false;
    try {
        const { ClaudeStorageDetector } = await import('../utils/claude-storage-detector.js');
        const locations = await ClaudeStorageDetector.detectStorageLocations();
        const suffix = taskId.slice('claude-'.length);
        for (const loc of locations) {
            const basename = path.basename(loc.projectPath);
            if (basename === suffix) return true;
            if (!suffix.startsWith(basename + '--')) continue;
            const sessionFile = path.join(loc.projectPath, suffix.slice(basename.length + 2) + '.jsonl');
            try {
                await fs.access(sessionFile);
                return true;
            } catch {
                // not in this location
            }
        }
    } catch {
        // detector unavailable: treat as absent
    }
    return false;
}

/**
 * #4352: tasks left `failed` or `retry` whose failure class is re-armable, last
 * attempted longer ago than the cooldown, and not considered by this process
 * within the cooldown. `retry` is included because nothing else picks up a
 * `retry` task of an inactive session while the process runs: the refresh scan
 * only revisits files with a fresh mtime. The backoff of a live retry is
 * minutes, so a `retry` older than the cooldown is stuck.
 * The caller (the indexing leader, when idle: `isIdleForRearm`) hands the tasks
 * to its own request consumer as ordinary index requests, which reset the state
 * exactly as cleanup_failed does by hand. The per-process memory bounds it to
 * one request per task per cooldown, absent sessions included. Bounded per tick.
 */
export function findFailedRearmDue(state: ServerState, nowMs: number = Date.now()): string[] {
    const cooldownMs = getFailedRearmCooldownMs();
    if (cooldownMs <= 0) return [];
    const requested = state.failedRearmRequestedAt;
    const due: string[] = [];
    for (const [taskId, header] of state.conversationCache) {
        if (due.length >= MAX_FAILED_REARM_PER_TICK) break;
        const idx = header.metadata?.indexingState;
        if (idx?.indexStatus !== 'failed' && idx?.indexStatus !== 'retry') continue;
        const errorClass = reconcileErrorClass(idx.indexError || 'unknown error', idx.errorClass).errorClass;
        if (!isRearmableFailureClass(errorClass)) continue;
        const lastAttempt = idx.lastIndexAttempt ? new Date(idx.lastIndexAttempt).getTime() : NaN;
        if (Number.isFinite(lastAttempt) && nowMs - lastAttempt < cooldownMs) continue;
        const requestedAt = requested?.get(taskId);
        if (requestedAt !== undefined && nowMs - requestedAt < cooldownMs) continue;
        if (state.qdrantIndexQueue.has(taskId)) continue;
        if (!isLocallyIndexable(header)) continue;
        due.push(taskId);
    }
    return due;
}

/**
 * #4352: hand the due tasks to the indexing leader. A `claude_session_not_found`
 * candidate whose session file is absent here is set aside instead. Both are
 * remembered only once the request is written, so a failed write is retried on
 * the next tick, and a missing session is not probed again before the cooldown.
 */
export async function rearmFailedTasks(
    state: ServerState,
    nowMs: number = Date.now(),
    sessionPresent: (taskId: string) => Promise<boolean> = claudeSessionPresentLocally
): Promise<string[]> {
    const candidates = findFailedRearmDue(state, nowMs);
    if (candidates.length === 0) return [];
    const due: string[] = [];
    const absent: string[] = [];
    for (const taskId of candidates) {
        const idx = state.conversationCache.get(taskId)?.metadata?.indexingState;
        const errorClass = reconcileErrorClass(idx?.indexError || 'unknown error', idx?.errorClass).errorClass;
        if (errorClass === 'claude_session_not_found' && !(await sessionPresent(taskId))) absent.push(taskId);
        else due.push(taskId);
    }
    if (due.length > 0) {
        try {
            await requestQueuedIndexBatch(due, state.machineId);
        } catch (error: any) {
            console.warn(`⚠️ [#4352 rearm] Unable to request ${due.length} re-arm(s): ${error?.message ?? error}`);
            return [];
        }
    }
    if (!state.failedRearmRequestedAt) state.failedRearmRequestedAt = new Map();
    for (const taskId of [...due, ...absent]) state.failedRearmRequestedAt.set(taskId, nowMs);
    if (absent.length > 0) {
        console.log(`[#4352 rearm] ${absent.length} « session not found » task(s) left failed: no session file on this machine (${absent.join(', ')})`);
    }
    if (due.length > 0) {
        console.log(`🔁 [#4352 rearm] ${due.length} stuck task(s) re-armed (re-armable class, cooldown elapsed): ${due.join(', ')}`);
    }
    return due;
}

/**
 * Result of classifying an indexing error. Pairs the boolean permanent/transient
 * verdict with the fine-grained error class so the dead-letter UI can group
 * failures by root cause (e.g. "5× claude_session_not_found, 2× embedding_timeout").
 *
 * #2766 S2+ — supersedes the original boolean-only `classifyIndexingError`.
 * Callers that need just the boolean verdict should use `isPermanent` here OR
 * call `isPermanentIndexingError(error)` which is a thin compatibility shim.
 */
export interface IndexingErrorClassification {
    isPermanent: boolean;
    errorClass: IndexingErrorClass;
}

/**
 * #2766 S2+ — Stable, ordered list of error patterns → error class.
 *
 * Order matters: more specific patterns must come BEFORE catch-alls.
 * E.g. "claude session xxx not found" must match `claude_session_not_found`
 * before falling through to the generic `file_not_found` match.
 *
 * The patterns are case-insensitive substring matches on `error.message`.
 * Add new entries here AND in the union type `IndexingErrorClass` AND in
 * tests/unit/services/background-services.test.ts.
 */
interface ErrorPattern {
    errorClass: IndexingErrorClass;
    patterns: string[];
}

const ERROR_PATTERNS: readonly ErrorPattern[] = [
    // Store-layer failure of the indexing chain — deliberately FIRST (#4352).
    //
    // `VectorIndexer` words it as « circuit breaker active or repeated upsert
    // errors (N points already written) ». The trailing count makes this message
    // collide with the bare status codes below: for N = 401 the boundary-aware
    // match on '401' succeeds, and the task would be classified `auth_failed` —
    // PERMANENT, hence dead-lettered and never re-armed, for a failure that is
    // transient and that po-2027 measured recurring on three lanes on 05/11.
    // A textual pattern evaluated before the numeric ones closes that trap
    // without touching the message the indexer writes.
    {
        errorClass: 'qdrant_upsert_failed',
        patterns: ['circuit breaker active', 'repeated upsert errors'],
    },
    // Permanent — task cannot be indexed no matter how many retries (operator action required).
    {
        errorClass: 'claude_session_not_found',
        patterns: ['claude code session', 'claude session'], // Most specific — must precede 'not found'.
    },
    {
        errorClass: 'file_not_found',
        patterns: ['file not found', 'enoent'],
    },
    {
        errorClass: 'access_denied',
        patterns: ['access denied'],
    },
    {
        errorClass: 'permission_denied',
        patterns: ['permission denied', 'eperm'],
    },
    {
        errorClass: 'invalid_format',
        patterns: ['invalid format'],
    },
    {
        errorClass: 'corrupted_data',
        patterns: ['corrupted data'],
    },
    {
        errorClass: 'quota_exceeded',
        patterns: ['quota exceeded'],
    },
    {
        errorClass: 'auth_failed',
        patterns: ['authentication failed', '401', 'unauthorized', 'invalid api key'],
    },
    // Transient — retry with backoff. NEVER triggers key rotation.
    {
        errorClass: 'service_503',
        patterns: ['service unavailable', '503', '502', '500 internal'],
    },
    {
        errorClass: 'rate_limit',
        patterns: ['rate limit', '429', 'too many requests'],
    },
    {
        errorClass: 'network_timeout',
        patterns: ['network error', 'connection timeout', 'network timeout'],
    },
    {
        errorClass: 'connection_reset',
        // 'connection error' is the wording the embedding HTTP layer actually
        // produces (`Connection error.`, 3 723 of them in one ai-01 session on
        // 25/10) — it matched neither 'connection reset' nor 'econnreset', so
        // those failures were counted as `unknown` and po-2027 had to spot them
        // by hand on 05/11 (#4352).
        patterns: ['econnreset', 'connection reset', 'connection error'],
    },
    {
        errorClass: 'dns_failure',
        patterns: ['enotfound', 'getaddrinfo'],
    },
    {
        errorClass: 'embedding_timeout',
        patterns: ['indexing timeout', 'embedding timeout', 'timeout waiting', 'task timeout'],
    },
    // #4352 résidu — « Embedding incomplete for task X: N/M sub-chunks without a
    // vector (W points written, kept for the retry) » (VectorIndexer.ts:1529).
    // The attempt wrote what it got, the pre-flight dedup re-embeds only the
    // missing sub-chunks: TRANSIENT by construction (the throw is NETWORK_ERROR).
    // 15 such rows stayed `unknown` in the dead-letter po-2023 measured on 05/11.
    //
    // Deliberately LAST — the OPPOSITE placement of `qdrant_upsert_failed` above.
    // When the message carries « — last embedding error: <cause> », the cause is
    // the actionable word: `502 <!DOCTYPE html` is a service_503, `Connection
    // error.` a connection_reset (both measured on ai-01 27/10, pinned by
    // « does not read a status code inside a quoted task id »). Evaluating this
    // stage pattern first would swallow those two transport classes and move the
    // failures the operator can act on into a bucket that says only « chunks
    // missing ». Falling through to here means no transport cause was stated at
    // all — which is exactly the residual these 15 rows were.
    {
        errorClass: 'embedding_incomplete',
        patterns: ['embedding incomplete'],
    },
] as const;

/**
 * Permanent error classes — anything matching one of these moves the task to
 * the dead-letter queue and is NOT re-queued by the refresh worker.
 */
const PERMANENT_ERROR_CLASSES: ReadonlySet<IndexingErrorClass> = new Set<IndexingErrorClass>([
    'claude_session_not_found',
    'file_not_found',
    'access_denied',
    'permission_denied',
    'invalid_format',
    'corrupted_data',
    'quota_exceeded',
    'auth_failed',
]);

/**
 * #2766 S2+ — Classify an indexing error.
 *
 * Returns `{ isPermanent, errorClass }` so callers can both gate retries AND
 * expose the fine-grained class to operators (dead-letter UI, dashboards).
 *
 * Backward compatibility: callers that previously used `classifyIndexingError(err)`
 * for its boolean can use the helper `isPermanentIndexingError(err)` instead.
 */
export function classifyIndexingError(error: any): IndexingErrorClassification {
    const errorMessage = error?.message ? String(error.message).toLowerCase() : '';

    if (!errorMessage) {
        return { isPermanent: false, errorClass: 'unknown' };
    }

    for (const { errorClass, patterns } of ERROR_PATTERNS) {
        if (patterns.some(pat => matchesPattern(errorMessage, pat.toLowerCase()))) {
            return {
                isPermanent: PERMANENT_ERROR_CLASSES.has(errorClass),
                errorClass,
            };
        }
    }

    return { isPermanent: false, errorClass: 'unknown' };
}

/**
 * #4440 — reconcile a STORED error class with the message stored BESIDE it.
 *
 * `markIndexingFailure()` rewrites `indexError` on every attempt, so the pair
 * (`indexError`, `indexingState.errorClass`) only describes the same failure
 * when the class is rewritten too. Reading `errorClass ?? classify(message)`
 * therefore hands the verdict to whichever value is OLDER — measured on web1:
 * 9 of 115 dead-letter rows carried `auth_failed`, `rate_limit` or
 * `service_503` beside a message saying "Indexing timeout … after 300000ms".
 *
 * A timeout is the one case that precedence cannot settle: it names no HTTP
 * cause, so no HTTP class can legitimately be attached to it. The message
 * wins, and the divergence is REPORTED through `repairedFrom` rather than
 * silently overwritten — a repair nobody can see is a repair nobody can audit.
 */
export function reconcileErrorClass(
    message: string,
    storedClass?: string | null,
): { errorClass: IndexingErrorClass; repairedFrom?: string } {
    const derivedFromMessage = classifyIndexingError({ message }).errorClass;
    const stored = storedClass ?? undefined;

    if (stored && stored !== derivedFromMessage && derivedFromMessage === 'embedding_timeout') {
        return { errorClass: 'embedding_timeout', repairedFrom: stored };
    }

    return { errorClass: (stored as IndexingErrorClass | undefined) ?? derivedFromMessage };
}

/**
 * Backward-compatibility shim — returns the boolean verdict only.
 * New code should use `classifyIndexingError(error).isPermanent`.
 */
export function isPermanentIndexingError(error: any): boolean {
    return classifyIndexingError(error).isPermanent;
}

/**
 * Sauvegarde un squelette sur le disque.
 * Accepts SkeletonHeader (from cache) — merges updated metadata into the
 * existing on-disk full skeleton so the sequence is preserved.
 * Also accepts StoredConversation (full) which is written directly.
 */
export async function saveSkeletonToDisk(skeleton: SkeletonHeader): Promise<void> {
    try {
        const storageLocations = await RooStorageDetector.detectStorageLocations();
        if (storageLocations.length === 0) {
            throw new RooStorageDetectorError(
                'Aucun emplacement de stockage Roo trouvé',
                RooStorageDetectorErrorCode.NO_STORAGE_FOUND,
                { function: 'saveSkeletonToDisk', skeletonTaskId: skeleton.taskId }
            );
        }

        // ✅ FIX CRITIQUE: Utiliser tasks/.skeletons comme build-skeleton-cache.tool.ts
        const tasksDir = path.join(storageLocations[0], 'tasks');
        const skeletonsCacheDir = path.join(tasksDir, '.skeletons');
        await fs.mkdir(skeletonsCacheDir, { recursive: true });

        const filePath = path.join(skeletonsCacheDir, `${skeleton.taskId}.json`);

        // If the input already has a sequence (StoredConversation), write directly.
        // Otherwise merge header metadata into existing on-disk skeleton to preserve sequence.
        let toWrite: any = skeleton;
        if (!('sequence' in skeleton)) {
            try {
                let existing = await fs.readFile(filePath, 'utf8');
                if (existing.charCodeAt(0) === 0xFEFF) existing = existing.slice(1);
                const parsed = JSON.parse(existing);
                if (parsed && Array.isArray(parsed.sequence)) {
                    // Merge: keep on-disk sequence, update header fields
                    toWrite = { ...parsed, ...skeleton, sequence: parsed.sequence };
                }
            } catch {
                // #1325: No existing file — don't write header-only data to disk.
                // Header-only files corrupt the skeleton cache because loadFullSkeleton
                // returns them as valid skeletons without sequence, causing 0 exchanges
                // in trace summarize.
                return;
            }
        }

        await fs.writeFile(filePath, JSON.stringify(toWrite, null, 2), 'utf8');

        // Skeleton saved successfully
    } catch (error: any) {
        console.error(`Erreur lors de la sauvegarde du squelette ${skeleton.taskId}:`, error);
    }
}