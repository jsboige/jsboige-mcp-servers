import { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { StoredConversation } from '../services/unified-store/types.js';
import {
    SmartTruncationEngine,
    ContentTruncator,
    SmartOutputFormatter,
    DEFAULT_SMART_TRUNCATION_CONFIG,
    ViewConversationTreeArgs
} from './smart-truncation/index.js';
import { promises as fs } from 'fs';
import * as path from 'path';
import { GenericError, GenericErrorCode } from '@vibesync/core/types/errors';
import { RooStorageDetector } from '../utils/roo-storage-detector.js';
import { announceStoredMessageCount, loadPgConversationBody } from '../services/unified-store/conversation-list-store.js';
import { sanitizeInt } from '@vibesync/core/utils/int-validator';
import { refreshCachedCopy } from './conversation/cached-copy.js';

/**
 * Tronque un message en gardant le début et la fin
 */
function truncateMessage(message: string, truncate: number): string {
    if (truncate === 0) {
        return message;
    }
    const lines = message.split('\n');
    if (lines.length <= truncate * 2) {
        return message;
    }
    const start = lines.slice(0, truncate).join('\n');
    const end = lines.slice(-truncate).join('\n');
    return `${start}\n[...]\n${end}`;
}

/**
 * #1244 Couche 2.5 — Hard cap final sur la sortie complete d'un handler view.
 *
 * Filet de securite : borne la SOMME des blocs texte de la reponse a `maxChars`.
 * Garantit le respect strict de `max_output_length` peu importe les fuites du
 * legacy path, les bugs d'estimation, ou les depassements du gradient engine.
 *
 * #3171 — L'implementation initiale ne mesurait/coupait que `content[0]` :
 * les blocs suivants etaient rattaches intacts et sortaient hors budget
 * (mesure ai-01 : cap "mordu" sur le premier bloc, 256 Ko rendus quand meme
 * pour 4000 demandes). La borne porte desormais sur la somme de tous les blocs
 * texte ; les blocs non-texte (binaire) ne sont ni comptes ni modifies.
 * Budget reparti proportionnellement a la taille de chaque bloc ; le premier
 * conserve la semantique headerKeep (metadata/titre) via hardCapString.
 *
 * Exporte pour tests unitaires (garantie testee isolement du handler).
 */
export function applyHardCap(result: CallToolResult, maxChars: number): CallToolResult {
    if (!result.content || result.content.length === 0) return result;

    const textIndexes: number[] = [];
    let totalLen = 0;
    result.content.forEach((cRaw: any, i: number) => {
        if (cRaw && cRaw.type === 'text' && typeof cRaw.text === 'string') {
            textIndexes.push(i);
            totalLen += cRaw.text.length;
        }
    });
    if (totalLen <= maxChars || textIndexes.length === 0) return result;

    const newContent: any[] = [...result.content as any[]];
    if (textIndexes.length === 1) {
        const i = textIndexes[0];
        const capped = ContentTruncator.hardCapString(newContent[i].text, maxChars, { headerKeepChars: 2000 });
        newContent[i] = { ...newContent[i], text: capped };
    } else {
        let allocated = 0;
        textIndexes.forEach((idx: number, rank: number) => {
            const isLast = rank === textIndexes.length - 1;
            const share = isLast
                ? Math.max(0, maxChars - allocated)
                : Math.floor(maxChars * (newContent[idx].text.length / totalLen));
            allocated += share;
            const capped = ContentTruncator.hardCapString(newContent[idx].text, share, {
                headerKeepChars: Math.min(2000, share)
            });
            newContent[idx] = { ...newContent[idx], text: capped };
        });
    }

    // Passe finale de garantie : un marqueur hard-cap peut dépasser la part d'un
    // petit bloc (le marker coûte ~50 chars). Tant que la somme dépasse maxChars,
    // on rogne le bloc le plus long de l'excédent. Termine toujours : chaque
    // itération réduit strictement la longueur totale.
    let currentTotal = textIndexes.reduce((s, i) => s + newContent[i].text.length, 0);
    while (currentTotal > maxChars) {
        const over = currentTotal - maxChars;
        let biggest = textIndexes[0];
        for (const i of textIndexes) {
            if (newContent[i].text.length > newContent[biggest].text.length) biggest = i;
        }
        if (newContent[biggest].text.length === 0) break; // plus rien à rogner
        const cut = Math.max(0, newContent[biggest].text.length - over);
        newContent[biggest] = { ...newContent[biggest], text: newContent[biggest].text.substring(0, cut) };
        const next = textIndexes.reduce((s, i) => s + newContent[i].text.length, 0);
        if (next >= currentTotal) break; // sécurité anti-boucle
        currentTotal = next;
    }
    return { ...result, content: newContent };
}

/**
 * #1244 Couche 2.6 — Injecte un en-tete messageRange en debut de sortie.
 *
 * Permet a l'agent de savoir combien de messages existent au total et comment
 * paginer (re-appel avec messageStart: end precedent). Indique explicitement
 * si la fenetre courante est une troncature.
 *
 * Pas besoin d'un bloc navigation verbeux : le schema MCP documente clairement
 * messageStart/messageEnd. Cet en-tete suffit pour rendre la pagination evidente.
 *
 * #5998 — deux totaux cohabitaient sans le dire : `total` compte les ENTREES
 * rendues (messages + actions d'outil) et la ligne `Messages:` du corps compte
 * les MESSAGES. Le nom de chaque total est desormais ecrit.
 */
function injectMessageRangeMetadata(
    result: CallToolResult,
    range: { start: number; end: number; total: number; truncated: boolean; anchor?: string | null }
): CallToolResult {
    if (!result.content || result.content.length === 0) return result;
    const first = result.content[0];
    if (first.type !== 'text' || typeof first.text !== 'string') return result;

    const lines: string[] = [
        `messageRange: { start: ${range.start}, end: ${range.end}, total: ${range.total}, truncated: ${range.truncated} }`,
        `  -> total = entrées rendues (messages + actions d'outil) ; la ligne "Messages:" du corps compte les messages seuls`,
    ];
    if (range.anchor) {
        lines.push(`  -> ${range.anchor}`);
    }
    if (range.truncated && range.end < range.total) {
        lines.push(`  -> Pour la suite: re-appeler view avec messageStart: ${range.end} (page suivante)`);
    }
    if (range.truncated && range.start > 0) {
        lines.push(`  -> Pour le debut: re-appeler view avec messageStart: 0, messageEnd: ${range.start}`);
    }
    const header = lines.join('\n') + '\n\n';

    return {
        ...result,
        content: [
            { ...first, text: header + first.text },
            ...result.content.slice(1)
        ]
    };
}

/**
 * #5998 — messages et actions comptes sur la sequence servie ; leur somme est
 * `messageRange.total`. Sans sequence (en-tete seul), le compte de messages reste
 * celui de la metadonnee : rien d'autre ne le porte.
 *
 * rx#6061 — une lecture partielle (`partialRead` : tete + queue d'un long
 * fichier, #4352 g9) sert une fenetre, pas la session : son compte servi n'est
 * pas la taille de la conversation. Le compte de la metadonnee est alors le
 * meilleur annonce — le squelette local l'a pris sur le store quand le store
 * en tient plus que la fenetre.
 */
function withServedCounts(task: StoredConversation): StoredConversation {
    const sequence = task.sequence ?? [];
    const served = sequence.filter(item => 'role' in item).length;
    const partial = task.metadata.partialRead === true;
    return {
        ...task,
        metadata: {
            ...task.metadata,
            messageCount: sequence.length > 0 && !partial ? served : task.metadata.messageCount,
            actionCount: sequence.length - served,
        },
    };
}

/**
 * rx#6061 — the note of a windowed sequence: what it holds, and where its
 * count comes from. The store's count when it replaced the floor
 * (`messageCountFromStore`); otherwise the count is the read's own — a floor.
 */
function partialSequenceNote(skeleton: StoredConversation): string {
    if (skeleton.metadata.partialRead !== true) return '';
    return skeleton.metadata.messageCountFromStore === true
        ? ' ; séquence partielle : tête et queue d\'un long fichier, le total vient du store unifié'
        : ' ; séquence partielle : tête et queue d\'un long fichier, au moins ces messages';
}

// #5998 — ancre par horodatage : la seule identite que la recherche et la vue
// partagent. Les deux index sont des numerotations distinctes (recherche :
// lignes JSONL indexees, 1-based ; vue : sequence rendue, messages + actions,
// triee par horodatage, 0-based) et aucun indice ne se convertit en l'autre.
const ANCHOR_WINDOW_DEFAULT = 3;
const ANCHOR_WINDOW_MAX = 50;
/** Tolerance d'appariement : deux entrees a moins de 2 s sont le meme message. */
const ANCHOR_SKEW_TOLERANCE_MS = 2000;

interface MessageAnchor {
    index: number;
    exact: boolean;
    skewMs: number;
}

/** Demi-fenetre autour de l'ancre : 3 par defaut (la fenetre du drill_down), 50 au maxi. */
function clampAnchorWindow(value: unknown): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return ANCHOR_WINDOW_DEFAULT;
    return Math.max(0, Math.min(ANCHOR_WINDOW_MAX, Math.floor(value)));
}

/**
 * #5998 — retrouver le message par son horodatage dans la sequence servie.
 * Les actions d'outil n'ont pas d'identite de message : elles sont ignorees
 * (une action partage l'horodatage du message qui la porte).
 *
 * Le plus proche est retenu, et il doit etre LE seul a cette distance : deux
 * messages equidistants de l'ancre (meme milliseconde, ou deux voisins a egale
 * distance) rendraient le choix arbitraire. Un pointeur qui ouvre un autre
 * passage est pire que pas de pointeur — l'ambiguite est rapportee.
 *
 * Une exception : a la MEME milliseconde, un message vide cede au message qui
 * porte un texte. La recherche n'indexe pas les messages vides : le message
 * cite est forcement l'autre. Mesure du 31/12 sur le store : 0,6 % des messages
 * user et 3,2 % des messages assistant avaient un jumeau, toujours vide.
 */
