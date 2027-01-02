/**
 * MCP Tool pour générer des résumés intelligents de grappes de tâches Roo
 * 
 * Ce tool expose les fonctionnalités cluster du TraceSummaryService via l'interface MCP,
 * permettant la génération de résumés agrégés pour des groupes de tâches liées.
 */

import { Tool } from '@modelcontextprotocol/sdk/types.js';
import { StateManagerError } from '@vibesync/core/types/errors';
import { TraceSummaryService } from '../../services/TraceSummaryService.js';
import { ExportConfigManager } from '../../services/ExportConfigManager.js';
import { ClusterSummaryOptions } from '../../types/conversation.js';
import type { StoredConversation } from '../../services/unified-store/types.js';
import { largestFit } from '../conversation/output-bound.js';
import { ContentTruncator } from '../smart-truncation/content-truncator.js';

/**
 * Arguments du tool generate_cluster_summary
 */
export interface GenerateClusterSummaryArgs {
    /** ID de la tâche racine de la grappe */
    rootTaskId: string;
    /** Liste des IDs des tâches enfantes (optionnel, peut être auto-détecté) */
    childTaskIds?: string[];
    /** Niveau de détail du résumé (#3196: Compact et NoToolParams exposés) */
    detailLevel?: 'Full' | 'NoTools' | 'NoToolParams' | 'Compact' | 'NoResults' | 'Messages' | 'Summary' | 'UserOnly';
    /** Format de sortie */
    outputFormat?: 'markdown' | 'html' | 'json';
    /** Nombre max de caractères avant troncature (0 = pas de troncature) */
    truncationChars?: number;
    /** Utiliser un format compact pour les statistiques */
    compactStats?: boolean;
    /** Inclure le CSS embarqué */
    includeCss?: boolean;
    /** Générer la table des matières */
    generateToc?: boolean;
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
    /** Index de début (1-based) pour traiter seulement une plage de messages */
    startIndex?: number;
    /** Index de fin (1-based) pour traiter seulement une plage de messages */
    endIndex?: number;
    /** Taille maximale de la réponse, en caractères (#5342). */
    maxOutputLength?: number;
}

/** Place gardée pour l'avis de coupe et les métadonnées, en tête de la réponse. */
const CLUSTER_NOTICE_ROOM = 900;

/** Comment lire ce qu'une grappe coupée laisse dehors. */
const CLUSTER_NEXT = 'Une partie des tâches : childTaskIds. Une tâche en entier : summarize_type "trace" avec son taskId. Plus court : detailLevel "Summary" ou clusterTruncationChars.';

/**
 * Définition du tool MCP
 */
export const generateClusterSummaryTool: Tool = {
    name: "generate_cluster_summary",
    description: "Génère un résumé intelligent et formaté d'une grappe (groupe) de tâches Roo liées",
    inputSchema: {
        type: "object",
        properties: {
            rootTaskId: {
                type: "string",
                description: "L'ID de la tâche racine (parent principal) de la grappe"
            },
            childTaskIds: {
                type: "array",
                items: { type: "string" },
                description: "Liste des IDs des tâches enfantes (si non fourni, sera auto-détecté via parentTaskId)"
            },
            detailLevel: {
                type: "string",
                enum: ["Full", "NoTools", "NoToolParams", "Compact", "NoResults", "Messages", "Summary", "UserOnly"],
                description: "Niveau de détail du résumé (défaut: Full). NoTools = alias de Compact ; NoToolParams = params masqués, résultats conservés (debug)",
                default: "Full"
            },
            outputFormat: {
                type: "string",
                enum: ["markdown", "html", "json"],
                description: "Format de sortie (défaut: markdown). json = enveloppe parsable (clusterMetadata + statistics + content markdown)",
                default: "markdown"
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
                description: "Inclure le CSS embarqué pour le styling (opt-in, #3178, défaut false)",
                default: false
            },
            generateToc: {
                type: "boolean",
                description: "Générer la table des matières interactive",
                default: true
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
            },
            startIndex: {
                type: "number",
                description: "Index de début (1-based) pour traiter seulement une plage de messages (optionnel)",
                minimum: 1
            },
            endIndex: {
                type: "number",
                description: "Index de fin (1-based) pour traiter seulement une plage de messages (optionnel)",
                minimum: 1
            }
        },
        required: ["rootTaskId"]
    }
};

