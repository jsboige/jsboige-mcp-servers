import { promises as fs } from 'fs';
import * as path from 'path';
import { Schemas } from '@qdrant/js-client-rest';
import { getQdrantClient } from './qdrant.js';
import { StateManagerError } from '@vibesync/core/types/errors';

// Import des nouveaux modules
import { validateVectorGlobal } from './task-indexer/EmbeddingValidator.js';
import { getHostIdentifier } from './task-indexer/ChunkExtractor.js';
import { QdrantHealthMonitor, logNetworkMetrics } from './task-indexer/QdrantHealthMonitor.js';
import {
    indexTask as indexTaskVector,
    resetCollection as resetCollectionVector,
    countPointsByHostOs as countPointsByHostOsVector,
    cleanupOldVectors as cleanupOldVectorsVector,
    updateSkeletonIndexTimestamp,
    upsertPointsBatch,
    qdrantRateLimiter, IndexTaskProgressOptions } from './task-indexer/VectorIndexer.js';

type PointStruct = Schemas['PointStruct'];

// Réexport des fonctions pour compatibilité
export { getHostIdentifier };

/**
 * Indexe une seule tâche en créant des chunks granulaires, en générant des embeddings
 * sélectivement et en les stockant dans Qdrant.
 * @param taskId L'ID de la tâche à indexer.
 * @param taskPath Le chemin complet vers le répertoire de la tâche.
 * @param source Source de la tâche ('roo' ou 'claude-code'), défaut: 'roo'
 */
export async function indexTask(taskId: string, taskPath: string, source: 'roo' | 'claude-code' | 'zoo-code' = 'roo', metadata?: { workspace?: string; title?: string }, options?: IndexTaskProgressOptions): Promise<PointStruct[]> {
    return indexTaskVector(taskId, taskPath, source, metadata, options);
}

/**
 * Classe TaskIndexer pour l'architecture à 2 niveaux
 * Agit maintenant comme une façade vers les modules spécialisés
 */
export class TaskIndexer {
    private qdrantClient = getQdrantClient();
    private healthMonitor = new QdrantHealthMonitor();

    /**
     * Valide qu'un vecteur a la bonne dimension et ne contient pas de NaN/Infinity
     */
    private validateVector(vector: number[], expectedDim: number = 1536): void {
        validateVectorGlobal(vector, expectedDim);
    }

    /**
     * Vérifie la santé de la collection et log les métriques
     */
    private async checkCollectionHealth(): Promise<{
        status: string;
        points_count: number;
        segments_count: number;
        indexed_vectors_count: number;
        optimizer_status: string;
    }> {
        return this.healthMonitor.checkCollectionHealth();
    }

    /**
     * Insère des points avec batching intelligent et monitoring
     * @param points - Points à insérer
     * @param options - Options d'insertion
     */
    private async upsertPointsBatch(
        points: Array<{ id: string; vector: number[]; payload: any }>,
        options?: {
            batchSize?: number;
            waitOnLast?: boolean;
            maxRetries?: number;
        }
    ): Promise<void> {
        return upsertPointsBatch(points, options);
    }

    /**
     * Initialise le health check périodique
     */
    startHealthCheck(): void {
        this.healthMonitor.startHealthCheck();
    }

    /**
     * Arrête le health check périodique
     */
    stopHealthCheck(): void {
        this.healthMonitor.stopHealthCheck();
    }

