/**
 * MCP Tool unifié pour les opérations de résumé et synthèse RooSync
 *
 * CONS-12: Consolidation Summary 3→1
 * - Remplace: generate_trace_summary, generate_cluster_summary, get_conversation_synthesis
 * - Approche: Type-based action dispatcher
 *
 * Ce tool expose toutes les fonctionnalités de résumé via une interface unifiée
 * avec dispatch basé sur le paramètre `type`.
 *
 * @version 1.0.0
 * @author CONS-12 Implementation
 */

import { Tool } from '@modelcontextprotocol/sdk/types.js';
import { StateManagerError } from '@vibesync/core/types/errors';
import type { StoredConversation } from '../../services/unified-store/types.js';
import { resolveMaxOutputLength } from '../conversation/output-bound.js';

// Import des handlers existants
import {
    handleGenerateTraceSummary,
    GenerateTraceSummaryArgs
} from './generate-trace-summary.tool.js';
import {
    handleGenerateClusterSummary,
    GenerateClusterSummaryArgs
} from './generate-cluster-summary.tool.js';
import {
    handleGetConversationSynthesis,
    GetConversationSynthesisArgs
} from './get-conversation-synthesis.tool.js';

// Import des détecteurs de stockage (Roo + Claude)
import { RooStorageDetector } from '../../utils/roo-storage-detector.js';
import { ClaudeStorageDetector } from '../../utils/claude-storage-detector.js';

/**
 * Arguments du tool roosync_summarize unifié
 * Combine tous les paramètres possibles des 3 outils originaux
 */
export interface RooSyncSummarizeArgs {
    /** Type d'opération de résumé */
    type: 'trace' | 'cluster' | 'synthesis';

    /** ID de la tâche (requis pour tous les types) */
    taskId: string;

    /** Source des conversations : 'roo' (défaut) ou 'claude' */
    source?: 'roo' | 'claude';

    /** Chemin optionnel pour sauvegarder le fichier */
    filePath?: string;

    /** Format de sortie (markdown/html/json pour trace et cluster, json/markdown pour synthesis) */
    outputFormat?: 'markdown' | 'html' | 'json';

    // ===== Options communes trace/cluster =====

    /** Niveau de détail du résumé (#3196: Compact et NoToolParams exposés) */
    detailLevel?: 'Full' | 'NoTools' | 'NoToolParams' | 'Compact' | 'NoResults' | 'Messages' | 'Summary' | 'UserOnly';

    /** Nombre max de caractères avant troncature (0 = pas de troncature) */
    truncationChars?: number;

    /** Utiliser un format compact pour les statistiques */
    compactStats?: boolean;

    /** Inclure le CSS embarqué */
    includeCss?: boolean;

    /** Générer la table des matières */
    generateToc?: boolean;

    /** Index de début (1-based) pour traiter seulement une plage de messages */
    startIndex?: number;

    /** Index de fin (1-based) pour traiter seulement une plage de messages */
    endIndex?: number;

    // ===== Options spécifiques cluster =====

    /** Liste des IDs des tâches enfantes (optionnel, peut être auto-détecté) */
    childTaskIds?: string[];

    /** Mode de clustering */
    clusterMode?: 'aggregated' | 'detailed' | 'comparative';

    /** Inclure les statistiques de grappe */
    includeClusterStats?: boolean;

    /** Activer l'analyse cross-task */
    crossTaskAnalysis?: boolean;

    /** Profondeur maximale de grappe */
    maxClusterDepth?: number;

    /** Critère de tri des tâches */
    clusterSortBy?: 'chronological' | 'size' | 'activity' | 'alphabetical';

    /** Inclure la timeline de grappe */
    includeClusterTimeline?: boolean;

    /** Troncature spécifique aux grappes */
    clusterTruncationChars?: number;

    /** Montrer les relations entre tâches */
    showTaskRelationships?: boolean;

    /** Taille maximale de la réponse, en caractères (#5342 ; défaut : celui de `view`) */
    maxOutputLength?: number;
}

/**
 * Définition du tool MCP roosync_summarize
 */