function findMessageAnchor(
    sequence: StoredConversation['sequence'],
    anchorMs: number
): { anchor: MessageAnchor | null; ambiguous: { count: number; skewMs: number } | null } {
    let bestDelta = Number.POSITIVE_INFINITY;
    let closest: Array<{ index: number; ts: number; empty: boolean }> = [];
    for (let i = 0; i < sequence.length; i++) {
        const item = sequence[i];
        if (!('role' in item)) continue;
        const ts = item.timestamp ? Date.parse(item.timestamp) : Number.NaN;
        if (!Number.isFinite(ts)) continue;
        const delta = Math.abs(ts - anchorMs);
        if (delta > bestDelta) continue;
        if (delta < bestDelta) {
            bestDelta = delta;
            closest = [];
        }
        const text = typeof item.content === 'string' ? item.content.trim() : '';
        closest.push({ index: i, ts, empty: text === '' });
    }
    if (closest.length === 0 || bestDelta > ANCHOR_SKEW_TOLERANCE_MS) {
        return { anchor: null, ambiguous: null };
    }
    if (closest.length > 1 && closest.every(c => c.ts === closest[0].ts)) {
        const withText = closest.filter(c => !c.empty);
        if (withText.length > 0) closest = withText;
    }
    if (closest.length > 1) {
        return { anchor: null, ambiguous: { count: closest.length, skewMs: bestDelta } };
    }
    return { anchor: { index: closest[0].index, exact: bestDelta === 0, skewMs: bestDelta }, ambiguous: null };
}

/**
 * #5998 — resoudre l'ancre en fenetre de sequence.
 *
 * Renvoie null quand l'ancre n'est pas dans la sequence servie : l'appelant
 * decide alors (repli sur le store, ou echec nommant la cause). Jette une
 * erreur seulement sur un horodatage illisible.
 */
function resolveAnchorWindow(
    sequence: StoredConversation['sequence'],
    anchorTimestamp: string,
    window: unknown,
    taskId: string,
    totalMessages: number
): { start: number; end: number; notice: string; exact: boolean } | null {
    const anchorMs = Date.parse(anchorTimestamp);
    if (!Number.isFinite(anchorMs)) {
        throw new GenericError(
            `messageTimestamp « ${anchorTimestamp} » n'est pas un horodatage ISO 8601 lisible.`,
            GenericErrorCode.INVALID_ARGUMENT,
            { field: 'messageTimestamp' },
        );
    }
    const { anchor, ambiguous } = findMessageAnchor(sequence, anchorMs);
    if (ambiguous) {
        throw new GenericError(
            `messageTimestamp « ${anchorTimestamp} » est ambigu : ${ambiguous.count} messages de « ${taskId} » ` +
            `sont à ${ambiguous.skewMs} ms de cet horodatage. Choisir le passage avec messageStart/messageEnd.`,
            GenericErrorCode.INVALID_ARGUMENT,
            { field: 'messageTimestamp' },
        );
    }
    if (!anchor) return null;
    const halfWindow = clampAnchorWindow(window);
    return {
        start: Math.max(0, anchor.index - halfWindow),
        end: Math.min(totalMessages, anchor.index + halfWindow + 1),
        notice: anchor.exact
            ? `ancre: ${anchorTimestamp} (entrée ${anchor.index} de la séquence)`
            : `ancre: ${anchorTimestamp} (entrée ${anchor.index} de la séquence, horodatage approché à ${anchor.skewMs} ms)`,
        exact: anchor.exact,
    };
}

/**
 * #5998 — l'ancre est absente de la sequence servie. La sequence LOCALE d'une
 * session Claude n'est qu'une fenetre (tete + queue du fichier) : le message
 * cite peut tres bien etre dans le milieu, donc absent. Le store porte la
 * session complete — on le tente avant d'echouer.
 */
function anchorAbsentError(anchorTimestamp: string, taskId: string, totalMessages: number): GenericError {
    return new GenericError(
        `L'ancre ${anchorTimestamp} est absente des ${totalMessages} entrées servies pour « ${taskId} » ` +
        `(fenêtre locale tronquée, ou store sans ce message). Reprendre la session sur la machine qui l'a produite, ` +
        `ou paginer avec messageStart/messageEnd.`,
        GenericErrorCode.INVALID_ARGUMENT,
        { field: 'messageTimestamp' },
    );
}

/**
  * Trouve la tâche la plus récente dans le cache, optionnellement filtrée par workspace
  */
function findLatestTask(conversationCache: Map<string, StoredConversation>, workspace?: string): StoredConversation | undefined {
     if (conversationCache.size === 0) {
         return undefined;
     }
     let validTasks = Array.from(conversationCache.values()).filter(
         s => s.metadata && s.metadata.lastActivity
     );
     
     // Filtrer par workspace si spécifié
     if (workspace) {
         validTasks = validTasks.filter(s => s.metadata.workspace === workspace);
     }
     
     if (validTasks.length === 0) {
         return undefined;
     }
     return validTasks.reduce((latest, current) => {
         return new Date(latest.metadata.lastActivity) > new Date(current.metadata.lastActivity) ? latest : current;
     });
}
/**
 * #5925 — the bound every message of a Claude skeleton is cut at
 * (ClaudeStorageDetector.analyzeConversation). The list and the skeleton cache
 * keep it; a `view` window is read again, uncapped.
 */
const SKELETON_CONTENT_BOUND = 400;

/**
 * #5925 — recognise the skeleton's cut by its own signature: 200 head chars,
 * '...', 200 tail chars. The rows of the unified store keep that shape with no
 * truncation flag, so the cut is otherwise invisible in the answer.
 */
function looksCutAtSkeletonBound(content: unknown): boolean {
    if (typeof content !== 'string') return false;
    const half = SKELETON_CONTENT_BOUND / 2;
    return content.length === SKELETON_CONTENT_BOUND + 3
        && content.substring(half, half + 3) === '...';
}

/**
 * A message whose text is cut: the flag of the detector, or the cut's signature.
 *
 * The flag alone is not enough: the detector measures the RAW content (a
 * `tool_use` array can be long while its text is empty), so a message with no
 * text at all can carry `isTruncated: true`. An empty text is not a cut.
 */
function isCutMessage(item: unknown): boolean {
    if (!item || typeof item !== 'object' || !('role' in item)) return false;
    const message = item as { isTruncated?: boolean; content?: string };
    const content = typeof message.content === 'string' ? message.content : '';
    if (content.length === 0) return false;
    return message.isTruncated === true || looksCutAtSkeletonBound(content);
}

/**
 * #5925 — key of a sequence item, used to align the cached window with the
 * uncut read of the same transcript: timestamp + role (or tool identity).
 */
function sequenceItemKey(item: any): string {
    if (item && typeof item === 'object' && 'role' in item) {
        return `m|${item.timestamp ?? ''}|${item.role}`;
    }
    return `a|${item?.timestamp ?? ''}|${item?.type ?? ''}|${item?.name ?? ''}`;
}

/**
 * #5925 — replace the cached (cut) contents of the window by the uncut ones.
 *
 * Both sequences are built from the same transcript, so the item at index i is
 * the same message; when the file grew between the two reads the items are
 * matched on their key instead, so a live session does not shift the window.
 */
function alignUncutWindow(
    windowItems: StoredConversation['sequence'],
    uncutItems: StoredConversation['sequence']
): StoredConversation['sequence'] {
    const sameShape = windowItems.length === uncutItems.length
        && windowItems.every((item, index) => sequenceItemKey(item) === sequenceItemKey(uncutItems[index]));
    if (sameShape) {
        return windowItems.map((item, index) => mergeUncutItem(item, uncutItems[index]));
    }
    const queues = new Map<string, any[]>();
    for (const uncut of uncutItems) {
        const key = sequenceItemKey(uncut);
        const queue = queues.get(key);
        if (queue) queue.push(uncut);
        else queues.set(key, [uncut]);
    }
    return windowItems.map(item => {
        const queue = queues.get(sequenceItemKey(item));
        const uncut = queue && queue.length > 0 ? queue.shift() : undefined;
        return uncut ? mergeUncutItem(item, uncut) : item;
    });
}

/** #5925 — take the real content of a message; the tool payloads stay bounded. */
function mergeUncutItem(cached: any, uncut: any): any {
    if (!cached || !uncut) return cached;
    if (!('role' in cached) || !('role' in uncut)) return cached;
    if (typeof uncut.content !== 'string' || uncut.content === cached.content) return cached;
    return { ...cached, content: uncut.content, isTruncated: false };
}

/**
 * #5925 — re-read the requested window of a LOCAL Claude session from its
 * JSONL, without the 400-char bound.
 *
 * Returns null when the session has no local source (the machine that wrote
 * it is another one) or when the read fails — the caller then says so instead
 * of silently serving a cut text.
 */
async function rereadLocalClaudeWindow(
    taskId: string,
    windowItems: StoredConversation['sequence'],
    knownProjectPath: string | null
): Promise<{ sequence: StoredConversation['sequence'] | null; reason: string }> {
    if (!taskId.startsWith('claude-')) {
        return { sequence: null, reason: 'ce n\'est pas une session Claude' };
    }
    try {
        const { ClaudeStorageDetector } = await import('../utils/claude-storage-detector.js');
        let projectPath = knownProjectPath;
        if (!projectPath) {
            const locations = await ClaudeStorageDetector.detectStorageLocations();
            const projectBasename = taskId.replace(/^claude-/, '');
            // #1493: the project directory basename is a PREFIX of the id's
            // basename (the session uuid follows it), never equal to it.
            const candidates = locations
                .filter(loc => projectBasename.startsWith(path.basename(loc.projectPath)))
                .sort((a, b) => path.basename(b.projectPath).length - path.basename(a.projectPath).length);
            if (candidates.length === 0) {
                return { sequence: null, reason: 'aucun projet Claude local ne correspond' };
            }
            projectPath = candidates[0].projectPath;
        }
        const uncut = await ClaudeStorageDetector.analyzeConversationUncut(taskId, projectPath);
        if (!uncut || (uncut.sequence ?? []).length === 0) {
            return { sequence: null, reason: 'session locale illisible' };
        }
        return { sequence: alignUncutWindow(windowItems, uncut.sequence), reason: '' };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { sequence: null, reason: `lecture impossible (${message})` };
    }
}

/**
 * #5925 — the answer says when a text is cut, and how to read the rest.
 */
function buildCutNotice(count: number, reason: string): string {
    return [
        `⚠️ ${count} message(s) de cette fenêtre sont tronqués (${SKELETON_CONTENT_BOUND} caractères — la borne du squelette).`,
        `   Le texte intégral n'a pas pu être relu ici : ${reason}.`,
        `   Pour le lire : sur la machine qui a écrit la session, le fichier JSONL de la session`,
        `   (projects/<projet>/<session>.jsonl) porte le texte entier ; là, un view en detail_level "full"`,
        `   relit la fenêtre sans la borne.`,
    ].join('\n');
}

