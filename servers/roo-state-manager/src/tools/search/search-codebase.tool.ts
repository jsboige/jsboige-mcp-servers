/**
 * Outil MCP : codebase_search
 * Recherche sémantique dans les collections workspace Roo (code indexé)
 *
 * @version 1.0.0
 * @author #452 Phase 2 Implementation
 */

import { Tool } from '@modelcontextprotocol/sdk/types.js';
import { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { classifySearchError, formatClassifiedError, isNetworkErrorLike, isTimeoutLikeError } from './search-error-classifier.js';
import { getQdrantClient } from '../../services/qdrant.js';
import { resolveSearchClientTimeoutMs } from './search-client-timeout.js';
import { getCachedRoots, resolveWorkspace } from '../../utils/workspace-resolver.js';
import { listWsWriterPopulationPaths, probeDirectoryOnDisk, probeNamedPathOnDisk, type DirectoryProbe } from '../../services/code-index/git-visible.js';
import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'path';
import { ZOO_ELIGIBLE_EXTENSIONS, classifyZooPath, isZooSkippedDir } from '../../services/code-index/zoo-eligibility.js';
import { notebookCells } from '../../services/code-index/cover-chunker.js';
import {
	getCodebaseEmbeddingQueryClient,
	getCodebaseEmbeddingModel,
	resetCodebaseEmbeddingClient,
} from '../../services/code-index/embedding-client.js';
import {
	resolveSupplementCollection,
	searchSupplement,
	supplementCollectionPresent,
} from '../../services/code-index/supplement-index.js';
// #4736 P1: the ws-* naming/resolution contract lives in the service layer now —
// the reader imports it (this is the ONE function set the future writer uses too),
// and re-exports every moved name below so existing consumers keep resolving.
import {
	getWorkspaceCollectionName,
	getWorkspaceCollectionVariants,
	getWorkspaceRootSignature,
	getCollectionSignature,
	isContentMatchLivenessEnabled,
	estimateCollectionLiveness,
	resolveVariantLivenessTimeout,
	resolveContentMatchSignatureTimeout,
	selectVariantCollection,
	findCollectionByContent,
	isWriterSignalEnabled,
	resolveWriterProbeTimeout,
	probeWsWriterSentinel,
	CONTENT_MATCH_MIN_JACCARD,
	CONTENT_MATCH_MIN_OVERLAP,
	CONTENT_MATCH_MAX_CANDIDATES,
	type VariantCandidate,
	type VariantSelection,
	type WsWriterSignal,
} from '../../services/code-index/collection-naming.js';
import { listGitAncestors, type GitAncestor } from '../../services/code-index/git-ancestry.js';
import { findLiveTwin, type LiveTwinMatch } from '../../services/code-index/live-twin.js';
import { buildNameAnchorReport, fetchNamedChunks, NAME_ANCHOR_SCORE, resolveNameAnchors, type NamedChunk } from './name-anchors.js';
import { wordShares, withWordSignal } from './word-signal.js';
import { filenameAnchorOnDisk, filenameAnchorsOf, filePathMatchesFilenameAnchor, filesNamedByAnchors, namedPathOf, type FilenameAnchor } from './filename-anchors.js';

export {
	getWorkspaceCollectionName,
	getWorkspaceCollectionVariants,
	getWorkspaceRootSignature,
	getCollectionSignature,
	isContentMatchLivenessEnabled,
	estimateCollectionLiveness,
	resolveVariantLivenessTimeout,
	resolveContentMatchSignatureTimeout,
	selectVariantCollection,
	findCollectionByContent,
	isWriterSignalEnabled,
	resolveWriterProbeTimeout,
	probeWsWriterSentinel,
};
export type { VariantCandidate, VariantSelection, WsWriterSignal } from '../../services/code-index/collection-naming.js';

/**
 * #2609/#2554 (rename-GC gap): the Roo/Zoo Code indexer (reference-only submodule
 * roo-code) lacks reliable garbage-collection of vectors whose source file was
 * renamed/moved/deleted. Surviving orphans make codebase_search return dead paths
 * (e.g. docs archived via `git mv`). Since the MCP only reads the ws-* collections,
 * we post-filter hits whose resolved filePath no longer exists on disk.
 *
 * Returns true if the file is reachable (keep the hit), false if it is a dead path
 * (filter out). Resolves relative payloads against the workspace root; absolute
 * payloads are checked as-is.
 */
function isFilePathReachable(filePath: string, workspaceRoot: string): boolean {
	try {
		const resolved = isAbsolute(filePath) ? filePath : join(workspaceRoot, filePath);
		return existsSync(resolved);
	} catch {
		// On any FS error, be permissive (don't nuke legitimate hits on edge cases).
		return true;
	}
}

/**
 * #5824: whether the directory a caller named in directory_prefix exists under
 * the workspace root. A misspelled directory name otherwise reads as an empty
 * or off-topic answer (measured 25/12 18:22Z: the wrong server directory kept
 * one `package.json` and the call read as a success). null when the check
 * itself fails — the response never asserts existence then.
 */
function isDirectoryPrefixOnDisk(prefixSegments: string[], workspaceRoot: string): boolean | null {
	try {
		const relative = prefixSegments.join('/');
		const resolved = isAbsolute(relative) ? relative : join(workspaceRoot, relative);
		return existsSync(resolved);
	} catch {
		return null;
	}
}

// #4736 P1: getWorkspaceCollectionName / getWorkspaceCollectionVariants moved to
// services/code-index/collection-naming.ts (the shared reader+writer contract) —
// re-exported above. Everything between that banner and withTransportRetry moved
// with them: the content-match constants, the workspace/collection signature
// readers, the liveness estimator, the variant selection and findCollectionByContent.

/**
 * Fallback: list all ws-* collections from Qdrant and return them.
 * Used when no hash variant matches, to handle unknown path formats.
 * #1085: The workspace path hashing is fragile across agents/environments.
 */
/**
 * #3344: bounded retry for transient transport failures on Qdrant calls.
 *
 * The reported failure signature: a single `fetch failed` on the FIRST Qdrant
 * call of a codebase_search, while a diagnose 2 minutes later is fully green —
 * i.e. a transient network event (connection pool race, TLS handshake hiccup),
 * not a backend outage. One retry after a short backoff absorbs exactly that
 * class; persistent failures still propagate to the classifier (which now
 * distinguishes client-failure from Qdrant-down via the /healthz probe).
 */
const TRANSPORT_RETRY_DELAY_MS = parseInt(process.env.QDRANT_TRANSPORT_RETRY_DELAY_MS || '400');

async function withTransportRetry<T>(fn: () => Promise<T>, retries = 1): Promise<T> {
	try {
		return await fn();
	} catch (err) {
		if (retries > 0 && isNetworkErrorLike(err)) {
			await new Promise(r => setTimeout(r, TRANSPORT_RETRY_DELAY_MS));
			return withTransportRetry(fn, retries - 1);
		}
		throw err;
	}
}

export async function listWorkspaceCollections(): Promise<string[]> {
	try {
		const qdrant = getQdrantClient();
		const response = await withTransportRetry(() => qdrant.getCollections());
		return response.collections
			.map((c: any) => c.name)
			.filter((name: string) => name.startsWith('ws-'));
	} catch (err) {
		// #2636: a Qdrant *outage* (network/TLS) must surface as qdrant_unreachable
		// via the outer classifier, not be folded into an empty list — which the caller
		// then reports as collection_not_found, masking the outage as a missing index.
		// #4736 P2: a TIMED-OUT listing must surface the same way
		// (qdrant_backend_slow) — the swallow used to turn it into
		// existing_collections: [] / "0 of 0 ws-* collections" while the
		// collections existed (measured on a cold Qdrant, 15/11).
		// A genuinely empty / 404 listing is still swallowed → [].
		if (isNetworkErrorLike(err) || isTimeoutLikeError(err)) throw err;
		return [];
	}
}

// ─── Content-match / liveness / variant-selection: moved (#4736 P1) ───────────
// The constants, signature readers, liveness estimator, variant selection and
// findCollectionByContent now live in services/code-index/collection-naming.ts,
// imported and re-exported above — one contract for reader and writer.

/** Liveness ratio of the RESOLVED collection below which the response warns (stale twin). */
const CONTENT_MATCH_LIVENESS_WARN_RATIO = parseFloat(process.env.CONTENT_MATCH_LIVENESS_WARN_RATIO || '0.5');
const VARIANT_LIVENESS_PROBE_TIMEOUT_MS = resolveVariantLivenessTimeout(process.env.VARIANT_LIVENESS_PROBE_TIMEOUT_MS);
/** #4863: bounds each ws-writer sentinel probe (shared with the probe module's env contract). */
const WRITER_SENTINEL_PROBE_TIMEOUT_MS = resolveWriterProbeTimeout(process.env.WRITER_SENTINEL_PROBE_TIMEOUT_MS);

/**
 * #5655: a claimed corpus whose LAST writer pass is older than this is flagged.
 * The sentinel's `since` is rewritten at every non-dry pass (claimWsWriter, now()),
 * so its age is the age of the last writer pass — `claimed` alone says nothing
 * about freshness (a corpus 15 days old was served without a word about its age).
 */
const WRITER_AGE_WARN_HOURS = 48;

/**
 * #5655: milliseconds since the last writer pass recorded in the ws-writer
 * sentinel, or null when `since` is missing / unparsable — an unknown age is
 * never read as a fresh one.
 */
function writerPassAgeMs(signal: Pick<WsWriterSignal, 'since'>, nowMs: number = Date.now()): number | null {
	const sinceMs = Date.parse(signal.since ?? '');
	return Number.isFinite(sinceMs) ? nowMs - sinceMs : null;
}

/**
 * #5655: the exact call that re-indexes a frozen (WRITER-LESS) or stale corpus.
 * `index_code_ws` is a dry run by default; the report is read, then the same
 * call with `dry_run:false` writes. `hash_path_prefix` is the absolute writer
 * path prefix Zoo hashed under (the reference corpus: d:\dev\roo-extensions).
 */
function writerRemedy(workspace: string): string {
	return `roosync_indexing(action:"index_code_ws", workspace:"${workspace}", hash_path_prefix:"<path as it was hashed>") — a dry run by default: read its report, then call it again with dry_run:false to write. hash_path_prefix is the absolute writer path prefix Zoo hashed under (on the reference corpus: d:\\dev\\roo-extensions); a wrong prefix is refused by evidence.`;
}

/**
 * What to do about a corpus that holds a part of the workspace. `activeWriter` = the seat
 * whose loop still passes: it adds what is missing by itself, a part at each pass (the
 * notebooks of roo-extensions#6085 take days), so the reader has nothing to start.
 */
export function partialCorpusWarning(
	collection: string,
	coverage: { indexed_files: number; eligible_files: number; coverage_ratio: number; warn_threshold: number },
	activeWriter: string | null,
): string {
	return `collection ${collection} is PARTIAL: ${coverage.indexed_files}/${coverage.eligible_files} eligible workspace files indexed (ratio ${coverage.coverage_ratio} < ${coverage.warn_threshold}). Files absent from the corpus cannot be retrieved by any ranking: use Grep for them. ` + (activeWriter
		? `Nothing to repair here: the seat that writes this collection, ${activeWriter}, adds what is missing in the background, a part at each pass, and a new kind of file can take days. Report it to that seat only when the count has not moved for a day.`
		: 'Only the seat that writes this collection can complete it; a second index on the same path writes into the same collection.');
}

// ─── #4880: the content-match resolution cache ────────────────────────────────
// Measured ai-01, 23/11 13:20Z (read-only): for the workspace `d:/roo-extensions` NO
// `ws-*` collection matches any of the 4 hash spellings (each answers 404 in <30 ms),
// so EVERY codebase_search runs the content-match fallback. That fallback probes up to
// 64 candidates SERIALLY (one 200-point payload-only scroll each); on a cold Qdrant the
// 3 largest collections each burned the 15 000 ms client timeout (15 014 / 15 006 /
// 15 002 ms) while the others answered in ~10 ms — ~47 s in total, so the call hit its
// 50 s deadline (`qdrant_backend_slow`, phase `content_match_fallback`). A warm pass
// took 6.3 s and resolved by `content-match` — but NOTHING cached the resolution, so
// every later call re-paid the whole sweep.
//
// This cache holds the RESOLUTION (the collection name + its content-match details) per
// workspace: the next search skips listWorkspaceCollections, the getCollection ranking
// loop and findCollectionByContent entirely and serves the same collection.
//
// Only a SUCCESSFUL resolution is cached — a miss or an error is never cached, and an
// expired entry is dropped on read. If the cached collection later answers 404, the
// entry is deleted so the next search sweeps again instead of serving a dead name.

/** TTL of the resolution cache — `0` disables it (kill-switch). Read at call time. */
export function resolveContentMatchCacheTtlMs(raw: string | undefined): number {
	const t = Number.parseInt(raw ?? '600000', 10);
	// A negative or unparsable value falls back to the default: the cache is an
	// optimisation — an env typo must never silently disarm it. `0` is the explicit
	// kill-switch (the pre-#4880 behaviour: every search re-pays the sweep).
	if (!Number.isFinite(t) || t < 0) return 600000;
	return t;
}

/** Cache key: the workspace path, normalised (lowercase, forward slashes, no trailing slash). */
export function contentMatchCacheKey(workspace: string): string {
	return workspace.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/** The `content_match` block of a codebase_search response. */
export interface ContentMatchDetails {
	jaccard: number; jaccard_threshold: number;
	overlap?: number; overlap_threshold?: number;
	shared_discriminant_dirs?: number; accepted_via?: 'jaccard' | 'overlap' | 'writer';
	selection_basis?: 'score' | 'liveness' | 'writer';
	liveness_ratio?: number; liveness_checked_paths?: number;
	liveness_flipped_selection?: boolean;
	writer: WsWriterSignal | null | undefined;
	writer_flipped_selection?: boolean;
	/** #4880: candidates the sweep could not probe (their signature scroll was cold). */
	unprobed_candidates?: number;
	/** #4880: this resolution came from the cache — the sweep was NOT re-run. */
	cached?: boolean;
	/** #6074: the writer-less collection this path hashes to, left for the live one. */
	left_frozen_collection?: string;
}

/** The `content_match` block of an accepted match. */
function toContentMatchDetails(contentMatch: LiveTwinMatch): ContentMatchDetails {
	// #2554/#2766: report BOTH metrics so observability shows how the match was
	// made — Jaccard alone would hide that an inflated workspace matched via overlap.
	// #2609 follow-up (ai-01, 2026-09-30): also NAME the criterion that accepted.
	// A live probe read `jaccard: 0.167 < threshold 0.6` alongside
	// resolved_by=content-match as self-contradictory — it isn't (the
	// overlap/containment path accepted), but the reader had to re-derive the
	// gate from source to know that. accepted_via says it in one field — as
	// the service computes it, a writer second chance included (#5443).
	return {
		jaccard: contentMatch.jaccard,
		jaccard_threshold: CONTENT_MATCH_MIN_JACCARD,
		overlap: contentMatch.overlap,
		overlap_threshold: CONTENT_MATCH_MIN_OVERLAP,
		shared_discriminant_dirs: contentMatch.sharedDiscriminants,
		accepted_via: contentMatch.accepted_via,
		// #2609 grain 3: what selected the served collection among accepted
		// candidates — liveness (share of sampled paths alive under this
		// workspace) or structural score — plus the winner's liveness numbers.
		selection_basis: contentMatch.selection_basis,
		...(contentMatch.liveness ? {
			liveness_ratio: Math.round(contentMatch.liveness.ratio * 1000) / 1000,
			liveness_checked_paths: contentMatch.liveness.checked,
		} : {}),
		...(contentMatch.liveness_flipped_selection ? { liveness_flipped_selection: true } : {}),
		writer: contentMatch.writer,
		...(contentMatch.writer_flipped_selection ? { writer_flipped_selection: true } : {}),
		// #4880: candidates the sweep could not probe (cold signature
		// scroll) — the match was found WITHOUT them, so the reader
		// knows the sweep was partial.
		unprobed_candidates: contentMatch.unprobed_candidates ?? 0,
	};
}

/**
 * #5825: a resolution that came from a GIT ANCESTOR of the requested root (its
 * main worktree, or the superproject listing it) — what the cached entry restores.
 */
export interface AncestorResolution {
	/** The checkout whose collection serves the request. */
	root: string;
	relation: GitAncestor['relation'];
	/** The requested root's location inside `root`, forward slashes — '' for a worktree of the root itself. */
	pathPrefix: string;
	/** The chain from the requested root down to `root`, nearest first. */
	via: string[];
	/** How the ancestor's OWN collection resolved: its hash ladder, or its content-match. */
	servedBy: 'hash' | 'content-match';
}

/** Per-workspace cache of a SUCCESSFUL resolution: the root's own content-match, or a git ancestor's collection. */
const contentMatchCache = new Map<string, { name: string; details?: ContentMatchDetails; ancestor?: AncestorResolution; expiresAt: number }>();
/**
 * Upper bound on the cache size. The workspace fleet is small, but the key comes
 * from the CALLER — an unbounded map keyed by a caller-supplied path must not
 * grow forever. The oldest entries are dropped first (the Map preserves
 * insertion order).
 */
const CONTENT_MATCH_CACHE_MAX_ENTRIES = 128;

/** Test hook — clears the resolution cache between suites. */
export function _resetContentMatchCacheForTests(): void {
	contentMatchCache.clear();
}

/** Reads a live cache entry (null = miss, expired entries are dropped). */
function readContentMatchCache(key: string): { name: string; details?: ContentMatchDetails; ancestor?: AncestorResolution } | null {
	const ttlMs = resolveContentMatchCacheTtlMs(process.env.CONTENT_MATCH_RESOLUTION_CACHE_TTL_MS);
	if (ttlMs <= 0) return null; // kill-switch
	const entry = contentMatchCache.get(key);
	if (!entry) return null;
	if (entry.expiresAt <= Date.now()) {
		contentMatchCache.delete(key);
		return null;
	}
	return { name: entry.name, details: entry.details, ancestor: entry.ancestor };
}

/** Stores a successful resolution. Misses and errors never reach this. */
function writeContentMatchCache(key: string, name: string, details?: ContentMatchDetails, ancestor?: AncestorResolution): void {
	const ttlMs = resolveContentMatchCacheTtlMs(process.env.CONTENT_MATCH_RESOLUTION_CACHE_TTL_MS);
	if (ttlMs <= 0) return; // kill-switch
	contentMatchCache.set(key, { name, details: details ? { ...details } : undefined, ancestor, expiresAt: Date.now() + ttlMs });
	if (contentMatchCache.size <= CONTENT_MATCH_CACHE_MAX_ENTRIES) return;
	// Over the cap: the expired entries first, then the oldest (the Map preserves
	// insertion order). The cache is an optimisation — dropping an entry only
	// costs the next search one sweep.
	const now = Date.now();
	for (const [k, v] of contentMatchCache) {
		if (v.expiresAt <= now) contentMatchCache.delete(k);
	}
	for (const k of contentMatchCache.keys()) {
		if (contentMatchCache.size <= CONTENT_MATCH_CACHE_MAX_ENTRIES) break;
		contentMatchCache.delete(k);
	}
}

/**
 * #4880: true when an error says THIS collection is GONE (404 / not found).
 *
 * Deliberately narrow: an unrelated "model not found" (the embedder) must not drop
 * the cached resolution, and a 404 that names no collection is not this
 * collection's fault either.
 */
function isCollectionGoneError(error: unknown, collectionName: string): boolean {
	const status = (error as any)?.status ?? (error as any)?.code ?? (error as any)?.response?.status;
	if (status === 404) return true;
	const message = error instanceof Error ? error.message : String(error);
	if (!/not found|does not exist|doesn't exist/i.test(message)) return false;
	return message.includes(collectionName) || /collection/i.test(message);
}

/**
 * #4880: one diagnostic signature scroll, BOUNDED. Same Promise.race +
 * clearTimeout-on-both-exits shape as the variant-liveness probe: the losing setTimeout
 * of a race must not stay pending for the full bound on every collection. A collection
 * that exceeds the bound reads like an unreadable one (no top_dirs) — never like a
 * collection without top-level dirs.
 */
async function boundedDiagnosticSignature(
	qdrant: any,
	collectionName: string,
	timeoutMs: number
): Promise<{ dirs: Set<string>; paths: string[] } | null> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<null>(r => {
		timer = setTimeout(() => r(null), timeoutMs);
	});
	const read: Promise<{ dirs: Set<string>; paths: string[] } | null> =
		Promise.resolve(getCollectionSignature(qdrant, collectionName)).catch(() => null);
	return Promise.race([read, timeout]).then(
		v => { clearTimeout(timer); return v; },
		() => { clearTimeout(timer); return null; },
	);
}

// ─── #2609 V2(c)(b): partial-collection detection at resolution time ──────────
// V2(b) verdict (c.5869551111): the served collection ws-d2ffdbaa832aed16 was
// PARTIAL (883/5013 files, src/tools/roosync absent) yet hash-matched and was
// served as-is — the L1 content fallback only fires on a hash miss or an EMPTY
// hash match. No ranking lever can surface a file absent from the corpus, so
// V2(c)(b) makes the state visible at resolution time: count distinct indexed
// files, count eligible files on disk, expose `coverage` + `coverage_warning`
// below a named threshold so callers can propose a reindex instead of reading
// silence as coverage.

/** Warn when distinct indexed files / eligible disk files falls below this ratio. */
const COVERAGE_WARN_RATIO = parseFloat(process.env.CODEBASE_COVERAGE_WARN_RATIO || '0.8');
/** Largest answer asked of the facet count; a collection with more files is not measured. */
const COVERAGE_FACET_LIMIT = 200_000;
/**
 * Without a `filePath` index the count has to read every point, so it runs only on a small
 * collection (5 requests at most). On ai-01, 22/12 (#5641), walking the large ones page by
 * page was 81 % of the engine's scrolls: up to 1,200 requests and 302 s per walk.
 */
const COVERAGE_SCROLL_LIMIT = 10_000;
const COVERAGE_SCROLL_MAX_POINTS = 50_000;
/**
 * #5877: `type: metadata` points are not files. The ws-writer keeps one checkpoint per file
 * (source rsm-ws-writer-cache) carrying the file's `filePath` with forward slashes where the
 * content points carry native separators — counted, every file read twice (coverage ≈ 2 on
 * ai-01, 27/12) and a half-empty index passed for complete.
 */
const COVERAGE_FILE_FILTER = {
	must_not: [{ key: 'type', match: { value: 'metadata' } }],
};
/** Per-collection TTL, for a count that failed too: it is never re-paid per search. */
const COVERAGE_CACHE_TTL_MS = parseInt(process.env.CODEBASE_COVERAGE_CACHE_TTL_MS || '900000', 10);
/**
 * Extensions the Zoo indexer parses — the denominator's eligible set. #4352: Zoo 3.92's
 * rules (extensions and skipped directories) live in services/code-index/zoo-eligibility.ts,
 * shared with the blind-spot report (`not_indexed_by_design`).
 */
const COVERAGE_ELIGIBLE_EXTENSIONS = ZOO_ELIGIBLE_EXTENSIONS;
const NOTEBOOK_RE = /\.ipynb$/i;
/**
 * #2609 V2(c)(b) follow-up (ai-01, 2026-09-30): the denominator must mirror what the
 * Roo/Zoo indexer can actually parse. Its DIRS_TO_IGNORE (roo-code/src/services/glob/
 * constants.ts) skips EVERY hidden directory (the ".*" pattern) plus an explicit list —
 * and does NOT skip compiled dirs: bare `build/`, `build-<hash>/` and `build-out/` ARE
 * indexed (measured ai-01 2026-09-30: ~1400 build-vintage and build-out files in a 10k-point
 * corpus sample, ZERO dotdir paths). The previous MCP list skipped build dirs the
 * numerator counts, and counted `.claude/worktrees/**` — 8390 of D:/roo-extensions'
 * 17992 "eligible" files (47%, 3 agent worktrees) that no indexer ever descends into —
 * so coverage read 0.348 where the indexer-aligned ratio is ~0.60. Same semantics as
 * the indexer: hidden dirs + its explicit names, plus its two path patterns expressed
 * as (parent, name) pairs.
 */
const isCoverageSkippedDir = isZooSkippedDir;

/** Shape of the `coverage` block exposed in the search response. */
export type CoverageInfo = {
	indexed_files: number;
	eligible_files: number;
	coverage_ratio: number;
	warn_threshold: number;
	below_threshold: boolean;
	/** #4352: git-visible text files Zoo never indexes; lifted to the response's top level. */
	not_indexed_by_design?: BlindSpotInfo;
};

/** Git-visible text files outside the Zoo index by design, counted per kind (`.ps1`, `hidden-dir`…). */
export type BlindSpotInfo = { files: number; kinds: Record<string, number> };

/** The number of distinct indexed files, or why it was not measured — never a lower bound. */
type IndexedFileCount = { files: number } | { unmeasured: string };

/**
 * Distinct-file count of a collection (#5641). With a `keyword` index on `filePath` it is one
 * facet request: 25-176 ms on 61 k to 554 k points, ai-01 22/12. Both paths count content
 * points only (`COVERAGE_FILE_FILTER`, #5877).
 */
async function countIndexedFiles(qdrant: any, collectionName: string): Promise<IndexedFileCount> {
	try {
		const info: any = await qdrant.getCollection(collectionName);
		const points: number = info?.points_count ?? 0;
		const index: any = info?.payload_schema?.filePath;
		if (index?.data_type === 'keyword') {
			// A complete collection still holds a few points without a filePath (the writers'
			// sentinels), absent from the keyword index: hence the 1 % tolerated here. Metadata
			// points that DO carry one are excluded by the filter below (#5877).
			if (index.points < points * 0.99) {
				return { unmeasured: `the filePath index covers ${index.points} of ${points} points` };
			}
			const facet: any = await qdrant.facet(collectionName, {
				key: 'filePath',
				limit: COVERAGE_FACET_LIMIT,
				filter: COVERAGE_FILE_FILTER,
			});
			return facet.hits.length < COVERAGE_FACET_LIMIT
				? { files: facet.hits.length }
				: { unmeasured: `more than ${COVERAGE_FACET_LIMIT} distinct files` };
		}
		if (points > COVERAGE_SCROLL_MAX_POINTS) {
			return { unmeasured: `no keyword index on filePath, and ${points} points are too many to read one by one` };
		}
		const files = new Set<string>();
		let offset: any = undefined;
		for (let read = 0; read < COVERAGE_SCROLL_MAX_POINTS; read += COVERAGE_SCROLL_LIMIT) {
			const result: any = await qdrant.scroll(collectionName, {
				limit: COVERAGE_SCROLL_LIMIT,
				...(offset !== undefined && offset !== null ? { offset } : {}),
				filter: COVERAGE_FILE_FILTER,
				with_payload: { include: ['filePath'] },
				with_vector: false,
			});
			for (const p of result?.points || []) {
				const fp = p?.payload?.filePath;
				if (fp) files.add(String(fp));
			}
			offset = result?.next_page_offset;
			if (offset === undefined || offset === null) return { files: files.size };
		}
		return { unmeasured: `the collection grew past ${COVERAGE_SCROLL_MAX_POINTS} points while it was read` };
	} catch (error) {
		return { unmeasured: `the count failed: ${error instanceof Error ? error.message : String(error)}` };
	}
}

/** Eligible-file count of the workspace on disk (the denominator). 0 = unreadable/empty. */
function countEligibleWorkspaceFiles(workspaceRoot: string): number {
	try {
		let count = 0;
		// Two guards so a pathological (or mocked, path-blind) readdirSync cannot
		// turn the walk into unbounded work: a depth cap AND a total-entry budget.
		// A depth cap alone is NOT enough — a path-blind mock replays the same
		// directory listing at every level, which multiplies into an exponential
		// tree (3 dirs ^ depth 32) and OOMs the worker; the entry budget caps the
		// multiplication itself. Real repos sit orders of magnitude below both.
		const COVERAGE_WALK_MAX_DEPTH = 32;
		const COVERAGE_WALK_MAX_ENTRIES = 100_000;
		let budget = COVERAGE_WALK_MAX_ENTRIES;
		const walk = (dir: string, depth: number, parentName: string | null): void => {
			if (depth > COVERAGE_WALK_MAX_DEPTH || budget <= 0) return;
			const entries = readdirSync(dir, { withFileTypes: true });
			for (const e of entries) {
				if (--budget <= 0) return;
				if (e.isDirectory()) {
					if (!isCoverageSkippedDir(e.name, parentName)) walk(join(dir, e.name), depth + 1, e.name);
				} else if (typeof e.isFile === 'function' && e.isFile() && COVERAGE_ELIGIBLE_EXTENSIONS.has(extname(e.name).toLowerCase())) {
					count++;
				}
			}
		};
		walk(workspaceRoot, 0, null);
		return count;
	} catch {
		return 0;
	}
}

/**
 * #4352: Zoo lists files with ripgrep, which honours `.gitignore`; the disk walk does not.
 * Measured on ai-01, 25/10: the walk finds 10,856 eligible files under D:/roo-extensions,
 * git sees 7,604, and 7,017 of the 7,018 files indexed in ws-59e7574de63c6e62 are among
 * those 7,604 (none under a gitignored `build-*` dir). In a git workspace the denominator
 * is therefore the git-visible set: tracked files plus untracked
 * files that are not ignored. Zoo also skips files over 1 MB; no eligible tracked file
 * was that large, so the size is not checked. Null = not a git workspace (walk instead).
 *
 * The same listing also counts the blind spots: text files Zoo never indexes (596 `.ps1`,
 * 334 files under `.claude/`, `.roo/`, `.github/`, 92 `.mjs`/`.cjs`… on roo-extensions,
 * 25/10). No ranking can return them, so the response names them instead of letting an
 * agent read the silence as absence.
 */
async function countGitVisibleFiles(workspaceRoot: string): Promise<{ eligible: number; blindSpots: BlindSpotInfo } | null> {
	try {
		// #4352 (a3): the git listing lives in services/code-index/git-visible.ts —
		// the supplement index selects from the SAME list, so the two cannot drift on
		// what "git-visible" means. #2609: same population as the `ws-` writer —
		// the parent's files plus the populated first-hand submodule(s), no other.
		const paths = await listWsWriterPopulationPaths(workspaceRoot);
		if (paths === null || paths.length === 0) return null;
		let eligible = 0;
		const blindSpots: BlindSpotInfo = { files: 0, kinds: {} };
		for (const p of paths) {
			const kind = classifyZooPath(p);
			if (kind === 'eligible') eligible++;
			else if (kind !== null) {
				blindSpots.files++;
				blindSpots.kinds[kind] = (blindSpots.kinds[kind] || 0) + 1;
			}
		}
		return { eligible, blindSpots };
	} catch {
		return null;
	}
}

/**
 * Pure coverage arithmetic — the 883/5013 shape measured on ws-d2ffdbaa832aed16
 * at V2(b) time. Returns null when the ratio is undecidable (no denominator).
 */
export function evaluateCoverage(indexedFiles: number, eligibleFiles: number, threshold: number = COVERAGE_WARN_RATIO): CoverageInfo | null {
	if (!Number.isFinite(indexedFiles) || !Number.isFinite(eligibleFiles) || eligibleFiles <= 0) return null;
	const ratio = indexedFiles / eligibleFiles;
	return {
		indexed_files: indexedFiles,
		eligible_files: eligibleFiles,
		coverage_ratio: Math.round(ratio * 1000) / 1000,
		warn_threshold: threshold,
		below_threshold: ratio < threshold,
	};
}

/** One coverage read: `info` is null when undecidable; `unmeasured` says why the count is missing. */
type CoverageRead = { info: CoverageInfo | null; unmeasured?: string };

/** Per-collection coverage cache (module-level, TTL-bounded). */
const coverageCache = new Map<string, { value: CoverageRead; expiresAt: number }>();

// ─── #2609 V2 follow-up (ai-01, 2026-09-30): overlapping-window merge at ranking ──
// The indexer stores overlapping windows as SEPARATE chunks — measured live, golden
// q3 re-run: build-out/compare-config.js rendered windows 183-213 and 184-214 took
// ranks 2-3 BOTH (same logical passage twice, two of five slots, while the defining
// source sat outside the top-5). The stored chunks were ADJACENT single lines (198,
// 199) that each EXPANDED to an overlapping block — so the merge must compare the
// EXPANDED block ranges (the `range` the caller precomputes), not the stored lines:
// 198 and 199 do not intersect. Merging before the per-file cap lets the freed budget
// backfill with a distinct file instead of a near-duplicate echo.

/**
 * Drops same-logical-file hits whose line ranges strictly intersect, keeping the
 * higher-scored window of each cluster.
 * PRECONDITION: `hits` sorted by score descending (the caller sorts before capping).
 * Hits with `range: null` (no usable lines) are kept as-is — the per-file cap still
 * bounds them.
 */
export function dropOverlappingWindows<T extends { point: any; score: number; range: { s: number; e: number } | null }>(
	hits: T[],
	capKeyOf: (filePath: string) => string,
): { kept: T[]; merged: number } {
	const kept: T[] = [];
	const rangesByCapKey = new Map<string, Array<{ s: number; e: number }>>();
	let merged = 0;
	for (const hit of hits) {
		const { s, e } = hit.range ?? {};
		if (typeof s !== 'number' || typeof e !== 'number') {
			kept.push(hit);
			continue;
		}
		const key = capKeyOf(String(hit.point?.payload?.filePath || ''));
		const ranges = rangesByCapKey.get(key);
		if (ranges?.some(r => s <= r.e && r.s <= e)) {
			merged++;
			continue;
		}
		if (ranges) ranges.push({ s, e });
		else rangesByCapKey.set(key, [{ s, e }]);
		kept.push(hit);
	}
	return { kept, merged };
}

/**
 * #4352: drops same-logical-file hits whose chunk text is identical (whitespace-normalised)
 * to a higher-scored hit's, wherever they sit in the file. Measured on ai-01, 25/10: one JSON
 * file repeats the same title line at 5 places, and the per-file cap's backfill gave it 5 of
 * 6 slots with the same snippet. Disjoint ranges, so dropOverlappingWindows keeps them all.
 * PRECONDITION: `hits` sorted by score descending.
 */
export function dropIdenticalChunks<T extends { point: any; score: number }>(
	hits: T[],
	capKeyOf: (filePath: string) => string,
): { kept: T[]; merged: number } {
	const kept: T[] = [];
	const seen = new Set<string>();
	let merged = 0;
	for (const hit of hits) {
		const text = String(hit.point?.payload?.codeChunk ?? '').replace(/\s+/g, ' ').trim();
		if (!text) { kept.push(hit); continue; }
		const key = `${capKeyOf(String(hit.point?.payload?.filePath || ''))}\u0000${text}`;
		if (seen.has(key)) { merged++; continue; }
		seen.add(key);
		kept.push(hit);
	}
	return { kept, merged };
}

/** A test file, by its path: demoted by TEST_FILE_MALUS, last choice of a name anchor (#6080). */
const TEST_FILE_RE = /[\\/]__tests__[\\/]|\.test\.|\.spec\.|(^|[\\/])tests[\\/]manual[\\/]|(^|[\\/])test_[^\\/]*\.py$|(^|[\\/])[^\\/]*_test\.py$/;

/**
 * A pool hit after the range pre-pass — the shape both merges and the cap walk read.
 * `expanded` is the block expansion when one applied (the renderer reuses it, never recomputes).
 */
export type RangedHit = {
	point: any;
	score: number;
	expanded: ReturnType<typeof expandHitBlock>;
	range: { s: number; e: number } | null;
	/** #5990, #6080: pinned by something the query names — no malus, no cosine in `score`. */
	anchored?: boolean;
	/** #5990: what the query names is the file, in full — rendered as `filename_match`. */
	byFilename?: boolean;
	/** #6080: the stems and identifiers that pin the hit — rendered as `name_match`. */
	named?: string[];
};

/**
 * #5820 PR 2 (decision ai-01, 2026-12-27): the range pre-pass, both merges and the per-file
 * cap walk, run on a PREFIX of the sorted pool that grows until the page is full.
 *
 * Why a prefix yields the page of the whole pool. Each step — the overlap merge, the
 * identical-text merge, the cap walk — only ever KEEPS a hit or DROPS it, reading nothing but
 * the hits before it; nothing is reordered. The walk over a prefix is thus the head of the
 * walk over the pool: `picked` and both merge counters of the pool EXTEND those of every
 * prefix. Once a prefix holds `limit` picked hits, the leftovers backfill of the pool has
 * nothing left to add (it runs only while `picked` is short) and the first `limit` picked hits
 * are already final — no hit beyond the prefix can enter, move or evict one of them. Short of
 * that the prefix is extended; at the end of the pool this IS the whole-pool walk.
 *
 * `rangeOf` is the costly step (a block expansion reads the file): it runs once per examined
 * hit and never for the rest. The two counters are those of the examined prefix — hits past a
 * full page are never looked at, so their echoes are not counted.
 *
 * PRECONDITION: `sorted` sorted by score descending (the caller sorts before capping).
 */
export function selectRankedHits<T extends { point: any; score: number }>(
	sorted: T[],
	limit: number,
	rangeOf: (hit: T) => RangedHit,
	mergeKeyOf: (filePath: string) => string,
	capKeyOf: (filePath: string) => string,
	maxChunksPerFile: number,
): { ranked: RangedHit[]; examined: number; backfilled: number; overlappingMerged: number; identicalMerged: number } {
	const prefix: RangedHit[] = [];
	let overlappingMerged = 0;
	let identicalMerged = 0;
	let picked: RangedHit[] = [];
	let leftovers: RangedHit[] = [];
	// First lot: the page itself. Then half again as much: each round replays the merges and the
	// cap walk on the prefix (no file read) and takes up to half again as many hits, which bounds
	// that replay to three times the examined length whatever the page has to skip.
	for (let lot = Math.min(sorted.length, limit); ; lot = Math.min(sorted.length, Math.ceil(lot * 1.5))) {
		while (prefix.length < lot) prefix.push(rangeOf(sorted[prefix.length]));
		const { kept: windowDeduped, merged: overlapping } = dropOverlappingWindows(prefix, mergeKeyOf);
		const { kept: deduped, merged: identical } = dropIdenticalChunks(windowDeduped, mergeKeyOf);
		overlappingMerged = overlapping;
		identicalMerged = identical;
		picked = [];
		leftovers = [];
		const perFileCount = new Map<string, number>();
		for (const a of deduped) {
			const capKey = capKeyOf(String(a.point.payload.filePath || ''));
			if ((perFileCount.get(capKey) || 0) < maxChunksPerFile) {
				picked.push(a);
				perFileCount.set(capKey, (perFileCount.get(capKey) || 0) + 1);
			} else {
				leftovers.push(a);
			}
		}
		if (picked.length >= limit || lot >= sorted.length) break;
	}
	const withinCap = picked.length;
	for (const a of leftovers) {
		if (picked.length >= limit) break;
		picked.push(a);
	}
	return {
		ranked: picked.slice(0, limit),
		examined: prefix.length,
		backfilled: Math.max(0, picked.length - withinCap),
		overlappingMerged,
		identicalMerged,
	};
}

/**
 * #6091: the score a candidate must exceed to enter the page. On a full page it is the last
 * hit's own. A page short of `limit`, or completed with a third hit of a file (the backfill),
 * takes any candidate that reaches `minScore`: the floor is `minScore`.
 *
 * A candidate the vector query did not return has a raw score at most the lot's last one, and a
 * malus only lowers it: on its similarity, it cannot enter the page while that last raw score is
 * at or under the floor. Above it, it can: the lot was cut too early to answer. What the words it
 * shares with the query would add (#5564) is not known without reading it, and is not claimed.
 */
export function pageFloor(
	page: { ranked: { score: number }[]; backfilled: number },
	limit: number,
	minScore: number,
): number {
	if (page.ranked.length < limit || page.backfilled > 0) return minScore;
	return page.ranked[page.ranked.length - 1].score;
}

/** Test hook — clears the TTL cache between suites. */
export function clearCoverageCache(): void {
	coverageCache.clear();
	coverageInFlight.clear();
}

/** Orchestrates the resolution-time coverage check (cache → count → disk walk). */
async function computeCollectionCoverage(qdrant: any, collectionName: string, workspaceRoot: string): Promise<CoverageRead> {
	const cached = coverageCache.get(collectionName);
	if (cached && cached.expiresAt > Date.now()) return cached.value;
	const remember = (value: CoverageRead): CoverageRead => {
		coverageCache.set(collectionName, { value, expiresAt: Date.now() + COVERAGE_CACHE_TTL_MS });
		return value;
	};
	const indexed = await countIndexedFiles(qdrant, collectionName);
	if ('unmeasured' in indexed) return remember({ info: null, unmeasured: indexed.unmeasured });
	const gitVisible = await countGitVisibleFiles(workspaceRoot);
	const eligible = gitVisible?.eligible ?? countEligibleWorkspaceFiles(workspaceRoot);
	if (eligible <= 0) return { info: null }; // workspace not on disk here — ratio undecidable
	const info = evaluateCoverage(indexed.files, eligible);
	if (info && gitVisible && gitVisible.blindSpots.files > 0) info.not_indexed_by_design = gitVisible.blindSpots;
	return remember({ info });
}

/**
 * #4352: the count starts before the search and is read after it, within a short wait, so a
 * slow engine never holds the answer; a count still running is reported as pending and fills
 * the cache for the next search.
 * Concurrent searches on one collection share the same count.
 */
const coverageInFlight = new Map<string, Promise<CoverageRead>>();

function startCollectionCoverage(qdrant: any, collectionName: string, workspaceRoot: string): Promise<CoverageRead> {
	const running = coverageInFlight.get(collectionName);
	if (running) return running;
	const started = computeCollectionCoverage(qdrant, collectionName, workspaceRoot)
		.catch((): CoverageRead => ({ info: null }))
		.finally(() => coverageInFlight.delete(collectionName));
	coverageInFlight.set(collectionName, started);
	return started;
}

/** The result of `work` if it settles within `ms`, `undefined` if still running. */
async function settleWithin<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const stillRunning = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), ms); });
	try {
		return await Promise.race([work, stillRunning]);
	} finally {
		clearTimeout(timer);
	}
}