export const roosyncSummarizeTool: Tool = {
    name: "roosync_summarize",
    description: "Outil unifié pour générer des résumés et synthèses de conversations (trace, cluster, synthesis) - Supporte Roo et Claude Code",
    inputSchema: {
        type: "object",
        properties: {
            type: {
                type: "string",
                enum: ["trace", "cluster", "synthesis"],
                description: "Type d'opération: 'trace' (résumé simple), 'cluster' (grappe de tâches), 'synthesis' (synthèse LLM)"
            },
            taskId: {
                type: "string",
                description: "ID de la tâche (ou tâche racine pour cluster)"
            },
            source: {
                type: "string",
                enum: ["roo", "claude"],
                description: "Source des conversations : 'roo' (Roo Code, défaut) ou 'claude' (Claude Code)",
                default: "roo"
            },
            filePath: {
                type: "string",
                description: "Chemin optionnel pour sauvegarder le fichier (si omis, retourne le contenu)"
            },
            outputFormat: {
                type: "string",
                enum: ["markdown", "html", "json"],
                description: "Format de sortie. trace: markdown/html/json. cluster: markdown/html/json (enveloppe clusterMetadata+statistics+content). synthesis: json/markdown",
                default: "markdown"
            },

            // Options communes trace/cluster
            detailLevel: {
                type: "string",
                enum: ["Full", "NoTools", "NoToolParams", "Compact", "NoResults", "Messages", "Summary", "UserOnly"],
                description: "Niveau de détail du résumé (défaut: Full). NoTools = alias de Compact ; NoToolParams = params masqués, résultats conservés (debug)",
                default: "Full"
            },
            truncationChars: {
                type: "number",
                description: "Nombre max de caractères avant troncature (0 = pas de troncature)",
                default: 0
            },
            compactStats: {
                type: "boolean",
                description: "Utiliser un format compact pour les statistiques",
                default: false
            },
            includeCss: {
                type: "boolean",
                description: "Inclure le CSS embarqué pour le styling",
                default: true
            },
            generateToc: {
                type: "boolean",
                description: "Générer la table des matières interactive",
                default: true
            },
            startIndex: {
                type: "number",
                description: "Index de début (1-based) pour traiter seulement une plage de messages",
                minimum: 1
            },
            endIndex: {
                type: "number",
                description: "Index de fin (1-based) pour traiter seulement une plage de messages",
                minimum: 1
            },

            // Options spécifiques cluster
            childTaskIds: {
                type: "array",
                items: { type: "string" },
                description: "Liste des IDs des tâches enfantes (si non fourni, sera auto-détecté)"
            },
            clusterMode: {
                type: "string",
                enum: ["aggregated", "detailed", "comparative"],
                description: "Mode de génération du résumé de grappe (défaut: aggregated)",
                default: "aggregated"
            },
            includeClusterStats: {
                type: "boolean",
                description: "Inclure les statistiques spécifiques aux grappes",
                default: true
            },
            crossTaskAnalysis: {
                type: "boolean",
                description: "Activer l'analyse des patterns croisés entre tâches",
                default: false
            },
            maxClusterDepth: {
                type: "number",
                description: "Profondeur maximale de la hiérarchie de grappe à analyser",
                default: 10
            },
            clusterSortBy: {
                type: "string",
                enum: ["chronological", "size", "activity", "alphabetical"],
                description: "Critère de tri des tâches dans la grappe (défaut: chronological)",
                default: "chronological"
            },
            includeClusterTimeline: {
                type: "boolean",
                description: "Inclure une timeline chronologique de la grappe",
                default: false
            },
            clusterTruncationChars: {
                type: "number",
                description: "Troncature spécifique pour le contenu des tâches dans le mode agrégé",
                default: 0
            },
            showTaskRelationships: {
                type: "boolean",
                description: "Montrer explicitement les relations parent-enfant entre tâches",
                default: true
            }
        },
        required: ["type", "taskId"]
    }
};

/**
 * #5233 — relit depuis le store PG le corps d'une conversation que la source
 * locale ne porte pas (session d'une autre machine), avec le budget de contenu
 * du type de résumé. Même chargeur et même gate que `view` (#2191). Ne lève
 * jamais : gate off, ligne absente ou PG injoignable → null (chemin local).
 */
async function loadPgBodyForSummarize(
    taskId: string,
    maxContentLength?: number
): Promise<StoredConversation | null> {
    try {
        const { loadPgConversationBody } = await import('../../services/unified-store/conversation-list-store.js');
        return await loadPgConversationBody(taskId, { maxContentLength });
    } catch {
        return null;
    }
}

/**
 * #5342 — une conversation lue par ses deux bouts prend le compte du store, qui la tient
 * entière ; comme `view` (rx#6061). Ne lève jamais : sans store, le compte lu reste.
 */
