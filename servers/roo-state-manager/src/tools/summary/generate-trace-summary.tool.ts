/**
 * MCP Tool pour générer des résumés intelligents de traces de conversation Roo
 * 
 * Ce tool expose le TraceSummaryService via l'interface MCP, permettant
 * la génération de résumés formatés à partir de ConversationSkeletons.
 */

import { Tool } from '@modelcontextprotocol/sdk/types.js';
import { StateManagerError } from '@vibesync/core/types/errors';
import { TraceSummaryService, SummaryOptions } from '../../services/TraceSummaryService.js';
import { ExportConfigManager } from '../../services/ExportConfigManager.js';
import type { StoredConversation } from '../../services/unified-store/types.js';
import { largestFit } from '../conversation/output-bound.js';
import { ContentTruncator } from '../smart-truncation/content-truncator.js';
import fs from 'fs/promises';
import path from 'path';

/**
 * Arguments du tool generate_trace_summary
 */
export interface GenerateTraceSummaryArgs {
    /** ID de la tâche pour laquelle générer le résumé */
    taskId: string;
    /** Chemin de destination pour sauvegarder le fichier (optionnel) */
    filePath?: string;
    /** Niveau de détail du résumé (#3196: Compact et NoToolParams exposés) */
    detailLevel?: 'Full' | 'NoTools' | 'NoToolParams' | 'Compact' | 'NoResults' | 'Messages' | 'Summary' | 'UserOnly';
    /** Format de sortie */
    outputFormat?: 'markdown' | 'html';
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
    /** Taille maximale de la réponse, en caractères (#5342). Ne limite pas le fichier de `filePath`. */
    maxOutputLength?: number;
}

/** Place gardée pour l'avis de coupe, en tête de la réponse. */
const TRACE_NOTICE_ROOM = 900;

/**
 * #5342 — la plus longue suite de messages entiers qui tient dans la réponse, précédée de
 * ce qu'elle contient et de la façon de lire la suite. Un message qui dépasse la limite à
 * lui seul est le seul cas coupé à l'intérieur.
 */
async function firstSlice(
    whole: string,
    conversation: StoredConversation,
    options: SummaryOptions,
    limit: number,
    generate: (options: SummaryOptions) => Promise<string>
): Promise<string> {
    const total = (conversation.sequence ?? []).filter(item => 'role' in item && 'content' in item).length;
    const first = Math.max(1, options.startIndex ?? 1);
    const last = Math.min(total, options.endIndex ?? total);
    const budget = limit - TRACE_NOTICE_ROOM;
    const upTo = (k: number): Promise<string> =>
        generate({ ...options, startIndex: first, endIndex: first + k - 1 });

    let { k, text } = await largestFit(last - first + 1, budget, upTo);
    const cutInside = k === 0;
    if (cutInside) {
        k = 1;
        text = ContentTruncator.hardCapString(await upTo(1), budget);
    }

    const end = first + k - 1;
    const sameEnd = options.endIndex !== undefined ? `, endIndex: ${options.endIndex}` : '';
    const lines = [
        `**Réponse partielle** : messages ${first} à ${end} sur ${total} (trace demandée : ${whole.length} caractères, plafond ${limit}).`
            + (cutInside ? ' Ce message dépasse le plafond à lui seul : son milieu est coupé.' : ''),
        end < last ? `Suite : même appel avec startIndex: ${end + 1}${sameEnd}.` : '',
        'Tout dans un fichier : filePath. Plus court : detailLevel "Compact", "UserOnly" ou "Summary".',
        'Les statistiques qui suivent portent sur ces messages seulement ; detailLevel "Summary" donne celles de la conversation.',
    ].filter(line => line !== '');
    const notice = options.outputFormat === 'html'
        ? `<blockquote>${lines.join('<br>\n')}</blockquote>`
        : lines.map(line => `> ${line}`).join('\n');
    return `${notice}\n\n${text}`;
}

/**
 * Définition du tool MCP
 */
