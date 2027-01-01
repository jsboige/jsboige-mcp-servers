/**
 * Types pour la gestion des conversations et du stockage Roo
 */

import { IndexingState } from './indexing.js';

export interface FileInContext {
    path: string;
    content: string;
    lineCount: number;
}

/**
 * Représente une métadonnée d'action de taille fixe pour remplacer les sorties complètes.
 */
export interface ActionMetadata {
  type: 'tool' | 'command';
  name: string;
  parameters: Record<string, any>;
  status: 'success' | 'failure' | 'in_progress';
  timestamp: string;
  line_count?: number;
  content_size?: number;
  file_path?: string;
}

/**
 * Représente un message tronqué dans le squelette de la conversation.
 */
export interface MessageSkeleton {
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
  isTruncated: boolean;
  /**
   * #5266: position of the source entry in its append-only transcript, when the
   * skeleton is built from one. Timestamps are NOT monotone there (a compaction
   * appends entries that carry an older timestamp), so this is the order the
   * store rows must keep: a windowed skeleton numbered by timestamp position
   * re-used seq values the store already held and its end stopped being written.
   */
  fileOrder?: number;
}

/**
 * Metadata shared by the skeleton types (cache headers, full stored conversations).
 */
export interface SkeletonMetadata {
    title?: string;
    lastActivity: string;
    createdAt: string;
    mode?: string;
    messageCount: number;
    /**
     * rx#6061 — true when the skeleton read only part of its source (a Claude
     * transcript's head and last window, #4352 g9): its sequence is a window,
     * and the `messageCount`/`actionCount` derived from it are a floor. The
     * store holds the session's real size and may replace `messageCount`; the
     * sequence stays a window.
     */
    partialRead?: boolean;
    /**
     * rx#6061 — true when a partial read's `messageCount` was replaced by the
     * count the unified store holds (it is larger than the read's floor). The
     * sequence stays a window; the count is the session's.
     */
    messageCountFromStore?: boolean;
    /**
     * rx#6061 — true when `messageCount` was extrapolated from a sampled file (the
     * list's scan of the local transcripts): a guess in both directions, which the
     * store's count replaces. Absent once replaced, and on a file read whole.
     */
    messageCountEstimated?: boolean;
    actionCount: number;
    totalSize: number;
    oversizedFiles?: string[];
    workspace?: string;
    machineId?: string;
    qdrantIndexedAt?: string; // DEPRECATED - utiliser indexingState.lastIndexedAt
    dataSource?: string;
    /** #4151 — quel store a servi le corps hydraté. `dataSource` reste le discriminant de TIER ('gdrive-archive'), ceci est la provenance du CORPS (ms#1549 review). */
    hydratedFrom?: 'pg' | 'gdrive';
    /** #3661 — Tier 3 stub: sequence vide, corps chargé à la demande. */
    hydrated?: boolean;
    /** #3661 — Tier 3 stub: fichier archive GDrive backing cette entrée. */
    archiveFilePath?: string;
    source?: 'roo' | 'claude-code' | 'zoo-code';
    parentTaskId?: string;
    indexingState?: IndexingState;
    synthesis?: import('../models/synthesis/SynthesisModels.js').SynthesisMetadata;
}

/**
 * Lightweight header for the in-memory cache. No conversation content.
 * Used by conversation_browser(list), filtering, tree building, etc.
 */
export interface SkeletonHeader {
   taskId: string;
   parentTaskId?: string;
   metadata: SkeletonMetadata;
   childTaskInstructionPrefixes?: string[];
   isCompleted?: boolean;
   truncatedInstruction?: string;
}

// Représente les métadonnées complètes d'une tâche.
export interface TaskMetadata {
    parentTaskId?: string; // camelCase est la nouvelle norme
    parent_task_id?: string; // snake_case pour la rétrocompatibilité
    rootTaskId?: string;
    prompt?: {
        task: string;
    };
    title?: string;
    lastActivity?: string;
    createdAt?: string;
    mode?: string;
    files_in_context?: FileInContext[];
    workspace?: string;
}

// Représente une conversation complète avec toutes les données pour l'analyse.
/** @deprecated */
export interface ConversationSummary {
    // Fields from the legacy pre-unification format, kept for transition compatibility
    taskId: string;
    parentTaskId?: string;
    prompt: string;
    lastActivity: string;
    messageCount: number;
    size: number;
    hasApiHistory: boolean;
    hasUiMessages: boolean;
    mode?: string;

    // Fields specific to ConversationSummary
    path: string;
    metadata: TaskMetadata;
}


// Interfaces pour le stockage, non directement utilisées dans le cache principal
export interface RooStorageLocation {
    path: string;
    type: 'local' | 'cloud';
}

export interface RooStorageDetectionResult {
    locations: RooStorageLocation[];
}

export interface StorageStats {
    conversationCount: number;
    totalSize: number;
    fileTypes: Record<string, number>;
}

/**
 * Options étendues pour la génération de résumés de grappes de tâches
 */
export interface ClusterSummaryOptions {
    // Options héritées des résumés standards (#3196: 8 valeurs alignées sur la factory)
    detailLevel?: 'Full' | 'NoTools' | 'NoToolParams' | 'Compact' | 'NoResults' | 'Messages' | 'Summary' | 'UserOnly';
    truncationChars?: number;
    compactStats?: boolean;
    includeCss?: boolean;
    generateToc?: boolean;
    outputFormat?: 'markdown' | 'html' | 'json';
    
