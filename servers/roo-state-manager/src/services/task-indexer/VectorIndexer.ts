import { promises as fs } from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { Schemas } from '@qdrant/js-client-rest';
import { getQdrantClient } from '../qdrant.js';
import getOpenAIClient, { getEmbeddingModel, getEmbeddingDimensions } from '../openai.js';
import { validateVectorGlobal, sanitizePayload } from './EmbeddingValidator.js';
import { extractChunksFromTask, extractChunksFromClaudeSession, splitChunk, Chunk, MAX_CHUNKS_PER_TASK, workspaceBasename } from './ChunkExtractor.js';
import { networkMetrics } from './QdrantHealthMonitor.js';
import { GenericError, GenericErrorCode } from '@vibesync/core/types/errors';
import { getDefaultLogger } from '@vibesync/core/utils/logger';
import { loadIndexedHashLedger, appendIndexedHashes, appendAbsentHashes, appendIndexedHeads, clearIndexedHashLedgers } from './IndexedHashLedger.js';

/**
 * #4992: is this the HEAD of a split original — part 1 of a message that was cut
 * into several points? It is the point the search's provenance pass retrieves BY
 * ID to classify parts 2..n, so it must exist under its own id.
 */
function isSplitHead(chunk: { original_chunk_id?: string; chunk_index?: number } | undefined): boolean {
    return !!chunk?.original_chunk_id && chunk.chunk_index === 1;
}

type PointStruct = Schemas['PointStruct'];
/** #5670: a point as reported after it was written — its vector is in Qdrant, not kept here. */
export type IndexedPoint = Omit<PointStruct, 'vector'>;

const COLLECTION_NAME = process.env.QDRANT_COLLECTION_NAME || 'roo_tasks_semantic_index';

/**
 * #4352 loop instrumentation output (ai-01 amend, 08/11): the leader's host is
 * a Claude session — `console.log` goes to stderr, which Claude Code does NOT
 * journal, so the [#4352-loop] lines were unreadable on ai-01 (0 occurrence in
 * the mcp-logs; the file logger is the only persistent channel). Route them
 * through the default logger: it writes the roosync-YYYYMMDD.log file AND
 * echoes to stderr, so both channels carry the line.
 */
export function loopLog(line: string): void {
    getDefaultLogger().info(line);
}

/**
 * #5537 (point 1, decision issuecomment-7925567853): client abort budget for the
 * final `wait=true` batch, in ms. Default 75 000 — above the engine's own wait
 * horizon (measured 21/12: `wait_timeout` at ~60.04 s), so the client READS the
 * engine's answer instead of abandoning the request at `QDRANT_TIMEOUT_MS`
 * (15 s) and re-sending the same batch while the server still works on it.
 * Read at call time so tests can set it per-test via env. `0` or an unparsable
 * value falls back to the default. Reads are untouched (`getQdrantClient()`
 * without options keeps its own 15 s default; the extended client is only
 * handed out for a budget strictly above it, #4880).
 */
export function waitUpsertBudgetMs(): number {
    const parsed = Number.parseInt(process.env.QDRANT_WAIT_UPSERT_TIMEOUT_MS ?? '75000', 10);
    if (!Number.isFinite(parsed) || parsed <= 0) return 75000;
    return parsed;
}

/**
 * #5537 (point 1): explicit engine-side `timeout` for the `wait=true` batch, in
 * SECONDS (integer — the REST route parses `?timeout=` as
 * `Option<DurationSeconds<String>>`, `src/common/update.rs:42-43` in v1.20.2).
 * With a user-supplied timeout the engine answers `200 {status: "wait_timeout"}`
 * when its wait horizon is reached, instead of the `Timeout` error path
 * (`lib/collection/src/collection/point_ops.rs:269-283`: `is_user_timeout =
 * timeout.is_some()`); `wait_timeout` is retryable, never permanent (point IDs
 * are deterministic, so a re-upsert is harmless).
 * Half the client budget, floored — 37 s at the 75 s default: below the
 * engine's ~60 s horizon AND below the client abort, so the engine's own
 * answer is the one that arrives first. Minimum 1 s (the route rejects 0).
 */
export function waitUpsertEngineTimeoutSeconds(): number {
    return Math.max(1, Math.floor(waitUpsertBudgetMs() / 2000));
}

/** Class of a failed upsert batch, for the durable per-batch line (#5537 point 2). */
export type UpsertBatchErrorClass =
    | 'client_timeout'
    | 'wait_timeout'
    | 'connection_reset'
    | 'http'
    | 'unknown';

/**
 * #5537 (point 2): typed class for a rejected upsert. Structural signals first
 * (`.name` of the client's own timeout wrapper, `.status` — the `ApiError` the
 * client raises for 400/408/503 carries it, MEASURED 22/12 — socket codes),
 * message substring LAST — a `QdrantClientTimeoutError` whose message is "This
 * operation was aborted" must class `client_timeout`.
 * `wait_timeout` is passed by its own call site (it arrives as a RESOLVED 200,
 * not an error); this classifier only sees rejections.
 */
export function classifyUpsertError(error: any): UpsertBatchErrorClass {
    const name = error?.name;
    const code = error?.code ?? error?.cause?.code;
    const status = upsertErrorHttpStatus(error);
    if (name === 'QdrantClientTimeoutError') return 'client_timeout';
    if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'ETIMEDOUT') return 'connection_reset';
    if (typeof status === 'number' && Number.isFinite(status)) return 'http';
    const msg = String(error?.message ?? '').toLowerCase();
    if (msg.includes('socket hang up') || msg.includes('connection reset')) return 'connection_reset';
    if (msg.includes('timeout') || msg.includes('timed out') || msg.includes('operation was aborted')) {
        return 'client_timeout';
    }
    return 'unknown';
}

/**
 * #5537 (point 2): ONE durable line per FAILED upsert batch — not per task.
 * `console.*` goes to the MCP host's stderr, which Claude Code does NOT
 * journal (measured 21/12 on po-2026: 0 `[safeQdrantUpsert]` line persisted),
 * so the engine-side 400/408 bodies and the per-type failure counts were
 * unreadable on every seat. `loopLog` writes `roosync-YYYYMMDD.log`.
 *
 * Fields: class / batch duration / points / attempt / HTTP status / the first
 * ≤ 200 bytes of the response body when there is one. NO URL (the Qdrant URL
 * can carry credentials) and no payload — the body snippet is bounded and the
 * point dump is deliberately not repeated here.
 */
function upsertBatchFailureLine(args: {
    cls: UpsertBatchErrorClass;
    durationMs: number;
    points: number;
    attempt: number;
    maxAttempts: number;
    batchIndex: number;
    totalBatches: number;
    wait: boolean;
    status?: number;
    body?: string;
}): string {
    const statusField = typeof args.status === 'number' ? ` http_status=${args.status}` : '';
    const bodyField = args.body ? ` body=${JSON.stringify(args.body.slice(0, 200))}` : '';
    return `[#5537-upsert-fail] class=${args.cls} batch=${args.batchIndex + 1}/${args.totalBatches}`
        + ` attempt=${args.attempt}/${args.maxAttempts} points=${args.points} wait=${args.wait}`
        + ` duration_ms=${args.durationMs}${statusField}${bodyField}`;
}

/**
 * HTTP status of a rejected upsert, whichever shape the client used. MEASURED
 * 22/12 against `@qdrant/js-client-rest@1.20.0` with a fake HTTP server: a 400,
 * a 408 and a 503 all reject with an `ApiError` carrying `.status` and `.data`
 * (the response body — the 99-byte body of #5537); `.name` is a plain "Error".
 * `QdrantClientUnexpectedResponseError` (status only in its message,
 * `dist/esm/errors.js`) and the test doubles' `.response.status` are kept as
 * fallbacks.
 */
export function upsertErrorHttpStatus(error: any): number | undefined {
    const direct = error?.status ?? error?.response?.status;
    if (typeof direct === 'number' && Number.isFinite(direct)) return direct;
    if (typeof error?.message === 'string') {
        const m = /^Unexpected Response:\s*(\d{3})/.exec(error.message);
        if (m) return Number.parseInt(m[1], 10);
    }
    return undefined;
}

/** Bounded, credential-free body snippet of a rejected upsert (#5537 point 2). */
function upsertErrorBodySnippet(error: any): string | undefined {
    // MEASURED 22/12: the client's `ApiError` puts the raw response body in
    // `.data` (object for a JSON response, string otherwise) — this is the
    // 99-byte body that no side could capture before.
    const data = error?.data ?? error?.response?.data;
    if (data !== undefined && data !== null) {
        try { return typeof data === 'string' ? data : JSON.stringify(data); } catch { return String(data); }
    }
    // Fallback shape: `QdrantClientUnexpectedResponseError` embeds the body in
    // its message ("Unexpected Response: 400 (Bad Request)\nRaw response
    // content:\n{…}", truncated by the client itself at MAX_CONTENT = 200).
    if (typeof error?.message === 'string' && /^Unexpected Response:/.test(error.message)) {
        const idx = error.message.indexOf('\n');
        if (idx >= 0) return error.message.slice(idx + 1);
        return error.message;
    }
    return undefined;
}

/** Configurable batch size for Qdrant upserts (was hardcoded to 1 for debug) */
const INDEXING_BATCH_SIZE = Math.max(1, parseInt(process.env.INDEXING_BATCH_SIZE || '50', 10) || 50);

// --- Circuit Breaker Configuration ---
const MAX_RETRY_ATTEMPTS = 3;
const RETRY_DELAY_MS = 2000; // 2 seconds
const CIRCUIT_BREAKER_TIMEOUT_MS = 30000; // 30 seconds — FIRST open window

/**
 * #4879: ceiling of the OPEN window, in ms. The window doubles with every
 * consecutive fail-out past the trip threshold (30 s, 60 s, 120 s, …) up to
 * this ceiling; one success resets it. Read at call time so tests can set it
 * per-test via env.
 *
 * Why: with a fixed 30 s window, every indexer process of the fleet sent a full
 * HALF_OPEN upsert (3 attempts of up to 15 s) into a stalled Qdrant every ~35 s,
 * for as long as the stall lasted — the indexer kept feeding the saturation it
 * was suffering from (measured 23/11: data plane dead, 100 % of the wave on
 * `roo_tasks_semantic_index`).
 *
 * Default 900000 (15 min). `0`, any value below the first window, or any
 * unparsable value is the kill-switch restoring the fixed 30 s window.
 */
export function breakerMaxOpenMs(): number {
    const parsed = Number.parseInt(process.env.QDRANT_BREAKER_MAX_OPEN_MS ?? '900000', 10);
    if (!Number.isFinite(parsed) || parsed < CIRCUIT_BREAKER_TIMEOUT_MS) return CIRCUIT_BREAKER_TIMEOUT_MS;
    return parsed;
}

/**
 * #4879: OPEN window for a given consecutive-failure count. The breaker trips
 * at MAX_RETRY_ATTEMPTS failures with the first window; each further failure
 * (a failed HALF_OPEN probe) doubles it, capped by {@link breakerMaxOpenMs}.
 */
export function breakerOpenWindowMs(failures: number): number {
    const extra = Math.max(0, failures - MAX_RETRY_ATTEMPTS);
    // Exponent bounded so the product stays finite; the cap does the real work.
    const grown = CIRCUIT_BREAKER_TIMEOUT_MS * Math.pow(2, Math.min(extra, 20));
    return Math.min(grown, breakerMaxOpenMs());
}

// --- #4352 (c.325): bounded in-task upsert recovery at the WINDOW boundary ---
// One breaker window (+ margin) between recovery re-entries: after
// `recordFailure()` at MAX_RETRY_ATTEMPTS the breaker is OPEN for
// CIRCUIT_BREAKER_TIMEOUT_MS, so a re-entry landing just past that window
// probes HALF_OPEN with exactly one batch — the breaker's own semantics.
const UPSERT_RECOVERY_PAUSE_MS = CIRCUIT_BREAKER_TIMEOUT_MS + 5000;
// #4879 review W1: a grown breaker window (up to 15 min) is waited out in
// slices of at most this length, each followed by the g5 fence check and an
// onProgress beat — the inactivity watchdog (default 180 s) must keep seeing a
// live loop. No Qdrant call happens between slices.
const UPSERT_RECOVERY_SLICE_MS = 60000;

/**
 * #4352 (c.325): total wall-clock budget a single indexTask ATTEMPT may spend
 * recovering a failed window upsert, in ms. Read at attempt start so tests can
 * set it per-test via env. `0` (or any unparsable value) is the kill-switch
 * restoring the pre-#4352 behaviour: fail the window immediately.
 * Default 600000 (10 min) — measured against the 09/11 optimizer wedge
 * (median: minutes; the ~90 min tail stays covered by the task-level retry +
 * B2 pre-flight dedup, which is why those are kept unchanged).
 */
export function upsertRecoveryBudgetMs(): number {
    const parsed = Number.parseInt(process.env.QDRANT_UPSERT_RECOVERY_MS ?? '600000', 10);
    if (!Number.isFinite(parsed) || parsed < 0) return 0;
    return parsed;
}
type CircuitBreakerState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';
let circuitBreakerState: CircuitBreakerState = 'CLOSED';
let failureCount = 0;
let lastFailureTime = 0;
let collectionSetup: Promise<void> | undefined;

function invalidateCollectionSetup(): void {
    collectionSetup = undefined;
}

function ensureCollectionSetupOnce(): Promise<void> {
    if (!collectionSetup) {
        const pending = ensureCollectionExists();
        collectionSetup = pending;
        pending.catch(() => {
            if (collectionSetup === pending) invalidateCollectionSetup();
        });
    }
    return collectionSetup;
}

function isCollectionNotFound(error: any): boolean {
    if ((error?.status ?? error?.response?.status) === 404) return true;
    return /\b404\b|not.?found|doesn'?t exist|does not exist|no such/i.test(String(error?.message ?? error ?? ''));
}

function invalidateCollectionSetupOnNotFound(error: any): void {
    if (isCollectionNotFound(error)) invalidateCollectionSetup();
}

/**
 * #2165: Observable circuit-breaker state.
 *
 * The Qdrant circuit breaker used to be a silent module-level variable: when it
 * opened, `safeQdrantUpsert` returned `false` and `indexTask` threw — but nothing
 * upstream could see *why* writes were failing, nor avoid the expensive embedding
 * computation that precedes the (doomed) upsert. Under sustained Qdrant latency
 * this produced the embedding-server hammering described in #2165: chunks were
 * re-embedded every background cycle even though every upsert was being rejected.
 *
 * Exposing the state lets `indexTask` short-circuit BEFORE embedding, and lets
 * diagnostics surface the breaker instead of guessing.
 */
export interface CircuitBreakerSnapshot {
    state: CircuitBreakerState;
    failureCount: number;
    lastFailureTime: number;
    /** ms remaining before an OPEN breaker is allowed to probe (HALF_OPEN). 0 when not OPEN. */
    msUntilHalfOpen: number;
}

export function getCircuitBreakerState(): CircuitBreakerSnapshot {
    let msUntilHalfOpen = 0;
    if (circuitBreakerState === 'OPEN') {
        msUntilHalfOpen = Math.max(0, breakerOpenWindowMs(failureCount) - (Date.now() - lastFailureTime));
    }
    return {
        state: circuitBreakerState,
        failureCount,
        lastFailureTime,
        msUntilHalfOpen,
    };
}

/**
 * #2165: Returns true when the circuit breaker would reject an upsert right now.
 * Unlike `canMakeRequest()` (which has the side effect of transitioning OPEN→HALF_OPEN),
 * this is a pure read used by `indexTask` to decide whether embedding is even worth it.
 */
export function isCircuitBreakerBlocking(): boolean {
    if (circuitBreakerState === 'CLOSED' || circuitBreakerState === 'HALF_OPEN') {
        return false;
    }
    // OPEN — blocking unless the cooldown has elapsed (next call would probe via HALF_OPEN)
    return (Date.now() - lastFailureTime) <= breakerOpenWindowMs(failureCount);
}

/** #2165: Test-only — reset breaker between unit tests without reimporting the module. */
export function resetCircuitBreakerForTest(): void {
    circuitBreakerState = 'CLOSED';
    failureCount = 0;
    lastFailureTime = 0;
}

/**
 * #2634: Runtime reset mechanism for embeddings circuit breaker.
 *
 * Call this to immediately reset the breaker state without requiring a VS Code restart.
 * Used by diagnostic tools and recovery procedures when Qdrant becomes available again
 * after an outage.
 *
 * Returns the previous state for logging/audit purposes.
 */
export function resetEmbeddingCircuitBreaker(): CircuitBreakerSnapshot {
    const previousState = getCircuitBreakerState();

    circuitBreakerState = 'CLOSED';
    failureCount = 0;
    lastFailureTime = 0;

    console.log(`✅ [#2634] Embedding circuit breaker reset by diagnostic tool. Previous state: ${previousState.state} (${previousState.failureCount} failures, ${previousState.msUntilHalfOpen}ms until half-open)`);

    return previousState;
}