/**
 * #5925 — prepend a notice to the first text block of a result.
 */
function prependNotice(result: CallToolResult, notice: string): CallToolResult {
    if (!result.content || result.content.length === 0) return result;
    const first = result.content[0];
    if (first.type !== 'text' || typeof first.text !== 'string') return result;
    return {
        ...result,
        content: [{ ...first, text: `${notice}\n\n${first.text}` }, ...result.content.slice(1)],
    };
}

/**
 * Graceful degradation when task files are not available locally.
 * Shows skeleton cache metadata with guidance on how to access full content.
 */
function formatSkeletonOnlyResponse(taskId: string, skeleton: StoredConversation): CallToolResult {
    const meta = skeleton.metadata;
    const lines = [
        `⚠️ Task '${taskId}' — Skeleton Only (Files Not Available Locally)`,
        ``,
        `The task exists in the skeleton cache but its files were not found on this machine.`,
        `This is expected for cross-machine tasks or tasks whose files have been deleted.`,
        ``,
        `Metadata from skeleton cache:`,
        `  Title:         ${meta.title || '(unknown)'}`,
        `  Messages:      ${meta.messageCount} (content unavailable locally)`,
        `  Actions:       ${meta.actionCount}`,
        `  Total size:    ${meta.totalSize ? `${meta.totalSize} bytes` : '(unknown)'}`,
        `  Last activity: ${meta.lastActivity || '(unknown)'}`,
        `  Created:       ${meta.createdAt || '(unknown)'}`,
        `  Workspace:     ${meta.workspace || '(unknown)'}`,
        `  Machine:       ${meta.machineId || '(unknown)'}`,
        `  Source:        ${meta.source || 'roo'}`,
        ...(meta.parentTaskId ? [`  Parent task:   ${meta.parentTaskId}`] : []),
        ``,
        `To view full conversation content:`,
        `  • Use this tool on the machine where the task was originally created`,
        `  • Use conversation_browser(action: "list", includeArchives: true) to find GDrive archive copies`,
    ];
    return { content: [{ type: 'text' as const, text: lines.join('\n') }] };
}

/**
 * #2191 — no local source for `taskId`: serve the unified store's copy before
 * degrading. The PG body is cached, then the view re-renders from it: the second
 * pass finds a non-empty sequence and never re-enters the lazy-load paths that
 * call this. The output is prefixed with its provenance. Null when the gate is
 * off, the store has no row, or the row has no messages — the caller then keeps
 * its historical degradation unchanged.
 */
async function renderFromUnifiedStore(
    taskId: string,
    args: ViewConversationTreeArgs,
    conversationCache: Map<string, StoredConversation>,
    // #5998 — false quand ce rendu EST le repli sur le store : le store ne se
    // redemande pas lui-meme (pas de boucle).
    allowStoreFallback = true
): Promise<CallToolResult | null> {
    const stored = await loadPgConversationBody(taskId);
    if (!stored) return null;
    conversationCache.set(taskId, stored);
    console.log(`[view] Task '${taskId}' served from the unified store (${stored.sequence.length} messages)`);
    const result = await handleViewConversationTreeExecutionAsync({ ...args, task_id: taskId }, conversationCache, allowStoreFallback);
    const first = result.content?.[0];
    if (first && first.type === 'text') {
        // Actions ARE stored (ms#1396) and the loader unfolds them into the
        // sequence, so they render like a local load — no fidelity disclaimer.
        first.text = `ℹ️ Source: unified store (PG, machine ${stored.metadata.machineId ?? 'unknown'}) — no local files for this task here.\n\n${first.text}`;
    }
    return result;
}

/**
 * Logique principale pour view_conversation_tree (version asynchrone)
 */