// ─── #4352 (a3): supplement collection (files Zoo never indexes) ─────────────
// The second corpus: `sup-<hash of the normalised origin URL>`, written by exactly
// one lane (see services/code-index/supplement-index.ts). It is queried with the
// SAME query vector as the main collection, in parallel with it, and its hits go
// through the identical maluses, per-file cap and dedup — a supplement hit is not
// a privileged hit, it is a hit that would otherwise not exist.
//
// Fail-open everywhere: no remote → no supplement; collection missing → no
// supplement; Qdrant unreachable for it → the search still answers, and the
// response says why the supplement contributed nothing instead of leaving a
// silent zero (a failed side corpus must never take the main corpus down).

type SupplementProbe = Promise<{ collection: string | null; error?: string }>;

/** Starts the workspace → collection resolution (git config fork + cache) early. */
function startSupplementProbe(workspaceRoot: string): SupplementProbe {
	return resolveSupplementCollection(workspaceRoot).then(
		(collection) => ({ collection }),
		(error) => ({ collection: null, error: error instanceof Error ? error.message : String(error) }),
	);
}

/** Awaits the probe, then queries the supplement collection; never throws. */
async function collectSupplementHits(
	qdrant: any,
	probe: SupplementProbe,
	workspaceRoot: string,
	queryVector: number[],
	options: { limit: number; minScore: number; directoryPrefix?: string; timeoutSec?: number },
): Promise<{ collection: string | null; points: any[]; error?: string }> {
	const { collection, error: resolveError } = await probe;
	if (!collection) return { collection: null, points: [], ...(resolveError ? { error: resolveError } : {}) };
	// #4352 review fix 1: a derived name is not an existence proof. Most repos
	// will never have a `sup-` collection — without this gate each search pays a
	// Qdrant query that 404s, the response announces `points: 0, error`, and the
	// blind-spot hint claims the files are "searched separately" when they are
	// not. Absence is cached 5 minutes like the remote probe; an ABSENT
	// collection yields no supplement block at all and the hint stays on Grep.
	// `error` is only for a collection that exists and whose query failed.
	const present = await supplementCollectionPresent(qdrant, workspaceRoot, collection);
	if (!present) return { collection: null, points: [] };
	const { points, error } = await searchSupplement(qdrant, collection, queryVector, options);
	return { collection, points, ...(error ? { error } : {}) };
}

/**
 * #2609 V2(c)(c): pin the build vintage that SERVES this response. The MCP host
 * runs the compiled server from a vintaged dir (build-<hex>/ — per #3713 the
 * served code legitimately lags the source tree), so two lanes can return
 * divergent rankings while both report success. Callers pinning this field can
 * compare probes across machines (ai-01 17:31Z input: its host served a
 * pre-V2(a) build while po-2025 served fresh code — same query, different code).
 */
export function getServedBuildId(): string {
	try {
		const entry = process.argv[1];
		if (!entry) return 'unknown';
		return basename(dirname(resolve(entry)));
	} catch {
		return 'unknown';
	}
}

/**
 * #4352 (a3): the embedding client moved to `services/code-index/embedding-client.ts`
 * so the supplement indexer writes vectors with the SAME model and endpoint this
 * search queries with. Two factories would drift silently: a writer without
 * EMBEDDING_API_BASE_URL embeds with a different model, and every hit it produces
 * is incomparable with the rest of the collection, with no error anywhere.
 * `resetCodebaseEmbeddingClient` stays exported from here — `config-reload.ts`
 * and its tests reach it through this module.
 */
export { resetCodebaseEmbeddingClient };

// ─── #3279 Circuit-breaker for embedding API failures ─────────────────────
// When the embedding API is unreachable (TCP down, DNS fail, timeout), the
// OpenAI client blocks for ~60s before failing. Across a fleet with 6 machines
// hitting the same dead endpoint, this burns 6 minutes of agent time per minute
// of real time — no signal, just silence. Issue #3279 (26/08): `codebase_search`
// was measured at 30.6s/call with no fast-fail. Once the breaker opens, subsequent
// calls return immediately with a hint pointing to roosync_search(action:"diagnose").
// Parity with search-semantic.tool.ts which has had this since #1232.
let codebaseEmbeddingFailureTime = 0;
let codebaseEmbeddingFailureReason = '';
const CODEBASE_EMBEDDING_CB_TTL_MS = parseInt(process.env.CODEBASE_EMBEDDING_CB_TTL_MS || '300000'); // 5 min default

/** Check if the circuit-breaker is currently open. If TTL expired, auto-reset. */
function isCodebaseEmbeddingBreakerOpen(): boolean {
	if (codebaseEmbeddingFailureTime === 0) return false;
	const elapsed = Date.now() - codebaseEmbeddingFailureTime;
	if (elapsed > CODEBASE_EMBEDDING_CB_TTL_MS) {
		// TTL expired — half-open: reset and allow the next call to probe
		codebaseEmbeddingFailureTime = 0;
		codebaseEmbeddingFailureReason = '';
		return false;
	}
	return true;
}

/** Record an embedding failure — opens the breaker for CODEBASE_EMBEDDING_CB_TTL_MS. */
function recordCodebaseEmbeddingFailure(reason: string): void {
	codebaseEmbeddingFailureTime = Date.now();
	codebaseEmbeddingFailureReason = reason;
}

/** Record an embedding success — closes the breaker. */
function recordCodebaseEmbeddingSuccess(): void {
	if (codebaseEmbeddingFailureTime !== 0) {
		codebaseEmbeddingFailureTime = 0;
		codebaseEmbeddingFailureReason = '';
	}
}

/**
 * #3279: Build the circuit-breaker error response.
 * Informative and immediate (<1 ms) instead of waiting 30+ s for an OpenAI timeout.
 */
function buildBreakerOpenResponse(query: string, workspace: string): CallToolResult {
	const ttlRemaining = Math.max(
		0,
		Math.round((CODEBASE_EMBEDDING_CB_TTL_MS - (Date.now() - codebaseEmbeddingFailureTime)) / 1000)
	);
	return {
		isError: true,
		content: [{
			type: 'text',
			text: JSON.stringify({
				status: 'embedding_unreachable',
				message: `Embedding service unreachable — fast-fail (circuit-breaker OPEN, ${ttlRemaining}s remaining of ${Math.round(CODEBASE_EMBEDDING_CB_TTL_MS / 1000)}s TTL). Last recorded reason: ${codebaseEmbeddingFailureReason}`,
				hint: 'The embedding backend is down (measured 26/08: TCP port closed). Try roosync_search(action: "text") for a non-semantic alternative, or wait for the breaker to half-open and retry. Run roosync_search(action: "diagnose") to confirm service state.',
				query,
				workspace,
				circuit_breaker: {
					open: true,
					ttl_seconds_remaining: ttlRemaining,
					ttl_total_seconds: Math.round(CODEBASE_EMBEDDING_CB_TTL_MS / 1000),
					last_failure_reason: codebaseEmbeddingFailureReason,
				},
				alternative: 'Use roosync_search(action: "text") with the same query for a non-semantic fallback that does not require embedding.',
			}, null, 2)
		}]
	};
}

/** Reset circuit-breaker state (for testing). @internal */
export function resetCodebaseEmbeddingBreaker(): void {
	codebaseEmbeddingFailureTime = 0;
	codebaseEmbeddingFailureReason = '';
}

/**
 * #3279: Text/keyword fallback when embedding is unreachable.
 *
 * Uses Qdrant's `scroll` API with payload filters — no vector, no embedding needed.
 * Matches the query tokens (≥3 chars) against codeChunk text in payload. Robust
 * to whitespace/punctuation via a case-insensitive regex on whole words.
 *
 * Limits: scrolls the first N points with payload, filters client-side, returns
 * top-K by token-match count. NOT a substitute for semantic search — agents
 * should treat the result as a degraded path and prefer semantic once the
 * breaker half-opens. The `fallback_used` flag tells the caller.
 *
 * Returns null on any error so the caller can surface the original error.
 */
async function tryTextFallback(
	qdrant: any,
	collectionName: string,
	query: string,
	limit: number,
	directoryPrefix: string | undefined,
	workspace: string,
	// #5825: set when the collection is a git ancestor's — its paths are relative
	// to the ancestor, so the subtree filter and the reported paths are adjusted.
	ancestor: { servedPrefixSegments: string[]; redirect?: Record<string, unknown> } = { servedPrefixSegments: [] }
): Promise<CallToolResult | null> {
	try {
		const queryTokens = query
			.toLowerCase()
			.split(/\s+/)
			.filter(t => t.length >= 3)
			.slice(0, 10); // cap regex complexity

		if (queryTokens.length === 0) {
			return null;
		}

		// Build a filter that excludes metadata + roo-code + i18n (same as semantic path)
		const filter: any = {
			must_not: [
				{ key: 'type', match: { value: 'metadata' } },
				{ key: 'pathSegments.0', match: { value: 'roo-code' } },
				{ key: 'pathSegments.0', match: { value: 'i18n' } },
			],
		};

		// #5493: NO `pathSegments` must here — ws-* points carry none (see
		// directoryPrefixSegments). The prefix is post-filtered on filePath below.
		const callerPrefixSegments = directoryPrefix ? directoryPrefixSegments(directoryPrefix) : [];
		const prefixSegments = [...ancestor.servedPrefixSegments, ...callerPrefixSegments];
		// #5824 review (ai-01, 30/12): with an ancestor redirect and no caller prefix
		// (`directoryPrefix` undefined) the block used to name `directory_prefix
		// 'undefined'` — name the effective prefix instead.
		const prefixLabel = directoryPrefix && directoryPrefix.trim() ? directoryPrefix : prefixSegments.join('/');

		// Over-fetch so token-matching has headroom
		const overFetch = Math.min(limit * 4, 200);
		const scrollResult = await qdrant.scroll(collectionName, {
			limit: overFetch,
			filter,
			with_payload: { include: ['filePath', 'codeChunk', 'startLine', 'endLine', 'pathSegments'] },
			with_vector: false,
		});

		const points = scrollResult?.points || scrollResult?.result?.points || [];

		// Score by token-match count (case-insensitive, whole-word-ish)
		const scored: { point: any; score: number; matchedTokens: string[] }[] = [];
		let prefixFilteredOut = 0;
		for (const p of points) {
			if (prefixSegments.length > 0 && !filePathMatchesDirectoryPrefix(String(p.payload?.filePath || ''), prefixSegments)) {
				prefixFilteredOut++;
				continue;
			}
			const codeChunk = String(p.payload?.codeChunk || '');
			const lowerChunk = codeChunk.toLowerCase();
			const matched: string[] = [];
			let count = 0;
			for (const token of queryTokens) {
				if (lowerChunk.includes(token)) {
					matched.push(token);
					count++;
				}
			}
			if (count > 0) {
				scored.push({ point: p, score: count / queryTokens.length, matchedTokens: matched });
			}
		}

		scored.sort((a, b) => b.score - a.score);
		const top = scored.slice(0, limit);

		const results = top.map(({ point, score, matchedTokens }) => ({
			file_path: stripLeadingPathSegments(String(point.payload?.filePath || ''), ancestor.servedPrefixSegments.length),
			score,
			relevance: 'text-match',
			matched_tokens: matchedTokens,
			snippet: extractSnippet(point.payload?.codeChunk || '', query),
			...(point.payload?.startLine && point.payload?.endLine
				? NOTEBOOK_RE.test(String(point.payload.filePath))
					? { cells: notebookCells(point.payload.startLine, point.payload.endLine) }
					: { start_line: point.payload.startLine, end_line: point.payload.endLine }
				: {})
		}));

		return {
			isError: false,
			content: [{
				type: 'text',
				text: JSON.stringify({
					status: 'success',
					query,
					workspace,
					collection: collectionName,
					// #5825: the collection served is an ancestor's — said here under the SAME
					// two fields as the semantic path, so one reader serves both answers.
					...(ancestor.redirect ? { collection_resolved_by: 'git-ancestor', workspace_redirect: ancestor.redirect } : {}),
					fallback_used: true,
					fallback_reason: 'embedding_unreachable',
					original_search_mode: 'semantic',
					actual_search_mode: 'text',
					results_count: results.length,
					// #5493: report what the directory_prefix filter did on this fallback.
					...(prefixSegments.length > 0 ? {
						directory_prefix_filter: {
							prefix: prefixLabel,
							segments: prefixSegments,
							applied: 'filePath',
							candidates_filtered_out: prefixFilteredOut,
							...(prefixFilteredOut > 0 && results.length === 0 ? {
								directory_prefix_warning: `directory_prefix '${prefixLabel}' excluded all ${prefixFilteredOut} candidate(s) returned by scroll: none carries a filePath under that prefix.`
							} : {}),
						},
					} : {}),
					results,
					warning: 'Embedding service unreachable. This is a token-match fallback, NOT a semantic search. Results are ranked by substring match count, not by concept similarity.',
				}, null, 2)
			}]
		};
	} catch {
		return null; // Fallback itself failed — caller surfaces the original semantic error
	}
}

/**
 * Arguments de l'outil codebase_search
 */
export interface CodebaseSearchArgs {
	/** Requête de recherche sémantique */
	query: string;

	/** Chemin absolu du workspace (obligatoire). */
	workspace: string;

	/** Préfixe de répertoire pour filtrer les résultats */
	directory_prefix?: string;

	/** Nombre max de résultats (défaut: 15, max: 50) */
	limit?: number;

	/** Score minimum de similarité 0-1 (défaut: 0.5) */
	min_score?: number;
}

/**
 * Configuration par défaut
 */
const DEFAULT_LIMIT = 15;
const MAX_LIMIT = 50;
const DEFAULT_MIN_SCORE = 0.5;

// #5493 — directory_prefix on ws-* collections.
// Points written by runWsIndexWriter (toZooPointPayload, Zoo parity #4736) carry
// filePath, codeChunk, startLine, endLine, segmentHash — NO `pathSegments`.
// A Qdrant `must: pathSegments.N` filter therefore matched only the residue of an
// older indexer and returned 0 on the live corpus. The query now goes out
// prefix-free and over-sampled; the prefix is enforced after retrieval on the
// normalized `filePath` of every candidate (segment-wise — `context` never
// matches `context_extra`), and the response reports what the filter did.
const PREFIX_OVERFETCH_FACTOR = 10;
const PREFIX_OVERFETCH_CAP = 500;

