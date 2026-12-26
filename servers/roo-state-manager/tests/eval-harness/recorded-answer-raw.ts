/**
 * recorded-answer-raw.ts — the live half of the thermometer (roo-extensions#5818).
 *
 * The tool's response cannot say how FAR the known-answer line is: at `limit: 15`
 * it fetches `min(limit × 3, 50)` points and applies its maluses inside that page
 * (search-codebase.tool.ts, step 5), while the 2026-06-16 answer line sits beyond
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
 */

import { getCodebaseEmbeddingQueryClient, getCodebaseEmbeddingModel } from '../../src/services/code-index/embedding-client.js';
import { getQdrantClient } from '../../src/services/qdrant.js';
import { directoryPrefixSegments, filePathMatchesDirectoryPrefix } from '../../src/tools/search/search-codebase.tool.js';
import { filePathSpellings } from './index-coverage.js';
import { formatScore, rankAnswerLineInPage } from './recorded-answer-measure.js';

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

/**
 * Where the answer line's chunk stands for `query` in `collection`.
 * Returns the one-line reading; every failure reads `unmeasured`, never throws.
 */
export async function measureAnswerLineRaw(args: RawAnswerLineArgs): Promise<string> {
	if (!(args.answerLine > 0)) return 'raw: unmeasured: the answer line is not located in the current file';

	let vector: number[];
	try {
		const embedding = await getCodebaseEmbeddingQueryClient().embeddings.create({
			model: getCodebaseEmbeddingModel(),
			input: args.query,
		});
		const raw = embedding.data?.[0]?.embedding;
		if (!Array.isArray(raw) || raw.length === 0 || !raw.every(Number.isFinite)) {
			return 'raw: unmeasured: empty or malformed embedding';
		}
		vector = raw;
	} catch (err) {
		return `raw: unmeasured: embedder — ${(err as Error).message}`;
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
	return `raw: ${wideLine}; ${fileLine}`;
}
