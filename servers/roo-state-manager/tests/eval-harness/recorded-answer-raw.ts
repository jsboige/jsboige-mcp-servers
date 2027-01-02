/**
 * recorded-answer-raw.ts — the live half of the thermometer (roo-extensions#5818).
 *
 * The tool's response cannot say how FAR the known-answer line is: at `limit: 15`
 * it fetches a fixed lot of points (`CANDIDATE_LOT`: 500, 150 until roo-extensions#5564;
 * `min(limit × 3, 50)` until roo-extensions#5820) and applies its maluses inside
 * that lot (search-codebase.tool.ts, step 5), while the 2026-06-16 answer line sits beyond
 * rank 3 000 (ai-01, 2026-12-25). This module asks the collection directly, with
 * the tool's own query — same embedder, same model, same base filter, same
 * `hnsw_ef` — for two readings:
 *
 *   1. a WIDE page (`RAW_RANK_PAGE` points): the rank the line's chunk holds in
 *      the order the tool's own query produces, before any malus or page cut.
 *      ANN order, so it is a distance, not an exact rank;
 *   2. the answer FILE alone, `exact: true`: the line's cosine and its rank among
 *      its file's chunks — the figure ai-01 measured on 2026-12-25 (0.5863).
 *
 * A reading the environment cannot give reads `unmeasured (…)`. Nothing here
 * throws to the caller and nothing grades: the decision logic is pure and lives
 * in recorded-answer-measure.ts. A daily bench pays for this on every run, so
 * both queries carry a server-side budget on a client that lets it elapse.
 *
 * The file query also says whether the collection can return the answer line
 * at all (`answerLineIndexed`, ai-01 review of ms#2465): a file it holds no
 * chunk of, or a line beyond the last chunk, is a target outside the indexed
 * corpus — the response's "absent" is then not a ranking fact. As the gate's
 * coverage probe (index-coverage.ts), this reads the collection the response
 * named and no other: a line held only by the supplement collection reads
 * outside.
 */

import { getCodebaseEmbeddingQueryClient, getCodebaseEmbeddingModel } from '../../src/services/code-index/embedding-client.js';
import { getQdrantClient } from '../../src/services/qdrant.js';
import { directoryPrefixSegments, filePathMatchesDirectoryPrefix } from '../../src/tools/search/search-codebase.tool.js';
import { filePathSpellings } from './index-coverage.js';
import { formatScore, rankAnswerLineInPage, unindexedAnswerReason } from './recorded-answer-measure.js';

/** Wide page of the raw-rank probe: above the 2026-12-25 reading (beyond 3 000), with headroom. */
export const RAW_RANK_PAGE = 5000;
/** Chunks read for the answer file alone (832 on 2026-12-25). */
const FILE_PAGE = 5000;
const PROBE_TIMEOUT_SEC = 30;
/** #4880: the client aborts at its own timeout — a server budget above it is dead. */
const PROBE_CLIENT_TIMEOUT_MS = (PROBE_TIMEOUT_SEC + 5) * 1000;

export interface RawAnswerLineArgs {
	/** the query, verbatim — the string the tool embeds */
	query: string;
	/** the collection the tool's response named */
	collection: string;
	/** regex on a chunk's `filePath` that names the answer file (no `g` flag) */
	answerFile: RegExp;
	/** the answer file's path relative to the WORKSPACE the caller named, forward slashes */
	answerRel: string;
	/** 1-based line of the answer in the CURRENT file (0 = not located) */
	answerLine: number;
	/** the `min_score` of the tool call — the engine cuts the page there too */
	minScore: number;
	/** `workspace_redirect.path_prefix` of the tool's response (#5825): the requested workspace inside the served one, '' when none */
	pathPrefix: string;
}

export interface RawAnswerLineReading {
	/** the one-line reading */
	line: string;
	/**
	 * Whether `collection` can return the answer line at all, as the exact
	 * per-file query read it: false when it holds no chunk of the answer file
	 * or none covering the line — the target is outside the indexed corpus
	 * (reReadAbsentAnswer); true when it holds the line; null when the answer
	 * line was not located or the query gave no reading.
	 */
	answerLineIndexed: boolean | null;
}

/**
 * Where the answer line's chunk stands for `query` in `collection`.
 * Returns the one-line reading and whether the index can return the line at
 * all; every failure reads `unmeasured`, never throws.
 */