// #5820 (decision ai-01, 2026-12-26 — PR 1): the candidate lot is a FIXED size, whatever the
// page asked. Census of 20/12 on po-2026 (66 recorded calls): 27 missed their target. The
// 10 replayed here had their target indexed, with tests, docs or a file quoting it above
// it in a lot of `min(3 × limit, 50)` (9 to 45 candidates for those calls). The re-ranking
// below (maluses, per-file cap) only orders what the lot holds: a target at raw rank 114
// never entered a page of 15. Replayed 27/12 on the same seat and collection, the three
// changes together put 5 of the 10 on the page (raw ranks 9, 98, 104, 114 and 233): 4 were
// absent from the page at the base commit, the fifth moves from rank 4 to rank 1. It costs
// +47 ms of paired median latency over 468 pairs, of which +36 ms in the block-expansion
// pre-pass, which expands the whole lot, +4 ms in the dead-path filter and +5 ms in Qdrant
// (stage medians over 5 pairs; the HNSW cost, hnsw_ef, is unchanged). A call that carries
// a directory_prefix gets 300: the prefix is a post-filter on the lot (#5493), and the
// target of p57 sits 6th under its prefix at raw rank 233.
// PR 2 (same seat, collection, probes and 468 pairs) bounds that pre-pass to the prefix the
// page needs: -36 ms of paired median latency (95 % CI -76 to -5), the stage itself -26 ms
// (the note at the call site), and no page changed by the walk itself.
// #5564 (02/01): 500, was 150. The words a candidate shares with the query now count beside
// its cosine (word-signal.ts), and they can only raise what the lot holds. Over the same 972
// questions, the right file is in the first ten for 80 % with a lot of 150, 82 % with 500 and
// 83 % with 1,000; the last point is not worth twice the text for a seat far from the engine.
export const CANDIDATE_LOT = 500;
// Only for a prefix the query could not be filtered on: its walk then widens to the cap above.
const CANDIDATE_LOT_WITH_PREFIX = 300;
// #6091: one lot is enough for most pages, not for all. Replayed 01/01 on two real calls, the
// target sat at raw rank 305 and 635, above the score the page ended on, and nothing said the
// lot had been cut before it. A full lot whose last raw score is still above the page's floor
// may hide a better hit (see pageFloor): a further lot of this size is then read, once. It is a
// complement to an answer already in hand, so it gets a short delay of its own, and its
// failure leaves the first page.
const CANDIDATE_LOT_FURTHER = 1000;
const FURTHER_LOT_TIMEOUT_MS = 5000;
/** Left to the page's own assembly when the further lot runs close to the global deadline. */
const FURTHER_LOT_RESERVE_MS = 1000;

