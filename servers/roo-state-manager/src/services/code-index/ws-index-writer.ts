/**
 * #4736 P3 — the guarded incremental writer for the shared `ws-*` collection.
 *
 * RSM becomes the writer of the collections Zoo Code left behind (user decision
 * 14/11/2026). P1 (collection-naming.ts) pinned the naming/resolution contract,
 * P2 (zoo-parity.ts) ported the id-minting formulas and proved them by
 * measurement (5 files, 100% id/payload parity; re-upsert of 117 points left
 * points_count at DELTA 0). This module is the writer those two phases arm —
 * with the guards the issue demands:
 *
 *  - ONE WRITER PER COLLECTION, enforced by a sentinel point (`machine:workspace`
 *    lane identity, same key as the issue-claim registry). A second lane is
 *    refused; only an explicit `takeover` gets past, and the previous owner is
 *    recorded.
 *  - NEVER RECONFIGURE; CREATE ONLY ON EXPLICIT BOOTSTRAP. The writer writes into
 *    the collection `codebase_search` resolves for the workspace (probe reuse —
 *    risk 1) and never changes a served collection's config (risk 2). A workspace
 *    with no served collection is refused unless `bootstrap: true` is set: #5197
 *    then creates only its missing PRIMARY hash, after checking every existing
 *    sibling variant for a foreign writer; a PRIMARY that exists and is proven
 *    empty is filled, its config untouched (roo-extensions#6127). The two payload indexes of #4938 remain
 *    additive metadata, never a config change.
 *  - ID PARITY GATED ON EVIDENCE. Zoo's segmentHash embeds the ABSOLUTE writer
 *    path (`d:\dev\roo-extensions\docs\a.md`), not the relative one — so the
 *    prefix is a property of the corpus, and a run with the wrong prefix would
 *    mint twin ids for identical content. Before anything else the run
 *    recomputes sampled stored points' segmentHash under the given prefix and
 *    REFUSES unless at least one verifies (the P2 replay is the reference).
 *  - A CACHE HIT IS VALID ONLY WHILE THE CONTENT EXISTS (#4938). The cache
 *    point carries the fileHash; the hash alone says the file did not change,
 *    never that its blocks are still in the collection. Measured: 269 of 989
 *    files cached at their current hash while owning zero points (coverage
 *    0.728). Every hit is therefore verified by a per-file NON-EXACT count of
 *    its content points (`exact: false` — an exact count timed out at 60 s on
 *    a 16.3 M-point collection, #4928), batched, fail-closed. A hit with no
 *    content is replanned and journaled as `cache_hit_without_content`.
 *    `WS_WRITER_CACHE_CONTENT_CHECK=0` restores the unchecked skip.
 *  - THE COUNT IS WORTH NOTHING WITHOUT A PAYLOAD INDEX (#4938, coordinator
 *    decision of 27/11). With no index on `filePath`, Qdrant's non-exact count
 *    answers the same estimate for EVERY path (measured on the served
 *    collection: 169 003 for each of them), so the check above could never
 *    answer 0 and the 268 orphaned files were never replanned. A write pass
 *    that is about to issue the counts therefore ensures two `keyword` payload
 *    indexes once — `filePath` and `type` — the module's single, ADDITIVE
 *    schema gesture (nothing about vectors, quantization or the collection
 *    itself is touched). An index already shown by the collection info is not
 *    re-created. A dry run creates nothing and trusts the counts only when the
 *    info read at resolution already shows both indexes. Whenever they cannot
 *    be ensured, the pass journals `cache_check_unindexed`, issues no count and
 *    replans every hit — fail-closed, never a blind skip.
 *  - WRITE FIRST, COLLECT AFTER — BY ID. The corpus holds ≥2 generations of
 *    blocks for some files (P2 finding): Zoo never garbage-collected re-chunked
 *    files (#2609/#2554). A changed file's old points are collected AFTER its
 *    new blocks landed, by id set difference, never by filePath: an id shared
 *    by both generations is not stale, and deleting it would destroy the block
 *    just written. A file whose batch failed keeps its previous points — it is
 *    never emptied, and never cached.
 *  - DRY RUN IS THE DEFAULT, at the service boundary and the tool boundary
 *    alike: the only way to write is an explicit `dryRun: false`.
 *
 * Scope is markdown (.md/.markdown, the population P2 proved byte-exact) PLUS,
 * since #4819 (5b), Zoo's code population: every extension Zoo's scanner
 * indexed — tree-sitter grammars for the languages with a case in its language
 * switch, whole lines for .vb/.scala/.swift — cut by zoo-code-parser.ts so that
 * every non-blank line is in one block (roo-extensions#6082), and since #6085 the
 * cells of Jupyter notebooks, without their outputs (notebook-cells.ts).
 * `WS_WRITER_CODE_INDEXING=0` returns the population to markdown-only; the switch
 * is active by default (fleet rule).
 * Files Zoo never indexed (hidden-dir markdown, .txt…) are still skipped, not
 * adopted — writing them would add content Zoo never indexed to a served
 * collection. Incrementality rides on per-file RSM cache points (type
 * 'metadata', excluded from every search path): `fileHash` → skip. Zoo's own
 * payload carries no fileHash, so the first run replans every file; a block
 * already stored under the same id with the same content is kept as it is,
 * neither embedded nor written again (#5671, `chunks_reused`). The cache point
 * also names the chunker that cut the file: a file cut by another one is cut
 * again, after the files whose content changed (roo-extensions#6082).
 */
import { createHash } from 'crypto';
import { existsSync, readFileSync, statSync } from 'fs';
import { extname, join } from 'path';
import { v5 as uuidv5 } from 'uuid';
import {
	parseZooMarkdownContent,
	toZooPointPayload,
	zooPointId,
	ZOO_CODE_BLOCK_NAMESPACE,
	type ZooCodeBlock,
} from './zoo-parity.js';
import { classifyZooPath } from './zoo-eligibility.js';
import { listWsWriterPopulationPaths } from './git-visible.js';
import {
	isOrphanGcEnabled,
	orphanGcMaxFiles,
	orphanGcMaxShare,
	planOrphanContentPurge,
	type OrphanGcPlan,
} from './orphan-gc.js';
import { getWorkspaceCollectionName, parseVectorsConfig, probeWorkspaceCollections, readPayloadIndexFields, WS_WRITER_SENTINEL_ID } from './collection-naming.js';
import {
	isWsWriterCodeIndexingEnabled,
	parseZooCodeContent,
	routeZooFileExtension,
} from './zoo-code-parser.js';
import { CODE_CHUNKER, NOTEBOOK_CHUNKER } from './cover-chunker.js';
import { parseNotebookContent } from './notebook-cells.js';
import type { QdrantLike } from './supplement-index.js';
import { HostCannotWriteError } from './host-cannot-write-error.js';

/**
 * The file types this writer manages — exactly the population P2 proved at
 * parity. Kept exported for callers that only ever want the markdown subset;
 * the population gate itself routes every Zoo-scanner extension (#4819).
 */
export const WS_WRITER_MARKDOWN_EXTENSIONS: ReadonlySet<string> = new Set(['.md', '.markdown']);

/** Zoo's own scanner cap; the writer keeps it so the corpus stays comparable. */
export const MAX_WS_WRITER_FILE_BYTES = 1024 * 1024;

/**
 * A notebook weighs by its outputs, which are not indexed: 117 of the 3,333 of CoursIA
 * are over Zoo's cap, the largest 33 MB (01/01).
 */
export const MAX_WS_WRITER_NOTEBOOK_BYTES = 64 * 1024 * 1024;

/**
 * The ws-writer sentinel's fixed point id. Since #4863 the definition lives in
 * collection-naming.ts (the shared reader+writer contract — the reader probes
 * the sentinel as its freshness signal); this re-export keeps existing imports
 * resolving so there is exactly ONE definition, not two.
 */
export { WS_WRITER_SENTINEL_ID } from './collection-naming.js';

/** Deterministic id of a file's hash-cache point (RSM bookkeeping, type metadata). */
export function wsWriterCachePointId(relativePath: string): string {
	return uuidv5(`__rsm_ws_writer_cache__\u0000${relativePath}`, ZOO_CODE_BLOCK_NAMESPACE);
}

// ── Cache-content check (#4938) ───────────────────────────────────────────────

/**
 * Kill-switch of the cache-content check. `'0'` restores the pre-#4938 blind
 * skip: a cache entry whose `fileHash` matches is trusted without asking the
 * collection whether the file still owns content points. Any other value (or
 * absent) keeps the check on — the default, because the hole it closes was
 * measured at 269 empty files out of 989 (coverage 0.728).
 */
export const WS_WRITER_CACHE_CONTENT_CHECK_ENV = 'WS_WRITER_CACHE_CONTENT_CHECK';

/** Whether a cache hit must be verified against actual content points. */
export function isWsWriterCacheContentCheckEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[WS_WRITER_CACHE_CONTENT_CHECK_ENV] !== '0';
}

/**
 * How many per-file content counts one batch carries. The counts of a batch
 * travel together (bounded concurrency), never the whole corpus at once: each
 * one is an estimate pass over the shared `ws-*` collection, and this seat is
 * one of several readers.
 */
export const CACHE_CONTENT_CHECK_BATCH = 8;

/**
 * #4938 follow-up (po-2026:Embeddings ask, 15/12): Node's `fetch` reports only
 * `TypeError: fetch failed` and keeps the transport reason under `cause`
 * (ECONNRESET, UND_ERR_SOCKET, ETIMEDOUT, an AggregateError for multi-address
 * hosts). A refusal that quotes `error.message` alone names nothing actionable.
 * This renders the message, the `code` when present, and the cause chain
 * (bounded to 4 levels; an AggregateError's members are listed too).
 */
export function describeErrorWithCause(error: unknown, depth = 0): string {
	if (!(error instanceof Error)) return String(error);
	const code = (error as { code?: unknown }).code;
	let text = typeof code === 'string' && code ? `${error.message} [${code}]` : error.message;
	if (depth < 4) {
		const cause = (error as { cause?: unknown }).cause;
		if (cause !== undefined && cause !== null && cause !== error) {
			text += ` — cause: ${describeErrorWithCause(cause, depth + 1)}`;
		}
		const nested = (error as { errors?: unknown }).errors;
		if (Array.isArray(nested) && nested.length > 0) {
			text += ` — errors: ${nested.map((e) => describeErrorWithCause(e, depth + 1)).join('; ')}`;
		}
	}
	return text;
}

