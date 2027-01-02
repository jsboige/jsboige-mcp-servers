/**
 * rx#6123 — the copy of a conversation kept in memory, against its source.
 *
 * `view` keeps the conversation it read in the shared cache and serves the next
 * call from it. A session that is still being written grows behind that copy:
 * the reader got the state of the FIRST read for as long as the host lived, and
 * nothing said so. Here the copy is compared with its source before it is
 * served, and read again only when the source holds more:
 *   - a local Claude session: the size of its transcript, which the read keeps
 *     in `metadata.totalSize` (one `stat`);
 *   - a session of the unified store: its `msg_count` (one primary-key read).
 * Everything else (Roo/Zoo tasks, legacy whole-project ids, a source that
 * cannot be read) keeps the copy.
 */
import { promises as fs } from 'fs';
import * as path from 'path';
import type { StoredConversation } from '../../services/unified-store/types.js';

/**
 * The store is asked on every view of one of its sessions: a store that does not
 * answer must not turn a 5 ms answer into its 15 s connection timeout.
 */
export const STORE_PROBE_BUDGET_MS = 3_000;

export interface CachedCopy {
    /** The conversation to serve: the copy, or the read that replaced it. */
    task: StoredConversation;
    /** What the reader must know about that copy; null when there is nothing to say. */
    notice: string | null;
}

/** The local transcript of a per-session Claude id, or null. */
async function localTranscript(taskId: string): Promise<{ projectPath: string; size: number } | null> {
    if (!taskId.startsWith('claude-')) return null;
    const suffix = taskId.substring('claude-'.length);
    const { ClaudeStorageDetector } = await import('../../utils/claude-storage-detector.js');
    for (const { projectPath } of await ClaudeStorageDetector.detectStorageLocations()) {
        const project = path.basename(projectPath);
        if (!suffix.startsWith(`${project}--`)) continue;
        const file = path.join(projectPath, `${suffix.substring(project.length + 2)}.jsonl`);
        const stats = await fs.stat(file).catch(() => null);
        if (stats?.isFile()) return { projectPath, size: stats.size };
    }
    return null;
}

/** One line: the conversation was read again, and what it changes for a reader who pages. */
function rereadNotice(before: StoredConversation, after: StoredConversation): string {
    const head = 'ℹ️ Conversation relue : elle a grandi depuis la lecture précédente';
    // A long transcript is served as its head and its last part, both of a fixed size:
    // the number of entries says nothing of its growth (it can even go down), the bytes do.
    // That last part moves when the file grows, and so do the positions inside it.
    return after.metadata?.partialRead === true
        ? `${head} (${before.metadata.totalSize} → ${after.metadata.totalSize} octets). Les positions de la partie finale ont glissé : pour reprendre à un message précis, passer son horodatage (messageTimestamp).`
        : `${head} (${(before.sequence ?? []).length} → ${(after.sequence ?? []).length} entrées).`;
}

async function refreshFromStore(
    copy: StoredConversation,
    cache: Map<string, StoredConversation>
): Promise<CachedCopy> {
    const { loadPgConversationBody, loadPgConversationMessageCount } =
        await import('../../services/unified-store/conversation-list-store.js');
    const source = `ℹ️ Source: unified store (PG, machine ${copy.metadata.machineId ?? 'unknown'}).`;

    let timer: NodeJS.Timeout | undefined;
    const stored = await Promise.race([
        loadPgConversationMessageCount(copy.taskId),
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), STORE_PROBE_BUDGET_MS); }),
    ]).finally(() => clearTimeout(timer));

    if (stored === null) {
        return { task: copy, notice: `${source} Le store n'a pas répondu : ce texte est la copie d'une lecture antérieure, il peut être en retard.` };
    }
    if (stored <= copy.metadata.messageCount) return { task: copy, notice: source };
    const fresh = await loadPgConversationBody(copy.taskId);
    if (!fresh) return { task: copy, notice: source };
    cache.set(copy.taskId, fresh);
    return { task: fresh, notice: `${source}\n${rereadNotice(copy, fresh)}` };
}

async function refreshFromTranscript(
    copy: StoredConversation,
    cache: Map<string, StoredConversation>
): Promise<CachedCopy> {
    const transcript = await localTranscript(copy.taskId);
    if (!transcript || transcript.size === copy.metadata.totalSize) return { task: copy, notice: null };

    const { ClaudeStorageDetector } = await import('../../utils/claude-storage-detector.js');
    const read = await ClaudeStorageDetector.analyzeConversation(copy.taskId, transcript.projectPath);
    if (!read || (read.sequence ?? []).length === 0) return { task: copy, notice: null };
    const { announceStoredMessageCount } = await import('../../services/unified-store/conversation-list-store.js');
    // The same source markers as the first read of `view` (#1244 Couche 2.7).
    const fresh = await announceStoredMessageCount({
        ...read,
        metadata: { ...read.metadata, source: 'claude-code', dataSource: 'claude' } as StoredConversation['metadata'],
    });
    cache.set(copy.taskId, fresh);
    return { task: fresh, notice: rereadNotice(copy, fresh) };
}

/**
 * The copy to serve for `copy.taskId`, read again when its source holds more.
 * Never throws: a source that cannot be read leaves the copy as it is.
 */
export async function refreshCachedCopy(
    copy: StoredConversation,
    cache: Map<string, StoredConversation>
): Promise<CachedCopy> {
    if ((copy.sequence ?? []).length === 0) return { task: copy, notice: null };
    try {
        const { PG_DATA_SOURCE } = await import('../../services/unified-store/conversation-list-store.js');
        return copy.metadata?.dataSource === PG_DATA_SOURCE
            ? await refreshFromStore(copy, cache)
            : await refreshFromTranscript(copy, cache);
    } catch (error) {
        console.warn(`[view] the source of ${copy.taskId} could not be compared with its copy:`, error instanceof Error ? error.message : error);
        return { task: copy, notice: null };
    }
}