// #2195: Per-cycle embedding metrics — in-process counters since MCP boot
export interface EmbeddingMetrics {
    /**
     * Sub-chunks embedded — the unit of WORK. `+= batch.length` on the batched path
     * (see :1067), so it is NOT a request count and must never be divided by a
     * per-request rate: at the default EMBEDDING_BATCH_SIZE of 16 the two differ
     * by a factor of 16 (ai-01 review #4352 g6, 29/10).
     */
    embeddings_called_total: number;
    /**
     * Embeddings HTTP requests ATTEMPTED — the unit the pacer counts
     * (acquireEmbeddingSlot, one slot per request). Incremented between the
     * successful slot acquisition and the call, so a REJECTED request still
     * counts: the pacer keeps the slot consumed on failure, and the g6 pass
     * bound (#4352) derives its allowance from this counter — counting only
     * successes would falsely attribute the pacing time of errored/fallback
     * attempts to a bound violation. `called` stays the completed-work
     * counter; reading the bound off `called` instead inflated the allowance
     * up to 16x on the batch path (`+= batch.length` at the default size).
     */
    embeddings_requests_total: number;
    embeddings_cached_hit_total: number;
    embeddings_preflight_skipped_total: number;
    embeddings_post_dedup_skipped_total: number;
    embeddings_circuit_breaker_blocked_total: number;
    embeddings_wrong_dim_total: number;
    embeddings_rate_limit_waited_total: number;
    preflight_batches_total: number;
    preflight_batches_qdrant_unreachable_total: number;
    preflight_chunks_returned_existing_total: number;
    preflight_chunks_returned_missing_total: number;
    /**
     * #4153: GAUGE, not a cumulative counter — live size of the embedding cache.
     * Surfaces in diagnose + the [EMB-METRICS] cycle log; a size that tracks the
     * configured cap (instead of climbing for the life of the process) is the
     * on-seat proof the #4153 eviction works.
     */
    embeddings_cache_size: number;
}

const _metrics: EmbeddingMetrics = {
    embeddings_called_total: 0,
    embeddings_requests_total: 0,
    embeddings_cached_hit_total: 0,
    embeddings_preflight_skipped_total: 0,
    embeddings_post_dedup_skipped_total: 0,
    embeddings_circuit_breaker_blocked_total: 0,
    embeddings_wrong_dim_total: 0,
    embeddings_rate_limit_waited_total: 0,
    preflight_batches_total: 0,
    preflight_batches_qdrant_unreachable_total: 0,
    preflight_chunks_returned_existing_total: 0,
    embeddings_cache_size: 0, // gauge placeholder — getEmbeddingMetrics() overrides with the live size
    preflight_chunks_returned_missing_total: 0,
};

export function getEmbeddingMetrics(): Readonly<EmbeddingMetrics> {
    return { ..._metrics, embeddings_cache_size: embeddingCache.size };
}

export function resetEmbeddingMetricsForTest(): void {
    for (const key of Object.keys(_metrics) as (keyof EmbeddingMetrics)[]) {
        _metrics[key] = 0;
    }
}

// 🛡️ CACHE ANTI-FUITE POUR ÉVITER EMBEDDINGS RÉPÉTÉS
const embeddingCache = new Map<string, { vector: number[], timestamp: number }>();
const EMBEDDING_CACHE_TTL = 7 * 24 * 60 * 60 * 1000; // 7 jours cache pour embeddings (FIX: augmenté de 24h)

/**
 * #4153: Hard cap on embeddingCache entries. The TTL alone was checked ONLY on read
 * (embeddingCache.get) — nothing ever evicted an entry, so every unique embedding
 * (~12.7 KB at 1536 dims: vector + sha256 key + wrapper) stayed resident for the
 * life of the process. On a seat whose indexing queue is continuously fed (po-203,
 * 15-16/10: Vibe feeder), that measured 230-300 MB/h of private-memory growth and
 * killed hosts at ~3.6-3.8 GB (~280-300k entries). Map preserves insertion order,
 * so evicting from the front is FIFO — an acceptable approximation of LRU here:
 * the cache's marginal value is small (preflight dedup #2018/#2369 already skips
 * content Qdrant holds, BEFORE embedding), it only short-changes very cold re-hits.
 * 0 disables the cache entirely (writes become no-ops). Default 2000 ≈ 25 MB at
 * 1536 dims. Env: EMBEDDING_CACHE_MAX_ENTRIES (read per call, cheap vs an embed).
 */
function embeddingCacheMaxEntries(): number {
    const raw = parseInt(process.env.EMBEDDING_CACHE_MAX_ENTRIES ?? '2000', 10);
    return Number.isFinite(raw) ? Math.max(0, raw) : 2000;
}

/**
 * #4153: the only write path into embeddingCache — enforces the cap above.
 * Exported for the regression test (same pattern as collectExistingContentHashes).
 */
export function cacheEmbedding(contentHash: string, vector: number[], timestamp: number): void {
    const maxEntries = embeddingCacheMaxEntries();
    if (maxEntries === 0) return;
    embeddingCache.set(contentHash, { vector, timestamp });
    while (embeddingCache.size > maxEntries) {
        const oldest = embeddingCache.keys().next().value;
        if (oldest === undefined) break;
        embeddingCache.delete(oldest);
    }
}

const RATE_LIMIT_WINDOW = 60 * 1000; // 1 minute
// Embedding ops per minute per instance. The former default of 30 was sized from an ASSUMED
// embedder capacity of ~5-10 req/s (12 MCP instances × 30 = 360/min ≈ 6 emb/s). Measurement on
// 2026-08-25 falsified that premise: at ~88 req/min the qwen3-4b-awq backend still answered 200,
// but only after 45.8s — above the client ceiling below, so callers saw a FABRICATED outage
// (classified 'network_timeout') while the network itself measured 3-5ms. Sustained throughput is
// ~1.5 req/s, not 6. Default 10 -> 12 instances x 10 = 120/min ~= 2/s, sized on the measured figure.
// Override via env to accelerate once the cache is warm (steady-state sees high cache hits).
const parsedOpsPerMinute = parseInt(process.env.EMBEDDING_OPS_PER_MINUTE || '10', 10);
// #4352 (a6): a non-numeric value gives NaN, and every NaN comparison in acquireEmbeddingSlot()
// is false: the window would read "full" forever and the indexer would spin on 1 ms timers.
const MAX_OPERATIONS_PER_WINDOW = Number.isFinite(parsedOpsPerMinute) ? parsedOpsPerMinute : 10;
// #2194: Batch size for embedding API calls. 1 = legacy single-input (backward compat).
// Batch 16-32 yields ~3-5x throughput by amortizing HTTP round-trips.
const EMBEDDING_BATCH_SIZE = parseInt(process.env.EMBEDDING_BATCH_SIZE || '16', 10);
// Approximate max tokens per batch request. Split batch if sum of content lengths exceeds this.
const EMBEDDING_BATCH_MAX_TOKENS = parseInt(process.env.EMBEDDING_BATCH_MAX_TOKENS || '7000', 10);
// #4352: sub-chunks embedded then upserted together, so a task timeout keeps every finished window.
const UPSERT_WINDOW_SUBCHUNKS = 256;
let operationTimestamps: number[] = [];

// #4352 (a6): the window above used to be checked ONCE per task, before its first batch, and
// then every batch of the task went out unpaced (300 sub-chunks = 19 requests back to back;
// the repair path runs 5 tasks at once). Under the 25/10 backfill the embeddings vhost
// answered in ~63 s while its backend answered in 34 ms. Each request now waits for room in
// the sliding window and reserves its slot BEFORE it is sent, so the concurrent tasks of this
// process share one budget and a failed request counts too. Counted per REQUEST, the unit the
// default above was sized in (req/s): per embedding (#2194), a default batch of 16 would be
// held below one request per minute. <= 0 disables the pacing.
async function acquireEmbeddingSlot(): Promise<void> {
    if (MAX_OPERATIONS_PER_WINDOW <= 0) return;
    let waited = false;
    for (;;) {
        const t = Date.now();
        // ts <= t: a clock set back must not hold the window full until it catches up.
        operationTimestamps = operationTimestamps.filter(ts => ts <= t && t - ts < RATE_LIMIT_WINDOW);
        if (operationTimestamps.length < MAX_OPERATIONS_PER_WINDOW) {
            operationTimestamps.push(t);
            return;
        }
        if (!waited) {
            waited = true;
            _metrics.embeddings_rate_limit_waited_total++;
        }
        const untilOldestLeaves = operationTimestamps[0] + RATE_LIMIT_WINDOW - t;
        await new Promise(resolve => setTimeout(resolve, Math.max(1, untilOldestLeaves)));
    }
}

const MAX_CHUNK_SIZE = 800; // Approx. 200-400 tokens, ultra-conservative safety margin below 8192 limit for text-embedding-3-small

// #4352 (TextEncodeInput): an unpaired UTF-16 surrogate (a split emoji, or one
// carried by the source value) cannot survive the embedding round-trip — the
// request body escapes it as "\udXXX" and the server rejects the input with
// `400 TextEncodeInput must be Union[…]`, deterministically, so the task loops
// in retry forever.
const UNPAIRED_SURROGATES_RE = /(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF]))|(?:(?<![\uD800-\uDBFF])[\uDC00-\uDFFF])/g;

/**
 * ✅ CORRECTION P0 (2025-10-15)
 * Rate Limiter pour protéger Qdrant des surcharges
 * Limite: 10 requêtes/seconde maximum vers Qdrant
 */
export class QdrantRateLimiter {
    private queue: Array<() => Promise<any>> = [];
    private processing = false;
    private lastExecution = 0;
    private minInterval = 100; // 100ms entre requêtes = max 10 req/s

    async execute<T>(fn: () => Promise<T>): Promise<T> {
        return new Promise((resolve, reject) => {
            this.queue.push(async () => {
                try {
                    // Attendre intervalle minimum
                    const now = Date.now();
                    const elapsed = now - this.lastExecution;
                    if (elapsed < this.minInterval) {
                        await new Promise(r => setTimeout(r, this.minInterval - elapsed));
                    }

                    const result = await fn();
                    this.lastExecution = Date.now();
                    resolve(result);
                } catch (error) {
                    reject(error);
                }
            });

            if (!this.processing) {
                this.processQueue();
            }
        });
    }

    private async processQueue() {
        this.processing = true;
        while (this.queue.length > 0) {
            const fn = this.queue.shift();
            if (fn) await fn();
        }
        this.processing = false;
    }
}

export const qdrantRateLimiter = new QdrantRateLimiter();

// 🛡️ FONCTION DE RETRY AVEC BACKOFF EXPONENTIEL
export async function retryWithBackoff<T>(
    operation: () => Promise<T>,
    operationName: string,
    maxRetries: number = MAX_RETRY_ATTEMPTS
): Promise<T> {
    let lastError: Error = new Error('Aucune tentative effectuée');

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            const result = await operation();
            if (attempt > 1) {
                console.log(`✅ ${operationName} réussi après ${attempt} tentatives`);
            }
            return result;
        } catch (error: any) {
            lastError = error;
            console.warn(`⚠️ ${operationName} échoué (tentative ${attempt}/${maxRetries}):`, error.message);

            if (attempt < maxRetries) {
                const delay = RETRY_DELAY_MS * Math.pow(2, attempt - 1); // Backoff exponentiel
                console.log(`🔄 Retry dans ${delay}ms...`);
                await new Promise(resolve => setTimeout(resolve, delay));
            }
        }
    }

    console.error(`❌ ${operationName} échoué définitivement après ${maxRetries} tentatives`);
    throw lastError;
}

/**
 * Circuit Breaker pour protéger les appels à Qdrant
 */
function canMakeRequest(): boolean {
    if (circuitBreakerState === 'CLOSED') {
        return true;
    }

    if (circuitBreakerState === 'OPEN') {
        const timeSinceLastFailure = Date.now() - lastFailureTime;
        if (timeSinceLastFailure > breakerOpenWindowMs(failureCount)) {
            circuitBreakerState = 'HALF_OPEN';
            console.log('🟡 Circuit breaker: HALF_OPEN - tentative de reconnexion');
            return true;
        }
        return false;
    }

    // HALF_OPEN: permettre une tentative
    return circuitBreakerState === 'HALF_OPEN';
}

function recordSuccess(): void {
    failureCount = 0;
    circuitBreakerState = 'CLOSED';
    console.log('✅ Circuit breaker: SUCCESS - retour à l\'état CLOSED');
}

function recordFailure(): void {
    failureCount++;
    lastFailureTime = Date.now();

    if (failureCount >= MAX_RETRY_ATTEMPTS) {
        circuitBreakerState = 'OPEN';
        console.error(`🔴 Circuit breaker: OPEN - trop d'échecs (${failureCount}), arrêt pendant ${breakerOpenWindowMs(failureCount)}ms`);
    }
}

/**
 * Assure que la collection Qdrant existe. Si non, la crée.
 */
export async function ensureCollectionExists() {
    try {
        const qdrant = getQdrantClient();
        const result = await qdrant.getCollections();
        // #2996: same guard as QdrantHealthMonitor, and here the stakes are higher —
        // coercing a malformed response to "collection absent" (`?? false`) sends the
        // very next line into createCollection, i.e. a mutation decided on a response
        // we just established we cannot read. Fail loudly and name the cause; the
        // opaque "reading 'some'" -32603 disappears without the symptom disappearing
        // with it (user arbitration 2026-08-04 on #2996).
        if (!Array.isArray(result?.collections)) {
            throw new Error(
                "Qdrant getCollections() resolved without a `.collections` array — malformed response " +
                "(Qdrant unreachable, misconfigured, or a proxy returned a non-Qdrant body). Ref #2996."
            );
        }
        const collectionExists = result.collections.some((collection) => collection.name === COLLECTION_NAME);

        if (!collectionExists) {
            const vectorSize = getEmbeddingDimensions();
            console.log(`Collection "${COLLECTION_NAME}" not found. Creating with vector size ${vectorSize}...`);

            await qdrant.createCollection(COLLECTION_NAME, {
                vectors: {
                    size: vectorSize,
                    distance: 'Cosine',
                },
                hnsw_config: {
                    max_indexing_threads: 2  // ✅ DOIT être > 0 pour éviter deadlock avec wait=true
                }
            });
            console.log(`Collection "${COLLECTION_NAME}" created successfully (size=${vectorSize}, max_indexing_threads=2)`);
        }

        // #2699/#2700/#2712: every filtered field needs an index. indexTask caches this setup once per process.
        await ensureFilteredPayloadIndexes();
    } catch (error) {
        console.error('Error ensuring Qdrant collection exists:', error);
        throw error;
    }
}

/**
 * #2699/#2700/#2712: Payload fields RSM filters on. Each MUST carry a payload
 * index, otherwise filtered queries degenerate to a full on-disk scan of the
 * whole collection (3-50s on ~1M points at peak load) → exceeds the MCP ~15s
 * timeout. The `contentHash` entry is the loop-killer: the #1985 dedup path
 * scrolls with a `must:contentHash` filter, and an unindexed filter there is
 * what turned github-2699 into a CPU-1190% doom-loop.
 *
 * Field types verified against the live collection `payload_schema` (2026-06-29)
 * and the `ChunkExtractor` payload shapes they mirror.
 */
const FILTERED_PAYLOAD_INDEXES: ReadonlyArray<{ field: string; schema: 'keyword' | 'bool' | 'datetime' }> = [
    { field: 'task_id', schema: 'keyword' },
    { field: 'contentHash', schema: 'keyword' },   // #1985 dedup filter — doom-loop source if unindexed
    { field: 'workspace', schema: 'keyword' },
    { field: 'workspace_name', schema: 'keyword' },
    { field: 'model', schema: 'keyword' },
    { field: 'role', schema: 'keyword' },
    { field: 'source', schema: 'keyword' },
    { field: 'tool_name', schema: 'keyword' },
    { field: 'chunk_type', schema: 'keyword' },
    { field: 'has_error', schema: 'bool' },
    { field: 'timestamp', schema: 'datetime' },
];

/**
 * #2699/#2700/#2712: Ensure a payload index exists on every filtered field.
 *
 * Called from `ensureCollectionExists` (cached by indexTask once per process)
 * and `resetCollection` (fresh collection, instant build on 0 points). Without
 * this, a reset/recreate starts with zero indexes and the next filtered query
 * reintroduces the github-2699 storm (gap #2700).
 *
 * Idempotent: Qdrant re-creating an existing index is a no-op (returns acknowledged).
 * Non-blocking: `wait: false` so indexes build in the background without stalling
 * MCP startup on large existing collections.
 * Non-fatal per field: one bad index must not block the others or collection use.
 */
async function ensureFilteredPayloadIndexes(): Promise<void> {
    const qdrant = getQdrantClient();
    let allIndexesEnsured = true;
    for (const { field, schema } of FILTERED_PAYLOAD_INDEXES) {
        try {
            await qdrant.createPayloadIndex(COLLECTION_NAME, {
                field_name: field,
                field_schema: schema,
                wait: false,
            });
        } catch (error: any) {
            allIndexesEnsured = false;
            console.warn(`Could not ensure payload index on "${field}":`, error?.message ?? error);
        }
    }
    // #4903: collection use remains non-fatal, but a partial setup must not be
    // cached as complete; the next indexTask retries the whole idempotent set.
    if (!allIndexesEnsured) invalidateCollectionSetup();
}

/**
 * Appel sécurisé à Qdrant avec circuit breaker, retry et batching intelligent
 */
/**
 * #4352 (c.325): optional out-channel distinguishing the PERMANENT upsert
 * failure (HTTP 400, #2209 — bad payload, retrying is waste) from the
 * transient ones (breaker OPEN at entry, batch retries exhausted). Optional so
 * the exported boolean contract is unchanged for every other caller and test.
 */
export interface UpsertFailureContext {
    permanentFailure?: boolean;
}