/**
 * One retry, and only for a `fetch failed` transport error. Measured on
 * po-2026 (15/12): the cache-content count failed on the tool's host while 192
 * identical probes from the same seat all answered (median 8 ms, max 88 ms) —
 * a kept-alive connection cut by the far end fails once and answers on the
 * next attempt. Every error that is NOT a `fetch failed` wrapper — a
 * Qdrant-side `Request Timeout`, a 4xx, a malformed answer — is NOT retried:
 * the refusal is meant to surface it. `TypeError: fetch failed` is undici's
 * transport wrapper whatever its cause, so a connect timeout
 * (`UND_ERR_CONNECT_TIMEOUT`) gets the same single retry: at most one extra
 * request, 250 ms later.
 *
 * roo-extensions#5443 (ai-01, 17/12): the stale-purge read of step 9 shares the
 * single retry — it is the first Qdrant request after the synchronous parse phase.
 */
export const CACHE_CONTENT_CHECK_FETCH_RETRIES = 1;

/** Delay before the single fetch-failed retry — enough for a dead socket to be dropped. */
export const CACHE_CONTENT_CHECK_FETCH_RETRY_DELAY_MS = 250;

/** Whether the failure is Node fetch's generic transport error (message, or a cause). */
export function isFetchFailedError(error: unknown, depth = 0): boolean {
	if (!(error instanceof Error)) return /fetch failed/i.test(String(error));
	if (/fetch failed/i.test(error.message)) return true;
	if (depth >= 2) return false;
	const cause = (error as { cause?: unknown }).cause;
	return cause !== undefined && cause !== null && cause !== error ? isFetchFailedError(cause, depth + 1) : false;
}

/**
 * #4938 (coordinator decision of 27/11, option (a) — index in code) — the two
 * payload indexes the cache-content count needs. Without an index on
 * `filePath`, the non-exact `count` answers the collection's own estimate for
 * every value (measured: the same 169 003 for each path), so the check can
 * never answer 0; `type` carries the `must_not type=metadata` clause of the
 * same filter. `keyword`: the filtered values are exact-match strings.
 */
export const CACHE_CONTENT_CHECK_INDEXES: ReadonlyArray<{ field: 'filePath' | 'type'; schema: 'keyword' }> = [
	{ field: 'filePath', schema: 'keyword' },
	{ field: 'type', schema: 'keyword' },
];

/** Outcome of ensuring the two indexes on a collection. */
export interface CacheCheckIndexSetup {
	/** Both indexes are in place after the call (created now, or already there). */
	ensured: boolean;
	/** Fields that could be neither created nor confirmed — counts stay untrusted. */
	fields_failed: string[];
	/** Fields whose creation call was actually issued. */
	fields_called: string[];
}

/**
 * Whether a collection info already shows both indexes **as `keyword`** — the
 * schema an exact-match `count` needs. A field indexed as `text` (or
 * `integer`, or `bool`) answers estimates like an unindexed field, so its
 * presence alone is not the index this guard exists for (review Hermes,
 * ms#2004). `indexes` = readPayloadIndexFields.
 */
export function hasCacheCheckPayloadIndexes(indexes: Record<string, string> | null): boolean {
	return indexes !== null && CACHE_CONTENT_CHECK_INDEXES.every((ix) => indexes[ix.field] === ix.schema);
}

/**
 * Create the indexes the cache-content count depends on, for the fields the
 * caller's read did NOT already confirm as `keyword` (`before` = that read;
 * null = unknown, every field is asked). Idempotent by construction: a
 * collection info that already shows both is never asked again, and a server
 * that answers "already exists" for a field is a success — unless the read
 * showed that field carrying ANOTHER type, in which case "already exists"
 * describes the wrong index and leaves the field unconfirmed (review Hermes,
 * ms#2004).
 *
 * `wait: true` is a deliberate difference from the task indexer's payload
 * indexes (VectorIndexer.ts uses `wait: false`): there an index only makes
 * reads faster, here the count is meaningless until the index is BUILT — a
 * pass that did not wait would trust exactly the estimate it is guarding
 * against. The build runs once per collection (~169 k points here) and is a
 * no-op on every later pass.
 *
 * Never throws: a failed field is reported and the caller fails closed.
 */
export async function ensureCacheCheckPayloadIndexes(
	client: QdrantLike,
	collection: string,
	before: Record<string, string> | null = null,
): Promise<CacheCheckIndexSetup> {
	const setup: CacheCheckIndexSetup = { ensured: false, fields_failed: [], fields_called: [] };
	for (const { field, schema } of CACHE_CONTENT_CHECK_INDEXES) {
		// An index the read already confirms is not asked for again: creation is
		// a write gesture on a shared collection.
		if (before !== null && before[field] === schema) continue;
		if (typeof client.createPayloadIndex !== 'function') {
			setup.fields_failed.push(field);
			continue;
		}
		setup.fields_called.push(field);
		// "Already exists" can only be trusted when the read did not show another type.
		const conflicting = before !== null && before[field] !== undefined && before[field] !== schema;
		try {
			await client.createPayloadIndex(collection, { field_name: field, field_schema: schema, wait: true });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (conflicting || !/already exists/i.test(message)) setup.fields_failed.push(field);
		}
	}
	setup.ensured = setup.fields_failed.length === 0;
	return setup;
}

/**
 * The absolute path Zoo's hash formula embeds: historical writer prefix + the
 * workspace-relative path with NATIVE separators. Always `\\`-joined: this
 * corpus was written by a Windows Zoo, and the prefix validation below refuses
 * a prefix that does not reproduce stored hashes, so a wrong separator
 * convention cannot write silently.
 */