    /**
     * Indexe une tâche à partir de son ID (trouve automatiquement le chemin)
     */
    async indexTask(taskId: string, source: 'roo' | 'claude-code' | 'zoo-code' = 'roo', metadata?: { workspace?: string; title?: string }, options?: IndexTaskProgressOptions): Promise<PointStruct[]> {
        try {
            // #604/#937: For Claude Code sessions, resolve path via ClaudeStorageDetector
            // Supports two taskId formats:
            //   - Per-project (legacy): claude-{projectDir}  → indexes all JSONL files in dir
            //   - Per-session (#937):   claude-{projectDir}--{sessionUUID} → indexes single JSONL file
            if (source === 'claude-code') {
                const { ClaudeStorageDetector } = await import('../utils/claude-storage-detector.js');
                const locations = await ClaudeStorageDetector.detectStorageLocations();
                const suffix = taskId.replace(/^claude-/, '');
                for (const loc of locations) {
                    const basename = path.basename(loc.projectPath);
                    if (basename === suffix) {
                        // Per-project taskId (legacy): index entire project directory
                        const points = await indexTask(taskId, loc.projectPath, source, metadata, options);
                        return points;
                    }
                    // #937: Per-session taskId — match project dir prefix, resolve specific JSONL file
                    if (suffix.startsWith(basename + '--')) {
                        const sessionUuid = suffix.substring(basename.length + 2);
                        const sessionFile = path.join(loc.projectPath, sessionUuid + '.jsonl');
                        // #4352: only the location probe may mean "not here". An error from the
                        // indexing itself (embedding 503, auth, Qdrant) used to be swallowed by the
                        // same catch and resurface as "session not found", a class never retried.
                        let present = true;
                        try {
                            await fs.access(sessionFile);
                        } catch {
                            present = false; // File doesn't exist in this location, continue searching
                        }
                        if (present) {
                            // Pass the specific file — extractChunksFromClaudeSession() handles single files
                            return await indexTask(taskId, sessionFile, source, metadata, options);
                        }
                    }
                }
                throw new StateManagerError(
                    `Claude Code session ${taskId} not found`,
                    'TASK_NOT_FOUND',
                    'TaskIndexer',
                    { taskId }
                );
            }

            // Standard Roo task resolution
            const { RooStorageDetector } = await import('../utils/roo-storage-detector.js');
            const locations = await RooStorageDetector.detectStorageLocations();

            for (const location of locations) {
                const taskPath = path.join(location, 'tasks', taskId);
                // #4352: same split as the Claude branch — an indexing error must not read as "not found".
                let present = true;
                try {
                    await fs.access(taskPath);
                } catch {
                    present = false; // Tâche pas dans ce location, on continue
                }
                if (present) {
                    const points = await indexTask(taskId, taskPath, source, metadata, options);

                    // FIX ARCHITECTURAL: Mettre à jour le squelette ICI, pas dans index.ts
                    await this.updateSkeletonIndexTimestamp(taskId, location);

                    return points;
                }
            }

            throw new StateManagerError(
                `Task ${taskId} not found in any storage location`,
                'TASK_NOT_FOUND',
                'TaskIndexer',
                { taskId, searchedLocations: locations }
            );
        } catch (error) {
            console.error(`Error indexing task ${taskId}:`, error);
            throw error;
        }
    }

    /**
     * FIX ARCHITECTURAL: Met à jour le timestamp d'indexation dans le squelette
     * Cette responsabilité devrait être ICI, pas dans index.ts
     */
    async updateSkeletonIndexTimestamp(taskId: string, storageLocation: string): Promise<void> {
        return updateSkeletonIndexTimestamp(taskId, storageLocation);
    }

    /**
     * Réinitialise complètement la collection Qdrant.
     * @param options.force - Required to wipe a populated collection (fleet-safety floor).
     */
    async resetCollection(options?: { force?: boolean }): Promise<void> {
        return resetCollectionVector(options);
    }

    /**
     * Vérifie l'état de la collection Qdrant
     */
    async getCollectionStatus(): Promise<{ exists: boolean; count: number }> {
        return this.healthMonitor.getCollectionStatus();
    }

    /**
     * Compte les points dans Qdrant pour un host_os spécifique.
     * `null` = aucun nombre par hôte pour cette collection (#4928) : l'appelant ne compare pas.
     */
    async countPointsByHostOs(hostOs: string): Promise<number | null> {
        return countPointsByHostOsVector(hostOs);
    }

    /**
     * Supprime les vecteurs plus anciens qu'un âge donné (#1658)
     */
    async cleanupOldVectors(
        maxAgeDays: number = 90,
        dryRun: boolean = false,
        workspaceFilter?: string
    ): Promise<{ deletedCount: number; cutoffDate: string; workspaceFilter?: string }> {
        return cleanupOldVectorsVector(maxAgeDays, dryRun, workspaceFilter);
    }
}