export const generateTraceSummaryTool: Tool = {
    name: "generate_trace_summary",
    description: "Génère un résumé intelligent et formaté d'une trace de conversation Roo",
    inputSchema: {
        type: "object",
        properties: {
            taskId: {
                type: "string",
                description: "L'ID de la tâche pour laquelle générer le résumé"
            },
            filePath: {
                type: "string",
                description: "Chemin de destination pour sauvegarder le fichier (optionnel). Si non fourni, retourne le contenu."
            },
            detailLevel: {
                type: "string",
                enum: ["Full", "NoTools", "NoToolParams", "Compact", "NoResults", "Messages", "Summary", "UserOnly"],
                description: "Niveau de détail du résumé (défaut: Full). NoTools = alias de Compact ; NoToolParams = params masqués, résultats conservés (debug)",
                default: "Full"
            },
            outputFormat: {
                type: "string",
                enum: ["markdown", "html"],
                description: "Format de sortie (défaut: markdown)",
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
        required: ["taskId"]
    }
};

/**
 * Implémentation du handler pour le tool generate_trace_summary
 */
export async function handleGenerateTraceSummary(
    args: GenerateTraceSummaryArgs,
    getConversationSkeleton: (taskId: string) => Promise<StoredConversation | null>
): Promise<string> {
    try {
        // Valider les arguments
        if (!args.taskId) {
            throw new StateManagerError(
                'taskId est requis',
                'VALIDATION_FAILED',
                'GenerateTraceSummaryTool',
                { missingParam: 'taskId' }
            );
        }

        // Récupérer le StoredConversation
        const conversation = await getConversationSkeleton(args.taskId);
        if (!conversation) {
            throw new StateManagerError(
                `Conversation avec taskId ${args.taskId} introuvable — aucun squelette local ni copie dans le store PG (vérifier l'identifiant et la source)`,
                'CONVERSATION_NOT_FOUND',
                'GenerateTraceSummaryTool',
                { taskId: args.taskId }
            );
        }

        // Préparer les options de génération
        // BUGFIX #491: Défaut 'Summary' au lieu de 'Full' pour retourner un résumé condensé
        const summaryOptions: SummaryOptions = {
            detailLevel: args.detailLevel || 'Summary',
            outputFormat: args.outputFormat || 'markdown',
            truncationChars: args.truncationChars || 0,
            compactStats: args.compactStats || false,
            includeCss: args.includeCss !== undefined ? args.includeCss : false,
            generateToc: args.generateToc !== undefined ? args.generateToc : true,
            startIndex: args.startIndex,
            endIndex: args.endIndex
        };

        // Module legacy non enregistré (handler retiré, voir "CLEANUP-2" dans registry.ts).
        // Conservé par la politique #603 (aucun fichier source supprimé). L'instance locale est
        // volontairement autonome : l'outil live export_config utilise le manager système
        // (state.exportConfigManager), pas celui-ci — ne pas "brancher" le manager système ici.
        const exportConfigManager = new ExportConfigManager();
        const summaryService = new TraceSummaryService(exportConfigManager);
// Générer le résumé
const result = await summaryService.generateSummary(conversation, summaryOptions);

if (!result.success) {
    throw new StateManagerError(
        `Erreur lors de la génération du résumé: ${result.error}`,
        'SUMMARY_GENERATION_FAILED',
        'GenerateTraceSummaryTool',
        { taskId: args.taskId, error: result.error }
    );
}

// Si filePath est fourni, sauvegarder le fichier
if (args.filePath) {
    try {
        // **CORRECTION CRITIQUE - Résolution intelligente des chemins**
        let absolutePath: string;
        
        if (path.isAbsolute(args.filePath)) {
            // Cas 1: Chemin absolu → utiliser tel quel
            absolutePath = args.filePath;
            console.log(`[DEBUG] Chemin absolu fourni: ${absolutePath}`);
        } else {
            // Cas 2: Chemin relatif → résoudre depuis le workspace de la conversation
            const workspaceDirectory = conversation.metadata?.workspace;
            
            if (workspaceDirectory && workspaceDirectory.trim() !== '') {
                // Résoudre depuis le workspace de la conversation
                absolutePath = path.resolve(workspaceDirectory, args.filePath);
                console.log(`[DEBUG] Chemin relatif résolu depuis workspace:`);
                console.log(`[DEBUG]   - Chemin demandé: ${args.filePath}`);
                console.log(`[DEBUG]   - Workspace: ${workspaceDirectory}`);
                console.log(`[DEBUG]   - Chemin absolu résolu: ${absolutePath}`);
            } else {
                // Cas 3: Chemin relatif mais pas de workspace → utiliser fallback avec message d'avertissement
                absolutePath = path.resolve(args.filePath);
                console.log(`[WARNING] Cette conversation n'a pas de workspace défini. Fichier créé dans: ${absolutePath}`);
            }
        }
        
        // Créer les répertoires parent si nécessaire
        const dirPath = path.dirname(absolutePath);
        console.log(`[DEBUG] Répertoire parent: ${dirPath}`);
        
        await fs.mkdir(dirPath, { recursive: true });
        console.log(`[DEBUG] Répertoire créé ou existe: ${dirPath}`);
        
        // Sauvegarder le contenu
        await fs.writeFile(absolutePath, result.content, 'utf8');
        console.log(`[DEBUG] Fichier écrit avec succès: ${absolutePath}`);
        
        // Vérifier que le fichier existe
        const fileExists = await fs.access(absolutePath).then(() => true).catch(() => false);
        console.log(`[DEBUG] Vérification existence fichier: ${fileExists}`);
        
        // Retourner une confirmation
        return [
            `**Résumé généré avec succès pour la tâche ${args.taskId}**`,
            `**Source des données:** ${conversation.metadata.dataSource || 'Cache des squelettes (tâche orpheline)'}`,
            `**Chemin de fichier demandé:** ${args.filePath}`,
            `**Chemin absolu résolu:** ${absolutePath}`,
            `**Fichier sauvegardé:** ${fileExists ? '✅ OUI' : '❌ NON'}`,
            ``,
            `**Statistiques:**`,
            `- Total sections: ${result.statistics.totalSections}`,
            `- Messages utilisateur: ${result.statistics.userMessages}`,
            `- Réponses assistant: ${result.statistics.assistantMessages}`,
            `- Résultats d'outils: ${result.statistics.toolResults}`,
            `- Taille totale: ${Math.round(result.statistics.totalContentSize / 1024 * 10) / 10} KB`,
            result.statistics.compressionRatio ? `- Ratio de compression: ${result.statistics.compressionRatio}x` : '',
            ``,
            `**Mode de génération:** ${summaryOptions.detailLevel}`,
            `**Format:** ${summaryOptions.outputFormat}`
        ].filter(line => line !== '').join('\n');
        
    } catch (writeError) {
        throw new StateManagerError(
            `Erreur lors de l'écriture du fichier ${args.filePath}: ${writeError}`,
            'FILE_WRITE_FAILED',
            'GenerateTraceSummaryTool',
            { filePath: args.filePath, error: String(writeError) }
        );
    }
}

// #5342 — le json d'une trace ne porte que des compteurs : il ne se coupe pas.
if (args.maxOutputLength !== undefined
    && result.content.length > args.maxOutputLength
    && (summaryOptions.outputFormat as string) !== 'json') {
    return await firstSlice(result.content, conversation, summaryOptions, args.maxOutputLength, async options => {
        const slice = await summaryService.generateSummary(conversation, options);
        if (!slice.success) {
            throw new Error(slice.error ?? 'Erreur inconnue');
        }
        return slice.content;
    });
}

// Retourner SEULEMENT le contenu du résumé (pas la conversation complète)
return result.content;

    } catch (error) {
        if (error instanceof StateManagerError) {
            throw error;
        }
        const errorMessage = error instanceof Error ? error.message : 'Erreur inconnue';
        throw new StateManagerError(
            `Génération de résumé échouée: ${errorMessage}`,
            'SUMMARY_FAILED',
            'GenerateTraceSummaryTool',
            { taskId: args.taskId, originalError: errorMessage }
        );
    }
}