/**
 * Implémentation du handler pour le tool generate_cluster_summary
 */
export async function handleGenerateClusterSummary(
    args: GenerateClusterSummaryArgs,
    getConversationSkeleton: (taskId: string) => Promise<StoredConversation | null>,
    findChildTasks?: (rootTaskId: string) => Promise<StoredConversation[]>
): Promise<string> {
    try {
        // Valider les arguments
        if (!args.rootTaskId) {
            throw new StateManagerError(
                'rootTaskId est requis',
                'VALIDATION_FAILED',
                'GenerateClusterSummaryTool',
                { missingParam: 'rootTaskId' }
            );
        }

        // Récupérer la tâche racine
        const rootTask = await getConversationSkeleton(args.rootTaskId);
        if (!rootTask) {
            throw new StateManagerError(
                `Tâche racine avec taskId ${args.rootTaskId} introuvable — aucun squelette local ni copie dans le store PG (vérifier l'identifiant et la source)`,
                'ROOT_TASK_NOT_FOUND',
                'GenerateClusterSummaryTool',
                { rootTaskId: args.rootTaskId }
            );
        }

        // Récupérer les tâches enfantes
        let childTasks: StoredConversation[] = [];
        
        if (args.childTaskIds && args.childTaskIds.length > 0) {
            // Utiliser les IDs fournis explicitement
            for (const childId of args.childTaskIds) {
                const childTask = await getConversationSkeleton(childId);
                if (childTask) {
                    childTasks.push(childTask);
                } else {
                    console.warn(`Tâche enfante ${childId} introuvable, ignorée`);
                }
            }
        } else if (findChildTasks) {
            // Auto-détection via la fonction fournie
            childTasks = await findChildTasks(args.rootTaskId);
        }

        // Préparer les options de génération de grappe
        const clusterOptions: Partial<ClusterSummaryOptions> = {
            // Options héritées des résumés standards
            detailLevel: args.detailLevel || 'Full',
            outputFormat: args.outputFormat || 'markdown',
            truncationChars: args.truncationChars || 0,
            compactStats: args.compactStats || false,
            includeCss: args.includeCss !== undefined ? args.includeCss : false,
            generateToc: args.generateToc !== undefined ? args.generateToc : true,
            
            // Options spécifiques aux grappes
            clusterMode: args.clusterMode || 'aggregated',
            includeClusterStats: args.includeClusterStats !== undefined ? args.includeClusterStats : true,
            crossTaskAnalysis: args.crossTaskAnalysis || false,
            maxClusterDepth: args.maxClusterDepth || 10,
            clusterSortBy: args.clusterSortBy || 'chronological',
            includeClusterTimeline: args.includeClusterTimeline || false,
            clusterTruncationChars: args.clusterTruncationChars || 0,
            showTaskRelationships: args.showTaskRelationships !== undefined ? args.showTaskRelationships : true,
            startIndex: args.startIndex,
            endIndex: args.endIndex
        };

        // Initialiser le service
        const exportConfigManager = new ExportConfigManager();
        const summaryService = new TraceSummaryService(exportConfigManager);

        // Générer le résumé de grappe
        const result = await summaryService.generateClusterSummary(rootTask, childTasks, clusterOptions);

        if (!result.success) {
            throw new StateManagerError(
                `Erreur lors de la génération du résumé de grappe: ${result.error || 'Erreur inconnue'}`,
                'CLUSTER_SUMMARY_GENERATION_FAILED',
                'GenerateClusterSummaryTool',
                { rootTaskId: args.rootTaskId, error: result.error }
            );
        }

        // Format JSON : enveloppe parsable de bout en bout — le dispatch fait
        // JSON.parse sur cette sortie, la bannière <!-- --> la casserait (#3178)
        const limit = args.maxOutputLength;
        if (args.outputFormat === 'json') {
            const tasks = result.taskIndex ?? [];
            const envelope = (content: string, shown: number = tasks.length, truncation?: object): string => JSON.stringify({
                rootTaskId: args.rootTaskId,
                ...(truncation ? { truncation } : {}),
                clusterMetadata: result.clusterMetadata,
                taskIndex: shown < tasks.length ? tasks.slice(0, shown) : result.taskIndex,
                statistics: result.statistics,
                format: result.format,
                size: result.size,
                content
            }, null, 2);

            const whole = envelope(result.content);
            if (limit === undefined || whole.length <= limit) return whole;
            // #5342 — l'enveloppe reste lisible par JSON.parse : `content` se coupe d'abord,
            // puis la fin de `taskIndex` quand la liste des tâches dépasse à elle seule.
            const budget = limit - CLUSTER_NOTICE_ROOM;
            const shown = envelope('').length <= budget
                ? tasks.length
                : (await largestFit(tasks.length, budget, size => envelope('', size))).k;
            const room = Math.max(0, budget - envelope('', shown).length);
            const cut = (size: number): string => ContentTruncator.hardCapString(result.content, size);
            const { k } = await largestFit(room, room, size => JSON.stringify(cut(size)));
            const content = k > 0 ? cut(k) : '';
            return envelope(content, shown, {
                max_output_length: limit,
                content_shown: content.length,
                content_total: result.content.length,
                tasks_shown: shown,
                tasks_total: tasks.length,
                next: CLUSTER_NEXT
            });
        }

        // Construction du résultat final avec métadonnées
        const metadata = [
            `<!-- Résumé de grappe généré le ${new Date().toISOString()} -->`,
            `<!-- Tâche racine: ${args.rootTaskId} -->`,
            `<!-- Nombre de tâches: ${result.clusterMetadata.totalTasks} -->`,
            `<!-- Mode: ${result.clusterMetadata.clusterMode} -->`,
            `<!-- Taille: ${result.size} caractères -->`,
            ''
        ].join('\n');

        if (limit !== undefined && metadata.length + result.content.length > limit) {
            const head = `> **Grappe partielle** : ${result.size} caractères, plafond ${limit} ; le milieu est coupé.\n> ${CLUSTER_NEXT}\n\n`
                + metadata;
            return head + ContentTruncator.hardCapString(result.content, limit - head.length);
        }

        return metadata + result.content;

    } catch (error) {
        // Gestion d'erreur avec contexte détaillé
        const errorMessage = error instanceof Error ? error.message : 'Erreur inconnue';
        const errorContext = [
            `## ❌ Erreur lors de la génération du résumé de grappe`,
            '',
            `**Tâche racine demandée :** \`${args.rootTaskId}\``,
            `**Tâches enfantes spécifiées :** ${args.childTaskIds ? args.childTaskIds.length : 'Auto-détection'}`,
            `**Mode de grappe :** ${args.clusterMode || 'aggregated'}`,
            '',
            `**Erreur :** ${errorMessage}`,
            '',
            `*Pour plus d'informations, vérifiez que la tâche racine existe et que les relations parent-enfant sont correctement définies via \`parentTaskId\`.*`
        ].join('\n');

        return errorContext;
    }
}

/**
 * Helper pour trouver automatiquement les tâches enfantes d'une tâche racine
 * Cette fonction sera fournie par le serveur principal qui a accès à toutes les tâches
 */
export type FindChildTasksFunction = (rootTaskId: string) => Promise<StoredConversation[]>;