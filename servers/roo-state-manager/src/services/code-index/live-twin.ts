/**
 * live-twin.ts — roo-extensions#6074: leave a FROZEN hash-matched collection for the
 * live collection of the same repository.
 *
 * Measured on po-2024 (#5564 replay, 2027-01-01): `D:/Dev/CoursIA-2` and
 * `D:/Dev/CoursIA-3` hash to two legacy collections (880 945 and 672 022 points) that
 * no writer refreshes. 10 of the 19 remaining misses of that seat asked for files
 * those corpora never saw, while the collection a loop refreshes for the SAME
 * repository sat beside them (`myia-ai-01:CoursIA`, 96 % of the files indexed). A seat
 * whose path had no collection at all was served the live one through the
 * content-match; only an exact hash hit pinned the reader to the frozen one.
 *
 * #4863 already prefers a claimed collection among the SPELLINGS of one path; this
 * looks beyond the path. Reading every sentinel is cheap (66 collections in 0.1 s on
 * ai-01, 8 of them claimed), so only the claimed ones pay a signature scroll.
 */
import {
	findCollectionByContent,
	getWorkspaceRootSignature,
	probeWsWriterSentinel,
	resolveWriterProbeTimeout,
} from './collection-naming.js';

/**
 * Share of the twin's sampled paths that must exist under the requested root. The
 * content gate compares top-level folder NAMES, which two different repositories can
 * share; this is what says the collection indexes THIS repository.
 */
export const LIVE_TWIN_MIN_LIVENESS = 0.8;

/**
 * Wall-clock bound of one lookup: the frozen collection still answers, so a cold
 * Qdrant must never spend the search's own deadline on finding a better one.
 */
export const LIVE_TWIN_BUDGET_MS = 5000;

export type LiveTwinMatch = NonNullable<Awaited<ReturnType<typeof findCollectionByContent>>>;

export interface LiveTwinLookup {
	match: LiveTwinMatch | null;
	/** false when a probe was skipped, failed or ran out of time: a miss is then not a proof. */
	complete: boolean;
}

/**
 * The live collection of the repository checked out at `root`, or null. Never throws:
 * the caller holds a collection that answers. Needs the writer signal (#4863): with
 * `WRITER_SIGNAL=0` nothing is ever read as frozen, so nothing asks for a twin.
 *
 * @param maxPassAgeMs a claim whose last writer pass is older than this is not live
 */
export async function findLiveTwin(
	qdrant: any,
	root: string,
	frozenName: string,
	listCollections: () => Promise<string[]>,
	maxPassAgeMs: number,
	budgetMs: number = LIVE_TWIN_BUDGET_MS,
): Promise<LiveTwinLookup> {
	const miss: LiveTwinLookup = { match: null, complete: false };

	const lookup = (async (): Promise<LiveTwinLookup> => {
		const signature = getWorkspaceRootSignature(root);
		if (!signature) return miss;
		const names = (await listCollections()).filter(name => name !== frozenName);
		const timeoutMs = resolveWriterProbeTimeout(process.env.WRITER_SENTINEL_PROBE_TIMEOUT_MS);
		const claims = await Promise.all(names.map(async name => ({
			name,
			writer: await probeWsWriterSentinel(qdrant, name, { timeoutMs }),
		})));
		// An unparsable `since` gives NaN, which is never <= anything: an unknown age is not a fresh one.
		const live = claims
			.filter(({ writer }) => writer && Date.now() - Date.parse(writer.since) <= maxPassAgeMs)
			.map(c => c.name);
		const stats = { unprobed_candidates: 0 };
		const match = await findCollectionByContent(qdrant, live, signature, root, stats);
		return {
			match: match?.writer && match.liveness && match.liveness.ratio >= LIVE_TWIN_MIN_LIVENESS ? match : null,
			complete: stats.unprobed_candidates === 0 && claims.every(c => c.writer !== undefined),
		};
	})().catch(() => miss);

	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<LiveTwinLookup>(r => { timer = setTimeout(() => r(miss), budgetMs); });
	try {
		return await Promise.race([lookup, timeout]);
	} finally {
		clearTimeout(timer);
	}
}