async function handleViewConversationTreeExecutionAsync(
    args: ViewConversationTreeArgs,
    conversationCache: Map<string, StoredConversation>,
    // #5998 — false quand le rendu vient deja du store : le repli sur le store
    // ne doit pas se rejouer (il n'y a pas d'autre source a tenter).
    allowStoreFallback = true
): Promise<CallToolResult> {
    const { view_mode = 'chain', detail_level = 'skeleton', max_output_length = 300000, current_task_id } = args;
    let { truncate = 0 } = args;

    // Gestion intelligente de truncate selon detail_level si non spécifié explicitement
    // NOTE: truncate valeur LIGNES (pas caractères) - pour summary, 100 permet ~200 lignes/message
    if (truncate === 0) {
        switch (detail_level) {
            case 'skeleton':
                truncate = 20; // #901 Fix: 3→20 — 3 lines was unreadable
                break;
            case 'summary':
                truncate = 0; // #901 Fix: no truncation for summary — smart_truncation handles length
                break;
            case 'full':
                truncate = 0;
                break;
        }
    }
    let { task_id, workspace } = args;

    if (!task_id) {
        // Si le cache est vide, message explicite attendu par les tests
        if (conversationCache.size === 0) {
            throw new GenericError("Cache is empty and no task_id was provided. Cannot determine latest task.", GenericErrorCode.INVALID_ARGUMENT);
        }
        // Sélection automatique de la tâche la plus récente (tous workspaces si non fourni)
        const latestTask = findLatestTask(conversationCache, workspace);
        if (!latestTask) {
            if (workspace) {
                throw new GenericError(`No tasks found for workspace '${workspace}'. Please verify workspace path or provide a specific task_id.`, GenericErrorCode.INVALID_ARGUMENT);
            }
            throw new GenericError("No tasks found. Cannot determine latest task.", GenericErrorCode.INVALID_ARGUMENT);
        }
        task_id = latestTask.taskId;
    }

    let skeletons = Array.from(conversationCache.values());
    let skeletonMap = new Map(skeletons.map(s => [s.taskId, s]));

    // 🎯 DÉTECTION TÂCHE ACTUELLE : Utiliser current_task_id si fourni, sinon ne rien marquer
    // Note: L'auto-détection par lastActivity est peu fiable car la tâche en cours d'exécution
    // n'a pas encore son timestamp mis à jour. Pour une détection fiable, passer current_task_id.
    const currentTaskId: string | null = current_task_id || null;

    const getTaskChain = (startTaskId: string): StoredConversation[] => {
        const chain: StoredConversation[] = [];
        let currentId: string | undefined = startTaskId;
        while (currentId) {
            const skeleton = skeletonMap.get(currentId);
            if (skeleton) {
                chain.unshift(skeleton);
                currentId = skeleton.parentTaskId;
            } else {
                break;
            }
        }
        return chain;
    };

    const formatTask = (skeleton: StoredConversation, indent: string): string => {
        // 🎯 Marquer la tâche actuelle - Comparer les 8 premiers caractères (UUIDs courts)
        const nodeShortId = (skeleton.taskId || '').substring(0, 8);
        const currentShortId = (currentTaskId || '').substring(0, 8);
        const currentMarker = (nodeShortId === currentShortId && currentShortId) ? ' (TÂCHE ACTUELLE)' : '';
        
        let output = `${indent}▶️ Task: ${skeleton.metadata.title || skeleton.taskId} (ID: ${skeleton.taskId})${currentMarker}\n`;
        output += `${indent}  Parent: ${skeleton.parentTaskId || 'None'}\n`;
        // #5998 — deux totaux cohabitaient sans le dire : ici les MESSAGES, dans
        // l'en-tete `messageRange` les ENTREES rendues (messages + actions).
        output += `${indent}  Messages: ${skeleton.metadata.messageCount} (+${skeleton.metadata.actionCount ?? 0} actions d'outil dans la séquence${partialSequenceNote(skeleton)})\n`;
        
        // #2609 V4 — squelette essentiel : un message au contenu vide ne porte
        // aucun signal. Rendre un marqueur `[role]:` vide noie le squelette
        // (milliers de marqueurs vides mesurés en baseline Epic #2609) et
        // consomme le budget de sortie. L'omission est comptée puis annoncée
        // en une ligne après la séquence.
        let emptyMessagesSkipped = 0;
        (skeleton.sequence ?? []).forEach(item => {
            if ('role' in item) { // Message user/assistant
                // #1271: Guard against null/undefined content
                const content = item.content ?? '';
                const role = item.role === 'user' ? '👤 User' : '🤖 Assistant';

                // #2609 V4 — skip compté, annoncé par la note d'omission finale
                if (content.trim().length === 0) {
                    emptyMessagesSkipped++;
                    return;
                }

                // #901: skeleton shows first 300 chars (was 50 — unusable)
                // #902: respect truncate parameter in skeleton mode
                if (detail_level === 'skeleton') {
                    if (truncate === 0) {
                        // truncate=0: show full message (single line format)
                        const summary = content.replace(/\n/g, ' ');
                        output += `${indent}  [${role}]: ${summary}\n`;
                    } else if (truncate > 0) {
                        // truncate>0: apply truncateMessage then format as single line
                        const truncated = truncateMessage(content, truncate);
                        const summary = truncated.replace(/\n/g, ' ');
                        output += `${indent}  [${role}]: ${summary}\n`;
                    } else {
                        // Fallback: show first 300 chars (legacy behavior)
                        // #2609 V4 — coupe alignée sur frontière de mot
                        const raw = content.substring(0, 300);
                        const lastSpace = raw.lastIndexOf(' ');
                        const clipped = lastSpace > 240 ? raw.substring(0, lastSpace) : raw;
                        const summary = clipped.replace(/\n/g, ' ');
                        const ellipsis = content.length > 300 ? '...' : '';
                        output += `${indent}  [${role}]: ${summary}${ellipsis}\n`;
                    }
                } else {
                    // Summary/Full : comportement original
                    const message = truncateMessage(content, truncate);
                    const messageLines = message.split('\n').map(l => `${indent}    | ${l}`).join('\n');
                    output += `${indent}  [${role}]:\n${messageLines}\n`;
                }
            } else { // Action - format selon detail_level
                const icon = item.type === 'command' ? '⚙️' : '🛠️';
                const timestamp = item.timestamp ? new Date(item.timestamp).toLocaleTimeString('fr-FR') : '';

                switch (detail_level) {
                    case 'skeleton':
                        // Métadonnées seulement : nom + statut + timestamp
                        output += `${indent}  [${icon} ${item.name}] → ${item.status}${timestamp ? ` (${timestamp})` : ''}\n`;
                        break;
                    case 'summary':
                        // Paramètres tronqués inclus
                        output += `${indent}  [${icon} ${item.name}] → ${item.status}${timestamp ? ` (${timestamp})` : ''}\n`;
                        if (item.parameters && Object.keys(item.parameters).length > 0) {
                            const paramStr = JSON.stringify(item.parameters, null, 2);
                            const truncatedParams = truncateMessage(paramStr, 15); // #901: 5→15 lines
                            output += `${indent}    Params: ${truncatedParams}\n`;
                        }
                        break;
                    case 'full':
                        // Paramètres complets (ActionMetadata n'a pas de propriété result)
                        output += `${indent}  [${icon} ${item.name}] → ${item.status}${timestamp ? ` (${timestamp})` : ''}\n`;
                        if (item.parameters && Object.keys(item.parameters).length > 0) {
                            const paramStr = JSON.stringify(item.parameters, null, 2);
                            output += `${indent}    Params: ${paramStr}\n`;
                        }
                        if (item.content_size !== undefined) {
                            output += `${indent}    Content Size: ${item.content_size} chars\n`;
                        }
                        if (item.line_count !== undefined) {
                            output += `${indent}    Line Count: ${item.line_count}\n`;
                        }
                        break;
                }
            }
        });
        // #2609 V4 — note d'omission : une ligne résume les marqueurs vides sautés
        if (emptyMessagesSkipped > 0) {
            output += `${indent}  [... ${emptyMessagesSkipped} message(s) vide(s) omis(s) ...]\n`;
        }
        return output;
    };

    // Estimation intelligente de la taille de sortie
    const estimateOutputSize = (skeletons: StoredConversation[]): number => {
        let totalSize = 0;
        for (const skeleton of skeletons) {
            totalSize += 200; // En-tête de tâche
            for (const item of skeleton.sequence ?? []) {
                if ('role' in item) {
                    totalSize += (item.content?.length ?? 0) + 100; // Message + formatage
                } else {
                    totalSize += 150; // Action + formatage
                }
            }
        }
        return totalSize;
    };

    let tasksToDisplay: StoredConversation[] = [];
    let mainTask = skeletonMap.get(task_id);
    if (!mainTask) {
        // #3661 AC8 — une archive Tier 3 listée (stub dans le SkeletonCacheService,
        // absente de conversationCache) n'est résolue par AUCUN chemin local :
        // hydratation à la demande avant d'abandonner. L'helper écrit le corps
        // dans conversationCache ; les cartes sont reconstruites pour le voir.
        // Import dynamique : même cycle de dépendances que server-helpers
        // (tools/index → roosync/* → RooSyncService → server-helpers).
        const { hydrateTier3SkeletonFromCache } = await import('../utils/server-helpers.js');
        const tier3 = await hydrateTier3SkeletonFromCache(task_id, conversationCache as any);
        if (tier3) {
            skeletons = Array.from(conversationCache.values());
            skeletonMap = new Map(skeletons.map(s => [s.taskId, s]));
            mainTask = skeletonMap.get(task_id);
        }
    }
    if (!mainTask) {
        const fromStore = await renderFromUnifiedStore(task_id, args, conversationCache, false);
        if (fromStore) return fromStore;
        throw new GenericError(`Task with ID '${task_id}' not found in cache.`, GenericErrorCode.INVALID_ARGUMENT);
    }

    // rx#6123 — a copy read earlier may be behind a session still being written:
    // compared with its source, read again when that source holds more. Not when
    // this render comes from the store: its body was loaded just before.
    let copyNotice: string | null = null;
    if (allowStoreFallback) {
        const copy = await refreshCachedCopy(mainTask, conversationCache);
        mainTask = copy.task;
        copyNotice = copy.notice;
    }

    // FIX #584: Lazy load full skeleton if sequence is empty but messageCount suggests content exists
    // This happens when scanDiskForNewTasks creates minimal skeletons for discovery
    // FIX #594: Throw explicit error instead of failing silently when lazy loading fails
    // #1244 Couche 2.7: Dispatch Roo vs Claude selon le prefix taskId / metadata.source
    // #5925 — the local project of the session, kept for the uncut re-read below.
    let localClaudeProjectPath: string | null = null;
    if ((!mainTask.sequence || mainTask.sequence.length === 0) && mainTask.metadata.messageCount > 0) {
        console.log(`[view] Lazy loading full skeleton for ${task_id} (messageCount: ${mainTask.metadata.messageCount})`);

        // #1217 follow-up 1 (review ai-01) — après une éviction LRU, le
        // write-back a laissé dans conversationCache la MÊME référence que
        // l'entrée du SkeletonCacheService, et l'éviction l'a déshydratée in
        // place : mainTask existe, séquence vide, messageCount > 0. Le chemin
        // Roo ci-dessous ne trouve aucun dossier tasks/<id> local pour une
        // archive et rend skeleton-only — le corps reste invisible. On repasse
        // par l'hydratation Tier 3 ; un retour null (garde de précédence :
        // dossier local vivant, ou échec d'hydratation) laisse la séquence
        // vide, et le dispatch historique ci-dessous la re-teste.
        if ((mainTask.metadata as any)?.dataSource === 'gdrive-archive') {
            const { hydrateTier3SkeletonFromCache } = await import('../utils/server-helpers.js');
            const tier3 = await hydrateTier3SkeletonFromCache(task_id, conversationCache as any);
            if (tier3) {
                mainTask = tier3;
                console.log(`[view] Re-hydrated Tier 3 archive ${task_id} (${(tier3.sequence ?? []).length} sequence items)`);
            }
        }

        if (!mainTask.sequence || mainTask.sequence.length === 0) {
            const isClaudeTask = task_id.startsWith('claude-')
                || (mainTask.metadata as any)?.source === 'claude-code'
                || (mainTask.metadata as any)?.dataSource === 'claude';

            if (isClaudeTask) {
            // #1244 Couche 2.7 — Claude path: utiliser ClaudeStorageDetector
            const { ClaudeStorageDetector } = await import('../utils/claude-storage-detector.js');
            const claudeLocations = await ClaudeStorageDetector.detectStorageLocations();
            const projectBasename = task_id.replace(/^claude-/, '');
            let claudeProjectPath: string | null = null;
            const locationsChecked: string[] = [];

            // #1493: Use prefix match instead of exact match.
            // Task ID format: claude-{projectDir}--{sessionUUID}
            // The project directory basename does NOT include the session UUID suffix,
            // so an exact === match fails for worktree sessions. Instead, find the
            // longest project directory that is a prefix of the task-derived basename.
            const candidates = claudeLocations
                .filter(loc => projectBasename.startsWith(path.basename(loc.projectPath)))
                .sort((a, b) => path.basename(b.projectPath).length - path.basename(a.projectPath).length);
            claudeProjectPath = candidates.length > 0 ? candidates[0].projectPath : null;
            localClaudeProjectPath = claudeProjectPath;
            locationsChecked.push(...claudeLocations.map(loc => loc.projectPath));

            if (!claudeProjectPath) {
                const fromStore = await renderFromUnifiedStore(task_id, args, conversationCache, false);
                if (fromStore) return fromStore;
                console.warn(`[view] Claude task '${task_id}' project dir not found (${locationsChecked.length} locations checked) — showing skeleton only`);
                return formatSkeletonOnlyResponse(task_id, mainTask);
            }

            // #3721: Distinguish "session file gone (deleted)" from "file present but
            // unreadable (corruption)" before analyzing. Without this, a ghost cache
            // entry (JSONL deleted) fails with "may be corrupted or empty" — sending
            // the agent on a corruption/repair hunt. (Historically, before #2191 made
            // analyzeConversation return null on this miss, #2734 scoping fell
            // through and aggregated the project's OTHER sessions under the ghost's
            // taskId; this guard still runs first to give the specific ghost error
            // and the unified-store fallback rather than a bare analysis-empty.)
            // Legacy per-project ids have NO session suffix: the id IS 'claude-{projectDir}',
            // and that basename itself contains '--' (path encoding). The parse below would
            // split INSIDE the project name and misdiagnose a LIVE legacy session as deleted
            // (#3721 review). Skip the ghost guard on the exact legacy form — eviction
            // membership also keeps it (disk-scanner adds claude-{basename} per live project),
            // so throwing here would repeat the wrong verdict on every view forever.
            const legacyPerProjectId = task_id === `claude-${path.basename(claudeProjectPath)}`;
            const sessionSepIndex = legacyPerProjectId ? -1 : task_id.lastIndexOf('--');
            if (sessionSepIndex !== -1) {
                const sessionUuid = task_id.substring(sessionSepIndex + 2);
                const sessionJsonlPath = path.join(claudeProjectPath, `${sessionUuid}.jsonl`);
                let sessionFileExists = false;
                try {
                    await fs.stat(sessionJsonlPath);
                    sessionFileExists = true;
                } catch {
                    sessionFileExists = false;
                }
                if (!sessionFileExists) {
                    const fromStore = await renderFromUnifiedStore(task_id, args, conversationCache, false);
                    if (fromStore) return fromStore;
                    throw new GenericError(
                        `Claude task '${task_id}' resolved to project '${claudeProjectPath}' but its session file ` +
                        `'${sessionUuid}.jsonl' does not exist — the session was deleted locally and this is a ` +
                        `stale cache entry (ghost). It is evicted from the cache by the next list_conversations ` +
                        `scan (#3721); do NOT investigate this as JSONL corruption.`,
                        GenericErrorCode.INVALID_ARGUMENT,
                        { taskId: task_id, projectPath: claudeProjectPath, sessionFile: sessionJsonlPath, reason: 'session-file-missing' }
                    );
                }
            }

            const fullSkeleton = await ClaudeStorageDetector.analyzeConversation(task_id, claudeProjectPath);
            if (fullSkeleton && (fullSkeleton.sequence ?? []).length > 0) {
                // Preserver les marqueurs source ajoutes par SkeletonCacheService Tier 2
                if (!fullSkeleton.metadata) fullSkeleton.metadata = {} as any;
                (fullSkeleton.metadata as any).source = 'claude-code';
                (fullSkeleton.metadata as any).dataSource = 'claude';
                // rx#6061 — a windowed read (head + tail of a long transcript)
                // counts the entries it read; the store holds the whole session
                // and its count stands when it is larger.
                mainTask = await announceStoredMessageCount(fullSkeleton);
                conversationCache.set(task_id, mainTask);
                console.log(`[view] Successfully loaded Claude session ${task_id} (${(fullSkeleton.sequence ?? []).length} sequence items)`);
            } else {
                throw new GenericError(
                    `Claude task '${task_id}' found at '${claudeProjectPath}' and its session file exists, ` +
                    `but analysis returned empty. The JSONL file may be corrupted or empty.`,
                    GenericErrorCode.INVALID_ARGUMENT,
                    { taskId: task_id, projectPath: claudeProjectPath, reason: 'analysis-empty-file-present' }
                );
            }
        } else {
            // Roo path (existant)
            const storageLocations = await RooStorageDetector.detectStorageLocations();
            let taskPath: string | null = null;
            let locationsChecked: string[] = [];

            for (const locationPath of storageLocations) {
                const potentialPath = path.join(locationPath, 'tasks', task_id);
                locationsChecked.push(potentialPath);
                try {
                    const stats = await fs.stat(potentialPath);
                    if (stats.isDirectory()) {
                        taskPath = potentialPath;
                        break;
                    }
                } catch {
                    // Location doesn't have this task, continue to next
                }
            }

            if (taskPath) {
                const fullSkeleton = await RooStorageDetector.analyzeConversation(task_id, taskPath);
                if (fullSkeleton && (fullSkeleton.sequence ?? []).length > 0) {
                    // Update the cache with complete skeleton
                    conversationCache.set(task_id, fullSkeleton);
                    // Refresh mainTask reference
                    mainTask = fullSkeleton;
                    console.log(`[view] Successfully loaded ${(fullSkeleton.sequence ?? []).length} sequence items for ${task_id}`);
                } else {
                    // Task found but analyzeConversation returned null/empty
                    throw new GenericError(
                        `Task '${task_id}' found at path but analysis failed. ` +
                        `The task files may be corrupted or in an unexpected format. ` +
                        `Checked ${locationsChecked.length} storage locations.`,
                        GenericErrorCode.INVALID_ARGUMENT,
                        { taskId: task_id, locationsChecked, taskPath }
                    );
                }
            } else {
                // Task path not found — graceful degradation instead of hard error
                const fromStore = await renderFromUnifiedStore(task_id, args, conversationCache, false);
                if (fromStore) return fromStore;
                console.warn(`[view] Task '${task_id}' directory not found in ${storageLocations.length} location(s) — showing skeleton only`);
                return formatSkeletonOnlyResponse(task_id, mainTask);
            }
            }
        }
    }

    // FIX #1784: Rebuild skeletonMap after lazy loading.
    // Lazy loading updates conversationCache with full skeletons, but the local
    // snapshots (skeletons, skeletonMap) were created before loading. This caused
    // stale data in chain/cluster modes where parent tasks walked via skeletonMap
    // had empty sequences while the cache had the full data.
    skeletons = Array.from(conversationCache.values());
    skeletonMap = new Map(skeletons.map(s => [s.taskId, s]));

    // #5998 — les deux comptes sont pris sur la SEQUENCE servie : c'est ce que la
    // vue rend. La metadonnee d'ecriture comptait les actions autrement (jamais
    // les tool_use d'une session Claude) et peut etre perimee pour les messages
    // (mesure du 31/12 : 3 615 annonces, 13 570 servis) — d'ou deux totaux qui
    // divergeaient sans le dire. Pose ici, AVANT la pagination, pour que la
    // fenetre rendue et la conversation entiere portent le meme compte.
    mainTask = withServedCounts(mainTask);
    skeletonMap.set(task_id, mainTask);

    // #1244 Couche 2.6 — Pagination message-level sur la tache focale
    // Applique avant le dispatch view_mode pour que chain/cluster voient la version paginee.
    const totalMessages = (mainTask.sequence ?? []).length;
    const hasPagingArgs = typeof args.messageStart === 'number' || typeof args.messageEnd === 'number';
    let effectiveMessageStart = 0;
    let effectiveMessageEnd = totalMessages;
    let isPaged = false;
    // #5998 — l'ancre (horodatage) l'emporte sur messageStart/messageEnd : c'est
    // le seul pointeur qui designe le meme message des deux cotes.
    let anchorNotice: string | null = null;

    const anchorTimestamp = typeof args.messageTimestamp === 'string' ? args.messageTimestamp.trim() : '';
    if (anchorTimestamp) {
        const anchorWindow = resolveAnchorWindow(
            mainTask.sequence ?? [],
            anchorTimestamp,
            args.window,
            task_id,
            totalMessages,
        );
        if (anchorWindow?.exact) {
            effectiveMessageStart = anchorWindow.start;
            effectiveMessageEnd = anchorWindow.end;
            anchorNotice = anchorWindow.notice;
            isPaged = true;
        } else if (allowStoreFallback) {
            // #5998 — appariement local ABSENT ou seulement APPROCHE : la fenetre
            // locale (tete + queue du fichier) peut contenir un AUTRE message
            // proche de l'ancre pendant que le message cite est au milieu. Le
            // store porte la session complete, il fait foi — on le tente UNE fois
            // (le rendu depuis le store ne redemande pas le store : pas de boucle).
            const fromStore = await renderFromUnifiedStore(task_id, args, conversationCache, false);
            if (fromStore) return fromStore;
            if (anchorWindow) {
                // le store n'a pas de ligne pour cette tache : l'appariement
                // local approche reste la seule source disponible.
                effectiveMessageStart = anchorWindow.start;
                effectiveMessageEnd = anchorWindow.end;
                anchorNotice = anchorWindow.notice;
                isPaged = true;
            } else {
                throw anchorAbsentError(anchorTimestamp, task_id, totalMessages);
            }
        } else if (anchorWindow) {
            // rendu deja issu du store (allowStoreFallback=false) : la sequence
            // servie EST la session complete, l'appariement approche y suffit.
            effectiveMessageStart = anchorWindow.start;
            effectiveMessageEnd = anchorWindow.end;
            anchorNotice = anchorWindow.notice;
            isPaged = true;
        } else {
            throw anchorAbsentError(anchorTimestamp, task_id, totalMessages);
        }
    } else if (hasPagingArgs) {
        // #4002 — defence in depth: schema bounds messageStart/messageEnd, the runtime
        // guard rejects NaN/float/negative that the schema bypass could pass through.
        // Mirrors the synchronous pagination block below (Math.max(0, NaN) is NaN,
        // slice(NaN, NaN) silently returned [] — the #4002 symptom).
        const startCheck = sanitizeInt('messageStart', args.messageStart, { min: 0, max: 1_000_000, fallback: 0 });
        if (!startCheck.ok) {
            throw new GenericError(startCheck.error, GenericErrorCode.INVALID_ARGUMENT, { field: 'messageStart' });
        }
        const endCheck = sanitizeInt('messageEnd', args.messageEnd, { min: 0, max: 1_000_000, fallback: totalMessages });
        if (!endCheck.ok) {
            throw new GenericError(endCheck.error, GenericErrorCode.INVALID_ARGUMENT, { field: 'messageEnd' });
        }
        effectiveMessageStart = startCheck.value;
        effectiveMessageEnd = Math.min(totalMessages, endCheck.value);
        if (effectiveMessageStart > effectiveMessageEnd) {
            effectiveMessageStart = effectiveMessageEnd;
        }
        isPaged = effectiveMessageStart > 0 || effectiveMessageEnd < totalMessages;
    }

    if (isPaged) {
        const pagedMainTask: StoredConversation = {
            ...mainTask,
            sequence: (mainTask.sequence ?? []).slice(effectiveMessageStart, effectiveMessageEnd),
        };
        // Substituer la version paginee dans la map et la reference principale
        skeletonMap.set(task_id, pagedMainTask);
        mainTask = pagedMainTask;
    }

    // #5925 — `detail_level: 'full'` must give the REAL text of the requested
    // window. The skeleton cache (and the store behind it) hold every message
    // cut at 400 chars, so the seat that most needs its own last messages was
    // the only one that could not read them. For a LOCAL Claude session the
    // window is re-read from the session JSONL, uncapped; the cache and the
    // list keep their 400 chars — only the requested window is read again.
    let contentCutNotice: string | null = null;
    if (detail_level === 'full') {
        const windowItems = mainTask.sequence ?? [];
        if (windowItems.some(isCutMessage)) {
            const reread = await rereadLocalClaudeWindow(task_id, windowItems, localClaudeProjectPath);
            if (reread.sequence) {
                mainTask = { ...mainTask, sequence: reread.sequence };
                skeletonMap.set(task_id, mainTask);
            }
            const stillCut = (mainTask.sequence ?? []).filter(isCutMessage);
            if (stillCut.length > 0) {
                const reason = reread.sequence
                    ? 'certains messages de la fenêtre n\'ont pas été retrouvés dans la relecture'
                    : reread.reason;
                contentCutNotice = buildCutNotice(stillCut.length, reason);
            }
        }
    }

    switch (view_mode) {
        case 'single':
            tasksToDisplay.push(mainTask);
            break;
        case 'chain':
            tasksToDisplay = getTaskChain(task_id);
            break;
        case 'cluster':
            const chain = getTaskChain(task_id);
            if (chain.length > 0) {
                const directParentId = chain[chain.length - 1].parentTaskId;
                if (directParentId) {
                    const siblings = skeletons.filter(s => s.parentTaskId === directParentId);
                    // Display parent, then all its children (siblings of target + target itself)
                    const parentTask = skeletonMap.get(directParentId);
                    if(parentTask) tasksToDisplay.push(parentTask);
                    tasksToDisplay.push(...siblings);
                } else {
                     tasksToDisplay = chain; // It's a root task, show its chain
                }
            } else {
                 tasksToDisplay.push(mainTask);
            }
            break;
    }

    // 🎯 POINT D'AIGUILLAGE : Smart Truncation vs Legacy
    // #1244 Couche 2.5 — Defaut inverse: smart_truncation est ON sauf opt-out explicite (false).
    // Le legacy path reste accessible pour debug/comparaison via smart_truncation: false.
    const useSmart = args.smart_truncation !== false;
    const result = useSmart
        ? await handleSmartTruncationAsync(tasksToDisplay, args, view_mode, detail_level, max_output_length, currentTaskId)
        : await handleLegacyTruncationAsync(tasksToDisplay, args, view_mode, detail_level, max_output_length, truncate, currentTaskId);

    // #1244 Couche 2.5 — Hard cap final: filet de securite pour garantir max_output_length
    // independamment des estimations en amont. Couvre les bugs d'estimation, les fuites du
    // legacy path, et les depassements occasionnels du gradient engine.
    // #3280 — le filet applique la MEME limite que le chemin emprunte : smart →
    // limite effective (plafond par detail_level, ex 50k en summary), legacy → max_output_length.
    // Avant, le chemin smart etait borne a 300k cote filet alors que le moteur
    // annoncait 50k : l'overhead de rendu passait entre les deux.
    const finalCap = useSmart
        ? getEffectiveSmartOutputLimit(args, detail_level, max_output_length)
        : max_output_length;
    let finalResult = applyHardCap(result, finalCap);

    // #5925 — un texte encore coupe est annonce, avec la maniere de le lire.
    if (contentCutNotice) {
        finalResult = prependNotice(finalResult, contentCutNotice);
        finalResult = applyHardCap(finalResult, finalCap);
    }

    // rx#6123 — what the reader must know about the copy that was served.
    if (copyNotice) {
        finalResult = prependNotice(finalResult, copyNotice);
        finalResult = applyHardCap(finalResult, finalCap);
    }

    // #1244 Couche 2.6 — Injecter messageRange metadata si pagination explicite
    // #3280 — l'injection PRECEDE le cap final : la borne porte sur la sortie
    // TOTALE (contenu + en-tetes + metadonnees), messageRange inclus.
    if (hasPagingArgs || anchorNotice) {
        finalResult = injectMessageRangeMetadata(finalResult, {
            start: effectiveMessageStart,
            end: effectiveMessageEnd,
            total: totalMessages,
            truncated: effectiveMessageEnd < totalMessages || effectiveMessageStart > 0,
            anchor: anchorNotice,
        });
        finalResult = applyHardCap(finalResult, finalCap);
    }
    return finalResult;
}