export async function safeQdrantUpsert(points: PointStruct[], failureContext?: UpsertFailureContext): Promise<boolean> {
    const startTime = Date.now();

    // 📊 LOGGING DÉTAILLÉ - État initial
    console.log(`🔍 [safeQdrantUpsert] DÉBUT - Circuit: ${circuitBreakerState}, Échecs: ${failureCount}, Points: ${points.length}`);
    console.log(`📈 [safeQdrantUpsert] Métadonnées: Endpoint=${process.env.QDRANT_URL}, Collection=${COLLECTION_NAME}`);

    if (!canMakeRequest()) {
        console.warn(`🚫 [safeQdrantUpsert] Circuit breaker: Requête bloquée - état ${circuitBreakerState}`);
        console.warn(`🚫 [safeQdrantUpsert] Dernière erreur il y a ${Date.now() - lastFailureTime}ms`);
        return false;
    }

    // 🔍 LOGGING DÉTAILLÉ - Validation des payloads
    console.log(`🔍 [safeQdrantUpsert] Validation et nettoyage de ${points.length} points`);

    // Valider et nettoyer tous les payloads
    const sanitizedPoints = points.map((point, index) => {
        const originalPayload = point.payload;
        const sanitizedPayload = sanitizePayload(originalPayload);

        // Valider le vecteur
        try {
            validateVectorGlobal(point.vector as number[]);
        } catch (error: any) {
            console.error(`❌ [safeQdrantUpsert] Validation vecteur échouée pour point ${index}:`, error.message);
            throw error;
        }

        // Log des transformations critiques
        const payloadChanges = Object.keys(originalPayload || {}).length - Object.keys(sanitizedPayload).length;
        if (payloadChanges > 0) {
            console.log(`🧹 [safeQdrantUpsert] Point ${index}: ${payloadChanges} champs nettoyés`);
        }

        return {
            ...point,
            payload: sanitizedPayload
        };
    });

    // 🔍 LOGGING DÉTAILLÉ - Informations sur la requête
    const payloadSample = sanitizedPoints[0]?.payload || {};
    console.log(`📤 [safeQdrantUpsert] Échantillon payload:`, {
        task_id: payloadSample.task_id,
        parent_task_id: payloadSample.parent_task_id,
        workspace: payloadSample.workspace,
        chunk_type: payloadSample.chunk_type,
        content_length: payloadSample.content?.length || 0,
        host_os: payloadSample.host_os
    });

    // 🚀 BATCHING INTELLIGENT: Configurable via INDEXING_BATCH_SIZE env var
    const batchSize = INDEXING_BATCH_SIZE;
    const totalBatches = Math.ceil(sanitizedPoints.length / batchSize);

    if (totalBatches > 1) {
        console.log(`📦 [safeQdrantUpsert] Batching activé: ${sanitizedPoints.length} points en ${totalBatches} batches`);
    }

    for (let batchIdx = 0; batchIdx < totalBatches; batchIdx++) {
        const batchStart = batchIdx * batchSize;
        const batch = sanitizedPoints.slice(batchStart, batchStart + batchSize);
        const isLastBatch = batchIdx === totalBatches - 1;

        // wait=true seulement sur le dernier batch pour garantir indexation
        const shouldWait = isLastBatch;

        // #5537 (point 1): the final `wait=true` batch must OUTLAST the engine's
        // own wait horizon, otherwise the client aborts at 15 s and re-sends the
        // same batch while the server is still processing the previous one.
        // The other batches keep the read budget (wait=false answers at once).
        const batchBudgetMs = shouldWait ? waitUpsertBudgetMs() : undefined;
        const batchClient = shouldWait
            ? getQdrantClient({ timeoutMs: batchBudgetMs })
            : getQdrantClient();

        let attempt = 0;
        let batchSuccess = false;

        while (attempt < MAX_RETRY_ATTEMPTS && !batchSuccess) {
            const attemptStartTime = Date.now();

            try {
                console.log(`🔄 [safeQdrantUpsert] Batch ${batchIdx + 1}/${totalBatches}, Tentative ${attempt + 1}/${MAX_RETRY_ATTEMPTS} (${batch.length} points, wait=${shouldWait})`);

                // DEBUG: Logger le premier point pour diagnostic 400 (seulement si verbose)
                if (attempt === 0 && process.env.QDRANT_VERBOSE === 'true') {
                    const sample = batch[0];
                    console.log(`🔍 [safeQdrantUpsert] Sample Point ID: ${sample.id}`);
                    console.log(`🔍 [safeQdrantUpsert] Sample Payload Keys: ${Object.keys(sample.payload || {}).join(', ')}`);
                    console.log(`🔍 [safeQdrantUpsert] Sample Vector Length: ${Array.isArray(sample.vector) ? sample.vector.length : 'Not array'}`);
                }

                const upsertResult = await batchClient.upsert(COLLECTION_NAME, {
                    wait: shouldWait,
                    points: batch,
                    // #5537: only the wait=true batch carries an explicit engine
                    // timeout (seconds) — shorter than the client budget, so the
                    // engine answers wait_timeout instead of leaving the client
                    // to abort blindly.
                    ...(shouldWait ? { timeout: waitUpsertEngineTimeoutSeconds() } : {}),
                });

                const attemptDuration = Date.now() - attemptStartTime;

                // #5537 (point 1): `wait_timeout` is a RESOLVED 200, not an error
                // — "queued, not acknowledged" (UpdateStatus in the client
                // schema). Treating it as a success would silently record the
                // window as indexed while the write is still pending; treat it
                // as a RETRYABLE batch failure (point IDs are deterministic, so
                // re-upserting is harmless). Permanent-failure handling (400)
                // is unchanged.
                if (shouldWait && (upsertResult as any)?.status === 'wait_timeout') {
                    attempt++;
                    loopLog(upsertBatchFailureLine({
                        cls: 'wait_timeout',
                        durationMs: attemptDuration,
                        points: batch.length,
                        attempt,
                        maxAttempts: MAX_RETRY_ATTEMPTS,
                        batchIndex: batchIdx,
                        totalBatches,
                        wait: shouldWait,
                        status: 200,
                        body: (() => { try { return JSON.stringify(upsertResult); } catch { return String(upsertResult); } })(),
                    }));
                    if (attempt >= MAX_RETRY_ATTEMPTS) {
                        recordFailure();
                        return false;
                    }
                    const delay = RETRY_DELAY_MS * Math.pow(2, attempt - 1);
                    await new Promise(resolve => setTimeout(resolve, delay));
                    continue;
                }

                batchSuccess = true;

                // 📊 Mise à jour métriques réseau
                networkMetrics.qdrantCalls++;
                networkMetrics.bytesTransferred += batch.length * getEmbeddingDimensions() * 4;

                console.log(`✅ [safeQdrantUpsert] Batch ${batchIdx + 1}/${totalBatches} réussi - ${batch.length} points (${attemptDuration}ms)`);

            } catch (error: any) {
                invalidateCollectionSetupOnNotFound(error);
                attempt++;
                const attemptDuration = Date.now() - attemptStartTime;

                // #5537 (point 2): durable per-batch line BEFORE any return, so
                // the failure is on disk whichever branch takes the batch out.
                loopLog(upsertBatchFailureLine({
                    cls: classifyUpsertError(error),
                    durationMs: attemptDuration,
                    points: batch.length,
                    attempt,
                    maxAttempts: MAX_RETRY_ATTEMPTS,
                    batchIndex: batchIdx,
                    totalBatches,
                    wait: shouldWait,
                    status: upsertErrorHttpStatus(error),
                    body: upsertErrorBodySnippet(error),
                }));

                // 📊 LOGGING CRITIQUE - Erreurs détaillées
                console.error(`❌ [safeQdrantUpsert] ÉCHEC batch ${batchIdx + 1}/${totalBatches}, tentative ${attempt}/${MAX_RETRY_ATTEMPTS} après ${attemptDuration}ms`);
                console.error(`🔍 [safeQdrantUpsert] Type erreur: ${error?.constructor?.name || 'Unknown'}`);
                console.error(`🔍 [safeQdrantUpsert] Message erreur: ${error?.message || 'No message'}`);
                console.error(`🔍 [safeQdrantUpsert] Code erreur: ${error?.code || error?.status || 'No code'}`);

                // Logging des détails de requête pour reproduction
                if (error?.response) {
                    console.error(`🔍 [safeQdrantUpsert] Réponse HTTP: ${error.response.status} - ${error.response.statusText}`);
                    console.error(`🔍 [safeQdrantUpsert] Headers réponse:`, JSON.stringify(error.response.headers, null, 2));
                }

                // 🚨 FIX CRITIQUE: Ne JAMAIS retry les erreurs HTTP 400 (Bad Request)
                // #5537: read the status through the same helper as the durable
                // line, so a client shape that only carries it in the message
                // (QdrantClientUnexpectedResponseError) is still classed 400 —
                // previously such an error fell through to the 3 transient
                // retries of a bad payload.
                const httpStatus = upsertErrorHttpStatus(error);
                if (httpStatus === 400) {
                    // #2209: HTTP 400 is a permanent error (bad payload), NOT a transient failure.
                    // Don't trip the circuit breaker — it would block all subsequent indexing.
                    console.warn(`[#2209] HTTP 400 in safeQdrantUpsert — permanent error, NOT tripping breaker`);
                    const totalDuration = Date.now() - startTime;

                    console.error(`🔴 [safeQdrantUpsert] ERREUR HTTP 400 - NE PAS RETRY - Abandon immédiat`);
                    console.error(`🔴 [safeQdrantUpsert] Les erreurs 400 indiquent un problème avec les données envoyées`);

                    // Log détaillé de la réponse d'erreur Qdrant si disponible
                    if (error?.response) {
                         console.error(`🔴 [safeQdrantUpsert] Response Status: ${error.response.status}`);
                         console.error(`🔴 [safeQdrantUpsert] Response Data:`, JSON.stringify(error.response.data, null, 2));
                    } else {
                        console.error(`🔴 [safeQdrantUpsert] Pas de réponse HTTP détaillée disponible.`);
                        console.error(`🔴 [safeQdrantUpsert] Erreur brute:`, JSON.stringify(error, Object.getOwnPropertyNames(error), 2));
                    }

                    // Dumper le premier point du batch pour analyse
                    if (batch.length > 0) {
                        console.error(`🔴 [safeQdrantUpsert] DUMP DU PREMIER POINT (pour debug):`);
                        console.error(JSON.stringify(batch[0], null, 2));
                    }

                    console.error(`🔴 [safeQdrantUpsert] Durée totale: ${totalDuration}ms`);
                    console.error(`🔴 [safeQdrantUpsert] Circuit breaker activé - État: ${circuitBreakerState}`);

                    // #4352 (c.325): permanent — the window-recovery loop must NOT
                    // spend its budget retrying a payload Qdrant will keep rejecting.
                    if (failureContext) failureContext.permanentFailure = true;

                    return false;
                }

                if (attempt >= MAX_RETRY_ATTEMPTS) {
                    recordFailure();

                    console.error(`🔴 [safeQdrantUpsert] ÉCHEC DÉFINITIF batch ${batchIdx + 1} après ${MAX_RETRY_ATTEMPTS} tentatives`);
                    console.error(`🔴 [safeQdrantUpsert] Circuit breaker activé - État: ${circuitBreakerState}`);

                    return false;
                }

                // Délai exponentiel : 2s, 4s, 8s
                const delay = RETRY_DELAY_MS * Math.pow(2, attempt - 1);
                console.log(`⏳ [safeQdrantUpsert] Attente ${delay}ms avant retry batch ${batchIdx + 1}...`);
                await new Promise(resolve => setTimeout(resolve, delay));
            }
        }

        // Pause entre batches pour éviter surcharge (sauf dernier)
        if (!isLastBatch) {
            await new Promise(resolve => setTimeout(resolve, 100));
        }
    }

    const totalDuration = Date.now() - startTime;
    recordSuccess();

    // 📊 LOGGING DÉTAILLÉ - Succès complet
    console.log(`✅ [safeQdrantUpsert] Upsert Qdrant COMPLET - ${sanitizedPoints.length} points indexés en ${totalBatches} batch(es)`);
    console.log(`⏱️ [safeQdrantUpsert] Durée totale: ${totalDuration}ms`);
    console.log(`🔄 [safeQdrantUpsert] Circuit breaker réinitialisé - État: CLOSED`);

    return true;
}

/**
 * #4352 (c.325) — bounded in-task recovery at the WINDOW boundary.
 *
 * Measured 09/11 (ai-01, task 0c3b8a34): during a Qdrant segment-optimization
 * wedge the window upsert exhausted its 3 batch attempts (2/4/8 s backoff) in
 * seconds, `indexTask` threw immediately, and a task carrying 1 h 53 of
 * embeddings went back to the END of a serial queue — the real cost of a
 * `qdrant_upsert_failed` is queue latency, not lost points (B2 pre-flight
 * dedup resumes after what was written).
 *
 * This wrapper adds patience WITHOUT re-embedding: on a failed window upsert
 * it waits until the breaker allows a probe (at least 30 s + margin; longer
 * once the window has grown, #4879) and re-attempts the SAME
 * window — its vectors are still hot in the caller's `cachedResults`.
 *
 * Guards, in order:
 * - `QDRANT_UPSERT_RECOVERY_MS` (default 600 000, `0` = kill-switch back to
 *   the pre-#4352 immediate failure) bounds the TOTAL recovery wall clock per
 *   indexTask attempt; the budget object is owned by the caller so it is
 *   spent ONCE per attempt, not per window.
 * - An HTTP 400 (`#2209` permanent) is surfaced through `failureContext` and
 *   never recovered — retrying a payload Qdrant keeps rejecting is waste.
 * - The g5 inactivity fence is checked between every wait
 *   (`throwIfIndexingAborted`): a fenced run exits at its next checkpoint,
 *   exactly as before.
 * - `onProgress` fires after every sleep slice (at most 60 s, #4879) and so
 *   before every re-entry, deliberately: the loop is alive and fence-checked,
 *   not hung. The watchdog keeps its authority over a probe
 *   that genuinely hangs (one upsert call stuck past the inactivity budget
 *   fires the fence → abort, unchanged).
 *
 * Wall-clock overshoot beyond the nominal budget is bounded by ONE in-flight
 * `safeQdrantUpsert` call (its own 3 attempts ≈ 3 min against a hung store) —
 * the elapsed-time accounting below charges the probe to the budget.
 */
export interface UpsertRecoveryBudget {
    /** ms left in this attempt's recovery budget; mutated in place. */
    remainingMs: number;
}

export async function safeQdrantUpsertWithWindowRecovery(
    points: PointStruct[],
    taskId: string,
    options: IndexTaskProgressOptions | undefined,
    budget: UpsertRecoveryBudget,
    upsert: (p: PointStruct[], failureContext?: UpsertFailureContext) => Promise<boolean> = safeQdrantUpsert,
): Promise<boolean> {
    const failureContext: UpsertFailureContext = {};
    let success = await upsert(points, failureContext);
    if (success) return true;
    if (failureContext.permanentFailure) return false;
    if (budget.remainingMs <= 0) return false;

    const startedAt = Date.now();
    console.warn(`⏳ [#4352-recovery] ${taskId}: window upsert failed — bounded in-task recovery (${budget.remainingMs}ms budget), embeddings kept hot`);
    while (budget.remainingMs > 0) {
        const iterStart = Date.now();
        // #4879: the breaker window grows with consecutive failures, so a fixed
        // 35 s pause would re-enter while it is still OPEN. Wait for the breaker
        // to allow its HALF_OPEN probe (+ margin), never less than one first window.
        const untilProbe = getCircuitBreakerState().msUntilHalfOpen + 5000;
        const pause = Math.min(Math.max(UPSERT_RECOVERY_PAUSE_MS, untilProbe), budget.remainingMs);
        for (let slept = 0; slept < pause;) {
            const slice = Math.min(UPSERT_RECOVERY_SLICE_MS, pause - slept);
            await new Promise(resolve => setTimeout(resolve, slice));
            slept += slice;
            // g5 fence between waits — a fenced run must not sleep through its abort.
            throwIfIndexingAborted(options, taskId);
            // Alive + fence-checked: this is deliberate bounded waiting, not a hang.
            options?.onProgress?.();
        }
        success = await upsert(points, failureContext);
        budget.remainingMs -= Date.now() - iterStart;
        if (success) {
            console.log(`✅ [#4352-recovery] ${taskId}: window upsert recovered after ${Date.now() - startedAt}ms`);
            return true;
        }
        if (failureContext.permanentFailure) {
            console.warn(`🚫 [#4352-recovery] ${taskId}: permanent upsert failure (HTTP 400) during recovery — stopping, no retry can fix the payload`);
            return false;
        }
    }
    console.warn(`🔴 [#4352-recovery] ${taskId}: recovery budget exhausted after ${Date.now() - startedAt}ms — failing the window (task-level retry + B2 pre-flight take over)`);
    return false;
}

/**
 * Scroll every page of contentHash matches for one batch of hashes, adding each hash
 * found to `existingHashes`.
 *
 * The pagination cursor MUST advance between requests. This loop previously existed as
 * two copy-pasted copies — in {@link dedupByContentHash} and in
 * {@link preflightDedupByContentHash} — and both carried the same defect: the loop
 * condition read the FIRST page's `next_page_offset` (never reassigned) and passed that
 * same offset on every request, so a full page 2 was re-fetched forever. The exit test
 * inspected a response that never changed, so it never fired.
 *
 * The cost was not a hung request. `indexTask` races each task against
 * `INDEX_TASK_TIMEOUT_MS`, and `Promise.race` abandons the loser without cancelling it:
 * every timed-out task left one orphaned scroll loop downloading a 1000-point page in a
 * tight cycle, for the life of the process. Meanwhile the preflight it broke is the one
 * that skips embeddings for content Qdrant already holds — so the failure also restored
 * the ~90% wasted-embedding path that #2369 was written to remove.
 *
 * Exported for the regression test, which asserts the cursor advances.
 */