export async function measureAnswerLineRaw(args: RawAnswerLineArgs): Promise<RawAnswerLineReading> {
	const unmeasured = (why: string): RawAnswerLineReading => ({ line: `raw: unmeasured: ${why}`, answerLineIndexed: null });
	if (!(args.answerLine > 0)) return unmeasured('the answer line is not located in the current file');

	let vector: number[];
	try {
		const embedding = await getCodebaseEmbeddingQueryClient().embeddings.create({
			model: getCodebaseEmbeddingModel(),
			input: args.query,
		});
		const raw = embedding.data?.[0]?.embedding;
		if (!Array.isArray(raw) || raw.length === 0 || !raw.every(Number.isFinite)) {
			return unmeasured('empty or malformed embedding');
		}
		vector = raw;
	} catch (err) {
		return unmeasured(`embedder — ${(err as Error).message}`);
	}

	const prefix = args.pathPrefix.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
	const prefixSegments = directoryPrefixSegments(prefix);
	const queryPage = async (request: Record<string, unknown>): Promise<{ points: any[] } | string> => {
		try {
			const response: any = await getQdrantClient({ timeoutMs: PROBE_CLIENT_TIMEOUT_MS }).query(args.collection, {
				query: vector,
				timeout: PROBE_TIMEOUT_SEC,
				with_payload: { include: ['filePath', 'codeChunk', 'startLine', 'endLine'] },
				...request,
			});
			// The tool's raw hits: a point needs both its path and its chunk (search-codebase.tool.ts,
			// step 6); on an ancestor's collection, only the requested workspace's subtree (#5825).
			const points = ((response?.points ?? []) as any[])
				.filter((p) => p?.payload?.filePath && p?.payload?.codeChunk)
				.filter((p) => filePathMatchesDirectoryPrefix(String(p.payload.filePath), prefixSegments));
			return { points };
		} catch (err) {
			return `unmeasured (${(err as Error).message})`;
		}
	};

	// 1. Wide page — the tool's base filter and search parameters (search-codebase.tool.ts,
	//    steps 4 and 5), so the order read here is the tool's own.
	const wide = await queryPage({
		filter: {
			must_not: [
				{ key: 'type', match: { value: 'metadata' } },
				{ key: 'pathSegments.0', match: { value: 'roo-code' } },
				{ key: 'pathSegments.0', match: { value: 'i18n' } },
			],
		},
		score_threshold: args.minScore,
		limit: RAW_RANK_PAGE,
		params: { hnsw_ef: 256, exact: false },
	});
	// 2. The answer file alone, exact — both separator spellings the index may hold.
	const file = await queryPage({
		filter: {
			should: filePathSpellings(prefix ? `${prefix}/${args.answerRel}` : args.answerRel)
				.map((value) => ({ key: 'filePath', match: { value } })),
		},
		limit: FILE_PAGE,
		params: { hnsw_ef: 256, exact: true },
	});

	// 3. Can the collection return the line at all? Decided on the answer file's
	//    page alone: no chunk of the file, or none covering the line, and the
	//    response's "absent" is not a ranking fact (reReadAbsentAnswer). A page
	//    read to its cap cannot say it: unknown is not outside.
	const filePoints: any[] | null = typeof file === 'string' ? null : file.points;
	const fileRank = filePoints === null ? null : rankAnswerLineInPage(filePoints, args.answerFile, args.answerLine).fileRank;
	const outside = filePoints !== null && fileRank === null && filePoints.length < FILE_PAGE
		? unindexedAnswerReason(filePoints, args.answerFile, args.answerLine)
		: null;
	if (outside !== null && filePoints !== null) {
		const lastEnd = filePoints.reduce<number | null>((last, p) => {
			const end = p?.payload?.endLine;
			return typeof end === 'number' && (last === null || end > last) ? end : last;
		}, null);
		return {
			answerLineIndexed: false,
			line: outside === 'no chunk of the answer file'
				? `raw: unmeasured: ${outside} — the target is outside the indexed corpus`
				: `raw: unmeasured: ${outside}: line ${args.answerLine} (${filePoints.length} chunk(s) read, the last ends at line ${lastEnd ?? 'n/a'}) — the answer line is outside the indexed corpus`,
		};
	}
	// No reading (the query failed, or the page was read to its cap) is null:
	// neither outside nor read.
	const answerLineIndexed = filePoints === null || (fileRank === null && filePoints.length >= FILE_PAGE)
		? null
		: fileRank !== null;

	const wideLine = typeof wide === 'string'
		? `raw rank ${wide}`
		: (() => {
				const r = rankAnswerLineInPage(wide.points, args.answerFile, args.answerLine);
				return r.rawRank !== null
					? `raw rank ${r.rawRank} of ${r.pageLength} in the collection before malus and page cut (ANN order, cosine ${formatScore(r.score)})`
					: `raw rank beyond the ${r.pageLength}-point page of the tool's own query (min_score ${args.minScore}; ${r.fileChunks} chunk(s) of the answer file inside it)`;
			})();
	const fileLine = typeof file === 'string'
		? `file rank ${file}`
		: (() => {
				const r = rankAnswerLineInPage(file.points, args.answerFile, args.answerLine);
				return r.fileRank !== null
					? `rank ${r.fileRank} of ${r.fileChunks} in its file, cosine ${formatScore(r.score)} (exact)`
					: `no chunk of the answer file covers the line (${r.fileChunks} chunk(s) read)`;
			})();
	return { line: `raw: ${wideLine}; ${fileLine}`, answerLineIndexed };
}