/**
 * Logique principale pour view_conversation_tree (version synchrone - pour compatibilité)
 */
function handleViewConversationTreeExecution(
    args: ViewConversationTreeArgs,
    conversationCache: Map<string, StoredConversation>
): CallToolResult {
    const { view_mode = 'chain', detail_level = 'skeleton', max_output_length = 300000, current_task_id } = args;
    let { truncate = 0 } = args;
    
    // Gestion intelligente de truncate selon detail_level si non spécifié explicitement
    // NOTE: truncate valeur LIGNES (pas caractères) - pour summary, 100 permet ~200 lignes/message
    if (truncate === 0) {
        switch (detail_level) {
            case 'skeleton':
                truncate = 20; // #901 Fix: 3→20 — 3 lines was unreadable
                break;
            case 'summary':
                truncate = 0; // #901 Fix: no truncation for summary — smart_truncation handles length
                break;
            case 'full':
                truncate = 0;
                break;
        }
    }
    let { task_id, workspace } = args;

    if (!task_id) {
        // Si le cache est vide, message explicite attendu par les tests
        if (conversationCache.size === 0) {
            throw new GenericError("Cache is empty and no task_id was provided. Cannot determine latest task.", GenericErrorCode.INVALID_ARGUMENT);
        }
        // Sélection automatique de la tâche la plus récente (tous workspaces si non fourni)
        const latestTask = findLatestTask(conversationCache, workspace);
        if (!latestTask) {
            if (workspace) {
                throw new GenericError(`No tasks found for workspace '${workspace}'. Please verify workspace path or provide a specific task_id.`, GenericErrorCode.INVALID_ARGUMENT);
            }
            throw new GenericError("No tasks found. Cannot determine latest task.", GenericErrorCode.INVALID_ARGUMENT);
        }
        task_id = latestTask.taskId;
    }

    const skeletons = Array.from(conversationCache.values());
    const skeletonMap = new Map(skeletons.map(s => [s.taskId, s]));

    const currentTaskId: string | null = current_task_id || null;

    const getTaskChain = (startTaskId: string): StoredConversation[] => {
        const chain: StoredConversation[] = [];
        let currentId: string | undefined = startTaskId;
        while (currentId) {
            const skeleton = skeletonMap.get(currentId);
            if (skeleton) {
                chain.unshift(skeleton);
                currentId = skeleton.parentTaskId;
            } else {
                break;
            }
        }
        return chain;
    };

    let tasksToDisplay: StoredConversation[] = [];
    let mainTask = skeletonMap.get(task_id);
    if (!mainTask) {
        throw new GenericError(`Task with ID '${task_id}' not found in cache.`, GenericErrorCode.INVALID_ARGUMENT);
    }

    // #5998 — comptes pris sur la sequence servie (avant pagination).
    mainTask = withServedCounts(mainTask);
    skeletonMap.set(task_id, mainTask);

    // #1244 Couche 2.6 — Pagination message-level (version synchrone)
    const totalMessages = (mainTask.sequence ?? []).length;
    const hasPagingArgs = typeof args.messageStart === 'number' || typeof args.messageEnd === 'number';
    let effectiveMessageStart = 0;
    let effectiveMessageEnd = totalMessages;
    let isPaged = false;
    // #5998 — l'ancre (horodatage) l'emporte sur messageStart/messageEnd.
    let anchorNotice: string | null = null;

    const anchorTimestamp = typeof args.messageTimestamp === 'string' ? args.messageTimestamp.trim() : '';
    if (anchorTimestamp) {
        const anchorWindow = resolveAnchorWindow(
            mainTask.sequence ?? [],
            anchorTimestamp,
            args.window,
            task_id,
            totalMessages,
        );
        if (!anchorWindow) {
            // #5998 — le chemin synchrone n'a pas de repli sur le store : il
            // echoue en nommant la cause.
            throw anchorAbsentError(anchorTimestamp, task_id, totalMessages);
        }
        effectiveMessageStart = anchorWindow.start;
        effectiveMessageEnd = anchorWindow.end;
        anchorNotice = anchorWindow.notice;
        isPaged = true;
    } else if (hasPagingArgs) {
        // #4002 — defence in depth: schema bounds messageStart/messageEnd, the runtime
        // guard rejects NaN/float/negative that the schema bypass could pass through.
        const startCheck2 = sanitizeInt('messageStart', args.messageStart, { min: 0, max: 1_000_000, fallback: 0 });
        if (!startCheck2.ok) {
            throw new GenericError(startCheck2.error, GenericErrorCode.INVALID_ARGUMENT, { field: 'messageStart' });
        }
        const endCheck2 = sanitizeInt('messageEnd', args.messageEnd, { min: 0, max: 1_000_000, fallback: totalMessages });
        if (!endCheck2.ok) {
            throw new GenericError(endCheck2.error, GenericErrorCode.INVALID_ARGUMENT, { field: 'messageEnd' });
        }
        effectiveMessageStart = Math.max(0, startCheck2.value);
        effectiveMessageEnd = Math.min(totalMessages, endCheck2.value);
        if (effectiveMessageStart > effectiveMessageEnd) {
            effectiveMessageStart = effectiveMessageEnd;
        }
        isPaged = effectiveMessageStart > 0 || effectiveMessageEnd < totalMessages;
    }

    if (isPaged) {
        const pagedMainTask: StoredConversation = {
            ...mainTask,
            sequence: (mainTask.sequence ?? []).slice(effectiveMessageStart, effectiveMessageEnd),
        };
        skeletonMap.set(task_id, pagedMainTask);
        mainTask = pagedMainTask;
    }

    switch (view_mode) {
        case 'single':
            tasksToDisplay.push(mainTask);
            break;
        case 'chain':
            tasksToDisplay = getTaskChain(task_id);
            break;
        case 'cluster':
            const chain = getTaskChain(task_id);
            if (chain.length > 0) {
                const directParentId = chain[chain.length - 1].parentTaskId;
                if (directParentId) {
                    const siblings = skeletons.filter(s => s.parentTaskId === directParentId);
                    const parentTask = skeletonMap.get(directParentId);
                    if(parentTask) tasksToDisplay.push(parentTask);
                    tasksToDisplay.push(...siblings);
                } else {
                     tasksToDisplay = chain;
                }
            } else {
                 tasksToDisplay.push(mainTask);
            }
            break;
    }

    // Version synchrone sans sauvegarde fichier
    // #1244 Couche 2.5 — Defaut inverse: smart_truncation ON sauf opt-out explicite (false)
    const useSmart = args.smart_truncation !== false;
    const result = useSmart
        ? handleSmartTruncation(tasksToDisplay, args, view_mode, detail_level, max_output_length, currentTaskId)
        : handleLegacyTruncation(tasksToDisplay, args, view_mode, detail_level, max_output_length, truncate, currentTaskId);

    // #1244 Couche 2.5 — Hard cap final
    // #3280 — meme limite effective que le chemin smart (cf. version async)
    const finalCap = useSmart
        ? getEffectiveSmartOutputLimit(args, detail_level, max_output_length)
        : max_output_length;
    let finalResult = applyHardCap(result, finalCap);

    // #1244 Couche 2.6 — Injecter messageRange metadata si pagination explicite
    // #3280 — l'injection PRECEDE le cap final (borne sur la sortie TOTALE)
    if (hasPagingArgs || anchorNotice) {
        finalResult = injectMessageRangeMetadata(finalResult, {
            start: effectiveMessageStart,
            end: effectiveMessageEnd,
            total: totalMessages,
            truncated: effectiveMessageEnd < totalMessages || effectiveMessageStart > 0,
            anchor: anchorNotice,
        });
        finalResult = applyHardCap(finalResult, finalCap);
    }
    return finalResult;
}

