/**
 * Identifiers of the parts of a long conversation (roo-extensions#6058).
 *
 * The indexer stores a conversation longer than `MAX_MESSAGES_PER_TASK` (10,000) in
 * parts (#2825): the first keeps the conversation's identifier, the next ones are
 * `<conversation>#unit-2`, `#unit-3`… These identifiers exist in the vector index only:
 * the PostgreSQL store, the conversation cache and `conversation_browser` know the
 * conversation. Whatever leaves the index goes through `conversationIdOf`.
 */
const PART_SUFFIX = /#unit-\d+$/;

/**
 * Parts covered when a search is scoped to one conversation: 64 × 10,000 messages.
 * A conversation of 46,099 messages had 4 parts in the index on 01/01/2027.
 */
export const MAX_CONVERSATION_PARTS = 64;

/** The conversation an index identifier belongs to (unchanged when it is not a part). */
export function conversationIdOf(taskId: string): string {
    return taskId.replace(PART_SUFFIX, '');
}

/** Every index identifier a conversation may have; a part's identifier stands for itself. */
export function indexIdsOf(conversationId: string): string[] {
    if (PART_SUFFIX.test(conversationId)) return [conversationId];
    const ids = [conversationId];
    for (let part = 2; part <= MAX_CONVERSATION_PARTS; part++) {
        ids.push(`${conversationId}#unit-${part}`);
    }
    return ids;
}