async function withWholeMessageCount(skeleton: StoredConversation): Promise<StoredConversation> {
    if (skeleton.metadata?.partialRead !== true) return skeleton;
    try {
        const { announceStoredMessageCount } = await import('../../services/unified-store/conversation-list-store.js');
        return await announceStoredMessageCount(skeleton);
    } catch {
        return skeleton;
    }
}

/**
 * A local Claude session, read from its transcript at every call, with the
 * store's count when the read was partial. Null when no local project owns the id.
 * Shared by both sources of `summarize` (rx#6123): the one of a call that names no
 * `source` used to read the shared cache, hence messages cut at the 400 characters
 * of a skeleton and the state of the first read.
 */
export async function readLocalClaudeConversation(
    taskId: string,
    maxContentLength?: number
): Promise<StoredConversation | null> {
    const allLocations = await ClaudeStorageDetector.detectStorageLocations();
    // #5233 — seuls les projets qui POSSÈDENT l'id sont ouverts, même
    // prédicat que `view` (findConversationById #852/#937). L'ancien
    // repli « aucune location matchante → toutes » agrégeait le premier
    // projet venu sous un id inconnu : un UUID nu avec source "claude"
    // rendait la trace d'une AUTRE tâche, sans erreur (po-2024, 12/12).
    // Un id hors de la forme rendue par `list` ne scanne rien : repli PG
    // exact, puis « introuvable ».
    const suffix = taskId.startsWith('claude-') ? taskId.substring(7) : null;
    const searchLocations = suffix === null
        ? []
        : allLocations.filter(loc => loc.projectName === suffix || suffix.startsWith(loc.projectName + '--'));

    for (const location of searchLocations) {
        const skeleton = await ClaudeStorageDetector.analyzeConversation(
            taskId,
            location.projectPath,
            { maxContentLength }
        );
        if (skeleton) {
            return await withWholeMessageCount(skeleton);
        }
    }
    return null;
}

/**
 * Crée le bon getter de conversation selon la source
 * @param source 'roo' ou 'claude'
 * @param options Options de parsing (maxContentLength pour contrôler la troncature)
 */
export function createConversationGetter(
    source: 'roo' | 'claude',
    options?: { maxContentLength?: number }
): (taskId: string) => Promise<StoredConversation | null> {
    // #2191 — mémo request-scoped : cette closure est créée PAR REQUÊTE par
    // handleRooSyncSummarize ; NarrativeContextBuilderService re-fetch le même
    // id 6+ fois par synthèse (mesure c.576 : detect×6 + analyze×6 = re-parse
    // complet ×6 du même JSONL, 759 ms pour 6,3 Mo). Un Map par closure borne
    // le coût à UN parse par id PAR REQUÊTE — la fraîcheur inter-requêtes est
    // inchangée (une nouvelle requête = nouvelle closure = nouveau parse).
    // Les null (id absent) sont mémoïsés aussi : re-fetcher un miss ne fait que
    // rejouer le scan qui vient d'échouer.
    const requestCache = new Map<string, StoredConversation | null>();
    return async (taskId: string) => {
        if (source === 'claude') {
            if (requestCache.has(taskId)) {
                return requestCache.get(taskId) ?? null;
            }
            const local = await readLocalClaudeConversation(taskId, options?.maxContentLength);
            if (local) {
                requestCache.set(taskId, local);
                return local;
            }
            // #5233 — conversation listée par le palier PG (session d'une autre
            // machine) : aucun fichier local, mais `view` la sert depuis le
            // unified store (#2191). Un miss ou une panne PG garde le
            // comportement historique : null, puis « introuvable ».
            const pgSkeleton = await loadPgBodyForSummarize(taskId, options?.maxContentLength);
            if (pgSkeleton) {
                requestCache.set(taskId, pgSkeleton);
                return pgSkeleton;
            }
            requestCache.set(taskId, null);
            return null;
        } else {
            // Pour Roo (défaut), on utilise le cache Roo existant
            // Note: Cette implémentation nécessite le state.conversationCache
            // qui sera injecté depuis l'extérieur
            throw new Error('Roo source requires external cache injection');
        }
    };
}

/**
 * Crée le bon finder de tâches enfantes selon la source
 */
