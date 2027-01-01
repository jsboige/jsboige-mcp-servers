/**
 * Outil MCP : search_tasks_by_content
 * Recherche sémantique de tâches avec Qdrant
 */

import { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { toUnifiedTask } from '../../types/unified-task.js';
import { getQdrantClient } from '../../services/qdrant.js';
import { getEmbeddingQueryClient, getEmbeddingModel } from '../../services/openai.js';
import { handleSearchTasksSemanticFallback, SearchFallbackArgs } from './search-fallback.tool.js';
import { getHostIdentifier, splitChunkId } from '../../services/task-indexer/ChunkExtractor.js';
import { resetEmbeddingCircuitBreaker as resetWriteCircuitBreaker } from '../../services/task-indexer/VectorIndexer.js';
import { parseFilterDate, isWithinDateRange } from '../../utils/date-filters.js';
import { classifySearchError, formatClassifiedError, qdrantServerReason } from './search-error-classifier.js';
import { resolveSearchClientTimeoutMs } from './search-client-timeout.js';
import type { StoredConversation } from '../../services/unified-store/types.js';
import { announceStoredMessageCount } from '../../services/unified-store/conversation-list-store.js';
import { conversationIdOf, indexIdsOf } from '../../utils/conversation-part-id.js';

// #1232: Circuit breaker for embedding API failures
// When the embedding API returns 502/503, skip semantic search and go directly to text fallback
// for EMBEDDING_CIRCUIT_BREAKER_TTL_MS (default 5 minutes) to avoid repeated timeouts.
let lastEmbeddingFailureTime = 0;
const EMBEDDING_CIRCUIT_BREAKER_TTL_MS = parseInt(process.env.EMBEDDING_CIRCUIT_BREAKER_TTL_MS || '300000');

// #4880: the semantic SEARCH path has TWO remote components — the embedding API
// and Qdrant. The breaker used to arm the EMBEDDING breaker on ANY 5xx/timeout,
// including a Qdrant one: a stalled vector store then made every semantic query
// return `embedding_circuit_breaker_active` for the whole TTL — the wrong
// component named, the operator sent to the wrong backend. Per-component arming
// keeps the load shedding (the server is stalling for minutes and repeated 30 s
// searches make it worse) while naming Qdrant when Qdrant is what failed.
let lastQdrantFailureTime = 0;
const QDRANT_SEARCH_CIRCUIT_BREAKER_TTL_MS = parseInt(process.env.QDRANT_SEARCH_CIRCUIT_BREAKER_TTL_MS || '300000');

/**
 * #4880: kill switch. `SEARCH_BREAKER_PER_COMPONENT=0` restores the pre-#4880
 * behaviour exactly (any 5xx/timeout arms the embedding breaker; the Qdrant
 * breaker is neither armed nor consulted). The fix is the DEFAULT; the env var
 * only turns it off. Read at use time so a runtime toggle (and a test) works.
 */
function isPerComponentBreakerEnabled(): boolean {
    return process.env.SEARCH_BREAKER_PER_COMPONENT !== '0';
}

// #1496: Fallback observability — reason codes when semantic degrades to text
type FallbackReason =
    | 'embedding_circuit_breaker_active'
    | 'qdrant_circuit_breaker_active'
    | 'embedding_api_error'
    | 'embedding_timeout'
    | 'qdrant_api_error'
    | 'qdrant_timeout';

/**
 * #4880: which breaker short-circuited a semantic search, and how long it stays
 * open. Carried into the fallback payload so a caller can back off knowingly
 * instead of retrying blind.
 */
interface CircuitBreakerNotice {
    component: 'embedding' | 'qdrant';
    remainingMs: number;
}

/**
 * #5823: closes every degraded banner. Text mode matches titles and first
 * instructions, not message content, so a semantic-style query that degrades
 * comes back empty or off-topic; the caller must not read that page as absence
 * (4 MISS of roo-extensions#5564 were read exactly that way).
 */
export const TEXT_FALLBACK_NOT_ABSENCE =
    ' Text mode matches titles and first instructions only: 0 results or off-topic hits below are NOT evidence of absence. ' +
    'To search message content now, use conversation_browser or Grep.';

/**
 * #1496: Inject fallback metadata into a CallToolResult's JSON payload.
 * When semantic search falls back to text, agents need to know so they don't
 * treat text results as semantic (cf #1407, #1451 — regressions masked for days).
 */
/**
 * Enrich the structured fallback payload with the #1496 metadata. The payload is
 * not always the FIRST block: a readable warning can precede it (#4287), and
 * rewriting the whole content would erase that warning — so the JSON block is
 * located by parsing and replaced in place, the other blocks are preserved.
 */
function injectFallbackMeta(
    result: CallToolResult,
    reason: FallbackReason,
    circuit?: CircuitBreakerNotice
): CallToolResult {
    const content = [...(result.content ?? [])];
    const payloadIndex = content.findIndex(item => {
        if (!('text' in item) || typeof item.text !== 'string') return false;
        try { JSON.parse(item.text); return true; } catch { return false; }
    });
    if (payloadIndex < 0) return result;
    try {
        const block = content[payloadIndex] as { type: 'text'; text: string };
        const enriched = {
            ...JSON.parse(block.text),
            semantic_degraded: true,
            fallback_used: true,
            fallback_reason: reason,
            original_search_mode: 'semantic',
            actual_search_mode: 'text',
            // #4880: only a breaker short-circuit carries the circuit fields; the
            // existing fields above are unchanged (the #1496 contract).
            ...(circuit ? {
                circuit_open: true,
                circuit_component: circuit.component,
                circuit_remaining_ms: circuit.remainingMs,
            } : {}),
        };
        content[payloadIndex] = { type: 'text' as const, text: JSON.stringify(enriched, null, 2) };
        return { ...result, content };
    } catch {
        return result;
    }
}

export const INFRASTRUCTURE_ERROR_MODES = new Set([
    // #4438 item 1: an embedder 404 (wrong path/model) is an infrastructure
    // failure of the embeddings stage — it must keep the degraded banner, not
    // fall to `unknown` (which asserts NO known backend outage).
    'embedding_unreachable', 'embedding_timeout', 'embedding_endpoint_not_found', 'qdrant_unreachable',
    'qdrant_client_failure', 'qdrant_proxy_drop', 'qdrant_backend_slow',
    'qdrant_collection_missing', 'auth_failed', 'resource_exhausted',
]);

/**
 * The classified failure mode a strict-mode semantic error carries on its first
 * line (`formatClassifiedError`). `unknown` is the classifier's catch-all and
 * means the failure is NOT attributable to a known backend outage.
 */
export function extractSemanticErrorMode(result: CallToolResult): string | null {
    for (const item of result.content ?? []) {
        if (!('text' in item) || typeof item.text !== 'string') continue;
        const match = /^Semantic search failed: (\w+)$/m.exec(item.text);
        if (match) return match[1];
    }
    return null;
}

export function isClassifiedInfrastructureError(result: CallToolResult): boolean {
    const mode = extractSemanticErrorMode(result);
    return mode !== null && INFRASTRUCTURE_ERROR_MODES.has(mode);
}

// #249/#2167: Retry configuration for transient failures
// #2167: Bumped default retry count from 1→2 (3 total attempts) for embedding reliability
const SEMANTIC_RETRY_COUNT = parseInt(process.env.SEMANTIC_RETRY_COUNT || '2');
const SEMANTIC_RETRY_BACKOFF_MS = parseInt(process.env.SEMANTIC_RETRY_BACKOFF_MS || '2000');


/**
 * #1394 : enrichissement `conversation_stats` d'un groupe de résultats depuis
 * la projection UnifiedTask du squelette en cache. Sémantique legacy
 * conservée à l'identique : `messageCount || 0`, repli `lastActivity ||
 * createdAt` — assertée par le test A/B
 * `search/__tests__/search-semantic-unified-stats.test.ts`.
 */
export function buildConversationStats(cached: StoredConversation): {
    total_messages: number;
    workspace: string | undefined;
    last_activity: string | undefined;
} {
    const task = toUnifiedTask(cached);
    return {
        total_messages: task.messageCount || 0,
        workspace: task.workspace,
        last_activity: task.lastActivity || task.createdAt,
    };
}

/**
 * #2167: Query embedding cache — avoids re-embedding identical queries within TTL.
 * LRU with TTL 1h. Capped at 100 entries to bound memory.
 */
const queryEmbeddingCache = new Map<string, { embedding: number[]; expiresAt: number }>();
const QUERY_EMBEDDING_CACHE_TTL_MS = parseInt(process.env.QUERY_EMBEDDING_CACHE_TTL_MS || '3600000'); // 1h
const QUERY_EMBEDDING_CACHE_MAX = 100;

// #3043 (SDDD #2766): diversify-by-task to prevent one task from monopolizing
// the top-K. DIVERSIFY_OVERFETCH widens the Qdrant window so grouping can find
// additional tasks even when a single task produces many high-score chunks.
// DIVERSIFY_MAX_CHUNKS_PER_TASK caps the chunk array per grouped task so that
// no task hogs the result budget. Both constants are conservative defaults:
// max_results * 3 with a 2-chunk/task cap means a request for 10 results can
// surface up to 15 unique tasks (capped at max_results returned).
const DIVERSIFY_OVERFETCH = 3;
const DIVERSIFY_MAX_CHUNKS_PER_TASK = 2;

// #2609 q4 (cross-conversation synthesis): a chunk whose ENTIRE content is a
// sub-sentence fragment (" est close.", "it sous decide ?") can match query
// tokens strongly yet never satisfy rubric (a) — a coherent passage. It is
// de-ranked, not removed: for an exact-lookup query a short chunk can still be
// the right answer, and with nothing better above it the penalty does not hide
// it (same degradé-pas-supprimé contract as the codebase malus family).
//
// #2609 V3 (28/10) — the penalty stopped being a CONSTANT. Measured 27/10 on
// the scenario-2 golden query: the top-1 was a 57-char assistant TITLE (0.700)
// ahead of a 412-char decision PASSAGE (0.698). The old rule was one threshold
// — anything >= 40 chars escaped it — so raising that floor to 120 would demote
// the title but promote a JSON blob to top-1 (0.698): one non-passage swapped
// for another, the exact false green this Epic exists to kill.
//
// The signal is now a GRADED thinness ramp. The floor of the scale (0.85) is
// unchanged, but only an empty chunk reaches it: the #2609 class itself
// (« est close. », 2 words) now pays 0.88 — 3.5% less demotion than the
// legacy constant paid it. That is the price of being graded instead of
// binary, and it is stated rather than papered over: the ramp buys WHO pays
// being a property of the passage, at the cost of the thinnest class paying
// slightly less.
//
//   thinness — a chunk must clear BOTH bars: PASSAGE_MIN_WORDS words AND
//              FRAGMENT_MALUS_MIN_CHARS chars. The factor ramps linearly on
//              whichever bar is missed the most (the min of the two ratios),
//              from 0.85 (empty) to 1.0. The word bar is deliberately LOW —
//              the line under which a chunk cannot be a coherent passage at
//              all, not a preference for long ones; a complete sentence IS a
//              passage and must not pay a tax for being concise. The char bar
//              is the legacy one, kept so no chunk the old rule taxed can
//              escape the new one (`1 2 3 … 11` is 11 "words" in 23 chars).
//
// Two candidate signals were written and DROPPED on measurement (#1936
// chirurgical — a ranking signal must not punish the class it is supposed to
// lift):
//
//   * "cut mid-sentence" for long passages — moved the score of every long
//     chunk whose last line happens to stop short; the ending is already graded
//     where it belongs (snippet-boundary, context expansion).
//   * "title shape" (single line, < 15 words, no sentence-final punctuation,
//     ×0.95) — +0.72% corpus coverage, false-positived on ordinary short
//     excerpts that simply lack a final period, and on the live q4 replay it
//     RE-PROMOTED an 8-word chunk to top-1 over an 11-word one. The class it
//     targeted is already caught by thinness.
//
// Measured on the live corpus (4 000 sampled chunks, 28/10): the legacy binary
// rule taxes 1.32% of chunks, all at the full 0.85 floor; the graded ramp taxes
// 3.55% with mean factor 0.9979 — the same total tax mass, redistributed.
//
// Machine output is NOT handled here: it already pays its own ×0.85 (#4352) and
// a second scale on the same defect would bury legitimate short tool answers.
//
// Rollback / A-B: SEMANTIC_FRAGMENT_MALUS=0 disables the signal; the value
// `legacy` restores the pre-V3 binary 40-char rule verbatim, which is the arm
// the A/B measured against.
const FRAGMENT_MALUS_MIN_CHARS = 40;
const FRAGMENT_MALUS_FACTOR = 0.85;
// #2609 V3 — the graded passage-quality signal (default).
const PASSAGE_MIN_WORDS = 10;

function isFragmentMalusEnabled(): boolean {
    return process.env.SEMANTIC_FRAGMENT_MALUS !== '0';
}

/** Legacy arm (A/B reference): the pre-#2609-V3 binary 40-char rule. */
function isLegacyFragmentRule(): boolean {
    return (process.env.SEMANTIC_FRAGMENT_MALUS ?? '').trim().toLowerCase() === 'legacy';
}

// #2609 V3 r2 (review pt 4): the Latin word regex is blind to CJK — a
// 200-char Han passage counts as 1-2 "words" and was taxed at 0.88 where the
// legacy rule left anything >= 40 chars alone (the corpus holds GLM/Qwen
// conversations). Each CJK code point now counts as one word, and the CJK
// code points are stripped before the token count so nothing double-counts.
const CJK_CODE_POINT = /[\u{3400}-\u{4DBF}\u{4E00}-\u{9FFF}\u{F900}-\u{FAFF}\u{3040}-\u{30FF}\u{31F0}-\u{31FF}\u{AC00}-\u{D7AF}\u{FF66}-\u{FF9D}]/gu;

function wordCount(text: string): number {
    const cjk = (text.match(CJK_CODE_POINT) || []).length;
    const tokens = (text.replace(CJK_CODE_POINT, ' ').match(/[\p{L}\p{N}][\p{L}\p{N}'’_-]*/gu) || []).length;
    return tokens + cjk;
}

/**
 * #2609 V3 — graded passage-quality factor for ONE chunk's full content.
 *
 * Exported for the A/B instrument and for tests: ranking and the rendered
 * `score` both go through `applyFragmentMalus`, which is the only caller in
 * production code (single-helper contract, same as the malus family).
 */
export function passageQualityFactor(content: string): { factor: number; applied: boolean } {
    const text = content.trim();
    // r2: BOTH bars (words AND chars) — words alone let `1 2 3 … 11`
    // (11 "words", 23 chars) escape where legacy taxed it. The factor ramps
    // on the thinnest dimension, so a chunk gaming one bar still pays.
    const thinness = Math.min(wordCount(text) / PASSAGE_MIN_WORDS, text.length / FRAGMENT_MALUS_MIN_CHARS);
    if (thinness >= 1) {
        return { factor: 1, applied: false };
    }
    const factor = FRAGMENT_MALUS_FACTOR
        + (1 - FRAGMENT_MALUS_FACTOR) * thinness;
    return { factor: Math.round(factor * 10000) / 10000, applied: true };
}

function applyFragmentMalus(score: number, content: string): { score: number; applied: boolean; factor: number } {
    if (!isFragmentMalusEnabled()) return { score, applied: false, factor: 1 };
    if (isLegacyFragmentRule()) {
        if (content.trim().length >= FRAGMENT_MALUS_MIN_CHARS) return { score, applied: false, factor: 1 };
        return { score: score * FRAGMENT_MALUS_FACTOR, applied: true, factor: FRAGMENT_MALUS_FACTOR };
    }
    const quality = passageQualityFactor(content);
    if (!quality.applied) return { score, applied: false, factor: 1 };
    return { score: score * quality.factor, applied: true, factor: quality.factor };
}

// ---- #2609 q4 — request-form de-rank -------------------------------------------------
//
// Measured live (2026-11-01, seat ai-01, golden scenario 4): the default page for
// "arbitrage user question ouverte décision en attente" returned 7 groups of which
// FIVE were bare user requests of 27-73 chars ("Détaille les arbitrages stp"), and
// the three real decision passages sat at ranks 2, 9 and 10 of the deeper pool.
//
// Thinness alone cannot separate them: "Représente moi stp tous les arbitrages en
// détail avec tes recommandations" is 12 words / 73 chars, so it clears BOTH bars of
// the fragment ramp (10 words, 40 chars) and pays nothing — it outranks a 317-char
// decision passage. The ramp's floor is also deliberately gentle (0.85 → 1.0, max
// −15%), which by construction cannot reorder a 0.8914 ask against a 0.8303 answer.
//
// A request is not thin prose, it is a different KIND of evidence: it states no
// result. So it gets its own binary de-rank, exactly like machine output (#4352),
// and only below the Epic's passage floor — above 100 chars a chunk that mentions
// an ask is a passage ABOUT an ask, not an ask (ruling out substring scoring, which
// punished a 298-char analysis for quoting the request it analysed).
const REQUEST_MALUS_FACTOR = 0.85;
const REQUEST_MALUS_MAX_CHARS = 100;
// Stems, not infinitives: "Tu peux me détailler" escaped a `\bdétaille\b` rule
// and stayed in the top-3 of the live page (measured 2026-11-01). Only chunks
// below the passage floor are ever tested, so a broad stem cannot tax a passage.
// Stem borders (post-merge audit 01/11): `list(?:e|ez|ons)?\b` so "Listening"/"Listed"
// stop colliding with the imperative, and `résum(?!é)` so the NOUN "résumé" ("Voici
// le résumé stp" — a delivery, not an ask) is not taxed while "résume(r)" still is.
// (No `\b` after é: in non-unicode JS regex é is not a word char, so `é\b` never
// holds — the bare lookahead is what actually excludes the noun.)
const REQUEST_FORM = /\b(re-?détaill|re-?detaill|détaill|detaill|représente[- ]moi|represente[- ]moi|expliqu|montre[- ]moi|donne[- ]moi|peux[- ](tu|me|nous|vous)|pourrais[- ](tu|me|nous|vous)|fais[- ]moi|list(?:e|ez|ons)?\b|résum(?!é)|resum(?!é)|synthétis|synthetis|tell me|show me|summari[sz]|explain|give me)/i;
// Politeness counts only where a request puts it: at the END of the passage
// (trailing slot, optional closing punctuation) or in the POST-STEM slot right
// after the request verb ("détaille stp les arbitrages" — French habit, and the
// live 73-char flagship request of 2026-11-01 carried it there). Anywhere-else
// matching taxed statements that merely mention politeness ("…please wait",
// audit 01/11) — but a strict end anchor would spare the flagship, so both slots.
const REQUEST_POLITENESS = /\b(?:stp|svp|s'?il te pla[iî]t|please)\b/i;
const REQUEST_TRAILER_END = /(?:\b(?:stp|svp|s'?il te pla[iî]t|please)\b[\s,.!;:…]*|\?+\s*)$/i;
// Outcome vocabulary only: a request that names the topic ("détaille les arbitrages")
// must NOT escape by mentioning the word it asks about.
const REQUEST_OWN_CONTENT = /\b(décidé|décision|decided|validé|approuvé|rejeté|refusé|on garde|on ne |donc |because |parce que|approved|rejected|\d{1,2}h\d{2}|cron )/i;

export function isRequestMalusEnabled(): boolean {
    return process.env.SEMANTIC_REQUEST_MALUS !== '0';
}

/**
 * #2609 q4 — binary factor for a chunk that IS a bare request.
 *
 * Exported for tests and for the refill pre-pass so ranking, page composition and
 * the ANN-depth decision read the same predicate (single-helper contract).
 */
export function requestFormFactor(content: string): { factor: number; applied: boolean } {
    if (!isRequestMalusEnabled()) return { factor: 1, applied: false };
    const text = content.trim();
    // Above the passage floor a chunk is a passage, whatever it quotes.
    if (text.length >= REQUEST_MALUS_MAX_CHARS) return { factor: 1, applied: false };
    const stem = REQUEST_FORM.exec(text);
    if (!stem) return { factor: 1, applied: false };
    // Trailing slot, or the post-stem slot within 6 chars of the request verb
    // (French "détaille stp les arbitrages"): both mark a request; a politeness
    // token quoted mid-sentence does not ("Explique pourquoi le résumé stp n'a
    // pas marché" is a passage ABOUT politeness, audit 01/11).
    const stemEnd = stem.index + stem[0].length;
    const politenessAfterStem = REQUEST_POLITENESS.test(text.slice(stemEnd, stemEnd + 6));
    if (!politenessAfterStem && !REQUEST_TRAILER_END.test(text)) return { factor: 1, applied: false };
    // A short chunk that carries its own outcome ("OK pour ton tri", "on garde 3h")
    // is an arbitration, not a request.
    if (REQUEST_OWN_CONTENT.test(text)) return { factor: 1, applied: false };
    return { factor: REQUEST_MALUS_FACTOR, applied: true };
}

// #4352 (user 25/10, search tools mandate): tool output is indexed as ordinary
// conversation text — Claude tool results as role=user `[tool_result] Result:`,
// Roo ones as `[tool for '...'] Result:`, tool calls as chunk_type
// tool_interaction, plus environment_details blocks and raw JSON. On 26
// known-answer queries, 35 % of the top-5 slots were such machine output;
// ×0.85 brings it to 1 %, MRR 0.426 → 0.444 (8 queries better, 3 worse).
// De-ranked, not removed: an answer that only exists in a tool output is
// still returned (same contract as the fragment malus above).
// Rollback / A-B: SEMANTIC_MACHINE_OUTPUT_MALUS=0.
const MACHINE_OUTPUT_MALUS_FACTOR = 0.85;
const TOOL_RESULT_MARKER = /^\s*\[(?:tool_result|[a-z_]+(?: for [^\]]{0,200})?)\] Result:/;
const ENV_DETAILS_MARKER = /<environment_details>|# VSCode Visible Files|# VSCode Open Tabs|# Current Workspace Directory/;
// #2609 (measured 2026-11-03) — Roo mode prompts are indexed as ordinary
// `message_exchange` text, so they compete with human passages: on the registry
// wording of scenario 4, four of the top-8 groups were prompt blocks (a mode XML
// header + workspace listing, a padded session listing, two escaped
// custom-instruction fragments) and the classifier returned null for them.
// Detected by ENVELOPE only, never by vocabulary (RX133). Exposure measured on
// the population that can steal a passage slot (>=100 chars, currently
// unclassified, n=1500): this marker matched 0.9 % and every match was a real
// mode block. Two broader candidates were measured and REJECTED —
// escaped-newline density reached 7.5 % and dropped a genuine decision passage
// ("Le « ~28 Go/j » qui a fondé la priorité"), column padding reached 5.3 % and
// matched code and log blobs. The fragments that carry neither envelope stay
// unclassified on purpose: a residual named here beats a broad rule that
// silently eats passages.
// The slug alternative requires the `<name>` that follows in the observed
// envelope (review f6ab8548, ai-01 03/11): on its own, `/<slug>…<\/slug>/`
// matched decision prose quoting a complete pair — « Le champ
// <slug>code-simple</slug> du fichier .roomodes ne doit pas être modifié » —
// and a match here is a pure removal under `exclude_tool_results` plus a lost
// passage slot, two paths `SEMANTIC_MACHINE_OUTPUT_MALUS=0` does not cover.
// The gap allows 0-4 chars, not `\s*`: a serialized copy separates `</slug>`
// from `<name>` with a LITERAL backslash-n (2 chars, not whitespace), and that
// shape is a real mode block measured in the 0.9 % exposure.
// The name+model alternative carries the same trap (merge 786c84d6, ai-01
// 03/11): unanchored, it matched prose citing both tags in one sentence —
// « Le prompt declare <name>Code Simple</name> et <model>glm-4.7</model> ».
// Its anchor is the line break before `<name>`: in every measured envelope
// `<name>` starts a line, raw (`\n`) in live text or literal (`\n`, `\r\n`)
// inside a serialized copy. Mid-sentence prose has no break there and stays
// unclassified. Named residual: prose that happens to start a line with the
// two complete tags still matches — quoting a whole envelope line is
// indistinguishable from an envelope, same trade as the slug pair above.
// Index 0 is the same shape without a preceding break (review 095228a5,
// ai-01 03/11): a content whose FIRST characters are the envelope has no break
// to anchor on, and fell back to prose. `^` closes it — a false negative on a
// real mode block costs more than the residual it re-admits, since that
// residual is the whole-envelope-line quote already named just above.
const MODE_PROMPT_MARKER = /<slug>[^<]{0,60}<\/slug>[\s\S]{0,4}<name>|(?:^|\\r?\\n|\r?\n)[\t ]*<name>[^<]{0,60}<\/name>[\s\S]{0,80}<model>[^<]{0,60}<\/model>/;
// Density thresholds per 100 chars of the first 2000, measured on the live
// pools: prose stays far below either of them.
const JSON_ESCAPED_QUOTES_PER_100 = 1;
const JSON_KEYS_PER_100 = 1.5;

export type MachineOutputKind = 'tool_call' | 'tool_result' | 'env_details' | 'mode_prompt' | 'json_escaped' | 'json' | 'table_render';

/**
 * #2609 q4: a terminal-rendered table is machine output even when it carries no
 * JSON and no tool marker — measured 2026-11-08 on the registry wording, where a
 * 394-char aligned listing (`code-simple 019d4094 14 REGLE ABSOLUE…`, columns
 * padded with runs of spaces, one hanging continuation line) held a reserved
 * passage slot as if it were prose.
 *
 * The rule is deliberately narrow, because the slot it frees is a slot a lane's
 * OWN table could occupy (ai-01, 08/11: "sans ce témoin, la règle libère un slot
 * en en vidant un autre"). Three conjunctive conditions, each excluding a class
 * of authored content:
 *   1. no `|`  — a markdown/ASCII table a human writes keeps its pipes;
 *   2. at least half the lines carry an INTERNAL run of 3+ spaces (column gap
 *      between two non-spaces), which is column alignment, not justification;
 *   3. at least one line is INDENTED by 4+ spaces, which is a wrapped cell
 *      continuing under its column — an authored aligned table starts each row
 *      at column 0.
 */
function looksLikeRenderedTable(content: string): boolean {
    if (content.includes('|')) return false;
    const lines = content.split(/\r?\n/).filter((line) => line.trim().length > 0);
    if (lines.length < 3) return false;
    const padded = lines.filter((line) => /\S {3,}\S/.test(line)).length;
    const indented = lines.filter((line) => /^ {4,}\S/.test(line)).length;
    return padded >= Math.ceil(lines.length / 2) && indented >= 1;
}

export function classifyMachineOutput(chunkType: unknown, content: string): MachineOutputKind | null {
    // #5853: 'tool_interaction' covers the calls AND the outputs; the marker tells them apart.
    if (TOOL_RESULT_MARKER.test(content)) return 'tool_result';
    if (chunkType === 'tool_interaction') return 'tool_call';
    if (ENV_DETAILS_MARKER.test(content)) return 'env_details';
    // Before the JSON-density rules: a serialized mode block carries escaped
    // quotes too, and `mode_prompt` is the more specific of the two.
    if (MODE_PROMPT_MARKER.test(content)) return 'mode_prompt';
    const head = content.slice(0, 2000);
    const per100 = (n: number) => n / Math.max(1, head.length / 100);
    if (per100((head.match(/\\"/g) || []).length) >= JSON_ESCAPED_QUOTES_PER_100) return 'json_escaped';
    if (per100((head.match(/"[A-Za-z_][\w-]*"\s*:/g) || []).length) >= JSON_KEYS_PER_100) return 'json';
    if (looksLikeRenderedTable(content)) return 'table_render';
    return null;
}

function isMachineOutputMalusEnabled(): boolean {
    return process.env.SEMANTIC_MACHINE_OUTPUT_MALUS !== '0';
}

function applyMachineOutputMalus(score: number, chunkType: unknown, content: string): { score: number; kind: MachineOutputKind | null } {
    if (!isMachineOutputMalusEnabled()) return { score, kind: null };
    const kind = classifyMachineOutput(chunkType, content);
    return kind ? { score: score * MACHINE_OUTPUT_MALUS_FACTOR, kind } : { score, kind: null };
}

// ---- #4939 — harness-injected user turns ---------------------------------------------
//
// The harness writes prose into the `user` role: the header Claude Code prepends when
// a conversation is summarised, the resume instruction pasted after it, and the
// prompts the schedulers pipe into `claude -p`. All three are indexed as
// `message_exchange` chunks, so ranking AND the eval rubric read them as
// human-authored passages — long, dense in coordination vocabulary, and therefore
// competitive on exactly the queries a decision passage should win.
//
// Measured on the #2609 bench (2026-11-27 01:37Z, submodule d087e2a33): on q4 a
// resume instruction held 0.830 and a scheduled prompt 0.822 in the top 3, and on q2
// the best passage was a compaction summary. None of them states a human decision;
// the form carries none.
//
// ANCHORED, never a free substring (RX133): each pattern must match the OPENING of
// the chunk. These are envelopes, and a passage that DISCUSSES a compaction or
// quotes a scheduler prompt does not start with one — see the negative witness in
// the unit tests ("…la compaction a coupé la séance…" stays prose).
//
// De-ranked, not removed — same contract as machine output (#4352): the chunk is
// still returned, it just stops winning a passage slot. And unlike machine output it
// is NEVER dropped by `exclude_tool_results`: the issue asks for a ranking change,
// not an index loss.
//
// Rollback / A-B: SEMANTIC_HARNESS_TURN_MALUS=0.
const HARNESS_TURN_MALUS_FACTOR = 0.85;

export type HarnessTurnKind =
    | 'compaction_summary'
    | 'resume_prompt'
    | 'scheduled_prompt'
    // #5367: recognised AT EXTRACTION, never from the content — a command body
    // carries no envelope (`# Coordination Multi-Agent RooSync…` reads as prose).
    // The transcript marks the harness-written user turns with `isMeta`, and the
    // invocation record right before a command body tells that body from the
    // other harness turns (skill bodies, one-shot prompts, cross-session
    // messages…). The extractor stamps the kind on the message; every part of
    // its split carries it in the point payload.
    | 'command_expansion'
    | 'meta_turn'
    // #5822: the deterministic envelopes the authorship bin already knew
    // (`HUMAN_PASSAGE_EXCLUSIONS` below) were invisible to the RANKING class.
    // Measured 26/12 on the real #5822 query (role=user, cross-workspace): a
    // <task-notification> held the top slot of two returned groups (0.676,
    // 0.674) and an <ide_opened_file> + skill body opened a third. Same
    // contract as every harness turn here: de-ranked ×0.85, never dropped,
    // anchored at the OPENING (RX133). The bin list keeps its anywhere-position
    // rules for delivered bodies; here only the opening is the envelope.
    | 'task_notification'
    | 'cross_session'
    | 'local_command'
    | 'interrupted'
    | 'caveat'
    | 'system_reminder'
    | 'tool_use_envelope'
    // #5822 (measured 26/12, same page): the retry line a proxy writes into the
    // user role when a response carried no tool call (90 chars, no kind, raw
    // score, counted human_passages) and the IDE context block Claude Code
    // prepends to an injected turn.
    | 'retry_prompt'
    | 'ide_context';

/**
 * The exact openings, taken from the WRITERS rather than from memory:
 *  - compaction summary: the header of a summarised conversation.
 *  - resume instruction: the user turn that follows it, in both observed wordings.
 *  - scheduled prompt: the shapes actually produced under `scripts/scheduling/` —
 *    `save-tool-usage-snapshot.ps1` ("Run this single MCP tool call and report the
 *    result:"), `start-claude-worker.ps1`'s Build-ResumePrompt ("=== REPRISE DE
 *    TÂCHE EN ATTENTE ==="), its maintenance prompt ("Exécute les tâches de
 *    maintenance :") and its continuation prefix ("[CONTINUATION FROM PREVIOUS
 *    SESSION …"). A bare `/executor` is deliberately absent: 9 chars, it never
 *    clears the passage floor and cannot steal a slot.
 *
 * `\s*` is allowed only where a writer emits a variable separator; the rest is
 * literal. Trailing `\b` is avoided on purpose — it cannot hold after the final
 * "." of a sentence.
 */
const HARNESS_TURN_OPENINGS: ReadonlyArray<{ kind: HarnessTurnKind; pattern: RegExp }> = [
    { kind: 'compaction_summary', pattern: /^This session is being continued from a previous conversation that ran out of context/ },
    { kind: 'resume_prompt', pattern: /^Continue the conversation from where it left off without asking the user any further questions/ },
    { kind: 'resume_prompt', pattern: /^Pick up the last task as if the break never happened/ },
    { kind: 'scheduled_prompt', pattern: /^Run this single MCP tool call and report the result:/ },
    // #5992: `?` and U+FFFD stand for an accented letter. The prompt a launcher
    // pipes to `claude -p -` goes through a lossy step on some machines, read on
    // the stored form 30/12: the resume prompt with every accent as `?` on
    // myia-ai-01 (25 and 26/11), the WAKE prompt with one U+FFFD per accent on
    // myia-po-2027 (10/11). The same openings keep their accents on the other
    // machines read. The three accented openings (here and the WAKE one below)
    // take the lost forms beside the letter and the fold already read.
    { kind: 'scheduled_prompt', pattern: /^=== REPRISE DE T[ÂA?\uFFFD]CHE EN ATTENTE ===/ },
    { kind: 'scheduled_prompt', pattern: /^Ex[ée?\uFFFD]cute les t[âa?\uFFFD]ches de maintenance\s*:/ },
    { kind: 'scheduled_prompt', pattern: /^\[CONTINUATION FROM PREVIOUS SESSION\b/ },
    // #4992 (2): a scheduled prompt written OUTSIDE this repository. Read at its
    // writer on 2026-11-28 by two lanes of myia-po-2024 (read-only, from
    // `D:\Dev\CoursIA-3\.claude\commands\tournee-trading.md` — the live writer —
    // and from the fallback `D:\Dev\CoursIA-3\.local\trading\cron-prompt.md`).
    // The prefix below is the 32 characters INVARIANT across the three
    // revisions the writer measured: the live opening carries backticks around
    // the lane id and a "~7 h" cadence, the fallback carries neither, and the
    // revision actually INDEXED (03/10) reads "… : lire et executer
    // D:\Dev\CoursIA-3\.local\trading\routine-tournee.md (cadence toutes les 4 h,
    // demande user 03/10)". An anchor copied from the live opening alone would
    // therefore miss the indexed turns, so the anchor is the shared prefix.
    { kind: 'scheduled_prompt', pattern: /^Tournee lane trading CoursIA-3 \(/ },
    // ms#1957 point 1: the prompt `scripts/dashboard-scheduler/spawn-claude.ps1`
    // pipes to `claude -p` on a [WAKE-CLAUDE] (first line of its here-string,
    // read at the writer on 2026-11-30). It embeds the triggering message, so a
    // wake about an arbitration carries the decision vocabulary, is written into
    // the `user` role and cleared the passage floor (measured: 136 chars counted
    // as a decision passage). A line that only NAMES the tag does not open with
    // the envelope and stays prose.
    { kind: 'scheduled_prompt', pattern: /^Tu es invoqu[é?\uFFFD] par le dashboard-listener car un message \[WAKE-CLAUDE\] a [é?\uFFFD]t[é?\uFFFD] post[é?\uFFFD] sur workspace / },
    // #5992: the GitHub-issue prompt `start-claude-worker.ps1` pipes to
    // `claude -p` (Build-GitHubPrompt, read at the writer on 2026-12-30). It
    // was listed nowhere: on the form the index holds it was certified
    // `human_passages` whole (measured live 30/12, role=user, 04-08/10: 8
    // chunks of it returned, all 8 in the human bin, none with a kind).
    { kind: 'scheduled_prompt', pattern: /^You are an autonomous Claude Code agent on machine / },
    // #5822: the deterministic envelopes of the bin list
    // (`HUMAN_PASSAGE_EXCLUSIONS`, measured 13/12), read at the OPENING here —
    // the same forms, anchored (RX133).
    { kind: 'task_notification', pattern: /^<task-notification>/ },
    { kind: 'cross_session', pattern: /^<\/?cross-session-message/ },
    { kind: 'local_command', pattern: /^<local-command-stdout>|^<command-name>|^<command-message>/ },
    { kind: 'interrupted', pattern: /^\[Request interrupted/ },
    // #5992: the tag form of the same caveat, measured verbatim in the index
    // on 30/12 (`<local-command-caveat>The command below was run directly in
    // Claude Code…`), certified human by both lists.
    { kind: 'caveat', pattern: /^Caveat: The messages below|^<local-command-caveat>/ },
    { kind: 'system_reminder', pattern: /^<system-reminder>/ },
    { kind: 'tool_use_envelope', pattern: /^<tool-use-id>/ },
    // #5822: the retry line, measured verbatim in the index on 26/12:
    // « The previous response failed to produce a valid tool call. Please retry
    // the tool call now. »
    { kind: 'retry_prompt', pattern: /^The previous response failed to produce a valid tool call/ },
    // #5822 (P1 of the ai-01 review): `ide_context` is NOT a plain opening — see
    // `classifyHarnessTurn` below. Measured on ai-01 (3 098 messages of the
    // user-words journal), 43 messages open with an `<ide_…>` tag and ALL 43
    // carry text the user typed after it: the tag alone proves nothing.
];

/**
 * #5822 (P1 of the ai-01 review): strips the `<ide_…>` blocks Claude Code
 * prepends to a delivered turn (`<ide_opened_file>…</ide_opened_file>`,
 * `<ide_selection>…</ide_selection>`) and returns what follows. A leading tag
 * left unclosed (a chunk cut inside the block) returns the empty string: no
 * typed text can be read after it.
 */
function stripLeadingIdeBlocks(head: string): string {
    let rest = head;
    for (;;) {
        const block = /^<ide_[a-z_]+(?:\s[^>]*)?>[\s\S]*?<\/ide_[a-z_]+>/.exec(rest);
        if (block) {
            rest = rest.slice(block[0].length).trimStart();
            continue;
        }
        return /^<ide_[a-z_]+(?:\s[^>]*)?>/.test(rest) ? '' : rest;
    }
}

/**
 * #5992: what the anchored rules are read on. The first user message of a
 * session launched with `claude -p -` opens with a line that holds only `-`,
 * ahead of the prompt itself — measured 30/12 on the form the index holds,
 * for three launchers (`start-claude-worker.ps1`'s GitHub-issue and resume
 * prompts, `spawn-claude.ps1`'s WAKE prompt; a BOM follows the line on the
 * older runs). Behind that line an opening anchored with `^` never matches:
 * every `scheduled_prompt` listed above was still certified `human_passages`
 * on its stored form. A lone dash line loses nothing: what follows it is
 * read exactly as it would be without it.
 */
function contentHeadOf(content: string): string {
    const head = content.trimStart();
    return /^-\r?\n/.test(head) ? head.replace(/^-\r?\n/, '').trimStart() : head;
}

/**
 * #5822 (P2 of the ai-01 review): the words the USER typed after a slash
 * command, or null. A command typed with arguments
 * (`/reprise vérifie d'abord la PR 5831`) is delivered as an invocation
 * record — `<command-message>…</command-message>`, `<command-name>…</command-name>`,
 * `<command-args>…</command-args>` — and the `<command-args>` text is the
 * user's own speech. Two limits keep #5367 whole:
 *  - the message must be the RECORD (its tags and nothing else): a shape that
 *    carries a command body after the tags is a command expansion, written by
 *    the harness with the words substituted into it — it stays a harness turn;
 *  - a bare command (no `<command-args>`, or an empty one) stays `local_command`.
 * Measured on web1 (33 transcripts, 27/12): 273 invocation records, none
 * carrying `<command-args>` — the typed form could not be observed there.
 */
function typedCommandArgsOf(content: string): string | null {
    let head = content.trimStart();
    if (/^<ide_[a-z_]+(?:\s[^>]*)?>/.test(head)) head = stripLeadingIdeBlocks(head);
    if (!head || !/^<command-(?:message|name)>/.test(head)) return null;
    const args = /<command-args>([\s\S]*?)(?:<\/command-args>|$)/.exec(head);
    const text = args?.[1].trim() ?? '';
    if (!args || !text) return null;
    const rest = (head.slice(0, args.index) + head.slice(args.index + args[0].length))
        .replace(/<command-(?:message|name)>[\s\S]*?<\/command-(?:message|name)>/g, '').trim();
    return rest ? null : text;
}

/** #5822 (P2 of the ai-01 review): whether the message is a slash command the user typed with arguments. */
function hasTypedCommandArgs(content: string): boolean {
    return typedCommandArgsOf(content) !== null;
}

export function isHarnessTurnMalusEnabled(): boolean {
    return process.env.SEMANTIC_HARNESS_TURN_MALUS !== '0';
}

/**
 * #4939: the harness envelope a chunk OPENS with, or null for ordinary text.
 *
 * Exported for the ranking pre-pass, the passage-slot composition and the eval
 * rubric, so the three read the same predicate (single-helper contract, same as
 * `classifyMachineOutput`).
 */
export function classifyHarnessTurn(content: string): HarnessTurnKind | null {
    const head = contentHeadOf(content);
    if (!head) return null;
    // #5822 (P1 of the ai-01 review): an `<ide_…>` block is context, not a
    // harness turn on its own. `ide_context` only when nothing typed follows it,
    // or what follows opens with a harness form itself (the skill body, a
    // listed envelope). An IDE block ahead of typed prose (`Bonjour, peux-tu
    // relire la PR ?`) leaves the message human.
    if (/^<ide_[a-z_]+(?:\s[^>]*)?>/.test(head)) {
        const rest = stripLeadingIdeBlocks(head);
        if (!rest) return 'ide_context';
        if (/^Base directory for this skill\b/.test(rest)) return 'ide_context';
        return classifyHarnessTurn(rest) !== null ? 'ide_context' : null;
    }
    for (const opening of HARNESS_TURN_OPENINGS) {
        if (!opening.pattern.test(head)) continue;
        // #5822 (P2 of the ai-01 review): a slash command typed with arguments
        // is the user's words, not a harness turn.
        if (opening.kind === 'local_command' && hasTypedCommandArgs(head)) return null;
        return opening.kind;
    }
    return null;
}

/**
 * #4939: the POLICY-aware form — what the engine actually applies.
 *
 * The rollback switch covers the WHOLE handling, not only the malus: with
 * `SEMANTIC_HARNESS_TURN_MALUS=0` a harness turn is an ordinary turn again —
 * no malus, no ramp skip, no carried kind, no passage slot, no rubric
 * exclusion. `classifyHarnessTurn` stays PURE (a classifier is testable
 * without an environment); every consumer of the POLICY — the ranking, the
 * adjacent-turn pre-pass, the slot composition, both rubrics — goes through
 * this one function, so the rollback cannot be half-applied.
 */
export function effectiveHarnessTurnKind(content: string): HarnessTurnKind | null {
    if (!isHarnessTurnMalusEnabled()) return null;
    return classifyHarnessTurn(content);
}

/**
 * #4939: the POLICY applied to a chunk that may CARRY the kind the engine
 * recognised (`harness_turn_kind`).
 *
 * The carried kind is honoured only when the policy is on: the rollback switch
 * covers the whole handling, so a chunk labelled by an earlier run is not
 * excluded either when the switch is off. Without this, the rubric would honour
 * a carried label while the engine had already stopped producing it — the
 * rollback would be half-applied in the very place where it is read.
 */
export function effectiveHarnessTurnKindOf(carried: string | null | undefined, content: string): HarnessTurnKind | null {
    if (!isHarnessTurnMalusEnabled()) return null;
    // #5822 (P2 of the ai-01 review): the invocation record of a command TYPED
    // with arguments is stamped `command_expansion` at extraction like any
    // invocation (#5367), but its `<command-args>` text is the user's own
    // speech — the stamp says "a command was invoked", not "nothing was typed".
    if (carried === 'command_expansion' && hasTypedCommandArgs(content)) return null;
    return (carried as HarnessTurnKind | null | undefined) ?? classifyHarnessTurn(content);
}

// ============================================================
// #4992 (1) — an agent-written REPORT is not human-authored prose
// ============================================================
//
// Measured 2026-11-28 (bench #2609, 15:39Z, submodule 79887626): the head of
// the page was filled by agent REPORTS — "Round clos. Ce qui a été fait : …",
// "[DONE] posté sur workspace-CoursIA. …", "**Tick 28/09 ~15:30 — verdict :
// nominal, aucune action requise**", "**Cycle 11:23 — synthèse**", "Veille
// consommée … **Bilan du cycle**" — plus one scheduled prompt written OUTSIDE
// this repository ("Tournee lane trading CoursIA-3 …"). A report is prose by
// every structural test the engine applies (long enough, not machine output,
// no harness envelope), so it OCCUPIED the slots the #2609 q4 composition
// reserves for human-authored passages, and the rubric counted it as human
// prose.
//
// Authorship alone does NOT separate the two classes: the three q4 passages
// that make a wording green ("J'ai lu tes deux réponses…", "Trois arbitrages
// sont ouverts…", "#2128 est encore ouverte…") are ALSO `role: assistant`. A
// blanket authorship malus was implemented and MEASURED on the live bench: it
// de-ranked the keepers as well and took q4 from 1/4 to 0/4. The
// discriminator is the FORM of the opening — the report opener — read from the
// turns themselves. That measurement stands; the coarser AUTHORSHIP class of
// #4992 was nevertheless kept by decision ai-01 on 2026-12-14 as PROVENANCE
// ONLY — no de-rank, no slot eviction — see the assistant-turn block below.
//
// RX133 (user, 2026-11-01, option c): exclusion by FORM, never by a free
// substring. Every pattern below is anchored at the opening and carries report
// vocabulary (a cycle/tick/round/veille/bilan heading, a dashboard tag, the
// lane's report opener, the agent echoing its own query) — never a bare
// marker that could sit inside a human sentence.
//
// De-ranked, never dropped: the same contract as machine output (#4352) and
// harness turns (#4939). Nothing is deleted from the index.
//
// Rollback / A-B: SEMANTIC_AGENT_REPORT_MALUS=0. The switch covers the WHOLE
// handling — malus, carried kind, passage slot, both rubrics — like
// SEMANTIC_HARNESS_TURN_MALUS=0 for #4939, so the rollback cannot be
// half-applied.
export const AGENT_REPORT_MALUS_FACTOR = 0.85;

export type AgentReportKind = 'agent_report';

/**
 * The report openings, read from the turns themselves (the indexed messages),
 * never invented — the same discipline as #4939's HARNESS_TURN_OPENINGS:
 * a pattern that was not read at its writer is a guess.
 *
 *  - "Round clos. Ce qui a été fait : …" — the lane's cycle-report opener
 *    (read from the indexed turn of the Epita lane, 2026-05).
 *  - "[DONE] posté sur workspace-CoursIA. …" — the dashboard-tag opener; the
 *    tag vocabulary is the one the intercom protocol declares, so the opening
 *    is a form, not a free substring.
 *  - "**Tick 28/09 ~15:30 (ai-01:Maintenance) — verdict : nominal…**",
 *    "**Cycle 11:23 — synthèse**", "**Bilan du cycle**" — the bold report
 *    heading, which names the reporting unit.
 *  - "Veille consommée (sa sortie est déjà publiée). Cycle complet, rien en
 *    vol." — the veille opener.
 *  - "Requête : `'coordinator cron cadence decision 3h deep dispatch'`,
 *    workspace all. Rejouons en direct…" — the agent echoing its own query
 *    back before measuring (read from the indexed turn, 2026-11).
 *
 * `\s*` is allowed only where a writer emits a variable separator; the rest is
 * literal. The closing `\]`/`\*\*` carry no `\b`: a bracket is not a word
 * character, so `\b` after it could never hold.
 */
const AGENT_REPORT_OPENINGS: ReadonlyArray<{ kind: AgentReportKind; pattern: RegExp }> = [
    { kind: 'agent_report', pattern: /^Round clos(?:e|ed)?\b/i },
    { kind: 'agent_report', pattern: /^\[(?:DONE|INFO|TASK|WARN|ERROR|ASK|REPLY|ACK|PROPOSAL|BLOCKED|CLAIMED|FRICTION)\]/ },
    { kind: 'agent_report', pattern: /^\*\*(?:Tick|Cycle|Round|Veille|Bilan|Tournée)\b[^*\n]{0,100}\*\*/ },
    { kind: 'agent_report', pattern: /^(?:Veille consomm[ée]e|Cycle complet)\b/i },
    // The english form of the same report ("Cycle complete. Cron `52aa67d6`
    // (4h) alive, no re-arm needed.") — measured live on the #2609 bench
    // (2026-11-28): the french-only anchor let it through and it took a
    // reserved slot.
    { kind: 'agent_report', pattern: /^Cycle complete\b/i },
    // The FRENCH sibling of that opener, measured on the #2609 bench
    // (2026-12-07 23:57Z, q4 wording `registry`, top-1 group): the passage was
    // "Cycle bouclé. Récap : …" — `role: assistant`, `machine_output_kind`,
    // `harness_turn_kind` and `agent_report_kind` all null — and the anchored
    // family above only knew "Cycle complet". The PARTICIPLE is the anchor,
    // never the bare word: "Cycle de vie du registre…" stays prose (negative
    // witness in the unit suite). No `\b` after the group: the participial
    // letters are accented and `é` is not a word character for JS `\b`, so the
    // boundary could never hold (the same trap the closing brackets above
    // document). The lookahead keeps "Cycle complètement…" out.
    { kind: 'agent_report', pattern: /^(?:Cycle|Round|Tour)\s+(?:boucl[ée]|compl[ée]t[ée]|termin[ée]|achet[ée]|fini)(?![A-Za-zÀ-ÿ])/i },
    // The no-op report opener, read on the same run (top-3 group):
    // "Rien à recréer : le cron a survécu à la mise à jour…" — a lane answering
    // "is it still armed?", which states no decision. The VERB is restricted to
    // the gestures a lane performs (recreate, reinstall, restart, redo): a human
    // "Rien à signaler…" stays prose (negative witness).
    { kind: 'agent_report', pattern: /^Rien à (?:recr[ée]er|r[ée]installer|red[ée]marrer|refaire)\b/i },
    { kind: 'agent_report', pattern: /^Requ[êe]te\s*:/ },
];

/**
 * #4992: the agent REPORT a chunk opens with, or null for ordinary text.
 *
 * Authorship AND form, never authorship alone (measured: the keepers are
 * `role: assistant` too) and never the form alone (a human may open with a
 * bracketed tag — the negative witness). The role read here is the payload's
 * `role`: `assistant` = agent-authored, `user` = human (and harness-injected).
 */
export function classifyAgentReport(content: string, role?: string | null): AgentReportKind | null {
    if (String(role ?? '') !== 'assistant') return null;
    const head = content.trimStart();
    if (!head) return null;
    for (const opening of AGENT_REPORT_OPENINGS) {
        if (opening.pattern.test(head)) return opening.kind;
    }
    return null;
}

/** #4992: rollback / A-B flag — read at call time so tests can toggle it post-import. */
export function isAgentReportMalusEnabled(): boolean {
    return process.env.SEMANTIC_AGENT_REPORT_MALUS !== '0';
}

/** #4992: the POLICY-aware form — what the engine actually applies. */
export function effectiveAgentReportKind(content: string, role?: string | null): AgentReportKind | null {
    if (!isAgentReportMalusEnabled()) return null;
    return classifyAgentReport(content, role);
}

/**
 * #4992: the POLICY applied to a chunk that may CARRY the kind the engine
 * recognised (`agent_report_kind`). The carried kind is honoured only when the
 * policy is on, so the rollback switch covers the whole handling — same
 * contract as #4939's effectiveHarnessTurnKindOf.
 */
export function effectiveAgentReportKindOf(
    carried: string | null | undefined,
    content: string,
    role?: string | null,
): AgentReportKind | null {
    if (!isAgentReportMalusEnabled()) return null;
    return (carried as AgentReportKind | null | undefined) ?? classifyAgentReport(content, role);
}

function applyAgentReportMalus(
    score: number,
    content: string,
    role?: string | null,
): { score: number; kind: AgentReportKind | null } {
    const kind = effectiveAgentReportKind(content, role);
    return kind ? { score: score * AGENT_REPORT_MALUS_FACTOR, kind } : { score, kind: null };
}

// ============================================================
// #4992 (a)/(iii) — an ASSISTANT turn is not a human passage: PROVENANCE
// ============================================================
//
// Decision ai-01, 2026-12-13 (comment 7671875413, option (a) of #4992):
// "un chunk role assistant n'est pas un passage humain". The three classes
// above discriminate by FORM (machine markers, harness envelopes, report
// openers); this one discriminates by AUTHORSHIP: `payload.role ===
// 'assistant'` is agent-written text, and rubric (a) of q4 asks for passages
// that establish a human decision. The report rule above keeps separating
// report prose from decision prose INSIDE that class; this rule says the
// class itself cannot satisfy the rubric.
//
// Re-cut by decision (iii) (ai-01, 2026-12-14, comment 7683058568):
// PROVENANCE ONLY. The class CARRIES the authorship (`assistant_turn_kind`)
// so the q4 rubric can tell an assistant turn from a human one; it does NOT
// de-rank (no score factor — the rendered output and the ranking are those of
// `main`) and does NOT take a passage slot. The measurement below is why: an
// authorship MALUS was measured and it cost q4; the provenance alone costs
// nothing, and a red that tells the truth is worth more than a green carried
// by the passages the rule rejects.
//
//   2026-11-28 (bench #2609, 15:39Z, submodule 79887626): a blanket
//   authorship malus was implemented and measured; it de-ranked the q4
//   keepers ("J'ai lu tes deux réponses…", "Trois arbitrages sont ouverts…",
//   "#2128 est encore ouverte…") — all `role: assistant` — and took q4 from
//   1/4 to 0/4. It was withdrawn in favour of the FORM-based report rule.
//   2026-12-13 (live replay against the main build, 19:46:59Z): the
//   qualifying passages of the `epic-wording` q4 formulation were all
//   `role: assistant`. "assistant is never a human passage" and "no q4
//   wording regresses" therefore cannot both hold; q4 stays red with the rule
//   alone (0/4 simulated on `main`), and that red is honest (#4992 [RESULT],
//   decision (iii)).
//
// Never dropped: the chunk stays in the index and in the result, as on main.
//
// ONE CLASS, ONE PROVENANCE: the authorship kind is carried only on chunks no
// stronger class already recognised — a RECOGNISED tool result is machine
// output, a compaction summary is a harness turn, a cycle report is an agent
// report; labelling them again as assistant prose would count one chunk under
// two non-human origins. An UNRECOGNISED tool result is prose by the #4352
// residue: it is then carried as assistant prose, exactly once. The same holds
// for a continuation: when its parent (part 1) is recognised by a stronger
// class, the kind the continuation's own opening earned is released
// (`classifyToolContinuations`), and the report counts the kinds on that final
// state.
//
// Rollback / A-B: SEMANTIC_ASSISTANT_TURN_PROVENANCE=0. The switch covers the
// WHOLE handling — carried kind and q4 rubric — like
// SEMANTIC_AGENT_REPORT_MALUS=0 for the report class, so the rollback cannot
// be half-applied.

export type AssistantTurnKind = 'assistant_turn';

/**
 * #4992 (a): authorship of the payload, never of the snippet. `role` is the
 * structural field the indexer stores per message; it is the only provenance
 * the store carries (`role: "user"` says nothing about who wrote the line —
 * the harness writes into that role too, measured 2026-11-30).
 */
export function classifyAssistantTurn(role?: string | null): AssistantTurnKind | null {
    return String(role ?? '') === 'assistant' ? 'assistant_turn' : null;
}

/** #4992 (iii): rollback / A-B flag — read at call time so tests can toggle it post-import. */
export function isAssistantTurnProvenanceEnabled(): boolean {
    return process.env.SEMANTIC_ASSISTANT_TURN_PROVENANCE !== '0';
}

/** #4992 (iii): the POLICY-aware form — what the engine actually carries. */
export function effectiveAssistantTurnKind(role?: string | null): AssistantTurnKind | null {
    if (!isAssistantTurnProvenanceEnabled()) return null;
    return classifyAssistantTurn(role);
}

/**
 * #4992 (iii): the POLICY applied to a chunk that may CARRY the kind the engine
 * recognised (`assistant_turn_kind`). The carried kind is honoured only when
 * the policy is on, so the rollback switch covers the whole handling — same
 * contract as #4939's effectiveHarnessTurnKindOf and #4992's report form.
 */
export function effectiveAssistantTurnKindOf(
    carried: string | null | undefined,
    role?: string | null,
): AssistantTurnKind | null {
    if (!isAssistantTurnProvenanceEnabled()) return null;
    return (carried as AssistantTurnKind | null | undefined) ?? classifyAssistantTurn(role);
}

// ============================================================
// #4992 (iv) — AUTHORSHIP BINS: human_passages / agent_syntheses / indeterminate
// ============================================================
//
// Decision ai-01, 2026-12-14 (roo-extensions#5388, option (b) of #4992 (iv)):
// rule (a) of q4 asks whether a HUMAN decision passage is on the page. The
// classes above answer "is this prose?" by FORM; the bins answer "who wrote
// it?" by AUTHOR — the axis the measured false positives of 13/12 defeated:
// a DELIVERED body carrying only `</cross-session-message>` and a chunk
// opening with `<tool-use-id>…<output-file>` are both stored in the `user`
// role and were both counted as human prose by the form rules.
//
// The provenance is structural, never a text-shape heuristic:
//  - Claude Code archives (`source: 'claude-code'`) are the only ones that
//    carry a usable author: the indexer stores the JSONL role
//    (`user`/`assistant`), and the harness writes into `user` only through
//    the deterministic envelopes listed below. A `user` chunk whose content
//    matches one of them is NOT a human passage.
//  - Roo/Zoo archives carry NO author: `TaskArchiver.ts:73` and
//    `ChunkExtractor.ts:721` derive the role from an `author` field Zoo never
//    assigns, so an agent turn is stored as `user` too (measured 13/12:
//    332/333 user, the one assistant being a synthetic test task). Their
//    chunks are `indeterminate`, outside both bins (decision (b)).
//  - any other/missing source or role is `indeterminate` (fail-closed).
//
// The exclusion list is the one of the 13/12 measurement (Méthode of #5388),
// with the same positional rules, plus the two measured false positives —
// condition 2 of the decision makes them witnesses. NO heuristic of length,
// vocabulary or style enters this classifier: a rule that guesses "this looks
// agent-written" is exactly what (iv) replaces.
//
// PROVENANCE ONLY, like (iii): no score factor, no slot eviction, no dropped
// chunk. The bin is CARRIED (`authorship_bin`) for the q4 rubric and counted
// in the diagnostic. Rollback / A-B: SEMANTIC_AUTHORSHIP_BINS=0 removes the
// carried bin, the diagnostic counters and the rubric requirement wholesale.

export type AuthorshipBin = 'human_passages' | 'agent_syntheses' | 'indeterminate';

/**
 * #4992 (iv): a deterministic non-human envelope inside the Claude Code `user`
 * role — the list of the 13/12 measurement, positional rules included
 * (start-of-content vs anywhere).
 */
export type HumanPassageExclusionKind =
    | 'tool_result'
    | 'local_command'
    | 'cross_session'
    | 'task_notification'
    | 'interrupted'
    | 'caveat'
    | 'system_reminder'
    | 'tool_use_envelope';

const HUMAN_PASSAGE_EXCLUSIONS: ReadonlyArray<{ kind: HumanPassageExclusionKind; pattern: RegExp }> = [
    { kind: 'tool_result', pattern: /^\[tool_result\] Result:/ },
    { kind: 'local_command', pattern: /<local-command-stdout>|<command-name>/ },
    // The OPENING tag of the envelope and its CLOSING tag: the 13/12 finding
    // counted a DELIVERED body that only carries `</cross-session-message>`
    // (the opening sat in the previous message, the chunk was cut on the
    // body). Condition 2 of the decision makes it a witness — it must fall out
    // of the human bin, and only a deterministic marker can put it there.
    { kind: 'cross_session', pattern: /<\/?cross-session-message/ },
    { kind: 'task_notification', pattern: /<task-notification>/ },
    { kind: 'interrupted', pattern: /^\[Request interrupted/ },
    // #5992: the tag form of the same caveat (see `HARNESS_TURN_OPENINGS`).
    { kind: 'caveat', pattern: /Caveat: The messages below|<local-command-caveat>/ },
    { kind: 'system_reminder', pattern: /^\s*<system-reminder>/ },
    // 13/12 finding 1, second witness: an UNRECOGNISED tool turn opening with
    // the synthetic `<tool-use-id>…<output-file>` envelope. The machine-output
    // classifier does not know it; the deterministic opening does.
    { kind: 'tool_use_envelope', pattern: /^\s*<tool-use-id>/ },
];

/** #4992 (iv): the deterministic envelope this content opens with (or carries), or null. */
export function classifyHumanPassageExclusion(content: string): HumanPassageExclusionKind | null {
    const head = contentHeadOf(String(content ?? ''));
    if (!head) return null;
    for (const exclusion of HUMAN_PASSAGE_EXCLUSIONS) {
        // #5822 (P2 of the ai-01 review): a slash command typed with arguments
        // is the user's own words — the `<command-name>` wrapper does not make
        // it a harness envelope (a `<local-command-stdout>` block still does).
        if (exclusion.kind === 'local_command' && hasTypedCommandArgs(head)) continue;
        if (exclusion.pattern.test(head)) return exclusion.kind;
    }
    return null;
}

/** #4992 (iv): rollback / A-B flag — read at call time so tests can toggle it post-import. */
export function isAuthorshipBinsEnabled(): boolean {
    return process.env.SEMANTIC_AUTHORSHIP_BINS !== '0';
}

/**
 * #4992 (iv): the authorship bin of a chunk, from STRUCTURAL provenance only.
 *
 * Returns null for a chunk the deterministic markers prove is not human prose:
 * tool output and harness envelopes are neither a human passage nor an agent
 * synthesis, so they stay OUT of the three counters (the machine-output and
 * harness-turn counters already observe them).
 */
export function classifyAuthorshipBin(
    source: string | null | undefined,
    role: string | null | undefined,
    content: string,
    nonHumanForm = false,
): AuthorshipBin | null {
    // #5822: a chunk a stronger FORM class recognised (machine output or
    // harness turn) is not a human passage, whatever its opening or its source.
    // The exclusion list below only knows a handful of envelopes; a compaction
    // summary, a retry line or an IDE-injected skill body opens with none of
    // them and was counted `human_passages` — measured 26/12 on the real #5822
    // page: 36 chunks in the human bin, none of them typed by the user. Tested
    // before the source on purpose: a form class proves the origin on its own.
    if (nonHumanForm) return null;
    if (source !== 'claude-code') return 'indeterminate';
    const author = String(role ?? '');
    if (author === 'assistant') return 'agent_syntheses';
    if (author !== 'user') return 'indeterminate';
    return classifyHumanPassageExclusion(content) === null ? 'human_passages' : null;
}

/** #4992 (iv): the POLICY-aware form — what the engine actually carries. */
export function effectiveAuthorshipBin(
    source: string | null | undefined,
    role: string | null | undefined,
    content: string,
    nonHumanForm = false,
): AuthorshipBin | null {
    if (!isAuthorshipBinsEnabled()) return null;
    return classifyAuthorshipBin(source, role, content, nonHumanForm);
}

function getCachedQueryEmbedding(query: string): number[] | null {
    const cached = queryEmbeddingCache.get(query);
    if (cached && Date.now() < cached.expiresAt) {
        return cached.embedding;
    }
    if (cached) queryEmbeddingCache.delete(query);
    return null;
}

function setCachedQueryEmbedding(query: string, embedding: number[]): void {
    if (queryEmbeddingCache.size >= QUERY_EMBEDDING_CACHE_MAX) {
        const oldest = queryEmbeddingCache.keys().next().value;
        if (oldest) queryEmbeddingCache.delete(oldest);
    }
    queryEmbeddingCache.set(query, { embedding, expiresAt: Date.now() + QUERY_EMBEDDING_CACHE_TTL_MS });
}

/**
 * #249/#2167: Retry wrapper with exponential backoff for transient network/timeout errors.
 * Retries on 5xx, abort, timeout, and resource exhaustion (EMFILE).
 * Does NOT retry on 4xx or validation errors.
 * #4880: `retryTimeouts: false` stops retrying an abort/timeout — for a call
 * whose attempt already spent the whole search budget, a retry only multiplies
 * the wait before the fallback (and re-queues the same heavy read on a server
 * that is slow precisely on it). A CONNECT-phase timeout spent no search
 * budget, so it stays retryable.
 */
async function withRetry<T>(fn: () => Promise<T>, retries: number = SEMANTIC_RETRY_COUNT, backoffMs: number = SEMANTIC_RETRY_BACKOFF_MS, retryTimeouts: boolean = true): Promise<T> {
    try {
        return await fn();
    } catch (error) {
        if (retries <= 0) throw error;
        const timeoutRetryable = retryTimeouts ? isAbortOrTimeout(error) : isConnectPhaseTimeout(error);
        const isRetryable = isHttpServerError(error) || timeoutRetryable || isResourceExhausted(error);
        if (!isRetryable) throw error;
        console.warn(`[WARN] #249/#2300: Retrying after transient error (${retries} left): ${error instanceof Error ? error.message : String(error)}`);
        await new Promise(resolve => setTimeout(resolve, backoffMs));
        return withRetry(fn, retries - 1, backoffMs * 2, retryTimeouts);
    }
}

/**
 * #2300: Check if an error is resource exhaustion (EMFILE, ENOMEM, etc.) — eligible for retry.
 */
function isResourceExhausted(error: unknown): boolean {
    if (!(error instanceof Error)) return false;
    const msg = error.message.toLowerCase();
    const code = ((error as any)?.code || '').toUpperCase();
    return code === 'EMFILE' || code === 'ENOMEM' || code === 'ENOSPC' ||
        msg.includes('too many open files') || msg.includes('emfile');
}

/**
 * Check if an error is an HTTP 5xx server error (eligible for circuit breaker).
 * Only activates on real server errors, not generic exceptions.
 */
function isHttpServerError(error: unknown): boolean {
    if (!(error instanceof Error)) return false;
    const msg = error.message;
    return /\b5[0-9]{2}\b/.test(msg) || msg.includes('Bad Gateway') || msg.includes('Service Unavailable') || msg.includes('Gateway Timeout');
}

/**
 * #2063: Check if an error is an AbortError/timeout (not HTTP 5xx but still
 * eligible for circuit breaker — prevents repeated 30s timeouts).
 */
function isAbortOrTimeout(error: unknown): boolean {
    if (!(error instanceof Error)) return false;
    const msg = error.message;
    const code = (error as any)?.code || '';
    return msg.includes('abort') || msg.includes('timeout') || msg.includes('ETIMEDOUT') ||
        msg.includes('This operation was aborted') || code === 'UND_ERR_CONNECT_TIMEOUT';
}

/**
 * #4880: a timeout raised while CONNECTING (undici code on the error or on its
 * `cause`, the shape of `fetch failed`) — no request reached the server, so no
 * search budget was spent and a retry is still worth it.
 */
function isConnectPhaseTimeout(error: unknown): boolean {
    const code = (error as any)?.code;
    const causeCode = (error as any)?.cause?.code;
    return code === 'UND_ERR_CONNECT_TIMEOUT' || causeCode === 'UND_ERR_CONNECT_TIMEOUT';
}

/**
 * #4880: how a failed semantic search should ARM the breaker and be LABELLED.
 * Since ms#1892 the server budget fires before the client abort, so the
 * production Qdrant timeout is `Error("Internal Server Error")` with
 * `status: 500` and the real reason only in `data.status.error` — a message-only
 * test sees neither a 5xx nor a timeout there. The joined reason and the HTTP
 * status are read HERE only: the retry predicates stay message-based on
 * purpose (a server search that spent its whole budget must not be re-queued).
 * `SEARCH_BREAKER_PER_COMPONENT=0` keeps the pre-#4880 message-only reading.
 */
function semanticFailureShape(error: unknown): { tripsBreaker: boolean; isTimeout: boolean } {
    const messageTimeout = isAbortOrTimeout(error);
    const messageServerError = isHttpServerError(error);
    if (!isPerComponentBreakerEnabled()) {
        return { tripsBreaker: messageServerError || messageTimeout, isTimeout: messageTimeout };
    }
    const reason = qdrantServerReason(error);
    const status = (error as any)?.status;
    const isTimeout = messageTimeout || (reason !== null && /timed out|timeout/i.test(reason));
    const isServerError = messageServerError || (typeof status === 'number' && status >= 500);
    return { tripsBreaker: isServerError || isTimeout, isTimeout };
}

/**
 * Reset the circuit breaker state and query embedding cache (for testing).
 * @internal
 */
export function _resetEmbeddingCircuitBreaker(): void {
    lastEmbeddingFailureTime = 0;
    // #4880: both semantic-search breakers are cleared together — a test (or a
    // reset) that leaves the Qdrant breaker armed would leak into the next call.
    lastQdrantFailureTime = 0;
    queryEmbeddingCache.clear();
}

export interface SearchTasksByContentArgs {
    conversation_id?: string;
    search_query: string;
    max_results?: number;
    /** #936: Pagination cursor for broad queries — skip the first N ranked results. Clamped [0, 10000]. */
    offset?: number;
    diagnose_index?: boolean;
    workspace?: string;
    source?: 'roo' | 'claude-code' | 'zoo-code';
    // #636: Advanced filters
    chunk_type?: 'message_exchange' | 'tool_interaction';
    role?: 'user' | 'assistant';
    tool_name?: string;
    has_errors?: boolean;
    model?: string;
    // #636 Phase 2: Temporal filters
    start_date?: string;
    end_date?: string;
    // #636 Phase 3: Convenience filter
    /** Exclude tool calls and tool results, including those stored as message_exchange. */
    exclude_tool_results?: boolean;
    // #1496: When true, propagate semantic errors instead of silently falling
    // back to text search. Used by `roosync_search(action: "semantic")` so the
    // caller gets a clear signal when the embedding backend is down, rather
    // than returning `searchType: "text"` without warning. Default: false
    // (legacy behavior preserved for direct `searchTasks` callers).
    strict_mode?: boolean;
    // #2634: Reset the embedding circuit breaker and force a fresh connection test
    reset_circuit_breaker?: boolean;
}

/**
 * Helper pour tronquer les messages
 */
function truncateMessage(message: string, truncate: number): string {
    if (!message || truncate === 0) {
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
 * #2609 V3 (rubric (a) — coherent passage): how far a boundary snap may scan
 * from the raw window edge before falling back to a word boundary. Bounded so
 * the snippet never drifts far from the requested size.
 */
const SENTENCE_SNAP_SCAN = 160;

/**
 * #2609 V3 (rubric (a) — coherent passage): snap a raw character offset to the
 * nearest sentence boundary within `maxScan` chars, falling back to a word
 * boundary, so the snippet starts/ends on a sentence instead of mid-word.
 * 'forward' finds the first sentence START at/after rawPos; 'backward' finds
 * the position just after the last sentence END at/before rawPos.
 * Returns rawPos unchanged when nothing suitable is found (hard cut, unavoidable).
 */
function snapToSentence(content: string, rawPos: number, direction: 'forward' | 'backward', maxScan: number): number {
    const n = content.length;
    if (direction === 'forward') {
        const limit = Math.min(n, rawPos + maxScan);
        for (let i = Math.max(0, rawPos); i < limit; i++) {
            const ch = content[i];
            if (ch === '\n') return i + 1;
            if ((ch === '.' || ch === '!' || ch === '?') && (i + 1 >= n || /[\s")'\]]/.test(content[i + 1]))) {
                let j = i + 1;
                while (j < limit && /[\s")'\]]/.test(content[j])) j++;
                return Math.min(n, j);
            }
        }
        // Word-boundary fallback: skip the partial word cut at rawPos
        const ws = content.indexOf(' ', rawPos);
        return (ws !== -1 && ws < limit) ? ws + 1 : rawPos;
    } else {
        const limit = Math.max(0, rawPos - maxScan);
        for (let i = Math.min(rawPos, n) - 1; i >= limit; i--) {
            const ch = content[i];
            if (ch === '.' || ch === '!' || ch === '?' || ch === '\n') return i + 1;
        }
        // Word-boundary fallback: cut before the partial word ending at rawPos
        const ws = content.lastIndexOf(' ', Math.min(rawPos, n));
        return (ws !== -1 && ws >= limit) ? ws : rawPos;
    }
}

/**
 * Extract a context snippet centered around the best matching portion of content.
 * Looks for query words in the content and returns surrounding text.
 *
 * #2609 V3 (rubric (a) — coherent passage): window boundaries snap to sentence
 * boundaries (word-boundary fallback) instead of cutting at an arbitrary
 * character offset. A fragment cut mid-sentence forces the agent to re-open the
 * source in grep/Read to understand it — the exact decoupling this Epic targets.
 * The query match always stays inside the window.
 */
function extractSnippet(content: string, query: string, maxChars: number = 600): string {
    if (!content) return '';

    const lowerContent = content.toLowerCase();
    const queryWords = query.toLowerCase().split(/\s+/).filter(w => w.length > 2);

    // Find the position of the first matching query word
    let bestPos = -1;
    for (const word of queryWords) {
        const pos = lowerContent.indexOf(word);
        if (pos !== -1) {
            bestPos = pos;
            break;
        }
    }

    if (bestPos === -1) {
        // No keyword match, return the start of the content
        if (content.length <= maxChars) return content;
        const end = snapToSentence(content, maxChars, 'backward', SENTENCE_SNAP_SCAN);
        return content.substring(0, Math.min(end, maxChars + SENTENCE_SNAP_SCAN)).trim() + '...';
    }

    // Center the snippet around the match
    const halfWindow = Math.floor(maxChars / 2);
    const rawStart = Math.max(0, bestPos - halfWindow);
    const rawEnd = Math.min(content.length, bestPos + halfWindow);
    // #2609 V3: snap to sentence boundaries — clamped so the match never falls out
    let start = rawStart > 0 ? snapToSentence(content, rawStart, 'forward', SENTENCE_SNAP_SCAN) : 0;
    if (start > bestPos) start = Math.min(rawStart, bestPos);
    let end = rawEnd < content.length ? snapToSentence(content, rawEnd, 'backward', SENTENCE_SNAP_SCAN) : content.length;
    if (end <= bestPos) end = Math.min(Math.max(rawEnd, bestPos + 1), content.length);
    let snippet = content.substring(start, end).trim();

    if (start > 0) snippet = '...' + snippet;
    if (end < content.length) snippet = snippet + '...';

    return snippet;
}

/**
 * Interpret a cosine similarity score into a human-readable quality label
 */
function interpretScore(score: number): string {
    if (score >= 0.9) return 'excellent';
    if (score >= 0.75) return 'good';
    if (score >= 0.6) return 'moderate';
    if (score >= 0.4) return 'weak';
    return 'marginal';
}

/**
 * Format a timestamp as relative time (e.g., "2d ago", "5h ago")
 */
function formatRelativeTime(timestamp: string | undefined): string {
    if (!timestamp) return '';
    try {
        const date = new Date(timestamp);
        if (isNaN(date.getTime())) return '';
        const now = new Date();
        const diffMs = now.getTime() - date.getTime();
        const diffHours = Math.floor(diffMs / 3600000);
        const diffDays = Math.floor(diffHours / 24);
        if (diffDays > 30) return date.toISOString().split('T')[0];
        if (diffDays > 0) return `${diffDays}d ago`;
        if (diffHours > 0) return `${diffHours}h ago`;
        return 'recent';
    } catch {
        return '';
    }
}

// #1244 Couche 2.1 — parseFilterDate / isWithinDateRange factorises dans
// `src/utils/date-filters.ts` pour reutilisation par list-conversations,
// conversation-browser, summarize, etc. Importes en haut du fichier.

interface RawSearchResult {
    taskId: string;
    score: number;
    machineOutputKind?: MachineOutputKind | null;
    machineMalusApplied?: boolean;
    /**
     * #4939: the harness envelope this chunk opens with, or null/absent for ordinary
     * text. Deliberately separate from `machineOutputKind`: the two classes are
     * de-ranked independently, and only the machine one can be dropped by
     * `exclude_tool_results`.
     */
    harnessTurnKind?: HarnessTurnKind | null;
    /**
     * #4992: the agent REPORT this chunk opens with, or null/absent for ordinary
     * text. A third class beside machine output and harness turns: agent-authored
     * prose that reports a cycle instead of taking a decision. De-ranked like the
     * other two and, like them, never dropped from the index.
     */
    agentReportKind?: AgentReportKind | null;
    /**
     * #4992 (a)/(iii): `assistant_turn` when this chunk is agent-authored prose
     * (the payload's role is `assistant`) and no stronger class already
     * recognised it, or null/absent for a human turn. PROVENANCE only: carried
     * for the q4 rubric, never a de-rank and never a dropped chunk (decision
     * (iii), ai-01 2026-12-14).
     */
    assistantTurnKind?: AssistantTurnKind | null;
    /**
     * #4992 (iv): the authorship bin derived from the payload's `source` and
     * `role` — `human_passages` / `agent_syntheses` / `indeterminate` — or null
     * when a deterministic marker proves the turn is neither (tool output,
     * harness envelope). Carried for the q4 rubric and the diagnostic;
     * PROVENANCE only, never a score.
     */
    authorshipBin?: AuthorshipBin | null;
    /**
     * Set only on split continuations (part > 1); absent means the chunk is whole.
     * 'tool_result' = the parent chunk IS machine output (any recognised kind -
     * the exact kind travels in machineOutputKind); 'not_tool_result' = the parent
     * is PROVEN prose (the classifier returned null); 'unknown' = provenance
     * unresolved (fail-closed, never certified human).
     */
    toolContinuationStatus?: 'tool_result' | 'not_tool_result' | 'unknown';
    originalChunkId?: string;
    chunkIndex?: number;
    content: string;
    snippet: string;
    relevance: string;
    // #2609 V3 (rubric (b) — handle): ready-to-execute re-expansion command.
    // The Epic's failure mode was "a panel pointing at a file group": the agent
    // had a pointer but still had to grep to use it. This is the executable
    // counterpart — conversation_browser view, pre-windowed around the hit.
    drill_down: {
        tool: 'conversation_browser';
        action: 'view';
        task_id: string;
        // #5998 — l'ancre est l'HORODATAGE du message cité, pas un indice.
        //
        // Les deux côtés numérotent différemment et aucun indice ne se
        // convertit : la recherche indexe les LIGNES JSONL retenues
        // (message_index 1-based, ChunkExtractor), la vue découpe la SÉQUENCE
        // rendue (messages + actions, triée par horodatage, 0-based). Les deux
        // numérotations divergent d'autant que la session contient des
        // messages vides (la recherche les saute) et des tool_use (la vue en
        // fait une entrée de plus) — mesuré le 30/12 sur 2 paires : le pointeur
        // désignait un autre passage (#5998).
        //
        // L'horodatage est l'identité que les deux côtés partagent : il est dans
        // le payload Qdrant, dans la séquence du store et dans le squelette
        // local. `view` l'accepte via `messageTimestamp` (#5998).
        messageTimestamp?: string;
        // #5998 — demi-fenêtre que la vue applique autour de l'ancre.
        window?: number;
    };
    metadata: {
        chunk_id: string | undefined;
        chunk_type: string | undefined;
        workspace: string | undefined;
        task_title: string;
        role: string | undefined;
        timestamp: string | undefined;
        relative_time: string;
        message_position: string | undefined;
        // #2609 V3: raw ints (query-ready) in addition to the display string —
        // message_position alone cannot drive a conversation_browser call.
        // #5998: message_index is the SEARCH numbering (the indexed JSONL
        // lines, 1-based). It is NOT a view pointer — the view numbers the
        // rendered sequence differently. The pointer is drill_down.
        message_index: number | undefined;
        total_messages: number | undefined;
        host_os: string;
        // #636: Enriched metadata
        source: string | undefined;
        tool_name: string | undefined;
        model: string | undefined;
        has_error: boolean | undefined;
    };
}

// #2609 V3: half-window (messages) around the hit for the drill_down handle.
const DRILL_DOWN_WINDOW = 3;

/**
 * #2609 V3 (rubric (b) — handle): build the conversation_browser re-expansion
 * command for a hit.
 *
 * #5998 — the handle is anchored by TIMESTAMP, not by index. The search index
 * (message_index) counts the JSONL lines that were indexed; the view index
 * (messageStart) slices the rendered sequence (messages + tool actions, sorted
 * by timestamp, 0-based). The two numberings diverge and neither converts into
 * the other — measured on 2 pairs on 30/12, the pointer opened another passage
 * (#5998). The timestamp is the identity both sides share, so the handle
 * carries it and the view resolves it (conversation_browser `messageTimestamp`).
 *
 * Without a timestamp the handle degrades to the task level: better a handle
 * that opens the conversation than one that opens the wrong message.
 */
function buildDrillDown(taskId: string, anchorTimestamp: string | undefined): RawSearchResult['drill_down'] {
    const drill: RawSearchResult['drill_down'] = {
        tool: 'conversation_browser',
        action: 'view',
        // #6058: a part of a long conversation is an index identifier; the view opens
        // the conversation, and the timestamp below finds the message in it.
        task_id: conversationIdOf(taskId),
    };
    if (anchorTimestamp) {
        drill.messageTimestamp = anchorTimestamp;
        drill.window = DRILL_DOWN_WINDOW;
    }
    return drill;
}

// #2609 V3 (rubric (c) — surrounding context): adjacent conversation turn.
interface ConversationTurnExcerpt {
    role: string;
    message_index: number;
    timestamp: string | undefined;
    excerpt: string;
}

interface GroupedTask {
    taskId: string;
    task_title: string;
    workspace: string | undefined;
    host_os: string;
    best_score: number;
    relevance: string;
    // #636: Enriched task-level metadata
    source: string | undefined;
    model: string | undefined;
    // #636 Phase 2: Conversation-level statistics
    conversation_stats?: {
        total_messages: number;
        workspace: string | undefined;
        last_activity: string | undefined;
    };
    // #2609 V3 (rubric (c) — surrounding context): turns adjacent to the best
    // chunk, so a "decision" hit carries the turn that motivated it. Absent
    // when the anchor point lacks message_index or the scroll failed (non-blocking).
    conversation_context?: {
        before_turn?: ConversationTurnExcerpt;
        after_turn?: ConversationTurnExcerpt;
    };
    chunks: Array<{
        score: number;
        relevance: string;
        snippet: string;
        machine_output_kind?: MachineOutputKind | null;
        // #4939: carried so the passage-slot composition can exclude a harness turn
        // from the slots reserved for human-authored passages (the snippet may start
        // anywhere, so re-classifying it there would miss the opening).
        harness_turn_kind?: HarnessTurnKind | null;
        // #4992: carried so the passage-slot composition can exclude an agent
        // REPORT from the slots reserved for human-authored passages (the snippet
        // may start anywhere, so re-classifying it there would miss the opening).
        agent_report_kind?: AgentReportKind | null;
        // #4992 (a)/(iii): carried so the q4 rubric can tell an assistant turn
        // from a human-authored passage (the snippet is cut around the query;
        // the role is not reliably in it, so the carried kind is read instead).
        // Provenance only — the passage-slot composition ignores it (decision (iii)).
        assistant_turn_kind?: AssistantTurnKind | null;
        // #4992 (iv): the authorship bin derived from the author (source + role)
        // and the deterministic envelopes — carried for the q4 rubric and the
        // diagnostic. Absent when a marker proves the turn is neither human nor
        // agent prose (tool output, harness envelope).
        authorship_bin?: AuthorshipBin | null;
        tool_continuation_status?: RawSearchResult['toolContinuationStatus'];
        chunk_type: string | undefined;
        role: string | undefined;
        relative_time: string;
        message_position: string | undefined;
        // #2609 V3 (rubric (b)): raw handle fields threaded to the rendered output.
        // #5998: message_index is the SEARCH numbering — the pointer is
        // drill_down (timestamp anchor).
        message_index: number | undefined;
        drill_down: RawSearchResult['drill_down'];
        // #636: Enriched chunk-level metadata
        tool_name: string | undefined;
        has_error: boolean | undefined;
        // #2766 (SDDD echo pollution): count of exact-duplicate chunks (cross- or
        // intra-task) collapsed into this representative. Absent = 0 (unique).
        duplicate_count?: number;
    }>;
}

interface ToolContinuationDiagnostics {
    classified: number;
    unresolved: string[];
    /**
     * #4992: continuations that inherited their parent's harness envelope, by
     * kind — the malus is applied where the kind is carried, these counts feed
     * the `harness_turn_malus` report.
     */
    harnessCarried: Partial<Record<HarnessTurnKind, number>>;
    /** #4992: same, for the parent's agent REPORT (`agent_report_malus`). */
    agentReportCarried: Partial<Record<AgentReportKind, number>>;
}

/**
 * #5822: a candidate the machine-output filter dropped, kept as a lead. Only the
 * strongest few reach the report, and only on a page with no certified human
 * passage — enough to say "what you asked for was read and was machine output",
 * never a passage body.
 */
interface DroppedLead {
    task_id: string;
    message_index?: number;
    workspace?: string;
    kind: MachineOutputKind;
    score: number;
}

/** #5822: how many dropped leads the no-human-passage advisory surfaces. */
const DROPPED_LEAD_LIMIT = 3;

/**
 * roo-extensions#6076: the call that reads a dropped lead again — the SAME call
 * with `exclude_tool_results: false`. Every search parameter the call reached
 * the handler with is echoed as received, none is re-derived, so the second call
 * reads what the first one read (an absent `max_results` is the default on
 * both; through `roosync_search` a value arrives already clamped, and is
 * repeated as such). What `roosync_search` does not expose is not echoed.
 * Returns the text a caller copies and the object a program passes.
 */
export function buildDroppedLeadRerun(
    args: SearchTasksByContentArgs,
): { call: string; args: Record<string, unknown> } {
    const passed: Record<string, unknown> = { search_query: args.search_query };
    if (args.workspace !== undefined) passed.workspace = args.workspace;
    if (args.max_results !== undefined) passed.max_results = args.max_results;
    if (args.conversation_id) passed.conversation_id = args.conversation_id;
    if (args.offset) passed.offset = args.offset;
    if (args.source) passed.source = args.source;
    if (args.chunk_type) passed.chunk_type = args.chunk_type;
    if (args.role) passed.role = args.role;
    if (args.tool_name) passed.tool_name = args.tool_name;
    if (args.has_errors !== undefined) passed.has_errors = args.has_errors;
    if (args.model) passed.model = args.model;
    if (args.start_date) passed.start_date = args.start_date;
    if (args.end_date) passed.end_date = args.end_date;
    const rerun = { ...passed, exclude_tool_results: false };
    const call = `roosync_search({ ${Object.entries({ action: 'semantic', ...rerun })
        .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
        .join(', ')} })`;
    return { call, args: rerun };
}

/** roo-extensions#6076: a dropped lead that scores above the best group served. */
export interface DroppedLeadAdvisory {
    reason: 'dropped_lead_outscores_page';
    /** One sentence of its own: the lead, the message, the two scores, the call to run again. */
    message: string;
    task_id: string;
    message_index?: number;
    workspace?: string;
    kind: MachineOutputKind;
    /** The score the no-human-passage advisory already reports for this lead. */
    score: number;
    /** `null` when the page serves no group: every candidate read was dropped. */
    best_served_score: number | null;
    /** The same call with `exclude_tool_results: false`. */
    rerun: { call: string; args: Record<string, unknown> };
}

/**
 * roo-extensions#6076: a candidate the machine-output filter dropped that scores
 * ABOVE the best group served. Measured 01/01 on the call of the issue (replay on
 * the build of `9dc57481`): the page served 6 groups, best 0.7541, and named its
 * strongest dropped lead only inside `human_passage_advisory.dropped_leads`
 * (0.8400, a tool result of `…b374cf72…#unit-3`, message 22978) — with nothing
 * that said it beat the page. The second call it points at (`exclude_tool_results:
 * false`) held the answer at rank 4, in ANOTHER task than the lead: the sentence
 * leads to the right second call, not straight to the answer.
 *
 * The two scores are the ones the report already carries: the lead's, as
 * `dropped_leads` records it, and the page's best `best_score`. The rule does not
 * depend on the authorship bins and speaks on a page that holds a certified human
 * passage too (the #5822 advisory is silent there). A page whose best group beats
 * every dropped lead gets nothing. On an empty page there is no group to beat:
 * the strongest lead is named.
 */
export function buildDroppedLeadAdvisory(
    droppedLeads: readonly DroppedLead[],
    bestServedScore: number | null,
    args: SearchTasksByContentArgs,
): DroppedLeadAdvisory | null {
    if (droppedLeads.length === 0) return null;
    const lead = droppedLeads.reduce((top, item) => (item.score > top.score ? item : top));
    if (bestServedScore !== null && !(lead.score > bestServedScore)) return null;
    const rerun = buildDroppedLeadRerun(args);
    const against = bestServedScore === null
        ? 'against no group served (the page is empty)'
        : `against the best group served (${bestServedScore.toFixed(4)})`;
    const message = `A candidate dropped as machine output scores above every group on this page: `
        + `${lead.task_id}${lead.message_index !== undefined ? `, message ${lead.message_index}` : ''} `
        + `(${lead.kind}, ${lead.score.toFixed(4)}) ${against}; `
        + `to read it, run again: ${rerun.call}.`;
    return {
        reason: 'dropped_lead_outscores_page',
        message,
        task_id: lead.task_id,
        ...(lead.message_index !== undefined ? { message_index: lead.message_index } : {}),
        ...(lead.workspace !== undefined ? { workspace: lead.workspace } : {}),
        kind: lead.kind,
        score: lead.score,
        best_served_score: bestServedScore,
        rerun,
    };
}

/**
 * Part 1 of each split message read so far, by point id; `null` = looked up and
 * not readable. Shared by the refill pre-pass and `classifyToolContinuations`,
 * so a parent is read from Qdrant once per search (#5791).
 */
type ContinuationParents = Map<string, Record<string, any> | null>;

async function readContinuationParents(
    parentIds: string[], qdrant: any, collectionName: string, parentPayloads: ContinuationParents
): Promise<void> {
    const missing = [...new Set(parentIds)].filter(id => !parentPayloads.has(id));
    if (missing.length === 0) return;
    for (const id of missing) parentPayloads.set(id, null);
    try {
        const points = await qdrant.retrieve(collectionName, {
            ids: missing,
            // #2609 review (MAJOR 1): 'chunk_type' is required to classify the
            // parent with the SAME classifier as every other chunk.
            // #4992: 'role' — the agent-report classifier never reads the form
            // alone; the parent's role is what tells a report from a human turn.
            // #5367: 'harness_turn_kind' — a harness-written user turn (command
            // body, skill body, …) is a property of the WHOLE message and its
            // part 1 carries the kind; without it a continuation of a command body
            // could only be certified human prose.
            // #4992 (iv): 'source' — the authorship bin of a continuation is its
            // parent's, source included. One message, one provenance: the source
            // read here is the one stored on the parent point, never the one the
            // continuation fragment carries.
            with_payload: { include: ['content', 'content_summary', 'chunk_index', 'chunk_type', 'role', 'harness_turn_kind', 'source'] },
            with_vector: false,
        });
        for (const point of points ?? []) {
            if (point.payload?.chunk_index !== 1) continue;
            parentPayloads.set(String(point.id), point.payload);
        }
    } catch (error) {
        console.warn('[WARN] #2609: tool-output continuation provenance unavailable:', error instanceof Error ? error.message : String(error));
    }
}

/** Part-1 point id of a raw ANN point that is part 2+ of a split message, else null. */
function continuationParentId(payload: any): string | null {
    return typeof payload?.original_chunk_id === 'string'
        && typeof payload?.chunk_index === 'number' && payload.chunk_index > 1
        && payload?.chunk_type !== 'tool_interaction'
        ? splitChunkId(payload.original_chunk_id, 1)
        : null;
}

/** Text of a part 1; empty proves nothing and leaves its continuations unresolved. */
function continuationParentText(parent: Record<string, any>): string {
    return String(parent.content ?? parent.content_summary ?? '');
}

/** The one verdict on a part 1, shared by the refill pre-pass and the final filter. */
function continuationParentMachineKind(parent: Record<string, any>): MachineOutputKind | null {
    const text = continuationParentText(parent);
    return text ? classifyMachineOutput(parent.chunk_type, text) : null;
}

async function classifyToolContinuations(
    results: RawSearchResult[], qdrant: any, collectionName: string, parentPayloads: ContinuationParents
): Promise<ToolContinuationDiagnostics> {
    const candidates = results.filter(r =>
        r.originalChunkId && (r.chunkIndex ?? 1) > 1
        && r.metadata.chunk_type !== 'tool_interaction'
        && !r.machineOutputKind
    );
    const diagnostics: ToolContinuationDiagnostics = {
        classified: 0, unresolved: [], harnessCarried: {}, agentReportCarried: {},
    };
    if (candidates.length === 0) return diagnostics;

    const parents = new Map<string, RawSearchResult[]>();
    for (const result of candidates) {
        const parentId = splitChunkId(result.originalChunkId!, 1);
        const siblings = parents.get(parentId) ?? [];
        siblings.push(result);
        parents.set(parentId, siblings);
    }

    await readContinuationParents([...parents.keys()], qdrant, collectionName, parentPayloads);
    for (const [parentId, siblings] of parents) {
        const payload = parentPayloads.get(parentId);
        if (!payload) continue;
        const original = continuationParentText(payload);
        // #2609 review (MAJOR 1): the parent is classified with the SAME
        // classifier as any other chunk. The marker-only test could not see a
        // dense JSON parent nor an <environment_details> block, so those
        // continuations were certified 'not_tool_result' (i.e. human) and the
        // golden gates counted them as human-authored passages. An empty parent
        // proves nothing: it stays unresolved ('unknown', fail-closed).
        const parentKind = continuationParentMachineKind(payload);
        // #4992: a harness envelope and an agent REPORT are properties of the
        // WHOLE message, and only its first part opens with them. Provenance
        // resolved the parent as "not machine output" and stopped there, so a
        // continuation of a compaction summary was certified human-authored
        // prose (measured live 07/12: part 3 of a compaction summary of the
        // #4992 bench task was returned as the TOP passage, with no kind).
        // The continuation inherits the kind the parent was recognised by,
        // under the same policy switch as every other consumer.
        const parentHarnessKind = original ? effectiveHarnessTurnKindOf(payload.harness_turn_kind, original) : null;
        const parentAgentReportKind = original ? effectiveAgentReportKind(original, payload.role) : null;
        // #4992 (a)/(iii): authorship is a property of the WHOLE message as
        // well: the continuation is judged on its parent's role (part 1 of
        // the same message) — a continuation carries no role of its own to
        // consult. The kind is CARRIED for provenance only: no score change,
        // so the rendered output stays that of `main`. When a stronger class
        // already recognised the parent (machine output, harness envelope,
        // agent report) the chunk is already labelled once.
        const parentAssistantKind = (original && parentKind === null && !parentHarnessKind && !parentAgentReportKind)
            ? effectiveAssistantTurnKind(payload.role)
            : null;
        for (const result of siblings) {
            if (!original) continue;
            // 'not_tool_result' is reserved for a PROVEN non-machine parent
            // (the classifier returned null). Any recognised machine output is
            // 'tool_result'; its exact kind travels in machineOutputKind.
            result.toolContinuationStatus = parentKind === null ? 'not_tool_result' : 'tool_result';
            if (parentKind) result.machineOutputKind = parentKind;
            // #4992: carried kinds. A chunk already recognised by its own
            // opening keeps its own kind (and the malus it already paid).
            if (parentHarnessKind && !result.harnessTurnKind) {
                result.harnessTurnKind = parentHarnessKind;
                result.score *= HARNESS_TURN_MALUS_FACTOR;
                result.relevance = interpretScore(result.score);
                diagnostics.harnessCarried[parentHarnessKind] = (diagnostics.harnessCarried[parentHarnessKind] ?? 0) + 1;
            }
            if (parentAgentReportKind && !result.agentReportKind) {
                result.agentReportKind = parentAgentReportKind;
                result.score *= AGENT_REPORT_MALUS_FACTOR;
                result.relevance = interpretScore(result.score);
                diagnostics.agentReportCarried[parentAgentReportKind] = (diagnostics.agentReportCarried[parentAgentReportKind] ?? 0) + 1;
            }
            if (result.assistantTurnKind && (parentKind || parentHarnessKind || parentAgentReportKind)) {
                // ONE CLASS, ONE PROVENANCE, on this path too. Read alone, the
                // continuation's opening is prose written in the assistant role,
                // so it earned the authorship kind where the results were mapped;
                // its parent just proved a stronger origin (part 2+ of a split
                // cycle report is the measured case). The chunk is labelled by
                // that class alone, as its part 1 is.
                result.assistantTurnKind = null;
            } else if (parentAssistantKind && !result.assistantTurnKind
                && !result.machineOutputKind && !result.harnessTurnKind && !result.agentReportKind) {
                // Provenance only: the kind travels, the score does not move.
                // A continuation that earned a STRONGER class of its own at the
                // mapping (its own opening reads as a report, a compaction
                // summary, or machine output) keeps that class alone — one
                // chunk, one non-human origin, counted once. Inheriting the
                // parent's authorship kind here would label the chunk twice
                // and inflate `assistant_turn_provenance.carried` (P2 of the
                // independent review of ms#2174).
                result.assistantTurnKind = parentAssistantKind;
            }
            // #4992 (iv): authorship is a property of the WHOLE message on
            // this path too — a continuation carries no opening of its own
            // to test, so its bin is the parent's (part 1), read from the
            // parent's role and content. Source, role and content are the
            // parent's THREE TOGETHER: mixing the fragment's source with the
            // parent's role promoted a parent text on the strength of another
            // message's provenance (P3 of the NanoClaw review of ms#2185).
            // In practice the two agree — `splitChunk` spreads the
            // message-level `source` and `role` into every part — but the
            // parent is the reference, and a parent whose source was not
            // retrieved stays `indeterminate` (fail-closed).
            // #5822: a parent the FORM classes recognised (machine output, harness
            // turn, agent report) does not become a human passage by being quoted
            // whole in a continuation's payload — the same honesty rule as at the
            // mapping (D1). Only the parent's own kinds count: the continuation's
            // class was earned at the mapping from its own opening.
            const parentNonHuman = parentKind !== null || parentHarnessKind !== null
                || parentAgentReportKind !== null
                // the chunk's OWN opening may also have earned a non-human class
                // at the mapping: one chunk, one non-human origin, counted once.
                || result.machineOutputKind !== null || result.harnessTurnKind !== null
                || result.agentReportKind !== null;
            result.authorshipBin = effectiveAuthorshipBin(
                payload.source, payload.role, original, parentNonHuman,
            );
            diagnostics.classified++;
        }
    }

    for (const result of candidates) {
        if (!result.toolContinuationStatus) {
            result.toolContinuationStatus = 'unknown';
            // #4992 (iv): an unresolved continuation has no certifiable author
            // either — fail-closed, like its status. Under the SAME switch as
            // every other write of the bin: this function still runs with the
            // bins off (the machine-output malus is on by default), and nothing
            // must be carried then (P2 of the NanoClaw review of ms#2185).
            if (isAuthorshipBinsEnabled()) result.authorshipBin = 'indeterminate';
            diagnostics.unresolved.push(result.metadata.chunk_id ?? result.originalChunkId ?? result.taskId);
        }
    }
    return diagnostics;
}

// #5801: ISO timestamp of the point a chunk was built from. Kept beside the
// chunk, not on it: the groups are serialized whole into the tool output, and
// `relative_time` is a display string ("3d ago") that cannot be read back.
const chunkPointTimestamps = new WeakMap<object, string>();
function rememberPointTimestamp(chunk: object | undefined, timestamp: unknown): void {
    if (chunk && typeof timestamp === 'string' && timestamp) chunkPointTimestamps.set(chunk, timestamp);
}

/**
 * Deduplicate and group results by task_id, keeping the best-scoring chunks per task.
 */
function groupResultsByTask(results: RawSearchResult[]): GroupedTask[] {
    const taskMap = new Map<string, GroupedTask>();

    for (const r of results) {
        const existing = taskMap.get(r.taskId);
        if (existing) {
            existing.chunks.push({
                score: r.score,
                relevance: r.relevance,
                snippet: r.snippet,
                ...(r.machineOutputKind ? { machine_output_kind: r.machineOutputKind } : {}),
                ...(r.harnessTurnKind ? { harness_turn_kind: r.harnessTurnKind } : {}),
                ...(r.agentReportKind ? { agent_report_kind: r.agentReportKind } : {}),
                ...(r.assistantTurnKind ? { assistant_turn_kind: r.assistantTurnKind } : {}),
                ...(r.authorshipBin ? { authorship_bin: r.authorshipBin } : {}),
                ...(r.toolContinuationStatus ? { tool_continuation_status: r.toolContinuationStatus } : {}),
                chunk_type: r.metadata.chunk_type,
                role: r.metadata.role,
                relative_time: r.metadata.relative_time,
                message_position: r.metadata.message_position,
                message_index: r.metadata.message_index,
                drill_down: r.drill_down,
                tool_name: r.metadata.tool_name,
                has_error: r.metadata.has_error,
            });
            rememberPointTimestamp(existing.chunks[existing.chunks.length - 1], r.metadata.timestamp);
            if (r.score > existing.best_score) {
                existing.best_score = r.score;
                existing.relevance = r.relevance;
            }
        } else {
            taskMap.set(r.taskId, {
                taskId: r.taskId,
                task_title: r.metadata.task_title,
                workspace: r.metadata.workspace,
                host_os: r.metadata.host_os,
                best_score: r.score,
                relevance: r.relevance,
                source: r.metadata.source,
                model: r.metadata.model,
                chunks: [{
                    score: r.score,
                    relevance: r.relevance,
                    snippet: r.snippet,
                    ...(r.machineOutputKind ? { machine_output_kind: r.machineOutputKind } : {}),
                    ...(r.harnessTurnKind ? { harness_turn_kind: r.harnessTurnKind } : {}),
                    ...(r.agentReportKind ? { agent_report_kind: r.agentReportKind } : {}),
                    ...(r.assistantTurnKind ? { assistant_turn_kind: r.assistantTurnKind } : {}),
                    ...(r.authorshipBin ? { authorship_bin: r.authorshipBin } : {}),
                    ...(r.toolContinuationStatus ? { tool_continuation_status: r.toolContinuationStatus } : {}),
                    chunk_type: r.metadata.chunk_type,
                    role: r.metadata.role,
                    relative_time: r.metadata.relative_time,
                    message_position: r.metadata.message_position,
                    message_index: r.metadata.message_index,
                    drill_down: r.drill_down,
                    tool_name: r.metadata.tool_name,
                    has_error: r.metadata.has_error,
                }],
            });
            rememberPointTimestamp(taskMap.get(r.taskId)!.chunks[0], r.metadata.timestamp);
        }
    }

    // Align chunks with the group's adjusted best_score: the first chunk is the
    // handle rendered by consumers, so ANN arrival order must not hide the best
    // passage behind a same-task fragment or machine output.
    for (const group of taskMap.values()) {
        group.chunks.sort((a, b) => b.score - a.score);
    }
    // Sort tasks by best score descending
    return Array.from(taskMap.values()).sort((a, b) => b.best_score - a.best_score);
}

/**
 * #2766 (SDDD echo pollution): cross-task content dedup.
 *
 * `groupResultsByTask` (#3043 diversify) keys by `taskId`, so chunks that are
 * byte-identical but live in DIFFERENT tasks survive as distinct groups.
 * Measured at ~16.1% of returned chunks (po-2024 c.154: 40/249 across 12
 * queries), and 19/40 of those duplicates are cross-taskId — invisible to #947
 * (which dedups same-task) and to the per-task cap (each survives as its own
 * group). This collapses them.
 *
 * Runs AFTER groupResultsByTask + per-task cap, on the
 * already ANN-ordered, budget-bounded set: a single O(n) pass with a Map keyed
 * by exact snippet text. The first occurrence (best-ranked in ANN order —
 * effectively best-scored, since exact-duplicate content shares an embedding
 * neighborhood) is the representative; later exact-duplicate chunks are dropped
 * and the representative's `duplicate_count` is incremented, so the pollution
 * signal is preserved rather than erased by the fix. Groups emptied by dedup
 * are pruned (their only content was already shown by a better-ranked task).
 *
 * Orthogonal to #947 / #3043 by construction: those operate within a task;
 * this operates across tasks.
 *
 * Flags (read at call time so tests can toggle them post-import):
 *   SEARCH_DEDUP_ENABLED=0   → disable entirely (rollback / A-B).
 *   SEARCH_DEDUP_NORMALIZE=1 → key on trim+lowercase+collapse-ws instead of the
 *     raw snippet, to catch near-identical chunks. OFF by default: at a measured
 *     median of 159 chars, normalization would fuse legitimately distinct chunks
 *     that merely share a prefix. Enable only if a residual is measured.
 */
export function dedupGroupedChunksByContent(groups: GroupedTask[]): {
    duplicates_removed: number;
    groups_pruned: number;
    mode: 'exact' | 'normalized';
    enabled: boolean;
} {
    if (process.env.SEARCH_DEDUP_ENABLED === '0') {
        return { duplicates_removed: 0, groups_pruned: 0, mode: 'exact', enabled: false };
    }
    const normalize = process.env.SEARCH_DEDUP_NORMALIZE === '1';
    const mode: 'exact' | 'normalized' = normalize ? 'normalized' : 'exact';
    // Map: content key → the representative chunk itself (a direct reference).
    // #2766 hardening (ai-01 c.156): store the chunk REFERENCE, never indices.
    // The first iteration stored {groupIdx, chunkIdx} where chunkIdx was an index
    // into `surviving` (the array under construction), but the lookup indexed
    // `groups[gi].chunks` — which is still the ORIGINAL array mid-loop for
    // intra-group duplicates (group.chunks = surviving runs only after the inner
    // loop). If a chunk before the representative was itself a dropped duplicate,
    // surviving and original diverge and duplicate_count landed on the wrong chunk.
    // Unreachable while DIVERSIFY_MAX_CHUNKS_PER_TASK=2 (≤2 chunks/group), but it
    // would resurface — and lie as a measurement — the day the cap rises. A direct
    // reference makes the index arithmetic (and its bug class) impossible.
    const seen = new Map<string, GroupedTask['chunks'][number]>();
    let duplicates_removed = 0;

    for (const group of groups) {
        // Rebuild the chunk array without duplicates of earlier (better-ranked) chunks.
        const surviving: typeof group.chunks = [];
        for (const chunk of group.chunks) {
            const key = normalize
                ? chunk.snippet.trim().toLowerCase().replace(/\s+/g, ' ')
                : chunk.snippet;
            // Empty snippet: cannot dedup meaningfully — keep (never drop a real hit on a blank key).
            if (!key) {
                surviving.push(chunk);
                continue;
            }
            const rep = seen.get(key);
            if (rep) {
                // Duplicate of an already-kept representative: drop this chunk and
                // bump the representative's duplicate_count (preserves the signal).
                rep.duplicate_count = (rep.duplicate_count || 0) + 1;
                duplicates_removed++;
            } else {
                seen.set(key, chunk);
                surviving.push(chunk);
            }
        }
        group.chunks = surviving;
    }

    // Prune groups that lost every chunk to dedup (their content was already
    // shown by a better-ranked task — keeping them would be pure noise).
    let groups_pruned = 0;
    if (duplicates_removed > 0) {
        const before = groups.length;
        for (let i = groups.length - 1; i >= 0; i--) {
            if (groups[i].chunks.length === 0) {
                groups.splice(i, 1);
            }
        }
        groups_pruned = before - groups.length;
    }

    return { duplicates_removed, groups_pruned, mode, enabled: true };
}

/**
 * #5853 point 2 (ai-01, 27/12): how many groups the page will REALLY keep.
 *
 * The refill loop used to stop on the number of TASKS the window happened to
 * touch. A window whose groups are emptied by the content dedup (#2766) could
 * count 40 tasks, the page kept 30 groups, and the loop stopped with rounds
 * left: the page was short of the budget it had been asked for, and the
 * reading said it was complete.
 *
 * This counts what the page keeps, in the page's own order:
 *   1. the groups of the ranked window — every task the window touched, in
 *      best-score order (the page's cut runs AFTER its dedup, so the dedup
 *      sees the whole list, not a slice of it);
 *   2. the per-task chunk cap (#3043) applied to each group;
 *   3. the same content dedup the page applies — a group whose every chunk is
 *      a duplicate of a better-ranked group is pruned there, and pruned here;
 *   4. the page's own budget: it keeps at most `pageSize` groups.
 *
 * Two limits, stated rather than hidden:
 *   - the ranking uses the window's own scores; the page ranks on the
 *     post-malus scores, which can move a group across the slice boundary;
 *   - the promotions the page makes from its passage pool are NOT counted
 *     (they can only ADD groups), so this count errs low, never high.
 *
 * Exported for the unit suite: the loop's stop is a measurement, it must be
 * verifiable without a Qdrant.
 */
export function countGroupsKeptByPage(
    points: any[],
    query: string,
    pageSize: number,
    maxChunksPerTask: number = DIVERSIFY_MAX_CHUNKS_PER_TASK,
): number {
    if (pageSize <= 0 || !Array.isArray(points) || points.length === 0) return 0;
    const dedupEnabled = process.env.SEARCH_DEDUP_ENABLED !== '0';
    const normalize = process.env.SEARCH_DEDUP_NORMALIZE === '1';
    interface WindowGroup { best: number; chunks: { score: number; content: string }[] }
    const byTask = new Map<string, WindowGroup>();
    for (const point of points) {
        const taskId = String(point?.payload?.task_id ?? 'unknown');
        const score = typeof point?.score === 'number' ? point.score : 0;
        const content = String(point?.payload?.content || point?.payload?.content_summary || '');
        const group = byTask.get(taskId);
        if (!group) {
            byTask.set(taskId, { best: score, chunks: [{ score, content }] });
        } else {
            group.chunks.push({ score, content });
            if (score > group.best) group.best = score;
        }
    }
    // The page's cut runs AFTER the dedup (SEARCH_CUT_AFTER_DEDUP), so the
    // dedup is applied to the WHOLE ranked list here too — not to the first
    // `pageSize` groups — and the page keeps the first groups that SURVIVED
    // it. The count is therefore the number of surviving groups, capped at
    // the page's budget.
    const ranked = Array.from(byTask.values())
        .sort((a, b) => b.best - a.best);
    if (!dedupEnabled) return Math.min(pageSize, ranked.length);
    const seen = new Set<string>();
    let kept = 0;
    for (const group of ranked) {
        const chunks = [...group.chunks]
            .sort((a, b) => b.score - a.score)
            .slice(0, maxChunksPerTask);
        let alive = false;
        for (const chunk of chunks) {
            const snippet = extractSnippet(chunk.content, query);
            const key = normalize
                ? snippet.trim().toLowerCase().replace(/\s+/g, ' ')
                : snippet;
            // An empty snippet cannot be a duplicate: it is never dropped
            // (same rule as the page's dedup).
            if (!key) { alive = true; continue; }
            if (seen.has(key)) continue;
            seen.add(key);
            alive = true;
        }
        if (alive) kept++;
        // The page keeps at most `pageSize` groups: once that many survived,
        // the count is settled — and the early exit keeps the loop cheap.
        if (kept >= pageSize) return pageSize;
    }
    return kept;
}

/**
 * #3043 (SDDD #2766) + #956 résiduel (ai-01 c.160 Item 4): cap the chunk array per
 * grouped task so no single task monopolizes the result budget, and report how often
 * the cap binds. Extracted to a unit-testable helper — parallel to
 * dedupGroupedChunksByContent — so the cap behavior is verifiable at ANY value
 * (including the higher caps we may evaluate against the baseline) without driving
 * the full Qdrant-backed handler.
 *
 * Mutates each group's `chunks` in place (truncates to `cap`) and returns counts:
 *   - truncated_groups: how many groups had more chunks than the cap
 *   - chunks_capped:    total chunks dropped across all truncated groups
 * Both are 0 when the cap never binds (the common query) → quiet in the report.
 */
export function applyDiversifyCap(groups: GroupedTask[], cap: number): {
    truncated_groups: number;
    chunks_capped: number;
} {
    let truncated_groups = 0;
    let chunks_capped = 0;
    for (const group of groups) {
        if (group.chunks.length > cap) {
            chunks_capped += group.chunks.length - cap;
            group.chunks = group.chunks.slice(0, cap);
            truncated_groups++;
        }
    }
    return { truncated_groups, chunks_capped };
}

// ============================================================
// #2609 q4 — passage-slot reservation (composition lever).
//
// Decision: ai-01 GO 2026-11-02 (dispatch ai01-queue-20261102c), on the
// measurements of po-2023 c.671/673/674: the two q4 FAILs are a COMPOSITION
// problem, not a corpus problem — under an identical freshness filter the
// same corpus PASSES (registre) or misses by exactly one rank (english,
// passages at ranks 1 and 4 of the page). Short condensation artifacts
// (`_cond-…`) and mode-prompt chunks outscore the human decision passages
// and occupy the head of the page. The lever chosen is reservation, not a
// harsher global malus: hardening the malus moves EVERY query's ranking,
// reservation only composes the page.
//
// What is reserved: page slots — the first PASSAGE_SLOT_WINDOW groups of
// the final page must contain at least PASSAGE_SLOT_MIN groups whose
// representative chunk (chunks[0], the one consumers render) is a passage
// BY FORM: >= PASSAGE_SLOT_FLOOR_CHARS chars of human-authored prose
// (not machine output, provenance not 'unknown'). A chunk is excluded by
// its form, never by a substring (RX133, q4-rubric.ts) — the engine must
// not re-import the rubric's vocabulary, which is why the floor and the
// machine-output classifier are the ONLY inputs. `_cond-…` artifacts stay
// indexed and keep competing: being short, they simply cannot OCCUPY a
// reserved slot — they fall to the tail, which still shows them.
//
// What is NOT changed: no score is rewritten, no group is added or
// dropped, chunk order inside a group is untouched, and both the window
// and the tail remain score-ordered. Outside the window the page is
// exactly the legacy ranking. Groups arrive score-sorted from
// groupResultsByTask/PG enrichment; if the window already holds
// >= PASSAGE_SLOT_MIN passages the pass is a no-op — the common query,
// and every currently-passing scenario, sees zero difference.
//
// Rollback / A-B: SEMANTIC_PASSAGE_SLOTS=0 restores the legacy page
// composition entirely (same convention as SEMANTIC_FRAGMENT_MALUS,
// SEMANTIC_REQUEST_MALUS, SEMANTIC_MACHINE_OUTPUT_MALUS).
// ============================================================

/** #2609 q4: a chunk shorter than this is a fragment, whatever it says (aligned with the rubric's passage floor and REQUEST_MALUS_MAX_CHARS). */
export const PASSAGE_SLOT_FLOOR_CHARS = 100;
/** #2609 q4: the head of the page where the reservation applies (the synthesis window consumers read first). */
export const PASSAGE_SLOT_WINDOW = 3;
/**
 * #2609 q4: how many of the window slots are reserved for passage groups.
 * Set to the full window (2026-11-02, measured live): a 2-of-3 reservation
 * left the english wording at 1/2 qualifying — the second reserved slot went
 * to a form-passing but non-decision chunk (158c of status prose) while a
 * qualifying passage sat at rank 5; 3-of-3 promotes it and the wording
 * passes. When the pool runs short the reservation degrades gracefully
 * (partial promotion) rather than fabricating.
 */
export const PASSAGE_SLOT_MIN = 3;

/** #2609 q4: rollback / A-B flag — read at call time so tests can toggle it post-import. */
export function isPassageSlotsEnabled(): boolean {
    return process.env.SEMANTIC_PASSAGE_SLOTS !== '0';
}

/**
 * #5853 point 2 (ai-01, 27/12): the page's cut runs AFTER the content dedup.
 *
 * The dedup (#2766) empties the groups whose content is an echo of a
 * better-ranked group. When the cut came first, those empty slots were LOST:
 * the page kept fewer groups than the budget it was asked for (measured live
 * 01/01 on a 40-group request: 12 groups pruned by the dedup, 23 of 40
 * returned), and the refill loop — which counts the groups the page will
 * really keep — read on to compensate for a page it could not fill anyway.
 *
 * ON (the default): the dedup runs on the whole ranked list, and the cut
 * takes the first groups that SURVIVED it — the freed slots are filled by the
 * next groups.
 *
 * OFF (`SEARCH_CUT_AFTER_DEDUP=0`): the legacy cut-then-dedup, byte for byte.
 * The rollback arm exists because the cut's position is a composition lever
 * on the fleet's most-read tool; the measurement that justifies the change
 * is on the issue, and the arm that undoes it must be one env var away.
 */
export function isCutAfterDedupEnabled(): boolean {
    return process.env.SEARCH_CUT_AFTER_DEDUP !== '0';
}

/**
 * roo-extensions#6076: rollback / A-B flag of the dropped-lead sentence —
 * read at call time so tests can toggle it post-import.
 *
 * OFF (`SEMANTIC_DROPPED_LEAD_ADVISORY=0`): no `dropped_lead_advisory`, and
 * the #5822 advisory without the sentence — the page of before #6076. The
 * sentence changes what the fleet's most-read tool says; the arm that undoes
 * it must be one env var away.
 */
export function isDroppedLeadAdvisoryEnabled(): boolean {
    return process.env.SEMANTIC_DROPPED_LEAD_ADVISORY !== '0';
}

/**
 * #2609 q4: a group's representative chunk is a passage BY FORM — long
 * enough, human-authored, certified provenance. Deliberately weaker than
 * the eval rubric (no decision vocabulary): the engine reserves slots for
 * passages in general, the harness decides whether the passages answer the
 * question. Grading with the engine's own topic classifier would be the
 * fox guarding the henhouse (same reason q4-rubric.ts re-declares its rule
 * instead of importing one).
 */
function isPassageChunk(chunk: GroupedTask['chunks'][number] | undefined): boolean {
    const text = chunk?.snippet ?? '';
    return text.length >= PASSAGE_SLOT_FLOOR_CHARS
        && (chunk?.machine_output_kind ?? classifyMachineOutput(chunk?.chunk_type, text)) === null
        // #4939: a harness-injected turn is not a human-authored passage. Read from
        // the carried kind, never from the snippet: the snippet is cut around the
        // query, so the opening the classifier anchors on is not reliably in it.
        && !chunk?.harness_turn_kind
        // #4992: an agent REPORT is agent-authored prose, not a human-authored
        // passage — same exclusion as the harness turn, and for the same reason
        // (read the CARRIED kind: the snippet is cut around the query, so the
        // opening the classifier anchors on is not reliably in it). The carried
        // kind is only set while the policy is on, so the rollback switch
        // restores the slot too.
        && !chunk?.agent_report_kind
        // #4992 (iii): assistant authorship is deliberately NOT an exclusion
        // here — decision ai-01 of 2026-12-14 removed the slot eviction. The
        // kind stays on the chunk for the q4 rubric, which is what rejects an
        // assistant turn as a HUMAN passage; the engine's display slots
        // reserve passages BY FORM, as on `main`.
        && chunk?.tool_continuation_status !== 'unknown';
}

export function isPassageGroup(group: GroupedTask): boolean {
    return isPassageChunk(group?.chunks?.[0]);
}

/**
 * #2609 q4: compose the final page so the first PASSAGE_SLOT_WINDOW groups
 * contain >= PASSAGE_SLOT_MIN passage groups. Candidates come first from
 * the page itself below the window, then from `pool` — the groups the
 * max_results cut dropped (the measured registre case: 0/8 qualifying
 * groups in the page, the passages buried UNDER the cut). The caller is
 * responsible for the pool's validity (diversify cap already applied) and
 * for re-truncating the page to max_results afterwards.
 *
 * Mutates `groups` in place (same contract as dedupGroupedChunksByContent /
 * applyDiversifyCap). With no promotions this is a no-op: order, membership
 * and count are exactly the legacy page — lever off and already-composed
 * pages are byte-identical to before.
 *
 * The reservation demotes the LOWEST-scored non-passage groups of the
 * window and promotes the HIGHEST-scored passage groups (page ranks below
 * the window first, then pool, each in score order), then sorts the window
 * and the tail by best_score separately, so both sides of the window
 * boundary stay score-ordered under the one key every group carries.
 * Invariants (window W, min M, passages-in-window P):
 *   - P >= M                → no-op (already composed — the common query).
 *   - candidates short of M-P → partial promotion; a page the corpus
 *                              cannot compose stays as close as the pool
 *                              allows (never fabricates, never drops).
 *   - non-passages in window >= W - P >= M - P = need → demotion never
 *                              starves (algebra, not hope).
 */
export function composePassageSlots(groups: GroupedTask[], window: number = PASSAGE_SLOT_WINDOW, min: number = PASSAGE_SLOT_MIN, pool: GroupedTask[] = [], adjacent?: ReadonlyMap<GroupedTask, GroupedTask['chunks'][number]>): {
    enabled: boolean;
    groups_promoted: number;
    groups_promoted_from_pool: number;
    groups_promoted_adjacent: number;
    groups_demoted: number;
    promoted_groups: GroupedTask[];
} {
    const empty = { enabled: false, groups_promoted: 0, groups_promoted_from_pool: 0, groups_promoted_adjacent: 0, groups_demoted: 0, promoted_groups: [] };
    if (!isPassageSlotsEnabled()) {
        return empty;
    }
    // A page no longer than the window with no pool either has nothing to
    // promote from — small drill-down pages are left alone. With a pool,
    // even a short page gets its window composed (the PG join may have
    // shrunk a synthesis page below the cut).
    if (groups.length <= window && pool.length === 0) {
        return { ...empty, enabled: true };
    }

    // #2609 q4 (B): a group whose representative is under the floor but which
    // carries a qualifying adjacent turn (pre-fetched into `adjacent`) is
    // slot-eligible — the caller swaps its representative after composition.
    const eligible = (g: GroupedTask) => isPassageGroup(g) || (adjacent?.has(g) ?? false);

    const top = groups.slice(0, window);
    const rest = groups.slice(window);
    const passagesInTop = top.filter(eligible).length;
    const need = min - passagesInTop;
    if (need <= 0) {
        return { ...empty, enabled: true };
    }

    // groups and pool arrive score-ordered; filter preserves that order.
    // Page candidates outrank pool candidates: they already survived every
    // page-level filter and re-ordering.
    const fromPage = rest.filter(eligible);
    const fromPool = pool.filter(g => eligible(g) && !groups.includes(g));
    const candidates = [...fromPage, ...fromPool].slice(0, need);
    if (candidates.length === 0) {
        return { ...empty, enabled: true };
    }

    const demotable = top.filter(g => !eligible(g));
    const demoted = demotable.slice(demotable.length - candidates.length);
    const demotedSet = new Set(demoted);
    const candidateSet = new Set(candidates);
    const keptTop = top.filter(g => !demotedSet.has(g));
    const keptRest = rest.filter(g => !candidateSet.has(g));

    const byScoreDesc = (a: GroupedTask, b: GroupedTask) => b.best_score - a.best_score;
    const composedWindow = [...keptTop, ...candidates].sort(byScoreDesc);
    const tail = [...demoted, ...keptRest].sort(byScoreDesc);

    groups.length = 0;
    groups.push(...composedWindow, ...tail);
    return {
        enabled: true,
        groups_promoted: candidates.length,
        groups_promoted_from_pool: candidates.filter(c => fromPool.includes(c)).length,
        groups_promoted_adjacent: candidates.filter(c => !isPassageGroup(c)).length,
        groups_demoted: demoted.length,
        promoted_groups: candidates,
    };
}

// #2609 V3 (rubric (c) — surrounding context): excerpt budget per neighbor turn.
const CONTEXT_EXPANSION_EXCERPT_CHARS = 320;

/**
 * #2609 V3: leading excerpt of a neighbor turn, snapped to a sentence end so
 * the context itself is a coherent passage (same discipline as extractSnippet).
 */
function excerptFromStart(content: string, maxChars: number): string {
    if (!content) return '';
    if (content.length <= maxChars) return content;
    const end = snapToSentence(content, maxChars, 'backward', 80);
    const cut = (end > 0 && end <= maxChars + 80) ? end : maxChars;
    return content.substring(0, cut).trim() + '…';
}

/** Payload of the point chosen for each turn adjacent to an anchor. */
type AdjacentTurns = { before?: any; after?: any };
/** The reads of one search, shared by the promotion pre-pass and the context expansion. */
export type AdjacentTurnMemo = Map<string, Promise<AdjacentTurns>>;

const ADJACENT_PAYLOAD_FIELDS = ['message_index', 'role', 'content', 'timestamp', 'chunk_index', 'harness_turn_kind'];
const ADJACENT_PAGE_LIMIT = 12;
const ADJACENT_READ_CONCURRENCY = 4;
// Distances from the anchor, in time, at which a neighbour is looked for.
// Measured on the live index (#5801): 96 % of the neighbours sit within 15
// minutes of their anchor, the rest follow a pause.
const ADJACENT_WINDOWS_MS = [15 * 60_000, 2 * 3_600_000, 12 * 3_600_000, 3 * 86_400_000];
// A neighbour may be stamped slightly on the other side of its anchor.
const ADJACENT_CLOCK_SKEW_MS = 2_000;
// Parts 2..n of a message split over several points.
const LATER_PARTS = { key: 'chunk_index', range: { gt: 1 } };

function scrolledPayloads(result: any): any[] {
    const points = Array.isArray(result?.points) ? result.points : (Array.isArray(result) ? result : []);
    return points.map((p: any) => p?.payload ?? p);
}

/**
 * The point that stands for one message: closest in time to the anchor when
 * its time is known (a task id pooled by folder holds several sessions, each
 * numbering its messages from 1), then the earliest part, then the first seen.
 */
function pickTurn(payloads: any[], messageIndex: number, anchorMs?: number): any | undefined {
    let best: any;
    let bestDistance = Infinity;
    let bestPart = Infinity;
    for (const payload of payloads) {
        if (payload?.message_index !== messageIndex) continue;
        const part = typeof payload.chunk_index === 'number' ? payload.chunk_index : 1;
        const gap = anchorMs === undefined ? 0 : Math.abs(Date.parse(payload.timestamp) - anchorMs);
        // A point whose time cannot be read still stands for its message, last.
        const distance = Number.isNaN(gap) ? Number.MAX_VALUE : gap;
        if (distance < bestDistance || (distance === bestDistance && part < bestPart)) {
            best = payload;
            bestDistance = distance;
            bestPart = part;
        }
    }
    return best;
}

async function forEachBounded<T>(items: T[], limit: number, run: (item: T) => Promise<void>): Promise<void> {
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) await run(items[next++]);
    }));
}

/**
 * Adjacent turns of an anchor whose time is unknown: one scroll on the task
 * and the two indexes. `message_index` carries no payload index, so this walks
 * the points of the task until the page fills, the whole task when it does not.
 *
 * The scroll matches the two adjacent indexes EXACTLY (should: anchor-1,
 * anchor+1) instead of a range window: a range over [anchor-1, anchor+1] with
 * a page limit saturates on the anchor itself when the anchor message is
 * heavily chunked — measured #2609 (2026-10-29, scenario 2): anchor at
 * message_index 2 carried 63 chunks, the 12-point first page came back 12/12
 * at the anchor, both adjacent turns (1 point each, verified by exact count)
 * stayed invisible and the context silently attached to nothing. An exact
 * should-match never fetches anchor chunks, so the page limit cannot starve
 * the neighbors regardless of how many chunks the anchor spans.
 */
async function readAdjacentTurnsByIndex(qdrant: any, collectionName: string, taskId: string, anchor: number): Promise<AdjacentTurns> {
    const payloads = scrolledPayloads(await qdrant.scroll(collectionName, {
        filter: {
            must: [
                { key: 'task_id', match: { value: taskId } },
            ],
            should: [
                { key: 'message_index', match: { value: anchor - 1 } },
                { key: 'message_index', match: { value: anchor + 1 } },
            ],
        },
        limit: ADJACENT_PAGE_LIMIT,
        with_vector: false,
        with_payload: { include: ADJACENT_PAYLOAD_FIELDS },
    }));
    return { before: pickTurn(payloads, anchor - 1), after: pickTurn(payloads, anchor + 1) };
}

/**
 * #5801 — adjacent turns of an anchor whose time is known. Each neighbour is
 * looked for inside a time range on its own side of the anchor: `timestamp` is
 * indexed, so Qdrant checks `message_index` on the points of that range only
 * (measured on the live index over 12 searches: the reads of one search take
 * a median 0.7 s against 13 s by index), and a turn of another session
 * numbered alike is out of reach.
 *
 * One request reads the first part of both neighbours in the first window. A
 * side it leaves open is then read ring by ring, further and further from the
 * anchor, and stops on the first of:
 *   - the neighbour, any part: a message can be indexed without its first
 *     parts (measured: one with parts 3 to 23 only);
 *   - a point further along the conversation inside the same ring: the
 *     neighbour was never indexed (a hole), widening would not find it;
 *   - nothing at or past the neighbour up to the last window: the task ends
 *     there.
 * There is no unbounded last step: it would bring back the walk of the task
 * and the other session's turn.
 *
 * The payload carries no session id, so two limits remain on a pooled task id
 * whose sessions overlap in time: the point that "goes on" may belong to
 * another session and hide a neighbour that follows a pause, and a turn of
 * another session numbered like the neighbour wins when it is the closest in
 * time.
 *
 * At most six requests run at once for one anchor (three per open side). A
 * request that fails leaves its side without a turn and the other side as
 * read; only the first request failing fails the read.
 */
async function readAdjacentTurnsInTime(qdrant: any, collectionName: string, taskId: string, anchor: number, anchorMs: number): Promise<AdjacentTurns> {
    type Side = 'before' | 'after';
    const iso = (ms: number) => new Date(ms).toISOString();
    const task = { key: 'task_id', match: { value: taskId } };
    const neighbour = (side: Side) => (side === 'before' ? anchor - 1 : anchor + 1);
    // Time range of one side between two distances from the anchor.
    const ring = (side: Side, from: number, to: number) => (side === 'before'
        ? { gte: iso(anchorMs - to), ...(from ? { lt: iso(anchorMs - from) } : { lte: iso(anchorMs + ADJACENT_CLOCK_SKEW_MS) }) }
        : { ...(from ? { gt: iso(anchorMs + from) } : { gte: iso(anchorMs - ADJACENT_CLOCK_SKEW_MS) }), lte: iso(anchorMs + to) });
    // The indexed clause first: it is the one that bounds the points read.
    const neighbourIn = (side: Side, range: object) => [
        { key: 'timestamp', range },
        { key: 'message_index', match: { value: neighbour(side) } },
    ];
    const read = async (filter: object): Promise<any[]> => scrolledPayloads(await qdrant.scroll(collectionName, {
        filter, limit: ADJACENT_PAGE_LIMIT, with_vector: false, with_payload: { include: ADJACENT_PAYLOAD_FIELDS },
    }));
    const exists = async (filter: object): Promise<boolean> => scrolledPayloads(await qdrant.scroll(collectionName, {
        filter, limit: 1, with_vector: false, with_payload: false,
    })).length > 0;

    const lastWindow = ADJACENT_WINDOWS_MS[ADJACENT_WINDOWS_MS.length - 1];
    const readOpenSide = async (side: Side): Promise<any | undefined> => {
        let from = 0;
        for (const to of ADJACENT_WINDOWS_MS) {
            const range = ring(side, from, to);
            // Settled, not raced: none is left running once the side has answered,
            // and a neighbour one request found is not lost to another's failure.
            const [anyPart, firstPart, conversationGoesOn] = await Promise.allSettled([
                read({ must: [task, ...neighbourIn(side, range)] }),
                // The first window's first parts were read by the caller.
                from ? read({ must: [task, ...neighbourIn(side, range)], must_not: [LATER_PARTS] }) : [],
                exists({ must: [task, { key: 'timestamp', range }, { key: 'message_index', range: side === 'before' ? { lte: anchor - 2 } : { gte: anchor + 2 } }] }),
            ]);
            const seen = [firstPart, anyPart].flatMap(r => (r.status === 'fulfilled' ? r.value : []));
            const turn = pickTurn(seen, neighbour(side), anchorMs);
            if (turn) return turn;
            // A failed request says nothing about this ring: stop rather than widen on a store that struggles.
            if (anyPart.status !== 'fulfilled' || firstPart.status !== 'fulfilled' || conversationGoesOn.status !== 'fulfilled') return undefined;
            if (conversationGoesOn.value) return undefined;
            if (!from && to < lastWindow && !(await exists({ must: [task,
                { key: 'timestamp', range: ring(side, to, lastWindow) },
                { key: 'message_index', range: side === 'before' ? { lte: anchor - 1 } : { gte: anchor + 1 } },
            ] }))) return undefined;
            from = to;
        }
        return undefined;
    };

    const sides = (['before', 'after'] as const).filter(side => neighbour(side) >= 0);
    const firstParts = await read({
        must: [task],
        should: sides.map(side => ({ must: neighbourIn(side, ring(side, 0, ADJACENT_WINDOWS_MS[0])) })),
        must_not: [LATER_PARTS],
    });
    const turns: AdjacentTurns = {};
    await Promise.all(sides.map(async (side) => {
        turns[side] = pickTurn(firstParts, neighbour(side), anchorMs) ?? await readOpenSide(side).catch(() => undefined);
    }));
    return turns;
}

/**
 * The turns adjacent to one anchor (message_index ± 1), one point per turn.
 * In time windows when the anchor's timestamp is known, by index alone
 * otherwise. Rollback / A-B: SEARCH_ADJACENT_TIME_WINDOW=0 reads by index.
 */
function readAdjacentTurns(
    qdrant: any,
    collectionName: string,
    taskId: string,
    anchor: number,
    anchorTimestamp: string | undefined,
    memo?: AdjacentTurnMemo,
): Promise<AdjacentTurns> {
    // The time is part of the key: a pooled task id holds several messages numbered alike.
    const key = `${taskId}|${anchor}|${anchorTimestamp ?? ''}`;
    const known = memo?.get(key);
    if (known) return known;
    const anchorMs = anchorTimestamp && process.env.SEARCH_ADJACENT_TIME_WINDOW !== '0' ? Date.parse(anchorTimestamp) : NaN;
    const reading = Number.isNaN(anchorMs)
        ? readAdjacentTurnsByIndex(qdrant, collectionName, taskId, anchor)
        : readAdjacentTurnsInTime(qdrant, collectionName, taskId, anchor, anchorMs);
    if (memo) {
        memo.set(key, reading);
        // A failed read is not kept: the next caller reads again, as it did before.
        reading.catch(() => memo.delete(key));
    }
    return reading;
}

/**
 * #2609 V3 (rubric (c) — surrounding context): for each retained task, fetch
 * the conversation turns adjacent to the best chunk (message_index ± 1) so a
 * "decision" hit carries the turn that motivated it, not just the matched
 * fragment. The read is `readAdjacentTurns`; the groups are read
 * ADJACENT_READ_CONCURRENCY at a time.
 *
 * Non-blocking by design: any failure leaves the group without context —
 * search results are never dropped or delayed by context expansion.
 * Rollback / A-B: SEARCH_CONTEXT_EXPANSION=0 (same convention as SEARCH_DEDUP_ENABLED).
 *
 * Must run AFTER grouping + diversify + cross-task dedup,
 * so no fetch is spent on a group that a later stage would prune.
 */
async function attachConversationContext(groups: GroupedTask[], qdrant: any, collectionName: string, memo?: AdjacentTurnMemo): Promise<number> {
    if (process.env.SEARCH_CONTEXT_EXPANSION === '0') return 0;
    let attached = 0;
    await forEachBounded(groups, ADJACENT_READ_CONCURRENCY, async (group) => {
        const rep = group.chunks[0];
        const anchor = rep?.message_index;
        if (typeof anchor !== 'number') return;
        try {
            const turns = await readAdjacentTurns(qdrant, collectionName, group.taskId, anchor, chunkPointTimestamps.get(rep), memo);
            const context: NonNullable<GroupedTask['conversation_context']> = {};
            if (turns.before) {
                context.before_turn = {
                    role: String(turns.before.role ?? 'unknown'),
                    message_index: anchor - 1,
                    timestamp: turns.before.timestamp,
                    excerpt: excerptFromStart(String(turns.before.content ?? ''), CONTEXT_EXPANSION_EXCERPT_CHARS),
                };
            }
            if (turns.after) {
                context.after_turn = {
                    role: String(turns.after.role ?? 'unknown'),
                    message_index: anchor + 1,
                    timestamp: turns.after.timestamp,
                    excerpt: excerptFromStart(String(turns.after.content ?? ''), CONTEXT_EXPANSION_EXCERPT_CHARS),
                };
            }
            if (context.before_turn || context.after_turn) {
                group.conversation_context = context;
                attached++;
            }
        } catch {
            // Non-blocking: a task without context is still a valid search result.
        }
    });
    return attached;
}

/** The chunk that stands for a group when one of its adjacent turns is a passage. */
function adjacentPassageChunk(group: GroupedTask, turns: AdjacentTurns): GroupedTask['chunks'][number] | undefined {
    const rep = group.chunks[0];
    const anchor = rep.message_index as number;
    // Prefer the longer qualifying neighbor; both directions are the
    // same distance from the anchor, so length is the only criterion.
    let best: { message_index: number; payload: any; excerpt: string; harnessKind: HarnessTurnKind | null; agentKind: AgentReportKind | null } | undefined;
    for (const [mi, payload] of [[anchor + 1, turns.after], [anchor - 1, turns.before]] as const) {
        if (!payload) continue;
        const role = String(payload.role ?? 'unknown');
        if (role !== 'user' && role !== 'assistant') continue;
        const excerpt = excerptFromStart(String(payload.content ?? ''), CONTEXT_EXPANSION_EXCERPT_CHARS);
        // #4939: the excerpt is cut FROM THE START (`excerptFromStart`), so
        // the anchored classifier applies to it — a neighbouring compaction
        // summary must not be promoted as the group's representative, and
        // the stored chunk must carry the kind it was judged by.
        // #5367: a neighbour the transcript marked as harness-written (a
        // command body) opens with no envelope — its carried kind is the
        // only thing that tells it.
        const harnessKind = effectiveHarnessTurnKindOf(payload.harness_turn_kind, excerpt);
        // #4992: same contract for the agent REPORT — a neighbouring cycle
        // report must not be promoted as the group's representative either.
        const agentKind = effectiveAgentReportKind(excerpt, role);
        // #4992 (iii): an assistant neighbour is NOT skipped. Decision
        // ai-01 of 2026-12-14 removed the adjacent-promotion skip with
        // the malus: the promoted chunk is composed as on `main`, and
        // the q4 rubric judges the role it carries.
        if (!isPassageChunk({
            snippet: excerpt,
            chunk_type: 'message_exchange',
            role,
            tool_continuation_status: 'not_tool_result',
            harness_turn_kind: harnessKind,
            agent_report_kind: agentKind,
        } as GroupedTask['chunks'][number])) continue;
        if (!best || excerpt.length > best.excerpt.length) {
            best = { message_index: mi, payload, excerpt, harnessKind, agentKind };
        }
    }
    if (!best) return undefined;
    const derived: GroupedTask['chunks'][number] = {
        score: group.best_score,
        relevance: rep?.relevance ?? group.relevance,
        snippet: best.excerpt,
        machine_output_kind: null,
        harness_turn_kind: best.harnessKind,
        agent_report_kind: best.agentKind,
        tool_continuation_status: 'not_tool_result',
        chunk_type: 'message_exchange',
        role: String(best.payload?.role ?? 'unknown'),
        relative_time: best.payload?.timestamp ?? rep?.relative_time ?? '',
        message_position: undefined,
        message_index: best.message_index,
        drill_down: buildDrillDown(group.taskId, typeof best.payload?.timestamp === 'string' ? best.payload.timestamp : undefined),
        tool_name: undefined,
        has_error: undefined,
    };
    // The context expansion reads around this turn once it is the representative.
    rememberPointTimestamp(derived, best.payload?.timestamp);
    return derived;
}

/**
 * #2609 q4 (B) — adjacent-turn promotion. Measured live (2026-11-08, registre
 * + historique wordings): the two failing formulations get their substantive
 * passages as the ADJACENT TURN of a short representative — the answer turn
 * ("Voici les trois questions ouvertes du registre…") sits at message_index±1
 * of a sub-100c request that the wording matches almost verbatim. Composing
 * the page cannot promote what the recall never surfaced as a chunk, but the
 * adjacent turn costs one scroll and IS the passage the rubric asks for.
 *
 * This pre-pass fetches that turn (`readAdjacentTurns`, the read of
 * attachConversationContext) for at most `shortfall + 3` non-passage
 * candidates and stashes a derived chunk keyed by group. composePassageSlots
 * treats stashed groups as slot-eligible (demotion-immune, promotable); the
 * caller swaps in the derived chunk as chunks[0] for window groups only after
 * composition, so non-promoted groups keep their legacy payload byte-for-byte.
 * Gated by the same kill-switch as the lever (never called when
 * SEMANTIC_PASSAGE_SLOTS=0) and by SEARCH_CONTEXT_EXPANSION=0.
 */
export async function collectAdjacentPassageCandidates(
    targets: GroupedTask[],
    shortfall: number,
    qdrant: any,
    collectionName: string,
    stash: Map<GroupedTask, GroupedTask['chunks'][number]>,
    memo?: AdjacentTurnMemo,
): Promise<number> {
    if (shortfall <= 0 || process.env.SEARCH_CONTEXT_EXPANSION === '0') return 0;
    const maxFetches = shortfall + 3;
    const anchored = targets.filter(group => typeof group.chunks[0]?.message_index === 'number');
    let fetches = 0;
    while (stash.size < shortfall && fetches < maxFetches && fetches < anchored.length) {
        // Read together as many groups as are still needed if each yields a
        // passage: never one read more than the walk one by one would make.
        const wave = anchored.slice(fetches, fetches + Math.ceil(Math.min(shortfall - stash.size, maxFetches - fetches, ADJACENT_READ_CONCURRENCY)));
        fetches += wave.length;
        const waveTurns = await Promise.allSettled(wave.map(group => readAdjacentTurns(
            qdrant, collectionName, group.taskId, group.chunks[0].message_index as number, chunkPointTimestamps.get(group.chunks[0]), memo,
        )));
        for (const [i, group] of wave.entries()) {
            const read = waveTurns[i];
            try {
                const derived = read.status === 'fulfilled' ? adjacentPassageChunk(group, read.value) : undefined;
                if (derived) stash.set(group, derived);
            } catch {
                // Non-blocking: a group without an adjacent passage stays as measured.
            }
        }
    }
    return stash.size;
}

/**
 * Définition de l'outil MCP search_tasks_by_content
 */
export const searchTasksByContentTool = {
    definition: {
        name: 'search_tasks_by_content',
        description: 'Recherche des tâches par contenu sémantique avec filtrage par workspace et métadonnées enrichies.',
        inputSchema: {
            type: 'object' as const,
            properties: {
                conversation_id: {
                    type: 'string',
                    description: 'ID de la conversation à fouiller.'
                },
                search_query: {
                    type: 'string',
                    description: 'La requête de recherche sémantique.'
                },
                max_results: {
                    type: 'number',
                    description: 'Nombre maximum de résultats à retourner.'
                },
                workspace: {
                    type: 'string',
                    description: 'Filtre les résultats par workspace spécifique.'
                },
                diagnose_index: {
                    type: 'boolean',
                    description: 'Mode diagnostic : retourne des informations sur l\'état de l\'indexation sémantique.'
                },
                reset_circuit_breaker: {
                    type: 'boolean',
                    description: '#2634: Reset the embeddings circuit breaker(s) if armed, then return early (no search). Recovers semantic search + indexing after a Qdrant/embedding outage without a VS Code restart.'
                },
                source: {
                    type: 'string',
                    enum: ['roo', 'claude-code', 'zoo-code'],
                    description: 'Filtre les résultats par source (tâches Roo, sessions Claude Code ou Zoo Code — #2191).'
                },
            },
            required: ['search_query'],
        }
    },

    /**
     * Handler principal de recherche par contenu
     */
    handler: async (
        args: SearchTasksByContentArgs,
        conversationCache: Map<string, StoredConversation>,
        ensureCacheFreshCallback: (args?: { workspace?: string }) => Promise<boolean>,
        fallbackHandler: (args: any, cache: Map<string, StoredConversation>) => Promise<CallToolResult>,
        diagnoseHandler?: () => Promise<CallToolResult>
    ): Promise<CallToolResult> => {
        const { conversation_id, search_query, max_results, offset, diagnose_index = false, workspace, source,
                chunk_type, role, tool_name, has_errors, model, start_date, end_date, exclude_tool_results, reset_circuit_breaker } = args;

        // #2634: Reset circuit breaker(s) on explicit request (runtime reset without VS Code restart).
        // Three recovery surfaces are reset together so a single call restores BOTH the semantic
        // SEARCH path and the INDEXING path after a Qdrant/embedding outage:
        //   1. the embedding-API breaker in THIS module (gates query embedding for search)
        //   2. the Qdrant write breaker in VectorIndexer (gates upserts during indexing)
        //   3. the Qdrant search breaker in THIS module (#4880, see below)
        if (reset_circuit_breaker) {
            const apiWasArmed = lastEmbeddingFailureTime > 0 && (Date.now() - lastEmbeddingFailureTime) < EMBEDDING_CIRCUIT_BREAKER_TTL_MS;
            // #4880: the Qdrant search breaker is a THIRD recovery surface — one
            // reset must clear it too, otherwise a Qdrant stall outlives the reset.
            const qdrantWasArmed = isPerComponentBreakerEnabled()
                && lastQdrantFailureTime > 0
                && (Date.now() - lastQdrantFailureTime) < QDRANT_SEARCH_CIRCUIT_BREAKER_TTL_MS;
            _resetEmbeddingCircuitBreaker();
            const writePrevious = resetWriteCircuitBreaker();
            const writeWasArmed = writePrevious.state === 'OPEN';
            console.log(`[INFO] #2634/#4880: Circuit breakers reset (embedding_api_armed: ${apiWasArmed}, qdrant_search_armed: ${qdrantWasArmed}, write_breaker_armed: ${writeWasArmed}). Caches cleared, ready for fresh connection test.`);

            // Return diagnostic result showing the reset succeeded
            return {
                isError: false,
                content: [{
                    type: 'text',
                    text: JSON.stringify({
                        circuit_breaker_reset: true,
                        was_armed: apiWasArmed || qdrantWasArmed || writeWasArmed,
                        embedding_api_breaker: { was_armed: apiWasArmed },
                        qdrant_search_breaker: { was_armed: qdrantWasArmed },
                        write_breaker: {
                            was_armed: writeWasArmed,
                            previous_state: writePrevious.state,
                            previous_failure_count: writePrevious.failureCount
                        },
                        message: 'Search circuit breakers (embedding API, Qdrant) and the indexing write breaker have been reset. Semantic search is now enabled.',
                        timestamp: new Date().toISOString()
                    }, null, 2)
                }]
            };
        }

        // #636 Phase 3: an explicit chunk_type is an equality filter. `exclude_tool_results`
        // is NOT one: it means "drop tool outputs", so it is expressed as a must_not on
        // `chunk_type = tool_interaction` (ms#1568 review, item 1). It used to be resolved
        // into `chunk_type = message_exchange`, which is a DIFFERENT predicate — it also
        // dropped every `code_citation` and `task_summary` chunk, i.e. content the caller
        // never asked to exclude.
        const effectiveChunkType = chunk_type;
        const excludeToolInteraction = chunk_type === undefined && !!exclude_tool_results;

        // #883 P0: Skip cache refresh for semantic searches — the skeleton cache is NOT used
        // for Qdrant vector search, only for post-search enrichment. The ensureCacheFreshCallback
        // scans ALL task directories (I/O heavy, ~70s with thousands of tasks), which is the
        // root cause of roosync_search being slow. Cache refresh is only needed for text fallback.
        // await ensureCacheFreshCallback({ workspace }); // REMOVED: #883

        // #883: Workspace filter is now auto-defaulted by roosync_search.
        // If still empty here, it means global search was requested explicitly.
        if (!workspace) {
            console.warn('[INFO] Global semantic search (no workspace filter). May be slower on large collections.');
        }

        // Mode diagnostic - retourne des informations sur l'état de l'indexation
        if (diagnose_index) {
            if (diagnoseHandler) {
                return await diagnoseHandler();
            }

            // Fallback si pas de diagnoseHandler fourni
            try {
                const qdrant = getQdrantClient();
                const collectionName = process.env.QDRANT_COLLECTION_NAME || 'roo_tasks_semantic_index';
                const collection = await qdrant.getCollection(collectionName);

                const diagnosticText = [
                    `Diagnostic de l'index sémantique:`,
                    `Collection: ${collectionName}`,
                    `Existe: ${collection.status ? 'Oui' : 'Non'}`,
                    collection ? `Points: ${collection.points_count || 'N/A'}` : '',
                    collection ? `Segments: ${collection.segments_count || 'N/A'}` : '',
                    collection ? `Vecteurs indexés: ${collection.indexed_vectors_count || 'N/A'}` : '',
                    collection ? `Status optimiseur: ${collection.optimizer_status === 'ok' ? 'ok' : (collection.optimizer_status as any)?.error || 'N/A'}` : '',
                    `Vérification nécessaire: ${collection ? (collection.status !== 'green' ? 'Oui' : 'Non') : 'Oui'}`,
                    `Cache local: ${conversationCache.size} conversations`
                ].filter(line => line.trim()).join('\n');

                return {
                    isError: false,
                    content: [{
                        type: 'text',
                        text: diagnosticText
                    }]
                };
            } catch (error) {
                // Simuler une erreur de connexion Qdrant pour les tests
                const errorMessage = error instanceof Error ? error.message : String(error);
                const testErrorMessage = errorMessage.includes('Cannot read')
                    ? 'Qdrant connection failed'
                    : `Erreur lors du diagnostic: ${errorMessage}`;

                return {
                    isError: false,
                    content: [{
                        type: 'text',
                        text: testErrorMessage
                    }]
                };
            }
        }

        // #5707: the text fallback receives what the caller asked for on EVERY path. The
        // three calls below used to pass the query and the workspace only, so an open
        // breaker returned every match (216 results, 102 KB, for max_results: 3).
        // Same rules as the fallback of roosync-search.tool.ts (#2548, #2920, #936).
        const textFallbackArgs: SearchFallbackArgs = {
            query: args.search_query,
            workspace: args.workspace,
            source: args.source,
            max_results: Math.min(Math.max(args.max_results || 10, 1), 100),
            offset: args.offset,
            // Only the filters that text mode cannot evaluate; the three below are applied.
            filters_requested: !!(args.chunk_type || args.role || args.tool_name || args.model || args.exclude_tool_results),
            has_errors: args.has_errors,
            start_date: args.start_date,
            end_date: args.end_date
        };

        // #1232: Circuit breaker — if embedding API failed recently, skip directly to text fallback
        const now = Date.now();
        if (lastEmbeddingFailureTime > 0 && (now - lastEmbeddingFailureTime) < EMBEDDING_CIRCUIT_BREAKER_TTL_MS) {
            const remainingMs = EMBEDDING_CIRCUIT_BREAKER_TTL_MS - (now - lastEmbeddingFailureTime);
            const remainingSec = Math.ceil(remainingMs / 1000);
            console.warn(`[WARN] #1232: Embedding circuit breaker active, skipping semantic search (${remainingSec}s remaining). Using text fallback.`);
            try {
                const fallbackResult = await fallbackHandler(
                    textFallbackArgs,
                    conversationCache
                );
                // #1496/#4880: Tag fallback results so callers know semantic was skipped,
                // and name the component whose breaker is open.
                const enriched = injectFallbackMeta(fallbackResult, 'embedding_circuit_breaker_active', {
                    component: 'embedding',
                    remainingMs,
                });
                // #5823: the readable warning leads, same #4287 convention as the Qdrant
                // breaker below. This path used to return the bare payload — the
                // roosync_search dispatcher passes a non-error result through untouched,
                // so an open embedding breaker surfaced as `fallback_used: true` buried in
                // a JSON block of 0 results, with no banner at all.
                return {
                    ...enriched,
                    content: [
                        {
                            type: 'text' as const,
                            text: `⚠️ SEMANTIC DEGRADED — embedding backend was recently unreachable or failing; this search was NOT attempted ` +
                                  `(circuit breaker active, ${remainingSec}s remaining). Results are TEXT search only. ` +
                                  `Run roosync_search(action: "diagnose") to inspect the embedding endpoint, or wait for the breaker to expire.` +
                                  TEXT_FALLBACK_NOT_ABSENCE
                        },
                        ...(enriched.content ?? []),
                    ],
                };
            } catch (fallbackError) {
                return {
                    isError: false,
                    content: [{
                        type: 'text',
                        text: `Embedding API indisponible (circuit breaker actif). Fallback textuel échoué: ${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`
                    }] as any
                };
            }
        }

        // #4880: the QDRANT breaker is separate — a stalled vector store must not be
        // reported as an embeddings failure. Same load shedding, right component named.
        // The payload says which component is open and for how long; the readable
        // warning leads (same #4287 convention), the structured block follows.
        if (isPerComponentBreakerEnabled() && lastQdrantFailureTime > 0
            && (now - lastQdrantFailureTime) < QDRANT_SEARCH_CIRCUIT_BREAKER_TTL_MS) {
            const remainingMs = QDRANT_SEARCH_CIRCUIT_BREAKER_TTL_MS - (now - lastQdrantFailureTime);
            const remainingSec = Math.ceil(remainingMs / 1000);
            console.warn(`[WARN] #4880: Qdrant search circuit breaker active, skipping semantic search (${remainingSec}s remaining). Using text fallback.`);
            try {
                const fallbackResult = await fallbackHandler(
                    textFallbackArgs,
                    conversationCache
                );
                const enriched = injectFallbackMeta(fallbackResult, 'qdrant_circuit_breaker_active', {
                    component: 'qdrant',
                    remainingMs,
                });
                return {
                    ...enriched,
                    content: [
                        {
                            type: 'text' as const,
                            text: `⚠️ SEMANTIC DEGRADED — qdrant (vector store) was recently too slow or failed; this search was NOT attempted ` +
                                  `(circuit breaker active, ${remainingSec}s remaining). Results are TEXT search only. ` +
                                  `Run roosync_search(action: "diagnose") to inspect the collection, or wait for the breaker to expire.` +
                                  TEXT_FALLBACK_NOT_ABSENCE
                        },
                        ...(enriched.content ?? []),
                    ],
                };
            } catch (fallbackError) {
                return {
                    isError: false,
                    content: [{
                        type: 'text',
                        text: `Qdrant search indisponible (circuit breaker actif). Fallback textuel échoué: ${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`
                    }] as any
                };
            }
        }

        // Tentative de recherche sémantique via Qdrant/OpenAI
        // #4438: the failing STAGE decides the classified mode. The embedding
        // call and the Qdrant search share ONE try block, so a single
        // classifySearchError(error, 'search') labelled EVERY failure "qdrant" —
        // including an embeddings outage. The degraded banner then named the
        // wrong component (and the legacy #2609 test caught it). Same principle
        // as codebase_search #3279, which routes an embedding error to the
        // embedding branch.
        let failedStage: 'embedding' | 'search' = 'search';
        try {
            const qdrant = getQdrantClient();
            failedStage = 'embedding';
            const openai = getEmbeddingQueryClient();

            // #2167: Check query embedding cache before calling the API
            let queryVector = getCachedQueryEmbedding(search_query);
            if (!queryVector) {
                failedStage = 'embedding';
                // #249: Wrap embedding call with retry for transient failures
                const embedding = await withRetry(() => openai.embeddings.create({
                    model: getEmbeddingModel(),
                    input: search_query
                }));
                queryVector = embedding.data[0].embedding;
                setCachedQueryEmbedding(search_query, queryVector);
            } else {
                console.log(`[INFO] #2167: Query embedding cache hit for "${search_query.substring(0, 50)}..."`);
            }
            failedStage = 'search';
            const collectionName = process.env.QDRANT_COLLECTION_NAME || 'roo_tasks_semantic_index';

            // Configuration de la recherche selon conversation_id et workspace
            let filter;
            const filterConditions = [];
            // must_not conditions — kept separate from `must` so a negation never turns into
            // an equality (a `must` on `!=` would also drop points missing the field).
            const filterMustNot = [];

            if (conversation_id && conversation_id !== 'undefined') {
                // #6058: every part of the conversation, not the first 10,000 messages.
                filterConditions.push({
                    key: "task_id",
                    match: {
                        any: indexIdsOf(conversation_id)
                    }
                });
            }

            // #883: Dual workspace fields in Qdrant:
            // - "workspace": full path (d:\roo-extensions) — for intra-machine exact match
            // - "workspace_name": basename (roo-extensions) — for cross-machine filtering
            // If caller passes a basename → filter on workspace_name
            // If caller passes a full path → filter on workspace (exact match)
            if (workspace) {
                const isBasename = !workspace.includes('/') && !workspace.includes('\\');
                if (isBasename) {
                    filterConditions.push({
                        key: "workspace_name",
                        match: { value: workspace }
                    });
                } else {
                    filterConditions.push({
                        key: "workspace",
                        match: { value: workspace }
                    });
                }
            }

            // #604: Filter by conversation source (roo vs claude-code)
            if (source) {
                filterConditions.push({
                    key: "source",
                    match: { value: source }
                });
            }

            // #636: Advanced filters (chunk_type resolved with exclude_tool_results alias)
            if (effectiveChunkType) {
                filterConditions.push({
                    key: "chunk_type",
                    match: { value: effectiveChunkType }
                });
            }
            // ms#1568 review, item 1: `exclude_tool_results` excludes ONE chunk type, it does
            // not select one. As a `must_not`, every other chunk type (`message_exchange`,
            // `code_citation`, `task_summary`) survives — the post-retrieval machine-output
            // classifier then removes the tool *echoes* that live in message_exchange.
            if (excludeToolInteraction) {
                filterMustNot.push({
                    key: "chunk_type",
                    match: { value: "tool_interaction" }
                });
            }

            if (role) {
                filterConditions.push({
                    key: "role",
                    match: { value: role }
                });
            }

            if (tool_name) {
                filterConditions.push({
                    key: "tool_name",
                    match: { value: tool_name }
                });
            }

            if (has_errors === true) {
                filterConditions.push({
                    key: "has_error",
                    match: { value: true }
                });
            }

            if (model) {
                filterConditions.push({
                    key: "model",
                    match: { value: model }
                });
            }

            // #1244 Couche 1.3 — Push date filter INTO Qdrant (range on timestamp field)
            // Avant ce fix, le filtre etait applique APRES retrieval (lignes 548-553) :
            // si un match etait en position 20 et max_results=10, l'utilisateur voyait 0 resultats.
            // Les timestamps sont stockes comme strings ISO 8601 (lexicographiquement comparables).
            const parsedStartDateForQdrant = parseFilterDate(start_date);
            const parsedEndDateForQdrant = parseFilterDate(end_date);
            if (parsedStartDateForQdrant || parsedEndDateForQdrant) {
                const rangeFilter: any = {};
                if (parsedStartDateForQdrant) {
                    rangeFilter.gte = parsedStartDateForQdrant.toISOString();
                }
                if (parsedEndDateForQdrant) {
                    // Pour YYYY-MM-DD, inclure la journee entiere
                    const endOfDay = new Date(parsedEndDateForQdrant.getTime());
                    if (endOfDay.getUTCHours() === 0 && endOfDay.getUTCMinutes() === 0) {
                        endOfDay.setUTCHours(23, 59, 59, 999);
                    }
                    rangeFilter.lte = endOfDay.toISOString();
                }
                filterConditions.push({
                    key: "timestamp",
                    range: rangeFilter
                });
            }

            if (filterConditions.length > 0 || filterMustNot.length > 0) {
                filter = {
                    ...(filterConditions.length > 0 ? { must: filterConditions } : {}),
                    ...(filterMustNot.length > 0 ? { must_not: filterMustNot } : {})
                };
            } else {
                filter = undefined;
            }

            // #831: Add configurable timeout for large vector indexes (9.93M vectors)
            // #1275: Use native Qdrant timeout parameter (seconds) instead of Promise.race leak
            const searchTimeoutSec = Math.ceil(parseInt(process.env.QDRANT_SEARCH_TIMEOUT_MS || '30000', 10) / 1000);

            // #883: Global search is now allowed (workspace auto-defaults in roosync_search)

            // #851: Optimized search params for 10M+ vector collection
            // #3043 (SDDD #2766): diversify-by-task to prevent one task from monopolizing
            // the top-K. A single long task can produce 5+ near-duplicate chunks with
            // scores >= 0.82, starving the response of other relevant tasks. Over-fetch
            // by DIVERSIFY_OVERFETCH so that grouping + per-task cap can surface >=3
            // unique_tasks even when one task dominates the Qdrant ranking.
            const effectiveMaxResults = max_results || 10;
            // Shared ANN budget ceiling: caps BOTH the window `limit` and the
            // refill `hnsw_ef` — the audit (01/11) caught hnsw_ef growing to
            // 2400/3600/4800 with the refill offset while `limit` stayed ≤ 1200.
            const ANN_MAX_CANDIDATES = 1200;
            // #2609 q4 — the decision-content over-fetch was calibrated against a window
            // that LOSES ~82% of its candidates (measured live 2026-11-01: 40 fetched →
            // 20 after the machine-output filter → 7 after the provenance filter), so a
            // budget of 8 groups was under-filled at 7 and the passages behind rank 7
            // were never seen. 12 restores a full page at the measured attrition.
            // The window is bounded: widen, never let a large max_results turn the
            // over-fetch into an unbounded ANN cost.
            const diversifyLimit = Math.min(
                effectiveMaxResults * (exclude_tool_results ? 12 : DIVERSIFY_OVERFETCH),
                ANN_MAX_CANDIDATES
            );
            // #2609 review (MAJOR 2): the over-fetch factor is applied BEFORE the
            // machine-output filter, so a full ANN window can be exhausted by filtered
            // candidates while eligible prose sits further out. The repair is a BOUNDED
            // number of extra ANN windows (ANN_REFILL_MAX_ROUNDS): the collection holds
            // ~14M points, so a blind factor increase is a cost, not a recall fix. The
            // residual is measured (current_machine.recall_budget), not assumed.
            // #2609 q4: the wider decision-content window is the first lever; the refill
            // stays as the fallback when even that window is consumed by the filters, so
            // a decision query may spend up to three bounded rounds instead of one.
            const ANN_REFILL_MAX_ROUNDS = exclude_tool_results ? 3 : 1;
            const ANN_REFILL_GROWTH = 4;
            const ANN_MAX_OFFSET = 10000;
            // Payload whitelist shared by the first window and the refill windows, so both
            // read exactly the same fields.
            const ANN_PAYLOAD_INCLUDE = ['task_id', 'timestamp', 'chunk_type', 'content', 'content_summary', 'workspace', 'workspace_name', 'source', 'chunk_id', 'task_title', 'role', 'model', 'tool_name', 'has_error', 'host_os', 'message_index', 'total_messages', 'original_chunk_id', 'chunk_index', 'harness_turn_kind'];
            // #936: offset passthrough — pagination cursor for broad queries on the
            // 14M+ vector collection. Sent only when strictly positive so the
            // historical no-offset request shape (and its tests) stay unchanged.
            const effectiveOffset = Math.min(Math.max(offset || 0, 0), 10000);
            // #4880: the vector queries (first window + refills) run on a client whose
            // abort sits above `searchTimeoutSec`, so the server-side budget applies,
            // and an attempt that timed out is not retried (it already spent the
            // budget). Kill switch QDRANT_SEARCH_TIMEOUT_ALIGN=0 → shared client.
            const searchClientTimeoutMs = resolveSearchClientTimeoutMs();
            const searchQdrant = searchClientTimeoutMs === null
                ? qdrant
                : getQdrantClient({ timeoutMs: searchClientTimeoutMs });
            const retrySearchTimeouts = searchClientTimeoutMs === null;
            // #4808: client 1.20.0 removed the deprecated search() — query({nearest}) is the
            // API-equivalent form; the normalization below already handles { points: [...] }.
            const searchResults = await withRetry(() => searchQdrant.query(collectionName, {
                query: { nearest: queryVector },
                limit: diversifyLimit,
                ...(effectiveOffset > 0 ? { offset: effectiveOffset } : {}),
                filter: filter,
                params: {
                    hnsw_ef: Math.max(128, diversifyLimit),
                    exact: false,
                    quantization: { rescore: true }
                },
                with_payload: {
                    // #2426 follow-up: 'host_os' must be in the include whitelist, otherwise
                    // cross_machine_analysis.machines_found is always ['unknown'] (the payload
                    // field exists but is never retrieved).
                    include: ANN_PAYLOAD_INCLUDE
                },
                timeout: searchTimeoutSec,
            }), SEMANTIC_RETRY_COUNT, SEMANTIC_RETRY_BACKOFF_MS, retrySearchTimeouts);


            // Obtenir l'identifiant de la machine actuelle pour l'en-tête
            const currentHostId = getHostIdentifier();

            // Normalisation de la réponse Qdrant (supporte format tableau direct ou objet { result/points: [...] })
            const rawPoints = Array.isArray(searchResults)
                ? searchResults
                : (searchResults as any).result || (searchResults as any).points || [];

            // #2609 review (MAJOR 2): measure the residual the machine-output filter
            // leaves behind and, when the requested budget cannot be filled from the
            // window just fetched, repair it with a BOUNDED number of extra ANN windows
            // (ANN_REFILL_MAX_ROUNDS). The pre-pass below applies BOTH exclusions of the
            // final filter — the fragment's own class and, for part 2+ of a split
            // message, the class of its part 1 — so the measured residual and the
            // applied filter cannot diverge. #5791: with the fragment alone, 24
            // continuations of tool output counted as survivors, no refill was spent and
            // the final filter then emptied the page (0 results, 25/12).
            const parentPayloads: ContinuationParents = new Map();
            const filtersMachineOutput = exclude_tool_results && chunk_type !== 'tool_interaction';
            const keepSurvivingCandidates = async (points: any[]): Promise<any[]> => {
                if (!filtersMachineOutput) return points;
                const prose = points.filter(p =>
                    !classifyMachineOutput(p.payload?.chunk_type, String(p.payload?.content || p.payload?.content_summary || '')));
                await readContinuationParents(
                    prose.map(p => continuationParentId(p.payload)).filter((id): id is string => id !== null),
                    qdrant, collectionName, parentPayloads);
                return prose.filter(p => {
                    const parentId = continuationParentId(p.payload);
                    const parent = parentId === null ? null : parentPayloads.get(parentId);
                    return !(parent && continuationParentMachineKind(parent));
                });
            };
            let rawPointsAll = rawPoints;
            let candidatesFetched = rawPoints.length;
            let refillWindows = 0;
            const firstWindowCount = rawPoints.length;
            // #5853: a refill window that came back empty left the reading short of the
            // ranks it asked for (the offset outran hnsw_ef) — `recall_budget.message` says so.
            let refillCameBackEmpty = false;
            for (let round = 0; round < ANN_REFILL_MAX_ROUNDS; round++) {
                const surviving = await keepSurvivingCandidates(rawPointsAll);
                // #2609 q4: depth is chosen by PASSAGE availability, not by task count
                // alone. A page that can only be filled with bare requests is not
                // saturated — on the live q4 corpus the decision passages sat at ranks
                // 9-10 of a pool the task-count rule had already declared complete.
                const distinctPassageTasks = new Set(
                    surviving
                        .filter(p => {
                            const text = String(p.payload?.content || p.payload?.content_summary || '');
                            return text.trim().length >= REQUEST_MALUS_MAX_CHARS && !requestFormFactor(text).applied;
                        })
                        .map(p => String(p.payload?.task_id ?? 'unknown'))
                ).size;
                // #5853 point 2 (ai-01, 27/12): the stop is counted on the GROUPS the
                // page will really keep, not on the tasks the window happened to touch.
                // A window whose groups are emptied by the content dedup (#2766) counted
                // 40 tasks for a page that kept 30 groups, and the loop stopped with
                // rounds left — the page was short of the budget it had been asked for.
                const keptGroups = countGroupsKeptByPage(surviving, search_query, effectiveMaxResults);
                const budgetShort = keptGroups < effectiveMaxResults
                    || (exclude_tool_results && isRequestMalusEnabled() && distinctPassageTasks < effectiveMaxResults);
                const windowExhausted = candidatesFetched >= diversifyLimit;
                const filterConsumed = surviving.length < candidatesFetched;
                const refillOffset = effectiveOffset + candidatesFetched;
                if (!budgetShort || !windowExhausted || !filterConsumed) break;
                if (refillOffset > ANN_MAX_OFFSET) break;
                // #5791: each refill is ANN_REFILL_GROWTH times wider than the window
                // before it, up to the candidate budget. A query whose neighbourhood is
                // tool output keeps about 2 % of its candidates: at a constant width the
                // three rounds read 192 candidates and returned 0 of the 4 groups asked,
                // where the prose sits past rank 500 (measured live 25/12).
                const refillLimit = Math.min(diversifyLimit * ANN_REFILL_GROWTH ** (round + 1), ANN_MAX_CANDIDATES);
                const refillRaw = await withRetry(() => searchQdrant.query(collectionName, {
                    query: { nearest: queryVector },
                    limit: refillLimit,
                    offset: refillOffset,
                    filter: filter,
                    params: {
                        // #2609 q4 audit: the ef grows with the offset for recall, but
                        // never past the candidate budget — the growth past 1200 was a
                        // latency-only cost with no measured recall gain.
                        hnsw_ef: Math.min(Math.max(128, refillLimit + refillOffset), ANN_MAX_CANDIDATES),
                        exact: false,
                        quantization: { rescore: true }
                    },
                    with_payload: { include: ANN_PAYLOAD_INCLUDE },
                    timeout: searchTimeoutSec,
                }), SEMANTIC_RETRY_COUNT, SEMANTIC_RETRY_BACKOFF_MS, retrySearchTimeouts);
                const refillPoints = Array.isArray(refillRaw)
                    ? refillRaw
                    : (refillRaw as any).result || (refillRaw as any).points || [];
                if (refillPoints.length === 0) { refillCameBackEmpty = true; break; }
                refillWindows++;
                candidatesFetched += refillPoints.length;
                rawPointsAll = rawPointsAll.concat(refillPoints);
            }

            // Phase 2: Enriched results with snippets, score interpretation, deduplication
            let fragmentMalusApplied = 0;
            let fragmentFactorMin = 1;
            let fragmentFactorSum = 0;
            let requestMalusApplied = 0;
            const machineOutputByKind: Partial<Record<MachineOutputKind, number>> = {};
            let machineOutputApplied = 0;
            const harnessTurnByKind: Partial<Record<HarnessTurnKind, number>> = {};
            let harnessTurnApplied = 0;
            const agentReportByKind: Partial<Record<AgentReportKind, number>> = {};
            let agentReportApplied = 0;
            // #5822: the strongest candidates dropped as machine output, kept so a
            // page with no certified human passage can say what it read instead of
            // only what it returned (top DROPPED_LEAD_LIMIT by score at report time).
            const droppedLeads: DroppedLead[] = [];
            const results: RawSearchResult[] = rawPointsAll.map((result: any): RawSearchResult | null => {
                // #982 FIX: Prefer full content for snippet extraction (content_summary is only 200 chars)
                const fullContent = String(result.payload?.content || result.payload?.content_summary || '');
                const content = String(result.payload?.content_summary || result.payload?.content || '');
                // #4352/#2609 V3 r2 (review pt 1): classify ONCE, before both
                // scales. Machine output already pays its own ×0.85 (#4352) and
                // SKIPS the thinness ramp — a second scale on the same defect
                // would bury legitimate short tool answers. The doc block above
                // promised exactly this; now a line implements it.
                const machineKind = classifyMachineOutput(result.payload?.chunk_type, fullContent);
                // #4939: classified once, from the same full content, before both
                // scales — the coarse `chunk_type` cannot see these envelopes.
                // The POLICY form: with the rollback switch off, a harness turn
                // is an ordinary turn again on every scale (score, ramps, kind).
                // #5367: a harness turn that opens with NO envelope — a slash-command
                // body, any other harness-written user turn — is recognised where the
                // transcript can tell it, at extraction, and the point carries the
                // kind. Read the CARRIED kind first, exactly like the rubric does
                // (`effectiveHarnessTurnKindOf`); the content classifier stays the
                // fallback for a point written before #5367.
                const harnessKind = effectiveHarnessTurnKindOf(result.payload?.harness_turn_kind, fullContent);
                // #4992: an agent REPORT is a third KIND of evidence, classified
                // once, from the same full content, before both scales. It is
                // agent-authored prose (a cycle report), not a human-authored
                // passage: it pays its own ×0.85 and skips the thinness and
                // request ramps, so one defect never stacks two scales.
                const agentReportKind = effectiveAgentReportKind(fullContent, result.payload?.role);
                // A harness turn is a different KIND of evidence, exactly like machine
                // output: it pays its own ×0.85 and skips the thinness and request
                // ramps, so one defect never stacks two scales.
                const nonProse = machineKind !== null || harnessKind !== null || agentReportKind !== null;
                // #2609 q4: fragment de-rank — one helper feeds ranking AND rendered
                // score so the two cannot diverge (same contract as the #1180
                // codebase malus family). Applies to the chunk's full content,
                // never to the display snippet.
                const malus = nonProse
                    ? { score: result.score || 0, applied: false, factor: 1 }
                    : applyFragmentMalus(result.score || 0, fullContent);
                if (malus.applied) {
                    fragmentMalusApplied++;
                    fragmentFactorMin = Math.min(fragmentFactorMin, malus.factor);
                    fragmentFactorSum += malus.factor;
                }
                // #2609 q4: request-form de-rank. A machine chunk is never a request,
                // so the two classes cannot stack on the same defect.
                const request = nonProse ? { factor: 1, applied: false } : requestFormFactor(fullContent);
                if (request.applied) requestMalusApplied++;
                // #4352: machine-output de-rank, same single-helper contract.
                const machine = applyMachineOutputMalus(malus.score * request.factor, result.payload?.chunk_type, fullContent);
                if (exclude_tool_results && chunk_type !== 'tool_interaction' && machineKind) {
                    // #5822: record the lead before dropping it (kind + raw score).
                    droppedLeads.push({
                        task_id: String(result.payload?.task_id ?? 'unknown'),
                        ...(typeof result.payload?.message_index === 'number' ? { message_index: result.payload.message_index } : {}),
                        ...(typeof result.payload?.workspace === 'string' ? { workspace: result.payload.workspace } : {}),
                        kind: machineKind,
                        score: result.score || 0,
                    });
                    return null;
                }
                if (machine.kind) {
                    machineOutputApplied++;
                    machineOutputByKind[machine.kind] = (machineOutputByKind[machine.kind] || 0) + 1;
                }
                // #4939: harness-turn de-rank — de-ranked, never dropped, so this one
                // deliberately does NOT feed the `return null` above.
                // #5367: the score follows the kind READ above (carried or classified);
                // re-classifying the content here would drop every carried kind.
                const harness = harnessKind
                    ? { score: machine.score * HARNESS_TURN_MALUS_FACTOR, kind: harnessKind }
                    : { score: machine.score, kind: null };
                if (harness.kind) {
                    harnessTurnApplied++;
                    harnessTurnByKind[harness.kind] = (harnessTurnByKind[harness.kind] || 0) + 1;
                }
                // #4992: agent-report de-rank — de-ranked, never dropped, so this one
                // deliberately does NOT feed the `return null` above.
                const agentReport = applyAgentReportMalus(harness.score, fullContent, result.payload?.role);
                if (agentReport.kind) {
                    agentReportApplied++;
                    agentReportByKind[agentReport.kind] = (agentReportByKind[agentReport.kind] || 0) + 1;
                }
                // #4992 (a)/(iii): authorship PROVENANCE, not a de-rank. The kind is
                // carried so the q4 rubric can tell an assistant turn from a
                // human one; the score is the one the classes above computed, as
                // on `main` — decision (iii) removed the ×0.85. ONE CLASS, ONE
                // PROVENANCE: a chunk a stronger class already recognised
                // (machine output, harness turn, agent report) is labelled
                // once, by that class.
                const assistantTurnKind = nonProse
                    ? null
                    : effectiveAssistantTurnKind(result.payload?.role);
                // #4992 (iv): the AUTHORSHIP BIN — structural author (payload
                // source + role) and the deterministic envelopes, never a
                // text-shape heuristic.
                // #5822: the bin also yields to a stronger FORM class. A chunk
                // the machine/harness classifier recognised is not a human
                // passage whatever its opening: the exclusion list only knows a
                // handful of envelopes, and measured 26/12 on the real #5822 page
                // `human_passages` counted 36 chunks of which NONE was typed by
                // the user (compaction summaries, a retry line, an IDE-injected
                // skill body). The bin stays a bin (author + deterministic
                // envelopes), it no longer contradicts a class that already
                // proved the origin.
                const authorshipBin = effectiveAuthorshipBin(
                    result.payload?.source, result.payload?.role, fullContent,
                    machineKind !== null || harnessKind !== null,
                );
                const score = agentReport.score;
                // #2609 V3: raw ints for the handle — message_position is a display
                // string and cannot drive a conversation_browser re-expansion.
                const messageIndex = typeof result.payload?.message_index === 'number'
                    ? result.payload.message_index
                    : undefined;
                const totalMessages = typeof result.payload?.total_messages === 'number'
                    ? result.payload.total_messages
                    : undefined;
                return {
                    taskId: result.payload?.task_id || 'unknown',
                    score,
                    machineOutputKind: machineKind,
                    machineMalusApplied: !!machine.kind,
                    harnessTurnKind: harnessKind,
                    agentReportKind: agentReportKind,
                    assistantTurnKind: assistantTurnKind,
                    authorshipBin: authorshipBin,
                    originalChunkId: typeof result.payload?.original_chunk_id === 'string'
                        ? result.payload.original_chunk_id : undefined,
                    chunkIndex: typeof result.payload?.chunk_index === 'number' ? result.payload.chunk_index : undefined,
                    content: truncateMessage(content, 5),
                    snippet: extractSnippet(fullContent, search_query),
                    relevance: interpretScore(score),
                    drill_down: buildDrillDown(
                        result.payload?.task_id || 'unknown',
                        typeof result.payload?.timestamp === 'string' ? result.payload.timestamp : undefined,
                    ),
                    metadata: {
                        chunk_id: result.payload?.chunk_id,
                        chunk_type: result.payload?.chunk_type,
                        workspace: result.payload?.workspace,
                        task_title: result.payload?.task_title || `Task ${result.payload?.task_id}`,
                        role: result.payload?.role,
                        timestamp: result.payload?.timestamp,
                        relative_time: formatRelativeTime(result.payload?.timestamp),
                        message_position: messageIndex !== undefined && totalMessages !== undefined
                            ? `${messageIndex}/${totalMessages}`
                            : undefined,
                        message_index: messageIndex,
                        total_messages: totalMessages,
                        host_os: result.payload?.host_os || 'unknown',
                        // #636: Enriched metadata
                        source: result.payload?.source,
                        tool_name: result.payload?.tool_name,
                        model: result.payload?.model,
                        has_error: result.payload?.has_error,
                    }
                };
            }).filter((result: RawSearchResult | null): result is RawSearchResult => result !== null);

            const continuationDiagnostics = (exclude_tool_results || isMachineOutputMalusEnabled() || isAuthorshipBinsEnabled())
                ? await classifyToolContinuations(results, qdrant, collectionName, parentPayloads)
                : { classified: 0, unresolved: [] as string[], harnessCarried: {}, agentReportCarried: {} };
            // #4992: the kinds a continuation inherited from its parent are counted
            // on the same report as the kinds recognised on the chunk's own opening.
            for (const [kind, count] of Object.entries(continuationDiagnostics.harnessCarried)) {
                harnessTurnApplied += count;
                harnessTurnByKind[kind as HarnessTurnKind] = (harnessTurnByKind[kind as HarnessTurnKind] ?? 0) + count;
            }
            for (const [kind, count] of Object.entries(continuationDiagnostics.agentReportCarried)) {
                agentReportApplied += count;
                agentReportByKind[kind as AgentReportKind] = (agentReportByKind[kind as AgentReportKind] ?? 0) + count;
            }
            // #4992 (iii): the authorship kinds are counted ONCE, on the final
            // state — after every continuation has inherited its parent's kind or
            // released the one its own opening earned — so the report never counts
            // one chunk under two non-human origins.
            let assistantTurnCarried = 0;
            const assistantTurnByKind: Partial<Record<AssistantTurnKind, number>> = {};
            for (const result of results) {
                if (!result.assistantTurnKind) continue;
                assistantTurnCarried++;
                assistantTurnByKind[result.assistantTurnKind] = (assistantTurnByKind[result.assistantTurnKind] ?? 0) + 1;
            }
            // #4992 (iv): the authorship bins, counted once on the final state
            // (after every continuation inherited its parent's bin). A chunk the
            // deterministic markers prove non-human has a null bin and stays
            // OUT of the three counters — it is neither a passage nor agent
            // prose, and the machine-output / harness-turn counters already
            // observe it.
            let humanPassages = 0;
            let agentSyntheses = 0;
            let authorshipIndeterminate = 0;
            let humanPassagesOther = 0;
            if (isAuthorshipBinsEnabled()) {
                for (const result of results) {
                    switch (result.authorshipBin) {
                        case 'human_passages':
                            humanPassages++;
                            // The 13/12 « autre » residual: the human bin is
                            // built by EXCLUSION, so every entry in it is an
                            // unread candidate human. Counted apart so the
                            // unverified share stays visible (a future positive
                            // human detector would make the two counters
                            // diverge).
                            humanPassagesOther++;
                            break;
                        case 'agent_syntheses': agentSyntheses++; break;
                        case 'indeterminate': authorshipIndeterminate++; break;
                        default: break;
                    }
                }
            }
            const adjustedResults = results.filter(result => {
                // Provenance can reveal tool output that a fragment alone could not
                // (a mid-JSON split loses the marker). The malus and its counter are
                // applied at most once per result: when the map already classified the
                // fragment, the score was already de-ranked.
                if (result.toolContinuationStatus === 'tool_result' && result.machineOutputKind
                    && !result.machineMalusApplied) {
                    if (isMachineOutputMalusEnabled()) {
                        result.score *= MACHINE_OUTPUT_MALUS_FACTOR;
                        result.relevance = interpretScore(result.score);
                        result.machineMalusApplied = true;
                        machineOutputApplied++;
                        machineOutputByKind[result.machineOutputKind] = (machineOutputByKind[result.machineOutputKind] ?? 0) + 1;
                    }
                }
                return !(exclude_tool_results && chunk_type !== 'tool_interaction' && result.machineOutputKind);
            });
            // #5822: the provenance-level drops are leads too (a continuation whose
            // parent proved machine output) — recorded with the same shape.
            if (exclude_tool_results && chunk_type !== 'tool_interaction') {
                const kept = new Set(adjustedResults);
                for (const result of results) {
                    if (kept.has(result) || !result.machineOutputKind) continue;
                    droppedLeads.push({
                        task_id: result.taskId,
                        kind: result.machineOutputKind,
                        score: result.score,
                    });
                }
            }
            // #2609 review (MAJOR 2): the residual the filter leaves behind, measured on
            // both exclusion stages (mapping-level machine output, provenance-level
            // continuation output).
            const excludedByMachineOutput = rawPointsAll.length - results.length;
            const excludedByProvenance = results.length - adjustedResults.length;

            // #1244 Couche 1.3 — Filtre temporel : double-couche
            //   (a) Push dans Qdrant en amont (range filter sur 'timestamp', cf. l. 477-495)
            //       → fait l'essentiel du travail, evite de transferer des resultats hors plage.
            //   (b) Filet de securite client-side : si Qdrant n'honore pas le filtre
            //       (timestamp non indexe, schema mismatch, mock de tests), on filtre ici aussi.
            //   Avant ce double-niveau, le filtre etait UNIQUEMENT post-Qdrant et apres `limit`,
            //   ce qui pouvait masquer des matches en position > max_results (bug originel #1244).
            const filteredResults = (parsedStartDateForQdrant || parsedEndDateForQdrant)
                ? adjustedResults.filter(r => isWithinDateRange(r.metadata.timestamp, parsedStartDateForQdrant, parsedEndDateForQdrant))
                : adjustedResults;

            // Group by task_id: deduplicate multiple chunks from the same conversation
            let groupedResults = groupResultsByTask(filteredResults);

            // #3043 (SDDD #2766): diversify-by-task — cap chunks per task + truncate
            // to max_results unique tasks. Without this, a single long task with many
            // high-score chunks monopolizes the response and unique_tasks stays at 1.
            // #956 résiduel (ai-01 c.160 Item 4 — "mesure la baseline avant de toucher
            // au paramètre"): apply the cap via the unit-tested helper and surface how
            // often it binds, so the cost of the current conservative value (recall
            // dropped from over-represented tasks) becomes measurable. Quiet for the
            // common non-truncating query (reported only when > 0).
            const diversifyStats = applyDiversifyCap(groupedResults, DIVERSIFY_MAX_CHUNKS_PER_TASK);
            // #5853 point 2 (ai-01, 27/12): the cut runs AFTER the content
            // dedup — see isCutAfterDedupEnabled for the measurement and the
            // rollback arm. ON: the dedup runs here, on the whole ranked list,
            // and the cut below takes the first groups that SURVIVED it (the
            // slots the dedup frees are filled by the next groups). OFF: the
            // legacy order — the dedup runs after the cut, on the page.
            const cutAfterDedup = isCutAfterDedupEnabled();
            let dedupStats: ReturnType<typeof dedupGroupedChunksByContent> = {
                duplicates_removed: 0, groups_pruned: 0, mode: 'exact', enabled: true,
            };
            if (cutAfterDedup) {
                dedupStats = dedupGroupedChunksByContent(groupedResults);
            }
            // #2609 q4: keep the groups the cut below is about to drop — the
            // passage-slot reservation promotes from them (the measured
            // registre case buries its passages UNDER the page cut). Captured
            // only when the lever is on so the disabled arm is byte-identical
            // to legacy, and BEFORE the slice so the pool is the full ranked
            // tail, diversify cap already applied.
            const passageSlotPool: GroupedTask[] | undefined = isPassageSlotsEnabled() && groupedResults.length > effectiveMaxResults
                ? groupedResults.slice(effectiveMaxResults)
                : undefined;
            if (groupedResults.length > effectiveMaxResults) {
                groupedResults = groupedResults.slice(0, effectiveMaxResults);
            }

            // roo-extensions#6058: the page is NOT matched against the PostgreSQL store.
            // It was (#2426), and every group the store did not return was removed: the
            // parts of long conversations (`…#unit-N`, unknown to the store) and the
            // conversations it has not ingested. Six searches lost 110 groups of 190.
            // The store brought nothing in exchange: no field of its rows was used, its
            // order is the one the page already has, and `tool_name` is filtered in the
            // index (see filterConditions above).

            // #636 Phase 2: Enrich grouped results with conversation stats from cache
            // #1394 : champs header-level lus via la projection UnifiedTask.
            // rx#6061 : un squelette lu par fenetre annonce un plancher ; le store
            // tient la taille de la session (lecture d'une cle primaire, seulement
            // pour une lecture partielle).
            for (const group of groupedResults) {
                const cached = conversationCache.get(conversationIdOf(group.taskId));
                if (cached) {
                    group.conversation_stats = buildConversationStats(await announceStoredMessageCount(cached));
                }
            }

            // #2766 (SDDD echo pollution): collapse cross-task exact-duplicate
            // chunks AFTER grouping + per-task cap, so
            // duplicate_count reflects exactly what is shown. See
            // dedupGroupedChunksByContent for rationale and flags.
            // #5853 point 2: with the cut after the dedup (the default), the
            // dedup already ran on the whole ranked list above — running it
            // again here would only re-report zeros. Its counters then cover
            // the WINDOW, not the cut page: the pollution the page would have
            // shown is the pollution that was removed from the window.
            if (!cutAfterDedup) {
                dedupStats = dedupGroupedChunksByContent(groupedResults);
            }

            // #2609 q4 (B): fill the slot shortfall with adjacent turns before
            // composing — the measured FAIL wordings carry their passage at
            // message_index±1 of a sub-100c representative. Bounded to the
            // shortfall (+3 spare fetches for excerpts that fail the form),
            // skipped entirely when real passage candidates already cover it.
            const poolForSlots = passageSlotPool ?? [];
            const adjacentStash = new Map<GroupedTask, GroupedTask['chunks'][number]>();
            // #5801: a group the pre-pass read and did not promote keeps its
            // anchor, so the context expansion reuses that read.
            const adjacentTurnMemo: AdjacentTurnMemo = new Map();
            if (isPassageSlotsEnabled()) {
                const topGroups = groupedResults.slice(0, PASSAGE_SLOT_WINDOW);
                const needNow = PASSAGE_SLOT_MIN - topGroups.filter(isPassageGroup).length;
                if (needNow > 0) {
                    const restGroups = groupedResults.slice(PASSAGE_SLOT_WINDOW);
                    const realCandidates = [
                        ...restGroups.filter(isPassageGroup),
                        ...poolForSlots.filter(isPassageGroup),
                    ].length;
                    const shortfall = Math.max(0, needNow - realCandidates);
                    if (shortfall > 0) {
                        await collectAdjacentPassageCandidates(
                            [
                                ...topGroups.filter(g => !isPassageGroup(g)),
                                ...restGroups.filter(g => !isPassageGroup(g)),
                                ...poolForSlots.filter(g => !isPassageGroup(g)),
                            ],
                            shortfall,
                            qdrant,
                            collectionName,
                            adjacentStash,
                            adjacentTurnMemo,
                        );
                    }
                }
            }

            // #2609 q4 (composition lever, GO ai-01 2026-11-02): reserve the head
            // of the page for passage groups. Runs after EVERY group-removing
            // stage (machine-output filter, per-task cap,
            // cross-task dedup) so the reservation composes the page that is
            // actually returned, and BEFORE context expansion so the neighbor
            // turns attach around the final representatives. Candidates come
            // from the page below the window, then from the pool captured
            // above the cut. Rollback: SEMANTIC_PASSAGE_SLOTS=0.
            const passageSlotStats = composePassageSlots(
                groupedResults,
                PASSAGE_SLOT_WINDOW,
                PASSAGE_SLOT_MIN,
                poolForSlots,
                adjacentStash,
            );
            // #2609 q4 (B): swap the stashed adjacent turn in as representative
            // for WINDOW groups only — composition is done, so no later stage
            // reasons about the short representative, and groups outside the
            // window keep their legacy payload untouched.
            let adjacentRepresentatives = 0;
            for (const group of groupedResults.slice(0, PASSAGE_SLOT_WINDOW)) {
                const derived = adjacentStash.get(group);
                if (!derived) continue;
                if (group.chunks[0]?.snippet !== derived.snippet) {
                    group.chunks.unshift(derived);
                    adjacentRepresentatives++;
                }
            }
            if (passageSlotStats.groups_promoted > 0 || adjacentRepresentatives > 0) {
                // A promoted group never went through the stats/dedup stages
                // (they ran on the pre-composition page): complete its
                // enrichment, re-check the WHOLE composed page for cross-task
                // duplicates (fleet MEMORY.md echoes are byte-identical across
                // seats — a promoted echo must not double-show a passage the
                // window already carries), and re-truncate to max_results so
                // the demoted tail gives way to the promotions, not to nothing.
                for (const group of groupedResults) {
                    const cached = group.conversation_stats ? undefined : conversationCache.get(conversationIdOf(group.taskId));
                    if (cached) {
                        group.conversation_stats = buildConversationStats(await announceStoredMessageCount(cached));
                    }
                }
                const secondDedupPass = dedupGroupedChunksByContent(groupedResults);
                dedupStats.duplicates_removed += secondDedupPass.duplicates_removed;
                dedupStats.groups_pruned += secondDedupPass.groups_pruned;
                if (groupedResults.length > effectiveMaxResults) {
                    groupedResults = groupedResults.slice(0, effectiveMaxResults);
                }
            }

            // #2609 V3 (rubric (c) — surrounding context): expand the turns adjacent
            // to each retained task's best chunk. Runs after every filter/prune stage
            // so no fetch is wasted; non-blocking on failure; rollback via
            // SEARCH_CONTEXT_EXPANSION=0.
            const contextAttached = await attachConversationContext(groupedResults, qdrant, collectionName, adjacentTurnMemo);

            // roo-extensions#6076: a dropped lead that outscores the page is named in a
            // sentence of its own, on a page that holds a certified human passage too
            // (the #5822 advisory below speaks only when the page holds none). Counted on
            // the page as it is returned: every group-removing stage has run.
            const droppedLeadAdvisory = filtersMachineOutput && isDroppedLeadAdvisoryEnabled()
                ? buildDroppedLeadAdvisory(
                    droppedLeads,
                    groupedResults.length > 0
                        ? groupedResults.reduce((best, group) => Math.max(best, group.best_score), 0)
                        : null,
                    args,
                )
                : null;

            // Cross-machine analysis
            const allHosts = filteredResults.map(r => r.metadata.host_os);
            const machinesFound = [...new Set(allHosts)];
            const resultsByMachine: { [key: string]: number } = {};
            for (const host of allHosts) {
                resultsByMachine[host] = (resultsByMachine[host] || 0) + 1;
            }

            // #5822: HONEST ABSENCE. A page with no certified human passage used to
            // be returned silently — the caller saw 6 "human" groups that were all
            // harness envelopes or agent prose, and concluded the answer was not
            // indexed. Measured 26/12 on the real #5822 query: 43 results, 6 groups,
            // human_passages 36 by the bin, none of them typed by the user. The
            // advisory says what the page holds and what was read, and points at
            // the rerun / the other corpus; it never invents a passage. Quiet when
            // the page carries a certified human passage or the bins are rolled back.
            let humanPassageAdvisory: {
                reason: 'no_certified_human_passage';
                message: string;
                candidates_read: number;
                excluded_as_machine_output: number;
                returned_groups: number;
                harness_turns_on_page: Partial<Record<HarnessTurnKind, number>>;
                agent_syntheses_on_page: number;
                indeterminate_on_page: number;
                dropped_leads?: Array<{ task_id: string; message_index?: number; workspace?: string; kind: MachineOutputKind; score: number }>;
            } | null = null;
            if (isAuthorshipBinsEnabled() && groupedResults.length > 0) {
                let pageHumanPassages = 0;
                let pageAgentSyntheses = 0;
                let pageIndeterminate = 0;
                const pageHarnessByKind: Partial<Record<HarnessTurnKind, number>> = {};
                for (const group of groupedResults) {
                    for (const chunk of group.chunks ?? []) {
                        const kindless = !chunk.machine_output_kind && !chunk.harness_turn_kind && !chunk.agent_report_kind;
                        let bin = chunk.authorship_bin;
                        // The DERIVED adjacent chunk carries no bin (its scroll read
                        // omits `source`): it is counted on its form alone, the same
                        // rule the passage slot applied when it promoted it. A
                        // kindless chunk with a bin is taken at its bin.
                        if (bin === undefined && kindless) {
                            bin = chunk.role === 'assistant'
                                ? 'agent_syntheses'
                                : chunk.role === 'user' && chunk.tool_continuation_status !== 'unknown'
                                    && classifyHumanPassageExclusion(chunk.snippet ?? '') === null
                                    ? 'human_passages'
                                    : 'indeterminate';
                        }
                        if (bin === 'human_passages') pageHumanPassages++;
                        else if (bin === 'agent_syntheses') pageAgentSyntheses++;
                        else if (bin === 'indeterminate') pageIndeterminate++;
                        if (chunk.harness_turn_kind) {
                            pageHarnessByKind[chunk.harness_turn_kind] = (pageHarnessByKind[chunk.harness_turn_kind] ?? 0) + 1;
                        }
                    }
                }
                if (pageHumanPassages === 0) {
                    const excludedTotal = excludedByMachineOutput + excludedByProvenance;
                    const harnessTotal = Object.values(pageHarnessByKind).reduce((a, b) => a + (b ?? 0), 0);
                    const kindsSummary = [
                        harnessTotal > 0 ? `${harnessTotal} harness turn(s)` : null,
                        pageAgentSyntheses > 0 ? `${pageAgentSyntheses} agent prose chunk(s)` : null,
                        pageIndeterminate > 0 ? `${pageIndeterminate} chunk(s) of indeterminate provenance` : null,
                    ].filter(Boolean).join(', ');
                    const sentences = [
                        `No certified human passage on this page: ${groupedResults.length} group(s) returned, none certified human-authored${kindsSummary ? ` (${kindsSummary})` : ''}.`,
                        `${candidatesFetched} candidate(s) read; ${excludedTotal} excluded as machine output.`,
                        ...(exclude_tool_results && excludedTotal > 0
                            ? ['A human answer that exists only inside a tool result (an inbox read, a relayed quote) is dropped by exclude_tool_results=true: rerun with exclude_tool_results=false to see it.']
                            : []),
                        // roo-extensions#6076: the lead that outscores the page, named. The
                        // same sentence stands in its own field when this advisory is
                        // silent (a certified human passage is on the page).
                        ...(droppedLeadAdvisory ? [droppedLeadAdvisory.message] : []),
                        'What was read certifies no human passage for this query; a fact that is a notion of code is read by codebase_search, not by the conversation index.',
                    ];
                    const topDropped = [...droppedLeads]
                        .sort((a, b) => b.score - a.score)
                        .slice(0, DROPPED_LEAD_LIMIT);
                    humanPassageAdvisory = {
                        reason: 'no_certified_human_passage',
                        message: sentences.join(' '),
                        candidates_read: candidatesFetched,
                        excluded_as_machine_output: excludedTotal,
                        returned_groups: groupedResults.length,
                        harness_turns_on_page: pageHarnessByKind,
                        agent_syntheses_on_page: pageAgentSyntheses,
                        indeterminate_on_page: pageIndeterminate,
                        ...(topDropped.length > 0 ? { dropped_leads: topDropped } : {}),
                    };
                }
            }

            // #5853: a call that spent refill window(s) says what it read and where the
            // reading stopped, with or without a human passage on the page (the #5822
            // advisory above speaks only when the page holds none). Measured live 27/12
            // on a `role: user` call: 1,800 candidates read, 1,734 of them tool output
            // dropped on the way, 9 of 10 groups returned — and not one word about it.
            // A page that holds fewer groups than asked for while lower ranks were never
            // read is the case p34 of #5822: the answer must say the budget was spent.
            // A filled page says where reading stopped too: the passage the caller looks
            // for may sit below that rank.
            const readingMessage = refillWindows === 0 && !refillCameBackEmpty ? null : (() => {
                const excludedTotal = excludedByMachineOutput + excludedByProvenance;
                const read = refillWindows > 0
                    ? `${candidatesFetched} candidate(s) in ${refillWindows + 1} window(s) (first window ${firstWindowCount}, then ${refillWindows} refill window(s))`
                    : `${candidatesFetched} candidate(s) in the first window`;
                const dropped = excludedTotal > 0
                    ? `; ${excludedTotal} dropped as tool output (${excludedByMachineOutput} by their opening, ${excludedByProvenance} as continuations of a split tool output)`
                    : '';
                const filled = `${groupedResults.length} of ${effectiveMaxResults} group(s) filled`;
                // An empty refill window leaves nothing to say about lower ranks: the
                // engine asked for them and got none.
                const stopped = refillCameBackEmpty
                    ? `the refill window came back empty.`
                    : `a passage ranked lower was never read.`;
                const lead = groupedResults.length >= effectiveMaxResults ? 'Reading:' : 'Reading budget spent:';
                return `${lead} ${read}${dropped}; ${filled}. Reading stopped at rank ${effectiveOffset + candidatesFetched}: ${stopped}`;
            })();

            // Build enriched report
            const searchReport = {
                // #1496: Observability — semantic succeeded, no fallback
                fallback_used: false,
                original_search_mode: 'semantic',
                actual_search_mode: 'semantic',
                current_machine: {
                    host_id: currentHostId,
                    search_timestamp: new Date().toISOString(),
                    query: search_query,
                    results_count: filteredResults.length,
                    unique_tasks: groupedResults.length,
                    ...(continuationDiagnostics.classified > 0 || continuationDiagnostics.unresolved.length > 0 ? {
                        tool_continuations: {
                            classified: continuationDiagnostics.classified,
                            unresolved_count: continuationDiagnostics.unresolved.length,
                            ...(continuationDiagnostics.unresolved.length > 0 ? {
                                warning: `${continuationDiagnostics.unresolved.length} continuation(s) have unverified provenance and are not certified human-authored.`,
                            } : {}),
                        }
                    } : {}),
                    // #936: echo the effective offset so callers can chain pages
                    ...(effectiveOffset > 0 ? { offset: effectiveOffset } : {}),
                    // #636 Phase 2 + #1244 Couche 1.3: temporal filter info
                    // Le filtre est pousse en amont dans Qdrant (range filter sur 'timestamp')
                    // ET applique en defense-in-depth client-side (cf. filteredResults plus haut).
                    ...(parsedStartDateForQdrant || parsedEndDateForQdrant ? {
                        temporal_filter: {
                            start_date: start_date || null,
                            end_date: end_date || null,
                            pre_filter_count: results.length,
                            post_filter_count: filteredResults.length,
                        }
                    } : {}),
                    // #2766 (SDDD): cross-task dedup observability. Emitted only when
                    // dedup removed something OR is explicitly disabled (rollback
                    // visibility); quiet for the common 0-duplicate query.
                    ...(dedupStats.duplicates_removed > 0 || !dedupStats.enabled ? {
                        dedup: {
                            enabled: dedupStats.enabled,
                            mode: dedupStats.mode,
                            duplicates_removed: dedupStats.duplicates_removed,
                            groups_pruned: dedupStats.groups_pruned,
                        }
                    } : {}),
                    // #956 résiduel (ai-01 c.160 Item 4): diversify-cap observability.
                    // Emitted only when the per-task cap actually truncated groups, so the
                    // baseline (how often cap=2 binds → recall left on the table) becomes
                    // measurable before any decision to raise DIVERSIFY_MAX_CHUNKS_PER_TASK.
                    ...(diversifyStats.truncated_groups > 0 ? {
                        diversify: {
                            cap_per_task: DIVERSIFY_MAX_CHUNKS_PER_TASK,
                            truncated_groups: diversifyStats.truncated_groups,
                            chunks_capped: diversifyStats.chunks_capped,
                        }
                    } : {}),
                    // #2609 q4: fragment de-rank observability. Emitted only when the
                    // malus fired OR is explicitly disabled (rollback visibility) —
                    // quiet for the common fragment-free query, same convention as
                    // dedup/diversify/context-expansion above.
                    ...(fragmentMalusApplied > 0 || process.env.SEMANTIC_FRAGMENT_MALUS === '0' ? {
                        fragment_malus: {
                            applied: fragmentMalusApplied,
                            // #2609 V3 r2 (review pt 2): on the default arm NO single
                            // factor is applied — each taxed chunk pays its own. `factor`
                            // is a legacy-arm field again (where it is exact), and the
                            // default arm reports the min/mean of what it actually
                            // applied, so a dashboard never reads 0.85 as "the" factor.
                            signal: isLegacyFragmentRule() ? 'legacy' : 'passage-quality',
                            ...(isLegacyFragmentRule()
                                ? { min_chars: FRAGMENT_MALUS_MIN_CHARS, factor: FRAGMENT_MALUS_FACTOR }
                                : {
                                    min_words: PASSAGE_MIN_WORDS,
                                    ...(fragmentMalusApplied > 0 ? {
                                        min_factor: fragmentFactorMin,
                                        mean_factor: Math.round((fragmentFactorSum / fragmentMalusApplied) * 10000) / 10000,
                                    } : {}),
                                }),
                            enabled: process.env.SEMANTIC_FRAGMENT_MALUS !== '0',
                        }
                    } : {}),
                    // #2609 q4: request-form de-rank observability, same quiet convention.
                    ...(requestMalusApplied > 0 || !isRequestMalusEnabled() ? {
                        request_malus: {
                            applied: requestMalusApplied,
                            factor: REQUEST_MALUS_FACTOR,
                            max_chars: REQUEST_MALUS_MAX_CHARS,
                            enabled: isRequestMalusEnabled(),
                        }
                    } : {}),
                    // #4352: machine-output de-rank observability, same quiet convention.
                    ...(machineOutputApplied > 0 || process.env.SEMANTIC_MACHINE_OUTPUT_MALUS === '0' ? {
                        machine_output_malus: {
                            applied: machineOutputApplied,
                            by_kind: machineOutputByKind,
                            factor: MACHINE_OUTPUT_MALUS_FACTOR,
                            enabled: process.env.SEMANTIC_MACHINE_OUTPUT_MALUS !== '0',
                        }
                    } : {}),
                    // #4939: harness-turn de-rank observability, same quiet convention.
                    ...(harnessTurnApplied > 0 || !isHarnessTurnMalusEnabled() ? {
                        harness_turn_malus: {
                            applied: harnessTurnApplied,
                            by_kind: harnessTurnByKind,
                            factor: HARNESS_TURN_MALUS_FACTOR,
                            enabled: isHarnessTurnMalusEnabled(),
                        }
                    } : {}),
                    // #4992: agent-report de-rank observability, same quiet convention.
                    ...(agentReportApplied > 0 || !isAgentReportMalusEnabled() ? {
                        agent_report_malus: {
                            applied: agentReportApplied,
                            by_kind: agentReportByKind,
                            factor: AGENT_REPORT_MALUS_FACTOR,
                            enabled: isAgentReportMalusEnabled(),
                        }
                    } : {}),
                    // #4992 (iii): assistant-authorship PROVENANCE observability, same quiet
                    // convention. There is no factor: the class carries a kind
                    // and never moves a score. `carried` counts assistant PROSE
                    // chunks only (the one-class-one-provenance guard above), so a
                    // reader does not mistake it for the share of the corpus that
                    // is agent-authored.
                    ...(assistantTurnCarried > 0 || !isAssistantTurnProvenanceEnabled() ? {
                        assistant_turn_provenance: {
                            carried: assistantTurnCarried,
                            by_kind: assistantTurnByKind,
                            enabled: isAssistantTurnProvenanceEnabled(),
                        }
                    } : {}),
                    // #4992 (iv): authorship-bin observability, same quiet
                    // convention. `human_passages_other` is the 13/12 « autre »
                    // residual inside the human bin — today the whole bin, by
                    // construction (the bin is an exclusion list; no positive
                    // human form exists), rendered so the unverified share is
                    // visible rather than assumed clean.
                    ...(humanPassages > 0 || agentSyntheses > 0 || authorshipIndeterminate > 0 || !isAuthorshipBinsEnabled() ? {
                        authorship_bins: {
                            human_passages: humanPassages,
                            agent_syntheses: agentSyntheses,
                            indeterminate: authorshipIndeterminate,
                            human_passages_other: humanPassagesOther,
                            enabled: isAuthorshipBinsEnabled(),
                        }
                    } : {}),
                    // #5822: the page carries no certified human passage — say so
                    // instead of returning a silent page of harness turns.
                    ...(humanPassageAdvisory ? { human_passage_advisory: humanPassageAdvisory } : {}),
                    // roo-extensions#6076: a dropped lead scores above the best group served —
                    // say so, whatever the page holds.
                    ...(droppedLeadAdvisory ? { dropped_lead_advisory: droppedLeadAdvisory } : {}),
                    // #2609 review (MAJOR 2): the residual between the requested budget and what
                    // the filter left is measured, not assumed. Emitted only when the filter
                    // consumed candidates or a refill window was spent - quiet for the common
                    // query, same convention as dedup/diversify above.
                    ...(excludedByMachineOutput > 0 || excludedByProvenance > 0 || refillWindows > 0 ? {
                        recall_budget: {
                            requested_groups: effectiveMaxResults,
                            returned_groups: groupedResults.length,
                            candidates_fetched: candidatesFetched,
                            candidates_after_filter: filteredResults.length,
                            excluded_by_machine_output: excludedByMachineOutput,
                            excluded_by_provenance: excludedByProvenance,
                            refill_windows: refillWindows,
                            budget_filled: groupedResults.length >= effectiveMaxResults,
                            // #5853: present once a refill window was spent or came back empty.
                            ...(readingMessage ? {
                                first_unread_rank: effectiveOffset + candidatesFetched,
                                message: readingMessage,
                            } : {}),
                        }
                    } : {}),
                    // #2609 V3 (rubric (c)): context-expansion observability. Emitted
                    // only when it attached something OR is explicitly disabled
                    // (rollback visibility) — quiet for the common query, same
                    // convention as dedup/diversify above.
                    ...(contextAttached > 0 || process.env.SEARCH_CONTEXT_EXPANSION === '0' ? {
                        context_expansion: {
                            attached_groups: contextAttached,
                            enabled: process.env.SEARCH_CONTEXT_EXPANSION !== '0',
                        }
                    } : {}),
                    // #2609 q4: passage-slot reservation observability. Emitted only
                    // when the lever actually composed the page OR is explicitly
                    // disabled (rollback visibility) — quiet for the common
                    // already-composed query, same convention as the levers above.
                    ...(passageSlotStats.groups_promoted > 0 || !passageSlotStats.enabled ? {
                        passage_slots: {
                            enabled: passageSlotStats.enabled,
                            window: PASSAGE_SLOT_WINDOW,
                            min_passage_groups: PASSAGE_SLOT_MIN,
                            floor_chars: PASSAGE_SLOT_FLOOR_CHARS,
                            groups_promoted: passageSlotStats.groups_promoted,
                            groups_promoted_from_pool: passageSlotStats.groups_promoted_from_pool,
                            groups_promoted_adjacent: passageSlotStats.groups_promoted_adjacent,
                            adjacent_representatives: adjacentRepresentatives,
                            groups_demoted: passageSlotStats.groups_demoted,
                        }
                    } : {})
                },
                cross_machine_analysis: {
                    machines_found: machinesFound,
                    results_by_machine: resultsByMachine
                },
                results: groupedResults
            };

            return {
                isError: false,
                content: [{
                    type: 'text',
                    text: JSON.stringify(searchReport, null, 2)
                }]
            };

        } catch (semanticError) {
            // #1232: Activate circuit breaker on HTTP 5xx OR AbortError/timeout
            // #4880: arm the breaker of the component that ACTUALLY failed. Pre-#4880
            // (and with SEARCH_BREAKER_PER_COMPONENT=0) every such failure armed the
            // embedding breaker, so a Qdrant timeout got reported back as
            // `embedding_circuit_breaker_active` for the whole TTL — wrong component.
            const failureShape = semanticFailureShape(semanticError);
            if (failureShape.tripsBreaker) {
                if (isPerComponentBreakerEnabled() && failedStage === 'search') {
                    lastQdrantFailureTime = Date.now();
                    console.warn(`[WARN] #4880: Qdrant search circuit breaker activated for ${QDRANT_SEARCH_CIRCUIT_BREAKER_TTL_MS / 1000}s (vector store failed or timed out)`);
                } else {
                    lastEmbeddingFailureTime = Date.now();
                    console.warn(`[WARN] #1232: Embedding circuit breaker activated for ${EMBEDDING_CIRCUIT_BREAKER_TTL_MS / 1000}s`);
                }
            }

            const semanticErrorMsg = semanticError instanceof Error ? semanticError.message : String(semanticError);

            // #2063 P1: Classify the error for actionable diagnostics
            const classified = await classifySearchError(semanticError, failedStage);

            // #1496: Strict mode — propagate the classified error instead of silently
            // falling back to text. Callers that explicitly requested semantic
            // (like `roosync_search(action: "semantic")`) need to know when the
            // embedding backend is down, otherwise they treat text results as
            // semantic and real regressions go unnoticed for days (cf #1407, #1451).
            if (args.strict_mode) {
                console.warn(`[WARN] Semantic search failed in strict_mode (${classified.mode}): ${semanticErrorMsg}`);
                return {
                    isError: true,
                    content: [{
                        type: 'text',
                        text: formatClassifiedError(classified) +
                              `\n\n  Fallback: use roosync_search(action: "text") for text-based search.`
                    }]
                };
            }

            console.warn(`[WARN] Semantic search failed (${classified.mode}), falling back to text: ${semanticErrorMsg}`);

            // #1496: Determine fallback reason from classified error
            // #4880: name the component that failed — a Qdrant timeout used to be
            // reported as `embedding_timeout` (SEARCH_BREAKER_PER_COMPONENT=0 keeps that).
            const qdrantFailed = isPerComponentBreakerEnabled() && failedStage === 'search';
            const fallbackReason: FallbackReason = failureShape.isTimeout
                ? (qdrantFailed ? 'qdrant_timeout' : 'embedding_timeout')
                : (qdrantFailed ? 'qdrant_api_error' : 'embedding_api_error');

            // Fallback vers la recherche textuelle simple (legacy — default path)
            try {
                const fallbackResult = await fallbackHandler(
                    textFallbackArgs,
                    conversationCache
                );

                // #1496: Tag fallback results so callers know semantic failed
                return injectFallbackMeta(fallbackResult, fallbackReason);
            } catch (fallbackError) {
                console.log(`[ERROR] Fallback handler a échoué: ${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`);
                return {
                    isError: false,
                    content: [{
                        type: 'text',
                        text: `Semantic search failed (${classified.mode}), fallback also failed: ${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}\n\n` +
                              `Diagnostics: ${classified.message}\nHint: ${classified.hint}`
                    }] as any
                };
            }
        }
    }
};