export async function collectExistingContentHashes(
    qdrant: { scroll: (collection: string, params: any) => Promise<any> },
    batch: string[],
    existingHashes: Set<string>,
    /**
     * #4352 g7: scope the match to ONE task. The scroll filter was global, so
     * any point in the collection carrying the hash — including every OTHER
     * task with the same (heavily duplicated) head content — suppressed this
     * task's own point. Measured 28/10 by po-2027's detector (#4405): 172,324
     * head pages missing over 16,498 groups, and a re-filed task reproduced
     * the same bounds pass after pass, because the skip decision is stable in
     * the content. The dedup only ever wanted same-task resumes (#1985) and
     * same-task re-split chunks (#2369) — for which `task_id` scoping is the
     * exact predicate. Optional: callers that pass none keep the legacy
     * global filter (the exported regression contract).
     */
    taskId?: string,
    /**
     * #4992: also collect the `chunk_id` of every returned point. A contentHash
     * says that SOME point of the task carries the content; the head of a split
     * original is only present when the point carries ITS OWN id. Optional: a
     * caller that passes none keeps the legacy payload include (the exported
     * regression contract).
     */
    existingIds?: Set<string>,
): Promise<void> {
    const filter: any = {
        should: batch.map(hash => ({
            key: 'contentHash',
            match: { value: hash },
        })),
    };
    if (taskId !== undefined) {
        filter.must = [{ key: 'task_id', match: { value: taskId } }];
    }

    let offset: unknown = undefined;
    do {
        const page = await qdrant.scroll(COLLECTION_NAME, {
            filter,
            limit: 1000,
            // The first request carries no offset, as before.
            ...(offset === undefined ? {} : { offset }),
            with_vector: false,
            with_payload: { include: existingIds ? ['contentHash', 'chunk_id'] : ['contentHash'] },
        });

        for (const point of page.points) {
            const hash = (point.payload as any)?.contentHash as string | undefined;
            if (hash) existingHashes.add(hash);
            const chunkId = (point.payload as any)?.chunk_id;
            if (chunkId && existingIds) existingIds.add(String(chunkId));
        }

        offset = page.next_page_offset ?? undefined;
    } while (offset !== undefined);
}

/**
 * #1985: Deduplicate points by contentHash before upserting to Qdrant.
 * Queries Qdrant for existing points with matching contentHash values.
 * Prevents re-indexing of already-indexed content (especially Claude Code /resume sessions).
 */
async function dedupByContentHash(points: PointStruct[]): Promise<PointStruct[]> {
    if (points.length === 0) return points;

    const contentHashes = points
        .map(p => (p.payload as any)?.contentHash as string | undefined)
        .filter((h): h is string => !!h);

    if (contentHashes.length === 0) return points;

    try {
        const qdrant = getQdrantClient();

        // #4352 g7: same per-task scoping as the preflight — the drop decision
        // reads the point's OWN task_id, so a hash already indexed for a
        // DIFFERENT task no longer suppresses this task's point. Points without
        // a task_id (no known emitter produces one — Chunk guarantees the
        // field) keep the legacy global filter under the '' key.
        const byTask = new Map<string, PointStruct[]>();
        for (const p of points) {
            const tid = ((p.payload as any)?.task_id as string | undefined) ?? '';
            const list = byTask.get(tid);
            if (list) list.push(p);
            else byTask.set(tid, [p]);
        }

        const kept: PointStruct[] = [];
        let dropped = 0;
        const BATCH_SIZE = 100;
        for (const [taskId, group] of byTask) {
            const uniqueHashes = [...new Set(group
                .map(p => (p.payload as any)?.contentHash as string | undefined)
                .filter((h): h is string => !!h))];

            const existingHashes = new Set<string>();
            const existingIds = new Set<string>();
            for (let i = 0; i < uniqueHashes.length; i += BATCH_SIZE) {
                const batch = uniqueHashes.slice(i, i + BATCH_SIZE);
                try {
                    await collectExistingContentHashes(qdrant, batch, existingHashes, taskId === '' ? undefined : taskId, existingIds);
                } catch (scrollError: any) {
                    invalidateCollectionSetupOnNotFound(scrollError);
                    console.warn(`[#1985] Dedup scroll failed for batch ${i}: ${scrollError?.message || scrollError}`);
                }
            }

            for (const p of group) {
                const payload = (p.payload as any) ?? {};
                const hash = payload.contentHash as string | undefined;
                // #4992: the head of a split original is dropped only when the
                // point carries ITS OWN id. Its contentHash also matches a twin —
                // the same leading part under another original's id — and dropping
                // on the hash left parts 2..n indexed without their part 1.
                if (isSplitHead(payload) && !existingIds.has(String(p.id))) {
                    kept.push(p);
                } else if (hash && existingHashes.has(hash)) dropped++;
                else kept.push(p);
            }
        }

        if (dropped > 0) {
            console.log(`[#1985] Content-hash dedup: ${dropped}/${points.length} points already in Qdrant`);
            _metrics.embeddings_post_dedup_skipped_total += dropped;
        }
        return kept;
    } catch (error: any) {
        console.warn(`[#1985] Dedup check failed (non-blocking): ${error?.message || error}`);
        return points;
    }
}

/**
 * #5367 — the payload-only catch-up of an earlier pass's points.
 *
 * `harness_turn_kind` is stamped at extraction, so every point written from now
 * on carries it. The points an EARLIER pass wrote carry nothing, and no pass
 * rewrites them: both pre-flight dedups skip a sub-chunk whose content is
 * already present, and a `repair:"headless"` pass only bypasses the
 * decision-level skips — it lands in this same dedup path, writes nothing, and
 * the old points stay unmarked for good.
 *
 * So a pass re-stamps them: for every harness turn this extraction produced, the
 * task's points that share its `message_index` and carry NO kind yet get it, in
 * one filter-scoped `setPayload` (no embedding, no scroll of the task). The
 * `count` gate keeps the steady state silent — a pass over an already-stamped
 * task issues no write at all — and the filter is scoped to one task and to the
 * harness turns' own `message_index` values, so ordinary messages are never
 * touched. `message_index` is stable: a session file is append-only, and dedup
 * is per task (#4352 g7), so the twin of a skipped sub-chunk lives in this same
 * task, under this same index.
 *
 * `is_empty` is a `should` clause under a `must` (Qdrant requires at least one
 * matching `should` clause there) and matches the absent key of every
 * pre-#5367 point.
 *
 * Non-blocking: a failed group is logged and counted in `failed`, and the pass
 * keeps its outcome — the next pass retries the same catch-up. The sweep
 * (`scripts/restamp-harness-turns.mjs`) reads that count to exit non-zero: a
 * swallow here made an `--apply` against a failing Qdrant look like a success.
 *
 * #5442 — that `count` must not read the whole task. `message_index` and
 * `harness_turn_kind` carry no payload index, so Qdrant can only serve it point by
 * point: the payload of EVERY point of the task is re-read, at every pass, even
 * when nothing is pending. Measured read-only on the production collection
 * (15/12, Qdrant 1.20.2, 25.8 M points), on the first read of a task: 382 ms at
 * 1 590 points, 1.2 s at 2 192, 4.4 s at 3 518, 7.0 s at 6 198, 8.7 s at 10 006,
 * 23 s at 29 729, 30 s at 50 347 — 0.5–1.25 ms per point — and the 60 s timeout
 * (HTTP 500) from 152 591 points on, 4 reads out of 4. Read again within
 * seconds, the same count costs 18–38 µs per point — consistent with a read that
 * loads the task's payload pages the first time, not a fixed cost. Neither
 * shortcut is an existence test there: `scroll(limit: 1)` took 12 s and
 * `exact: false` answered 84 729 — an estimate is not a zero.
 *
 * So the size comes first, from the planner (`exact: false` on the indexed
 * `task_id`: 5–36 ms). Up to {@link RESTAMP_WIDE_MAX_POINTS} points the gate is
 * the #5367 request, unchanged. Above it the gate is INDEX-SERVED: `contentHash`
 * is a keyword index and the twin of a skipped sub-chunk carries the sub-chunk's
 * own hash (both dedups skip on it), so the count walks the group's hashes, not
 * the task — 40–594 ms for 50 hashes on tasks of 2 192 to 338 920 points, 2.4 s
 * for 2 000, hence batches of {@link RESTAMP_HASH_BATCH}. A point of the same
 * message that an older build cut differently is no twin and is outside that
 * scope; reaching it again on a wide task takes a payload index on
 * `message_index` and `harness_turn_kind`, which this does not build.
 *
 * And a group that MEASURED ZERO — every request answered 0 — is not asked again
 * for {@link RESTAMP_REVERIFY_MS}: the kind is stamped at extraction, so a point
 * written meanwhile carries it; only a build without #5367 writing the same task
 * can reopen one, which the delay bounds. A stamped or failed group arms nothing:
 * the next pass asks again.
 */

/**
 * #5442: up to this many points a task is counted with the #5367 filter. First read measured
 * 382 ms at 1 590 points and 1.2 s at 2 192; the limit sits between the two.
 */
export const RESTAMP_WIDE_MAX_POINTS = 2_000;

/** #5442: hashes per index-served `count` above the wide limit (40–594 ms measured for 50, 2.4 s for 2 000). */
export const RESTAMP_HASH_BATCH = 1_000;

/** #5442: how long a group that measured zero is not asked again. */
export const RESTAMP_REVERIFY_MS = 24 * 60 * 60 * 1000;

/** #5442: bound of the measured-zero memory — expired entries are dropped before it grows past this. */
const RESTAMP_MEASURED_ZERO_MAX_ENTRIES = 20_000;

/** #5442: `<task>\0<kind>` → when that group last measured zero. Process memory: a restart asks again. */
const restampMeasuredZeroAt = new Map<string, number>();

export async function restampHarnessTurnKinds(
    subChunks: ReadonlyArray<{ chunk: Chunk; contentHash?: string }>
): Promise<{ messages: number; stamped: number; failed: number }> {
    type CarriedHarnessKind = NonNullable<Chunk['harness_turn_kind']>;
    type Group = { indices: Set<number>; hashes: Set<string> };
    const wanted = new Map<string, Map<CarriedHarnessKind, Group>>();
    for (const { chunk, contentHash } of subChunks) {
        const kind = chunk.harness_turn_kind;
        if (!kind || typeof chunk.message_index !== 'number') continue;
        const byKind = wanted.get(chunk.task_id) ?? new Map<CarriedHarnessKind, Group>();
        const group = byKind.get(kind) ?? { indices: new Set<number>(), hashes: new Set<string>() };
        group.indices.add(chunk.message_index);
        // #5442: the sweep hands `{ chunk }` only — hash the content the way phase A stores it.
        group.hashes.add(contentHash ?? crypto.createHash('sha256').update(chunk.content.replace(UNPAIRED_SURROGATES_RE, '')).digest('hex'));
        byKind.set(kind, group);
        wanted.set(chunk.task_id, byKind);
    }
    if (wanted.size === 0) return { messages: 0, stamped: 0, failed: 0 };

    const qdrant: any = getQdrantClient();
    const now = Date.now();
    const sizes = new Map<string, number>(); // #5442: one planner answer per task and per call
    let messages = 0;
    let stamped = 0;
    let failed = 0;
    for (const [ownTaskId, byKind] of wanted) {
        for (const [kind, group] of byKind) {
            messages += group.indices.size;
            const measuredZeroAt = restampMeasuredZeroAt.get(`${ownTaskId}\u0000${kind}`);
            if (measuredZeroAt !== undefined && now - measuredZeroAt < RESTAMP_REVERIFY_MS) continue;

            const task = { key: 'task_id', match: { value: ownTaskId } };
            try {
                if (!sizes.has(ownTaskId)) {
                    const planned = await qdrant.count(COLLECTION_NAME, { filter: { must: [task] }, exact: false });
                    sizes.set(ownTaskId, Number(planned?.count ?? 0));
                }
                const indices = [...group.indices];
                const messageIndex = { key: 'message_index', match: { any: indices } };
                const pendingKind = { key: 'harness_turn_kind', is_empty: true };
                const hashes = [...group.hashes];
                // One filter per `count`; the `setPayload` that follows writes exactly what it counted.
                const filters = (sizes.get(ownTaskId) ?? 0) > RESTAMP_WIDE_MAX_POINTS
                    ? Array.from(
                        { length: Math.ceil(hashes.length / RESTAMP_HASH_BATCH) },
                        (_, batch) => ({
                            must: [
                                task,
                                { key: 'contentHash', match: { any: hashes.slice(batch * RESTAMP_HASH_BATCH, (batch + 1) * RESTAMP_HASH_BATCH) } },
                                messageIndex,
                            ],
                            should: [pendingKind],
                        })
                    )
                    : [{ must: [task, messageIndex], should: [pendingKind] }];
                let pending = 0;
                for (const filter of filters) {
                    const counted = await qdrant.count(COLLECTION_NAME, { filter, exact: true });
                    const n = Number(counted?.count ?? 0);
                    if (n > 0) {
                        await qdrant.setPayload(COLLECTION_NAME, {
                            payload: { harness_turn_kind: kind },
                            filter,
                            wait: true,
                        });
                        pending += n;
                    }
                }
                stamped += pending;
                if (pending === 0) {
                    if (restampMeasuredZeroAt.size >= RESTAMP_MEASURED_ZERO_MAX_ENTRIES) {
                        for (const [key, at] of restampMeasuredZeroAt) {
                            if (now - at >= RESTAMP_REVERIFY_MS) restampMeasuredZeroAt.delete(key);
                        }
                    }
                    restampMeasuredZeroAt.set(`${ownTaskId}\u0000${kind}`, now);
                }
            } catch (error: any) {
                failed++;
                console.warn(`⚠️ [#5367] harness-turn re-stamp skipped for ${ownTaskId} (${kind}): ${error?.message || error}`);
            }
        }
    }
    if (stamped > 0) {
        loopLog(`⏱️ [#5367] re-stamped harness_turn_kind on ${stamped} point(s) over ${messages} harness turn(s) — points written before the extraction stamp`);
    }
    return { messages, stamped, failed };
}

/**
 * #2018 Phase 2: Pre-flight dedup using deterministic chunk_ids.
 * Checks Qdrant for existing points BEFORE computing expensive embeddings.
 * Uses retrieve() API (O(1) per ID) instead of scroll-based contentHash filter.
 *
 * This eliminates the race condition window: with deterministic chunk_ids from Phase 1,
 * concurrent MCPs that write the same chunk_id produce identical points (idempotent upsert).
 * The pre-flight check skips embedding computation entirely for already-indexed chunks.
 */
interface PreflightDedupResult {
    /** Sub-chunks that still need embedding + upsert. */
    subChunks: Array<{ chunk: Chunk; contentHash: string }>;
    /**
     * #2165: True only if EVERY batch retrieve succeeded. When false, the dedup
     * check is unreliable (Qdrant unreachable / slow) and the caller must NOT
     * blindly embed everything — that is exactly the condition that produced the
     * embedding-server hammering loop. Callers should back off instead.
     */
    qdrantReachable: boolean;
}