function createChildTasksFinder(
    source: 'roo' | 'claude'
): (rootTaskId: string) => Promise<StoredConversation[]> {
    return async (rootTaskId: string) => {
        if (source === 'claude') {
            // #2191 follow-up — la découverte d'enfants pour un root Claude n'est
            // PAS implémentée (stub) : le corps précédent scannait CHAQUE projet
            // (analyzeConversation('dummy') par projet + detectStorageLocations
            // par projet « trouvé ») pour remplir une liste `allTasks` qui
            // n'était JAMAIS remplie — mesure c.573 : cluster source=claude =
            // detect×2 + listProjects×2 + analyze('dummy')×6 par requête, pour
            // un retour [] garanti. Le contrat observable ([] toujours) est
            // préservé tel quel ; seul le travail mort disparaît. Une
            // implémentation réelle (fils par parentTaskId sur sessions
            // Claude) se branchera ici le jour venu.
            return [];
        } else {
            // Pour Roo, logique existante
            throw new Error('Roo source requires external cache injection');
        }
    };
}

/**
 * Handler unifié pour roosync_summarize
 * Dispatche vers le handler approprié selon le type et la source
 */
export async function handleRooSyncSummarize(
    args: RooSyncSummarizeArgs,
    getConversationSkeleton?: (taskId: string) => Promise<StoredConversation | null>,
    findChildTasks?: (rootTaskId: string) => Promise<StoredConversation[]>
): Promise<string> {
    try {
        // Validation des arguments communs
        if (!args.type) {
            throw new StateManagerError(
                'type est requis',
                'VALIDATION_FAILED',
                'RooSyncSummarizeTool',
                { missingParam: 'type' }
            );
        }

        if (!args.taskId) {
            throw new StateManagerError(
                'taskId est requis',
                'VALIDATION_FAILED',
                'RooSyncSummarizeTool',
                { missingParam: 'taskId' }
            );
        }

        // #4006: cross-check de la plage à l'entrée unifiée — le delegate
        // (ContentClassifier) rejette aussi les plages inversées, mais la
        // validation ne doit pas dépendre de la sémantique du delegate.
        if (
            args.startIndex !== undefined &&
            args.endIndex !== undefined &&
            args.startIndex > args.endIndex
        ) {
            throw new StateManagerError(
                `startIndex (${args.startIndex}) doit être <= endIndex (${args.endIndex})`,
                'VALIDATION_FAILED',
                'RooSyncSummarizeTool',
                { startIndex: args.startIndex, endIndex: args.endIndex }
            );
        }

        // Déterminer la source (défaut: roo)
        const source = args.source || 'roo';

        // Créer les getters appropriés selon la source
        let actualGetConversationSkeleton: (taskId: string) => Promise<StoredConversation | null>;
        let actualFindChildTasks: ((rootTaskId: string) => Promise<StoredConversation[]>) | undefined;

        if (source === 'claude') {
            // Pour Claude, créer un getter spécial avec contenu adapté au type d'opération
            // trace/cluster: 2000 chars (meaningful snippets for stats/display)
            // synthesis: 5000 chars (richer context for LLM analysis)
            // (#798: default 400 was too aggressive, losing 60%+ of message content)
            const maxContentLength = args.type === 'synthesis' ? 5000 : 2000;
            actualGetConversationSkeleton = createConversationGetter('claude', { maxContentLength });
            actualFindChildTasks = createChildTasksFinder('claude');
        } else {
            // Pour Roo, utiliser les getters injectés
            if (!getConversationSkeleton) {
                throw new StateManagerError(
                    'getConversationSkeleton est requis pour source=roo',
                    'VALIDATION_FAILED',
                    'RooSyncSummarizeTool',
                    { source: 'roo' }
                );
            }
            actualGetConversationSkeleton = getConversationSkeleton;
            actualFindChildTasks = findChildTasks;
        }

        // Dispatch basé sur le type
        switch (args.type) {
            case 'trace':
                return await dispatchTraceHandler(args, actualGetConversationSkeleton);

            case 'cluster':
                return await dispatchClusterHandler(args, actualGetConversationSkeleton, actualFindChildTasks);

            case 'synthesis':
                return await dispatchSynthesisHandler(args, actualGetConversationSkeleton);

            default:
                throw new StateManagerError(
                    `Type d'opération non supporté: ${args.type}`,
                    'INVALID_TYPE',
                    'RooSyncSummarizeTool',
                    { type: args.type, supportedTypes: ['trace', 'cluster', 'synthesis'] }
                );
        }

    } catch (error) {
        if (error instanceof StateManagerError) {
            throw error;
        }
        const errorMessage = error instanceof Error ? error.message : 'Erreur inconnue';
        throw new StateManagerError(
            `Erreur lors du résumé/synthèse: ${errorMessage}`,
            'SUMMARIZE_FAILED',
            'RooSyncSummarizeTool',
            { type: args.type, taskId: args.taskId, originalError: errorMessage }
        );
    }
}