    // Mode de génération de grappe
    clusterMode?: 'aggregated' | 'detailed' | 'comparative';
    
    // Inclusion des statistiques de grappe
    includeClusterStats?: boolean;
    
    // Analyse cross-task des patterns communs
    crossTaskAnalysis?: boolean;
    
    // Profondeur maximale de la hiérarchie à inclure
    maxClusterDepth?: number;
    
    // Tri des tâches dans la grappe
    clusterSortBy?: 'chronological' | 'size' | 'activity' | 'alphabetical';
    
    // Inclusion d'une timeline unifiée
    includeClusterTimeline?: boolean;
    
    // Seuil de troncature spécifique aux grappes
    clusterTruncationChars?: number;
    
    // Affichage des relations inter-tâches
    showTaskRelationships?: boolean;
    
    // Range processing: optional start and end indices for message filtering
    startIndex?: number;
    endIndex?: number;
}

/**
 * Statistiques étendues pour les grappes de tâches
 */
export interface ClusterSummaryStatistics {
    // Statistiques de base (héritées)
    totalSections: number;
    userMessages: number;
    assistantMessages: number;
    toolResults: number;
    userContentSize: number;
    assistantContentSize: number;
    toolResultsSize: number;
    totalContentSize: number;
    userSizePercentage: number;
    assistantSizePercentage: number;
    toolResultsSizePercentage: number;
    userMessagePercentage: number;
    assistantMessagePercentage: number;
    toolResultsMessagePercentage: number;
    compressionRatio?: number;
    
    // Métriques spécifiques aux grappes
    totalTasks: number;
    clusterDepth: number;
    averageTaskSize: number;
    
    // Distribution des tâches
    taskDistribution: {
        byMode: Record<string, number>;
        bySize: { small: number; medium: number; large: number };
        byActivity: Record<string, number>;
    };
    
    // Métriques temporelles
    clusterTimeSpan: {
        startTime: string;
        endTime: string;
        totalDurationHours: number;
    };
    
    // Métriques de contenu agrégées
    clusterContentStats: {
        totalUserMessages: number;
        totalAssistantMessages: number;
        totalToolResults: number;
        totalContentSize: number;
        averageMessagesPerTask: number;
    };
    
    // Analyse des patterns
    commonPatterns?: {
        frequentTools: Record<string, number>;
        commonModes: Record<string, number>;
        crossTaskTopics: string[];
    };
}

/**
 * Structure pour les instructions new_task extraites des ui_messages.json
 * Utilisée pour la reconstruction des hiérarchies de tâches
 */
export interface NewTaskInstruction {
    timestamp: number;
    mode: string;
    message: string;
    taskId?: string; // si identifiable dans le contexte
}

/**
 * Résultat de génération de résumé de grappe
 */
export interface ClusterSummaryResult {
    // Propriétés héritées
    success: boolean;
    content: string;
    statistics: ClusterSummaryStatistics;
    error?: string;
    
    // Métadonnées spécifiques aux grappes
    clusterMetadata: {
        rootTaskId: string;
        totalTasks: number;
        clusterMode: string;
        generationTimestamp: string;
    };
    
    // Index des tâches incluses
    taskIndex: {
        taskId: string;
        title: string;
        order: number;
        size: number;
    }[];
    
    // Format et taille
    format: string;
    size: number;
}

/**
 * Contenu classifié au niveau de la grappe
 */
export interface ClassifiedClusterContent {
    aggregatedContent: ClusterClassifiedContent[];
    perTaskContent: Map<string, ClusterClassifiedContent[]>;
    crossTaskPatterns: CrossTaskPattern[];
}

/**
 * Pattern identifié à travers plusieurs tâches
 */
export interface CrossTaskPattern {
    pattern: string;
    frequency: number;
    taskIds: string[];
    category: 'tool' | 'mode' | 'topic' | 'interaction';
}

/**
 * Classification de contenu pour les grappes (référence au type du service)
 */
export interface ClusterClassifiedContent {
    type: 'User' | 'Assistant';
    subType: 'UserMessage' | 'ToolResult' | 'ToolCall' | 'Completion' | 'ErrorMessage' | 'ContextCondensation' | 'NewInstructions';
    content: string;
    index: number;
    toolType?: string;
    resultType?: string;
}

export interface StorageStats {
    conversationCount: number;
    totalSize: number;
    fileTypes: Record<string, number>;
}


// Types d'erreur spécifiques
export class RooStorageError extends Error {
    constructor(message: string, public code: string) {
        super(message);
        this.name = 'RooStorageError';
    }
}

export class ConversationNotFoundError extends RooStorageError {
    constructor(taskId: string) {
        super(`Conversation with taskId ${taskId} not found`, 'CONVERSATION_NOT_FOUND');
    }
}

export class InvalidStoragePathError extends RooStorageError {
    constructor(path: string) {
        super(`Invalid storage path: ${path}`, 'INVALID_STORAGE_PATH');
    }
}

/**
 * Options pour l'extraction de messages
 */
export interface MessageExtractionOptions {
    patterns?: string[];
    minLength?: number;
    maxLength?: number;
    includeMetadata?: boolean;
}