async function preflightDedupByChunkId(
    subChunks: Array<{ chunk: Chunk; contentHash: string }>,
    /**
     * #4352 g5 (review ms#1548): progress outside phase C. Preflight retrieves 100
     * ids per call with a 5 s race each: on a slow Qdrant a 5 000-chunk session
     * spends minutes here computing nothing visible to the inactivity watchdog, and
     * was fenced at 180 s with zero work lost — a false `embedding_timeout` on a
     * healthy run. Each answered batch now acknowledges.
     */
    onProgress?: () => void
): Promise<PreflightDedupResult> {
    if (subChunks.length === 0) return { subChunks, qdrantReachable: true };

    try {
        const qdrant = getQdrantClient();

        // #2209: Skip preflight entirely for huge collections — retrieve() is too slow
        // on millions of points. Rely on post-index content-hash dedup instead.
        try {
            const collectionInfo = await qdrant.count(COLLECTION_NAME, { exact: false });
            if (collectionInfo.count > 5_000_000) {
                console.log(`[#2209] Collection has ~${collectionInfo.count} points — skipping preflight dedup, relying on post-index content-hash dedup`);
                return { subChunks, qdrantReachable: true };
            }
        } catch (countError: any) {
            // #4910: an outage makes count fail precisely when retrieve is most
            // expensive. Match the >5M path: B2 and post-index dedup remain active.
            console.warn(`[#4910] Preflight count failed (${countError?.message || countError}) — skipping retrieve, relying on B2/post-index dedup`);
            return { subChunks, qdrantReachable: true };
        }

        const chunkIds = subChunks.map(sc => sc.chunk.chunk_id);
        const existingContentHashes = new Map<string, string>(); // chunk_id -> contentHash
        let allBatchesSucceeded = true;

        // Batch retrieve — check which chunk_ids already exist (O(1) per ID)
        const BATCH_SIZE = 100;
        for (let i = 0; i < chunkIds.length; i += BATCH_SIZE) {
            const batch = chunkIds.slice(i, i + BATCH_SIZE);
            _metrics.preflight_batches_total++;
            try {
                // #2209: Race with 5s timeout — slow retrieves on large collections
                // should not block indexing indefinitely or trip the circuit breaker.
                // qdrant-js 1.20.0 (dist/esm/qdrant-client.js:344) exposes only a
                // SERVER-side timeout (seconds), not a per-call AbortSignal. The
                // constructor-level timeout is a client abort; this local 5s race
                // therefore leaves the request running on the server.
                const points = await Promise.race([
                    qdrant.retrieve(COLLECTION_NAME, {
                        ids: batch,
                        with_payload: true,
                        with_vector: false,
                    }),
                    new Promise<never>((_, reject) =>
                        setTimeout(() => reject(new Error('Preflight retrieve timeout after 5000ms')), 5000)
                    ),
                ]);

                for (const point of points) {
                    const hash = (point.payload as any)?.contentHash as string | undefined;
                    if (hash) existingContentHashes.set(point.id as string, hash);
                }
                onProgress?.(); // #4352 g5: an answered preflight batch IS progress
            } catch (retrieveError: any) {
                _metrics.preflight_batches_qdrant_unreachable_total++;
                const isTimeout = retrieveError?.message?.includes('timeout');
                if (isTimeout) {
                    // #2209: Timeouts don't mean Qdrant is down — just slow on large collections.
                    // Don't mark as unreachable to avoid tripping circuit breaker.
                    console.warn(`[#2209] Preflight retrieve timed out for batch at offset ${i} — treating as non-fatal`);
                    // #4910: stop at ONE potentially orphaned server request. The
                    // remaining batches stay unknown → indexed, as timed-out ones did.
                    break;
                } else {
                    // #2165: A non-timeout failure does NOT mean "no existing points" — it means
                    // we don't know. Track it so the caller can back off instead of
                    // re-embedding chunks that are very likely already in Qdrant.
                    allBatchesSucceeded = false;
                    console.warn(`[#2018] Preflight retrieve failed for batch ${i}: ${retrieveError?.message || retrieveError}`);
                }
            }
        }

        // Filter: skip chunks that exist with same contentHash (unchanged content)
        const newSubChunks = subChunks.filter(sc => {
            const existingHash = existingContentHashes.get(sc.chunk.chunk_id);
            if (!existingHash) return true; // Doesn't exist (or unknown) — needs indexing
            return existingHash !== sc.contentHash; // Keep if content changed
        });

        const skipped = subChunks.length - newSubChunks.length;
        _metrics.preflight_chunks_returned_existing_total += existingContentHashes.size;
        _metrics.preflight_chunks_returned_missing_total += (subChunks.length - existingContentHashes.size);
        _metrics.embeddings_preflight_skipped_total += skipped;
        if (skipped > 0) {
            console.log(`[#2018] Preflight dedup: ${skipped}/${subChunks.length} chunks already indexed, computing embeddings for ${newSubChunks.length}`);
        }

        return { subChunks: newSubChunks, qdrantReachable: allBatchesSucceeded };
    } catch (error: any) {
        // #2165: Total failure — Qdrant unreachable. Signal it so the caller backs off.
        console.warn(`[#2018] Preflight dedup failed (Qdrant unreachable): ${error?.message || error}`);
        return { subChunks, qdrantReachable: false };
    }
}

/**
 * #2369: Pre-flight contentHash dedup BEFORE embedding computation.
 * Handles the case where split sub-chunks have new UUIDs (bypassing chunk_id preflight)
 * but their content already exists in Qdrant. Without this, ~90% of embeddings are
 * computed needlessly only to be discarded by post-index dedupByContentHash.
 * Reuses the same scroll-based contentHash query as dedupByContentHash but operates
 * on sub-chunks (before embedding) instead of PointStructs (after embedding).
 */
async function preflightDedupByContentHash(
    subChunks: Array<{ chunk: Chunk; contentHash: string }>,
    /**
     * #4352 g5 (leader-indexes-nothing, 08/11): progress + fence for phase B2.
     * The g5 review (ms#1548) wired onProgress into extraction and the chunk_id
     * preflight but not into this one — and on a collection past #2209's 5M
     * threshold the chunk_id preflight is SKIPPED, so B2 inherits EVERY
     * sub-chunk and runs scroll batch after scroll batch with zero acks: the
     * 180 s inactivity watchdog fenced healthy big sessions at 0 points
     * written (ai-01, 07/11 16:36Z→, 70× embedding_timeout, all
     * last_attempt_written: 0). Each answered scroll batch now acknowledges;
     * each next batch checks the fence so an aborted run stops scrolling
     * instead of orphaning the loop.
     */
    options?: IndexTaskProgressOptions,
    taskId?: string
): Promise<{
    subChunks: Array<{ chunk: Chunk; contentHash: string }>;
    scrollFailed: boolean;
    /** Sub-chunks skipped because the ledger lists their hash as present (v1.2: true hits). */
    ledgerHits: number;
    scrollBatches: number;
    /** v1.2: unique hashes handed to the scroll this pass. */
    scanned: number;
    /** v1.2: of `scanned`, the hashes a PREVIOUS pass already found absent. */
    rescanned: number;
    /** v1.2: of `scanned`, the hashes scanned for the first time. */
    newScan: number;
    /** v1.2: unique hashes this pass's answered batches found absent. */
    absent: number;
    /** #4992: split heads whose hash was listed/seen present but that no point carries under their OWN id — indexed this pass. */
    headRescued: number;
}> {
    const b2Stats = { scrollFailed: false, ledgerHits: 0, scrollBatches: 0, scanned: 0, rescanned: 0, absent: 0, headRescued: 0 };
    const b2Counters = () => ({ ...b2Stats, newScan: b2Stats.scanned - b2Stats.rescanned });
    if (subChunks.length === 0) return { subChunks, ...b2Counters() };

    try {
        const qdrant = getQdrantClient();
        const BATCH_SIZE = 100;

        // #4352 g7: group by the sub-chunk's OWN task_id — overflow child units
        // carry synthetic `taskId#unit-N` ids, and a unit's chunks must dedup
        // against that unit's points only — and collect a PER-TASK hash set, so
        // a hash present for one task can never suppress a different task's
        // chunk (the global scroll is what starved head pages fleet-wide).
        const byTask = new Map<string, Array<{ chunk: Chunk; contentHash: string }>>();
        for (const sc of subChunks) {
            const list = byTask.get(sc.chunk.task_id);
            if (list) list.push(sc);
            else byTask.set(sc.chunk.task_id, [sc]);
        }

        const kept: Array<{ chunk: Chunk; contentHash: string }> = [];
        let skipped = 0;
        for (const [taskId, entries] of byTask) {
            // #4861: subtract the hashes this seat has already written to Qdrant
            // for this task (local ledger) BEFORE scrolling. A session already
            // indexed except its tail then costs reads proportional to the NEW
            // chunks only — measured on ai-01 at 42,078 scrolls/pass for a
            // fully-indexed session, against a handful after this subtraction.
            // The subtraction is fail-SAFE: a ledger entry wrongly skipped is
            // re-checked by the post-embed dedup (#1985), never a lost chunk.
            const ledger = await loadIndexedHashLedger(taskId);
            // #4992: the split heads whose OWN id is not yet known present. A head is
            // skipped only when a point carries that id — its contentHash proves
            // nothing, because consecutive compaction summaries of one session share
            // byte-identical leading parts: a hash hit may be a TWIN (the same part
            // under another original's id), and skipping on it left parts 2..n
            // indexed without their part 1. Measured 07/12 on the #4992 session:
            // 18 split originals without a part 1 (100 missing parts); 11.5 % of the
            // split originals of a 5,000-point sample. So a head the ledger does not
            // list under its own id is SCANNED even when its hash is listed present:
            // once per legacy session, then its `head` line spares the scan for good
            // (a ledger written before v1.3 carries none).
            const ledgerHeads = ledger.heads;
            const headsToScan = new Set<string>();
            const headHashes = new Set<string>();
            for (const sc of entries) {
                if (isSplitHead(sc.chunk) && !ledgerHeads.has(sc.chunk.chunk_id)) {
                    headsToScan.add(sc.chunk.chunk_id);
                    headHashes.add(sc.contentHash);
                }
            }
            // v1.2: a TRUE ledger hit is a sub-chunk whose hash the ledger lists as
            // present. Until v1.1 the counter was `entries − unique-after-ledger`,
            // i.e. the true hits PLUS every duplicate sub-chunk of the session
            // (measured on po-2028, 23/11: an EMPTY ledger printed `ledgerHits=1451`).
            b2Stats.ledgerHits += entries.filter(sc => ledger.present.has(sc.contentHash) && !headsToScan.has(sc.chunk.chunk_id)).length;
            // v1.2: per-pass re-scan accounting. A hash a PREVIOUS pass already found
            // absent is a RE-SCAN; one never scanned before is a new scan. Both are
            // scrolled — an absent line is a measurement, never a skip decision.
            const toScan: string[] = [];
            let taskRescanned = 0;
            for (const h of new Set(entries.map(sc => sc.contentHash))) {
                if (ledger.present.has(h) && !headHashes.has(h)) continue;
                if (ledger.absent.has(h)) taskRescanned++;
                toScan.push(h);
            }
            const existingHashes = new Set<string>();
            const existingIds = new Set<string>(); // #4992: chunk_ids the answered batches returned
            const absentNow: string[] = []; // hashes this pass's ANSWERED batches found absent
            try {
                for (let i = 0; i < toScan.length; i += BATCH_SIZE) {
                    const batch = toScan.slice(i, i + BATCH_SIZE);
                    // #4352 g5: a fenced run stops BEFORE the next scroll batch —
                    // same checkpoint contract as the embedding windows.
                    throwIfIndexingAborted(options, taskId ?? '');
                    try {
                        await collectExistingContentHashes(qdrant, batch, existingHashes, taskId, existingIds);
                        b2Stats.scrollBatches++;
                        options?.onProgress?.(); // #4352 g5: an answered contentHash scroll IS progress
                        // The batch answered completely: what it did not return is absent.
                        for (const h of batch) if (!existingHashes.has(h)) absentNow.push(h);
                    } catch (scrollError: any) {
                        // #4861: FAIL CLOSED. The previous behaviour kept the chunks on a
                        // scroll failure ("post-index dedup will catch them") — under Qdrant
                        // saturation that re-embedded entire already-indexed sessions and
                        // hammered the upsert path, the exact amplification loop that made
                        // the 89-minute passes. Abort the pass; the next tick retries. The
                        // outer catch (scrollFailed arm) throws a deferral error and THIS
                        // line is what reaches roosync-*.log on a Claude-session host.
                        loopLog(`[#4861] B2 contentHash scroll FAILED for task ${taskId} batch at ${i}/${toScan.length}: ${scrollError?.message || scrollError} — failing closed, indexing deferred to next tick`);
                        b2Stats.scrollFailed = true;
                        throw scrollError;
                    }
                }
                for (const sc of entries) {
                    if (headsToScan.has(sc.chunk.chunk_id)) {
                        // #4992: a head is skipped only when the scroll returned THIS id.
                        if (existingIds.has(sc.chunk.chunk_id)) skipped++;
                        else {
                            kept.push(sc);
                            if (ledger.present.has(sc.contentHash) || existingHashes.has(sc.contentHash)) b2Stats.headRescued++;
                        }
                        continue;
                    }
                    if (ledger.present.has(sc.contentHash) || existingHashes.has(sc.contentHash)) skipped++;
                    else kept.push(sc);
                }
            } finally {
                // #4861 v1.1: LEARN the hashes the scroll just confirmed present. Without
                // this append, a session indexed BEFORE the ledger existed is found and
                // skipped by the scroll at every pass but never re-upserted, so its full
                // scroll repeats indefinitely (ai-01 review, 22/11). Same fail-safe
                // contract as the L1794 append: these hashes were confirmed in Qdrant
                // FOR THIS task_id, and a failed append only means a re-scroll next pass.
                //
                // v1.2: in a `finally` — the batches that ANSWERED before a fail-closed
                // abort (or a watchdog fence) established something true; dropping it
                // made every retry restart at batch 0 (measured on po-2028, 23/11
                // 00:39Z: abort at batch 1300/8731, ~2 min of answered scrolls lost).
                // Both appends never throw, so the original error propagates intact.
                await appendIndexedHashes(taskId, [...existingHashes]);
                // Absent, and ONCE each: only the hashes the ledger did not list as
                // absent yet (a re-scan that finds them absent again adds no line).
                await appendAbsentHashes(taskId, absentNow.filter(h => !ledger.absent.has(h)));
                // #4992 v1.3: learn the heads the answered batches returned under their
                // own id — the next pass skips their hash without a scan.
                await appendIndexedHeads(taskId, [...headsToScan].filter(id => existingIds.has(id)));
            }
            b2Stats.scanned += toScan.length;
            b2Stats.rescanned += taskRescanned;
            b2Stats.absent += new Set(absentNow).size;
        }

        if (skipped > 0) {
            console.log(`[#2369] Preflight contentHash dedup: ${skipped}/${subChunks.length} sub-chunks already in Qdrant for their own task — skipped before embedding`);
        }
        _metrics.embeddings_preflight_skipped_total += skipped;
        return { subChunks: kept, ...b2Counters() };
    } catch (error: any) {
        // #4352 (ai-01 review of ms#1695): a watchdog abort thrown by the fence
        // above is NOT a scroll/dedup failure — swallowing it here returned the
        // undeduplicated set and let the run continue to the next embedding
        // window's fence, mislabeled as "[#2369] dedup failed (non-blocking)"
        // in the logs. Rethrow: the abort must reject the run HERE, immediately,
        // keeping the marked error's message and watchdogAbort detail intact.
        if (error?.details?.watchdogAbort === true) throw error;
        invalidateCollectionSetupOnNotFound(error);
        if (b2Stats.scrollFailed) {
            // #4861: scroll failure detected above — surface the fail-closed
            // signal to the caller (indexTask throws the deferral, mirroring
            // #2165). Never hand back the un-deduplicated set.
            throw new GenericError(
                `B2 contentHash scroll failed for task ${taskId ?? '(root)'} — indexing deferred (fail-closed, no re-embed)`,
                GenericErrorCode.CIRCUIT_BREAKER_OPEN,
                { taskId: taskId ?? '(root)', scrollFailed: true, service: 'VectorIndexer.preflightDedupByContentHash' },
                error instanceof Error ? error : undefined
            );
        }
        console.warn(`[#2369] Preflight contentHash dedup failed (non-blocking): ${error?.message || error}`);
        return { subChunks, ...b2Counters() };
    }
}

// #2194: Split sub-chunks into batches respecting size and token limits
function buildBatches(
    entries: Array<{ chunk: Chunk; contentHash: string }>,
    batchSize: number,
    maxTokens: number
): Array<Array<{ chunk: Chunk; contentHash: string }>> {
    const batches: Array<Array<{ chunk: Chunk; contentHash: string }>> = [];
    let currentBatch: Array<{ chunk: Chunk; contentHash: string }> = [];
    let currentTokens = 0;

    for (const entry of entries) {
        const estimatedTokens = Math.ceil(entry.chunk.content.length / 4);
        if (
            currentBatch.length >= batchSize ||
            (currentBatch.length > 0 && currentTokens + estimatedTokens > maxTokens)
        ) {
            batches.push(currentBatch);
            currentBatch = [];
            currentTokens = 0;
        }
        currentBatch.push(entry);
        currentTokens += estimatedTokens;
    }
    if (currentBatch.length > 0) {
        batches.push(currentBatch);
    }
    return batches;
}

// #2194: Embed a single chunk (legacy path for EMBEDDING_BATCH_SIZE=1)
async function embedSingle(
    subChunk: Chunk,
    contentHash: string,
    model: string,
    expectedDims: number,
    now: number
): Promise<number[] | null> {
    await acquireEmbeddingSlot();
    // Counted between the slot and the call: the slot above is consumed whether
    // the request succeeds or fails (#4352 g6 review 29/10) — `requests` counts
    // ATTEMPTS, `called` below counts completed work.
    _metrics.embeddings_requests_total++;
    const embeddingResponse = await getOpenAIClient().embeddings.create({
        model,
        input: subChunk.content,
    });
    _metrics.embeddings_called_total++;
    const vector = embeddingResponse.data[0].embedding;

    if (!vector || !Array.isArray(vector)) {
        console.error(`❌ [indexTask] Embedding invalide: pas un tableau pour chunk ${subChunk.chunk_id}`);
        return null;
    }
    if (vector.length !== expectedDims) {
        _metrics.embeddings_wrong_dim_total++;
        console.warn(`⚠️ [indexTask] Dimension inattendue: ${vector.length} vs ${expectedDims} pour chunk ${subChunk.chunk_id}`);
        return null;
    }

    cacheEmbedding(contentHash, vector, now);
    return vector;
}

// #4352 (a4): what the embedding calls of one indexTask() run said, so the task can fail
// visibly instead of being marked indexed with holes.
type EmbedFailures = { lastError: string | null; transport: boolean };

// #4352 (a4): bisecting a failed batch helps only when its content can be the cause
// (a chunk over the token limit, a malformed input: HTTP 400/413/422). A transport error,
// a timeout, a 429 or a 5xx says nothing about the content: bisecting a batch of 16 cost
// 31 doomed requests, up to 16 in flight, against a backend that was already saturated
// (ai-01 reproduction 25/10: 3,723 "Connection error." in one session).
function isContentAttributableEmbeddingError(error: any): boolean {
    const status = error?.status;
    return status === 400 || status === 413 || status === 422;
}