/**
 * Dispatch vers handleGenerateTraceSummary
 */
async function dispatchTraceHandler(
    args: RooSyncSummarizeArgs,
    getConversationSkeleton: (taskId: string) => Promise<StoredConversation | null>
): Promise<string> {
    // Convertir les args unifiés vers les args spécifiques trace
    const traceArgs: Partial<GenerateTraceSummaryArgs> = {
        taskId: args.taskId,
        filePath: args.filePath,
        detailLevel: args.detailLevel,
        outputFormat: args.outputFormat as 'markdown' | 'html' | undefined,
        truncationChars: args.truncationChars,
        compactStats: args.compactStats,
        includeCss: args.includeCss,
        generateToc: args.generateToc,
        startIndex: args.startIndex,
        endIndex: args.endIndex,
        maxOutputLength: resolveMaxOutputLength(args.maxOutputLength)
    };

    const result = await handleGenerateTraceSummary(
        traceArgs as GenerateTraceSummaryArgs,
        getConversationSkeleton
    );

    // Injecter type discrimination pour JSON
    if (args.outputFormat === 'json') {
        const parsed = JSON.parse(result);
        parsed.type = 'trace';
        return JSON.stringify(parsed, null, 2);
    }

    return result;
}

/**
 * Dispatch vers handleGenerateClusterSummary
 */
async function dispatchClusterHandler(
    args: RooSyncSummarizeArgs,
    getConversationSkeleton: (taskId: string) => Promise<StoredConversation | null>,
    findChildTasks?: (rootTaskId: string) => Promise<StoredConversation[]>
): Promise<string> {
    // Convertir les args unifiés vers les args spécifiques cluster
    const clusterArgs: Partial<GenerateClusterSummaryArgs> = {
        rootTaskId: args.taskId,
        childTaskIds: args.childTaskIds,
        detailLevel: args.detailLevel,
        outputFormat: args.outputFormat as 'markdown' | 'html' | 'json' | undefined,
        truncationChars: args.truncationChars,
        compactStats: args.compactStats,
        includeCss: args.includeCss,
        generateToc: args.generateToc,
        clusterMode: args.clusterMode,
        includeClusterStats: args.includeClusterStats,
        crossTaskAnalysis: args.crossTaskAnalysis,
        maxClusterDepth: args.maxClusterDepth,
        clusterSortBy: args.clusterSortBy,
        includeClusterTimeline: args.includeClusterTimeline,
        clusterTruncationChars: args.clusterTruncationChars,
        showTaskRelationships: args.showTaskRelationships,
        startIndex: args.startIndex,
        endIndex: args.endIndex,
        maxOutputLength: resolveMaxOutputLength(args.maxOutputLength)
    };

    const result = await handleGenerateClusterSummary(
        clusterArgs as GenerateClusterSummaryArgs,
        getConversationSkeleton,
        findChildTasks
    );

    // Injecter type discrimination pour JSON
    if (args.outputFormat === 'json') {
        const parsed = JSON.parse(result);
        parsed.type = 'cluster';
        return JSON.stringify(parsed, null, 2);
    }

    return result;
}

/**
 * Dispatch vers handleGetConversationSynthesis
 */
async function dispatchSynthesisHandler(
    args: RooSyncSummarizeArgs,
    getConversationSkeleton: (taskId: string) => Promise<StoredConversation | null>
): Promise<string> {
    // Convertir les args unifiés vers les args spécifiques synthesis
    const synthesisArgs: Partial<GetConversationSynthesisArgs> = {
        taskId: args.taskId,
        filePath: args.filePath,
        outputFormat: args.outputFormat as 'json' | 'markdown' | undefined
    };

    const result = await handleGetConversationSynthesis(
        synthesisArgs as GetConversationSynthesisArgs,
        getConversationSkeleton
    );

    // handleGetConversationSynthesis peut retourner string ou ConversationAnalysis
    // On convertit en string si nécessaire
    if (typeof result === 'string') {
        return result;
    } else {
        // Si c'est un objet, on le sérialise en JSON
        return JSON.stringify(result, null, 2);
    }
}
