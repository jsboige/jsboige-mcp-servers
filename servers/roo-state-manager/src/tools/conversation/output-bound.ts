/**
 * roo-extensions #5342 — one size limit for the answers of `conversation_browser`.
 *
 * `view` has always honoured `max_output_length`. `summarize` and `tree` ignored it:
 * a `trace` of a real session of 2,719 messages came back as 2,537,272 characters in
 * one answer. They now read the same published parameter, with the same default.
 *
 * What goes over the limit is cut between two units (a message, a task), never inside
 * the text of one, and the answer says at its top what it holds and how to get the rest.
 */

/** Default of `view` (`max_output_length`), shared by `summarize` and `tree`. */
export const DEFAULT_MAX_OUTPUT_LENGTH = 300_000;

/**
 * Below this, the parts that are always served no longer fit (the notice, one task of a
 * JSON tree, the statistics of a JSON cluster): a smaller value is raised to it.
 */
export const MIN_MAX_OUTPUT_LENGTH = 4_000;

/** The limit to apply: the default when absent or not a positive number, never under the floor. */
export function resolveMaxOutputLength(requested?: number): number {
    if (typeof requested !== 'number' || !Number.isFinite(requested) || requested <= 0) {
        return DEFAULT_MAX_OUTPUT_LENGTH;
    }
    return Math.max(MIN_MAX_OUTPUT_LENGTH, Math.floor(requested));
}

/**
 * The largest `k` in `[0, count]` whose rendering holds in `budget` characters, and that
 * rendering. `render(k)` must grow with `k`. `k = 0` (empty text) = the first unit alone
 * is already over the budget.
 */
export async function largestFit(
    count: number,
    budget: number,
    render: (k: number) => string | Promise<string>
): Promise<{ k: number; text: string }> {
    let low = 0;
    let high = count;
    let best = { k: 0, text: '' };
    while (low < high) {
        const k = Math.ceil((low + high) / 2);
        const text = await render(k);
        if (text.length <= budget) {
            low = k;
            best = { k, text };
        } else {
            high = k - 1;
        }
    }
    return best;
}