// #2194: Embed a batch of chunks in one API call.
// On a content-attributable failure, splits into two halves and retries each independently.
async function embedBatch(
    batch: Array<{ chunk: Chunk; contentHash: string }>,
    model: string,
    expectedDims: number,
    now: number,
    failures: EmbedFailures
): Promise<Array<number[] | null>> {
    if (batch.length === 1) {
        // Single item — try once, return null on failure
        try {
            await acquireEmbeddingSlot();
            // Attempt counted before the call (see embedSingle): a rejected call
            // still consumed the slot above.
            _metrics.embeddings_requests_total++;
            const resp = await getOpenAIClient().embeddings.create({ model, input: batch[0].chunk.content });
            _metrics.embeddings_called_total++;
            const vector = resp.data[0]?.embedding;
            if (vector && Array.isArray(vector) && vector.length === expectedDims) {
                cacheEmbedding(batch[0].contentHash, vector, now);
                return [vector];
            }
            if (vector && vector.length !== expectedDims) {
                _metrics.embeddings_wrong_dim_total++;
                console.warn(`⚠️ [batch] Dimension inattendue: ${vector.length} vs ${expectedDims} pour chunk ${batch[0].chunk.chunk_id}`);
                failures.lastError = `wrong dimension ${vector.length} vs ${expectedDims}`;
            } else {
                failures.lastError = 'invalid embedding in response';
            }
            return [null];
        } catch (error: any) {
            console.error(`❌ [batch] Single embedding failed for chunk ${batch[0].chunk.chunk_id}: ${error.message}`);
            failures.lastError = error.message;
            if (!isContentAttributableEmbeddingError(error)) failures.transport = true;
            return [null];
        }
    }

    // Multi-item batch — try full batch, split on failure
    try {
        const inputs = batch.map(e => e.chunk.content);
        await acquireEmbeddingSlot();
        // One HTTP ATTEMPT, N sub-chunks: the pacer reserved one slot above and
        // keeps it consumed even if this call throws (and a bisected batch pays
        // one attempt per half, each with its own slot) — count before the call.
        _metrics.embeddings_requests_total++;
        const resp = await getOpenAIClient().embeddings.create({ model, input: inputs });
        _metrics.embeddings_called_total += batch.length;

        const results: Array<number[] | null> = new Array(batch.length).fill(null);
        for (let i = 0; i < batch.length; i++) {
            const vector = resp.data[i]?.embedding;
            if (!vector || !Array.isArray(vector)) {
                console.error(`❌ [batch] Embedding invalide pour chunk ${batch[i].chunk.chunk_id}`);
                failures.lastError = 'invalid embedding in response';
                continue;
            }
            if (vector.length !== expectedDims) {
                _metrics.embeddings_wrong_dim_total++;
                console.warn(`⚠️ [batch] Dimension inattendue: ${vector.length} vs ${expectedDims} pour chunk ${batch[i].chunk.chunk_id}`);
                failures.lastError = `wrong dimension ${vector.length} vs ${expectedDims}`;
                continue;
            }
            results[i] = vector;
            cacheEmbedding(batch[i].contentHash, vector, now);
        }
        return results;
    } catch (error: any) {
        failures.lastError = error.message;
        if (!isContentAttributableEmbeddingError(error)) {
            failures.transport = true;
            console.warn(`[batch] Batch of ${batch.length} failed (${error.message}) — not bisected: a transport/overload error says nothing about the content`);
            return new Array(batch.length).fill(null);
        }
        // Content-attributable failure — split into two halves and retry each independently
        const mid = Math.ceil(batch.length / 2);
        console.warn(`[batch] Batch of ${batch.length} failed (${error.message}), splitting into ${mid}+${batch.length - mid}`);
        const [left, right] = await Promise.all([
            embedBatch(batch.slice(0, mid), model, expectedDims, now, failures),
            embedBatch(batch.slice(mid), model, expectedDims, now, failures),
        ]);
        return [...left, ...right];
    }
}

/**
 * Indexe une seule tâche en créant des chunks granulaires, en générant des embeddings
 * sélectivement et en les stockant dans Qdrant.
 * @param taskId L'ID de la tâche à indexer.
 * @param taskPath Le chemin complet vers le répertoire de la tâche.
 */
/**
 * #4352 g5: progress + abort contract between the indexing caller and the run.
 * `onProgress` fires after each acknowledged batch/upsert — the caller's
 * inactivity watchdog resets its deadline on it. Review ms#1548: it also fires
 * after extraction and after every answered preflight batch, because all three
 * original sites sat in phase C and a slow-Qdrant preflight was fenced as if the
 * run had stalled. `signal` is aborted by that watchdog when no batch has been
 * acknowledged for N ms: the run then fences itself at its next checkpoint,
 * keeping every window already written.
 */
export interface IndexTaskProgressOptions {
    signal?: AbortSignal;
    onProgress?: () => void;
    /**
     * #4352 crit.4 (ai-01 queue 20261028g): WHERE the sub-chunks went. An empty
     * return value used to be the only signal a caller got, and it means four
     * different things — nothing extracted, everything still empty after split,
     * everything already indexed for this task (ms#1557 dedup), or every
     * embedding failed. `**Chunks indexés:** 0` could not tell them apart, so
     * neither the probe nor a human reading the answer could.
     *
     * Filled IN PLACE (the object is mutated, not returned): the counters are
     * the run's own measurements and the caller owns the reference, so a throw
     * still leaves the caller with what the attempt actually did.
     */
    stats?: IndexTaskStats;
}

/** Counters of one indexTask() attempt. See `IndexTaskProgressOptions.stats`. */
export interface IndexTaskStats {
    /** Chunks the extractor returned (0 = the session yielded nothing). */
    chunksExtracted: number;
    /** Non-empty sub-chunks built from them (after split, blanks dropped). */
    subChunksBuilt: number;
    /** Sub-chunks not embedded because Qdrant already held them (either dedup). */
    dedupSkipped: number;
    /**
     * ms#1736 review suite 1 (ai-01): sub-chunks embedded then removed by the
     * POST-embedding dedup (#1985) — the only dedup that can account for a
     * pending sub-chunk. `dedupSkipped` alone mixes pre-flight counts (which
     * predate `pending`), so a 30k-chunk pre-flight sweep makes it dwarf
     * `pending` even when zero of the pending sub-chunks were deduped.
     */
    postEmbedDedupSkipped: number;
    /** Points actually written to Qdrant in this attempt. */
    pointsIndexed: number;
    /** Sub-chunks that got no vector (embedding failure) — run fails when > 0. */
    missingVectors: number;
    /**
     * #4352 grain code (GO ai-01 20261111-1205): sub-chunks this attempt still
     * had to embed AFTER both pre-flight dedups (the input of the embedding
     * loop). pending > 0 with pointsIndexed === 0 is the "empty success"
     * signature the caller's guard rejects — without this counter that case is
     * indistinguishable from "already indexed" (pending == 0).
     */
    pending: number;
    /** #4352 grain code: embedding batches acknowledged by the backend. */
    batchesAcked: number;
}

/**
 * Zeroed counters for one attempt. Exported so the caller that OWNS the stats
 * object (the inactivity watchdog in background-services) can seed it before it
 * hands the reference to indexTask — #4531 follow-up 1.
 */
export function emptyStats(): IndexTaskStats {
    return {
        chunksExtracted: 0,
        subChunksBuilt: 0,
        dedupSkipped: 0,
        postEmbedDedupSkipped: 0,
        pointsIndexed: 0,
        missingVectors: 0,
        pending: 0,
        batchesAcked: 0
    };
}

/**
 * Human-readable reason for a pass that wrote nothing — the wording the tool
 * embeds in its answer so `0` stops being ambiguous (#4352 crit.4).
 */
export function describeIndexOutcome(stats: IndexTaskStats): string {
    if (stats.pointsIndexed > 0) {
        return `${stats.pointsIndexed} point(s) écrit(s)`;
    }
    if (stats.missingVectors > 0) {
        return `${stats.missingVectors} sous-chunk(s) sans vecteur — embeddings échoués`;
    }
    if (stats.chunksExtracted === 0) {
        return "aucun chunk extrait de la session (fichier vide, illisible, ou format non reconnu)";
    }
    if (stats.subChunksBuilt === 0) {
        return `${stats.chunksExtracted} chunk(s) extrait(s) mais aucun contenu non vide à indexer`;
    }
    if (stats.dedupSkipped >= stats.subChunksBuilt) {
        return `tout était déjà indexé pour cette tâche (dédup) : ${stats.dedupSkipped}/${stats.subChunksBuilt} sous-chunk(s) écarté(s) avant embedding`;
    }
    return `aucun point écrit : ${stats.dedupSkipped}/${stats.subChunksBuilt} sous-chunk(s) dédupliqué(s)`;
}

/**
 * #4352 g5: checkpoint guard. Throws the watchdog's own error (it carries the
 * "Indexing timeout" wording classifyIndexingError maps to the retryable
 * `embedding_timeout` class) so a fenced run fails exactly like a timed-out one
 * instead of racing the retry.
 *
 * Review ms#1548 (B2): the thrown error ALWAYS carries
 * `details.watchdogAbort = true`, whatever the abort reason was. A fence is a
 * per-task scheduling decision, not a backend failure: without that mark the
 * caller's catch debits the seat-wide embedding breaker, three slow-but-healthy
 * sessions end up OPENing it, and every other task on the seat is deferred —
 * the a4 class reopened from the scheduling side.
 */
export function throwIfIndexingAborted(options: IndexTaskProgressOptions | undefined, taskId: string): void {
    if (!options?.signal?.aborted) return;
    const reason = options.signal.reason;
    const message = reason instanceof Error && reason.message
        ? reason.message
        : `Indexing timeout for ${taskId} — inactivity watchdog aborted the run (#4352 g5); windows already written are kept`;
    throw new GenericError(
        message,
        GenericErrorCode.NETWORK_ERROR,
        { taskId, service: 'VectorIndexer.indexTask', watchdogAbort: true },
        reason instanceof Error ? reason : undefined
    );
}