/** #5493: normalize a directory_prefix into comparable lowercase path segments. */
export function directoryPrefixSegments(prefix: string): string[] {
	return prefix
		.replace(/\\/g, '/')
		.replace(/^\.\//, '')
		.split('/')
		.filter(Boolean)
		.map((segment) => segment.toLowerCase());
}

/**
 * #5493: true when `filePath` lives under the prefix. Segment-wise, never a bare
 * string prefix; separators and case are normalized (Windows corpora store
 * native `\` relative paths). Empty prefix segments = no filter.
 */
export function filePathMatchesDirectoryPrefix(filePath: string, prefixSegments: string[]): boolean {
	if (prefixSegments.length === 0) return true;
	const parts = filePath
		.replace(/\\/g, '/')
		.replace(/^\.\//, '')
		.split('/')
		.filter(Boolean);
	if (parts.length < prefixSegments.length) return false;
	for (let i = 0; i < prefixSegments.length; i++) {
		if (parts[i].toLowerCase() !== prefixSegments[i].toLowerCase()) return false;
	}
	return true;
}

// #5824 (decision ai-01, 2026-12-27): with a directory_prefix the prefix goes into the
// Qdrant query as a `filePath` keyword filter built from the workspace's files under
// that prefix. Measured 29/12 on the roo-extensions collection (ws-d2ffdbaa832aed16, a
// read-only probe, vector 2560, hnsw_ef 256, limit 150): 599 files under `docs` →
// 1,198 values, 128 KB body, 239/76 ms; 2,795 under `mcps/internal` → 5,590 values,
// 576 KB, 284/93 ms; the whole 4,918-file population → 9,821 values, 803 KB, 154/86 ms
// — against 266/133 ms unfiltered; `git ls-files` × 2 = 55 ms. Above this many files
// under the prefix the filter is not sent and the #5493 post-filtered pool stays the
// path (the body grows ~160 B per file).
// #6099: bound raised from 5,000 to 10,000, for the largest folder of CoursIA (9,903
// files). Its 17 real searches since 01/12, replayed on 01/01: median 1,054 ms with the
// filter, 1,398 ms without; two short pages before, none after.
const PREFIX_QUERY_FILTER_MAX_FILES = 10000;
const PREFIX_SUGGESTION_LIMIT = 5;

/**
 * #5824: the files of `population` that sit under `prefixSegments`, segment-wise and
 * case-insensitively like `filePathMatchesDirectoryPrefix`. The population comes from
 * `listWsWriterPopulationPaths` — forward slashes, parent plus first-hand submodule.
 */
export function pathsUnderDirectoryPrefix(population: string[], prefixSegments: string[]): string[] {
	return prefixSegments.length === 0
		? population
		: population.filter((p) => filePathMatchesDirectoryPrefix(p, prefixSegments));
}

/**
 * #5824: the Qdrant keyword-filter values for a set of workspace paths — each path in
 * BOTH separator spellings. The payload carries the writer's native form (measured on
 * the roo-extensions collection: `docs\architecture\…`), a corpus written elsewhere
 * carries `/`, and a keyword match is exact.
 */
export function filePathFilterVariants(paths: string[]): string[] {
	const values = new Set<string>();
	for (const p of paths) {
		values.add(p);
		values.add(p.replace(/\//g, '\\'));
	}
	return [...values];
}

// ─── #5990: filename anchors — a query that NAMES a file finds that file ──────
//
// Measured on ai-01, 30/12 (build-8290dc3a9c4e3a72, supplement sup-7070b227d8b36c11,
// filed by web2 as "absent from the corpus"): `codebase_search("counter-evidence.ps1")`
// returned 10 hits, none of them the file. Its 5 points WERE in the collection; its
// best chunk scores 0.43 against its own name (raw rank 60), under min_score 0.5 at
// Qdrant's own threshold — so no re-rank downstream ever saw it — and under the page
// cut at 0.05. `Invoke-RooStagedWorkflow.ps1` scored 0.68: on the page, but 5th, under
// two docs and a test that cite it. A cosine cannot recognise a name; an agent that
// names a file wants the file.
//
// The names are resolved against the writer's own population (the #5824 listing: the
// paths the corpora hold), their chunks fetched by `filePath` keyword in BOTH separator
// spellings (`ws-` stores `\`, `sup-` stores `/` — counted 30/12: 2 116 vs 1) with NO
// score threshold, and the hits pinned to FILENAME_ANCHOR_SCORE before the min_score
// re-filter. Pinned only while the names resolve to at most FILENAME_ANCHOR_MAX_FILES
// files: a name a folder's worth of files share (`README.md`) is a word, not an anchor,
// and the semantic order stands. Everything else (ancestor strip, prefix, dead-path
// filter, per-file cap, merges) treats a fetched chunk exactly as a queried one.

// #6075: the name reader (FilenameAnchor, filenameAnchorsOf, the matcher) lives in
// `filename-anchors.ts` — `roosync_search` reads names with the same one — and is
// re-exported here so every existing consumer keeps resolving.
export {
	filenameAnchorsOf,
	filePathMatchesFilenameAnchor,
	filesNamedByAnchors,
	namedPathOf,
	filenameAnchorOnDisk,
};
export type { FilenameAnchor };

/** The most files a query's names may resolve to before the pin stops applying. */
export const FILENAME_ANCHOR_MAX_FILES = 3;
/** Chunks fetched per corpus for the named files — the per-file cap keeps 2 on the page. */
export const FILENAME_ANCHOR_LOT = 50;
/** The most file paths the response lists for a name: a shared one (`README.md`) has hundreds. */
export const FILENAME_ANCHOR_FILES_SHOWN = 5;
/** The score of a pinned hit: an exact name outranks every cosine. */
export const FILENAME_ANCHOR_SCORE = 1;

/**
 * `base` then the points of `extra` that `base` does not already hold, compared on the
 * Qdrant point id. A chunk the anchored fetch returns and the ranked query already
 * returned is ONE chunk: the identical-text merge would collapse it further down the
 * pipeline, but it would spend a slot of its file's cap on the way there.
 */
export function dedupePointsById(base: any[], extra: any[]): any[] {
	if (extra.length === 0) return base;
	const seen = new Set(base.map((p: any) => p?.id).filter((id: any) => id !== undefined && id !== null));
	return [...base, ...extra.filter((p: any) => p?.id === undefined || p?.id === null || !seen.has(p.id))];
}

/** #6075: a name the listing does not hold, and what the disk says of it. */
interface FilenameAnchorDisk {
	/** The name as `filename_anchor.names` spells it. */
	path: string;
	on_disk: boolean | 'not_checked';
	/** `null` = not read (nothing on disk to ask of) or git did not answer. */
	git_ignored: boolean | null;
}

/** #5990: the name resolves to no file git lists, and the disk was not asked (or cannot say). */
const NO_GIT_VISIBLE_FILE_REASON = 'no workspace file carries that name — no corpus can hold it; use Grep';

/**
 * #6075: why a name the listing does not hold pins nothing — said from what the DISK
 * answered. "No workspace file carries that name" read as "the file does not exist"
 * while it sat in a `.tmp/` folder git ignores (po-2024, the misses of #5564).
 */
function filenameAnchorUnresolvedReason(disk: FilenameAnchorDisk): string {
	if (disk.on_disk === 'not_checked') return NO_GIT_VISIBLE_FILE_REASON;
	if (disk.on_disk === false) return 'no file of that path exists on disk, and no workspace file carries that name — no corpus can hold it; check the spelling';
	if (disk.git_ignored === true) return 'the file exists on disk but git ignores it (a .gitignore rule): no corpus can hold it — read the file directly';
	if (disk.git_ignored === false) return 'the file exists on disk and git does not ignore it, but the listing the corpora are built from does not hold it (not listed yet, or inside a nested repository) — read the file directly';
	return 'the file exists on disk, git did not say whether it ignores it, and the listing the corpora are built from does not hold it — read the file directly';
}

/**
 * #5824: the folders of the workspace closest to a prefix that holds no file — the
 * siblings of the missing segment under its deepest existing ancestor folder
 * (top-level folders when no prefix segment exists), ranked by the common prefix they
 * share with that missing segment, then alphabetically. Workspace-relative display
 * paths (forward slashes), at most `limit`.
 */
export function closestExistingDirectories(population: string[], prefixSegments: string[], limit: number = PREFIX_SUGGESTION_LIMIT): string[] {
	if (prefixSegments.length === 0) return [];
	const dirs = new Map<string, string>();
	for (const p of population) {
		const parts = p.split('/');
		for (let i = 1; i < parts.length; i++) {
			const display = parts.slice(0, i).join('/');
			const key = display.toLowerCase();
			if (!dirs.has(key)) dirs.set(key, display);
		}
	}
	let anchorDepth = 0;
	for (let i = prefixSegments.length - 1; i >= 1; i--) {
		if (dirs.has(prefixSegments.slice(0, i).join('/'))) {
			anchorDepth = i;
			break;
		}
	}
	const missing = prefixSegments[anchorDepth];
	const anchor = prefixSegments.slice(0, anchorDepth).join('/');
	const children: { display: string; leaf: string }[] = [];
	for (const [key, display] of dirs) {
		if (key.split('/').length !== anchorDepth + 1) continue;
		if (anchorDepth > 0 && !key.startsWith(`${anchor}/`)) continue;
		children.push({ display, leaf: key.slice(key.lastIndexOf('/') + 1) });
	}
	const shared = (a: string, b: string): number => {
		let n = 0;
		while (n < a.length && n < b.length && a[n] === b[n]) n++;
		return n;
	};
	children.sort((a, b) => shared(b.leaf, missing) - shared(a.leaf, missing) || a.display.localeCompare(b.display));
	return children.slice(0, limit).map((c) => c.display);
}

/**
 * #6075 (decision ai-01, 02/01): why no index holds anything under a prefix that names no
 * listed file — said from what the DISK and git answered. "Holds no file of the workspace …
 * check the path spelling" read as "the folder is not there" while it sat on the disk,
 * full, under a `.gitignore` rule (po-2024: `.tmp/census-po2024`). `not_indexed` names the
 * case once; `text` is the sentence the warning carries (empty when nothing was read).
 */
function directoryPrefixFolderSay(folder: DirectoryProbe): { not_indexed: 'git_ignored' | 'no_listed_file' | null; text: string } {
	if (folder.stat !== 'folder') {
		return { not_indexed: null, text: folder.stat === 'absent' ? 'No folder of that path exists on disk.' : '' };
	}
	if (folder.git_ignored === true) {
		return { not_indexed: 'git_ignored', text: 'The folder exists on disk but git ignores it (a .gitignore rule): no index can hold it — use Grep or Read under that folder.' };
	}
	if (folder.git_ignored === false) {
		return { not_indexed: 'no_listed_file', text: 'The folder exists on disk and git does not ignore it, but the listing the corpora are built from holds no file under it (an empty folder, or files ignored by their own rule) — no index holds it: use Grep or Read under that folder.' };
	}
	return { not_indexed: 'no_listed_file', text: 'The folder exists on disk, git did not say whether it ignores it, and the listing the corpora are built from holds no file under it — no index holds it: use Grep or Read under that folder.' };
}

/**
 * #5824: the answer for a directory_prefix that holds no file of the workspace — no
 * embedding and no vector query are run: the workspace listing already proves the
 * corpus under that prefix is empty. The response names the closest existing folders,
 * and (#6075) what the disk and git say of the folder itself.
 */
function buildDirectoryPrefixNoFilesResponse(input: {
	query: string;
	workspace: string;
	workspaceSource: string;
	collection: string;
	collectionResolvedBy: string;
	ancestorResolution?: AncestorResolution;
	directoryPrefix: string;
	prefixSegments: string[];
	servedRoot: string;
	closest: string[];
	minScore: number;
	/** #6075: the folder under the served root, read by `probeDirectoryOnDisk`. */
	folder: DirectoryProbe;
}): CallToolResult {
	const { query, workspace, workspaceSource, collection, collectionResolvedBy, ancestorResolution, directoryPrefix, prefixSegments, servedRoot, closest, minScore, folder } = input;
	const suggestions = closest.length > 0
		? `Closest existing folders under the workspace: ${closest.join(', ')}.`
		: 'The workspace lists no folder to suggest.';
	const folderSay = directoryPrefixFolderSay(folder);
	// The disk found the folder as spelled: the spelling is right, no prefix to widen.
	const advice = folder.stat === 'folder' ? '' : ' Check the path spelling or widen the prefix.';
	return {
		isError: false,
		content: [{
			type: 'text',
			text: JSON.stringify({
				status: 'success',
				query,
				workspace,
				workspace_source: workspaceSource,
				...(ancestorResolution ? { workspace_redirect: buildWorkspaceRedirect(workspace, collection, ancestorResolution) } : {}),
				collection,
				collection_resolved_by: collectionResolvedBy,
				served_build: getServedBuildId(),
				results_count: 0,
				results: [],
				min_score_used: minScore,
				search_skipped: 'directory_prefix_no_files',
				directory_prefix_filter: {
					prefix: directoryPrefix,
					segments: prefixSegments,
					applied: 'none',
					workspace_files_under_prefix: 0,
					closest_directories: closest,
					// #6075: the folder itself, read on the disk under the served root
					folder: {
						on_disk: folder.stat === 'folder' ? true : folder.stat === 'absent' ? false : 'not_checked',
						...(folder.git_ignored !== null ? { git_ignored: folder.git_ignored } : {}),
						not_indexed: folderSay.not_indexed,
					},
				},
				directory_prefix_warning: `directory_prefix '${directoryPrefix}' holds no file of the workspace ${servedRoot} — no search was run (no embedding, no vector query).${folderSay.text ? ` ${folderSay.text}` : ''} ${suggestions}${advice}`,
			}, null, 2),
		}],
	};
}

/**
 * #5825: removes the first `count` path segments, keeping the rest VERBATIM (the
 * separators the corpus stored). A collection indexed at an ancestor checkout
 * stores paths relative to THAT root; the reader makes them relative to the
 * requested root by dropping the ancestor's own path prefix.
 */
export function stripLeadingPathSegments(filePath: string, count: number): string {
	if (count <= 0) return filePath;
	let rest = filePath.replace(/^\.\//, '');
	for (let i = 0; i < count; i++) {
		const segment = /^[^\\/]+[\\/]/.exec(rest);
		if (!segment) return '';
		rest = rest.slice(segment[0].length);
	}
	return rest;
}

/**
 * #5825: the response block that says WHICH checkout's collection served the
 * request, through which git relationship, and that its paths were made
 * relative to the requested one.
 */
export function buildWorkspaceRedirect(requested: string, collection: string, ancestor: AncestorResolution): Record<string, unknown> {
	return {
		requested_workspace: requested,
		served_workspace: ancestor.root,
		relation: ancestor.relation,
		via: ancestor.via,
		served_by: ancestor.servedBy,
		collection,
		path_prefix: ancestor.pathPrefix,
		note: `No ws-* collection is keyed on the requested workspace. It is a git ${ancestor.relation} of the served workspace, whose collection was served${ancestor.pathPrefix ? ` restricted to "${ancestor.pathPrefix}/"` : ''}; results' file_path are relative to the REQUESTED workspace. The corpus is the one indexed at the served workspace — files that exist only in this checkout's branch are not in it.`,
	};
}

/**
 * Définition de l'outil MCP codebase_search
 *
 * #4352: the blind spots are stated in the description because they are the
 * indexer's design, not a coverage gap: Zoo 3.92 indexes only its `Vtr`
 * extension list (no .ps1/.sh/.yml/.mjs/.cjs) and lists files with
 * `-g !**\/.*\/**` (no hidden directory). An agent that does not know this reads
 * "no result" as "does not exist" for every rule, skill and PowerShell script.
 */
export const codebaseSearchTool: Tool = {
	name: 'codebase_search',
	description: 'Recherche sémantique dans le code du workspace indexé par Zoo/Roo. Trouve du code par concept, pas par texte exact. Zoo n\'indexe jamais certains fichiers (.ps1, .psm1, .sh, .yml, .mjs, .cjs, .sql et tout répertoire caché : .claude, .roo, .github) : quand le workspace a une collection complémentaire `sup-` construite sur son remote, ces fichiers sont cherchés en parallèle et fusionnés dans le même classement — un hit porte alors `index: "supplement"`, et la réponse expose `supplement: {collection, points, hits}`. Sans collection complémentaire, ils restent invisibles : utiliser Grep pour eux. Un hit rendu en bloc dont l\'ancre stockée a été réadressée (dérive du fichier, correspondance de contenu unique) porte `relocated: true` et `stored_match_lines` ; absent quand l\'ancre tient, que le hit n\'est pas étendu ou que la relocalisation échoue ; `stale_anchors_relocated` compte les hits rendus réadressés (contrat : docs/TOOL-CONTRACT-NOTES.md#codebase-search). Une requête qui NOMME un fichier (`counter-evidence.ps1`, `scripts/scheduling/x.ps1`, `.env`) épingle ce fichier en tête de page : le hit porte `filename_match: true` et le score `1` n\'est pas un cosinus ; la réponse expose `filename_anchor: {names, files, fetched, pinned, pin_applied}`. Un nom partagé par plus de 3 fichiers n\'épingle rien. Un nom de fichier sans extension (`merge_ready`) ou un identifiant rare (`strip_quote_tail`, tenu par 1 à 5 fichiers suivis par git) épingle un extrait, sa déclaration d\'abord : le hit porte `name_match`, et `name_anchor` dit ce que chaque nom a donné, y compris quand aucun fichier ne le porte. Un hit sur un notebook (`.ipynb`) porte `cells` (`12` ou `12-14`, à partir de 0, comme `read_cells`) à la place des lignes ; ses sorties ne sont pas indexées.',
	inputSchema: {
		type: 'object',
		properties: {
			query: {
				type: 'string',
				description: 'Requête de recherche sémantique (concept, pas texte exact). Ex: "rate limiting for embeddings", "authentication middleware"'
			},
			workspace: {
				type: 'string',
				description: 'Chemin absolu du workspace (obligatoire). Ex: "C:/dev/roo-extensions"'
			},
			directory_prefix: {
				type: 'string',
				description: 'Préfixe de répertoire pour filtrer. Ex: "src/services", "mcps/internal"'
			},
			limit: {
				type: 'number',
				description: 'Nombre max de résultats (défaut: 15, max: 50)'
			},
			min_score: {
				type: 'number',
				description: 'Score minimum de similarité 0-1 (défaut: 0.5)'
			}
		},
		required: ['query', 'workspace']
	}
};

/**
 * Interprète un score de similarité en label qualitatif
 */
function interpretScore(score: number): string {
	if (score >= 0.9) return 'excellent';
	if (score >= 0.75) return 'good';
	if (score >= 0.65) return 'moderate';
	if (score >= 0.5) return 'low';
	return 'marginal';
}

/**
 * Extrait un snippet centré autour des mots-clés de la requête
 */
function extractSnippet(codeChunk: string, query: string, maxChars: number = 500): string {
	if (!codeChunk) return '';

	const lowerChunk = codeChunk.toLowerCase();
	const queryWords = query.toLowerCase().split(/\s+/).filter(w => w.length > 2);

	// Trouver la position du premier mot-clé matchant
	let bestPos = -1;
	for (const word of queryWords) {
		const pos = lowerChunk.indexOf(word);
		if (pos !== -1) {
			bestPos = pos;
			break;
		}
	}

	if (bestPos === -1) {
		// Pas de match, retourner le début
		return codeChunk.length <= maxChars ? codeChunk : codeChunk.substring(0, maxChars) + '...';
	}

	// Centrer le snippet autour du match
	const halfWindow = Math.floor(maxChars / 2);
	const start = Math.max(0, bestPos - halfWindow);
	const end = Math.min(codeChunk.length, bestPos + halfWindow);
	let snippet = codeChunk.substring(start, end).trim();

	if (start > 0) snippet = '...' + snippet;
	if (end < codeChunk.length) snippet = snippet + '...';

	return snippet;
}

// ─── #2609 V2(a): query-time block expansion ────────────────────────────────
// The Epic baseline (2026-06-16) measured hits as `start_line == end_line`
// single-line chunks — "un panneau vers un groupe de fichiers", the wrong one.
// Root cause is index-side: the Roo/Zoo indexer splits oversized blocks/lines
// into SEGMENTS (roo-code parser.ts createSegmentBlock — a segment of a long
// line carries start_line == end_line BY CONSTRUCTION), and no query-time fix
// can change what vectors exist. BUT the rubric targets the RESULT, not the
// index: each hit carries filePath + startLine, and the tool already proves
// the file is on disk (isFilePathReachable). Re-reading the CURRENT file and
// expanding the hit's anchor line to its enclosing declaration delivers
// rubric (a) passage (the function block, not a line) and (c) context
// (surrounding lines) with no re-indexation — same pattern as V3's
// conversation_context (post-retrieval enrichment from a second read).
//
// Safety: expansion only applies when the anchor is VERIFIABLE in the current
// file (the stored chunk's head must still be found within ±5 lines of the
// stored startLine) — or RELOCATABLE by unique content match when the stored
// position drifted (relocateAnchor: the chunk head found exactly once anywhere
// in the file re-anchors the expansion to its true current position; zero or
// multiple occurrences degrade to the raw chunk snippet, never the wrong
// block). Bounded walks (≤200 back, ≤400 forward), bounded render (≤80 lines /
// ≤3000 chars, cut on line boundaries per the V4 signal lesson), files ≤2 MB.
// Rollback: CODEBASE_BLOCK_EXPANSION=0.
/** Read per call (not at module load) so the rollback env is testable and applies without a restart. */
function blockExpansionEnabled(): boolean {
	return process.env.CODEBASE_BLOCK_EXPANSION !== '0';
}
const BLOCK_EXPANSION_SOURCE_RE = /\.(ts|tsx|js|jsx|mjs|cjs|py|psm1|ps1|go|rs|java|cs|cpp|cc|c|h|hpp)$/i;
const BLOCK_EXPANSION_MAX_FILE_BYTES = 2 * 1024 * 1024;
const BLOCK_EXPANSION_MAX_RENDER_LINES = 80;
const BLOCK_EXPANSION_MAX_RENDER_CHARS = 3000;
const BLOCK_EXPANSION_MAX_BACKWARD_WALK = 200;
const BLOCK_EXPANSION_MAX_FORWARD_WALK = 400;
const BLOCK_EXPANSION_ANCHOR_TOLERANCE = 5;

/** Naive per-line brace delta — heuristic (string literals/comments can skew, the bounded fallback keeps it honest). */
function countBraces(line: string): number {
	let depth = 0;
	for (const ch of line) {
		if (ch === '{') depth++;
		else if (ch === '}') depth--;
	}
	return depth;
}

/** Naive per-line parenthesis delta — a declaration line that leaves it positive opens a multi-line signature. */
function countParens(line: string): number {
	let depth = 0;
	for (const ch of line) {
		if (ch === '(') depth++;
		else if (ch === ')') depth--;
	}
	return depth;
}

/**
 * The declaration line opens its BODY and, further on the same line, a parenthesis it does not close —
 * `function f() { return foo(`, `class A { m() { return call({`. The brace that matters sits before
 * that parenthesis: the line is a body line, not the head of a multi-line signature, and is walked as
 * before the signature walk existed. Measured 2026-12-19 (independent review of the first version): as
 * a signature line it lost its own body brace and the block ran to the next declaration.
 * A brace met before any parenthesis closed on the line is not a body — `function f<T extends {`
 * opens a type, the line is still a signature head.
 */
function declarationOpensBody(line: string): boolean {
	let paren = 0;
	let closedGroup = false;
	for (const ch of line) {
		if (ch === '(') paren++;
		else if (ch === ')') {
			if (paren > 0 && --paren === 0) closedGroup = true;
		} else if (ch === '{' && paren === 0 && closedGroup) return true;
	}
	return false;
}

/**
 * Comment-only line (line, block and JSDoc comment, `#` comment): it carries no signature syntax.
 * A `*args` / `**kwargs` parameter is not one — the `*` must be followed by a space or `/`.
 */
const COMMENT_LINE_RE = /^\s*(\/\/|\/\*|\*(?:\s|$|\/)|#)/;

/**
 * One line of a multi-line signature: the brace delta of the braces that sit OUTSIDE the still-open
 * parameter parentheses, and whether one opened on this line. A brace between the parentheses is a
 * type — inline object type, destructuring, dict literal — never the body. Measured 2026-12-19
 * (banc #2609 scenario 3, garde-fou 1): the balanced `{ scroll: … }` on the first parameter line of
 * VectorIndexer.ts `collectExistingContentHashes` set `opened`, and the block closed on that same
 * line — two lines served for a 26-line signature. `state` after the line: `paren` the parentheses
 * not closed yet, `inner` the brace groups opened between them and not closed yet, `afterArrow`
 * whether an arrow was met outside them.
 *
 * `ends`: a brace group opened between the parentheses on an EARLIER line closes on the very line
 * where the parentheses close, and no brace opens after them. The parentheses were then not a
 * parameter list but the wrapping of a body — `const x = (() => { … })()`, `const y = () => ({ … })` —
 * and the declaration ends on this line, as it did before the signature walk existed. Unless the body
 * opens on the next code line (see `nextCodeLineOpensBrace`): the group was then a destructured
 * parameter spanning lines, `function f(` / `{ value` / `}: Options)` / `{`.
 *
 * A parenthesis opened AFTER an arrow wraps the body the arrow returns — a JSX tree, an object
 * literal — it is not a parameter list. `inWrapper` marks a line of that body: it carries no depth,
 * the indent rule ends it. `closesWrapper` marks the line that closes the wrapper. Without this
 * (measured 2026-12-19, differential scan of the local tree) `const App = () => (` ran past its
 * closing parenthesis to the next balanced-brace line.
 */
function signatureBraceDelta(
	line: string,
	state: { paren: number; inner: number; afterArrow: boolean }
): { delta: number; opens: boolean; ends: boolean; inWrapper: boolean; closesWrapper: boolean } {
	let delta = 0;
	let opens = false;
	let ends = false;
	let closedGroup = false;
	const groupOpenAtLineStart = state.inner > 0;
	const wrapperAtLineStart = state.paren > 0 && state.afterArrow;
	for (let k = 0; k < line.length; k++) {
		const ch = line[k];
		if (ch === '(') state.paren++;
		else if (ch === ')') {
			if (state.paren > 0) state.paren--;
			if (state.paren === 0 && closedGroup && state.inner === 0) ends = true;
		} else if (ch === '=' && line[k + 1] === '>' && state.paren === 0) {
			state.afterArrow = true;
			k++;
		} else if (state.paren === 0) {
			if (ch === '{') { delta++; opens = true; ends = false; }
			else if (ch === '}') delta--;
		} else if (ch === '{') state.inner++;
		else if (ch === '}') {
			if (state.inner > 0) state.inner--;
			if (groupOpenAtLineStart && state.inner === 0) closedGroup = true;
		}
	}
	return {
		delta,
		opens,
		ends,
		inWrapper: state.paren > 0 && state.afterArrow,
		closesWrapper: wrapperAtLineStart && state.paren === 0
	};
}

/**
 * The next line carrying code (blank and comment-only lines skipped) starts with a brace: the body of
 * the declaration opens on a line of its own.
 */
function nextCodeLineOpensBrace(lines: string[], idx: number): boolean {
	for (let j = idx + 1; j < lines.length; j++) {
		const trimmed = lines[j].trim();
		if (trimmed === '' || COMMENT_LINE_RE.test(lines[j])) continue;
		return trimmed.startsWith('{');
	}
	return false;
}

function leadingWhitespace(line: string): number {
	const m = line.match(/^[ \t]*/);
	return m ? m[0].length : 0;
}

/** A declaration-looking line (function/class/method/def). The nearest one ABOVE the anchor bounds the block.
 * Plain `const x = ...;` statements do NOT count — they are statements INSIDE the enclosing
 * function, and matching them would shrink the block to the anchor line itself. */
const DECL_START_RE = /^\s*(export\s+)?(default\s+)?(declare\s+)?(abstract\s+)?(async\s+)?(function\b|class\b|interface\b|enum\b|def\s+\w+|param\s*\(|using\s+namespace)/;
/** const/let only count as block starts when the RHS IS a function (arrow or function expr) —
 * `export const handleX = async (...)` spans lines and owns a body. */
const ASSIGN_FN_START_RE = /^\s*(export\s+)?(const|let)\s+\w+(\s*:\s*[^=]+)?\s*=\s*(async\s*)?(\([^)]*\)\s*=>|function\b)/;

/** Walk endIdx back over trailing blank lines (cosmetic — a block doesn't end on a blank). */
function trimTrailingBlanks(lines: string[], idx: number): number {
	while (idx > 0 && lines[idx].trim() === '') idx--;
	return idx;
}

/**
 * Fallback when no declaration owns the anchor: the blank-line-delimited window around it (±15 lines, snapped to blanks).
 *
 * A paragraph of ONE line is a fragment, not a passage: it takes in the paragraph above and the one
 * below, inside the same ±15 bound. Measured 2026-12-25 (roo-extensions#5818, bench #2609 scenario 3):
 * deep in a long handler no declaration sits within the backward walk, and a statement written between
 * two blank lines — `const pgHits = await unifiedStoreReader.joinFromQdrant(…)` — was served as a block
 * of one line, cut from the comment that announces it and from the code that uses its result.
 */
function blankLineWindow(lines: string[], anchorIdx: number): { startIdx: number; endIdx: number } {
	let s = anchorIdx;
	const stopUp = Math.max(0, anchorIdx - 15);
	while (s > stopUp && lines[s - 1] !== undefined && lines[s - 1].trim() !== '') s--;
	let e = anchorIdx;
	const stopDown = Math.min(lines.length - 1, anchorIdx + 15);
	while (e < stopDown && lines[e + 1] !== undefined && lines[e + 1].trim() !== '') e++;
	if (s === e) {
		// Cross the blank run; a bound reached on the way means no paragraph to take in on that side.
		let up = s;
		while (up > stopUp && lines[up - 1].trim() === '') up--;
		if (up > stopUp) {
			up--;
			while (up > stopUp && lines[up - 1].trim() !== '') up--;
			s = up;
		}
		let down = e;
		while (down < stopDown && lines[down + 1].trim() === '') down++;
		if (down < stopDown) {
			down++;
			while (down < stopDown && lines[down + 1].trim() !== '') down++;
			e = down;
		}
	}
	return { startIdx: s, endIdx: e };
}

/** Leading-whitespace width; a tab advances to the next multiple of 8, as Python counts it. */
function indentWidth(line: string): number {
	let col = 0;
	for (const ch of line) {
		if (ch === ' ') col++;
		else if (ch === '\t') col += 8 - (col % 8);
		else break;
	}
	return col;
}

/** A Python declaration at the first character of a statement line: `def NAME`, `async def NAME`, `class NAME`. */
const PY_DECL_RE = /^\s*(?:(?:async\s+)?def|class)\s+\w+/;

/**
 * Python block range: the grammar, not the braces — a brace in Python is a dict, a set, an
 * f-string, never a body. One linear scan carries the lexer state across lines (the open quote
 * of a string, the bracket depth outside strings and comments, a backslash continuation), so a
 * line starts a statement only when nothing is open over it — a `def` inside a docstring is not
 * a declaration. A declaration's block ends just before the next statement indented lower than
 * or equal to it; blank and comment-only lines never end it. The served block is the INNERMOST
 * declaration containing the anchor; when none does, the blank-line window.
 */
function computePythonBlockRange(lines: string[], anchorIdx: number): { startIdx: number; endIdx: number } | null {
	if (anchorIdx < 0 || anchorIdx >= lines.length) return null;
	const startsStatement: boolean[] = [];
	const indentAt: number[] = [];
	const commentOnlyAt: boolean[] = [];
	const openAtStart: boolean[] = [];
	let quote = '';        // '', "'", '"', "'''" or '"""' — carried across lines
	let depth = 0;         // ( [ { met outside strings and comments
	let continued = false; // the previous line ended with a backslash outside a comment
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const openStart = quote !== '' || depth > 0;
		openAtStart.push(openStart);
		indentAt.push(indentWidth(line));
		const blank = line.trim() === '';
		// A `#` inside an open string is string content, not a comment.
		const commentOnly = !blank && quote === '' && /^\s*#/.test(line);
		commentOnlyAt.push(commentOnly);
		startsStatement.push(!openStart && !continued && !blank && !commentOnly);
		let inComment = false;
		for (let k = 0; k < line.length; k++) {
			const ch = line[k];
			if (quote === "'''" || quote === '"""') {
				if (ch === '\\') k++; // a backslash escapes the next character, raw strings included
				else if (line.startsWith(quote, k)) { quote = ''; k += 2; }
			} else if (quote !== '') {
				if (ch === '\\') k++;
				else if (ch === quote) quote = '';
			} else if (ch === '#') { inComment = true; break; }
			else if (ch === "'" || ch === '"') {
				if (line.startsWith(ch + ch + ch, k)) { quote = ch + ch + ch; k += 2; }
				else quote = ch;
			} else if (ch === '(' || ch === '[' || ch === '{') depth++;
			else if (ch === ')' || ch === ']' || ch === '}') { if (depth > 0) depth--; }
		}
		// A single-quoted string crosses the line end only on a trailing backslash (it escapes
		// the newline); a triple-quoted string always does. Any other open string dies here.
		if (quote.length === 1 && !line.endsWith('\\')) quote = '';
		continued = !inComment && quote === '' && line.endsWith('\\');
	}
	// Nearest declaration above the anchor first: the first whose block contains the anchor is
	// the innermost one. Declarations beyond the backward bound are not considered.
	for (let i = anchorIdx; i >= Math.max(0, anchorIdx - BLOCK_EXPANSION_MAX_BACKWARD_WALK); i--) {
		if (!startsStatement[i] || !PY_DECL_RE.test(lines[i])) continue;
		const declIndent = indentAt[i];
		// The block ends just before the next statement indented <= the declaration's own.
		let end = Math.min(lines.length - 1, i + BLOCK_EXPANSION_MAX_FORWARD_WALK);
		for (let j = i + 1; j < lines.length && j <= i + BLOCK_EXPANSION_MAX_FORWARD_WALK + 1; j++) {
			if (startsStatement[j] && indentAt[j] <= declIndent) { end = Math.min(end, j - 1); break; }
		}
		// Walk the end back over blank lines and over comment-only lines indented at or below
		// the declaration — never over a line an open string or bracket runs through.
		while (end > i) {
			const blank = lines[end].trim() === '';
			const comment = commentOnlyAt[end] && indentAt[end] <= declIndent;
			if ((!blank && !comment) || openAtStart[end]) break;
			end--;
		}
		if (end >= anchorIdx) return { startIdx: i, endIdx: end };
	}
	return blankLineWindow(lines, anchorIdx);
}

/**
 * Expand the anchor line (0-based index) to its enclosing declaration block.
 * Brace languages: walk forward from the declaration until depth closes. A multi-line
 * signature is walked first — a brace between its parentheses is a type, not the body.
 * Braceless shapes: end when indentation drops below the FIRST BODY line's indent
 * (the declaration itself may sit at column 0; a multi-line signature sets no indent —
 * the body starts after it).
 * Python (filePath ending in .py, case-insensitive): computePythonBlockRange decides —
 * it follows the grammar, where a brace is a dict, a set, an f-string, never a body.
 * Any other path, or none: the brace rules above, unchanged.
 * No declaration found in bounded walk → blank-line window fallback (still a
 * passage, not a fragment).
 */
export function computeBlockRange(lines: string[], anchorIdx: number, filePath?: string): { startIdx: number; endIdx: number } | null {
	if (anchorIdx < 0 || anchorIdx >= lines.length) return null;
	if (filePath !== undefined && /\.py$/i.test(filePath)) return computePythonBlockRange(lines, anchorIdx);

	// 1. Backward: nearest declaration-looking line at or above the anchor.
	let startIdx = -1;
	for (let i = anchorIdx; i >= 0 && i >= anchorIdx - BLOCK_EXPANSION_MAX_BACKWARD_WALK; i--) {
		if (DECL_START_RE.test(lines[i]) || ASSIGN_FN_START_RE.test(lines[i])) { startIdx = i; break; }
	}

	if (startIdx >= 0) {
		let endIdx = Math.min(lines.length - 1, startIdx + BLOCK_EXPANSION_MAX_FORWARD_WALK);
		let depth = 0;
		let opened = false;
		let bodyIndent: number | null = null;
		const signature = { paren: 0, inner: 0, afterArrow: false };
		let inSignature = false;
		for (let i = startIdx; i <= endIdx; i++) {
			const line = lines[i];
			let closesSignature = false;
			// The declaration line of a multi-line signature: it leaves a parenthesis open, and that parenthesis
			// is not opened by a body already started on the line (`declarationOpensBody`).
			const opensSignature = i === startIdx && !COMMENT_LINE_RE.test(line) && countParens(line) > 0
				&& !declarationOpensBody(line);
			if (opensSignature || inSignature) {
				// The declaration line of a multi-line signature, or a line of its parameter list:
				// the braces between the parentheses are types, a comment-only line carries no syntax.
				if (COMMENT_LINE_RE.test(line)) continue;
				const sig = signatureBraceDelta(line, signature);
				if (signature.paren > 0 && !sig.inWrapper) { inSignature = true; continue; }
				inSignature = sig.inWrapper;
				depth += sig.delta;
				if (sig.opens) opened = true;
				if (sig.ends && !nextCodeLineOpensBrace(lines, i)) { endIdx = i; break; }
				// The line that closes a body wrapper at the indent of its declaration ends the block with it.
				if (sig.closesWrapper && bodyIndent !== null && leadingWhitespace(line) < bodyIndent) { endIdx = i; break; }
				// The line that closes a parameter list sets no body indent: the body starts after it.
				closesSignature = !(sig.inWrapper || sig.closesWrapper);
			} else {
				depth += countBraces(line);
				if (line.includes('{')) opened = true;
			}
			if (opened && depth <= 0) { endIdx = i; break; }
			// The line that closes a braceless signature sets no body indent: the body starts after it.
			if (!opened && !closesSignature && i > startIdx && line.trim() !== '') {
				if (bodyIndent === null) {
					bodyIndent = leadingWhitespace(line);
				} else if (leadingWhitespace(line) < bodyIndent) {
					endIdx = trimTrailingBlanks(lines, i - 1);
					break;
				}
			}
		}
		// Correctness guard: the computed block MUST contain the anchor. On minified or
		// compiled code (build-* artifacts, anonymous assignments) the declaration regex
		// can latch onto a function that CLOSES BEFORE the anchor line — rendering it
		// would show the wrong code while the block range reads like a confident handle.
		// Fall through to the blank-line window, which contains the anchor by construction.
		if (endIdx >= anchorIdx) {
			return { startIdx, endIdx };
		}
	}

	// 2. Fallback: blank-line-delimited window around the anchor (still a passage, not a fragment).
	return blankLineWindow(lines, anchorIdx);
}

/**
 * Stale-index guard: the stored chunk's head must still be locatable within
 * ±tolerance lines of the stored startLine in the CURRENT file. A segment of a
 * long line is a substring of the file line, so we test containment of the
 * chunk's first non-empty 40 chars, not equality.
 */
export function verifyAnchor(lines: string[], anchorIdx: number, codeChunk: string): boolean {
	const probe = chunkHeadProbe(codeChunk);
	if (!probe) return false;
	const from = Math.max(0, anchorIdx - BLOCK_EXPANSION_ANCHOR_TOLERANCE);
	const to = Math.min(lines.length - 1, anchorIdx + BLOCK_EXPANSION_ANCHOR_TOLERANCE);
	for (let i = from; i <= to; i++) {
		if (lines[i].includes(probe)) return true;
	}
	return false;
}

/**
 * The chunk-head probe shared by verifyAnchor/refineAnchorInWindow: the first
 * non-empty chunk line, trimmed to 40 chars. A stored chunk segment of a long
 * line is a substring of the file line, so containment (not equality) is the test.
 */
function chunkHeadProbe(codeChunk: string): string | null {
	const firstChunkLine = codeChunk.split(/\r?\n/).map(l => l.trim()).find(l => l.length > 0);
	if (!firstChunkLine) return null;
	const probe = firstChunkLine.slice(0, 40);
	return probe || null;
}

/**
 * #2609 residual (measured live 2026-11-13): refine a WITHIN-TOLERANCE anchor
 * to its exact line. verifyAnchor accepts the stored position when the chunk
 * head sits anywhere in [stored−5, stored+5], but the match span the block
 * covers and reports must start where the text actually sits — the live
 * measurement caught a hit rendered 808-813 whose verified chunk spanned
 * 812-816: the anchor verified, yet the rendered block ended mid-chunk.
 * Returns the first containing line in the tolerance window, or null when
 * none holds the probe (caller keeps the stored index).
 */
export function refineAnchorInWindow(lines: string[], anchorIdx: number, codeChunk: string): number | null {
	const probe = chunkHeadProbe(codeChunk);
	if (!probe) return null;
	const from = Math.max(0, anchorIdx - BLOCK_EXPANSION_ANCHOR_TOLERANCE);
	const to = Math.min(lines.length - 1, anchorIdx + BLOCK_EXPANSION_ANCHOR_TOLERANCE);
	for (let i = from; i <= to; i++) {
		if (lines[i].includes(probe)) return i;
	}
	return null;
}

/**
 * #2609 V2 residual: relocate a stale anchor by content. When the stored
 * startLine no longer verifies (index drift), the chunk's head often still
 * exists ELSEWHERE in the current file — the vector matched real text that
 * merely moved (measured 2026-10-24: golden-query top-1 stored line 901, live
 * at 944, 43 lines of drift; the ±5 tolerance refused expansion and the tool
 * rendered a 54-char comment fragment four days straight). Scanning the whole
 * file for the verifyAnchor probe and accepting a UNIQUE occurrence re-anchors
 * the expansion to the true current position — the passage AND the file:line
 * handle become honest again. Zero or multiple occurrences degrade to the raw
 * chunk (an ambiguous relocation could render the wrong block).
 *
 * #2609 follow-up (ms#1497 review): a unique HEAD match alone can still land on
 * the wrong line — a different line sharing the 40-char prefix (long repeated
 * declarations, generated test names) renders the wrong block with confident
 * line numbers. The candidate is only accepted when CORROBORATED:
 *   - multi-line chunk: a body line (the second non-empty one first, then any
 *     later one ≥ 8 chars) must appear within the chunk's own span + 5 lines
 *     below the candidate head — intra-block drift moves body lines down
 *     (insertions) or up (deletions), never past the head;
 *   - single-line chunk: the candidate line must contain the FULL trimmed
 *     chunk line, not just its 40-char head — a prefix collision requires the
 *     line to be longer than the probe, and full containment kills exactly
 *     that case. A chunk that cannot corroborate itself degrades to the raw
 *     chunk, as the ambiguity guard already does.
 */
export function relocateAnchor(lines: string[], codeChunk: string): number | null {
	const chunkLines = codeChunk.split(/\r?\n/).map(l => l.trim()).filter(l => l.length > 0);
	if (!chunkLines.length) return null;
	const headProbe = chunkLines[0].slice(0, 40);
	if (!headProbe) return null;
	let found = -1;
	for (let i = 0; i < lines.length; i++) {
		if (lines[i].includes(headProbe)) {
			if (found >= 0) return null;
			found = i;
		}
	}
	if (found < 0) return null;
	if (chunkLines.length === 1) {
		// Single-line chunk: the match must be the whole trimmed line, not a
		// 40-char prefix of a longer one (self-corroboration by full content).
		return lines[found].includes(chunkLines[0]) ? found : null;
	}
	// Multi-line chunk: corroborate with a body probe inside the chunk's span
	// (raw line count, blanks included) plus slack for intra-block drift.
	const corroborateFrom = found + 1;
	const corroborateTo = Math.min(lines.length - 1, found + codeChunk.split(/\r?\n/).length + 5);
	for (let c = 1; c < chunkLines.length; c++) {
		const bodyLine = chunkLines[c];
		if (bodyLine.length < 8) continue; // '}', '{', 'else {' — matches anywhere, corroborates nothing
		const bodyProbe = bodyLine.slice(0, 40);
		for (let i = corroborateFrom; i <= corroborateTo; i++) {
			if (lines[i].includes(bodyProbe)) return found;
		}
	}
	return null;
}

/**
 * Render the block as a passage: window the render around the anchor if the
 * block exceeds the line/char budget (cuts on LINE boundaries — never
 * mid-line), with honest omission markers. Returns 1-based line numbers, or
 * null when no line-bounded window fits the char budget (see below).
 */
export function renderBlock(
	lines: string[],
	range: { startIdx: number; endIdx: number },
	anchorIdx: number,
	mustCover?: { spanStart: number; spanEnd: number }
): { text: string; startLine: number; endLine: number } | null {
	let s = range.startIdx;
	let e = range.endIdx;
	if (e - s + 1 > BLOCK_EXPANSION_MAX_RENDER_LINES) {
		s = Math.max(range.startIdx, anchorIdx - Math.floor(BLOCK_EXPANSION_MAX_RENDER_LINES / 2));
		e = Math.min(range.endIdx, s + BLOCK_EXPANSION_MAX_RENDER_LINES - 1);
	}
	// #2609 (measured live 2026-11-13): the vector-matched span never leaves the
	// window — the rendered passage must contain what the embedding matched (the
	// live catch: a block rendered 808-813 dropping matched lines 814-816).
	if (mustCover) {
		s = Math.min(s, mustCover.spanStart);
		e = Math.max(e, mustCover.spanEnd);
	}
	// Char budget: shrink the window around the anchor, line by line, until it
	// fits — never past the matched span. Without a span the historical 5-line
	// floor stops the shrink (a floor still over budget → null below); with one,
	// the span pin IS the floor: trimming non-span lines to save the match beats
	// keeping five lines that cut it.
	while (lines.slice(s, e + 1).join('\n').length > BLOCK_EXPANSION_MAX_RENDER_CHARS) {
		const canTrimTop = !mustCover || s < mustCover.spanStart;
		const canTrimBottom = !mustCover || e > mustCover.spanEnd;
		if (!canTrimTop && !canTrimBottom) break;
		if (!mustCover && e - s + 1 <= 5) break;
		if (canTrimTop && (!canTrimBottom || anchorIdx - s >= e - anchorIdx)) s++;
		else e--;
	}
	// The loop above stops at a 5-line floor, whatever those lines weigh: a minified
	// bundle is ONE line and would otherwise ship whole (up to the 2 MB file cap) in a
	// single atomic tool result (#3579 class). No line-bounded window fits, so degrade:
	// null -> the caller keeps the raw chunk snippet (extractSnippet, bounded), which is
	// also the segment the vector actually matched.
	if (lines.slice(s, e + 1).join('\n').length > BLOCK_EXPANSION_MAX_RENDER_CHARS) return null;
	const above = s - range.startIdx;
	const below = range.endIdx - e;
	const parts: string[] = [];
	if (above > 0) parts.push(`[... ${above} lines above the rendered window omitted within the block ...]`);
	parts.push(lines.slice(s, e + 1).join('\n'));
	if (below > 0) parts.push(`[... ${below} lines below the rendered window omitted within the block ...]`);
	return { text: parts.join('\n'), startLine: s + 1, endLine: e + 1 };
}

/**
 * #2609 V2(a): expand one hit to its enclosing block read from the CURRENT file.
 * Returns null (caller keeps the raw chunk snippet) when: disabled by env,
 * non-source file, file unreadable/too large/absent, the anchor can't be
 * verified at the stored position AND can't be uniquely relocated by content
 * (see relocateAnchor — file drifted since indexing), or no line-bounded
 * window fits the char budget (minified / very long lines).
 *
 * The returned match span (matchStartLine/matchEndLine) is where the chunk's
 * text lives in the CURRENT file: refined around a verified anchor, at the
 * relocated position after drift. The block range and its render window are
 * extended to contain it (#2609 residual, 2026-11-13): the rendered passage
 * always carries what the vector matched.
 */
export function expandHitBlock(
	filePath: string,
	storedStartLine: number,
	codeChunk: string,
	workspaceRoot: string,
	fileLinesCache: Map<string, string[] | null>
): { text: string; startLine: number; endLine: number; matchStartLine: number; matchEndLine: number; relocated?: true } | null {
	if (!blockExpansionEnabled()) return null;
	try {
		const abs = isAbsolute(filePath) ? filePath : join(workspaceRoot, filePath);
		let lines = fileLinesCache.get(abs);
		if (lines === undefined) {
			try {
				if (statSync(abs).size > BLOCK_EXPANSION_MAX_FILE_BYTES) {
					fileLinesCache.set(abs, null);
					return null;
				}
				lines = readFileSync(abs, 'utf-8').split(/\r?\n/);
			} catch {
				fileLinesCache.set(abs, null);
				return null;
			}
			fileLinesCache.set(abs, lines);
		}
		if (!lines) return null;
		const anchorIdx = storedStartLine - 1; // payload startLine is 1-based (parser: row + 1)
		if (anchorIdx < 0) return null;
		// Stale-anchor relocation (#2609 V2 residual): the stored position may be
		// out of range (file shrank) or drifted beyond tolerance — either way the
		// chunk head may still exist, uniquely, elsewhere in the current file.
		let anchor = anchorIdx;
		let relocated = false;
		if (anchorIdx >= lines.length || !verifyAnchor(lines, anchorIdx, codeChunk)) {
			const relocatedIdx = relocateAnchor(lines, codeChunk);
			if (relocatedIdx === null) return null;
			anchor = relocatedIdx;
			relocated = true;
		} else {
			// Within tolerance the stored line can still be a few lines off; the
			// span below must start where the head actually sits (#2609, 2026-11-13).
			const refined = refineAnchorInWindow(lines, anchorIdx, codeChunk);
			if (refined !== null) anchor = refined;
		}
		// #2609 (2026-11-13): the vector-matched chunk's CURRENT span. The block
		// range and the render window are extended to contain it, and it is what
		// match_lines reports. Trailing blank split artifacts don't count.
		const rawChunkLines = codeChunk.split(/\r?\n/);
		while (rawChunkLines.length && rawChunkLines[rawChunkLines.length - 1].trim() === '') rawChunkLines.pop();
		const spanStart = anchor;
		const spanEnd = Math.min(lines.length - 1, spanStart + Math.max(0, rawChunkLines.length - 1));
		const blockRange = computeBlockRange(lines, anchor, filePath);
		if (!blockRange) return null;
		const range = {
			startIdx: Math.min(blockRange.startIdx, spanStart),
			endIdx: Math.max(blockRange.endIdx, spanEnd),
		};
		const rendered = renderBlock(lines, range, anchor, { spanStart, spanEnd });
		return rendered
			? {
				...rendered,
				matchStartLine: spanStart + 1,
				matchEndLine: spanEnd + 1,
				...(relocated ? { relocated: true as const } : {}),
			}
			: null;
	} catch {
		return null;
	}
}

/**
 * Handler principal de l'outil codebase_search
 */
/**
 * #4879: the phase a codebase_search call is in, so a call cut by the global
 * deadline can say WHICH stage stalled instead of dying silently at the tool
 * timeout. Mutated in place by {@link handleCodebaseSearchUnbounded}.
 */
export type CodebaseSearchPhaseName =
	| 'workspace_resolution'
	| 'collection_resolution'
	| 'git_ancestry'
	| 'content_match_fallback'
	| 'embedding'
	| 'text_fallback'
	| 'qdrant_query'
	| 'post_processing';

export interface CodebaseSearchPhase {
	current: CodebaseSearchPhaseName;
	/** #4881 follow-up (b): epoch ms at which the global deadline fires;
	 * undefined when the deadline kill-switch (0) is on. The error path uses
	 * it to bound the classifier's light-POST probe INSIDE the deadline. */
	deadlineAt?: number;
}

/**
 * #4879: global wall-clock deadline of one codebase_search call, in ms.
 *
 * Measured 23/11 (ai-01): with the Qdrant data plane stalled (metadata GETs in
 * ~10 ms, every query/scroll/count timing out), the call stacked the variant
 * probes, the content-match fallback and the query past the 180 s tool timeout
 * and returned NOTHING — no class, no stage. The deadline turns that into a
 * classified error naming the stalled phase, well inside the tool timeout.
 *
 * Default 50000. `0`, a negative or an unparsable value is the kill-switch
 * (no deadline, the pre-#4879 behaviour). Read at call time.
 */
export function codebaseSearchDeadlineMs(): number {
	const parsed = Number.parseInt(process.env.CODEBASE_SEARCH_DEADLINE_MS ?? '50000', 10);
	if (!Number.isFinite(parsed) || parsed <= 0) return 0;
	return parsed;
}

/** #4879: the classified response returned when the global deadline fires. */
export function buildDeadlineResponse(phase: CodebaseSearchPhaseName, deadlineMs: number): CallToolResult {
	const mode = phase === 'embedding'
		? 'embedding_timeout'
		: phase === 'workspace_resolution' || phase === 'post_processing' || phase === 'git_ancestry'
			? 'unknown'
			: 'qdrant_backend_slow';
	const hint = mode === 'qdrant_backend_slow'
		? 'Qdrant did not answer this stage in time. If GET /healthz and collection info stay fast while this persists, the Qdrant DATA plane (query/scroll/count) is stalled, not the service: check roosync_diagnose, then the Qdrant owner lane. Text fallback: roosync_search(action: "text").'
		: mode === 'embedding_timeout'
			? 'The embedding endpoint did not answer in time. Check the embeddings service; text fallback: roosync_search(action: "text").'
			: 'The call stalled outside Qdrant and the embedder. Retry once; if it persists, report the phase.';
	return {
		isError: true,
		content: [{
			type: 'text',
			text: JSON.stringify({
				status: mode,
				message: `codebase_search did not finish within its ${deadlineMs} ms deadline — stalled in phase "${phase}" (#4879)`,
				hint,
				phase,
				deadline_ms: deadlineMs,
			}, null, 2)
		}]
	};
}

/**
 * #6074: the live collection to serve instead of the writer-less one `root` hashes to,
 * or null when `collection` is not frozen or no live twin is proven. The lookup is
 * cached per root like a content-match resolution, a complete miss included: without
 * it every search of a checkout that has no twin would pay the lookup again.
 */
async function liveTwinOf(
	qdrant: any,
	root: string,
	collection: string,
	writer: WsWriterSignal | null | undefined,
): Promise<{ name: string; details: ContentMatchDetails; cacheKey: string } | null> {
	if (writer !== null) return null; // claimed, or undecidable: only a collection READ without a writer is frozen
	const cacheKey = `live-twin|${contentMatchCacheKey(root)}`;
	const cached = readContentMatchCache(cacheKey);
	if (cached && !cached.details) return null;
	if (cached?.details) {
		// Only the resolution is remembered: the sentinel is read again, as for a cached content-match.
		const current = await probeWsWriterSentinel(qdrant, cached.name, { timeoutMs: WRITER_SENTINEL_PROBE_TIMEOUT_MS });
		if (current !== null) return { name: cached.name, details: { ...cached.details, writer: current, cached: true }, cacheKey };
		contentMatchCache.delete(cacheKey); // its writer is gone: look again
	}
	const { match, complete } = await findLiveTwin(
		qdrant, root, collection, listWorkspaceCollections, WRITER_AGE_WARN_HOURS * 3_600_000);
	if (!match) {
		if (complete) writeContentMatchCache(cacheKey, collection);
		return null;
	}
	const details = { ...toContentMatchDetails(match), left_frozen_collection: collection };
	if (complete) writeContentMatchCache(cacheKey, match.name, details);
	return { name: match.name, details, cacheKey };
}

/** One root's hash ladder: every spelling probed at once, then the reader's selection among the ones that exist. */
interface HashLadder {
	variants: string[];
	existing: VariantCandidate[];
	unreachable: string[];
	liveness: Map<string, { ratio: number; checked: number } | null> | null;
	writers: Map<string, WsWriterSignal | null | undefined> | null;
	selection: VariantSelection | null;
}

/**
 * The reader's hash ladder for ONE root — the requested workspace, or (#5825)
 * one of its git ancestors. Extracted from handleCodebaseSearchUnbounded so both
 * are probed by the same code, and with no variant found plus a network failure
 * the failure propagates (the outer catch classifies it qdrant_unreachable, never
 * collection_not_found — #2636).
 */
async function probeHashLadder(qdrant: any, root: string): Promise<HashLadder> {
	// #4352: every spelling of the same folder can own its own collection (one per
	// seat that indexed it under that spelling), so stopping at the first variant
	// that exists let the spelling of the argument pick the corpus: D:/Dev/… landed
	// on a frozen 328k-point copy instead of the live 486k-point one. Probe all
	// variants at once and serve the largest; a tie keeps the earlier spelling.
	// #2609 q3 (2026-10-31): "largest" is only a proxy for "live" — it inverts when a
	// stale spelling kept accumulating junk (see selectVariantCollection). Liveness
	// now decides among the variants that exist; points rank the rest.
	const variants = getWorkspaceCollectionVariants(root);
	const probes = await Promise.allSettled(variants.map(async variant => {
		const collectionInfo = await withTransportRetry<any>(() => qdrant.getCollection(variant));
		if (collectionInfo.status === undefined) return null;
		return { name: variant, points: ((collectionInfo as any)?.points_count ?? null) as number | null };
	}));
	const existing = probes.flatMap(p => (p.status === 'fulfilled' && p.value ? [p.value] : []));
	// #2636: a 404 means "this variant doesn't exist"; a network/TLS error means the
	// backend did not answer. With no variant found, propagate it so the outer catch
	// classifies it as qdrant_unreachable (not collection_not_found); with one found,
	// serve it and name the variants that could not be probed.
	const unreachable = variants.filter((_, i) => {
		const p = probes[i];
		return p.status === 'rejected' && isNetworkErrorLike(p.reason);
	});
	if (existing.length === 0 && unreachable.length > 0) {
		throw (probes.find(p => p.status === 'rejected' && isNetworkErrorLike(p.reason)) as PromiseRejectedResult).reason;
	}
	// #2609 q3: probe liveness of EVERY existing variant so the liveness preference
	// (selectVariantCollection) can override #4352's points ranking. Each probe is
	// one payload-only 200-point scroll, all in parallel under the same timeout, and
	// only when ≥2 variants exist — the common single-collection case pays nothing.
	// Probing a subset chosen by points was reviewed out (ms#1599, blocking hold 1):
	// with ≥3 variants the top-2 by points are exactly the two the pathology inflates,
	// so the live canonical is never measured while the response claims
	// basis:'liveness'. There are only a handful of spellings — probe them all.
	let liveness: HashLadder['liveness'] = null;
	if (isContentMatchLivenessEnabled() && existing.length >= 2) {
		const bounded = (p: Promise<{ dirs: Set<string>; paths: string[] } | null>) => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const timeout = new Promise<null>(r => {
				timer = setTimeout(() => r(null), VARIANT_LIVENESS_PROBE_TIMEOUT_MS);
			});
			// clearTimeout on BOTH exits: the losing setTimeout of a Promise.race
			// otherwise stays pending for the full bound on every search (review ms#1599).
			return Promise.race([p, timeout])
				.then(
					v => { clearTimeout(timer); return v; },
					() => { clearTimeout(timer); return null; });
		};
		const sigs = await Promise.all(existing.map(v => bounded(getCollectionSignature(qdrant, v.name))));
		liveness = new Map();
		existing.forEach((v, i) => {
			const sig = sigs[i];
			liveness!.set(v.name, sig ? estimateCollectionLiveness(sig.paths, root) : null);
		});
	}
	// #4863: the writer signal is the freshness discriminator — a variant
	// claimed by an RSM ws-writer sentinel is the corpus a refresh loop
	// serves; a variant whose sentinel reads EMPTY is a frozen legacy
	// corpus. Probed fail-open; the served collection's signal becomes
	// the response's freshness field. selectVariantCollection stays pure:
	// same call the probe module makes, one rule in one place.
	let writers: HashLadder['writers'] = null;
	if (isWriterSignalEnabled() && existing.length > 0) {
		writers = new Map();
		await Promise.all(existing.map(async v => {
			writers!.set(v.name, await probeWsWriterSentinel(qdrant, v.name, { timeoutMs: WRITER_SENTINEL_PROBE_TIMEOUT_MS }));
		}));
	}
	return { variants, existing, unreachable, liveness, writers, selection: selectVariantCollection(existing, liveness, writers) };
}

/**
 * #5875 (1): a workspace is a PATH, and the ws-* collection name is a hash of the
 * ABSOLUTE path. A short name ("roo-extensions") hashed to a ws-* name that never
 * existed; its on-disk signature was null (content-match could accept nothing);
 * and the collection_not_found reply sent the reader to re-index. Refuse at once.
 */
export function isAbsoluteWorkspacePath(workspace: string): boolean {
	const w = workspace.trim();
	return isAbsolute(w) || /^[A-Za-z]:[\\/]/.test(w) || w.startsWith('\\\\');
}

/**
 * #5875 (1): known local roots (MCP roots cache, WORKSPACE_PATH) whose last
 * segment equals the short name the caller passed — offered as a suggestion.
 */
async function knownLocalRootsWithName(shortName: string): Promise<string[]> {
	try {
		// A call with no explicit workspace populates the MCP roots cache when the
		// client answers listRoots(); a client without roots throws — caught below.
		await resolveWorkspace();
	} catch {
		/* no roots, no env — nothing to suggest */
	}
	const known = [
		...getCachedRoots(),
		...(process.env.WORKSPACE_PATH ? [process.env.WORKSPACE_PATH] : []),
	];
	const wanted = shortName.trim().toLowerCase();
	return [...new Set(known)].filter(root => {
		const last = root.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).pop();
		return last !== undefined && last.toLowerCase() === wanted;
	});
}

async function buildNonAbsoluteWorkspaceRefusal(workspace: string): Promise<CallToolResult> {
	const matching = await knownLocalRootsWithName(workspace);
	return {
		isError: true,
		content: [{
			type: 'text',
			text: JSON.stringify({
				status: 'workspace_not_absolute',
				message: `workspace "${workspace}" is not an absolute path — no search was run. The collection name is a hash of the absolute path, so a short name or relative path can never resolve a collection.`,
				hint: matching.length > 0
					? `Pass the absolute path. Known local root(s) with this name: ${matching.map(r => `"${r}"`).join(', ')}.`
					: 'Pass the absolute path of the workspace, e.g. "D:/Dev/roo-extensions" or "/home/user/roo-extensions".',
				known_matching_roots: matching,
				workspace,
			}, null, 2)
		}]
	};
}

/**
 * #4879: codebase_search bounded by {@link codebaseSearchDeadlineMs}. The
 * unbounded search keeps running after the deadline (no cancellation) — its
 * own Qdrant/embedding timeouts end it; its late result is dropped.
 */
export async function handleCodebaseSearch(args: CodebaseSearchArgs): Promise<CallToolResult> {
	const phase: CodebaseSearchPhase = { current: 'workspace_resolution' };
	const deadlineMs = codebaseSearchDeadlineMs();
	phase.deadlineAt = deadlineMs > 0 ? Date.now() + deadlineMs : undefined;
	const work = handleCodebaseSearchUnbounded(args, phase);
	if (deadlineMs === 0) return work;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<CallToolResult>(resolve => {
		timer = setTimeout(() => resolve(buildDeadlineResponse(phase.current, deadlineMs)), deadlineMs);
	});
	try {
		return await Promise.race([work, deadline]);
	} finally {
		clearTimeout(timer);
	}
}

async function handleCodebaseSearchUnbounded(args: CodebaseSearchArgs, phase: CodebaseSearchPhase): Promise<CallToolResult> {
	const {
		query,
		workspace: explicitWorkspace,
		directory_prefix,
		limit = DEFAULT_LIMIT,
		min_score = DEFAULT_MIN_SCORE
	} = args;

	if (!query || query.trim().length === 0) {
		return {
			isError: true,
			content: [{ type: 'text', text: 'Le paramètre "query" est requis et ne peut pas être vide.' }]
		};
	}

	// #3999: borner la query envoyée à l'API d'embedding — une requête non bornée
	// part intégralement chez le provider pour un concept qui tient en une phrase.
	const MAX_EMBEDDING_QUERY_CHARS = 2000;
	if (query.length > MAX_EMBEDDING_QUERY_CHARS) {
		return {
			isError: true,
			content: [{ type: 'text', text: `Le paramètre "query" dépasse ${MAX_EMBEDDING_QUERY_CHARS} caractères (${query.length}) — une requête sémantique par concept n'a pas besoin d'être plus longue (#3999).` }]
		};
	}

	// #1861: Auto-detect workspace when not provided
	let workspace: string;
	let workspaceSource: string;
	try {
		const resolved = await resolveWorkspace(explicitWorkspace);
		workspace = resolved.workspace;
		workspaceSource = resolved.source;
	} catch {
		return {
			isError: true,
			content: [{ type: 'text', text: 'Le paramètre "workspace" est requis. Passez le chemin absolu du workspace, ex: "C:/dev/roo-extensions" ou "/home/user/project". L\'auto-détection n\'a pas pu résoudre le workspace (MCP roots indisponibles, WORKSPACE_PATH non configuré).' }]
		};
	}

	// #5875 (1): refuse a short name / relative path before hashing it — the
	// collection name is a hash of the absolute path, no signature can be read on
	// disk for a relative name, and collection_not_found would send the reader to
	// re-index instead of naming the one thing to fix.
	if (!isAbsoluteWorkspacePath(workspace)) {
		return await buildNonAbsoluteWorkspaceRefusal(workspace);
	}

	// Limiter le nombre de résultats
	const effectiveLimit = Math.min(Math.max(1, limit), MAX_LIMIT);
	const effectiveMinScore = Math.max(0, Math.min(1, min_score));
	// tests-rank-reranking (po-2024 c.194, GO ai-01 c.197): over-fetch a candidate pool so post-retrieval re-ranking (test-file malus +
	// per-file diversification, see block near result formatting) has headroom to work with.
	// Without this, capping a noisy file at 2 chunks would just shrink recall — there would be
	// no lower-ranked hits from other files to backfill the freed slots. The lot was 3× the
	// requested limit capped at MAX_LIMIT; the HNSW cost (hnsw_ef) is unchanged.
	// #5493: directory_prefix is a post-filter on filePath (ws-* points have no
	// pathSegments), so the Qdrant candidate pool is over-sampled when it is set —
	// queryLimit is computed once the main corpus's own restriction is known (#5825:
	// an ancestor's collection is restricted to the requested root's subtree first).
	const prefixSegments = directory_prefix ? directoryPrefixSegments(directory_prefix) : [];
	// #5820 (PR 1): the lot no longer follows the page — see CANDIDATE_LOT.
	const fetchLimit = prefixSegments.length > 0 ? CANDIDATE_LOT_WITH_PREFIX : CANDIDATE_LOT;

	// #4880: the cache entry THIS call served its resolution from (null when the
	// resolution was fresh). If the collection turns out to be gone (404), the entry
	// is dropped so the next search sweeps again instead of serving a dead name for
	// the whole TTL. Declared here so the catch block can see it.
	let contentMatchCacheEntry: { key: string; name: string } | null = null;

	try {
		phase.current = 'collection_resolution';
		// 1. Calculer les variantes possibles du nom de collection
		const primaryCollectionName = getWorkspaceCollectionName(workspace);

		// 2. Trouver la collection existante (essayer toutes les variantes)
		const qdrant = getQdrantClient();
		let collectionName = '';
		// Tracks how the collection was resolved — 'hash' (normal), 'content-match' (L1
		// fallback), or 'git-ancestor' (#5825: the main worktree of this worktree, or
		// the superproject of this submodule, owns the collection).
		let collectionResolvedBy: 'hash' | 'content-match' | 'git-ancestor' = 'hash';
		let contentMatchDetails: ContentMatchDetails | undefined;
		// #5825: the git ancestor whose collection serves this request — set when the
		// requested root's own ladder AND cache both miss and an ancestor resolves.
		let ancestorResolution: AncestorResolution | undefined;
		let gitAncestors: GitAncestor[] = [];
		// points_count of the hash-matched collection (if any). Used to detect the
		// "collection exists but is empty" blind-spot: the hash resolves to a real
		// collection that was never populated (e.g. the indexer hashed a different path
		// format → points went into another ws-* collection). (#2609/#2554 follow-up,
		// convergent finding web1 c.N+4 + po-2026 c.46: po-2023 sees 15 results from a
		// populated collection; web1/po-2026 get 0 from an empty one matched by hash.)
		let hashMatchedPointsCount: number | null = null;

		// The requested root's ladder (probeHashLadder: #4352 / #2609 q3 / #4863).
		const requestedLadder = await probeHashLadder(qdrant, workspace);
		const collectionVariants = requestedLadder.variants;
		// The ladder the RESPONSE describes: the requested root's, or the ancestor's
		// that ended up serving (#5825).
		let existingVariants = requestedLadder.existing;
		let unreachableVariants = requestedLadder.unreachable;
		let variantLiveness = requestedLadder.liveness;
		let writerSignals = requestedLadder.writers;
		let variantSelection = requestedLadder.selection;
		if (variantSelection) {
			collectionName = variantSelection.candidate.name;
			hashMatchedPointsCount = variantSelection.candidate.points;
		}


		// Phase B: Content-based fallback, then diagnostic (#2609/#2554 L1 fix)
		// #1085/#2455: Hash mismatches (backslash vs forward slash, case, file:// vs raw)
		// make the hash resolution miss the real collection even though the code IS indexed.
		// Convergent root-cause (po-2023 c.32 + po-2024 c.34): the hash is fundamentally
		// fragile cross-agent. Before returning an empty diagnostic, try matching the right
		// ws-* collection by CONTENT (its indexed top-level pathSegments vs the workspace's
		// actual directory structure on disk). If a strict match is found, serve it.
		//
		// TWO trigger conditions (follow-up to #644, finding web1 c.N+4 + po-2026 c.46):
		//  (1) No hash variant matched at all (`!collectionName`) — original case.
		//  (2) A hash variant matched a collection that EXISTS but is EMPTY
		//      (`hashMatchedPointsCount === 0`). The points went into another ws-* collection
		//      under a different hash; serving this empty one would return 0 results. Fall
		//      back to content-matching to find the populated one. The matched-but-empty
		//      collection is reset so the content-match can re-select the best candidate
		//      (including itself, if it turns out non-empty under a re-read — rare).
		const hashMatchedEmpty = collectionName !== '' && hashMatchedPointsCount === 0;
		if (hashMatchedEmpty) {
			collectionName = '';
		}
		// #6074: a collection no writer refreshes is left for the live one of the same
		// repository — an exact path hash says which corpus this path owned, not that
		// anyone still feeds it.
		if (collectionName) {
			phase.current = 'content_match_fallback';
			const twin = await liveTwinOf(qdrant, workspace, collectionName, writerSignals?.get(collectionName));
			if (twin) {
				collectionName = twin.name;
				collectionResolvedBy = 'content-match';
				contentMatchDetails = twin.details;
				contentMatchCacheEntry = { key: twin.cacheKey, name: twin.name };
				// The response describes the collection it serves, not the ladder it left.
				existingVariants = [];
				variantSelection = null;
			}
		}
		// #4880: a content-match resolution is cached per workspace — the sweep
		// (listWorkspaceCollections + the getCollection ranking loop + up to 64
		// signature scrolls) is paid ONCE per workspace per TTL, not once per search.
		// Only a SUCCESSFUL resolution is ever cached, and only the hash-MISS path
		// consults it: a hash-resolved collection stays more authoritative than a
		// remembered content-match.
		const contentMatchKey = contentMatchCacheKey(workspace);
		if (!collectionName) {
			const cachedResolution = readContentMatchCache(contentMatchKey);
			if (cachedResolution) {
				collectionName = cachedResolution.name;
				collectionResolvedBy = cachedResolution.ancestor ? 'git-ancestor' : 'content-match';
				// #5825: a remembered ancestor resolution — the redirect is restored with the name.
				ancestorResolution = cachedResolution.ancestor;
				// #4880 + #4863: the RESOLUTION is cached, the FRESHNESS verdict is
				// not. The ws-writer sentinel says WHO refreshes the corpus — a
				// remembered verdict would report a stale freshness for the whole
				// TTL ("liveness is NOT freshness", and a writer is not a memory).
				// One bounded retrieve re-reads it; the sweep is what we skip.
				const cachedWriter = isWriterSignalEnabled()
					? await probeWsWriterSentinel(qdrant, cachedResolution.name, { timeoutMs: WRITER_SENTINEL_PROBE_TIMEOUT_MS })
					: cachedResolution.details?.writer;
				if (cachedResolution.details) contentMatchDetails = { ...cachedResolution.details, writer: cachedWriter, cached: true };
				if (cachedResolution.ancestor) {
					// The ancestor's ladder is not re-run either: its one served variant
					// carries the re-read sentinel to the response's freshness field.
					writerSignals = new Map([[collectionName, cachedWriter]]);
					existingVariants = [{ name: collectionName, points: null }];
				}
				// Remembered so a 404 on the cached collection drops the entry.
				contentMatchCacheEntry = { key: contentMatchKey, name: cachedResolution.name };
			}
		}
		// #5825: a git FACT before any heuristic. A linked worktree has the main
		// worktree of the same repository; a submodule has the superproject that
		// lists it — whose ws-writer population already carries its files. Their
		// ladders are precise and cheap (a few git forks, one getCollection per
		// spelling), so they run before the requested root's content-match sweep,
		// nearest ancestor first. Measured on the #5564 corpus: 5 of 66 searches
		// answered collection_not_found for a worktree of mcps/internal and for
		// mcps/internal itself while the main clone held every target.
		if (!collectionName) {
			phase.current = 'git_ancestry';
			gitAncestors = await listGitAncestors(workspace, { deadlineAt: phase.deadlineAt });
			for (const ancestor of gitAncestors) {
				const ladder = await probeHashLadder(qdrant, ancestor.root);
				const served = ladder.selection?.candidate;
				// An EMPTY ladder hit is no more a corpus than for the requested root: the
				// ancestor's content-match below may still find the populated twin.
				if (!served || served.points === 0) continue;
				// #6074: the main checkout of a worktree can hash to a frozen collection too.
				const twin = await liveTwinOf(qdrant, ancestor.root, served.name, ladder.writers?.get(served.name));
				collectionName = twin?.name ?? served.name;
				collectionResolvedBy = 'git-ancestor';
				contentMatchDetails = twin?.details;
				ancestorResolution = {
					root: ancestor.root,
					relation: ancestor.relation,
					pathPrefix: ancestor.pathPrefix,
					via: ancestor.via,
					servedBy: twin ? 'content-match' : 'hash',
				};
				// The response describes the collection it serves: the ancestor's ladder stands in.
				existingVariants = twin ? [{ name: twin.name, points: null }] : ladder.existing;
				unreachableVariants = ladder.unreachable;
				variantLiveness = ladder.liveness;
				writerSignals = twin ? new Map([[twin.name, twin.details.writer]]) : ladder.writers;
				variantSelection = twin ? null : ladder.selection;
				writeContentMatchCache(contentMatchKey, collectionName, contentMatchDetails, ancestorResolution);
				break;
			}
		}
		if (!collectionName) {
			phase.current = 'content_match_fallback';
			const allWsCollections = await listWorkspaceCollections();

			// Pre-sort candidates by points_count desc (heuristic: the indexed workspace is
			// usually a large collection; also caps cost by probing the biggest first).
			const ranked: { name: string; points: number }[] = [];
			for (const wsCol of allWsCollections) {
				try {
					const info = await qdrant.getCollection(wsCol);
					ranked.push({ name: wsCol, points: (info as any)?.points_count ?? 0 });
				} catch {
					ranked.push({ name: wsCol, points: -1 });
				}
			}
			ranked.sort((a, b) => b.points - a.points);
			const candidates = ranked.map(r => r.name);

			// Try content-based matching (STRICT threshold — never serve a low-confidence guess).
			const workspaceSignature = getWorkspaceRootSignature(workspace);
			// #4880: the sweep's counters — a candidate whose signature scroll was
			// cold is SKIPPED, and the count says so (a miss caused by cold
			// candidates must never read like "no collection matches").
			const contentMatchStats = { unprobed_candidates: 0 };
			let contentMatch = workspaceSignature
				? await findCollectionByContent(qdrant, candidates, workspaceSignature, workspace, contentMatchStats)
				: null;
			// #5825: the requested root's sweep missed — the SAME candidates are swept
			// against each git ancestor's own top-level dirs, nearest first, stopping at
			// the first strict match (a worktree of a submodule reaches its main
			// worktree first, then the superproject whose population carries it).
			let contentMatchAncestor: GitAncestor | undefined;
			if (!contentMatch && gitAncestors.length > 0) {
				phase.current = 'git_ancestry';
				for (const ancestor of gitAncestors) {
					const signature = getWorkspaceRootSignature(ancestor.root);
					const match = signature
						? await findCollectionByContent(qdrant, candidates, signature, ancestor.root, contentMatchStats)
						: null;
					if (match) {
						contentMatch = match;
						contentMatchAncestor = ancestor;
						break;
					}
				}
			}

			if (contentMatch) {
				// Strict content-match found — serve results from this collection.
				collectionName = contentMatch.name;
				if (contentMatchAncestor) {
					collectionResolvedBy = 'git-ancestor';
					ancestorResolution = {
						root: contentMatchAncestor.root,
						relation: contentMatchAncestor.relation,
						pathPrefix: contentMatchAncestor.pathPrefix,
						via: contentMatchAncestor.via,
						servedBy: 'content-match',
					};
				} else {
					collectionResolvedBy = 'content-match';
				}
				contentMatchDetails = toContentMatchDetails(contentMatch);
				// #4880: only a SUCCESSFUL resolution is cached — a miss or an
				// error never reaches this line. And only a COMPLETE sweep: when a
				// candidate was skipped cold, the winner was chosen without it — the
				// live collection may be the skipped one, and caching would pin a
				// stale twin for the whole TTL. The next search re-sweeps instead.
				if ((contentMatch.unprobed_candidates ?? 0) === 0) {
					writeContentMatchCache(contentMatchKey, contentMatch.name, contentMatchDetails, ancestorResolution);
				}
			} else {
				// No strict content-match → honest diagnostic. Enrich with the collection
				// signatures we probed so the caller can identify theirs visually.
				// #3174 (defect 4): top_dirs rides on every existing_collections entry
				// UNCONDITIONALLY. The caller can list their own workspace's root dirs even
				// when we could not (worktree/hash-mismatch path leaves workspaceSignature
				// null and collection_signatures empty) — the diagnostic must still let
				// them self-identify. One payload-only scroll per diagnostic entry.
				const collectionDiagnostics = [];
				const sigByCollection = new Map<string, string[] | null>();
				// #4880: the diagnostic's own signature scrolls are BOUNDED too —
				// they hit the SAME cold collections the sweep just skipped, and an
				// unbounded scroll here would re-create the deadline the bound was
				// written to avoid.
				const diagnosticTimeoutMs = resolveContentMatchSignatureTimeout(process.env.CONTENT_MATCH_SIGNATURE_TIMEOUT_MS);
				for (const r of ranked.slice(0, 10)) {
					const sig = await boundedDiagnosticSignature(qdrant, r.name, diagnosticTimeoutMs);
					const topDirs = sig && sig.dirs ? [...sig.dirs].slice(0, 8) : null;
					sigByCollection.set(r.name, topDirs);
					collectionDiagnostics.push({
						collection: r.name,
						points_count: r.points,
						status: r.points >= 0 ? 'green' : 'error',
						top_dirs: topDirs
					});
				}

				// Report how many candidates the fallback ACTUALLY probed, not how many
				// exist — with a cap, "over N collections" where N > scanned overstates
				// coverage and hides the cap as a failure mode (CoursIA-2 fleet finding).
				const scannedCandidates = Math.min(candidates.length, CONTENT_MATCH_MAX_CANDIDATES);

				// Legacy shape (kept for existing consumers): top-5 signature samples, only
				// when we could read the workspace dirs and compare them to something.
				// Reads the map populated above — no extra scroll calls.
				const signatureSamples: Record<string, string[]> = {};
				if (workspaceSignature) {
					for (const r of ranked.slice(0, 5)) {
						const dirs = sigByCollection.get(r.name);
						if (dirs && dirs.length > 0) signatureSamples[r.name] = dirs;
					}
				}

				// #5825: name the git relationship instead of leaving a worktree or a
				// submodule of an indexed repository read as "introuvable" — and say
				// what was tried on each ancestor (its ladder, then its content-match).
				const gitAncestryNote = gitAncestors.length > 0
					? ` This checkout is a git ${gitAncestors[gitAncestors.length - 1].via.join(', itself a ')}; the ws-* collections of these ancestor checkout(s) were tried the same way (hash ladders, then content-match against their own top-level dirs) and none matched either (git_ancestors_tried).`
					: '';

				return {
					isError: false,
					content: [{
						type: 'text',
						text: JSON.stringify({
							status: 'collection_not_found',
							message: `No Qdrant collection matching workspace "${workspace}" (primary hash: ${primaryCollectionName}). ${collectionVariants.length} hash variants tried + content-based fallback over ${scannedCandidates} of ${candidates.length} ws-* collections, no strict match. Acceptance is: ≥1 shared discriminant dir AND (Jaccard ≥ ${CONTENT_MATCH_MIN_JACCARD} OR (overlap ≥ ${CONTENT_MATCH_MIN_OVERLAP} AND ≥2 shared discriminant dirs)).${gitAncestryNote}`,
							hint: gitAncestors.length > 0
								? 'This checkout has no collection of its own and none of its git ancestors resolves one either. Index the ancestor checkout at the path listed in git_ancestors_tried (a search on that path then resolves by hash), or give this checkout its own collection: roosync_indexing(action:"index_code_ws", workspace:"<this path>", hash_path_prefix:"<absolute path as indexed>", bootstrap:true) — a dry run by default, read its report, then dry_run:false.'
								: hashMatchedEmpty
								? `This path has a collection of its own (${variantSelection?.candidate.name}), and it is EMPTY: nothing is indexed there, and no other collection matches this repository strictly. Fill it: roosync_indexing(action:"index_code_ws", workspace:"<this path>", hash_path_prefix:"<this path>", bootstrap:true) — a dry run by default, read its report, then dry_run:false. If the repository is indexed under another path (collection signatures below), search under that path instead.`
								: 'The workspace hash differs from what the indexer used AND no collection\'s indexed top-level dirs match yours strictly. Inspect the collection signatures below to identify yours and search under the path it was indexed from, or give this workspace its own collection: roosync_indexing(action:"index_code_ws", workspace:"<this path>", hash_path_prefix:"<absolute path as indexed>", bootstrap:true) — a dry run by default, read its report, then dry_run:false.',
							tried_variants: collectionVariants,
							primary_hash: primaryCollectionName,
							hash_matched_empty: hashMatchedEmpty,
							workspace: workspace,
							workspace_source: workspaceSource,
							workspace_signature: workspaceSignature ? [...workspaceSignature] : null,
							content_match_attempted: true,
							content_match_jaccard_threshold: CONTENT_MATCH_MIN_JACCARD,
							content_match_overlap_threshold: CONTENT_MATCH_MIN_OVERLAP,
							content_match_discriminant_dirs_required: { jaccard_path: 1, overlap_path: 2 },
							content_match_candidates_total: candidates.length,
							content_match_candidates_scanned: scannedCandidates,
							// #4880: candidates the sweep could NOT probe (their signature
							// scroll was cold). A miss with this count > 0 is a cold-cache
							// miss, not a proof that no collection matches — without it the
							// two read identically.
							content_match_unprobed_candidates: contentMatchStats.unprobed_candidates,
							// #5825: the git ancestors of this checkout (nearest first) — all tried.
							git_ancestors_tried: gitAncestors.map(a => ({
								root: a.root,
								relation: a.relation,
								path_prefix: a.pathPrefix,
								via: a.via,
							})),
							collection_signatures: signatureSamples,
							existing_collections: collectionDiagnostics,
							fallback_list_tried: true,
							troubleshooting: {
								hash_mismatch: 'Path format differs between indexing and search. Common on Windows: backslash vs forward slash, case differences, UNC prefixes.',
								action: 'Search under the path the collection was indexed from, or index this workspace with roosync_indexing(action:"index_code_ws") — the full call is in hint.'
							}
						}, null, 2)
					}]
				};
			}
		}

		// #5825: an ancestor's collection indexes the WHOLE ancestor checkout. The main
		// corpus is restricted to the requested root's subtree (servedPrefixSegments),
		// on top of any caller prefix.
		const servedPrefixSegments = ancestorResolution ? directoryPrefixSegments(ancestorResolution.pathPrefix) : [];
		const mainPrefixSegments = [...servedPrefixSegments, ...prefixSegments];
		// #5824 review (ai-01, 30/12): the prefix the answer names. With an ancestor
		// redirect and no caller prefix (servedPrefixSegments alone), the caller's
		// `directory_prefix` is undefined and the no-file answer read
		// `directory_prefix 'undefined'` — name the served path prefix instead.
		const directoryPrefixLabel = directory_prefix && directory_prefix.trim() ? directory_prefix : mainPrefixSegments.join('/');
		// The checkout whose files the served collection indexes: the requested root,
		// or (#5825) its ancestor — coverage and the re-index remedy name THAT path.
		const servedRoot = ancestorResolution?.root ?? workspace;

		// #5824 (decision ai-01, 2026-12-27): the directory_prefix goes INTO the Qdrant
		// query as a `filePath` keyword filter built from the workspace's own files under
		// the prefix (measured 27/12 on the roo-extensions collection: unfiltered, 0 of
		// the 599 `docs` files entered the 300-candidate pool → 0 results; the filtered
		// query ranks docs passages, 363 ms). The listing is the writer's own population
		// (`listWsWriterPopulationPaths`: parent + first-hand submodule, forward slashes)
		// — the SAME list the `ws-` writer indexes, so filter and corpus cannot drift.
		//  - 0 file under the prefix: answer at once with the closest existing folders,
		//    no embedding and no vector query — the corpus under that prefix is empty;
		//  - more than PREFIX_QUERY_FILTER_MAX_FILES files: the #5493 post-filtered pool
		//    stays the path (the request body would grow ~160 B per file for nothing);
		//  - listing unavailable (not a git checkout): same fallback, present behaviour.
		let prefixQueryFilter: string[] | null = null;
		let prefixFilterFiles = 0;
		// #5824 review (ai-01, 30/12): an EMPTY listing proves nothing (index unreadable
		// or behind) — it used to read as "no file under the prefix" and answer
		// `directory_prefix_no_files`. Only a non-empty listing may prove that; an
		// empty one keeps the previous path, like an unavailable listing below.
		if (mainPrefixSegments.length > 0) {
			const population = await listWsWriterPopulationPaths(servedRoot).catch(() => null);
			if (population !== null && population.length > 0) {
				const underPrefix = pathsUnderDirectoryPrefix(population, mainPrefixSegments);
				if (underPrefix.length === 0) {
					return buildDirectoryPrefixNoFilesResponse({
						query,
						workspace,
						workspaceSource,
						collection: collectionName,
						collectionResolvedBy,
						ancestorResolution,
						directoryPrefix: directoryPrefixLabel,
						prefixSegments: mainPrefixSegments,
						servedRoot,
						closest: closestExistingDirectories(population, mainPrefixSegments),
						minScore: effectiveMinScore,
						// #6075: the listing proves no corpus holds the prefix; the disk says
						// whether the folder is there and git ignores it. One stat and, when
						// the folder is there, one `git check-ignore`.
						folder: await probeDirectoryOnDisk(servedRoot, mainPrefixSegments),
					});
				}
				// #6099: over the bound, count only what this collection can hold. CoursIA keeps
				// 12,080 registry `.yaml` under `scripts/`, never indexed here: 15,836 files
				// listed, 3,633 indexable, and every search in that folder lost its filter.
				const filterFiles = underPrefix.length <= PREFIX_QUERY_FILTER_MAX_FILES
					? underPrefix
					: underPrefix.filter((path) => classifyZooPath(path) === 'eligible');
				if (filterFiles.length > 0 && filterFiles.length <= PREFIX_QUERY_FILTER_MAX_FILES) {
					prefixQueryFilter = filePathFilterVariants(filterFiles);
					prefixFilterFiles = filterFiles.length;
				}
			}
		}
		// #5824: a query filtered on the prefix already ranks the prefix's corpus — the
		// normal lot of 150 is enough. Without the filter the #5493 post-filtered pool
		// keeps its over-sampling (10 × limit up to the cap; `fetchLimit` is 300 there).
		const queryLimit = mainPrefixSegments.length > 0
			? (prefixQueryFilter !== null
				? CANDIDATE_LOT
				: Math.min(Math.max(fetchLimit, effectiveLimit * PREFIX_OVERFETCH_FACTOR), PREFIX_OVERFETCH_CAP))
			: fetchLimit;

		// #2609 V2(c)(b): partial-collection detection at resolution time. A
		// hash-matched but PARTIAL collection (V2(b): 883/5013, src/tools/roosync
		// absent) is served as-is — the L1 fallback only fires on miss/empty. This
		// surfaces the state in the response so callers can propose a reindex
		// instead of reading silence as coverage. Fail-open: no `coverage` block
		// when the ratio is undecidable (scroll error, workspace not on disk).
		// #4352: started here, read after the search (startCollectionCoverage).
		const coverageCount = startCollectionCoverage(qdrant, collectionName, servedRoot);
		// #4352 (a3): resolve the supplement collection now — the `git config` fork and
		// the 5-minute cache lookup overlap the embedding call below. Keyed on the
		// REQUESTED root: a worktree shares its repository's remote, a submodule has
		// its own — either way the supplement's paths are relative to the requested root.
		const supplementProbe = startSupplementProbe(workspace);

		// 3. Générer l'embedding de la requête (uses dedicated codebase embedding client)
		// #3279: Fast-fail check BEFORE the 60s OpenAI client timeout. If the breaker
		// is open, return immediately with an informative error pointing to the
		// non-semantic fallback (roosync_search text, or our own tryTextFallback).
		if (isCodebaseEmbeddingBreakerOpen()) {
			return buildBreakerOpenResponse(query, workspace);
		}

		// #6080: what the query names without an extension — a file stem, a rare identifier
		// (name-anchors.ts). Started here so that git runs while the query is embedded.
		const nameResolution = resolveNameAnchors(query, {
			root: servedRoot,
			population: () => listWsWriterPopulationPaths(servedRoot),
			inScope: (path) => filePathMatchesDirectoryPrefix(path, mainPrefixSegments),
		});

		phase.current = 'embedding';
		const embeddingClient = getCodebaseEmbeddingQueryClient();
		const embeddingModel = getCodebaseEmbeddingModel();

		let queryVector: number[];
		try {
			const embeddingResponse = await embeddingClient.embeddings.create({
				model: embeddingModel,
				input: query
			});
			// #3999: valider la réponse AVANT de la pousser dans Qdrant — une
			// réponse vide/malformée (quota, erreur partielle) donnait un vecteur
			// undefined qui échouait en aval, loin de la cause. Pas de pin de
			// dimension ici : la collection peut différer de EMBEDDING_DIMENSIONS
			// (pipeline skeleton) — un mismatch de dimension Qdrant reste explicite.
			const rawVector = embeddingResponse.data?.[0]?.embedding;
			if (!Array.isArray(rawVector) || rawVector.length === 0 || !rawVector.every(Number.isFinite)) {
				throw new Error(`Réponse embedding invalide du modèle ${embeddingModel} (vide ou malformée) — #3999`);
			}
			queryVector = rawVector;
			// #3279: success — close the breaker if it was previously open
			recordCodebaseEmbeddingSuccess();
		} catch (embeddingError) {
			// #3279: Auth errors (401/403) are PERSISTENT — no point in retrying or fallback.
			// Skip the breaker/fallback and let the outer classifier surface the auth failure.
			const errorMsg = embeddingError instanceof Error ? embeddingError.message : String(embeddingError);
			const errorStatus = (embeddingError as any)?.status || (embeddingError as any)?.response?.status;
			const isAuthError = errorStatus === 401 || errorStatus === 403 ||
				errorMsg.includes('API key') || errorMsg.includes('Unauthorized') || errorMsg.includes('Forbidden');
			if (isAuthError) {
				const tagged = embeddingError instanceof Error
					? Object.assign(embeddingError, { __codebase_search_source: 'embedding' as const })
					: new Error(errorMsg);
				if (!(embeddingError instanceof Error)) (tagged as any).__codebase_search_source = 'embedding';
				throw tagged;
			}
			// #3279: Network/timeout/unexpected — record failure (opens breaker for TTL),
			// then attempt text fallback so the agent gets SOMETHING instead of a dead error.
			recordCodebaseEmbeddingFailure(errorMsg);
			phase.current = 'text_fallback';
			const fallbackResult = await tryTextFallback(qdrant, collectionName, query, effectiveLimit, directory_prefix, workspace, {
				servedPrefixSegments,
				redirect: ancestorResolution ? buildWorkspaceRedirect(workspace, collectionName, ancestorResolution) : undefined,
			});
			if (fallbackResult) {
				return fallbackResult;
			}
			// Fallback itself failed — tag the error as embedding-originated so the outer
			// classifier routes it to embedding_unreachable/embedding_timeout instead of
			// misclassifying it as qdrant_unreachable (see classifier: 'embedding' branch).
			const tagged = embeddingError instanceof Error
				? Object.assign(embeddingError, { __codebase_search_source: 'embedding' as const })
				: new Error(errorMsg);
			if (!(embeddingError instanceof Error)) (tagged as any).__codebase_search_source = 'embedding';
			throw tagged;
		}

		// 4. Filtre de base. #5493 : directory_prefix n'est PLUS traduit en
		// `pathSegments.N` ici — les points ws-* écrits par runWsIndexWriter
		// (toZooPointPayload, parité Zoo #4736) n'ont PAS de `pathSegments` : le
		// filtre ANN ne matchait que le résidu d'un indexeur antérieur et la
		// réponse sortait vide sans le dire. Le préfixe est appliqué plus bas sur
		// le `filePath` normalisé de chaque candidat (segment par segment), la
		// requête étant sur-échantillonnée (queryLimit).
		const filter: any = {
			must_not: [
				{ key: 'type', match: { value: 'metadata' } },
				// #1178: Exclude roo-code/ submodule (reference only)
				{ key: 'pathSegments.0', match: { value: 'roo-code' } },
				// Exclude i18n directories
				{ key: 'pathSegments.0', match: { value: 'i18n' } },
			]
		};
		// #5824: the directory_prefix IN the query — a keyword match on the indexed
		// `filePath` of the workspace's files under the prefix (both separator spellings,
		// filePathFilterVariants). Without the filter (listing unavailable, or more files
		// than PREFIX_QUERY_FILTER_MAX_FILES) the #5493 post-filter below enforces it.
		if (prefixQueryFilter) {
			filter.must = [{ key: 'filePath', match: { any: prefixQueryFilter } }];
		}

		// 5. Effectuer la recherche
		// #2267: Use native Qdrant timeout (seconds) to prevent indefinite hangs.
		// Follows #1275 convention used in task-searcher.ts and search-semantic.tool.ts.
		const searchTimeoutSec = Math.ceil(parseInt(process.env.QDRANT_SEARCH_TIMEOUT_MS || '30000', 10) / 1000);
		// #4880: the shared client aborts at QDRANT_TIMEOUT_MS (15 s) — under the
		// 30 s server budget handed below, which then never applied. Both vector
		// queries (main + supplement) run on a client whose abort sits above it.
		// Kill switch QDRANT_SEARCH_TIMEOUT_ALIGN=0 → shared client.
		const searchClientTimeoutMs = resolveSearchClientTimeoutMs();
		const searchQdrant = searchClientTimeoutMs === null
			? qdrant
			: getQdrantClient({ timeoutMs: searchClientTimeoutMs });
		phase.current = 'qdrant_query';
		// #4352 (a3): the main query is STARTED here and awaited after the supplement
		// query, so the two corpora cost one round trip together, not two. The
		// supplement call is fail-open and bounded by its own timeout, so awaiting it
		// first cannot extend the search's worst case beyond its own budget.
		const searchPromise = withTransportRetry(() => searchQdrant.query(collectionName, {
			query: queryVector,
			filter: filter,
			score_threshold: effectiveMinScore,
			limit: queryLimit,
			params: {
				hnsw_ef: 256,
				exact: false
			},
			timeout: searchTimeoutSec,
			with_payload: {
				include: ['filePath', 'codeChunk', 'startLine', 'endLine', 'pathSegments']
			}
		}));
		// A rejected main query stays unhandled for the whole supplement round trip
		// (git fork + second query), which outlives a tick: Node then reports an
		// unhandled rejection and fails the CI run even though the search answers
		// correctly. This keeps the rejection handled while it is in flight; the
		// error is still propagated by the `await` below.
		searchPromise.catch(() => {});

		// #4352 (a3): the supplement corpus, queried with the same vector and the same
		// bounds. Fail-open: a missing/absent/unreachable `sup-` collection yields zero
		// points plus a reason, never an error for the caller.
		const supplement = await collectSupplementHits(searchQdrant, supplementProbe, workspace, queryVector, {
			limit: fetchLimit,
			minScore: effectiveMinScore,
			directoryPrefix: directory_prefix,
			timeoutSec: searchTimeoutSec,
		});

		// #5990: the files the query NAMES (see filenameAnchorsOf). Resolved against the
		// writer's population, fetched by `filePath` keyword in both spellings with NO
		// score threshold — the measured miss was a 0.43 chunk that min_score never let
		// Qdrant return, so no downstream re-rank could rescue it. Issued while the main
		// query is still in flight; fail-open like the supplement: a failed fetch leaves
		// the search's own answer intact. One lot per corpus, deduplicated by point id.
		const filenameAnchors = filenameAnchorsOf(query);
		let filenameAnchorFiles: string[] = [];
		let filenameAnchorPopulationRead = false;
		let filenameAnchorFetchFailures = 0;
		// #6075: the names the listing does not hold, and what the disk says of them.
		let filenameAnchorDisk: FilenameAnchorDisk[] = [];
		let anchoredMain: any[] = [];
		let anchoredSupplement: any[] = [];
		// The named files as the corpora may spell them (see supplementAnchorFiles below).
		const filenameAnchorPaths = new Set<string>();
		// The listing spells its paths relative to the SERVED root. The supplement is keyed
		// on the remote of the REQUESTED workspace: served from an ancestor (a submodule
		// answered by its superproject, #5825), its paths are relative to the submodule.
		// It is asked for both spellings; the main corpus only holds the first.
		const supplementSpelling = (f: string): string[] => (servedPrefixSegments.length > 0 && filePathMatchesDirectoryPrefix(f, servedPrefixSegments)
			? [f, stripLeadingPathSegments(f, servedPrefixSegments.length)]
			: [f]);
		if (filenameAnchors.length > 0) {
			const population = await listWsWriterPopulationPaths(servedRoot).catch(() => null);
			// An empty listing proves nothing (#5824 review): only a populated one can say
			// that no file carries the name.
			if (population !== null && population.length > 0) {
				filenameAnchorPopulationRead = true;
				filenameAnchorFiles = filesNamedByAnchors(population, filenameAnchors);
			}
			// #6075: a name the listing does not hold may still be a file — `.tmp/`, build
			// output, an ignored folder are not in it. The disk is asked then, and only
			// then: where the query spells the name, under the requested root first, then
			// under the root that serves the collection (see probeNamedPathOnDisk). The
			// ignored files are not listed to find it: one listing costs 24 s on web2.
			if (filenameAnchorPopulationRead && filenameAnchorFiles.length === 0) {
				const roots = servedRoot === workspace ? [workspace] : [workspace, servedRoot];
				filenameAnchorDisk = await Promise.all(filenameAnchors.map(async (anchor) => {
					const path = namedPathOf(anchor);
					const probe = await probeNamedPathOnDisk(roots, path);
					return { path, on_disk: filenameAnchorOnDisk(anchor, probe.stat), git_ignored: probe.git_ignored };
				}));
			}
			if (filenameAnchorFiles.length > 0 && filenameAnchorFiles.length <= FILENAME_ANCHOR_MAX_FILES) {
				const supplementAnchorFiles = filenameAnchorFiles.flatMap(supplementSpelling);
				for (const f of supplementAnchorFiles) filenameAnchorPaths.add(f.toLowerCase());
				const fetchAnchored = (collection: string, files: string[]) => withTransportRetry(() => searchQdrant.query(collection, {
					query: queryVector,
					filter: { must: [{ key: 'filePath', match: { any: filePathFilterVariants(files) } }] },
					limit: FILENAME_ANCHOR_LOT,
					params: { hnsw_ef: 256, exact: false },
					timeout: searchTimeoutSec,
					with_payload: { include: ['filePath', 'codeChunk', 'startLine', 'endLine', 'pathSegments'] },
				})).then(
					(res: any) => ((res?.points ?? []) as any[]).filter((p: any) => p?.payload?.filePath && p?.payload?.codeChunk),
					() => {
						filenameAnchorFetchFailures++;
						return [] as any[];
					},
				);
				[anchoredMain, anchoredSupplement] = await Promise.all([
					fetchAnchored(collectionName, filenameAnchorFiles),
					supplement.collection ? fetchAnchored(supplement.collection, supplementAnchorFiles) : Promise.resolve([]),
				]);
			}
		}
		// #6080: one chunk per named file or identifier, at most half the page, fetched while
		// the main query is still in flight. Fail-open, like the two fetches above.
		const nameAnchors = await nameResolution;
		const named = await fetchNamedChunks(nameAnchors.anchors, {
			corpora: [
				{ supplement: false, collection: collectionName, spell: (f: string) => filePathFilterVariants([f]) },
				...(supplement.collection
					? [{ supplement: true, collection: supplement.collection, spell: (f: string) => filePathFilterVariants(supplementSpelling(f)) }]
					: []),
			],
			most: Math.max(1, Math.floor(effectiveLimit / 2)),
			isTest: (file) => TEST_FILE_RE.test(file),
			query: (collection, must, lot) => withTransportRetry(() => searchQdrant.query(collection, {
				query: queryVector,
				filter: { must },
				limit: lot,
				params: { hnsw_ef: 256, exact: false },
				timeout: searchTimeoutSec,
				with_payload: { include: ['filePath', 'codeChunk', 'startLine', 'endLine', 'pathSegments'] },
			})).then((res: any) => (res?.points ?? []) as any[]),
		});
		const searchResults = await searchPromise;
		phase.current = 'post_processing';

		// #5990: the pin applies while the names resolve to at most FILENAME_ANCHOR_MAX_FILES
		// files — a name a folder's worth of files share is a word, not an anchor.
		const filenameAnchorPin = filenameAnchors.length > 0
			&& filenameAnchorFiles.length > 0
			&& filenameAnchorFiles.length <= FILENAME_ANCHOR_MAX_FILES;
		// The match runs on the STORED path, before the #5825 ancestor strip: a collection
		// served from an ancestor holds its paths relative to that ancestor, which is
		// the spelling the listing resolved the name against.
		const markAnchored = (points: any[]): any[] => {
			if (!filenameAnchorPin) return points;
			return points.map((p: any) => {
				const fp = String(p.payload?.filePath || '');
				if (!filenameAnchorPaths.has(fp.replace(/\\/g, '/').toLowerCase())
					&& !filenameAnchors.some((a) => filePathMatchesFilenameAnchor(fp, a))) return p;
				return { ...p, __anchored: true };
			});
		};
		// #6080: `points` with the named chunks of that corpus added once and labelled.
		const withNamed = (points: any[], supplementCorpus: boolean): any[] => {
			const chunks = named.chunks.filter((c: NamedChunk) => c.supplement === supplementCorpus);
			if (chunks.length === 0) return points;
			const namesOf = new Map(chunks.map((c: NamedChunk) => [c.point.id, c.names]));
			return dedupePointsById(points, chunks.map((c: NamedChunk) => c.point))
				.map((p: any) => (namesOf.has(p.id) ? { ...p, __named: namesOf.get(p.id) } : p));
		};

		// #4352: the coverage count started before the embedding, read within
		// CODEBASE_COVERAGE_WAIT_MS; still running → reported as pending.
		const coverageRead = await settleWithin(coverageCount, parseInt(process.env.CODEBASE_COVERAGE_WAIT_MS || '1000', 10));
		const coverage: CoverageInfo | null = coverageRead?.info ?? null;
		const coveragePending = coverageRead === undefined;
		// #4352: the blind spots ride in the cached coverage value; the response lifts them out.
		const { not_indexed_by_design: blindSpots, ...coverageBlock } = coverage ?? ({} as CoverageInfo);

		// 6. Formater les résultats
		// #2609/#2554: post-filter dead paths (orphans from rename/delete that the
		// roo-code indexer failed to GC). Filter only AFTER building the full candidate
		// list so we can detect the degenerate case where every hit is dead (e.g. wrong
		// workspace root, unmounted drive) and avoid silently returning 0 results.
		// #6091: a function of the main lot — run again when a further lot is read.
		let ancestorOutsideFiltered = 0;
		let directoryPrefixFiltered = 0;
		// #4352 (a3): supplement hits join the SAME pool — identical dead-path filter,
		// identical maluses, identical per-file cap and dedup below. `__supplement`
		// only labels the hit in the response; it never buys it rank.
		const supplementPoints: any[] = markAnchored(withNamed(dedupePointsById(supplement.points || [], anchoredSupplement), true)
			.filter((p: any) => p.payload?.filePath && p.payload?.codeChunk))
			.map((p: any) => ({ ...p, __supplement: true }));
		const poolOf = (mainLot: any[]): any[] => {
			ancestorOutsideFiltered = 0;
			directoryPrefixFiltered = 0;
			const rawHits: any[] = markAnchored(withNamed(dedupePointsById(mainLot, anchoredMain), false)
				.filter((p: any) => p.payload?.filePath && p.payload?.codeChunk));
			// #5825: an ancestor's collection indexes the WHOLE ancestor checkout. Keep
			// the requested root's subtree only, and make its paths relative to the
			// requested root, so every stage below (dead-path filter, block expansion,
			// results) reads the checkout the caller named.
			const mainHits: any[] = servedPrefixSegments.length === 0 ? rawHits : rawHits.flatMap((p: any) => {
				const filePath = String(p.payload.filePath);
				if (!filePathMatchesDirectoryPrefix(filePath, servedPrefixSegments)) {
					ancestorOutsideFiltered++;
					return [];
				}
				return [{ ...p, payload: { ...p.payload, filePath: stripLeadingPathSegments(filePath, servedPrefixSegments.length) } }];
			});
			const candidateHits: any[] = [...mainHits, ...supplementPoints];
			// #5493: directory_prefix is enforced HERE, on the normalized filePath of
			// every candidate (main + supplement) — never as a pathSegments ANN filter,
			// since ws-* points carry no pathSegments. Counts feed
			// directory_prefix_filter below so an emptied response says why.
			if (prefixSegments.length === 0) return candidateHits;
			return candidateHits.filter((p: any) => {
				if (filePathMatchesDirectoryPrefix(String(p.payload.filePath), prefixSegments)) return true;
				directoryPrefixFiltered++;
				return false;
			});
		};
		const firstLot: any[] = searchResults.points || [];
		let pooledHits: any[] = poolOf(firstLot);

		// #5824: the prefix post-filter runs on a pool bounded by `queryLimit`
		// (10 × limit, capped at PREFIX_OVERFETCH_CAP), so a prefix whose
		// candidates sit below that bound reads as an empty corpus — measured 25/12
		// 18:22Z: directory_prefix "docs", limit 6 -> queryLimit 60, 60/60
		// candidates excluded, 0 result, status success. When the prefix emptied
		// the pool, retry ONCE over the full over-fetch cap; nothing else changes
		// path, so the retry runs on that case only.
		let prefixRetry: { queryLimit: number; matched: number; filteredOut: number } | null = null;
		let prefixRetryFailure: { limit: number; mode: string } | null = null;
		let prefixRetrySkipped: { limit: number; remaining_ms: number; own_delay_ms: number } | null = null;
		if (prefixSegments.length > 0 && pooledHits.length === 0 && directoryPrefixFiltered > 0 && queryLimit < PREFIX_OVERFETCH_CAP) {
			const retryLimit = PREFIX_OVERFETCH_CAP;
			// #5824 follow-up (ms#2477 review, P3-2): the widened query may take up to its
			// own delay before the global deadline falls; started with less than that
			// left, the deadline response would replace the first pool anyway - the
			// answer the caller did not ask for. Not started, the first pool stays.
			const retryOwnDelayMs = searchTimeoutSec * 1000;
			const remainingMs = phase.deadlineAt !== undefined ? phase.deadlineAt - Date.now() : undefined;
			if (remainingMs !== undefined && remainingMs < retryOwnDelayMs) {
				prefixRetrySkipped = { limit: retryLimit, remaining_ms: remainingMs, own_delay_ms: retryOwnDelayMs };
			} else {
				// #5824 follow-up (ms#2477 review, P3-1): the widened query is a Qdrant
				// query; a deadline that falls during it must name that phase.
				phase.current = 'qdrant_query';
				// The widened query is a best effort, not a second chance to fail: when it
				// throws (a timeout over 500 candidates, a transport error), the answer
				// stays the one the bounded first pool gave - 0 result and its warning -
				// never the error of a retry the caller did not ask for.
				try {
					const retryResponse = await withTransportRetry(() => searchQdrant.query(collectionName, {
						query: queryVector,
						filter: filter,
						score_threshold: effectiveMinScore,
						limit: retryLimit,
						params: {
							hnsw_ef: 256,
							exact: false
						},
						timeout: searchTimeoutSec,
						with_payload: {
							include: ['filePath', 'codeChunk', 'startLine', 'endLine', 'pathSegments']
						}
					}));
					// Same two filters as the first pass, in the same order: payload shape,
					// ancestor subtree (#5825), then the caller's prefix.
					const retryMain: any[] = ((retryResponse.points || []) as any[])
						.filter((p: any) => p.payload?.filePath && p.payload?.codeChunk)
						.flatMap((p: any) => {
							if (servedPrefixSegments.length === 0) return [p];
							const filePath = String(p.payload.filePath);
							if (!filePathMatchesDirectoryPrefix(filePath, servedPrefixSegments)) return [];
							return [{ ...p, payload: { ...p.payload, filePath: stripLeadingPathSegments(filePath, servedPrefixSegments.length) } }];
						});
					let retryFiltered = 0;
					const retryPooled = [...retryMain, ...supplementPoints].filter((p: any) => {
						if (filePathMatchesDirectoryPrefix(String(p.payload.filePath), prefixSegments)) return true;
						retryFiltered++;
						return false;
					});
					prefixRetry = { queryLimit: retryLimit, matched: retryPooled.length, filteredOut: retryFiltered };
					pooledHits = retryPooled;
					directoryPrefixFiltered = retryFiltered;
				} catch (retryErr) {
					// Mode only, for the response: the caller learns that the retry failed
					// and its class in one word; the first pool remains the answer.
					// #5824 follow-up (ms#2477 review, P3-2): the failure probe (the
					// classifier's /healthz, then its light POST) is capped at 2 s; left
					// the whole remaining budget it could outlast the deadline, and the
					// deadline response would replace the first pool.
					const probeCapMs = 2000;
					const retryProbeBudgetMs = Math.max(0, Math.min(
						phase.deadlineAt !== undefined ? phase.deadlineAt - Date.now() : probeCapMs,
						probeCapMs));
					let probeTimer: ReturnType<typeof setTimeout> | undefined;
					const retryMode = await Promise.race([
						classifySearchError(retryErr, 'codebase_search', retryProbeBudgetMs).then((c) => c.mode, () => 'unknown'),
						new Promise<string>((resolve) => { probeTimer = setTimeout(() => resolve('unknown'), retryProbeBudgetMs); }),
					]);
					clearTimeout(probeTimer);
					prefixRetryFailure = { limit: retryLimit, mode: retryMode };
				} finally {
					phase.current = 'post_processing';
				}
			}
		}

		const reachableOf = (pool: any[]): { finalHits: any[]; deadPathsFiltered: number; allDead: boolean } => {
			const liveHits = pool.filter((point: any) => isFilePathReachable(point.payload.filePath, workspace));
			// Safety: if filtering killed ALL hits, the workspace root is likely wrong or
			// the drive is unmounted — return the raw hits with a warning instead of an
			// empty list, so the caller gets a signal rather than a silent zero.
			const allDead = pool.length > 0 && liveHits.length === 0;
			return allDead
				? { finalHits: pool, deadPathsFiltered: 0, allDead } // returned as-is, nothing filtered out
				: { finalHits: liveHits, deadPathsFiltered: pool.length - liveHits.length, allDead };
		};

		// tests-rank-reranking (po-2024 c.194 investigation, GO ai-01 c.197): post-retrieval re-ranking to
		// counter the test-files-rank-above-source asymmetry. text-embedding-3-small scores
		// descriptive test titles (natural-language intent like 'should allow sending between
		// workspaces') higher than the code source they test — the source carries syntactic
		// noise (generics, types, modifiers) that dilutes the signal. Measured firsthand
		// po-2024: test-title chunk 0.72 vs source chunk 0.68 on identical intent. The code
		// chunking lives in Roo Code (reference-only submodule); both correctives below are
		// post-retrieval only, no submodule change.
		//
		// B — test-file malus: nudge test files down (×0.85) so a source chunk scoring above
		//     0.85 × a test's raw score outranks it. Tests stay visible (degraded, not removed).
		//     #5820 (PR 1): ×0.95 until 2026-12-27 — measured 26/12 too gentle: the source of
		//     p23 stayed 4th under three test files of its own at ×0.95, 1st at ×0.85.
		// A — per-file diversification: a single noisy file can otherwise occupy most slots
		//     (measured: task-indexer.test.ts = 5/8). Cap at 2 chunks/file, backfill by score.
		// #3172 — fixture-file malus (×0.8): tests/fixtures/** captures embed source code as
		//     JSON strings, so they match code queries as well as the code itself and outrank
		//     the original (measured ai-01: fixture 0.702 above source, 2026-08-19). A fixture
		//     is never the actionable answer to "find the code that does X" — stronger malus
		//     than tests, still visible (degraded, not removed), multiplicative if both apply.
		// #2609 step 5(a) — tests/manual/: manual test scripts carry no .test./.spec.
		//     suffix and no __tests__ dir, so they ranked as source. Same anchoring as
		//     FIXTURE_FILE_RE below (start-of-path or after a separator, both OS slashes).
		// #5820 (PR 1) — Python test files: pytest names them `test_*.py` / `*_test.py`; no
		//     `.test.`/`.spec.` suffix and no `__tests__` dir, so they ranked as source.
		//     Measured 26/12 on p4: three `scripts/testing/python/test_*.py` at full score
		//     (0.68, 0.68, 0.68) filled the page of 3 above the organ the query asks for.
		//     Same anchoring as tests/manual/ (start of path or after a separator).
		const TEST_FILE_MALUS = 0.85;
		const FIXTURE_FILE_RE = /(^|[\\/])tests[\\/]fixtures[\\/]/;
		const FIXTURE_FILE_MALUS = 0.8;
		// #2609 V2 — data/config-file malus (×0.75). V2 names three confusable classes —
		//     "data / config / fixtures". Tests (×0.95 then) and fixtures (×0.8) were demoted;
		//     data/config files were not, and they won. Measured po-2024 2026-09-21, query
		//     `unified store Postgres join filters Qdrant semantic search results`: two
		//     `roo-config/baselines/*.json` entries took ranks 1-2 at 0.8849 — ABOVE every
		//     source chunk (best .ts 0.821) and with ZERO hit on the file that implements the
		//     JOIN. A config VALUE quotes the query vocabulary verbatim; the code that
		//     implements it carries syntactic noise. ×0.75 puts the measured 0.8849 at
		//     0.6637, below the real source hits, while staying visible (degraded, not
		//     removed) — a "where is X configured" query still finds its file.
		//     PRECEDENCE, not multiplication: a path already classified test/fixture is a
		//     captured blob the #3172 contract keeps VISIBLE at ×0.8. Compounding a second
		//     malus (0.8 × 0.75 = 0.6) would push a 0.70 fixture to 0.42, under min_score
		//     0.5 — i.e. silently remove it from recall. Those two classes are untouched.
		// #6099: YAML left this class. A workflow, a compose file, an environment file are
		//     written by hand and have no source elsewhere: they ARE the answer. Measured
		//     01/01/2027 on 60 known-answer questions, four repositories: 5 answers in the
		//     first ten with the malus, 43 without; the other questions lost none. Two
		//     kinds of YAML stay data: an entry of a `*.d/` registry (CoursIA holds 12,800,
		//     one per pair) and a lock file (`conda-lock.yml`, `pnpm-lock.yaml`).
		const DATA_FILE_RE = /\.(json|jsonc|json5|csv|tsv|ini|toml|lock)$|(^|[\\/])[^\\/]+\.d[\\/].*\.ya?ml$|(^|[\\/-])lock\.ya?ml$/i;
		const DATA_FILE_MALUS = 0.75;
		// #3174 (defect 3) — archive-file malus (×0.7): docs/archive/** carries
		// stale-by-design reports that quote current vocabulary verbatim, so they match
		// fresh queries as well as the living code and outrank it (measured po-2025
		// 2026-09-22: 2 docs/archive/reports/** hits in the top-8 of the
		// MAX_DASHBOARD_SIZE_BYTES probe, 0 hit on the real source; corroborated web1
		// c.287/c.488). ×0.7 (not the 0.5 floated in the issue) keeps the contract
		// "degraded, not removed": the measured archive hits sit at 0.72-0.75, and ×0.5
		// would push them under min_score 0.5 — silently removing them from recall,
		// exactly what the #2609 V2 precedence note forbids. PRECEDENCE over data, same
		// rationale: docs/archive/foo.json is first an archived document; compounding
		// 0.7 × 0.75 = 0.525 would drop a 0.75 archived config to 0.39.
		// #2609 V2(b) follow-up (po-2025, 2026-09-28) — the probe's negative is
		// a CORPUS defect, not a ranking one. Same query on two collections of
		// this workspace: the hash-resolved one (ws-d2ffd…) holds NO
		// src/tools/roosync chunk at all — dashboard.ts absent, so no lever
		// (malus or bonus) can surface the source there; a fresh twin of the
		// same repo returns the DEFINING source rank 1 (DashboardSizes
		// interface, the declaration site of the threshold; 0.7607 above the
		// tools-list script at 0.7587). The `const` line itself can never be a
		// chunk: the indexer drops nodes under MIN_BLOCK_CHARS=50 (roo-code
		// parser.ts:180/226) and the const is 43 chars — "definition in top-3"
		// can only mean the declaration site, on a corpus that holds the file.
		// #5820 PR 2 (decision ai-01, 2026-12-27) — the class is a PATH SEGMENT, `archive` or
		// `_archive`, wherever it sits. On roo-extensions (git ls-files, 27/12) `docs/archive/` is
		// 65 tracked files; the same stale-by-design documents sit under the same name elsewhere —
		// `scripts/_archive/` (77), `docs/_archive/` (29), `docs/roosync/archive/` (23),
		// `docs/architecture/archive/` (21), `docs/suivi/archive/` (19), `docs/dev/*/archive/`
		// (36), `docs/mcp/archive/` (5), `docs/audit/archive/` (3) — and were on the pages at full
		// score as ordinary documents (PR 1 bench, §4). Segment-exact: `archive-configuration/` and
		// `task-archiver/` are living directories, and the plural `archives/` is not in the class.
		// The existing ×0.7, nothing new to tune. Measured (PR 2 bench): on 4 of the 13 probes
		// an archived document left the page for a living one — golden 2, s3-recorded 3, s3-50 4, p1 3
		// — and 1 of the 14 probe targets moved, the source hit of s3-50 from rank 8 to 7.
		const ARCHIVE_FILE_RE = /(^|[\\/])_?archive[\\/]/;
		const ARCHIVE_FILE_MALUS = 0.7;
		// #2609 V2(a) — compiled-build malus (×0.7): `build-<hash>/` vintages and the
		//     `build-out/` staging dir are compiled derivatives of the source — a
		//     near-verbatim echo of the query vocabulary without the type noise, and STALE
		//     by construction (only the marker's vintage is live). Measured ai-01
		//     2026-09-27, golden scenario 3 re-run: the TOP source hits of the verbatim
		//     baseline query were `…/build-80b4b9a14965a403/…` and `…/build-out/…`
		//     compiled copies, above every living source chunk. Same family as
		//     #3172/#1180: a derivative is never the actionable answer to "find the code
		//     that does X". Degraded, not removed — an agent debugging the LIVE deployed
		//     vintage can still find it. PRECEDENCE over data (build-x/foo.json is first
		//     a compiled artifact), same rationale as archive-over-data.
		// Only the three real compiled forms: bare `build/`, a hashed vintage `build-<hex>/`
		// and the `build-out/` staging dir. `build(-[a-z0-9]+)?` also caught source dirs such
		// as `build-tools/` or `build-helpers/` (malussed AND merged into another file's cap
		// budget). Keep this pattern and capKeyOf's below identical.
		const BUILD_DIR_RE = /(^|[\\/])build(-[a-f0-9]{8,}|-out)?[\\/]/i;
		const BUILD_DIR_MALUS = 0.7;
		// #2609 (web1 c.715) — locale-file malus (×0.7) + locales-FAMILY cap key (capKeyOf
		//     below). Measured live 2026-10-28, semantic mode, golden scenario 3: the top-5
		//     was five `zoo-code/webview-ui/src/i18n/locales/{pt-BR,ko,fr,pl,es}/settings.json`
		//     one-liners — the SAME UI key in five languages, five near-identical copies of
		//     one logical string — with data_file_malus_applied: 5 and ZERO hit on the
		//     source implementing the query. A translation quotes the query vocabulary
		//     verbatim ("Qdrant") in N path-distinct files; the implementing code carries
		//     syntactic noise that dilutes the signal. Same family as #3172/#1180/#2609-V2:
		//     a derivative is never the actionable answer to "find the code that does X".
		//     PRECEDENCE over data (a locale file is first a translation), never compounded
		//     to 0.7 × 0.75.
		//     CONTRACT (corrigé, review ai-01 sur 11a102e0) : le facteur ×0.7 s'applique au
		//     score ajusté, qui est ENSUITE re-filtré contre min_score. Au défaut 0.5, un
		//     hit brut de [0.5 ; 0.714[ est donc RETIRÉ, et un hit >= 0.715 survit dégradé.
		//     Ce n'est pas « degraded, not removed » — c'est une démotion avec un plancher.
		//     CLASS (review ai-01 sur 11a102e0, bloquant) : le seul vocabulaire de DOSSIER
		//     était trop large — `src/i18n/index.ts` et `src/i18n/setup.ts` sont des modules
		//     d'exécution, et les classer en traduction leur appliquait le malus, leur
		//     retirait l'expansion de bloc et les faisait partager le budget famille : une
		//     régression de rappel sur exactement le code qu'on cherche. Un chemin est un
		//     fichier de locale si les DEUX tiennent : (1) il vit sous une racine de
		//     localisation (i18n|locales|lang|languages|translations) ; (2) sa FORME est
		//     reconnaissable comme une traduction — un segment `locales/` quelque part
		//     (répertoire de localisation explicite), une extension gettext (.po/.pot),
		//     ou un basename de code de langue (fr.ts, de-DE.json, zh_CN.po).
		//     capKeyOf utilise LE MÊME prédicat : il ne doit jamais replier un module
		//     d'exécution dans le budget d'une famille.
		const LOCALE_ROOTS = new Set(['i18n', 'locales', 'lang', 'languages', 'translations']);
		// (ms#1568 review, item 4 — the reserve Hermes filed on #4424) A bare
		// `^[a-z]{2}$` shape accepts ANY two-letter basename, so `src/i18n/ui.ts` — a
		// runtime module — took the ×0.7 malus, lost block expansion and joined the
		// family budget: literally the `index.ts` regression, one notch narrower.
		// A locale code is a FINITE, enumerable set (ISO 639-1), so membership is tested
		// instead of shape. Deliberate asymmetry: a missed language (`fil.ts`, 639-2
		// three-letter) loses only the ranking nicety and stays an ordinary source,
		// while a false positive demotes real code — the safe direction is exclusivity.
		const LANGUAGE_CODES = new Set((
			'aa ab ae af ak am an ar as av ay az ba be bg bh bi bm bn bo br bs ca ce ch co cr cs cu cv cy ' +
			'da de dv dz ee el en eo es et eu fa ff fi fj fo fr fy ga gd gl gn gu gv ha he hi ho hr ht hu hy hz ' +
			'ia id ie ig ii ik io is it iu ja jv ka kg ki kj kk kl km kn ko kr ks ku kv kw ky la lb lg li ln lo lt lu lv ' +
			'mg mh mi mk ml mn mr ms mt my na nb nd ne ng nl nn no nr nv ny oc oj om or os pa pi pl ps pt qu ' +
			'rm rn ro ru rw sa sc sd se sg si sk sl sm sn so sq sr ss st su sv sw ta te tg th ti tk tl tn to tr ts tt tw ty ' +
			'ug uk ur uz ve vi vo wa wo xh yi yo za zh zu'
		).split(' '));
		const LOCALE_TAG_RE = /^([a-z]{2})(?:[-_][a-z0-9]{2,4})?$/i;
		const TRANSLATION_FILE_RE = /\.(json|jsonc|json5|ya?ml|csv|tsv|po|pot|ts|js|mjs)$/i;
		const isLocaleFilePath = (fp: string): boolean => {
			const segments = String(fp).replace(/\\/g, '/').split('/');
			const file = segments.pop() || '';
			const dirs = segments.map(seg => seg.toLowerCase());
			if (!TRANSLATION_FILE_RE.test(file)) return false;
			// (1) hors d'une racine de localisation, aucun fichier n'est une traduction.
			if (!dirs.some(dir => LOCALE_ROOTS.has(dir))) return false;
			// (2a) répertoire `locales/` explicite : tout son sous-arbre est du contenu.
			if (dirs.some(dir => dir === 'locales')) return true;
			// (2b) gettext : un .po/.pot est une traduction par nature, quel que soit
			// son basename (`i18n/messages.po`).
			if (/\.pot?$/i.test(file)) return true;
			// (2c) basename de code de langue RÉEL : fr.ts, de-DE.json, pt_BR.json.
			const tag = file.replace(TRANSLATION_FILE_RE, '').match(LOCALE_TAG_RE);
			return tag !== null && LANGUAGE_CODES.has(tag[1].toLowerCase());
		};
		const LOCALE_FILE_MALUS = 0.7;
		const MAX_CHUNKS_PER_FILE = 2;

		// Single source of truth for the malus: ranking and the rendered `score` MUST agree.
		// Computing the factor twice is exactly how a "rank 2 / score 0.9" contradiction is
		// born (see the adjacent note on exposing the ADJUSTED score).
		const classifyFilePath = (fp: string) => {
			const isTestFile = TEST_FILE_RE.test(fp);
			const isFixtureFile = FIXTURE_FILE_RE.test(fp);
			const isArchiveFile = ARCHIVE_FILE_RE.test(fp);
			const isBuildDirFile = BUILD_DIR_RE.test(fp);
			const isLocaleFile = !isTestFile && !isFixtureFile && !isArchiveFile && !isBuildDirFile && isLocaleFilePath(fp);
			const isDataFile = !isTestFile && !isFixtureFile && !isArchiveFile && !isBuildDirFile && !isLocaleFile && DATA_FILE_RE.test(fp);
			const factor = (isTestFile ? TEST_FILE_MALUS : 1)
				* (isFixtureFile ? FIXTURE_FILE_MALUS : 1)
				* (isArchiveFile ? ARCHIVE_FILE_MALUS : 1)
				* (isBuildDirFile ? BUILD_DIR_MALUS : 1)
				* (isLocaleFile ? LOCALE_FILE_MALUS : 1)
				* (isDataFile ? DATA_FILE_MALUS : 1);
			return { isTestFile, isFixtureFile, isArchiveFile, isBuildDirFile, isLocaleFile, isDataFile, factor };
		};

		// #5990: a hit on a file the query NAMES is pinned — its score becomes
		// FILENAME_ANCHOR_SCORE and no malus touches it (a malus orders an unnamed
		// crowd; a named file is the intent). The pin is applied BEFORE the min_score
		// re-filter below, so the measured 0.43 chunk survives min_score 0.5. Marked on
		// the stored path above (ancestor case); the final path is checked too.
		// #6080: a chunk a stem or an identifier names is pinned the same way, one step below.
		type AdjustedHit = { point: any; score: number; anchored: boolean; byFilename?: boolean; named?: string[] };
		// #5564: the cosine is raised by the words the candidate shares with the query, weighted by
		// their rarity in this lot (word-signal.ts), then the malus applies. `min_score` stays a
		// bound on the SIMILARITY: the signal orders the candidates, it lets none in.
		const adjustedOf = (hits: any[]): AdjustedHit[] => {
			const shares = wordShares(query, hits.map((point: any) => ({
				filePath: String(point.payload.filePath || ''),
				text: String(point.payload.codeChunk || ''),
			})));
			return hits
				.map((point: any, i: number): AdjustedHit & { similarity: number } => {
					const fp = String(point.payload.filePath || '');
					const factor = classifyFilePath(fp).factor;
					const anchored = filenameAnchorPin
						&& (point.__anchored === true || filenameAnchors.some((a) => filePathMatchesFilenameAnchor(fp, a)));
					const named = point.__named as string[] | undefined;
					const pin = anchored ? FILENAME_ANCHOR_SCORE : named !== undefined ? NAME_ANCHOR_SCORE : null;
					return {
						point,
						score: pin !== null ? Math.max(point.score, pin) : withWordSignal(point.score, shares[i]) * factor,
						similarity: pin !== null ? Math.max(point.score, pin) : point.score * factor,
						anchored: anchored || named !== undefined,
						byFilename: anchored,
						named,
					};
				})
				// Re-apply min_score on the ADJUSTED (post-malus) score. Qdrant already filters on
				// the RAW score (score_threshold above), but a test file at raw 0.71 passes a 0.70
				// threshold, gets malussed to 0.6035, and would otherwise be returned — contradicting
				// min_score_used. Filtering BEFORE the per-file cap ensures a threshold-eliminated hit
				// doesn't consume a slot of its file (then get dropped, wasting the slot).
				.filter(a => a.similarity >= effectiveMinScore)
				.sort((a, b) => b.score - a.score);
		};

		// Per-file cap (A): greedy walk by adjusted score, then backfill with leftovers so
		// recall is preserved when the cap drops hits below the requested limit.
		// #2609 V2(a): the cap key strips the compiled-vintage component (`build-<hash>/`,
		// `build-out/`) — measured live 2026-09-27, golden scenario 3: the same logical file
		// existed as 4 path-distinct copies (3 vintages + staging) and occupied up to 6 of
		// 15 slots, each with its own cap budget. Keyed on the LOGICAL file, the compiled
		// copies share one budget and the freed slots backfill with distinct files.
		// #2609 (web1 c.715): TWO keys, two roles. mergeKeyOf (the historical build-strip)
		// feeds the overlap/identical merges: a locale sibling fr/ja/de of the same line is
		// DIFFERENT logical content — merging across languages would remove the German file
		// from a "where is the German string" query's recall entirely (measured in test:
		// same-range siblings collapsed to 1 result). capKeyOf additionally collapses the
		// locales FAMILY: measured live 2026-10-28, the five `i18n/locales/{pt-BR,ko,fr,pl,es}/
		// settings.json` copies each had their own cap budget and took 5 of 5 slots; keyed on
		// the locales ROOT the whole language family shares ONE MAX_CHUNKS_PER_FILE budget,
		// the freed slots backfill with distinct files, and the leftovers loop keeps the
		// siblings reachable when nothing else fills the limit (degraded, not removed).
		const mergeKeyOf = (fp: string) => fp.replace(/(^|[\\/])build(-[a-f0-9]{8,}|-out)?[\\/]/ig, '');
		const capKeyOf = (fp: string) => {
			const stripped = mergeKeyOf(fp);
			// MÊME classe que le malus (review ai-01 sur 11a102e0) : replier TOUT ce qui
			// vit sous `i18n/` faisait partager un budget à `src/i18n/index.ts` et
			// `setup.ts` — la moitié « cap » de la régression de rappel.
			if (!isLocaleFilePath(stripped)) return stripped;
			const m = stripped.match(/(^|[\\/])(i18n|locales|lang|languages|translations)[\\/]/i);
			if (m && m.index !== undefined) {
				return stripped.slice(0, m.index + m[0].length) + '<locales-family>';
			}
			return stripped;
		};
		// #2609 V2(a): per-call cache of file contents read for block expansion
		// (multiple hits in one file must not re-read it). null = unreadable/skipped.
		const fileLinesCache = new Map<string, string[] | null>();
		// #2609 V2 follow-up (ai-01, 2026-09-30): expansion PRE-PASS on the sorted pool.
		// The measured duplicate (golden q3) was two ADJACENT stored lines (198, 199)
		// that each expanded to an overlapping block (183-213, 184-214) — strict overlap
		// on stored lines cannot see it, so each hit's range is computed (expanded block
		// when expansion applies, stored lines otherwise — the same predicate as render)
		// and the merge runs on those ranges, BEFORE the cap, so the freed budget
		// backfills with a distinct file instead of a near-duplicate echo.
		// #5820 PR 2: not on the whole lot any more. With the fixed lot of 150 this pre-pass
		// expanded every candidate — per call, medians of the 13-probe bench over pages of 3 to
		// 50: 84 expansions, 41 files read and +36 ms on this stage (PR 1 bench).
		// selectRankedHits walks the sorted pool in a prefix that stops once the page is full;
		// the page is the one the whole-pool walk returns (its note; 78 of 78 measured calls,
		// replayed on the same pool). PR 2 bench, same seat and collection, 195 paired calls:
		// the stage reads 39 ms at PR 1 and 10 ms here — paired median -26 ms over the 5 pairs
		// (-27, -25, -27, -26, -23) — for medians of 12 candidates examined, 9
		// expanded, 6 files read. File reads cached per file.
		const rangeOf = (a: AdjustedHit): RangedHit => {
			const fp = String(a.point.payload.filePath || '');
			const { isFixtureFile, isArchiveFile, isDataFile, isLocaleFile } = classifyFilePath(fp);
			const expandable = !isFixtureFile && !isArchiveFile && !isDataFile && !isLocaleFile
				&& BLOCK_EXPANSION_SOURCE_RE.test(fp)
				&& typeof a.point.payload.startLine === 'number';
			const expanded = expandable
				? expandHitBlock(fp, a.point.payload.startLine, String(a.point.payload.codeChunk || ''), workspace, fileLinesCache)
				: null;
			const s = expanded ? expanded.startLine
				: (typeof a.point.payload.startLine === 'number' ? a.point.payload.startLine : null);
			const e = expanded ? expanded.endLine
				: (typeof a.point.payload.endLine === 'number' ? a.point.payload.endLine : null);
			return { point: a.point, score: a.score, expanded, range: (s !== null && e !== null) ? { s, e } : null, anchored: a.anchored, byFilename: a.byFilename, named: a.named };
		};
		const pageOf = (pool: any[]) => {
			const reachable = reachableOf(pool);
			const adjusted = adjustedOf(reachable.finalHits);
			return { ...reachable, adjusted, ...selectRankedHits(adjusted, effectiveLimit, rangeOf, mergeKeyOf, capKeyOf, MAX_CHUNKS_PER_FILE) };
		};
		let page = pageOf(pooledHits);

		// #6091: was the lot deep enough for this page? Read once more when it was not; the
		// page is then rebuilt from both lots, and the response says what was read. Not after
		// a prefix retry (#5824), which already read a second lot for its own reason.
		let lotRead = queryLimit;
		let candidateLot: Record<string, unknown> | null = null;
		const round4 = (n: number) => Math.round(n * 10000) / 10000;
		/** The lot's last raw score when it is above the page's floor, `null` when the lot is enough. */
		const hiddenBelow = (lot: any[], limit: number): { last: number; floor: number } | null => {
			if (lot.length < limit) return null; // the query returned all it holds over min_score
			const last = lot.reduce((min: number, p: any) => Math.min(min, p.score), Infinity);
			const floor = pageFloor(page, effectiveLimit, effectiveMinScore);
			return last > floor ? { last, floor } : null;
		};
		let hidden = prefixRetry || prefixRetryFailure || prefixRetrySkipped ? null : hiddenBelow(firstLot, queryLimit);
		if (hidden) {
			const budgetMs = Math.min(FURTHER_LOT_TIMEOUT_MS,
				phase.deadlineAt !== undefined ? phase.deadlineAt - Date.now() - FURTHER_LOT_RESERVE_MS : Infinity);
			let notRead: string | undefined;
			if (budgetMs <= 0) {
				notRead = 'no time left before the deadline';
			} else {
				phase.current = 'qdrant_query';
				const furtherLot = await settleWithin(searchQdrant.query(collectionName, {
					query: queryVector,
					filter: filter,
					score_threshold: effectiveMinScore,
					limit: CANDIDATE_LOT_FURTHER,
					params: { hnsw_ef: 256, exact: false },
					timeout: Math.ceil(budgetMs / 1000),
					with_payload: { include: ['filePath', 'codeChunk', 'startLine', 'endLine', 'pathSegments'] },
				}).then((res: any) => (res?.points ?? []) as any[], () => null), budgetMs);
				phase.current = 'post_processing';
				if (furtherLot) {
					lotRead = CANDIDATE_LOT_FURTHER;
					pooledHits = poolOf(dedupePointsById(firstLot, furtherLot));
					page = pageOf(pooledHits);
					hidden = hiddenBelow(furtherLot, CANDIDATE_LOT_FURTHER);
				} else {
					notRead = furtherLot === null ? 'the query failed' : `no answer within ${budgetMs} ms`;
				}
			}
			candidateLot = {
				read: lotRead,
				first_read: queryLimit,
				complete: hidden === null,
				...(notRead ? { further_lot_not_read: notRead } : {}),
				...(hidden ? {
					last_score: round4(hidden.last),
					page_floor: round4(hidden.floor),
					note: 'candidates scoring under last_score were not read, and some may belong on this page: narrow the search with directory_prefix, or ask for a smaller limit',
				} : {}),
			};
		}
		const {
			finalHits, deadPathsFiltered, allDead, adjusted,
			ranked: rankedHits, overlappingMerged: overlappingChunksMerged, identicalMerged: identicalChunksMerged,
		} = page;

		// #5493 / #5824: the directory_prefix block of the response, computed on the
		// FINAL pool (after the retry, or the further lot, when one ran). A thin match (≤ 10 % of the
		// pool, fewer than the requested limit) warns too: measured 25/12 18:22Z, a
		// wrong server directory kept 1 candidate of 100 (`package.json`, 0.55) and
		// the call read as a success with no warning.
		// #5824: when the filter went INTO the query, the pool IS the prefix's corpus —
		// `applied: "query"`, `filter_files` names how many workspace files it carried.
		// A prefix holding fewer files than the page asks, or a filtered query that
		// reaches no score floor, warns instead of reading as a quiet zero.
		const queryFiltered = prefixQueryFilter !== null;
		const directoryPrefixReport: Record<string, unknown> = {};
		if (prefixSegments.length > 0) {
			const poolLimit = prefixRetry ? prefixRetry.queryLimit : lotRead;
			const poolTotal = pooledHits.length + directoryPrefixFiltered;
			const prefixDirExists = isDirectoryPrefixOnDisk(prefixSegments, workspace);
			const thinMatch = pooledHits.length > 0 && pooledHits.length < effectiveLimit
				&& pooledHits.length * 10 <= poolTotal;
			const thinFiltered = queryFiltered && pooledHits.length < effectiveLimit
				&& prefixFilterFiles < effectiveLimit;
			directoryPrefixReport.directory_prefix_filter = {
				prefix: directory_prefix,
				segments: prefixSegments,
				applied: queryFiltered ? 'query' : 'filePath',
				...(queryFiltered ? { filter_files: prefixFilterFiles } : {}),
				query_limit: poolLimit,
				...(prefixRetry ? { retried_from_query_limit: queryLimit } : {}),
				...(prefixRetryFailure ? { retry_failed: prefixRetryFailure } : {}),
				...(prefixRetrySkipped ? { retry_skipped: prefixRetrySkipped } : {}),
				candidates_matched: pooledHits.length,
				candidates_filtered_out: directoryPrefixFiltered,
			};
			if (queryFiltered && pooledHits.length === 0) {
				directoryPrefixReport.directory_prefix_warning = `directory_prefix '${directory_prefix}' holds ${prefixFilterFiles} workspace file(s); the query was filtered to them and no candidate reached min_score ${effectiveMinScore}. An empty result does not mean absence of match — lower min_score, widen the prefix, or drop directory_prefix.`;
			} else if (thinFiltered) {
				directoryPrefixReport.directory_prefix_warning = `directory_prefix '${directory_prefix}' holds only ${prefixFilterFiles} workspace file(s); the query was filtered to them and kept ${pooledHits.length} candidate(s), fewer than the requested limit ${effectiveLimit}${prefixDirExists === false ? `; no directory '${prefixSegments.join('/')}' exists under ${workspace}` : ''}. The prefix may hold little relevant content — check the path spelling or widen the prefix.`;
			} else if (directoryPrefixFiltered > 0 && pooledHits.length === 0) {
				directoryPrefixReport.directory_prefix_warning = `directory_prefix '${directory_prefix}' excluded all ${directoryPrefixFiltered} candidate(s) returned by Qdrant: none carries a filePath under that prefix (filePath post-filter over ${poolLimit} candidate(s)${prefixRetry ? `, retried from ${queryLimit} after the first pool held none` : ''}${prefixRetryFailure ? `; the widened retry over ${prefixRetryFailure.limit} candidate(s) failed (${prefixRetryFailure.mode}), result kept from the first pool` : ''}${prefixRetrySkipped ? `; the widened retry over ${prefixRetrySkipped.limit} candidate(s) was not started — ${prefixRetrySkipped.remaining_ms} ms left before the deadline, under its own ${prefixRetrySkipped.own_delay_ms} ms delay — result kept from the first pool` : ''}). An empty result does not mean absence of match — widen the prefix, raise limit, or drop directory_prefix.`;
			} else if (thinMatch) {
				directoryPrefixReport.directory_prefix_warning = `directory_prefix '${directory_prefix}' kept only ${pooledHits.length} of ${poolTotal} candidate(s) returned by Qdrant (${directoryPrefixFiltered} outside the prefix), fewer than the requested limit ${effectiveLimit}${prefixDirExists === false ? `; no directory '${prefixSegments.join('/')}' exists under ${workspace}` : ''}. The prefix may hold little relevant content — check the path spelling or widen the prefix.`;
			}
		}

		let testFileMalusApplied = 0;
		let fixtureMalusApplied = 0;
		let dataFileMalusApplied = 0;
		let archiveMalusApplied = 0;
		let buildDirMalusApplied = 0;
		let localeFileMalusApplied = 0;
		let blockExpansionApplied = 0;
		let staleAnchorsRelocated = 0;

		const results = rankedHits.map((hit) => {
			const point = hit.point;
			const fp = String(point.payload.filePath || '');
			const { isTestFile, isFixtureFile, isDataFile, isArchiveFile, isBuildDirFile, isLocaleFile } = classifyFilePath(fp);
			// #5990: the counters report the hits a malus actually demoted — a pinned
			// hit took none, whatever its class.
			if (!hit.anchored) {
				if (isTestFile) testFileMalusApplied++;
				if (isFixtureFile) fixtureMalusApplied++;
				if (isDataFile) dataFileMalusApplied++;
				if (isArchiveFile) archiveMalusApplied++;
				if (isBuildDirFile) buildDirMalusApplied++;
				if (isLocaleFile) localeFileMalusApplied++;
			}
			// Expose the score the sort read, so the value matches the rank order: an
			// unadjusted test at 0.72 ranked below a source at 0.68 would otherwise read as a
			// contradiction. The raw cosine is not surfaced (the order is the signal).
			// #5990: FILENAME_ANCHOR_SCORE on a pinned hit; #5564: elsewhere the cosine raised
			// by the shared words, then the malus.
			const adjustedScore = hit.score;
			// #2609 V2(a): expand source-code hits to their enclosing declaration block,
			// read from the CURRENT file on disk (anchor-verified against the stored chunk;
			// see expandHitBlock). The rendered snippet becomes the block passage, and
			// start_line/end_line become the BLOCK range — the honest handle an agent can
			// open directly. `match_lines` reports where the matched text lives in the
			// CURRENT file (refined span in place, relocated span after drift) — always
			// inside the rendered block; a relocated hit also carries `relocated: true`
			// and `stored_match_lines` (the stale indexed position), so drift stays
			// visible without pointing the reader at text that isn't there (#2609
			// residual, measured live 2026-11-13: match_lines 1261 next to a block at
			// 1983-2013 read as a broken anchor — the relocation was honest, the report
			// wasn't). Skipped for fixtures (embedded code inside a JSON container —
			// #3172 contract: line fields stay omitted), archives (stale-by-design docs)
			// and data/config files (no block structure); those keep the raw
			// extractSnippet shape.
			// #5875 (pt 3) — the RELOCATED-ANCHOR CONTRACT, as written in
			// docs/TOOL-CONTRACT-NOTES.md#codebase-search: `relocated` speaks about
			// RETURNED hits only. Absent when the anchor verified in place or was refined
			// inside the ±5 tolerance (match_lines is then the refined line, no stored
			// position), when the hit was not block-expanded (fixture/archive/data/locale,
			// non-source extension, non-numeric anchor, CODEBASE_BLOCK_EXPANSION=0,
			// unreadable/absent/too-large file — stored lines kept, unflagged), when the
			// anchor could not be relocated (ambiguous, gone, not self-corroborating —
			// raw chunk + stored lines, unflagged), or when the candidate was relocated
			// in the pre-pass but merged away or left off the page (nothing reported).
			// stale_anchors_relocated counts the returned hits carrying relocated: true.
			// #2609 V2 follow-up: the expansion now runs in the PRE-PASS above (the merge
			// needs the block ranges before the cap) — reuse it here, never re-expand.
			const expanded = hit.expanded;
			if (expanded) blockExpansionApplied++;
			if (expanded?.relocated) staleAnchorsRelocated++;
			// #3172: a fixture chunk embeds source code inside a JSON capture — the stored
			// startLine/endLine point at the single-line JSON container, not at the embedded
			// code shown in the snippet ("1-1" navigates to nothing). Omit the line fields
			// rather than render numbers that lead nowhere; the snippet keeps the real line.
			// roo-extensions#6085: a notebook hit says its cells, the handle `read_cells` takes;
			// its stored line numbers carry them and lead nowhere in the JSON.
			const lineFields = isFixtureFile ? {} : NOTEBOOK_RE.test(fp) && point.payload.startLine && point.payload.endLine ? {
				cells: notebookCells(point.payload.startLine, point.payload.endLine),
			} : expanded ? {
				start_line: expanded.startLine,
				end_line: expanded.endLine,
				lines: `${expanded.startLine}-${expanded.endLine}`,
				match_lines: `${expanded.matchStartLine}-${expanded.matchEndLine}`,
				...(expanded.relocated ? {
					relocated: true as const,
					stored_match_lines: point.payload.startLine && point.payload.endLine
						? `${point.payload.startLine}-${point.payload.endLine}`
						: String(point.payload.startLine)
				} : {})
			} : {
				start_line: point.payload.startLine,
				end_line: point.payload.endLine,
				lines: point.payload.startLine && point.payload.endLine
					? `${point.payload.startLine}-${point.payload.endLine}`
					: undefined
			};
			return {
				file_path: point.payload.filePath,
				score: adjustedScore,
				relevance: interpretScore(adjustedScore),
				snippet: expanded ? expanded.text : extractSnippet(point.payload.codeChunk || '', query),
				// #4352 (a3): which corpus this hit came from. Absent = the Zoo `ws-`
				// collection (the default, unchanged); 'supplement' = the `sup-` one.
				// A hit earns this label by origin, never by rank — both went through
				// the same maluses and the same cap above.
				...(point.__supplement ? { index: 'supplement' as const } : {}),
				// #5990: the hit is on a file the query named — the pin that put it on
				// the page is visible, so the score (FILENAME_ANCHOR_SCORE, not a
				// cosine) is never read as a similarity measure.
				// #6080: pinned by a stem or an identifier — the label says which.
				...(hit.byFilename ? { filename_match: true as const } : {}),
				...(hit.named !== undefined ? { name_match: hit.named } : {}),
				...lineFields
			};
		});

		// #5824 (point 4): the directory_prefix warnings above read the RAW pool. The
		// page is built after them — dead-path filter, de-ranking (test / fixture /
		// data / archive / build / locale malus), min_score re-filter on the adjusted
		// score — so a full pool of weak candidates ended as a quiet zero or a quiet
		// short page. Measured 30/12 22:07Z on the served build, p30: directory_prefix
		// "mcps/internal/servers/jupyter-mcp-server", limit 10 — 150 raw candidates,
		// package-lock.json chunks demoted under the floor, 0 result, no warning. When
		// the raw-pool branches stayed silent, the same two shapes are read on the
		// final list; a warning already written stands.
		if (queryFiltered
			&& directoryPrefixReport.directory_prefix_warning === undefined
			&& pooledHits.length >= effectiveLimit
			&& adjusted.length < effectiveLimit) {
			const noDirSuffix = isDirectoryPrefixOnDisk(prefixSegments, workspace) === false
				? `; no directory '${prefixSegments.join('/')}' exists under ${workspace}`
				: '';
			const underFloor = `${finalHits.length - adjusted.length} candidate(s) stand under min_score ${effectiveMinScore} once de-ranked`;
			directoryPrefixReport.directory_prefix_warning = results.length === 0
				? `directory_prefix '${directory_prefix}' holds ${prefixFilterFiles} workspace file(s); the query was filtered to them and ${underFloor} — none remains on the page. An empty result does not mean absence of match — lower min_score, widen the prefix, or drop directory_prefix.`
				: `directory_prefix '${directory_prefix}' holds only ${prefixFilterFiles} workspace file(s); the query was filtered to them: ${underFloor}, ${results.length} remain, fewer than the requested limit ${effectiveLimit}${noDirSuffix}. The prefix may hold little relevant content — check the path spelling, lower min_score, or widen the prefix.`;
		}

		// #2609/#2554: warn when the dead-path filter shrank recall below the requested
		// limit in the PARTIAL case (some hits live, some dead). Without this, a caller
		// asking for `limit: 5` could silently receive 3 results with no signal that 2
		// candidates were unreachable orphan vectors. Mutually exclusive with the allDead
		// warning (allDead resets deadPathsFiltered to 0, so this guard never fires then).
		const recallShrankBelowLimit = !allDead
			&& deadPathsFiltered > 0
			&& results.length < effectiveLimit;

		// #4863: the response's freshness field. The served collection's RSM
		// ws-writer signal: claimed = a refresh loop refreshes this corpus;
		// writer-less = the collection was READ and holds no sentinel — liveness
		// is not freshness, and the response says so; undecidable = the probe
		// failed or is disabled, which must never masquerade as either verdict.
		const servedWriter = collectionResolvedBy === 'content-match'
			? contentMatchDetails?.writer
			: writerSignals?.get(collectionName);

		// #5655: claimed is not fresh. The sentinel's `since` ages on every non-dry
		// pass; older than WRITER_AGE_WARN_HOURS the response cites the writer and the
		// age in hours, plus the exact call that refreshes the corpus.
		const writerAgeMs = servedWriter ? writerPassAgeMs(servedWriter) : null;
		const writerAgeHours = writerAgeMs !== null ? Math.floor(writerAgeMs / 3_600_000) : null;
		const writerAgeStale = writerAgeMs !== null && writerAgeMs > WRITER_AGE_WARN_HOURS * 3_600_000;
		const writerAgeWarning = servedWriter && writerAgeStale
			? `collection ${collectionName} is claimed by ${servedWriter.writer}, but its last writer pass is ${writerAgeHours} h old (ws-writer sentinel since ${servedWriter.since}) — older than ${WRITER_AGE_WARN_HOURS} h, so results may lag the repository. Remedy: ${writerRemedy(servedRoot)}`
			: undefined;

		// #5990: how many hits of the page are pinned — `filename_anchor` reads this, not the intent.
		const filenamePinnedHits = results.filter((r) => (r as any).filename_match).length;
		// #6080: what the query named without an extension, and what became of each name.
		const nameAnchorReport = buildNameAnchorReport(nameAnchors, named, new Set(results.flatMap((r) => (r as any).name_match ?? [])));

		// 7. Construire la réponse
		const writerProbed = collectionResolvedBy === 'content-match'
			? isWriterSignalEnabled() && contentMatchDetails !== undefined
			: writerSignals !== null;
		const response = {
			status: 'success',
			query: query,
			workspace: workspace,
			workspace_source: workspaceSource,
			// #5825: the collection served belongs to a git ANCESTOR of the requested
			// checkout (its main worktree, or its superproject) — said here, with the
			// restriction applied and the path convention of the results.
			...(ancestorResolution ? { workspace_redirect: buildWorkspaceRedirect(workspace, collectionName, ancestorResolution) } : {}),
			collection: collectionName,
			// #2609/#2554 L1: how the collection was resolved. 'content-match' means the
			// hash missed and we identified the right ws-* collection by its indexed
			// top-level dirs vs the workspace's actual directory structure.
			// 'git-ancestor' (#5825): a worktree's main worktree or a submodule's
			// superproject owns the collection — see workspace_redirect.
			collection_resolved_by: collectionResolvedBy,
			// #4863: who refreshes the served corpus — read from its own ws-writer
			// sentinel, never inferred from this seat's path spelling. The whole
			// divergence case: a legacy twin can out-live the canonical collection
			// on disk while no loop refreshes it; only the sentinel knows.
			...(writerProbed ? {
				collection_writer: servedWriter ? {
					status: 'claimed',
					writer: servedWriter.writer,
					since: servedWriter.since,
				} : servedWriter === null ? {
					status: 'writer-less',
				} : {
					status: 'undecidable',
				},
			} : {}),
			...(servedWriter === null ? {
				// #6074: the verdict as a field — the sentence below is 900 characters long.
				corpus_frozen: true,
				writer_warning: `collection ${collectionName} is WRITER-LESS: it was read and holds no RSM ws-writer sentinel — no refresh loop claims it, so this corpus is frozen (typically a legacy Zoo-era index). Its files may still exist on disk: liveness is NOT freshness. Results can lag the repository. When the writer seat indexes this same repository under another checkout path, form that path in the query workspace to reach the refreshed collection, or re-index from this machine: ${writerRemedy(servedRoot)}`,
			} : writerAgeWarning ? {
				// #5655: a claimed corpus can still be stale — the warning names the writer
				// and the age of its last pass, and the call that refreshes it.
				writer_warning: writerAgeWarning,
			} : writerProbed && !servedWriter && existingVariants.length > 1 ? {
				// #4863 closure criterion: 'undecidable' (sentinel probe failed on the served
				// collection) with several variants must ALSO carry a human-readable warning —
				// the larger twin won on points but its freshness was never verified. Worded
				// as UNVERIFIED, never writer-less: the writer may well exist, we cannot tell.
				writer_warning: `writer of ${collectionName} could not be read (sentinel probe failed); several variants exist and the larger was served — it may be a stale twin; freshness NOT verified`,
			} : {}),
			// #4352: several spellings of this workspace own a collection; the largest was served.
			...(existingVariants.length > 1 ? { collection_variants: existingVariants } : {}),
			// #2609 q3: WHICH rule picked among those variants, and the measured liveness
			// that decided. A response that names its collection but not its selection rule
			// leaves the caller unable to tell a served twin from a served canonical index.
			...(variantSelection && existingVariants.length > 1 ? {
				variant_selection: {
					basis: variantSelection.basis,
					served: variantSelection.candidate.name,
					// how many variants were actually measured for this decision — a
					// `liveness` basis must never rest on a silently partial probe set.
					probed_variants: variantLiveness ? variantLiveness.size : 0,
					...(variantSelection.flipped ? { flipped_from_largest: true } : {}),
					...(servedWriter ? { writer: servedWriter } : {}),
					liveness: Object.fromEntries(
						[...(variantLiveness ?? new Map())].map(([name, l]) => [
							name,
							l ? { ratio: Math.round(l.ratio * 1000) / 1000, checked: l.checked } : null,
						])),
				},
			} : {}),
			// #4352: spellings whose probe failed on the network — one of them may be larger.
			...(unreachableVariants.length > 0 ? { collection_variants_unreachable: unreachableVariants } : {}),
			...(contentMatchDetails ? { content_match: contentMatchDetails } : {}),
			// #2609 V2(c)(c): the build vintage serving this response — makes probes
			// comparable across machines (divergent rankings ≠ divergent code when
			// hosts serve different vintages; see getServedBuildId).
			served_build: getServedBuildId(),
			// #2609 V2(c)(b): partial-collection observability (computeCollectionCoverage).
			// Absent when undecidable — never a fabricated ratio.
			...(coverage ? { coverage: coverageBlock } : {}),
			// #4352: text files no ranking can return because Zoo never indexes them.
			// #4352 (a3): once the supplement collection exists, the hint must stop
			// sending the agent to Grep for a corpus that IS being searched — the two
			// statements would contradict each other in the same response.
			...(blindSpots ? {
				not_indexed_by_design: {
					files: blindSpots.files,
					kinds: Object.fromEntries(Object.entries(blindSpots.kinds).sort((a, b) => b[1] - a[1]).slice(0, 6)),
					hint: supplement.collection
						? `The main index never holds these files (.ps1, .mjs/.cjs, .sh, .yml, and every hidden directory such as .claude/ or .roo/). They are searched separately in ${supplement.collection}: a hit from there carries index: "supplement". A file absent from BOTH corpora (not yet indexed, or not committed) still needs Grep.`
						: 'The index never holds these files (.ps1, .mjs/.cjs, .sh, .yml, and every hidden directory such as .claude/ or .roo/). No result here does not mean they lack a match: use Grep for them.',
				},
			} : {}),
			// #4352 (a3): the second corpus. `points` = candidates it contributed to the
			// pool, `hits` = how many survived into the ranked list. No block when the
			// workspace has no remote (no supplement can exist) — a block that always
			// says "0" trains the reader to ignore it.
			...(supplement.collection ? {
				supplement: {
					collection: supplement.collection,
					points: supplementPoints.length,
					hits: results.filter((r) => (r as any).index === 'supplement').length,
					...(supplement.error ? { error: supplement.error } : {}),
				},
			} : {}),
			// #5990: what the query named, what it resolved to, and what was pinned.
			// Present whenever the query carried a file name — including when nothing
			// matched, so "the file you named is in no corpus" is readable. `pin_applied`
			// reads the page: it is true when a hit IS pinned, never on the intent alone.
			...(filenameAnchors.length > 0 ? {
				filename_anchor: {
					names: filenameAnchors.map((a) => a.path ?? a.name),
					files: filenameAnchorFiles.slice(0, FILENAME_ANCHOR_FILES_SHOWN),
					...(filenameAnchorFiles.length > FILENAME_ANCHOR_FILES_SHOWN ? { files_total: filenameAnchorFiles.length } : {}),
					// #6075: present only when the listing holds none of the names — then the
					// disk was asked, and a file git ignores is told apart from an absent one.
					...(filenameAnchorDisk.length > 0 ? {
						disk: filenameAnchorDisk.map((d) => ({ path: d.path, on_disk: d.on_disk, ...(d.git_ignored !== null ? { git_ignored: d.git_ignored } : {}) })),
					} : {}),
					fetched: anchoredMain.length + anchoredSupplement.length,
					...(filenameAnchorFetchFailures > 0 ? { fetch_failures: filenameAnchorFetchFailures } : {}),
					pinned: filenamePinnedHits,
					pin_applied: filenamePinnedHits > 0,
					...(filenamePinnedHits > 0 ? {} : {
						reason: !filenameAnchorPopulationRead
							? 'the workspace listing could not be read (not a git checkout) or is empty: the name has nothing to resolve against'
							: filenameAnchorFiles.length === 0
								? filenameAnchorDisk.map(filenameAnchorUnresolvedReason).join(' ; ') || NO_GIT_VISIBLE_FILE_REASON
								: filenameAnchorFiles.length > FILENAME_ANCHOR_MAX_FILES
									? `${filenameAnchorFiles.length} files carry that name (more than ${FILENAME_ANCHOR_MAX_FILES}): it is a word, not an anchor — the semantic order stands`
									: anchoredMain.length + anchoredSupplement.length > 0
										? 'the named file was fetched, then dropped by a filter every hit goes through (directory_prefix, requested root, file absent from disk)'
										: filenameAnchorFetchFailures > 0
											? 'the fetch by name failed: the file exists in the workspace, whether a corpus holds it was not measured — read the file'
											: 'the file exists in the workspace, but no corpus holds a chunk of it — read the file, or use Grep',
					}),
				},
			} : {}),
			...(nameAnchorReport ? { name_anchor: nameAnchorReport } : {}),
			...(coverage?.below_threshold ? {
				coverage_warning: partialCorpusWarning(collectionName, coverage, servedWriter && !writerAgeStale ? servedWriter.writer : null),
			} : {}),
			// #4352: the count is still running in the background; the next search reports it.
			...(coveragePending ? { coverage_pending: true } : {}),
			// #5641: no ratio, and why — a truncated or failed count is not a measurement.
			...(coverageRead?.unmeasured ? { coverage_unmeasured: coverageRead.unmeasured } : {}),
			// #2609 grain 3: the resolved collection itself is decaying — most of its
			// sampled indexed paths no longer exist under this workspace. Its hits are
			// dead paths no ranking can revive; only a re-index repairs.
			...(contentMatchDetails?.liveness_ratio !== undefined
				&& contentMatchDetails.liveness_ratio < CONTENT_MATCH_LIVENESS_WARN_RATIO ? {
				liveness_warning: `collection ${collectionName} is DECAYING: only ${contentMatchDetails.liveness_ratio} of its sampled indexed paths still exist under this workspace (stale twin collection). To refresh it: ${writerRemedy(servedRoot)}`
			} : {}),
			results_count: results.length,
			min_score_used: effectiveMinScore,
			// #5493 / #5824: what directory_prefix did — applied as a filePath keyword
			// filter IN the query when the workspace listing was readable (`applied:
			// "query"`, `filter_files`), else as the #5493 post-filter on the pool
			// (`applied: "filePath"`; ws-* points carry no pathSegments); how many
			// candidates it matched or eliminated, the pool the counts describe, and a
			// warning when it emptied the pool, kept a thin share, or holds no file at
			// all (search_skipped, closest_directories — see buildDirectoryPrefixNoFilesResponse).
			...(prefixSegments.length > 0 ? directoryPrefixReport : {}),
			// #6091: present when the first lot ended above the page's floor — what was read in
			// the end, and whether a candidate left unread could still belong on the page.
			...(candidateLot ? { candidate_lot: candidateLot } : {}),
			// #2609/#2554: dead-path filtering observability
			// #5825: candidates the ancestor's collection returned from OUTSIDE the
			// requested checkout's subtree — set aside before ranking, independently
			// of the caller's prefix (which directory_prefix_filter reports).
			...(ancestorOutsideFiltered > 0 ? { ancestor_outside_filtered: ancestorOutsideFiltered } : {}),
			...(deadPathsFiltered > 0 ? { dead_paths_filtered: deadPathsFiltered } : {}),
			// tests-rank-reranking: test-file re-ranking observability — how many returned hits had the
			// test-file malus applied (×0.85 since #5820, was ×0.95; see block above).
			...(testFileMalusApplied > 0 ? { test_file_malus_applied: testFileMalusApplied } : {}),
			// #3172: fixture-file malus observability — hits from tests/fixtures/** demoted ×0.8.
			...(fixtureMalusApplied > 0 ? { fixture_malus_applied: fixtureMalusApplied } : {}),
			// #2609 V2: data/config-file malus observability — hits from data/config files demoted ×0.75.
			...(dataFileMalusApplied > 0 ? { data_file_malus_applied: dataFileMalusApplied } : {}),
			// #3174 (defect 3), #5820 PR 2: archive-file malus observability — hits under a path
			// segment `archive` or `_archive` demoted ×0.7.
			...(archiveMalusApplied > 0 ? { archive_malus_applied: archiveMalusApplied } : {}),
			// #2609 V2(a): compiled-build malus observability — hits from build(-<hash>)/** demoted ×0.7.
			...(buildDirMalusApplied > 0 ? { build_dir_malus_applied: buildDirMalusApplied } : {}),
			// #2609 (web1 c.715): locale-file malus observability — hits from i18n/locales/**
			// demoted ×0.7 and capped as one locales-family budget (capKeyOf).
			...(localeFileMalusApplied > 0 ? { locale_file_malus_applied: localeFileMalusApplied } : {}),
			// #2609 V2(a): block-expansion observability — how many hits were rendered as
			// their enclosing declaration block (snippet = block, start/end_line = block
			// range, match_lines = the lines the vector matched). Rollback:
			// CODEBASE_BLOCK_EXPANSION=0.
			...(blockExpansionApplied > 0 ? { block_expansion_applied: blockExpansionApplied } : {}),
			// #2609 V2 residual: stale-anchor relocation observability — among the
			// expanded hits, how many had their stored startLine drifted beyond the ±5
			// verification tolerance and were re-anchored by UNIQUE content match
			// (relocateAnchor). Index drift stays visible instead of hiding behind
			// green blocks; each relocated hit carries `relocated: true` and its
			// stale indexed position in `stored_match_lines`.
			// #5875 (pt 3): RETURNED hits only — a candidate relocated in the pre-pass
			// that was merged away or left off the page is not reported (contract:
			// docs/TOOL-CONTRACT-NOTES.md#codebase-search).
			...(staleAnchorsRelocated > 0 ? { stale_anchors_relocated: staleAnchorsRelocated } : {}),
			// #2609 V2 follow-up: overlapping-window merge observability — same-file
			// chunks whose line windows overlap were folded into the higher-scored window,
			// freeing their slot(s) for a distinct file. #5820 PR 2: counted over the
			// candidates the pre-pass examined — it stops once the page is full
			// (selectRankedHits), so echoes beyond a full page are not looked at, not counted.
			...(overlappingChunksMerged > 0 ? { overlapping_chunks_merged: overlappingChunksMerged } : {}),
			// #4352: same-file hits with identical chunk text, folded into the higher-scored one.
			// Same scope as the counter above: the examined prefix of the sorted pool.
			...(identicalChunksMerged > 0 ? { identical_chunks_merged: identicalChunksMerged } : {}),
			...(allDead ? { warning: 'all hits resolved to dead paths — workspace root may be wrong or drive unmounted; returning raw results unfiltered' } : {}),
			// #2609: the repair hint must match the store it names — dead-path vectors live in
			// THIS ws-* code collection, which cleanup_orphans never touches (it only covers
			// the conversation collection roo_tasks_semantic_index). The old hint pointed at
			// cleanup_orphans, an action that fixes nothing here.
			...(recallShrankBelowLimit ? { warning: `dead-path filter reduced recall: ${deadPathsFiltered} of ${pooledHits.length} candidate hits unreachable, results_count=${results.length} < limit=${effectiveLimit} (repair: re-index this workspace to replace dead-path vectors)` } : {}),
			results: results
		};

		return {
			isError: false,
			content: [{
				type: 'text',
				text: JSON.stringify(response, null, 2)
			}]
		};

	} catch (error) {
		// #4880: the cached collection is GONE (404 / not found) — drop the entry so
		// the next search for this workspace sweeps again instead of serving a dead
		// name for the whole TTL.
		if (contentMatchCacheEntry && isCollectionGoneError(error, contentMatchCacheEntry.name)) {
			contentMatchCache.delete(contentMatchCacheEntry.key);
		}
		// #2063 P1: Classified error reporting for actionable diagnostics
		// #3279: If the error was tagged by the embedding sub-catch, route it through the
		// embedding-classifier branch (which handles embedding_unreachable / embedding_timeout)
		// instead of misclassifying it as qdrant_unreachable under operation='codebase_search'.
		const operation: 'embedding' | 'codebase_search' =
			(error as any)?.__codebase_search_source === 'embedding' ? 'embedding' : 'codebase_search';
		// #4881 follow-up (b): bound the classifier's light-POST probe by the
		// time left before the global deadline — never past it. Undefined
		// deadline (kill-switch) = unbounded probe (roosync_search behaviour).
		const probeBudgetMs = phase.deadlineAt !== undefined ? phase.deadlineAt - Date.now() : undefined;
		const classified = await classifySearchError(error, operation, probeBudgetMs);

		return {
			isError: true,
			content: [{
				type: 'text',
				text: JSON.stringify({
					status: classified.mode,
					message: classified.message,
					hint: classified.hint,
					error: classified.originalError
				}, null, 2)
			}]
		};
	}
}

/**
 * Export de la définition pour le registry
 */
export const codebaseSearchToolDefinition = {
	definition: codebaseSearchTool,
	handler: handleCodebaseSearch
};
