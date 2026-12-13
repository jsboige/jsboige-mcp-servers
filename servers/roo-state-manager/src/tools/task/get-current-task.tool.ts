/**
 * Outil pour récupérer la tâche actuellement active dans un workspace donné
 */

import { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { StateManagerError } from '@vibesync/core/types/errors';
import type { StoredConversation } from '../../services/unified-store/types.js';
import { ClaudeStorageDetector } from '../../utils/claude-storage-detector.js';
import { normalizePath } from '../../utils/path-normalizer.js';
import { probeClaudeSessionWrites, type ClaudeSessionWrite } from '../../utils/claude-session-liveness.js';
import { scanDiskForNewTasks } from './disk-scanner.js';

/** Préfixe des identifiants de tâche par session Claude Code (#937). */
const CLAUDE_TASK_PREFIX = 'claude-';

/**
 * Interface pour le résultat de get_current_task
 */
interface CurrentTaskResult {
    task_id: string;
    title?: string;
    workspace_path?: string;
    created_at: string;
    updated_at: string;
    message_count: number;
    action_count: number;
    total_size: number;
    parent_task_id?: string;
    mode?: string;
}

/**
 * Trouve la tâche la plus récente d'un workspace : classe le cache, puis vérifie sur le
 * disque si une session Claude Code plus récente existe (#5343)
 */
async function findMostRecentTask(
    conversationCache: Map<string, StoredConversation>,
    workspace?: string,
    forceRescan: boolean = true
): Promise<StoredConversation | undefined> {
    // ÉTAPE 1: Scanner le disque pour nouvelles conversations
    if (forceRescan) {
        try {
            const newTasks = await scanDiskForNewTasks(conversationCache, workspace);
            
            // Ajouter les nouvelles tâches au cache
            for (const task of newTasks) {
                conversationCache.set(task.taskId, task);
            }
            
            if (newTasks.length > 0) {
                console.log(`[get_current_task] Discovered ${newTasks.length} new task(s) not in cache`);
            }
        } catch (error) {
            console.error('[get_current_task] Error during disk scan:', error);
            // Continue avec le cache existant si le scan échoue
        }
    }
    
    // ÉTAPE 2: Filtrer et trier (logique existante inchangée)
    if (conversationCache.size === 0) {
        return undefined;
    }
    
    let validTasks = Array.from(conversationCache.values()).filter(
        s => s.metadata && s.metadata.lastActivity
    );
    
    // Filtrer par workspace si spécifié
    if (workspace) {
        const normalizedWorkspace = normalizePath(workspace);
        validTasks = validTasks.filter(s => 
            s.metadata.workspace && 
            normalizePath(s.metadata.workspace) === normalizedWorkspace
        );
    }
    
    if (validTasks.length === 0) {
        return undefined;
    }
    
    // Retourner la tâche avec le lastActivity le plus récent
    const mostRecent = validTasks.reduce((latest, current) => {
        return new Date(latest.metadata.lastActivity) > new Date(current.metadata.lastActivity) 
            ? latest 
            : current;
    });

    // #5343 : le plus récent du cache n'est pas forcément la session vive.
    return preferLastWrittenClaudeSession(mostRecent, validTasks, conversationCache, workspace);
}

/**
 * #5343 : rend la session Claude Code du workspace qui a écrit en dernier sur le disque.
 *
 * `metadata.lastActivity` vient du cache mémoire, rafraîchi par le seul processus
 * « leader » du Worker A (`services/worker-a-lock.ts`). Dans tout autre hôte il est figé
 * depuis le démarrage : une session née après n'y est pas, et l'activité d'une session
 * connue n'y paraît pas. La date d'écriture lue sur le disque fait donc foi.
 *
 * - session absente du cache : son transcript est lu une fois, son en-tête mis en cache ;
 * - `lastActivity` d'une entrée existante n'est pas réécrit (le Worker A s'en sert de
 *   curseur) : la date du disque n'est portée que par le résultat ;
 * - sonde en échec : la réponse du cache, jamais une exception.
 * Les tâches hors Claude Code (Roo, Zoo) restent classées par le cache.
 */
async function preferLastWrittenClaudeSession(
    cached: StoredConversation,
    candidates: StoredConversation[],
    conversationCache: Map<string, StoredConversation>,
    workspace?: string
): Promise<StoredConversation> {
    const claudeIds = candidates
        .filter(task => task.taskId.startsWith(CLAUDE_TASK_PREFIX))
        .map(task => task.taskId);
    if (claudeIds.length === 0) {
        return cached;
    }

    let writes: ClaudeSessionWrite[];
    try {
        writes = await probeClaudeSessionWrites(claudeIds);
    } catch (error) {
        console.error('[get_current_task] Disk probe failed, keeping the cache answer:', error);
        return cached;
    }

    const candidateById = new Map(candidates.map(task => [task.taskId, task]));
    const normalizedWorkspace = workspace ? normalizePath(workspace) : undefined;
    const cachedMs = (task: StoredConversation): number => new Date(task.metadata.lastActivity).getTime();
    let best = cached;
    let bestMs = cachedMs(cached);

    for (const write of writes.sort((a, b) => b.lastWriteMs - a.lastWriteMs)) {
        if (write.lastWriteMs <= bestMs) {
            break;
        }

        const known = candidateById.get(write.taskId);
        if (known) {
            best = known;
            bestMs = Math.max(write.lastWriteMs, cachedMs(known));
            break;
        }
        // Au cache sous un autre workspace : le cache en sait plus que la sonde, on passe.
        if (conversationCache.has(write.taskId)) {
            continue;
        }

        const skeleton = await ClaudeStorageDetector.analyzeConversation(write.taskId, write.projectPath);
        const metadata = skeleton?.metadata;
        const inWorkspace = !!metadata?.workspace
            && (!normalizedWorkspace || normalizePath(metadata.workspace) === normalizedWorkspace);
        if (!skeleton || !inWorkspace) {
            continue;
        }

        // Même en-tête que `loadClaudeCodeSessions` ; le corps se charge à la demande.
        const header: StoredConversation = {
            taskId: skeleton.taskId,
            parentTaskId: skeleton.parentTaskId,
            metadata: { ...metadata, source: 'claude-code', dataSource: 'claude' },
            childTaskInstructionPrefixes: skeleton.childTaskInstructionPrefixes,
            isCompleted: skeleton.isCompleted,
            truncatedInstruction: skeleton.truncatedInstruction,
            sequence: [],
        };
        conversationCache.set(write.taskId, header);
        best = header;
        bestMs = Math.max(write.lastWriteMs, cachedMs(header));
        break;
    }

    if (best === cached && bestMs <= cachedMs(cached)) {
        return cached;
    }
    return { ...best, metadata: { ...best.metadata, lastActivity: new Date(bestMs).toISOString() } };
}

/**
 * Définition de l'outil get_current_task
 */
export const getCurrentTaskTool = {
    definition: {
        name: 'get_current_task',
        description: 'Récupère la tâche actuellement active dans un workspace donné. Si aucun workspace n\'est spécifié, utilise le workspace actuel détecté automatiquement.',
        inputSchema: {
            type: 'object',
            properties: {
                workspace: {
                    type: 'string',
                    description: 'Chemin du workspace (détection auto si omis)'
                },
                force_refresh: {
                    type: 'boolean',
                    description: 'Forcer un scan disque (défaut: false). Utile si une nouvelle tâche a été créée récemment.',
                    default: false
                }
            }
        }
    },

    /**
     * Handler pour l'outil get_current_task
     */
    handler: async (
        args: { workspace?: string; force_refresh?: boolean },
        conversationCache: Map<string, StoredConversation>,
        contextWorkspace?: string,
        ensureSkeletonCacheIsFresh?: () => Promise<void>
    ): Promise<CallToolResult> => {
        console.log('[get_current_task] Called with args:', JSON.stringify(args));
        console.log('[get_current_task] Context workspace:', contextWorkspace);
        
        // **FAILSAFE: Auto-rebuild cache si nécessaire**
        if (ensureSkeletonCacheIsFresh) {
            await ensureSkeletonCacheIsFresh();
        }
        
        // Déterminer le workspace à utiliser : args > context > error
        const targetWorkspace = args.workspace || contextWorkspace;
        
        if (!targetWorkspace) {
            throw new StateManagerError(
                'Workspace non fourni et impossible à détecter automatiquement. Veuillez spécifier un workspace explicitement.',
                'WORKSPACE_NOT_SPECIFIED',
                'GetCurrentTaskTool',
                { argsWorkspace: args.workspace, contextWorkspace }
            );
        }
        
        console.log('[get_current_task] Using workspace:', targetWorkspace);

        // Chercher la tâche la plus récente
        // #834: forceRescan désactivé par défaut - le TTL cache (5min) suffit pour la fraîcheur
        // Le scan disque à chaque appel cause des timeouts sur machines avec beaucoup de tâches
        // force_refresh permet de forcer le scan si nécessaire (ex: nouvelle tâche créée récemment)
        const currentTask = await findMostRecentTask(conversationCache, targetWorkspace, args.force_refresh === true);
        
        if (!currentTask) {
            throw new StateManagerError(
                `Aucune tâche trouvée dans le workspace "${targetWorkspace}". Vérifiez que le chemin du workspace est correct ou que des conversations existent.`,
                'NO_TASK_IN_WORKSPACE',
                'GetCurrentTaskTool',
                { workspace: targetWorkspace, cacheSize: conversationCache.size }
            );
        }
        
        // Construire le résultat
        const result: CurrentTaskResult = {
            task_id: currentTask.taskId,
            title: currentTask.metadata.title,
            workspace_path: currentTask.metadata.workspace,
            created_at: currentTask.metadata.createdAt,
            updated_at: currentTask.metadata.lastActivity,
            message_count: currentTask.metadata.messageCount,
            action_count: currentTask.metadata.actionCount,
            total_size: currentTask.metadata.totalSize,
            parent_task_id: currentTask.parentTaskId,
            mode: currentTask.metadata.mode
        };
        
        console.log('[get_current_task] Found task:', currentTask.taskId);
        
        return {
            content: [{
                type: 'text',
                text: JSON.stringify(result, null, 2)
            }]
        };
    }
};