export async function indexTask(taskId: string, taskPath: string, source: 'roo' | 'claude-code' | 'zoo-code' = 'roo', metadata?: { workspace?: string; title?: string }, options?: IndexTaskProgressOptions): Promise<IndexedPoint[]> {
    console.log(`Starting granular indexing for task: ${taskId} (source: ${source})`);
    // #4352 loop instrumentation (ai-01 queue 08/11): the leader-indexes-nothing
    // incident (0 point / 70× embedding_timeout, all last_attempt_written: 0)
    // needs the phase boundaries visible in the leader's logs — where the 180 s
    // inactivity budget actually goes between "Starting" and the first
    // acknowledged batch. Every line below is cumulative elapsed since entry.
    const startedAt = Date.now();

    // #4352 g5 follow-up (ai-01 queue 20261028f): hoisted OUT of the try so the
    // catch can read it. A backend that hangs past the 180 s inactivity budget
    // makes the watchdog abort the run; the pending call then fails as a
    // TRANSPORT error, the batch loop breaks on it (L1254) and the next
    // window's fence (L1233) throws the marked watchdog error BEFORE the
    // `missingVectors` throw (L1326) could carry `transport: true`. Without
    // this hoist the catch cannot tell a fenced-healthy run from a fenced
    // run whose backend was already failing — and the hung-backend case, the
    // failure mode the breaker exists for, never debited it.
    const embedFailures: EmbedFailures = { lastError: null, transport: false };

    // #4352 crit.4: the run's own counters. When the caller handed us an object we
    // RESET and mutate it, so a reused reference can never report a previous
    // attempt's numbers — and a throw still leaves the caller holding what this
    // attempt measured.
    const stats: IndexTaskStats = options?.stats ?? emptyStats();
    if (options?.stats) {
        Object.assign(options.stats, emptyStats());
    }

    try {
        // #4352 g5 (review ms#1548): fence at ENTRY as well. A signal already
        // aborted when the run starts must not pay for extraction and two preflight
        // passes it can never use. It also gives the fence path a Qdrant-free
        // entry point, which is what the three-fence breaker test exercises.
        throwIfIndexingAborted(options, taskId);

        // #2165: ROOT-CAUSE FIX for embedding-server hammering.
        // Previously, indexTask() extracted chunks, computed ALL embeddings, THEN
        // discovered the Qdrant circuit breaker was OPEN and threw. Under sustained
        // Qdrant latency the breaker stays OPEN, yet every background cycle still
        // burned GPU embedding chunks whose upsert was guaranteed to be rejected.
        // Short-circuit here, BEFORE any embedding work, when the breaker is open.
        if (isCircuitBreakerBlocking()) {
            _metrics.embeddings_circuit_breaker_blocked_total++;
            const snap = getCircuitBreakerState();
            console.warn(
                `🚫 [indexTask] Circuit breaker OPEN — skipping task ${taskId} BEFORE embedding ` +
                `(failures=${snap.failureCount}, retry in ~${Math.round(snap.msUntilHalfOpen / 1000)}s). ` +
                `No embeddings computed, no GPU burned.`
            );
            throw new GenericError(
                `Qdrant circuit breaker OPEN — indexing for task ${taskId} deferred (no embeddings computed)`,
                GenericErrorCode.CIRCUIT_BREAKER_OPEN,
                { taskId, circuitBreaker: snap, service: 'VectorIndexer.indexTask' }
            );
        }

        await ensureCollectionSetupOnce();

        // Dispatch to appropriate chunk extractor based on source
        const chunks = source === 'claude-code'
            ? await extractChunksFromClaudeSession(taskId, taskPath, metadata)
            : await extractChunksFromTask(taskId, taskPath);

        if (chunks.length === 0) {
            console.log(`No chunks found for task ${taskId}. Skipping.`);
            return [];
        }
        stats.chunksExtracted = chunks.length;
        options?.onProgress?.(); // #4352 g5: extraction done — progress, not silence
        loopLog(`⏱️ [#4352-loop] ${taskId}: extraction done +${Date.now() - startedAt}ms (${chunks.length} chunks)`);

        // #2825 (volet A / G2): no silent drop at the indexer stage. The old behavior
        // truncated `chunks.length = MAX_CHUNKS_PER_TASK` after extracting — meaning
        // messages past the cap were silently dropped from the index. With the lossless
        // extractor (G1) each message survives in full, and per-child-unit paging (G3)
        // caps the message count to MAX_MESSAGES_PER_TASK=10k *before* it reaches this
        // layer, so MAX_CHUNKS_PER_TASK=50k is only hit when MAX_SUBCHUNKS_PER_CHUNK is
        // bumped very high. We keep the warning (preserves #1758 visibility) but no
        // longer mutate the array — downstream phases (dedup + embedding) handle scale.
        if (chunks.length > MAX_CHUNKS_PER_TASK) {
            console.warn(`⚠️ [#2825/G2] Task ${taskId} has ${chunks.length} chunks — exceeds MAX_CHUNKS_PER_TASK=${MAX_CHUNKS_PER_TASK}. NO DROP — all chunks will be processed (de-duplication + child-unit paging handle scale).`);
        }

        // Phase A: Extract all subChunks with contentHashes (cheap — no API calls)
        const allSubChunks: Array<{ chunk: Chunk; contentHash: string }> = [];

        for (const chunk of chunks) {
            if (chunk.indexed) {
                const subChunks = splitChunk(chunk, MAX_CHUNK_SIZE);
                for (const subChunk of subChunks) {
                    if (!subChunk.content || subChunk.content.trim() === '') continue;
                    // #4352 (TextEncodeInput): strip unpaired surrogates before hashing —
                    // the server rejects them (400, deterministic: the task dead-letters
                    // and retries the same input forever). splitChunk no longer creates
                    // them at the cut, but a value can still carry one from the session
                    // file itself. The hash must describe what is actually sent.
                    const cleanContent = subChunk.content.replace(UNPAIRED_SURROGATES_RE, '');
                    if (cleanContent !== subChunk.content) {
                        console.warn(`⚠️ [indexTask] chunk ${subChunk.chunk_id} carried unpaired surrogate(s) — stripped before embedding (#4352 TextEncodeInput)`);
                        subChunk.content = cleanContent;
                        if (!subChunk.content || subChunk.content.trim() === '') continue;
                    }
                    const contentHash = crypto.createHash('sha256').update(subChunk.content).digest('hex');
                    allSubChunks.push({ chunk: subChunk, contentHash });
                }
            }
        }

        loopLog(`⏱️ [#4352-loop] ${taskId}: phase A (split+hash) done +${Date.now() - startedAt}ms (${allSubChunks.length} sub-chunks)`);

        // Phase B: #2018 Phase 2 — Pre-flight dedup by chunk_id (skip already-indexed chunks BEFORE embeddings)
        const preflight = await preflightDedupByChunkId(allSubChunks, options?.onProgress);
        let subChunksToEmbed = preflight.subChunks;
        stats.subChunksBuilt = allSubChunks.length;
        stats.dedupSkipped += allSubChunks.length - subChunksToEmbed.length;
        loopLog(`⏱️ [#4352-loop] ${taskId}: phase B (chunk_id preflight) done +${Date.now() - startedAt}ms (${subChunksToEmbed.length}/${allSubChunks.length} to embed)`);

        // Phase B2: #2369 — Pre-flight dedup by contentHash (catches split sub-chunks
        // with new UUIDs that bypassed chunk_id preflight but whose content already exists)
        let b2LedgerHits = 0;
        let b2ScrollBatches = 0;
        if (subChunksToEmbed.length > 0) {
            const beforeContentHashDedup = subChunksToEmbed.length;
            loopLog(`⏱️ [#4352-loop] ${taskId}: phase B2 (contentHash preflight) starting +${Date.now() - startedAt}ms (${subChunksToEmbed.length} sub-chunks)`);
            // #4861: fail-closed on a B2 scroll failure — a deferral, mirroring #2165.
            // Caught here rather than thrown through indexTask's outer catch so the
            // error survives intact (the outer catch would wrap it as NETWORK_ERROR)
            // and the breaker is debited exactly once, here.
            let b2Result;
            try {
                b2Result = await preflightDedupByContentHash(subChunksToEmbed, options, taskId);
            } catch (b2Error: any) {
                if (b2Error?.details?.scrollFailed === true) {
                    loopLog(`⏱️ [#4861] ${taskId}: B2 scroll failure — deferring pass (no re-embed, next tick retries)`);
                    recordFailure();
                    throw b2Error;
                }
                throw b2Error; // watchdog aborts etc. keep their own path
            }
            subChunksToEmbed = b2Result.subChunks;
            b2LedgerHits = b2Result.ledgerHits;
            b2ScrollBatches = b2Result.scrollBatches;
            stats.dedupSkipped += beforeContentHashDedup - subChunksToEmbed.length;
            // #4861: ledgerHits + scrollBatches make the proportionality visible
            // in the file log — the issue's closure criterion is a re-pass whose
            // Qdrant reads scale with the NEW tail, not the session size.
            // v1.2: scanned / rescanned / newScan / absent make the convergence
            // MEASURABLE pass by pass — `rescanned` is the re-scan counter of a
            // pass (hashes a previous pass already found absent).
            loopLog(`⏱️ [#4352-loop] ${taskId}: phase B2 (contentHash preflight) done +${Date.now() - startedAt}ms (${subChunksToEmbed.length} left, ledgerHits=${b2LedgerHits}, scrollBatches=${b2ScrollBatches}, scanned=${b2Result.scanned}, rescanned=${b2Result.rescanned}, newScan=${b2Result.newScan}, absent=${b2Result.absent}, headsRescued=${b2Result.headRescued})`);
        }
        // #4352 grain code (GO ai-01 20261111-1205): the embedding loop's input,
        // recorded after BOTH pre-flight dedups so `pending == 0` means "nothing
        // to do" (already indexed) and never "embedded nothing". The caller's
        // zero-points guard keys on exactly this distinction.
        stats.pending = subChunksToEmbed.length;

        // #2165: If the pre-flight dedup could not reach Qdrant, the "needs embedding"
        // set is unreliable — it most likely contains chunks already indexed. Embedding
        // them would (a) hammer the embedding server and (b) fail at upsert anyway since
        // Qdrant is unreachable. Back off instead. This is the second half of the
        // root-cause fix: the dedup query failing silently was letting 100% of chunks
        // through to embedding under exactly the load conditions that caused #2165.
        if (!preflight.qdrantReachable && subChunksToEmbed.length > 0) {
            console.warn(
                `🚫 [indexTask] Pre-flight dedup could not reach Qdrant for task ${taskId} — ` +
                `deferring ${subChunksToEmbed.length} chunk embeddings to avoid re-embedding ` +
                `already-indexed content. No GPU burned.`
            );
            recordFailure();
            throw new GenericError(
                `Qdrant unreachable during pre-flight dedup for task ${taskId} — indexing deferred (no embeddings computed)`,
                GenericErrorCode.CIRCUIT_BREAKER_OPEN,
                { taskId, chunksDeferred: subChunksToEmbed.length, service: 'VectorIndexer.indexTask' }
            );
        }

        // Phase C: Compute embeddings only for new/changed chunks

        // #2194: Two-stage pipeline — cache lookup first, then batch embedding for misses
        const embeddingModel = getEmbeddingModel();
        const expectedDims = getEmbeddingDimensions();
        const now = Date.now();

        // Stage 1: Separate cached from uncached
        type SubChunkEntry = { chunk: Chunk; contentHash: string };
        const cachedResults: Map<string, number[]> = new Map(); // contentHash → vector
        const uncached: SubChunkEntry[] = [];

        for (const entry of subChunksToEmbed) {
            const cached = embeddingCache.get(entry.contentHash);
            if (cached && (now - cached.timestamp < EMBEDDING_CACHE_TTL)) {
                _metrics.embeddings_cached_hit_total++;
                cachedResults.set(entry.contentHash, cached.vector);
            } else {
                uncached.push(entry);
            }
        }

        // Stage 2: rate limiting is per request, in embedSingle/embedBatch (#4352 a6).

        // #4352: embed, build and upsert UPSERT_WINDOW_SUBCHUNKS sub-chunks at a time. With a
        // single upsert at the end, a session that hit the task timeout mid-embedding kept
        // nothing, and every retry restarted from zero (39 sessions dead-lettered on ai-01,
        // 25/10). Now a timeout keeps what was written, and the pre-flight dedup above lets
        // the next attempt resume after it.
        // #5670: no vector is kept past its window. Holding them all until the end of the pass
        // took the leader from 0.6 to 1.4 GB on a 29 015 sub-chunk session (ai-01, 24/12).
        const indexedPoints: IndexedPoint[] = [];
        // Identical contents share one vector: it is released after its LAST use.
        const lastUse = new Map<string, number>();
        subChunksToEmbed.forEach((entry, index) => lastUse.set(entry.contentHash, index));
        // #4352 (a4): sub-chunks left without a vector. They used to be skipped silently and
        // the task resolved — then marked indexed by the caller, holes included, never retried.
        // (`embedFailures` itself is declared at function scope — see the g5 follow-up note
        // at the top of indexTask: the catch must see `transport` when a fence preempts
        // this throw.)
        let missingVectors = 0;
        let firstBatchAcked = false; // #4352 loop instrumentation: one-shot log below
        // #4352 (c.325): ONE recovery budget per attempt — armed here, spent by
        // whichever window upsert fails first; later windows see what's left.
        const upsertRecovery: UpsertRecoveryBudget = { remainingMs: upsertRecoveryBudgetMs() };
        for (let start = 0; start < subChunksToEmbed.length; start += UPSERT_WINDOW_SUBCHUNKS) {
            // #4352 g5: a fenced run stops here — before embedding a new window.
            throwIfIndexingAborted(options, taskId);
            const window = subChunksToEmbed.slice(start, start + UPSERT_WINDOW_SUBCHUNKS);
            const toEmbed = window.filter(entry => !cachedResults.has(entry.contentHash));

            // Stage 2b: Batch embed this window's uncached chunks
            if (toEmbed.length > 0) {
                if (EMBEDDING_BATCH_SIZE <= 1) {
                    // Legacy single-input path (backward compat)
                    for (const { chunk: subChunk, contentHash } of toEmbed) {
                        const vector = await embedSingle(subChunk, contentHash, embeddingModel, expectedDims, now);
                        if (vector) {
                            cachedResults.set(contentHash, vector);
                            options?.onProgress?.(); // #4352 g5: legacy single-input path
                        }
                    }
                } else {
                    // Batch path: split uncached into batches respecting token limits
                    const batches = buildBatches(toEmbed, EMBEDDING_BATCH_SIZE, EMBEDDING_BATCH_MAX_TOKENS);
                    for (const batch of batches) {
                        // #4352 (a4): the backend is failing — stop calling it for this task.
                        // The retry (with backoff) resumes after what this attempt wrote.
                        if (embedFailures.transport) break;
                        // #4352 g5: fence between batches of the same window too.
                        throwIfIndexingAborted(options, taskId);
                        const batchVectors = await embedBatch(batch, embeddingModel, expectedDims, now, embedFailures);
                        options?.onProgress?.(); // #4352 g5: one more acknowledged batch
                        stats.batchesAcked++; // #4352 grain code: batch-level progress counter
                        if (!firstBatchAcked) {
                            firstBatchAcked = true;
                            loopLog(`⏱️ [#4352-loop] ${taskId}: first embedding batch acknowledged +${Date.now() - startedAt}ms (batch of ${batch.length})`);
                        }
                        for (let i = 0; i < batch.length; i++) {
                            if (batchVectors[i]) {
                                cachedResults.set(batch[i].contentHash, batchVectors[i]!);
                            }
                        }
                    }
                }
            }

            // Stage 3: Build points from this window's resolved vectors
            let pointsToIndex: PointStruct[] = [];
            for (const { chunk: subChunk, contentHash } of window) {
                const vector = cachedResults.get(contentHash);
                if (!vector) {
                    missingVectors++;
                    continue;
                }

                const payload: any = { ...subChunk, source: source, contentHash };
                // #3344: guarantee workspace_name on every indexed point — derive from
                // workspace when an emitter set the path but not the name (3.5% cohort in
                // the ai-01 counter-sample). Safety net: ChunkExtractor already derives it,
                // this catches any other emitter feeding pointsToIndex.
                if (payload.workspace && !payload.workspace_name) {
                    payload.workspace_name = workspaceBasename(String(payload.workspace));
                }
                const point: PointStruct = {
                    id: subChunk.chunk_id,
                    vector: vector,
                    payload: payload,
                };
                pointsToIndex.push(point);
            }

            /**
             * #1985: Dedup pre-indexation — skip points whose contentHash already exists in Qdrant
             * Prevents Claude Code session re-indexing creating duplicate vectors on /resume or /compact.
             */
            if (pointsToIndex.length > 0) {
                const deduplicated = await dedupByContentHash(pointsToIndex);
                if (deduplicated.length < pointsToIndex.length) {
                    console.log(`[#1985] Dedup: ${pointsToIndex.length - deduplicated.length}/${pointsToIndex.length} points already indexed, indexing ${deduplicated.length} new`);
                }
                stats.dedupSkipped += pointsToIndex.length - deduplicated.length;
                // ms#1736 review suite 1 (ai-01): this is the ONLY dedup that
                // can explain a pending sub-chunk vanishing before the upsert —
                // the caller's zero-points guard keys on this counter, not on
                // dedupSkipped (which also accumulates pre-flight dedups that
                // predate `pending`).
                stats.postEmbedDedupSkipped += pointsToIndex.length - deduplicated.length;
                pointsToIndex = deduplicated;
            }

            if (pointsToIndex.length > 0) {
                console.log(`📤 Préparation upsert Qdrant: ${pointsToIndex.length} points (de ${chunks.length} chunks originaux) pour tâche ${taskId}`);
                // #4352 (c.325): bounded recovery instead of an immediate throw —
                // the window's vectors are hot in cachedResults; on a transient
                // store wedge (breaker OPEN) we wait out the breaker and re-try
                // THIS window rather than re-queueing the whole task behind the
                // serial leader. Budget exhausted / HTTP 400 → false → the throw
                // below is unchanged.
                const success = await safeQdrantUpsertWithWindowRecovery(pointsToIndex, taskId, options, upsertRecovery);
                if (!success) {
                    // #1273: Propagate error instead of swallowing it silently
                    // Previously returned [] which caller treated as "success with 0 points"
                    throw new GenericError(
                        `Indexation failed for task ${taskId} - circuit breaker active or repeated upsert errors (${indexedPoints.length} points already written)`,
                        GenericErrorCode.NETWORK_ERROR,
                        { taskId, pointsCount: pointsToIndex.length, alreadyWritten: indexedPoints.length, service: 'VectorIndexer.indexTask' }
                    );
                }
                for (const { id, payload } of pointsToIndex) indexedPoints.push({ id, payload });
                // #4861: record what was confirmed WRITTEN, per owning task_id
                // (overflow child units keep their synthetic `taskId#unit-N` ids,
                // matching B2's grouping). Ledger writes never throw — a skipped
                // append only means the next pass re-scrolls those hashes. This
                // per-window append is what preserves the ledger across a
                // mid-session abort: the windows already written are never
                // re-scrolled on the retry.
                {
                    const byTaskWritten = new Map<string, string[]>();
                    // #4992 v1.3: the heads written under their own id, per owner too
                    const headsWritten = new Map<string, string[]>();
                    for (const p of pointsToIndex) {
                        const owner = String((p.payload as any)?.task_id ?? taskId);
                        const h = (p.payload as any)?.contentHash;
                        if (!h) continue;
                        const list = byTaskWritten.get(owner);
                        if (list) list.push(h);
                        else byTaskWritten.set(owner, [h]);
                        if (isSplitHead(p.payload as any)) {
                            const ids = headsWritten.get(owner);
                            if (ids) ids.push(String(p.id));
                            else headsWritten.set(owner, [String(p.id)]);
                        }
                    }
                    for (const [owner, hashes] of byTaskWritten) {
                        await appendIndexedHashes(owner, hashes);
                        await appendIndexedHeads(owner, headsWritten.get(owner) ?? []);
                    }
                }
                // #4531 follow-up 1: keep the LIVE counter current, not only the
                // end-of-run snapshot below. An abort (inactivity watchdog) ends the
                // run between two windows, and a counter written once at the end
                // reports 0 for an attempt that did write points — which is exactly
                // the budget the fix must not charge.
                stats.pointsIndexed = indexedPoints.length;
                options?.onProgress?.(); // #4352 g5: one more acknowledged window
            }

            for (const { contentHash } of window) {
                if (lastUse.get(contentHash)! < start + UPSERT_WINDOW_SUBCHUNKS) cachedResults.delete(contentHash);
            }
        }

        // #4352 (a4): a task with holes is not indexed. Fail it (transient: the caller retries
        // with backoff) after writing what was obtained; the pre-flight dedup makes the next
        // attempt embed only the missing sub-chunks. When `embedFailures.transport` is set
        // this throw carries it (`transport: true`) — the g5 follow-up case is the fence
        // firing BEFORE this line and hiding that signal.
        // #4352 crit.4: record the counters BEFORE the throw — the caller's stats object
        // must describe a failed attempt too, not only a successful one.
        stats.pointsIndexed = indexedPoints.length;
        stats.missingVectors = missingVectors;
        if (missingVectors > 0) {
            throw new GenericError(
                `Embedding incomplete for task ${taskId}: ${missingVectors}/${subChunksToEmbed.length} sub-chunks without a vector ` +
                `(${indexedPoints.length} points written, kept for the retry)` +
                (embedFailures.lastError ? ` — last embedding error: ${embedFailures.lastError}` : ''),
                GenericErrorCode.NETWORK_ERROR,
                { taskId, missingVectors, written: indexedPoints.length, transport: embedFailures.transport, service: 'VectorIndexer.indexTask' }
            );
        }

        /**
         * ✅ CORRECTION P0 (2025-10-15) - Amélioration logging succès
         * Vérifier si des chunks valides ont été extraits avant de déclarer succès
         */
        // #5367: the earlier passes' points carry no harness kind — this pass
        // skipped them as "already indexed", so re-stamp them here (payload only,
        // no embedding). A no-op on points this pass wrote.
        await restampHarnessTurnKinds(allSubChunks);
        if (indexedPoints.length > 0) {
            console.log(`✅ Indexation réussie: ${indexedPoints.length} points pour tâche ${taskId}`);
        } else {
            if (chunks.length === 0) {
                console.warn(`⚠️ Tâche ${taskId} : Aucun chunk extrait, vérifier les données source`);
            } else {
                console.warn(`⚠️ Tâche ${taskId} : ${chunks.length} chunks trouvés mais aucun indexable (indexed=false ou contenu vide)`);
            }
            console.log(`No indexable chunks found for task ${taskId}.`);
        }

        return indexedPoints;

    } catch (error) {
        console.error(`Failed to index task ${taskId}:`, error);

        // #1273: Propagate error so caller can report isError to MCP client
        // Previously swallowed all errors and returned [], causing:
        // - Silent data loss (caller treats [] as "success with 0 points")
        // - Background indexer infinite retry loop (qdrantIndexedAt never set)
        // #4352 (a4): a task left incomplete by its content alone (HTTP 400/413/422, a wrong-dimension
        // or malformed vector in an answered call) says nothing about the backends' health — it fails
        // the task but must not open the breaker and defer healthy tasks. A transport failure counts.
        // Review ms#1548 (B2): a watchdog fence says nothing about the backends'
        // health either. Before this carve-out each fence debited the seat-wide
        // breaker, so three fenced-but-healthy sessions DEFERRED every task on the
        // seat (`recordFailure` at MAX_RETRY_ATTEMPTS=3 ⇒ OPEN) — the 16 sessions
        // of 27/10 are exactly that regime. A fence blocks nothing downstream: the
        // windows already written are kept and the retry resumes after them.
        const watchdogFenced = error instanceof GenericError
            && error.details?.watchdogAbort === true
            // #4352 g5 follow-up (ai-01 queue 20261028f): …UNLESS the embedding transport
            // was already failing when the fence fired. A backend that hangs past the
            // inactivity budget is the failure mode the breaker exists for — the fence is
            // then a symptom of the sick backend, not an independent scheduling decision,
            // and must still debit it. Without this arm the hung-backend case NEVER opened
            // the breaker (the fence error carries no `missingVectors`/`transport`), so
            // every task on the seat kept paying the full 180 s budget against it.
            && !embedFailures.transport;
        const contentOnlyIncomplete = error instanceof GenericError
            && error.details?.missingVectors !== undefined && error.details?.transport === false;
        if (!contentOnlyIncomplete && !watchdogFenced) {
            recordFailure();
        }

        // Re-throw as GenericError if not already a typed error
        if (error instanceof GenericError) {
            throw error;
        }
        throw new GenericError(
            `Indexation failed for task ${taskId}: ${error instanceof Error ? error.message : String(error)}`,
            GenericErrorCode.NETWORK_ERROR,
            { taskId, originalError: error instanceof Error ? error.message : String(error), service: 'VectorIndexer.indexTask' },
            error instanceof Error ? error : undefined
        );
    }
}