/**
 * Helper pour sauvegarder le résultat dans un fichier si output_file est spécifié
 */
async function saveToFileIfRequested(
    output_file: string | undefined,
    content: string
): Promise<{ saved: boolean; filePath?: string; error?: string }> {
    if (!output_file) {
        return { saved: false };
    }

    try {
        // Résoudre le chemin relatif par rapport au workspace
        const fullPath = path.resolve(process.cwd(), output_file);
        
        // Créer les répertoires parents si nécessaire
        await fs.mkdir(path.dirname(fullPath), { recursive: true });
        
        // Écrire le contenu formaté
        await fs.writeFile(fullPath, content, 'utf-8');
        
        return { saved: true, filePath: fullPath };
    } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        return { saved: false, error: errorMsg };
    }
}

/**
 * #2609 V4 — output_file : la réponse rend le chemin + un résumé, jamais
 * l'arbre entier. Le fichier existe précisément pour absorber le volume ;
 * le ré-inliner dans la réponse duplique la charge de contexte que
 * l'appelant vient d'explicitement déporter sur disque.
 */
function savedTreeSummaryText(filePath: string, treeOutput: string): string {
    const lines = treeOutput.split('\n');
    const header = lines[0] ?? '';
    return [
        `✅ Arbre sauvegardé dans: ${filePath}`,
        '',
        header,
        `Taille: ${treeOutput.length} chars, ${lines.length} lignes — le contenu complet est dans le fichier, pas dans cette réponse.`
    ].join('\n');
}

