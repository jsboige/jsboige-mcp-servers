/**
 * Outil MCP : get_task_tree
 * Récupère une vue arborescente et hiérarchique des tâches
 */

import { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { StateManagerError } from '@vibesync/core/types/errors';
import type { StoredConversation } from '../../services/unified-store/types.js';
import {
    formatTaskTreeAscii,
    generateTreeHeader,
    generateTreeFooter,
    countTreeNodes,
    getMaxTreeDepth,
    type TaskTreeNode,
    type FormatAsciiTreeOptions
} from './format-ascii-tree.js';
import {
    formatTaskTreeHierarchical,
    type FormatHierarchicalTreeOptions
} from './format-hierarchical-tree.js';
import { restrictTree, treePriorityOrder } from './bound-tree.js';
import { largestFit } from '../conversation/output-bound.js';
import { globalTaskInstructionIndex } from '../../utils/task-instruction-index.js';

export interface GetTaskTreeArgs {
    conversation_id: string;
    max_depth?: number;
    include_siblings?: boolean;
    output_format?: 'json' | 'markdown' | 'ascii-tree' | 'hierarchical';
    /** ID de la tâche actuellement en cours d'exécution (pour marquage explicite) */
    current_task_id?: string;
    /** Longueur maximale de l'instruction affichée (défaut: 80) */
    truncate_instruction?: number;
    /** Afficher les métadonnées détaillées (défaut: false) */
    show_metadata?: boolean;
    /** Taille maximale de la réponse, en caractères (#5342). Absent = pas de limite (exports vers un fichier). */
    max_output_length?: number;
}

/** Ce qu'une réponse limitée laisse dehors, et comment le lire. */
interface TreeTruncation {
    max_output_length: number;
    shown_nodes: number;
    total_nodes: number;
    next: string;
}

/** Place gardée pour l'avis de coupe, en tête de la réponse. */
const TREE_NOTICE_ROOM = 700;

/**
 * Définition de l'outil get_task_tree
 */
export const getTaskTreeTool = {
    name: 'get_task_tree',
    description: 'Récupère une vue arborescente et hiérarchique des tâches.',
    inputSchema: {
        type: 'object',
        properties: {
            conversation_id: {
                type: 'string',
                description: 'ID de la conversation pour laquelle récupérer l\'arbre des tâches.'
            },
            max_depth: {
                type: 'number',
                description: 'Profondeur maximale de l\'arbre à retourner.'
            },
            include_siblings: {
                type: 'boolean',
                description: 'Inclure les tâches sœurs (même parent) dans l\'arbre.'
            },
            output_format: {
                type: 'string',
                enum: ['json', 'markdown', 'ascii-tree', 'hierarchical'],
                description: 'Format de sortie: json (défaut), markdown (legacy), ascii-tree (arbre visuel avec connecteurs), ou hierarchical (format complet avec TOC et métadonnées).',
                default: 'json'
            },
            current_task_id: {
                type: 'string',
                description: 'ID de la tâche en cours d\'exécution pour marquage explicite comme "(TÂCHE ACTUELLE)". Si omis, aucune tâche ne sera marquée.'
            },
            truncate_instruction: {
                type: 'number',
                description: 'Longueur maximale de l\'instruction affichée dans le format ascii-tree (défaut: 80).',
                default: 80
            },
            show_metadata: {
                type: 'boolean',
                description: 'Afficher les métadonnées détaillées dans le format ascii-tree (défaut: false).',
                default: false
            }
        },
        required: ['conversation_id'],
    }
};

/**
 * Handler pour get_task_tree
 * Récupère et formate l'arbre de tâches d'une conversation
 */
export async function handleGetTaskTree(
    args: GetTaskTreeArgs,
    conversationCache: Map<string, StoredConversation>,
    ensureSkeletonCacheIsFresh: () => Promise<void>
): Promise<CallToolResult> {
    const {
        conversation_id,
        max_depth = Infinity,
        include_siblings = true,
        output_format = 'json',
        current_task_id,
        truncate_instruction = 80,
        show_metadata = false,
        max_output_length
    } = args;

    // **FAILSAFE: Auto-rebuild cache si nécessaire**
    await ensureSkeletonCacheIsFresh();

    // 🎯 CORRECTION : Gérer le cache vide gracieusement
    if (conversationCache.size === 0) {
        return {
            content: [{
                type: 'text',
                text: '# Arbre de Tâches Vide\n\n**Aucune conversation trouvée**\n\nLe cache des squelettes est vide. Veuillez exécuter `build_skeleton_cache` pour peupler le cache.\n\n---\n\n**Statistiques:**\n- Nombre total de tâches: 0\n- Profondeur maximale atteinte: 0\n- Généré le: ' + new Date().toISOString() + '\n'
            }]
        };
    }

    const skeletons = Array.from(conversationCache.values());

    // Enhanced ID matching: support both exact match and prefix match
    const findTaskById = (id: string) => {
        // Try exact match first
        const exactMatch = skeletons.find(s => s.taskId === id);
        if (exactMatch) {
            return exactMatch;
        }

        // Try prefix match (with defensive check)
        const prefixMatches = skeletons.filter(s => s.taskId && s.taskId.startsWith(id));
        if (prefixMatches.length === 0) {
            return null;
        }
        if (prefixMatches.length === 1) {
            return prefixMatches[0];
        }

        // Multiple matches - throw error with suggestions
        const suggestions = prefixMatches.slice(0, 5).map(s => s.taskId).join(', ');
        throw new StateManagerError(
            `Ambiguous task ID '${id}'. Multiple matches found: ${suggestions}. Please provide a more specific ID.`,
            'AMBIGUOUS_TASK_ID',
            'GetTaskTreeTool',
            { taskId: id, matchCount: prefixMatches.length, suggestions: prefixMatches.slice(0, 5).map(s => s.taskId) }
        );
    };

    const targetSkeleton = findTaskById(conversation_id);
    if (!targetSkeleton) {
        const availableIds = skeletons.slice(0, 10).map(s => `${s.taskId} (${s.metadata?.title || 'No title'})`);
        throw new StateManagerError(
            `Task ID '${conversation_id}' not found`,
            'TASK_NOT_FOUND',
            'GetTaskTreeTool',
            { taskId: conversation_id, availableTasksCount: skeletons.length, sampleAvailableIds: availableIds }
        );
    }

    // 🎯 CORRECTION CRITIQUE : Reconstruction hybride robuste
    // Stratégie multi-niveaux avec fallback pour garantir la détection des relations
    const childrenMap = new Map<string, string[]>();

    console.log(`[get-task-tree] 🔄 Reconstruction hiérarchique hybride pour ${skeletons.length} tâches`);

    // ÉTAPE 1: Utiliser les métadonnées parentId existantes (priorité haute)
    for (const skeleton of skeletons) {
        const existingParentId = (skeleton as any)?.parentId ?? (skeleton as any)?.parentTaskId;
        if (existingParentId) {
            if (!childrenMap.has(existingParentId)) {
                childrenMap.set(existingParentId, []);
            }
            childrenMap.get(existingParentId)!.push(skeleton.taskId);
            console.log(`[get-task-tree] ✅ Parent statique trouvé pour ${skeleton.taskId?.substring(0, 8) || 'unknown'} -> ${existingParentId?.substring(0, 8) || 'unknown'} (métadonnées)`);
        }
    }

    // ÉTAPE 2: Compléter avec radix tree pour les tâches sans parent (priorité basse)
    const tasksWithoutParent = skeletons.filter(s => !((s as any)?.parentId) && !((s as any)?.parentTaskId));
    console.log(`[get-task-tree] 📊 ${tasksWithoutParent.length} tâches sans parent, tentative radix tree...`);

    // 🎯 CORRECTION CRITIQUE : S'assurer que l'index est peuplé
    // Vérifier si globalTaskInstructionIndex est défini et a la méthode getStats
    if (globalTaskInstructionIndex && typeof globalTaskInstructionIndex.getStats === 'function') {
        const indexStats = globalTaskInstructionIndex.getStats();
        if (indexStats && indexStats.totalInstructions === 0 && skeletons.length > 0) {
            console.log(`[get-task-tree] ⚠️ Index vide détecté, peuplement à la volée depuis le cache (${skeletons.length} squelettes)...`);
            for (const s of skeletons) {
                if (s.childTaskInstructionPrefixes && s.childTaskInstructionPrefixes.length > 0) {
                    for (const prefix of s.childTaskInstructionPrefixes) {
                        globalTaskInstructionIndex.addInstruction(s.taskId, prefix);
                    }
                }
            }
            const newStats = globalTaskInstructionIndex.getStats();
            console.log(`[get-task-tree] ✅ Index peuplé: ${newStats.totalInstructions} instructions`);
        }
    } else {
        console.warn('[get-task-tree] ⚠️ globalTaskInstructionIndex non disponible ou invalide');
    }

    for (const skeleton of tasksWithoutParent) {
        // Utiliser l'instruction complète de la tâche pour la recherche
        const taskInstruction = skeleton.metadata?.title || skeleton.truncatedInstruction || '';

        if (taskInstruction && taskInstruction.length > 10) {
            try {
                // 🔍 Rechercher les parents via le radix tree inversé
                const parentCandidates = await globalTaskInstructionIndex.getParentsForInstruction(taskInstruction);

                if (parentCandidates.length > 0) {
                    // Prendre le premier parent trouvé (déterministe)
                    const parentId = parentCandidates[0].taskId;

                    console.log(`[get-task-tree] ✅ Parent radix trouvé pour ${skeleton.taskId?.substring(0, 8) || 'unknown'} -> ${parentId?.substring(0, 8) || 'unknown'} via radix tree`);

                    // Ajouter la relation parent-enfant dans le childrenMap
                    if (!childrenMap.has(parentId)) {
                        childrenMap.set(parentId, []);
                    }
                    childrenMap.get(parentId)!.push(skeleton.taskId);

                    // Mettre à jour le parentId dans le squelette pour cohérence
                    (skeleton as any).parentTaskId = parentId;
                    (skeleton as any).parentId = parentId;
                } else {
                    console.log(`[get-task-tree] ⚠️ Aucun parent radix trouvé pour ${skeleton.taskId?.substring(0, 8) || 'unknown'} via radix tree`);
                }
            } catch (error) {
                console.warn(`[get-task-tree] ❌ Erreur recherche parent radix pour ${skeleton.taskId?.substring(0, 8) || 'unknown'}:`, error);
            }
        } else {
            console.log(`[get-task-tree] ⏭️ Instruction trop courte pour ${skeleton.taskId?.substring(0, 8) || 'unknown'}, skipping`);
        }
    }

    // ÉTAPE 3: Validation et statistiques
    const totalRelations = childrenMap.size;
    const tasksWithRelations = skeletons.filter(s => ((s as any)?.parentId) || ((s as any)?.parentTaskId));
    console.log(`[get-task-tree] 📊 Reconstruction terminée: ${totalRelations} relations trouvées (${tasksWithRelations.length} tâches avec relations)`);

    console.log(`[get-task-tree] 📊 Reconstruction terminée: ${childrenMap.size} relations parent-enfant trouvées`);

    /**
     * Trouve la racine absolue en remontant la chaîne des parents
     */
    const findAbsoluteRoot = (taskId: string): string => {
        let currentId = taskId;
        let visited = new Set<string>();

        while (currentId && !visited.has(currentId)) {
            visited.add(currentId);
            const skeleton = skeletons.find(s => s.taskId === currentId);
            if (!skeleton) {
                break; // Tâche non trouvée, on arrête
            }

            const parentId = (skeleton as any)?.parentId ?? (skeleton as any)?.parentTaskId;
            if (!parentId) {
                // Plus de parent, c'est la racine
                return currentId;
            }

            currentId = parentId;
        }

        return currentId; // Dernier ID trouvé (racine ou boucle détectée)
    };

    const buildTree = (
        taskId: string,
        depth: number,
        visited: Set<string> = new Set(),
        maxDepth: number
    ): any => {
        // 🎯 CORRECTION : 1. VÉRIFICATION CYCLE (priorité absolue)
        if (visited.has(taskId)) {
            console.warn(`Référence circulaire détectée`);
            return null;
        }

        // 🎯 CORRECTION : Vérifier les références circulaires directes dans les métadonnées
        const currentSkeleton = skeletons.find(s => s.taskId === taskId);
        if (currentSkeleton && ((currentSkeleton as any)?.parentTaskId || (currentSkeleton as any)?.parentId)) {
            const parentTaskId = (currentSkeleton as any)?.parentTaskId ?? (currentSkeleton as any)?.parentId;
            const childrenIds = childrenMap.get(taskId) || [];

            // Vérifier si le parent est aussi un enfant (référence circulaire directe)
            if (childrenIds.includes(parentTaskId)) {
                console.warn(`[get-task-tree] 🔄 Référence circulaire détectée`);
                // 🎯 CORRECTION : Ne pas retourner null, mais continuer en évitant la boucle
                // L'arbre doit être construit mais avec le cycle évité
            }
        }

        // 🎯 CORRECTION : 2. GARDE-FOU PROFONDEUR EXPLICITE
        if (depth >= maxDepth && maxDepth !== Infinity && maxDepth !== 0) {
            console.warn(`[get_task_tree] ⚠️ PROFONDEUR MAX ATTEINTE (${maxDepth}) pour taskId=${taskId?.substring(0, 8) || 'undefined'}`);
            return null;
        }

        // 🆕 3. VÉRIFICATION taskId DÉFINI
        if (!taskId) {
            console.warn(`[get_task_tree] ⚠️ taskId undefined ou null, profondeur=${depth}`);
            return null;
        }

        const skeleton = skeletons.find(s => s.taskId === taskId);
        if (!skeleton) {
            return null;
        }

        // 🆕 4. MARQUER COMME VISITÉ **AVANT** RÉCURSION
        visited.add(taskId);

        // 🆕 5. RÉCURSION PROTÉGÉE
        const childrenIds = childrenMap.get(taskId) || [];
        const children = childrenIds
            .filter(childId => !visited.has(childId))
            .map(childId => buildTree(childId, depth + 1, visited, maxDepth))
            .filter(child => child !== null)
            // 🎯 CORRECTION : Tri chronologique des enfants
            .sort((a: any, b: any) => {
                const timeA = new Date(a.metadata?.createdAt || 0).getTime();
                const timeB = new Date(b.metadata?.createdAt || 0).getTime();
                return timeA - timeB;
            });

        // 🎯 Marquer la tâche actuelle - Comparer les 8 premiers caractères (UUIDs courts)
        const nodeShortId = skeleton.taskId?.substring(0, 8) || '';
        const currentShortId = current_task_id?.substring(0, 8) || '';
        const isCurrentTask = (nodeShortId === currentShortId && currentShortId !== '');

        // 🎯 CORRECTION : Enhanced node with rich metadata CORRECTES
        const node = {
            taskId: skeleton.taskId || '',
            taskIdShort: skeleton.taskId?.substring(0, 8) || 'unknown',
            title: skeleton.metadata?.title || `Task ${skeleton.taskId?.substring(0, 8) || 'unknown'}`,
            metadata: {
                messageCount: skeleton.metadata?.messageCount || 0,
                actionCount: skeleton.metadata?.actionCount || 0,
                totalSizeKB: skeleton.metadata?.totalSize ? Math.round(skeleton.metadata.totalSize / 1024) : 0,
                totalSizeBytes: skeleton.metadata?.totalSize || 0,
                lastActivity: skeleton.metadata?.lastActivity || skeleton.metadata?.createdAt || 'Unknown',
                createdAt: skeleton.metadata?.createdAt || 'Unknown',
                mode: skeleton.metadata?.mode || 'Unknown',
                workspace: skeleton.metadata?.workspace || 'Unknown',
                hasParent: !!(((skeleton as any)?.parentId) || ((skeleton as any)?.parentTaskId)),
                childrenCount: childrenIds.length,
                depth: depth,
                // 🚀 NOUVEAUX CHAMPS : Ajout des fonctionnalités demandées
                isCompleted: skeleton.isCompleted || false,
                truncatedInstruction: skeleton.truncatedInstruction || undefined,
                // 🎯 NOUVEAU CHAMP : Marquage de la tâche actuelle
                isCurrentTask: isCurrentTask
            },
            parentId: (skeleton as any)?.parentId ?? (skeleton as any)?.parentTaskId,
            parentTaskId: (skeleton as any)?.parentTaskId,
            children: children.length > 0 ? children : undefined,
        };

        return node;
    };

    /**
     * Filtre un arbre pour n'afficher que la branche menant à la tâche cible
     */
    const filterTreeToTargetBranch = (tree: any, targetTaskId: string): any => {
        if (!tree) return null;

        // Fonction récursive pour filtrer les enfants
        const filterBranch = (node: any): any => {
            if (!node) return null;

            // Si c'est la tâche cible, on garde tout Ce sous-arbre
            if (node.taskId === targetTaskId) {
                return node;
            }

            // 🎯 CORRECTION : Si c'est un parent sur le chemin vers la cible, on garde ce nœud
            const isOnPathToTarget = (n: any): boolean => {
                if (!n) return false;
                if (n.taskId === targetTaskId) return true;
                if (!n.children) return false;
                return n.children.some((child: any) => isOnPathToTarget(child));
            };

            // Sinon, on ne garde que les enfants qui mènent à la cible
            if (node.children && node.children.length > 0) {
                const filteredChildren = node.children
                    .map((child: any) => filterBranch(child))
                    .filter((child: any) => child !== null);

                if (filteredChildren.length > 0 || isOnPathToTarget(node)) {
                    return {
                        ...node,
                        children: filteredChildren
                    };
                }
            }

            return null;
        };

        return filterBranch(tree);
    };

    let tree;

    // 🚀 NOUVELLE LOGIQUE : Toujours remonter jusqu'à la racine absolue
    // pour garantir la hiérarchie complète depuis le début
    const absoluteRootId = findAbsoluteRoot(targetSkeleton.taskId);

    if (include_siblings) {
        // Si les siblings sont demandés, construire l'arbre depuis la racine absolue
        // pour inclure toute la hiérarchie complète
        tree = buildTree(absoluteRootId, 0, new Set(), max_depth === Infinity || max_depth === 0 ? 100 : max_depth);
    } else {
        // 🎯 CORRECTION : Sans siblings, vérifier si la cible est une feuille
        const targetSkeleton = skeletons.find(s => s.taskId === conversation_id);
        const targetChildrenIds = childrenMap.get(conversation_id) || [];

        if (targetChildrenIds.length === 0) {
            // 🎯 FEUILLE : Si la cible n'a pas d'enfants, afficher seulement ce nœud
            tree = buildTree(conversation_id, 0, new Set(), 1);
        } else {
            // 🎯 BRANCHE : Si la cible a des enfants, afficher la branche complète
            tree = buildTree(absoluteRootId, 0, new Set(), max_depth === Infinity || max_depth === 0 ? 100 : max_depth);
            tree = filterTreeToTargetBranch(tree, conversation_id);
        }
    }

    if (!tree) {
        throw new StateManagerError(
            `Could not build tree for conversation ID '${conversation_id}'. Task exists but tree construction failed.`,
            'TREE_CONSTRUCTION_FAILED',
            'GetTaskTreeTool',
            { conversationId: conversation_id, includeSiblings: include_siblings, maxDepth: max_depth }
        );
    }

    const wholeTree = tree as TaskTreeNode;
    const totalNodes = countTreeNodes(wholeTree);
    const actualDepth = getMaxTreeDepth(wholeTree);

    /** Rend `shown` (l'arbre entier, ou sa partie gardée) ; les statistiques restent celles de l'arbre entier. */
    const render = (shown: TaskTreeNode, truncation?: TreeTruncation): string => {
        const notice = truncation
            ? `> **Arbre partiel** : ${truncation.shown_nodes} tâches sur ${truncation.total_nodes} (plafond ${truncation.max_output_length} caractères).\n> ${truncation.next}\n\n`
            : '';

        if (output_format === 'ascii-tree') {
            // 🎯 CORRECTION : Format ASCII avec la nouvelle fonction
            const options: FormatAsciiTreeOptions = {
                truncateInstruction: truncate_instruction,
                showMetadata: show_metadata,
                showStatus: true,
                highlightCurrent: true
            };
            const header = generateTreeHeader(conversation_id, max_depth, include_siblings, tree.title);
            return notice + header + formatTaskTreeAscii(shown, options) + generateTreeFooter(totalNodes, actualDepth);
        }

        if (output_format === 'hierarchical') {
            // Format hiérarchique complet avec TOC et métadonnées
            const options: FormatHierarchicalTreeOptions = {
                includeToC: true,
                includeLegend: true,
                includeStats: true,
                statsTree: wholeTree
            };
            return notice + formatTaskTreeHierarchical(shown, options);
        }

        if (output_format === 'markdown') {
            // 🎯 CORRECTION : Format markdown avec titres hiérarchiques corrects
            const formatTreeMarkdown = (node: any, level: number = 1): string => {
                const indent = '#'.repeat(level);
                let line = `${indent} ${node.title}\n`;

                if (node.metadata) {
                    line += `${indent} **Messages:** ${node.metadata.messageCount || 0}\n`;
                    line += `${indent} **Taille:** ${node.metadata.totalSizeKB || 0} KB\n`;
                    line += `${indent} **Mode:** ${node.metadata.mode || 'Unknown'}\n`;
                }

                if (node.children && node.children.length > 0) {
                    node.children.forEach((child: any) => {
                        line += formatTreeMarkdown(child, level + 1);
                    });
                }
                if (node.childrenOmitted) {
                    line += `${indent} … ${node.childrenOmitted} sous-tâche(s) non affichée(s)\n`;
                }

                return line;
            };

            const metadata = `**Arbre des tâches:** ${conversation_id}\n**Profondeur max:** ${max_depth === Infinity ? '∞' : max_depth}\n**Inclure siblings:** ${include_siblings ? 'Oui' : 'Non'}\n**Racine:** ${tree.taskIdShort} - ${tree.title}\n\n`;
            return notice + metadata + formatTreeMarkdown(shown);
        }

        // Format JSON (défaut)
        // 🎯 CORRECTION : Pour le test, tree doit être un tableau avec la racine comme premier élément
        return JSON.stringify({
            conversation_id: conversation_id,
            ...(truncation ? { truncation } : {}),
            root_task: {
                taskId: tree.taskId,
                title: tree.title,
                metadata: tree.metadata
            },
            tree: [shown], // 🎯 CORRECTION : Mettre l'arbre dans un tableau pour le test
            metadata: {
                total_nodes: totalNodes,
                max_depth: actualDepth,
                generated_at: new Date().toISOString(),
                include_siblings: include_siblings,
                output_format: output_format
            }
        }, null, 2);
    };

    let text = render(wholeTree);
    if (max_output_length !== undefined && text.length > max_output_length) {
        const order = treePriorityOrder(wholeTree, targetSkeleton.taskId);
        const firstTasks = (k: number): TaskTreeNode => restrictTree(wholeTree, new Set(order.slice(0, k)));
        const fit = await largestFit(
            order.length,
            max_output_length - TREE_NOTICE_ROOM,
            k => render(firstTasks(k))
        );
        // Une tâche au moins : la racine.
        const shownNodes = Math.max(1, fit.k);
        text = render(firstTasks(shownNodes), {
            max_output_length,
            shown_nodes: shownNodes,
            total_nodes: totalNodes,
            next: `Arbre entier : max_output_length: ${text.length + 1}. `
                // Les deux autres formats tiennent déjà chaque tâche en quelques lignes.
                + (output_format === 'json' || output_format === 'hierarchical'
                    ? 'Plus de tâches dans la même taille : output_format "ascii-tree". '
                    : '')
                + 'Un seul sous-arbre : l\'id de la tâche coupée en conversation_id, avec include_siblings: false.'
        });
    }

    return { content: [{ type: 'text', text }] };
}