/**
 * FIX ARCHITECTURAL: Met à jour le timestamp d'indexation dans le squelette
 * Cette responsabilité devrait être ICI, pas dans index.ts
 */
export async function updateSkeletonIndexTimestamp(taskId: string, storageLocation: string): Promise<void> {
    try {
        const skeletonPath = path.join(storageLocation, '.skeletons', `${taskId}.json`);

        // Lire le squelette existant
        const skeletonContent = await fs.readFile(skeletonPath, 'utf8');
        const skeleton = JSON.parse(skeletonContent);

        // Mettre à jour le timestamp
        skeleton.metadata = skeleton.metadata || {};
        skeleton.metadata.qdrantIndexedAt = new Date().toISOString();

        // Sauvegarder le squelette mis à jour
        await fs.writeFile(skeletonPath, JSON.stringify(skeleton, null, 2), 'utf8');

        console.log(`✅ Squelette ${taskId} mis à jour avec timestamp d'indexation`);
    } catch (error) {
        console.warn(`⚠️ Impossible de mettre à jour le squelette ${taskId}:`, error);
        // Ne pas throw - l'indexation a réussi même si la mise à jour du squelette échoue
    }
}

/**
 * Fleet-safety floor for {@link resetCollection}: it refuses to wipe a collection
 * holding more than this many points unless `force=true` is passed. Prevents accidental
 * production wipes. Recidivist P1 (2026-07-13 & 2026-07-18): a reset dropped
 * `roo_tasks_semantic_index` from ~1.32M to ~13k points. The `confirm` flag on the reset
 * tool was too weak a gate — it has no idea how many points are at stake. This mirrors the
 * FLEET_SAFETY floor already used for orphan cleanup.
 */
export const RESET_SAFETY_FLOOR = 10_000;

/**
 * Réinitialise complètement la collection Qdrant.
 *
 * @param options.force - Required to wipe a *populated* collection (more than
 *   {@link RESET_SAFETY_FLOOR} points) AND to override a refusal when the point count cannot
 *   be determined. Routine callers must NOT pass `force`: a large populated collection — or
 *   any indeterminate count (transient Qdrant error) — then triggers an explicit refusal
 *   instead of a silent multi-million point drop. The guard fails OPEN only when the
 *   collection is positively confirmed ABSENT (404 / not-found). Callers that legitimately
 *   need a full wipe (e.g. embedding-dimension change) must opt in with `force: true`.
 */
export async function resetCollection(options?: { force?: boolean }): Promise<void> {
    invalidateCollectionSetup();
    try {
        const qdrant = getQdrantClient();

        // Fleet-safety guard (recidivist P1 2026-07-13 & 2026-07-18): refuse to wipe a
        // populated production collection unless the caller explicitly acknowledges via
        // force=true. Fail-CLOSED on count errors: only treat the collection as safe to
        // wipe when it is POSITIVELY confirmed absent (not-found). Any other count()
        // failure (transient timeout / rate-limit / connection reset) on a possibly-
        // populated production collection MUST refuse — otherwise a transient blip lands
        // in the catch, sets count to 0, passes the floor check, and silently wipes
        // ~1.3M points (the exact silent-wipe path this guard exists to prevent).
        if (!options?.force) {
            let currentCount = 0;
            try {
                const existing = await qdrant.count(COLLECTION_NAME, { exact: true });
                currentCount = existing?.count ?? 0;
            } catch (countError: any) {
                // Qdrant surfaces a missing collection as a 404. The REST client either
                // re-throws an ApiError (`.status === 404`) or wraps it in a
                // QdrantClientUnexpectedResponseError whose message embeds
                // "Unexpected Response: 404 (Not Found)". Match both shapes; anything else
                // is an indeterminate error on a possibly-populated collection → REFUSE.
                const status = countError?.status ?? countError?.response?.status;
                const message = String(countError?.message ?? countError ?? '');
                const isNotFound =
                    status === 404 ||
                    /\b404\b/.test(message) ||
                    /not.?found|doesn'?t exist|does not exist|no such/i.test(message);
                if (isNotFound) {
                    // Collection genuinely absent → nothing to protect; let the subsequent
                    // deleteCollection no-op and recreation proceed.
                    currentCount = 0;
                } else {
                    throw new GenericError(
                        `resetCollection refused: unable to determine point count for ${COLLECTION_NAME} ` +
                        `(possible transient Qdrant error: ${message}). Refusing to wipe a possibly-populated ` +
                        `collection on an indeterminate count. Pass force=true to override.`,
                        GenericErrorCode.INVALID_ARGUMENT,
                        { collection: COLLECTION_NAME, countError: message, service: 'VectorIndexer.resetCollection' }
                    );
                }
            }
            if (currentCount > RESET_SAFETY_FLOOR) {
                throw new GenericError(
                    `resetCollection refused: ${COLLECTION_NAME} holds ${currentCount} points ` +
                    `(> safety floor ${RESET_SAFETY_FLOOR}). Pass force=true to confirm an intentional full wipe.`,
                    GenericErrorCode.INVALID_ARGUMENT,
                    { collection: COLLECTION_NAME, currentCount, floor: RESET_SAFETY_FLOOR, service: 'VectorIndexer.resetCollection' }
                );
            }
        }

        try {
            await qdrant.deleteCollection(COLLECTION_NAME);
            console.log(`Collection ${COLLECTION_NAME} supprimée`);
        } catch (error) {
            console.log(`Collection ${COLLECTION_NAME} n'existait pas, continuer...`);
        }

        const vectorSize = getEmbeddingDimensions();
        await qdrant.createCollection(COLLECTION_NAME, {
            vectors: {
                size: vectorSize,
                distance: 'Cosine',
            },
            hnsw_config: {
                max_indexing_threads: 2
            }
        });

        console.log(`Collection ${COLLECTION_NAME} recréée avec succès (size=${vectorSize})`);

        // #2712: A freshly recreated collection starts with zero payload indexes. Recreate
        // every filtered-field index so a reset never reintroduces the github-2699 doom-loop
        // (gap #2700 — resetCollection previously created none). Build is instant on 0 points.
        await ensureFilteredPayloadIndexes();

        // #4861: the collection was wiped — the local hash ledgers record points
        // that no longer exist. Clear them so B2 re-scrolls everything instead of
        // trusting a stale "already written" set.
        await clearIndexedHashLedgers();
    } catch (error) {
        console.error('Erreur lors de la réinitialisation de la collection Qdrant:', error);
        throw error;
    }
}

/**
 * #4928: two values no point carries. The per-host count asks for them first: with
 * a payload index the engine answers 0, without one it answers its "unknown"
 * estimate, which is the same number for every value. Two and not one: a non-zero
 * first answer is either that estimate or the exact count of a point that happens
 * to carry the first value, and only a second absent value tells them apart.
 */
const HOST_OS_INDEX_PROBES = ['__rsm_probe_no_such_value__', '__rsm_probe_no_such_value_either__'] as const;

/**
 * Compte les points dans Qdrant pour un host_os spécifique.
 *
 * `null` = aucun nombre par hôte pour cette collection : le champ `host_os` n'a pas
 * d'index de payload, ou la lecture n'a pas abouti. L'appelant ne compare pas alors.
 */
export async function countPointsByHostOs(hostOs: string): Promise<number | null> {
    try {
        const qdrant = getQdrantClient();

        // #4928: without a payload index on `host_os` the engine cannot estimate per
        // host: it answers "unknown" — half the collection — for ANY value. Measured
        // 29/11 on roo_tasks_semantic_index: a probe value and the seat's real host
        // both answered 9,322,530 of 18,645,247, and the same probe on the indexed
        // `workspace_name` answered 0. An absent value answered 0 means the field is
        // indexed and the number asked below is the host's. Answered non-zero, it is
        // either that estimate or one point too many carrying the probe value: the
        // second value settles it, and non-zero twice means there is no per-host
        // number here. The collection schema is not read instead: `getCollection()`
        // runs an exhaustive point count (diagnose-index.tool.ts).
        let indexed = false;
        for (const probeValue of HOST_OS_INDEX_PROBES) {
            const probe = await qdrant.count(COLLECTION_NAME, {
                filter: {
                    must: [
                        {
                            key: 'host_os',
                            match: {
                                value: probeValue
                            }
                        }
                    ]
                },
                exact: false
            });
            networkMetrics.qdrantCalls++;
            networkMetrics.bytesTransferred += 1024;
            if (probe.count === 0) {
                indexed = true;
                break;
            }
        }
        if (!indexed) {
            return null;
        }

        const result = await retryWithBackoff(async () => {
            const qdrant = getQdrantClient();
            return await qdrant.count(COLLECTION_NAME, {
                filter: {
                    must: [
                        {
                            key: 'host_os',
                            match: {
                                value: hostOs
                            }
                        }
                    ]
                },
                // #4928: on ai-01 the collection holds 16.3M points and this count runs
                // once per RSM process start (26 live hosts per seat): an exact per-host
                // count is a full filtered scan that the caller abandons at 10s (#1199)
                // while the engine keeps scanning to its own 60s timer — the abandoned
                // count then opens a 12-15 min read-path block (32 of 49 blocks measured
                // on ai-01). The result only feeds verifyQdrantConsistency's log, compared
                // against a 25% tolerance, so a cheap cardinality estimate costs log
                // precision, not correctness. The estimate is only a per-host count
                // while `host_os` carries a payload index; without one the engine
                // answers "unknown" = half the segment (measured on ai-01, 28/11:
                // 8,964,150 for any host). Kept exact: the wipe guard (resetCollection)
                // and the cleanup dry run.
                exact: false
            });
        }, `Qdrant count pour host_os=${hostOs}`);

        networkMetrics.qdrantCalls++;
        networkMetrics.bytesTransferred += 1024;
        return result.count;
    } catch (error) {
        console.error(`Could not count points for host_os=${hostOs}:`, error);
        return null; // #4928: une lecture en échec n'est pas un compte de zéro
    }
}

/**
 * Insère des points avec batching intelligent et monitoring
 * @param points - Points à insérer
 * @param options - Options d'insertion
 */
export async function upsertPointsBatch(
    points: Array<{ id: string; vector: number[]; payload: any }>,
    options?: {
        batchSize?: number;
        waitOnLast?: boolean;
        maxRetries?: number;
    }
): Promise<void> {
    const batchSize = options?.batchSize || 100;
    const waitOnLast = options?.waitOnLast ?? true;
    const maxRetries = options?.maxRetries || 3;

    const totalBatches = Math.ceil(points.length / batchSize);

    for (let i = 0; i < points.length; i += batchSize) {
        const batch = points.slice(i, i + batchSize);
        const batchNumber = Math.floor(i / batchSize) + 1;
        const isLastBatch = i + batchSize >= points.length;

        // wait=true seulement sur le dernier batch pour garantir indexation
        const shouldWait = isLastBatch && waitOnLast;

        let retryCount = 0;
        let success = false;

        while (!success && retryCount < maxRetries) {
            try {
                // Valider tous les vecteurs avant l'upsert
                batch.forEach((point, idx) => {
                    try {
                        validateVectorGlobal(point.vector as number[]);
                    } catch (error: any) {
                        console.error(`❌ Validation échouée pour point ${idx} dans batch ${batchNumber}:`, error.message);
                        throw error;
                    }
                });

                /**
                 * ✅ CORRECTION P0 (2025-10-15) - Rate Limiter Qdrant
                 * Wrapper avec rate limiter pour éviter surcharge (max 10 req/s)
                 */
                await qdrantRateLimiter.execute(async () => {
                    return await getQdrantClient().upsert(COLLECTION_NAME, {
                        points: batch,
                        wait: shouldWait
                    });
                });

                success = true;
                console.log(`✓ Batch ${batchNumber}/${totalBatches} inséré (${batch.length} points, wait=${shouldWait})`);

                networkMetrics.qdrantCalls++;
                networkMetrics.bytesTransferred += batch.length * getEmbeddingDimensions() * 4;

            } catch (error: any) {
                // Ne pas retry sur HTTP 400 (erreur client)
                if (error.response?.status === 400 || error.status === 400) {
                    console.error(`✗ HTTP 400 sur batch ${batchNumber} - Abandon:`, error.response?.data || error.message);
                    throw error; // Propagate l'erreur
                }

                // Retry sur autres erreurs (timeout, 500, etc.)
                retryCount++;
                if (retryCount < maxRetries) {
                    const backoff = Math.min(1000 * Math.pow(2, retryCount), 10000);
                    console.warn(`⚠ Erreur batch ${batchNumber}, retry ${retryCount}/${maxRetries} dans ${backoff}ms`);
                    await new Promise(resolve => setTimeout(resolve, backoff));
                } else {
                    console.error(`✗ Échec batch ${batchNumber} après ${maxRetries} tentatives:`, error.message);
                    throw error;
                }
            }
        }

        // Pause entre batches pour éviter surcharge (sauf dernier)
        if (!isLastBatch) {
            await new Promise(resolve => setTimeout(resolve, 100));
        }
    }
}

/**
 * Supprime les vecteurs plus anciens qu'un âge donné (#1658)
 * Utilise le champ `timestamp` du payload pour filtrer par âge.
 * @param maxAgeDays Âge maximum en jours (défaut: 90)
 * @param dryRun Mode simulation — compte sans supprimer
 * @param workspaceFilter Filtre optionnel par workspace_name
 */
export async function cleanupOldVectors(
    maxAgeDays: number = 90,
    dryRun: boolean = false,
    workspaceFilter?: string
): Promise<{ deletedCount: number; cutoffDate: string; workspaceFilter?: string }> {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - maxAgeDays);
    const cutoffIso = cutoffDate.toISOString();

    const mustConditions: Array<{ key: string; match: { value: string } } | { key: string; range: { lt: string } }> = [
        {
            key: 'timestamp',
            range: { lt: cutoffIso }
        }
    ];

    if (workspaceFilter) {
        mustConditions.push({
            key: 'workspace_name',
            match: { value: workspaceFilter }
        });
    }

    const filter = { must: mustConditions };

    // #4928: on the live path this number is only a progress denominator, so it
    // asks for a cardinality ESTIMATE (exact: false) — an exact count traverses
    // every segment and was the first defective request in 32 of 49 read-path
    // blocks on ai-01. The estimate never gates the deletion: the scroll loop
    // decides what exists. A dry run answers "how many would be deleted", so it
    // keeps the exact count.
    const countResult = await retryWithBackoff(async () => {
        const qdrant = getQdrantClient();
        return await qdrant.count(COLLECTION_NAME, {
            filter,
            exact: dryRun
        });
    }, `Qdrant cleanup count (age>${maxAgeDays}d)`);

    const candidateCount = countResult.count;
    networkMetrics.qdrantCalls++;

    if (dryRun) {
        console.log(`[DRY RUN] ${candidateCount} vecteurs seraient supprimés (antérieurs à ${cutoffIso}${workspaceFilter ? `, workspace=${workspaceFilter}` : ''})`);
        return { deletedCount: candidateCount, cutoffDate: cutoffIso, workspaceFilter };
    }

    // Delete in batches using scroll + delete pattern to avoid timeout on large sets
    const BATCH_SIZE = 1000;
    let totalDeleted = 0;
    let hasMore = true;

    while (hasMore) {
        await qdrantRateLimiter.execute(async () => {
            // Scroll to get a batch of point IDs matching the filter
            const scrolled = await retryWithBackoff(async () => {
                const qdrant = getQdrantClient();
                try {
                    return await qdrant.scroll(COLLECTION_NAME, {
                        filter,
                        limit: BATCH_SIZE,
                        with_payload: false,
                        with_vector: false
                    });
                } catch (error) {
                    invalidateCollectionSetupOnNotFound(error);
                    throw error;
                }
            }, `Qdrant cleanup scroll (batch at ${totalDeleted})`);

            networkMetrics.qdrantCalls++;

            if (!scrolled.points || scrolled.points.length === 0) {
                hasMore = false;
                return;
            }

            const idsToDelete = scrolled.points.map((p: any) => p.id);

            // Delete this batch
            await retryWithBackoff(async () => {
                const qdrant = getQdrantClient();
                await qdrant.delete(COLLECTION_NAME, {
                    points: idsToDelete,
                    wait: true
                });
            }, `Qdrant cleanup delete batch (${idsToDelete.length} points)`);

            networkMetrics.qdrantCalls++;
            totalDeleted += idsToDelete.length;

            console.log(`✓ Cleanup batch: ${idsToDelete.length} vecteurs supprimés (total: ${totalDeleted}/~${candidateCount} estimés)`);

            if (!scrolled.next_page_offset) {
                hasMore = false;
            }
        });
    }

    console.log(`✅ Cleanup terminé: ${totalDeleted} vecteurs supprimés (antérieurs à ${cutoffIso}${workspaceFilter ? `, workspace=${workspaceFilter}` : ''})`);
    // #4861: points were removed — the local hash ledgers no longer describe
    // the collection. Clear them (cheap) so B2 never skips a hash whose point
    // was just deleted. Chosen granularity: whole directory — the age filter
    // can match any task.
    if (totalDeleted > 0) {
        await clearIndexedHashLedgers();
    }
    return { deletedCount: totalDeleted, cutoffDate: cutoffIso, workspaceFilter };
}