function saveErrorText(error: string, treeOutput: string): string {
    return [
        `❌ Erreur lors de la sauvegarde: ${error}`,
        '',
        `Le contenu (${treeOutput.length} chars) n'a pas été renvoyé inline — relancer sans output_file pour l'obtenir dans la réponse.`
    ].join('\n');
}

/**
 * Wrapper pour rendre handleLegacyTruncation asynchrone
 */
async function handleLegacyTruncationAsync(
    tasksToDisplay: StoredConversation[],
    args: ViewConversationTreeArgs,
    view_mode: string,
    detail_level: string,
    max_output_length: number,
    truncate: number,
    currentTaskId: string | null
): Promise<CallToolResult> {
    const result = handleLegacyTruncation(
        tasksToDisplay,
        args,
        view_mode,
        detail_level,
        max_output_length,
        truncate,
        currentTaskId
    );

    const contentItem = result.content[0];
    const treeOutput = (contentItem.type === 'text' ? contentItem.text : '') as string;
 
    // Sauvegarder dans un fichier si demandé
    const saveResult = await saveToFileIfRequested(args.output_file, treeOutput);

    if (saveResult.saved && saveResult.filePath) {
        return {
            content: [{
                type: 'text',
                text: savedTreeSummaryText(saveResult.filePath, treeOutput)
            }]
        };
    } else if (saveResult.error) {
        return {
            content: [{
                type: 'text',
                text: saveErrorText(saveResult.error, treeOutput)
            }]
        };
    }

    return result;
}

/**
 * 🔄 ALGORITHME LEGACY (comportement original préservé)
 */
function handleLegacyTruncation(
    tasksToDisplay: StoredConversation[],
    args: ViewConversationTreeArgs,
    view_mode: string,
    detail_level: string,
    max_output_length: number,
    truncate: number,
    currentTaskId: string | null
): CallToolResult {
    // Logique intelligente de troncature ORIGINALE
    // Utilisation du SizeCalculator du module smart-truncation pour cohérence
    const estimatedSize = tasksToDisplay.reduce((sum, task) => {
        let taskSize = 200; // En-tête de tâche
        for (const item of task.sequence ?? []) {
            if ('role' in item) {
                taskSize += item.content.length + 100; // Message + formatage
            } else {
                taskSize += 150; // Action + formatage
            }
        }
        return sum + taskSize;
    }, 0);
    
    const formatTask = createFormatTaskFunction(detail_level, truncate, currentTaskId);
    
    // Logique intelligente de troncature basée sur detail_level (ORIGINALE)
    if (detail_level !== 'full' && truncate === 0 && estimatedSize > max_output_length) {
        // Pour skeleton/summary seulement : forcer une troncature intelligente si la sortie est trop grande
        const totalMessages = tasksToDisplay.reduce((count, task) =>
            count + (task.sequence ?? []).filter(item => 'role' in item).length, 0);
        truncate = Math.max(2, Math.floor(max_output_length / (estimatedSize / Math.max(1, totalMessages * 20))));
    }
    // Mode full : JAMAIS de troncature automatique, respecter strictement la demande de l'utilisateur
    // truncate reste à sa valeur initiale (0 par défaut ou valeur explicite de l'utilisateur)
    
    let formattedOutput = `Conversation Tree (Mode: ${view_mode}, Detail: ${detail_level})\n======================================\n`;
    if (estimatedSize > max_output_length && truncate > 0) {
        formattedOutput += `⚠️  Sortie estimée: ${Math.round(estimatedSize/1000)}k chars, limite: ${Math.round(max_output_length/1000)}k chars, troncature: ${truncate} lignes\n\n`;
    }
    tasksToDisplay.forEach((task, index) => {
        const indent = '  '.repeat(index);
        formattedOutput += formatTask(task, indent);
    });

    return { content: [{ type: 'text', text: formattedOutput }] };
}

/**
 * Wrapper pour rendre handleSmartTruncation asynchrone
 */
async function handleSmartTruncationAsync(
    tasksToDisplay: StoredConversation[],
    args: ViewConversationTreeArgs,
    view_mode: string,
    detail_level: string,
    max_output_length: number,
    currentTaskId: string | null
): Promise<CallToolResult> {
    const result = handleSmartTruncation(
        tasksToDisplay,
        args,
        view_mode,
        detail_level,
        max_output_length,
        currentTaskId
    );

    const contentItem = result.content[0];
    const treeOutput = (contentItem.type === 'text' ? contentItem.text : '') as string;
 
    // Sauvegarder dans un fichier si demandé
    const saveResult = await saveToFileIfRequested(args.output_file, treeOutput);

    if (saveResult.saved && saveResult.filePath) {
        return {
            content: [{
                type: 'text',
                text: savedTreeSummaryText(saveResult.filePath, treeOutput)
            }]
        };
    } else if (saveResult.error) {
        return {
            content: [{
                type: 'text',
                text: saveErrorText(saveResult.error, treeOutput)
            }]
        };
    }

    return result;
}

/**
 * FIX P0-1d: Limites de troncature adaptées au detail_level
 * Quand smart_truncation est activé, ces limites garantissent que
 * le moteur de troncature se déclenche effectivement au lieu de
 * laisser passer tout à 300K (bug "0% compression")
 */
function getSmartTruncationLimit(detail_level: string): number {
    switch (detail_level) {
        case 'skeleton': return 15000;   // ~3-4 pages de squelette
        case 'summary':  return 50000;   // ~12 pages de résumé
        case 'full':     return 150000;  // ~35 pages de détail
        default:         return 50000;
    }
}

/**
 * #3280 — Limite EFFECTIVE du chemin smart : celle que le moteur budgete
 * ET celle que le hard cap final applique. Avant ce fix, le moteur visait
 * 50k (summary) mais le filet de securite appliquait max_output_length
 * (300k par defaut) : l'overhead de rendu (header par message, prefixe
 * `    | ` par ligne, Params JSON pretty-printes) passait entre les deux —
 * 216k rendus pour 50k annonces sur une session de 12,7 Mo / 1125 messages.
 *
 * Extraite en helper pour que moteur et filet ne puissent plus diverger.
 */
function getEffectiveSmartOutputLimit(
    args: ViewConversationTreeArgs,
    detail_level: string,
    max_output_length: number
): number {
    const wasExplicitlySet = args.smart_truncation_config?.maxOutputLength !== undefined;
    return wasExplicitlySet
        ? max_output_length
        : Math.min(max_output_length, getSmartTruncationLimit(detail_level));
}

/**
 * #3280 — Regex de la ligne d'annonce de compression emise par
 * SmartOutputFormatter.formatTruncatedOutput. Servie pour la reecrire
 * avec la taille REELLE rendue apres cap total.
 */
const COMPRESSION_ANNOUNCEMENT_RE = /🎯 Compression intelligente: ([\d.]+)% \(\d+k → \d+k chars\)/;

/**
 * ✨ NOUVEL ALGORITHME DE TRONCATURE INTELLIGENTE
 */
function handleSmartTruncation(
    tasksToDisplay: StoredConversation[],
    args: ViewConversationTreeArgs,
    view_mode: string,
    detail_level: string,
    max_output_length: number,
    currentTaskId: string | null
): CallToolResult {
    try {
        // FIX P0-1d: Utiliser des limites adaptées au detail_level quand smart_truncation est activé
        // Le default de 300K est trop haut - les conversations ne l'atteignent jamais,
        // donc excessSize = 0 et aucune troncature ne se déclenche (bug "0% compression")
        // #3280: extrait en helper — la MEME limite est appliquée par le cap total final.
        const effectiveMaxOutput = getEffectiveSmartOutputLimit(args, detail_level, max_output_length);

        // Configuration avec overrides utilisateur
        const smartConfig = {
            ...DEFAULT_SMART_TRUNCATION_CONFIG,
            maxOutputLength: effectiveMaxOutput,
            ...args.smart_truncation_config
        };
        
        // Application de l'algorithme intelligent
        const engine = new SmartTruncationEngine(smartConfig);
        const truncationResult = engine.apply(tasksToDisplay);
        
        // Application des plans de troncature
        const truncatedTasks = ContentTruncator.applyTruncationPlans(
            tasksToDisplay,
            truncationResult.taskPlans
        );
        
        // Formatage de la sortie avec informations intelligentes
        let formattedOutput = SmartOutputFormatter.formatTruncatedOutput(
            truncatedTasks,
            truncationResult.taskPlans,
            view_mode,
            detail_level
        );
        
        // Formatage des tâches (réutilise la fonction existante)
        const formatTask = createFormatTaskFunction(detail_level, 0, currentTaskId); // Troncature géré par smart system
        truncatedTasks.forEach((task, index) => {
            const indent = '  '.repeat(index);
            formattedOutput += formatTask(task, indent);
        });
        
        // Diagnostic en debug si demandé
        if (truncationResult.diagnostics.length > 0) {
            formattedOutput += '\n' + '='.repeat(50) + '\n';
            formattedOutput += '🔍 Smart Truncation Diagnostics:\n';
            truncationResult.diagnostics.forEach(diag => {
                formattedOutput += `  • ${diag}\n`;
            });
        }

        // #3280 — Plafond dur sur la taille TOTALE du rendu (contenu compressé +
        // en-têtes par message + préfixes de ligne + Params + métadonnées).
        // Le moteur ne borne que le contenu ESTIMÉ des éléments ; l'overhead de
        // rendu échappait à la borne (216k réels pour 50k annoncés sur session
        // 12,7 Mo / 1125 messages). hardCapString préserve les 2000 premiers
        // chars (header + débuts de conversation) et la fin.
        if (formattedOutput.length > effectiveMaxOutput) {
            formattedOutput = ContentTruncator.hardCapString(formattedOutput, effectiveMaxOutput, { headerKeepChars: 2000 });
        }

        // #3280 — Le header annonce la taille RÉELLE rendue, pas celle de la
        // portion compressée. L'annonce d'origine chiffrait le plan du moteur
        // (A → B estimés) ; B est remplacé par la mesure post-cap.
        if (COMPRESSION_ANNOUNCEMENT_RE.test(formattedOutput)) {
            const realRendered = formattedOutput.length;
            const originalEstimate = truncationResult.metrics.originalTotalSize;
            const realRatio = originalEstimate > 0
                ? Math.max(0, (originalEstimate - realRendered) / originalEstimate * 100).toFixed(1)
                : '0.0';
            formattedOutput = formattedOutput.replace(
                COMPRESSION_ANNOUNCEMENT_RE,
                `🎯 Compression intelligente: ${realRatio}% (${Math.round(originalEstimate / 1000)}k → ${Math.round(realRendered / 1000)}k chars rendus)`
            );
            // La réécriture peut décaler la longueur de quelques chars : rogner le surplus
            if (formattedOutput.length > effectiveMaxOutput) {
                formattedOutput = formattedOutput.substring(0, effectiveMaxOutput);
            }
        }

        return { content: [{ type: 'text', text: formattedOutput }] };
        
    } catch (error) {
        // Fallback automatique vers l'algorithme legacy en cas d'erreur
        console.warn('SmartTruncation failed, falling back to legacy algorithm:', error);
        const fallbackArgs = { ...args, smart_truncation: false };
        return handleViewConversationTreeExecution(fallbackArgs, new Map(tasksToDisplay.map(t => [t.taskId, t])));
    }
}