export function joinZooWriterPath(prefix: string, relativeNativePath: string): string {
	// Normalize the prefix to backslashes FIRST: the historical hashes embed
	// `d:\dev\...`, and a forward-slash variant of the same path must join to
	// the exact same hashed string, not a mixed-separator hybrid.
	const normalized = prefix.replace(/\//g, '\\');
	const trimmed = normalized.replace(/[\\/]+$/, '');
	return `${trimmed}\\${relativeNativePath}`;
}

/** git-style forward-slash relative path → the native-separator form Zoo payloads carry. */
export function toNativeRel(relativePath: string): string {
	return relativePath.replace(/\//g, '\\');
}

/** What the cache point of a file says cut it, or null for markdown. */
function chunkerOf(relPath: string): string | null {
	const route = routeZooFileExtension(extname(relPath).toLowerCase());
	return route === 'markdown' ? null : route === 'notebook' ? NOTEBOOK_CHUNKER : CODE_CHUNKER;
}

/** sha256 of the raw file content — Zoo's own `fileHash` convention. */
function fileHashOf(content: string): string {
	return createHash('sha256').update(content).digest('hex');
}

// ── Prefix validation (the id-parity gate) ────────────────────────────────────

/**
 * Name comparison only — no store read (#5637). `ws-` + sha256(prefix)[0:16] is
 * the raw-fsPath naming contract of `getWorkspaceCollectionName`; matching it
 * says the prefix spells the workspace path that NAMED the collection (the
 * writer can check this alone), never who wrote the points — a different
 * spelling of the same path may still be the true writer prefix, and only the
 * sampled segmentHash replay decides acceptance.
 */
function prefixNameCheck(
	collection: string,
	prefix: string,
): { expected: string; matches: boolean } {
	const expected = getWorkspaceCollectionName(prefix);
	return { expected, matches: expected === collection };
}

export interface PrefixValidation {
	/** Stored points whose segmentHash recomputed exactly under this prefix. */
	verified: number;
	/** Points actually sampled (payload-complete, non-metadata). */
	sampled: number;
	/** One verifying point, for the report — proof, not just a count. */
	verified_sample?: { filePath: string; segmentHash: string };
	/**
	 * Set when the collection could not be READ at all. A failed read is not an
	 * empty collection: `runWsIndexWriter` refuses on it. Only a collection that
	 * was really read and holds no verifiable point is "inconclusive" (#4736 P3
	 * review — a scroll timeout used to pass as inconclusive and the run wrote).
	 */
	read_error?: string;
}

/**
 * Recomputes sampled stored points' segmentHash under `prefix`.
 *
 * Only the 5-field block formula (`absPath-start-end-length-preview`) can be
 * recomputed from a payload — oversized-line SEGMENT blocks hash a start-char
 * index the payload does not carry, so they are skipped, not counted against
 * the prefix. One verifying point proves the prefix (a sha256 match is not an
 * accident); zero verifying points is a refusal, not a warning.
 */
export async function validateHashPathPrefix(
	client: QdrantLike,
	collection: string,
	prefix: string,
	options: { sampleSize?: number } = {},
): Promise<PrefixValidation> {
	if (typeof client.scroll !== 'function') return { verified: 0, sampled: 0 };
	const limit = Math.min(Math.max(options.sampleSize ?? 100, 1), 500);
	let res: any;
	try {
		res = await client.scroll(collection, {
			limit,
			with_payload: { include: ['filePath', 'segmentHash', 'codeChunk', 'startLine', 'endLine', 'type'] },
			with_vector: false,
		});
	} catch (error) {
		return { verified: 0, sampled: 0, read_error: describeErrorWithCause(error) };
	}
	const points = res?.points ?? res?.result?.points ?? [];
	const out: PrefixValidation = { verified: 0, sampled: 0 };
	for (const p of points) {
		const payload = p?.payload;
		if (!payload || payload.type === 'metadata') continue;
		if (typeof payload.filePath !== 'string' || typeof payload.segmentHash !== 'string'
			|| typeof payload.codeChunk !== 'string') continue;
		const startLine = Number(payload.startLine);
		const endLine = Number(payload.endLine);
		if (!Number.isInteger(startLine) || !Number.isInteger(endLine)) continue;
		out.sampled++;
		const abs = joinZooWriterPath(prefix, payload.filePath);
		const recomputed = createHash('sha256')
			.update(`${abs}-${startLine}-${endLine}-${payload.codeChunk.length}-${payload.codeChunk.slice(0, 100)}`)
			.digest('hex');
		if (recomputed === payload.segmentHash) {
			out.verified++;
			if (!out.verified_sample) {
				out.verified_sample = { filePath: payload.filePath, segmentHash: payload.segmentHash };
			}
		}
	}
	return out;
}

// ── Single-writer guard (sentinel in the served collection) ───────────────────

/** What the ws-writer sentinel records — mirrors the supplement's record shape. */
export interface WsWriterRecord {
	writer: string;
	since: string;
	collection: string;
	hashPathPrefix?: string;
	takenOverFrom?: string;
	embeddingModelId?: string;
	embeddingModelDimensions?: number;
	embeddingEndpoint?: string;
}

function parseWriterPayload(payload: any): WsWriterRecord | null {
	if (!payload || typeof payload.writer !== 'string') return null;
	return {
		writer: payload.writer,
		since: String(payload.since ?? ''),
		collection: String(payload.collection ?? ''),
		...(typeof payload.hashPathPrefix === 'string' ? { hashPathPrefix: payload.hashPathPrefix } : {}),
		...(typeof payload.takenOverFrom === 'string' ? { takenOverFrom: payload.takenOverFrom } : {}),
		...(typeof payload.embeddingModelId === 'string' ? { embeddingModelId: payload.embeddingModelId } : {}),
		...(typeof payload.embeddingModelDimensions === 'number' ? { embeddingModelDimensions: payload.embeddingModelDimensions } : {}),
		...(typeof payload.embeddingEndpoint === 'string' ? { embeddingEndpoint: payload.embeddingEndpoint } : {}),
	};
}

/**
 * Reads the ws-writer sentinel; null when the collection was read and holds
 * none. A READ ERROR throws — it is not "no writer": a foreign owner could be
 * hidden behind a timeout, and treating that as free would let the run proceed
 * (#4736 P3 review). The collection is resolved before this is called on the
 * write path, so an absent collection is a caller bug, not a normal state.
 */
export async function readWsWriterRecord(
	client: QdrantLike,
	collection: string,
): Promise<WsWriterRecord | null> {
	try {
		if (typeof client.retrieve === 'function') {
			const res: any = await client.retrieve(collection, {
				ids: [WS_WRITER_SENTINEL_ID],
				with_payload: true,
				with_vector: false,
			});
			return parseWriterPayload(responsePoints(res)[0]?.payload);
		}
		if (typeof client.scroll === 'function') {
			const res: any = await client.scroll(collection, {
				filter: { must: [{ has_id: [WS_WRITER_SENTINEL_ID] }] },
				limit: 1,
				with_payload: true,
				with_vector: false,
			});
			return parseWriterPayload(responsePoints(res)[0]?.payload);
		}
		return null;
	} catch (error) {
		throw new Error(
			`cannot read the ws-writer sentinel on ${collection} (${describeErrorWithCause(error)}) — a failed read is not ` +
			`"no writer": a foreign owner could be hidden behind it. Nothing was written.`,
			{ cause: error }
		);
	}
}

/**
 * Claims the writer sentinel. Compare-after-write like the supplement (Qdrant
 * has no conditional write): after upserting, the sentinel is read back and a
 * record no longer ours throws — a concurrent claim won, nothing else ran.
 */
export async function claimWsWriter(
	client: QdrantLike,
	collection: string,
	writer: string,
	options: {
		hashPathPrefix: string;
		takeover?: boolean;
		vector: number[];
		now?: string;
		embeddingModel?: { id: string | null; dimensions: number | null };
		embeddingEndpoint?: string | null;
	},
): Promise<{ claimed: boolean; previous: WsWriterRecord | null }> {
	const previous = await readWsWriterRecord(client, collection);
	const isOther = previous !== null && previous.writer !== writer;
	if (isOther && !options.takeover) {
		throw new Error(
			`collection ${collection} is written by ${previous?.writer} (since ${previous?.since}). ` +
			`One writer per ws- collection is enforced in code (#4736 P3): pass takeover: true only if this ` +
			`lane is meant to own it from now on.`
		);
	}
	if (typeof client.upsert !== 'function') throw new Error('qdrant client has no upsert');
	await client.upsert(collection, {
		wait: true,
		points: [{
			id: WS_WRITER_SENTINEL_ID,
			vector: options.vector,
			payload: {
				// type metadata = excluded from every search path, like Zoo's own marker.
				type: 'metadata',
				source: 'rsm-ws-writer-sentinel',
				writer,
				since: options.now ?? new Date().toISOString(),
				collection,
				hashPathPrefix: options.hashPathPrefix,
				...(isOther ? { takenOverFrom: previous?.writer } : {}),
				...(options.embeddingModel?.id ? { embeddingModelId: options.embeddingModel.id } : {}),
				...(options.embeddingModel?.dimensions ? { embeddingModelDimensions: options.embeddingModel.dimensions } : {}),
				...(options.embeddingEndpoint ? { embeddingEndpoint: options.embeddingEndpoint } : {}),
			},
		}],
	});
	const readBack = await readWsWriterRecord(client, collection);
	if (readBack && readBack.writer !== writer) {
		throw new Error(
			`writer guard: ${collection} is now owned by ${readBack.writer}, not ${writer} — a concurrent ` +
			`claim won the sentinel; no points were written by this call, but the sentinel itself may have ` +
			`been overwritten.`
		);
	}
	return { claimed: true, previous };
}

// ── The index run ─────────────────────────────────────────────────────────────

export interface WsIndexWriterDeps {
	client: QdrantLike;
	workspaceRoot: string;
	/** Lane identity, `machine:workspace` — the value recorded in the sentinel. */
	writer: string;
	/**
	 * The historical ABSOLUTE writer prefix Zoo's segmentHashes embed
	 * (`d:\dev\roo-extensions` on this corpus). REQUIRED and validated against
	 * stored points before anything else — see validateHashPathPrefix.
	 */
	hashPathPrefix: string;
	/** Default true: report what would happen, write nothing. */
	dryRun?: boolean;
	takeover?: boolean;
	/** #5197 — create the missing primary collection, or fill it when it exists with 0 points; never recreates one. */
	bootstrap?: boolean;
	/**
	 * Write into this collection instead of the probed resolution. The tool
	 * boundary does not set it; tests use it to pin a fake collection.
	 */
	collection?: string;
	/** Model id this run embeds with — recorded in the sentinel, compared on the next run. */
	embeddingModelId?: string | null;
	/** Host of the embedding endpoint — same model name elsewhere is another space. */
	embeddingEndpoint?: string | null;
	embed: (texts: string[]) => Promise<number[][]>;
	batchSize?: number;
	throttleMs?: number;
	maxFiles?: number;
	maxChunks?: number;
	/** Blocks of files only cut again that one pass may take (default WS_WRITER_RECUT_CHUNKS_PER_PASS). */
	maxRecutChunks?: number;
	/** Test seam: the production probe is read-only and shared with the reader. */
	probeCollections?: (client: QdrantLike, workspaceRoot: string) => Promise<import('./collection-naming.js').WorkspaceCollectionProbe>;
	/** Test seam: override the workspace file listing (forward-slash relative paths). */
	listFiles?: () => Promise<string[] | null>;
	now?: () => string;
	sleep?: (ms: number) => Promise<void>;
}

export interface WsIndexWriterReport {
	status: 'success' | 'partial' | 'failed' | 'dry_run';
	collection: string;
	/** #5197 — false on a dry run that plans to create the primary collection. */
	collection_exists: boolean;
	/** #5197 — true only when this run created the primary collection. */
	created_collection: boolean;
	resolved_by: 'explicit' | 'hash' | 'content-match';
	writer: string;
	dry_run: boolean;
	vector_config: { size: number; distance: string } | null;
	prefix_validation: PrefixValidation;
	writer_guard: { ok: boolean; previous_writer: string | null; took_over_from?: string };
	files_considered: number;
	files_skipped_unchanged: number;
	/**
	 * #4938 — cache hits whose `fileHash` matched but that owned NO content
	 * point in the collection. They were replanned and re-embedded by this run.
	 * The journal of the measured hole: > 0 after the first pass that carries
	 * the check, 0 once the corpus is repaired.
	 */
	cache_hit_without_content: number;
	/**
	 * #4938 — whether this pass's counts were backed by the two payload indexes
	 * (`filePath`, `type`): true when they were; false when the indexes could not
	 * be ensured (no count issued, hits replanned, see `cache_check_unindexed` in
	 * `warnings`); null when the check had nothing to decide (off, or no cache
	 * hit to verify).
	 */
	cache_check_indexed: boolean | null;
	files_to_index: number;
	/** Of those, the files nobody waits for: cut by another chunker (roo-extensions#6082), or a notebook never indexed (#6085). */
	files_to_recut: number;
	/** Files still to be cut again after this run. Not `truncated`: every changed file is served. */
	files_recut_left: number;
	files_indexed: number;
	/** Whether Zoo's code population was part of this run (#4819 switch, default on). */
	code_indexing_enabled: boolean;	files_failed: { path: string; error: string }[];
	files_removed: number;
	/**
	 * #5885 — content files the writer never indexed (no cache point), absent
	 * from the disk AND from the default branch. A dry run reports them as a
	 * forecast; a write pass purges them only with the kill-switch on.
	 * Absent when the run had nothing to scan (a collection it creates itself).
	 */
	orphan_files_detected?: number;
	/** #5885 — how many orphan files this run actually purged (0 in a dry run). */
	orphan_files_purged?: number;
	/** #5885 — a sample of the orphan paths: what the forecast is made of. */
	orphan_purge_sample?: string[];
	/** #5885 — `planned` / `refused` / `unavailable` (see orphan-gc.ts). */
	orphan_gc_status?: OrphanGcPlan['status'];
	points_deleted: number;
	points_written: number;
	chunks_embedded: number;
	/**
	 * #5671 — blocks already stored under the same id with the same content:
	 * neither embedded nor upserted. Always 0 in a dry run, which stops before
	 * the stored blocks are read: it is not a forecast.
	 */
	chunks_reused: number;
	batches: number;
	batches_failed: number;
	truncated: boolean;
	elapsed_ms: number;
	warnings: string[];
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * One event-loop turn between the synchronous parse phase (step 8b) and the
 * first Qdrant request that follows it (step 9). Measured on ai-01 (17/12,
 * roo-extensions#5443): Qdrant closes a kept-alive connection after ~5 s idle;
 * a parse phase longer than that holds the event loop past the close, the pooled
 * socket is reused before the close is processed, and the read dies on
 * `UND_ERR_SOCKET other side closed` — the `fetch failed` the ws-refresh loop
 * served 99 times in a row. The turn lets the close land before the reuse
 * (0/6 answered without it, 6/6 with it); a close landing during the turn is
 * covered by the single fetch-failed retry of the read.
 */
const yieldToEventLoop = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve));

/** The parse phase gives the event loop a turn when it has held it this long: the host also serves searches. */
const PARSE_TURN_MS = 50;

/**
 * roo-extensions#6082 — cutting a stored corpus again is a one-time job of hours
 * that nobody waits for, on the embedding service every search of the fleet uses
 * (a search gives up after 6 s). Measured 01/01: one writer at full pace brings
 * the embedding of a query from under 0.6 s to 0.7-1.7 s; three at once bring it past 6 s,
 * and the service embeds no more per second than with one.
 *
 * What a search waits for is the batch in front of it, and the service spends
 * about 50 ms per block whatever the batch holds (measured 01/01: 32 blocks
 * 1.6-2.0 s, 8 blocks 0.4 s). So these batches are short, they leave the service
 * free half of the time, whatever a batch costs at that moment, and a pass takes
 * few of them: a commit waits behind it.
 */
export const WS_WRITER_RECUT_BATCH_BLOCKS = 8;
const RECUT_PAUSE_PER_BATCH_TIME = 1;
const RECUT_PAUSE_MAX_MS = 60_000;
export const WS_WRITER_RECUT_CHUNKS_PER_PASS = 2_000;

/**
 * #5694 — how many embedding batches the write loop runs before it collects and
 * caches the files whose blocks ALL landed. Step 11 used to write every cache
 * point only once at the end: a first indexing interrupted after K complete
 * files left ZERO cache points (the next run re-read and re-hashed the whole
 * corpus) and a dry run showed the same `files_to_index` from start to end.
 * One flush per interval bounds the extra write requests: with the default
 * batch size (32 blocks) that is one cache upsert per 256 blocks, at most
 * `ceil(batches / 8) + 1` flushes per run. The interval is counted in blocks:
 * the shorter batches of a rewrite (#6082) do not flush more often.
 */
export const WS_WRITER_CACHE_FLUSH_EVERY_BATCHES = 8;

/**
 * Points carried by a Qdrant response, whatever the endpoint's shape.
 *
 * The pinned SDK (`@qdrant/js-client-rest` 1.16.2, ms#1789 review) UNWRAPS the
 * HTTP envelope before returning (`qdrant-client.js` returns
 * `response.data.result`):
 *   - `retrieve` answers a BARE ARRAY of points;
 *   - `scroll`   answers `{ points, next_page_offset }` at the top level.
 * The raw HTTP shapes (what a bare fetch/curl probe sees) differ:
 *   - `retrieve` → `{ result: PointStruct[] }`;
 *   - `scroll`   → `{ result: { points, next_page_offset } }`.
 * Reading only `result.points` made `retrieve` return nothing on every call:
 * the hash cache stayed empty (every pass re-indexed the whole corpus — three
 * measured passes, zero skips) and the ws-writer sentinel read as absent
 * (the mono-writer guard was blind). Accept all four shapes, SDK-unwrapped
 * first — that is what the live client hands us.
 */
export function responsePoints(res: any): any[] {
	if (Array.isArray(res)) return res;
	if (Array.isArray(res?.result)) return res.result;
	return res?.result?.points ?? res?.points ?? [];
}

/**
 * Existing content points under one filePath (native separators), metadata
 * excluded, paged: id → stored `codeChunk`. The content is asked only when the
 * caller compares it (`withContent`); without it every value is null.
 */
async function contentPointsForFile(
	client: QdrantLike,
	collection: string,
	relNative: string,
	withContent: boolean,
	sleep: (ms: number) => Promise<void> = defaultSleep,
): Promise<Map<string, string | null>> {
	const stored = new Map<string, string | null>();
	if (typeof client.scroll !== 'function') return stored;
	let offset: any;
	for (let page = 0; page < 20; page++) {
		let res: any;
		for (let attempt = 0; ; attempt++) {
			try {
				res = await client.scroll(collection, {
					limit: 1000,
					...(offset !== undefined && offset !== null ? { offset } : {}),
					filter: {
						must: [{ key: 'filePath', match: { value: relNative } }],
						must_not: [{ key: 'type', match: { value: 'metadata' } }],
					},
					with_payload: withContent ? { include: ['codeChunk'] } : false,
					with_vector: false,
				});
				break;
			} catch (error) {
				// A page that failed was not advanced: the retry asks the same page again.
				if (attempt < CACHE_CONTENT_CHECK_FETCH_RETRIES && isFetchFailedError(error)) {
					await sleep(CACHE_CONTENT_CHECK_FETCH_RETRY_DELAY_MS);
					continue;
				}
				// Same class as the prefix guard (#4736 P3 review): an empty id list
				// would silently skip the stale purge and the upsert would then ADD a
				// new generation beside the old one — the exact P2 duplication this
				// writer exists to prevent. Refuse instead.
				throw new Error(
					`cannot read existing points of ${relNative} in ${collection} ` +
					`(${describeErrorWithCause(error)}) — refusing to skip the stale purge.`,
					{ cause: error }
				);
			}
		}
		for (const p of res?.points ?? res?.result?.points ?? []) {
			stored.set(String(p.id), typeof p.payload?.codeChunk === 'string' ? p.payload.codeChunk : null);
		}
		offset = res?.next_page_offset ?? res?.result?.next_page_offset;
		if (offset === undefined || offset === null) break;
	}
	return stored;
}

/**
 * #4938 — the cache hits that still own content points, verified file by file
 * with a NON-EXACT count.
 *
 * Why the check: measured 269 of 989 files cached at the current `fileHash`
 * while holding zero content points (coverage 0.728). The hash alone says the
 * file did not change; only the collection says its blocks are still there.
 *
 * `exact: false` is not an optimisation, it is the only mode allowed here: an
 * exact count is the engine's filtered counter, and on a 16.3 M-point
 * collection it took the HTTP request down at 60 s (#4928). The estimate
 * (`estimate_cardinality`) has no engine timer and answers in milliseconds —
 * and a zero answer is unambiguous for our purpose: no block at all.
 *
 * Fail-closed: a count that cannot answer refuses the run. Reading it as "the
 * cache is right" would restore exactly the blind skip this closes; reading it
 * as "no content" would re-embed the whole corpus on a transient error.
 */
async function filesWithContentPoints(
	client: QdrantLike,
	collection: string,
	relNativePaths: string[],
	sleep: (ms: number) => Promise<void> = defaultSleep,
): Promise<Set<string>> {
	const withContent = new Set<string>();
	if (relNativePaths.length === 0) return withContent;
	if (typeof client.count !== 'function') {
		throw new Error(
			`qdrant client exposes no count (${relNativePaths.length} cache hit(s) to verify) — ` +
			`refusing to trust a cache hit blind (#4938). Run with ${WS_WRITER_CACHE_CONTENT_CHECK_ENV}=0 ` +
			`to restore the unchecked skip deliberately.`
		);
	}
	for (let i = 0; i < relNativePaths.length; i += CACHE_CONTENT_CHECK_BATCH) {
		const batch = relNativePaths.slice(i, i + CACHE_CONTENT_CHECK_BATCH);
		await Promise.all(batch.map(async (relNative) => {
			let res: any;
			for (let attempt = 0; ; attempt++) {
				try {
					res = await client.count!(collection, {
						exact: false,
						filter: {
							must: [{ key: 'filePath', match: { value: relNative } }],
							must_not: [{ key: 'type', match: { value: 'metadata' } }],
						},
					});
					break;
				} catch (error) {
					if (attempt < CACHE_CONTENT_CHECK_FETCH_RETRIES && isFetchFailedError(error)) {
						await sleep(CACHE_CONTENT_CHECK_FETCH_RETRY_DELAY_MS);
						continue;
					}
					throw new Error(
						`cannot count the content points of ${relNative} in ${collection} ` +
						`(${describeErrorWithCause(error)}) — refusing to trust a cache hit blind (#4938).`,
						{ cause: error }
					);
				}
			}
			// SDK-unwrapped (`{ count }`) first; the raw HTTP envelope tolerated
			// for the same reason as responsePoints above.
			const count = Number(res?.count ?? res?.result?.count);
			if (!Number.isFinite(count)) {
				throw new Error(
					`count of ${relNative} in ${collection} answered ${JSON.stringify(res)} — ` +
					`refusing to trust a cache hit blind (#4938).`
				);
			}
			if (count > 0) withContent.add(relNative);
		}));
	}
	return withContent;
}

/** Every RSM hash-cache point of the collection (the managed-file set). */
async function scrollCachePoints(
	client: QdrantLike,
	collection: string,
): Promise<{ id: string; filePath: string; fileHash: string }[]> {
	if (typeof client.scroll !== 'function') return [];
	const out: { id: string; filePath: string; fileHash: string }[] = [];
	let offset: any;
	for (let page = 0; page < 100; page++) {
		let res: any;
		try {
			res = await client.scroll(collection, {
				limit: 1000,
				...(offset !== undefined && offset !== null ? { offset } : {}),
				filter: { must: [{ key: 'source', match: { value: 'rsm-ws-writer-cache' } }] },
				with_payload: { include: ['filePath', 'fileHash'] },
				with_vector: false,
			});
		} catch (error) {
			// An empty cache set is not "nothing managed": it would re-embed the
			// whole corpus AND miss the deleted-file GC. Refuse like the others.
			throw new Error(
				`cannot read the writer cache points of ${collection} ` +
				`(${describeErrorWithCause(error)}) — refusing to re-index blind.`,
				{ cause: error }
			);
		}
		for (const p of res?.points ?? res?.result?.points ?? []) {
			if (typeof p?.payload?.filePath === 'string') {
				out.push({ id: String(p.id), filePath: String(p.payload.filePath), fileHash: String(p.payload.fileHash ?? '') });
			}
		}
		offset = res?.next_page_offset ?? res?.result?.next_page_offset;
		if (offset === undefined || offset === null) break;
	}
	return out;
}

async function deleteIds(client: QdrantLike, collection: string, ids: string[]): Promise<void> {
	if (ids.length === 0 || typeof client.delete !== 'function') return;
	for (let i = 0; i < ids.length; i += 500) {
		await client.delete(collection, { points: ids.slice(i, i + 500) });
	}
}

/**
 * One guarded incremental run over the served ws- collection.
 *
 * Order of operations is load-bearing: resolve → validate prefix → writer
 * guard → plan (cache skip, verified against content since #4938) → [dry run
 * stops] → claim sentinel → parse + chunk budget → read the old ids → embed +
 * upsert new blocks → collect the old generation by id → write cache points.
 * Since #5694 the collect-and-cache half repeats DURING the write loop: every
 * WS_WRITER_CACHE_FLUSH_EVERY_BATCHES batches, the files whose blocks ALL
 * landed get their old generation collected and their cache point written, so
 * an interrupted first indexing keeps what it finished and a dry run sees
 * `files_to_index` go down.
 * A crash anywhere between the first upsert and the cache write leaves the
 * file with its new blocks (plus maybe its old ones, never zero of its own —
 * the cache is what would make the next run skip) and the next run replans it
 * (no cache was written). It never leaves stale AND fresh generations
 * consecrated as "unchanged".
 */
export async function runWsIndexWriter(deps: WsIndexWriterDeps): Promise<WsIndexWriterReport> {
	const startedAt = Date.now();
	const dryRun = deps.dryRun !== false;
	const batchSize = Math.max(1, deps.batchSize ?? 32);
	const throttleMs = Math.max(0, deps.throttleMs ?? 200);
	const maxFiles = deps.maxFiles && deps.maxFiles > 0 ? deps.maxFiles : Number.POSITIVE_INFINITY;
	const maxChunks = deps.maxChunks && deps.maxChunks > 0 ? deps.maxChunks : 20_000;
	const maxRecutChunks = deps.maxRecutChunks && deps.maxRecutChunks > 0 ? deps.maxRecutChunks : WS_WRITER_RECUT_CHUNKS_PER_PASS;
	const sleep = deps.sleep ?? defaultSleep;
	const now = deps.now ?? (() => new Date().toISOString());
	const warnings: string[] = [];

	// 1. Resolve the target collection — exactly what the reader serves.
	let collection: string;
	let resolvedBy: 'explicit' | 'hash' | 'content-match';
	let vectorConfig: { size: number; distance: string } | null = null;
	// #4938 — payload indexes (field → data_type) on the resolved collection,
	// read from the same getCollection answer that yields the vector config (no
	// extra request).
	let payloadFields: Record<string, string> | null = null;
	let needsCreate = false;
	// roo-extensions#6127 — the primary collection exists with 0 points: nothing to create.
	let fillsEmpty = false;
	if (deps.collection) {
		collection = deps.collection;
		resolvedBy = 'explicit';
		if (typeof deps.client.getCollection !== 'function') {
			throw new Error('qdrant client has no getCollection — cannot verify the target collection exists');
		}
		const info: any = await deps.client.getCollection(collection); // absent → throws → refuse
		vectorConfig = parseVectorsConfig(info);
		payloadFields = readPayloadIndexFields(info);
	} else {
		const probe = await (deps.probeCollections ?? probeWorkspaceCollections)(deps.client, deps.workspaceRoot);
		// #5825: a collection the probe reaches only through a GIT ANCESTOR belongs to
		// another checkout (this worktree's main worktree, this submodule's
		// superproject) and holds paths relative to THAT root. Writing this checkout's
		// files there would corrupt its corpus, so for the writer such a probe means
		// "nothing resolves for this path": bootstrap creates the path's own collection,
		// or the run refuses — never a write into the ancestor's.
		const ancestorOnly = probe.resolved_by === 'git-ancestor';
		if (!probe.resolved || ancestorOnly) {
			if (!deps.bootstrap) {
				throw new Error(
					`no served ws- collection resolves for ${deps.workspaceRoot} (probe: ${probe.existing.length} ` +
					`variant(s) exist, content match: ${probe.content_match?.match ? probe.content_match.match.name : 'none'}` +
					(ancestorOnly ? `; the probe reached ${probe.resolved} only through a git ancestor (${probe.git_ancestry?.match?.root ?? '?'}) — another checkout's collection, never a write target for this path` : '') +
					`). The ws writer only writes into the collection codebase_search serves and NEVER bootstraps one ` +
					`without bootstrap: true (#4736 risks 1-2, #5197).`
				);
			}
			if (probe.content_match?.match || probe.existing.some((v) => (v.points_count ?? 0) > 0)) {
				throw new Error(
					`workspace ${deps.workspaceRoot} has an existing corpus: ${probe.content_match?.match?.name ?? 'a hash variant'} ` +
					`carries points. Resolve it or repair its index; bootstrap refuses to create a twin (#5197).`
				);
			}
			if (probe.existing.some((v) => typeof v.points_count !== 'number')) {
				throw new Error(
					`cannot prove every sibling collection of ${deps.workspaceRoot} is empty: a points_count is ` +
					`unavailable. An unknown count is not zero; bootstrap refuses to create a twin (#5197).`
				);
			}
			if (probe.variants.some((v) => v.error)) {
				throw new Error(
					`cannot prove the primary collection of ${deps.workspaceRoot} is absent: a variant probe ` +
					`failed (${probe.variants.find((v) => v.error)?.error}). Nothing was created (#5197).`
				);
			}
			// roo-extensions#6127 — the primary already exists. The two checks above proved
			// every existing variant EMPTY (a count that was read, and is 0): it is filled,
			// with the config it has. It was refused until now, and a workspace in that state
			// could neither be searched nor get its index.
			const emptyPrimary = probe.existing.find((v) => v.name === probe.primary) ?? null;
			// One writer per PATH, not merely per collection: a foreign sentinel on
			// any sibling spelling forbids creating a twin.
			const siblingWriters: WsWriterRecord[] = [];
			for (const variant of probe.existing) {
				const sibling = await readWsWriterRecord(deps.client, variant.name);
				if (sibling) siblingWriters.push(sibling);
				if (sibling && sibling.writer !== deps.writer) {
					throw new Error(
						`workspace ${deps.workspaceRoot} already has writer ${sibling.writer} on sibling ` +
						`${variant.name} (since ${sibling.since}). Bootstrap refuses a foreign writer on the path; ` +
						`takeover cannot authorize collection creation (#5197). Nothing was created.`
					);
				}
			}
			const templates = new Map<string, { size: number; distance: string }>();
			for (const variant of emptyPrimary ? [emptyPrimary] : probe.existing) {
				if (variant.vectors) templates.set(JSON.stringify(variant.vectors), variant.vectors);
			}
			if (templates.size > 1) {
				throw new Error(
					`cannot choose the vector config for ${probe.primary}: sibling variants disagree ` +
					`(${[...templates.keys()].join(' vs ')}). Nothing was created (#5197).`
				);
			}
			vectorConfig = templates.values().next().value ?? null;
			if (emptyPrimary && !vectorConfig) {
				throw new Error(
					`cannot read the vector config of ${probe.primary}, which exists and is empty. ` +
					`Nothing was written (roo-extensions#6127).`
				);
			}
			if (!vectorConfig || emptyPrimary) {
				const vectors = await deps.embed(['bootstrap collection dimension probe']);
				if (vectors.length !== 1 || vectors[0].length === 0 || !vectors[0].every(Number.isFinite)) {
					throw new Error('cannot determine the embedding dimension for bootstrap — nothing was created (#5197).');
				}
				if (vectorConfig && vectorConfig.size !== vectors[0].length) {
					throw new Error(
						`${probe.primary} exists and is empty, but holds ${vectorConfig.size}d vectors while this run ` +
						`embeds in ${vectors[0].length}d. Nothing was written (roo-extensions#6127).`
					);
				}
				vectorConfig ??= { size: vectors[0].length, distance: 'Cosine' };
			}
			collection = probe.primary;
			resolvedBy = 'hash';
			payloadFields = emptyPrimary ? emptyPrimary.payload_fields : {};
			fillsEmpty = emptyPrimary !== null;
			needsCreate = !fillsEmpty;
			if (fillsEmpty) warnings.push(`${collection} exists with 0 points: bootstrap fills it, its config untouched (roo-extensions#6127).`);
			for (const sibling of siblingWriters) {
				if (sibling.embeddingModelId != null && (
					sibling.embeddingModelId !== deps.embeddingModelId
					|| (sibling.embeddingEndpoint ?? null) !== (deps.embeddingEndpoint ?? null)
					|| (sibling.embeddingModelDimensions != null && sibling.embeddingModelDimensions !== vectorConfig.size)
				)) {
					throw new Error(
						`sibling ${sibling.collection} uses embedding ${sibling.embeddingModelId} ` +
						`(${sibling.embeddingModelDimensions ?? '?'}d), while this run uses ${deps.embeddingModelId ?? '?'} ` +
						`(${vectorConfig.size}d) at ${deps.embeddingEndpoint ?? '?'}. Refusing to create a collection ` +
						`in a different embedding space (#5197).`
					);
				}
			}
		} else {
			collection = probe.resolved;
			resolvedBy = probe.resolved_by === 'content-match' ? 'content-match' : 'hash';
			vectorConfig = probe.resolved_vectors;
			payloadFields = probe.resolved_payload_fields;
		}
	}
	if (!vectorConfig) {
		throw new Error(
			`cannot read the vector config of ${collection} — refusing to write blind. The served ` +
			`collection's size/distance is read-only context for this writer (#4736 risk 2).`
		);
	}

	// 2. Prefix validation — the id-parity gate. Sampled points that verify
	// nothing is EVIDENCE AGAINST the prefix → refuse. A collection with zero
	// verifiable content points is INCONCLUSIVE (nothing to twin today) → the
	// run proceeds, with the prefix recorded as unvalidated and a warning: the
	// purge is id-agnostic (keyed on filePath), so a wrong-prefix generation
	// remains fully purgeable by a later corrected run.
	let prefixValidation: PrefixValidation = { verified: 0, sampled: 0 };
	const prefixName = needsCreate ? null : prefixNameCheck(collection, deps.hashPathPrefix);
	if (!needsCreate) prefixValidation = await validateHashPathPrefix(deps.client, collection, deps.hashPathPrefix);
	if (!needsCreate && prefixValidation.read_error) {
		throw new Error(
			`cannot read ${collection} to validate the hash-path prefix (${prefixValidation.read_error}) — ` +
			`a failed read is not an empty collection, and an unvalidated prefix would mint TWIN ids for ` +
			`unchanged content (#4736 P3 review). Nothing was written.`
		);
	}
	if (!needsCreate && prefixValidation.sampled === 0) {
		warnings.push(
			`hash-path prefix ${JSON.stringify(deps.hashPathPrefix)} could NOT be validated: ${collection} was ` +
			`read and holds no verifiable content point yet (inconclusive, not refused). The stale purge is ` +
			`id-agnostic (keyed on filePath), so a wrong-prefix generation stays purgeable by a later corrected run.`
		);
	}
	if (!needsCreate && prefixValidation.verified === 0 && prefixValidation.sampled > 0) {
		throw new Error(
			`hash-path prefix validation failed on ${collection}: 0 of ${prefixValidation.sampled} sampled ` +
			`point(s) recomputed to their stored segmentHash under prefix ${JSON.stringify(deps.hashPathPrefix)}. ` +
			`Zoo's segmentHash embeds the ABSOLUTE writer path, so an unvalidated prefix would mint TWIN ids ` +
			`for unchanged content (#4736 P2 finding). ` +
			`Name check: "ws-" + sha256(prefix)[0:16] gives ${prefixName?.expected ?? '?'} ` +
			`(this collection: ${collection}) ` +
			`${prefixName?.matches ? '= this collection name' : '!= this collection name'} — ` +
			`${prefixName?.matches ? 'the prefix spells the path that named the collection' : 'the prefix is not the spelling that named the collection'}; ` +
			`the prefix is case-sensitive. ` +
			`Nothing was written.`
		);
	}

	// 3. Writer guard before any write decision.
	const previous = needsCreate ? null : await readWsWriterRecord(deps.client, collection);
	const foreignWriter = previous !== null && previous.writer !== deps.writer;
	if (foreignWriter && !deps.takeover) {
		throw new Error(
			`collection ${collection} is written by ${previous?.writer} (since ${previous?.since}). ` +
			`One writer per ws- collection is enforced in code (#4736 P3): pass takeover: true only if this ` +
			`lane is meant to own it from now on.`
		);
	}
	// Embedding-space guard, same rationale as the supplement's: the cache skip
	// keys on fileHash alone, so a model/endpoint switch would report every file
	// "unchanged" while new vectors land in another space. The switch REFUSES —
	// takeover does not cross a model change. Remedy for a served collection:
	// deliberately purge-and-reindex the affected files; never mix silently.
	if (previous?.embeddingModelId != null) {
		const dimensionsMatch = previous.embeddingModelDimensions == null
			|| vectorConfig == null
			|| previous.embeddingModelDimensions === vectorConfig.size;
		const prevEndpoint = previous.embeddingEndpoint ?? null;
		const nextEndpoint = deps.embeddingEndpoint ?? null;
		if (previous.embeddingModelId !== deps.embeddingModelId || !dimensionsMatch || prevEndpoint !== nextEndpoint) {
			throw new HostCannotWriteError(
				`collection ${collection} was last written with ${previous.embeddingModelId}` +
				`${previous.embeddingModelDimensions ? ` (${previous.embeddingModelDimensions}d)` : ''}` +
				`${prevEndpoint ? ` at ${prevEndpoint}` : ''}, but this run would embed with ` +
				`${deps.embeddingModelId ?? 'an unknown model'} (${vectorConfig?.size ?? '?'}d)` +
				`${nextEndpoint ? ` at ${nextEndpoint}` : ''}. Mixing embedding spaces in a SERVED collection ` +
				`yields a meaningless ranking with no error — the run refuses, and takeover does not cross a ` +
				`model change. If the model really changed, purge-and-reindex the affected files deliberately.`
			);
		}
	}

	// 4. Enumerate the population (Zoo-eligible paths only): markdown always,
	// Zoo's code extensions when the #4819 switch is on (default).
	const codeEnabled = isWsWriterCodeIndexingEnabled();
	const listed = deps.listFiles
		? await deps.listFiles()
		: await listWsWriterPopulationPaths(deps.workspaceRoot);
	if (listed === null) {
		throw new Error(`not a git workspace (or git unavailable): ${deps.workspaceRoot}`);
	}
	const candidates: string[] = [];
	/** Size and date of each notebook: unchanged, it is not read again (a pass over CoursIA would read 1 GB). */
	const notebookStamps = new Map<string, string>();
	let droppedOversize = 0;
	const filesFailed: { path: string; error: string }[] = [];
	for (const relPath of listed) {
		if (classifyZooPath(relPath) !== 'eligible') continue; // hidden-dir md, binaries, submodule gitlinks…
		const ext = extname(relPath).toLowerCase();
		const route = routeZooFileExtension(ext);
		if (route === null) continue; // not in Zoo's scanner population
		if (route !== 'markdown' && !codeEnabled) continue; // code off (=0): P3 behavior
		const abs = join(deps.workspaceRoot, relPath);
		try {
			const st = statSync(abs);
			if (!st.isFile()) continue;
			if (st.size > (route === 'notebook' ? MAX_WS_WRITER_NOTEBOOK_BYTES : MAX_WS_WRITER_FILE_BYTES)) { droppedOversize++; continue; }
			if (route === 'notebook') notebookStamps.set(relPath, `${st.size}-${st.mtimeMs}`);
		} catch (error) {
			filesFailed.push({ path: relPath, error: error instanceof Error ? error.message : String(error) });
			continue;
		}
		candidates.push(relPath);
	}
	candidates.sort();
	if (droppedOversize > 0) warnings.push(`${droppedOversize} file(s) over ${MAX_WS_WRITER_FILE_BYTES} bytes skipped (a notebook: ${MAX_WS_WRITER_NOTEBOOK_BYTES})`);

	// 5. Cache lookup — batched retrieve by deterministic cache ids. The record
	// carries what the point WAS worth: `contentPoints` is how many blocks the
	// run that wrote it landed (absent on entries from before #4938 → null,
	// verified by count like any other).
	const cacheHits = new Map<string, { fileHash: string; contentPoints: number | null; chunker: string | null; stamp: string | null }>();
	if (!needsCreate && typeof deps.client.retrieve === 'function') {
		for (let i = 0; i < candidates.length; i += 500) {
			const batch = candidates.slice(i, i + 500);
			const res: any = await deps.client.retrieve(collection, {
				ids: batch.map((p) => wsWriterCachePointId(p)),
				with_payload: true,
				with_vector: false,
			});
			for (const pt of responsePoints(res)) {
				if (pt?.payload?.source === 'rsm-ws-writer-cache' && typeof pt.payload.filePath === 'string') {
					cacheHits.set(String(pt.payload.filePath), {
						fileHash: String(pt.payload.fileHash ?? ''),
						contentPoints: typeof pt.payload.contentPoints === 'number' ? pt.payload.contentPoints : null,
						chunker: typeof pt.payload.chunker === 'string' ? pt.payload.chunker : null,
						stamp: typeof pt.payload.fileStamp === 'string' ? pt.payload.fileStamp : null,
					});
				}
			}
		}
	}

	// 6. Plan: read + hash every candidate, then verify the cache hits.
	//
	// #4938 — the hash alone is NOT a valid cache: measured 269 files cached at
	// their current hash while owning zero content points (purge-then-write
	// window, or a filePath purge issued elsewhere). A hit is trusted only once
	// the collection confirms the file still has content; otherwise it is
	// replanned like any miss and the report journals it.
	const cacheCheckEnabled = isWsWriterCacheContentCheckEnabled();
	const read: {
		relPath: string;
		relNative: string;
		/** null for a notebook: read again when it is cut, all of them would be 1 GB in memory. */
		content: string | null;
		fileHash: string;
		hit: { fileHash: string; contentPoints: number | null } | null;
		/** Nobody waits for it: same content cut by another chunker, or a notebook never indexed. */
		recut: boolean;
	}[] = [];
	let turnStartedAt = Date.now();
	for (const relPath of candidates) {
		if (Date.now() - turnStartedAt > PARSE_TURN_MS) {
			await yieldToEventLoop();
			turnStartedAt = Date.now();
		}
		const entry = cacheHits.get(relPath);
		const sameCut = entry?.chunker === chunkerOf(relPath);
		const stamp = notebookStamps.get(relPath);
		if (stamp !== undefined && (entry === undefined || entry.stamp === stamp)) {
			read.push({
				relPath,
				relNative: toNativeRel(relPath),
				content: null,
				fileHash: entry?.fileHash ?? '',
				hit: entry && sameCut ? entry : null,
				recut: !sameCut,
			});
			continue;
		}
		let content: string;
		try {
			content = readFileSync(join(deps.workspaceRoot, relPath), 'utf8');
		} catch (error) {
			filesFailed.push({ path: relPath, error: error instanceof Error ? error.message : String(error) });
			continue;
		}
		const fileHash = fileHashOf(content);
		const sameContent = entry?.fileHash === fileHash;
		read.push({
			relPath,
			relNative: toNativeRel(relPath),
			content: stamp === undefined ? content : null,
			fileHash,
			hit: entry && sameContent && sameCut ? entry : null,
			recut: sameContent && !sameCut,
		});
	}

	// 6b. Content check — only for the hits it can decide, batched, fail-closed.
	// A hit whose cache says `contentPoints === 0` needs no count: the file was
	// legitimately empty at write time and is unchanged since, so re-asking
	// would replan it forever and the journal would never return to 0.
	//
	// #4938 — the count decides nothing unless `filePath` and `type` are
	// indexed: without an index the non-exact count answers the same estimate
	// for every path. A write pass that is about to count therefore ensures the
	// two indexes, once per pass (one the collection info already shows is not
	// re-created). A dry run writes nothing, so it trusts only what the info
	// read shows. When the indexes cannot be ensured, NO count is issued and
	// every hit is replanned: the pass journals `cache_check_unindexed`, not
	// `cache_hit_without_content` — it holds no verdict on the content.
	const hitsNeedingDecision = read.filter((r) => r.hit !== null && r.hit.contentPoints !== 0).map((r) => r.relNative);
	let cacheCheckTrusted = false;
	let cacheCheckIndexed: boolean | null = null;
	if (cacheCheckEnabled && hitsNeedingDecision.length > 0) {
		cacheCheckIndexed = false;
		if (hasCacheCheckPayloadIndexes(payloadFields)) {
			cacheCheckTrusted = true;
		} else if (!dryRun) {
			const setup = await ensureCacheCheckPayloadIndexes(deps.client, collection, payloadFields);
			cacheCheckTrusted = setup.ensured;
		}
		if (!cacheCheckTrusted) {
			warnings.push(
				`cache_check_unindexed: ${collection} shows no confirmed keyword payload index on ` +
				`${CACHE_CONTENT_CHECK_INDEXES.map((ix) => ix.field).join(' / ')} — ${hitsNeedingDecision.length} cache hit(s) ` +
				`NOT verified and replanned, no count issued (an unindexed non-exact count answers the same estimate ` +
				`for every path). A write pass creates the two indexes itself; a dry run only reads them (#4938).`
			);
		}
		cacheCheckIndexed = cacheCheckTrusted;
	}
	const hitsToVerify = cacheCheckTrusted ? hitsNeedingDecision : [];
	const hitsWithContent = await filesWithContentPoints(deps.client, collection, hitsToVerify, sleep);
	let cacheHitWithoutContent = 0;

	// 6c. Budget in candidate order: a verified hit costs no budget, an orphaned
	// hit does (it is replanned). The files only cut again come last: cutting a
	// large workspace again takes several passes, and a file somebody just changed
	// must not wait for them (roo-extensions#6082).
	const toIndex: { relPath: string; relNative: string; content: string | null; fileHash: string; recut: boolean }[] = [];
	let skippedUnchanged = 0;
	const recutTotal = read.filter((f) => f.recut).length;
	let recuts = 0;
	let truncated = false;
	for (const r of [...read.filter((f) => !f.recut), ...read.filter((f) => f.recut)]) {
		if (toIndex.length >= maxFiles) { truncated = !r.recut; break; }
		if (r.hit !== null) {
			if (!cacheCheckEnabled || r.hit.contentPoints === 0) {
				// check off (blind skip restored), or legitimately empty at write time
				skippedUnchanged++;
				continue;
			}
			if (!cacheCheckTrusted) {
				// untrusted count: replanned below, no verdict on the content (#4938)
			} else if (hitsWithContent.has(r.relNative)) {
				skippedUnchanged++;
				continue;
			} else {
				cacheHitWithoutContent++;
			}
		}
		if (r.recut) recuts++;
		toIndex.push({ relPath: r.relPath, relNative: r.relNative, content: r.content, fileHash: r.fileHash, recut: r.recut });
	}

	if (cacheHitWithoutContent > 0) {
		warnings.push(
			`${cacheHitWithoutContent} file(s) carried the current fileHash in the writer cache with NO content ` +
			`point in ${collection} — replanned and re-embedded (cache_hit_without_content, #4938)`
		);
	}

	// 7. Deleted-file GC over the MANAGED set only (our cache points). Zoo-era
	// orphans are out of scope — this writer never adopts files it did not index.
	const cachePoints = needsCreate ? [] : await scrollCachePoints(deps.client, collection);
	const removed: string[] = [];
	for (const cp of cachePoints) {
		if (!existsSync(join(deps.workspaceRoot, cp.filePath))) removed.push(cp.filePath);
	}

	// 7b. ORPHAN content GC (#5885) — the files the writer never indexed.
	//
	// The managed GC above only reaches the files this writer holds a cache
	// point for. The corpus Zoo left behind has content points and no cache
	// point (1 052 dead files on CoursIA, 27/12), and since Zoo was stopped on
	// the fleet nobody purges them any more. This step PLANS: which of those
	// files are provably gone — absent from the disk AND from the default
	// branch. A file missing only from the checked-out branch is kept.
	//
	// The plan is read-only and is computed in a dry run too (a forecast is
	// the point of a dry run). The DELETION is a write pass only, and only
	// with the kill-switch on — the first real pass waits for the `[REPAIRED]`
	// of myia-ai-01:qdrant (the qdrant degradation of 27/12).
	const orphanEnabled = isOrphanGcEnabled();
	let orphanPlan: OrphanGcPlan | null = null;
	if (!needsCreate && (orphanEnabled || dryRun)) {
		orphanPlan = await planOrphanContentPurge({
			client: deps.client,
			collection,
			workspaceRoot: deps.workspaceRoot,
			managedPaths: cachePoints.map((cp) => cp.filePath),
			maxFiles: orphanGcMaxFiles(),
			maxShare: orphanGcMaxShare(),
		});
		for (const warning of orphanPlan.warnings) warnings.push(warning);
		if (orphanPlan.status === 'planned' && orphanPlan.purgeable > 0 && !orphanEnabled) {
			warnings.push(
				`orphan_gc_disabled: ${orphanPlan.purgeable} content file(s) are absent from the disk and from the ` +
				`default branch and would be purged, but the kill-switch (WS_WRITER_ORPHAN_GC=1) is off — nothing ` +
				`was deleted (#5885).`
			);
		}
	}

	const report: WsIndexWriterReport = {
		status: dryRun ? 'dry_run' : 'success',
		collection,
		collection_exists: !needsCreate,
		created_collection: false,
		resolved_by: resolvedBy,
		writer: deps.writer,
		dry_run: dryRun,
		vector_config: vectorConfig,
		prefix_validation: prefixValidation,
		writer_guard: {
			ok: !foreignWriter || Boolean(deps.takeover),
			previous_writer: previous?.writer ?? null,
			...(foreignWriter && deps.takeover ? { took_over_from: previous?.writer } : {}),
		},
		files_considered: candidates.length,
		files_skipped_unchanged: skippedUnchanged,
		cache_hit_without_content: cacheHitWithoutContent,
		cache_check_indexed: cacheCheckIndexed,
		files_to_index: toIndex.length,
		files_to_recut: recuts,
		files_recut_left: recutTotal,
		files_indexed: 0,
		code_indexing_enabled: codeEnabled,
		files_failed: filesFailed,
		files_removed: removed.length,
		orphan_files_detected: orphanPlan?.purgeable ?? 0,
		orphan_files_purged: 0,
		orphan_purge_sample: orphanPlan?.sample ?? [],
		orphan_gc_status: orphanPlan?.status,
		points_deleted: 0,
		points_written: 0,
		chunks_embedded: 0,
		chunks_reused: 0,
		batches: 0,
		batches_failed: 0,
		truncated,
		elapsed_ms: 0,
		warnings,
	};

	if (dryRun) {
		report.elapsed_ms = Date.now() - startedAt;
		return report;
	}

	// An empty collection too: the sentinel alone would make it look populated.
	if ((needsCreate || fillsEmpty) && toIndex.length === 0) {
		throw new Error(
			`bootstrap refuses to ${needsCreate ? 'create' : 'fill'} ${collection} without an eligible file to index (#5197). ` +
			`The workspace is not a semantic-search corpus yet; nothing was ${needsCreate ? 'created' : 'written'}.`
		);
	}
	if (needsCreate) {
		if (typeof deps.client.createCollection !== 'function') throw new Error('qdrant client has no createCollection');
		await deps.client.createCollection(collection, {
			vectors: { size: vectorConfig.size, distance: vectorConfig.distance },
		});
		report.collection_exists = true;
		report.created_collection = true;
	}

	// 8. Claim the sentinel (zero vector of the collection's size).
	const claim = await claimWsWriter(deps.client, collection, deps.writer, {
		hashPathPrefix: deps.hashPathPrefix,
		takeover: deps.takeover,
		vector: new Array(vectorConfig.size).fill(0),
		now: now(),
		embeddingModel: { id: deps.embeddingModelId ?? null, dimensions: vectorConfig.size },
		embeddingEndpoint: deps.embeddingEndpoint ?? null,
	});
	if (claim.claimed) report.writer_guard.ok = true;

	// 8b. Parse blocks and apply the chunk budget to WHOLE FILES, BEFORE any
	// purge (#4736 P3 review WARNING 2). Purging is only safe for a file the
	// run fully rewrites: a file the cap excludes keeps its previous
	// generation, and a file that does not fit must not be purged either.
	// Markdown parses synchronously (zoo-parity port); code extensions go
	// through zoo-code-parser (#4819), whose grammar loads are async.
	const planned: { item: (typeof toIndex)[number]; blocks: ZooCodeBlock[] }[] = [];
	let chunkBudget = maxChunks;
	let recutBudget = maxRecutChunks;
	let recutsSeen = 0;
	turnStartedAt = Date.now();
	for (const item of toIndex) {
		if (Date.now() - turnStartedAt > PARSE_TURN_MS) {
			await yieldToEventLoop();
			turnStartedAt = Date.now();
		}
		const route = routeZooFileExtension(extname(item.relPath).toLowerCase());
		const absWriterPath = joinZooWriterPath(deps.hashPathPrefix, item.relNative);
		// A parse that THROWS (grammar/wasm load failure) must skip the file
		// without planning it: a planned file with 0 blocks is a legitimate
		// rewrite and the stale purge would delete its stored points — the
		// exact corpus-destruction path #4819's corpus validation caught.
		let blocks: ZooCodeBlock[];
		try {
			if (item.content === null) {
				const notebook = readFileSync(join(deps.workspaceRoot, item.relPath), 'utf8');
				item.fileHash = fileHashOf(notebook);
				blocks = await parseNotebookContent(absWriterPath, notebook, item.fileHash);
			} else {
				blocks = route === 'markdown'
					? parseZooMarkdownContent(absWriterPath, item.content, item.fileHash)
					// fileHash deliberately NOT passed: the parser hashes the
					// CRLF-normalized content, matching the stored corpus's fileHash
					// on every seat (#4819 corpus validation, 17/11).
					: await parseZooCodeContent(absWriterPath, extname(item.relPath).toLowerCase(), item.content);
			}
		} catch (error) {
			warnings.push(`${item.relPath}: parse failed (${error instanceof Error ? error.message : String(error)}) — file skipped, stored points preserved`);
			// Seen, not left: a file that never parses must not keep the passes going.
			if (item.recut) recutsSeen++;
			continue;
		}
		// A file to cut again always goes through an untouched budget: one holding more
		// blocks than the whole of it would otherwise hold back all the others.
		if (blocks.length > chunkBudget || (item.recut && recutBudget < maxRecutChunks && blocks.length > recutBudget)) {
			if (!item.recut) report.truncated = true;
			break;
		}
		chunkBudget -= blocks.length;
		if (item.recut) {
			recutBudget -= blocks.length;
			recutsSeen++;
		}
		if (blocks.length === 0) {
			warnings.push(`${item.relPath}: no block above the minimum — nothing to embed`);
		}
		planned.push({ item, blocks });
	}
	report.files_recut_left = recutTotal - recutsSeen;

	// 9. READ the old generation of every file this run fully rewrites — the
	// deletion itself waits for the write (#4938). Purging first is what left a
	// file with ZERO points when its embedding batch failed: until its
	// replacement lands, the old generation is the file's only content.
	// A read that cannot answer still refuses (same class as the prefix guard):
	// an empty id list would leave the old generation beside the new one.
	await yieldToEventLoop();
	const oldIdsByFile = new Map<string, string[]>();
	const pending: { id: string; relPath: string; block: ZooCodeBlock; recut: boolean }[] = [];
	const plannedByFile = new Map<string, number>();
	/** Blocks in place at the end of the run, per file: upserted by it, or reused (#5671). */
	const inPlaceByFile = new Map<string, number>();
	/** #4938 — the ids in place after this run, per file (the GC's keep-set). */
	const landedIdsByFile = new Map<string, Set<string>>();
	const land = (relPath: string, id: string): void => {
		inPlaceByFile.set(relPath, (inPlaceByFile.get(relPath) ?? 0) + 1);
		let landed = landedIdsByFile.get(relPath);
		if (!landed) { landed = new Set<string>(); landedIdsByFile.set(relPath, landed); }
		landed.add(id);
	};
	for (const { item, blocks } of planned) {
		const stored = await contentPointsForFile(deps.client, collection, item.relNative, true, sleep);
		oldIdsByFile.set(item.relPath, [...stored.keys()]);
		plannedByFile.set(item.relPath, blocks.length);
		for (const block of blocks) {
			const id = zooPointId(block.segmentHash);
			// #5671 — already stored, identical: keep the point, embed nothing.
			// On a corpus inherited from Zoo (392,890 points), 70 % of the blocks
			// of a 384-file sample were in that case. The id alone does not prove
			// it: segmentHash covers the path, the lines, the length and the first
			// 100 characters, so an edit past them can keep the id.
			if (stored.get(id) === block.content) {
				land(item.relPath, id);
				report.chunks_reused++;
				continue;
			}
			pending.push({ id, relPath: item.relPath, block, recut: item.recut });
		}
	}
	const oldIdsByRemoved = new Map<string, string[]>();
	for (const filePath of removed) {
		const stored = await contentPointsForFile(deps.client, collection, toNativeRel(filePath), false, sleep);
		oldIdsByRemoved.set(filePath, [...stored.keys()]);
	}
	// Ids of the old generations already collected. A set, not a counter: a flush
	// that collected and then lost its cache write is replayed by the next one.
	const collectedIds = new Set<string>();

	// #5694 — cache points of the files whose blocks ALL landed, written as the
	// run goes (every WS_WRITER_CACHE_FLUSH_EVERY_BATCHES batches, then once more
	// after the loop, step 11) instead of only at the end. Order per file is the
	// #4938 one: collect the old generation by id FIRST, then write the cache
	// point LAST. A file that lost one of its batches is never complete, so it
	// is never flushed (#4736 P3 review: it must not be cached at a partial height).
	const zeroVector = new Array(vectorConfig.size).fill(0);
	const cacheFlushed = new Set<string>();
	const flushCachePoints = async (): Promise<void> => {
		if (typeof deps.client.upsert !== 'function') return;
		const ready: string[] = [];
		for (const { item } of planned) {
			const total = plannedByFile.get(item.relPath) ?? 0;
			if (cacheFlushed.has(item.relPath) || (inPlaceByFile.get(item.relPath) ?? 0) !== total) continue;
			ready.push(item.relPath);
		}
		if (ready.length === 0) return;
		const staleIds: string[] = [];
		for (const relPath of ready) {
			const landed = landedIdsByFile.get(relPath) ?? new Set<string>();
			for (const id of oldIdsByFile.get(relPath) ?? []) {
				if (!landed.has(id) && !collectedIds.has(id)) staleIds.push(id);
			}
		}
		await deleteIds(deps.client, collection, staleIds);
		for (const id of staleIds) collectedIds.add(id);
		const byPath = new Map(planned.map(({ item, blocks }) => [wsWriterCachePointId(item.relPath), { item, blocks }]));
		for (let i = 0; i < ready.length; i += 500) {
			const slice = ready.slice(i, i + 500);
			await deps.client.upsert(collection, {
				wait: true,
				points: slice.map((relPath) => {
					const id = wsWriterCachePointId(relPath);
					const entry = byPath.get(id)!;
					return {
						id,
						vector: zeroVector,
						payload: {
							type: 'metadata',
							source: 'rsm-ws-writer-cache',
							filePath: entry.item.relPath,
							fileHash: entry.item.fileHash,
							// #4938 — how many blocks this write landed. It is what lets
							// the next run trust a legitimately empty file (0) without a
							// count, and verify everyone else against the collection.
							contentPoints: entry.blocks.length,
							...(chunkerOf(relPath) === null ? {} : { chunker: chunkerOf(relPath) }),
							...(notebookStamps.has(relPath) ? { fileStamp: notebookStamps.get(relPath) } : {}),
							writer: deps.writer,
							since: now(),
						},
					};
				}),
			});
		}
		for (const relPath of ready) cacheFlushed.add(relPath);
	};

	// 10. Embed and upsert — Zoo ids, Zoo payload, nothing else. Every file in
	// `planned` fits whole: the budget above already excluded the rest.
	let written = 0;
	let flushesFailed = 0;
	let lastFlushError = '';
	let blocksSinceFlush = 0;
	const batches: (typeof pending)[] = [];
	for (let i = 0; i < pending.length; i += batches[batches.length - 1].length) {
		const { recut } = pending[i];
		const size = recut ? Math.min(batchSize, WS_WRITER_RECUT_BATCH_BLOCKS) : batchSize;
		const batch = pending.slice(i, i + size);
		const other = batch.findIndex((b) => b.recut !== recut);
		batches.push(other === -1 ? batch : batch.slice(0, other));
	}
	for (const [index, batch] of batches.entries()) {
		const batchStartedAt = Date.now();
		try {
			const vectors = await deps.embed(batch.map((b) => b.block.content));
			if (vectors.length !== batch.length) {
				throw new Error(
					`embedding returned ${vectors.length} vectors for ${batch.length} chunks — refusing to write a ` +
					`misaligned batch (chunk/vector mismatch silently corrupts the index)`
				);
			}
			if (vectors.some((v) => v.length !== vectorConfig.size)) {
				throw new Error(
					`embedding returned vectors of the wrong dimension (collection is ${vectorConfig.size}d) — ` +
					`refusing to write vectors from another space into the served collection`
				);
			}
			if (typeof deps.client.upsert !== 'function') throw new Error('qdrant client has no upsert');
			await deps.client.upsert(collection, {
				wait: true,
				points: batch.map((b, index) => ({
					id: b.id,
					vector: vectors[index],
					payload: toZooPointPayload(b.block, toNativeRel(b.relPath)),
				})),
			});
			report.batches++;
			report.chunks_embedded += batch.length;
			written += batch.length;
			for (const b of batch) land(b.relPath, b.id);
		} catch (error) {
			const message = describeErrorWithCause(error);
			report.batches_failed++;
			const affected = Array.from(new Set(batch.map((b) => b.relPath)));
			const preview = affected.slice(0, 3).join(', ') + (affected.length > 3 ? `, +${affected.length - 3} more` : '');
			warnings.push(
				`batch ${index + 1}/${batches.length} failed (${message}) — ${batch.length} chunk(s) across ` +
				`${affected.length} file(s) not written: ${preview}`
			);
		}
		blocksSinceFlush += batch.length;
		if (blocksSinceFlush >= WS_WRITER_CACHE_FLUSH_EVERY_BATCHES * batchSize) {
			blocksSinceFlush = 0;
			try {
				await flushCachePoints();
			} catch (error) {
				// A flush that fails is no worse than a failed batch: nothing was marked
				// flushed, so the next flush (or the final one) takes the same files again.
				flushesFailed++;
				lastFlushError = describeErrorWithCause(error);
			}
		}
		const pauseMs = batch[0].recut
			? Math.max(throttleMs, Math.min(RECUT_PAUSE_MAX_MS, RECUT_PAUSE_PER_BATCH_TIME * (Date.now() - batchStartedAt)))
			: throttleMs;
		if (pauseMs > 0 && index + 1 < batches.length) await sleep(pauseMs);
	}
	if (flushesFailed > 0) {
		warnings.push(
			`${flushesFailed} cache flush(es) failed during the run (last: ${lastFlushError}) — ` +
			`their files were taken again by the following flush`
		);
	}
	report.points_written = written;
	report.files_indexed = [...plannedByFile].filter(
		([relPath, total]) => total > 0 && (inPlaceByFile.get(relPath) ?? 0) === total,
	).length;

	// 10b. Collect the old generation AFTER the write (#4938) — by ID, never by
	// filePath. An id the new generation shares with the old one is NOT stale:
	// deleting it would destroy the block just written, which is how a rewrite
	// that shared a chunk silently lost it. Only a file whose blocks ALL landed
	// is collected; a failed batch leaves the file its previous points instead
	// of emptying it, and the next run replans it (no cache was written).
	const collectIds: string[] = [];
	for (const { item } of planned) {
		if (cacheFlushed.has(item.relPath)) continue; // #5694 — already collected before its cache point
		const total = plannedByFile.get(item.relPath) ?? 0;
		if ((inPlaceByFile.get(item.relPath) ?? 0) !== total) continue;
		const landed = landedIdsByFile.get(item.relPath) ?? new Set<string>();
		for (const id of oldIdsByFile.get(item.relPath) ?? []) {
			if (!landed.has(id) && !collectedIds.has(id)) collectIds.push(id);
		}
	}
	for (const filePath of removed) {
		for (const id of oldIdsByRemoved.get(filePath) ?? []) collectIds.push(id);
	}
	await deleteIds(deps.client, collection, collectIds);
	for (const id of collectIds) collectedIds.add(id);
	await deleteIds(deps.client, collection, removed.map((filePath) => wsWriterCachePointId(filePath)));
	// 11. Cache points for every file whose blocks ALL landed — the incremental
	// skip key for the next run. A file spanning several batches that lost one
	// of them is NEVER cached (#4736 P3 review CRITICAL: it used to be, and the
	// next run then skipped it as unchanged at 2 of its 3 blocks). Since #5694
	// the files already complete during the run were flushed in step 10; this
	// last flush writes the remaining ones and is a no-op when all are done.
	await flushCachePoints();

	// 12. The ORPHAN purge (#5885) — the content points of the files the writer
	// never indexed, absent from the disk AND from the default branch.
	//
	// Ordered AFTER the claim (step 8) — the collection is the writer's by now
	// — AFTER the write (a file this run rewrote is never a candidate) and
	// AFTER the final cache flush (step 11): the purge reads the collection once
	// per file (up to 2 000) and `contentPointsForFile` throws at the first
	// unreadable one — a failed purge must not cost the cache points this pass
	// just wrote, so it is a WARNING of the report, never the failure of the
	// pass (#5885 review). The kill-switch decides whether it happens at all:
	// the first real pass waits for the `[REPAIRED]` of myia-ai-01:qdrant (the
	// qdrant degradation of 27/12) — nothing is deleted by default.
	if (orphanPlan && orphanEnabled && orphanPlan.purge.length > 0) {
		try {
			const orphanIds: string[] = [];
			const empty: string[] = [];
			let purgedFiles = 0;
			for (const relPath of orphanPlan.purge) {
				const stored = await contentPointsForFile(deps.client, collection, toNativeRel(relPath), false, sleep);
				if (stored.size === 0) {
					// The plan counts FILES that are provably gone; this counter
					// counts what was actually deleted. A file whose points were
					// stored in another path form (a `/` where the native separator
					// is expected) finds none here — it is NOT counted as purged,
					// and the report says so.
					empty.push(relPath);
					continue;
				}
				for (const id of stored.keys()) orphanIds.push(id);
				purgedFiles++;
			}
			await deleteIds(deps.client, collection, orphanIds);
			for (const id of orphanIds) collectedIds.add(id);
			report.orphan_files_purged = purgedFiles;
			if (empty.length > 0) {
				warnings.push(
					`orphan_gc_no_points: ${empty.length} planned file(s) had no content point under the native ` +
					`path form and were NOT counted as purged (sample: ${empty.slice(0, 3).join(', ')}) (#5885).`
				);
			}
		} catch (error) {
			warnings.push(
				`orphan_gc_purge_failed: the orphan purge did not run to completion — it stopped on ${collection} ` +
				`(${describeErrorWithCause(error)}); a delete batch of up to 500 points may already have gone, and ` +
				`neither orphan_files_purged nor points_deleted counts it. The cache points this pass wrote stand ` +
				`and the purge is replanned on the next pass (#5885).`
			);
		}
	}
	report.points_deleted = collectedIds.size;

	if (report.batches_failed > 0) {
		// #5671 — a file whose blocks were all reused is done and cached without a
		// single point written: that pass moved forward, it did not fail.
		report.status = report.points_written > 0 || report.files_indexed > 0 ? 'partial' : 'failed';
	}
	report.elapsed_ms = Date.now() - startedAt;
	return report;
}