/**
 * Factory pour créer la fonction formatTask (extraction pour réutilisation)
 */
function createFormatTaskFunction(detail_level: string, truncate: number, currentTaskId: string | null): (skeleton: StoredConversation, indent: string) => string {
    return (skeleton: StoredConversation, indent: string): string => {
        // 🎯 Marquer la tâche actuelle - Comparer les 8 premiers caractères (UUIDs courts)
        const nodeShortId = (skeleton.taskId || '').substring(0, 8);
        const currentShortId = (currentTaskId || '').substring(0, 8);
        const currentMarker = (nodeShortId === currentShortId && currentShortId) ? ' (TÂCHE ACTUELLE)' : '';
        
        let output = `${indent}▶️ Task: ${skeleton.metadata.title || skeleton.taskId} (ID: ${skeleton.taskId})${currentMarker}\n`;
        output += `${indent}  Parent: ${skeleton.parentTaskId || 'None'}\n`;
        // #5998 — deux totaux cohabitaient sans le dire : ici les MESSAGES, dans
        // l'en-tete `messageRange` les ENTREES rendues (messages + actions).
        output += `${indent}  Messages: ${skeleton.metadata.messageCount} (+${skeleton.metadata.actionCount ?? 0} actions d'outil dans la séquence${partialSequenceNote(skeleton)})\n`;
        
        // #2609 V4 — squelette essentiel : un message au contenu vide ne porte
        // aucun signal. Rendre un marqueur `[role]:` vide noie le squelette
        // (milliers de marqueurs vides mesurés en baseline Epic #2609) et
        // consomme le budget de sortie. L'omission est comptée puis annoncée
        // en une ligne après la séquence.
        let emptyMessagesSkipped = 0;
        (skeleton.sequence ?? []).forEach(item => {
            if ('role' in item) { // Message user/assistant
                // #1271: Guard against null/undefined content
                const content = item.content ?? '';
                const role = item.role === 'user' ? '👤 User' : '🤖 Assistant';

                // #2609 V4 — skip compté, annoncé par la note d'omission finale
                if (content.trim().length === 0) {
                    emptyMessagesSkipped++;
                    return;
                }

                // #901: skeleton shows first 300 chars (was 50 — unusable)
                // #902: respect truncate parameter in skeleton mode
                if (detail_level === 'skeleton') {
                    if (truncate === 0) {
                        // truncate=0: show full message (single line format)
                        const summary = content.replace(/\n/g, ' ');
                        output += `${indent}  [${role}]: ${summary}\n`;
                    } else if (truncate > 0) {
                        // truncate>0: apply truncateMessage then format as single line
                        const truncated = truncateMessage(content, truncate);
                        const summary = truncated.replace(/\n/g, ' ');
                        output += `${indent}  [${role}]: ${summary}\n`;
                    } else {
                        // Fallback: show first 300 chars (legacy behavior)
                        // #2609 V4 — coupe alignée sur frontière de mot
                        const raw = content.substring(0, 300);
                        const lastSpace = raw.lastIndexOf(' ');
                        const clipped = lastSpace > 240 ? raw.substring(0, lastSpace) : raw;
                        const summary = clipped.replace(/\n/g, ' ');
                        const ellipsis = content.length > 300 ? '...' : '';
                        output += `${indent}  [${role}]: ${summary}${ellipsis}\n`;
                    }
                } else {
                    // Summary/Full : comportement original
                    const message = truncateMessage(content, truncate);
                    const messageLines = message.split('\n').map(l => `${indent}    | ${l}`).join('\n');
                    output += `${indent}  [${role}]:\n${messageLines}\n`;
                }
            } else { // Action - format selon detail_level
                const icon = item.type === 'command' ? '⚙️' : '🛠️';
                const timestamp = item.timestamp ? new Date(item.timestamp).toLocaleTimeString('fr-FR') : '';

                switch (detail_level) {
                    case 'skeleton':
                        // Métadonnées seulement : nom + statut + timestamp
                        output += `${indent}  [${icon} ${item.name}] → ${item.status}${timestamp ? ` (${timestamp})` : ''}\n`;
                        break;
                    case 'summary':
                        // Paramètres tronqués inclus
                        output += `${indent}  [${icon} ${item.name}] → ${item.status}${timestamp ? ` (${timestamp})` : ''}\n`;
                        if (item.parameters && Object.keys(item.parameters).length > 0) {
                            const paramStr = JSON.stringify(item.parameters, null, 2);
                            const truncatedParams = truncateMessage(paramStr, 15); // #901: 5→15 lines
                            output += `${indent}    Params: ${truncatedParams}\n`;
                        }
                        break;
                    case 'full':
                        // Paramètres complets (ActionMetadata n'a pas de propriété result)
                        output += `${indent}  [${icon} ${item.name}] → ${item.status}${timestamp ? ` (${timestamp})` : ''}\n`;
                        if (item.parameters && Object.keys(item.parameters).length > 0) {
                            const paramStr = JSON.stringify(item.parameters, null, 2);
                            output += `${indent}    Params: ${paramStr}\n`;
                        }
                        if (item.content_size !== undefined) {
                            output += `${indent}    Content Size: ${item.content_size} chars\n`;
                        }
                        if (item.line_count !== undefined) {
                            output += `${indent}    Line Count: ${item.line_count}\n`;
                        }
                        break;
                }
            }
        });
        // #2609 V4 — note d'omission : une ligne résume les marqueurs vides sautés
        if (emptyMessagesSkipped > 0) {
            output += `${indent}  [... ${emptyMessagesSkipped} message(s) vide(s) omis(s) ...]\n`;
        }
        return output;
    };
}

/**
 * Objet outil pour view_conversation_tree
 */
export const viewConversationTree = {
    name: 'view_conversation_tree',
    description: 'Fournit une vue arborescente et condensée des conversations pour une analyse rapide.',
    inputSchema: {
        type: 'object',
        properties: {
            task_id: { type: 'string', description: 'L\'ID de la tâche de départ. Si non fourni, workspace devient obligatoire.' },
            workspace: { type: 'string', description: 'Chemin du workspace pour trouver la tâche la plus récente. Obligatoire si task_id non fourni.' },
            current_task_id: { type: 'string', description: 'ID de la tâche en cours d\'exécution pour marquage explicite comme "(TÂCHE ACTUELLE)". Si omis, aucune tâche ne sera marquée.' },
            view_mode: { type: 'string', enum: ['single', 'chain', 'cluster'], default: 'chain', description: 'Le mode d\'affichage.' },
            detail_level: { type: 'string', enum: ['skeleton', 'summary', 'full'], default: 'skeleton', description: 'Niveau de détail: skeleton (métadonnées seulement), summary (résumé), full (complet).' },
            truncate: { type: 'number', default: 0, description: 'Nombre de lignes à conserver au début et à la fin de chaque message. 0 pour vue complète (défaut intelligent).' },
            max_output_length: { type: 'number', default: 300000, description: 'Limite maximale de caractères en sortie. Au-delà, force la troncature. (AUGMENTÉ: 300K vs 150K)' },
            smart_truncation: { type: 'boolean', default: true, description: '#1244 Couche 2.5 — Algorithme de troncature intelligente avec gradient (gradient temporel + priorisation par type, preserve debut/fin de conversation). Active PAR DEFAUT (defaut inverse depuis #1244). Passer false uniquement pour debug ou comparaison avec le legacy path. Un hard cap final est applique en sortie pour garantir le respect de la limite effective (max_output_length ou plafond par detail_level : 15k skeleton / 50k summary / 150k full) sur la taille TOTALE rendue, en-tetes et metadonnees inclus (#3280).' },
            smart_truncation_config: {
                type: 'object',
                description: '⚙️ Configuration avancée pour la troncature intelligente (NOUVEAU)',
                properties: {
                    gradientStrength: { type: 'number', description: 'Force du gradient exponentiel (défaut: 2.0)' },
                    minPreservationRate: { type: 'number', description: 'Taux minimum de préservation pour les extrêmes (défaut: 0.9)' },
                    maxTruncationRate: { type: 'number', description: 'Taux maximum de troncature pour le centre (défaut: 0.7)' }
                }
            },
            output_file: { type: 'string', description: 'Chemin optionnel pour sauvegarder l\'arbre dans un fichier markdown' },
            messageStart: { type: 'number', description: '#1244 Couche 2.6 — Index 0-based du premier message a inclure dans la vue (inclusif). Permet la pagination message-level pour les longues conversations. Defaut: 0 (debut).' },
            messageEnd: { type: 'number', description: '#1244 Couche 2.6 — Index 0-based du dernier message a inclure (exclusif). Combiner avec messageStart pour fenetrer la conversation. Si > total, est clampe a total. Defaut: jusqu\'a la fin.' },
            messageTimestamp: { type: 'string', description: '#5998 — ANCRE par horodatage ISO 8601 du message a afficher. C\'est le pointeur que publie roosync_search (drill_down.messageTimestamp) : l\'horodatage est la seule identite que la recherche et la vue partagent. L\'ancre l\'emporte sur messageStart/messageEnd.' },
            window: { type: 'number', description: '#5998 — demi-fenetre rendue autour de l\'ancre (defaut 3, maxi 50).' }
        },
    },
    handler: async (args: any, conversationCache: Map<string, StoredConversation>): Promise<CallToolResult> => {
        return handleViewConversationTreeExecutionAsync(args, conversationCache);
    }
};
