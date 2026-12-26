/**
 * recorded-answer-measure.ts — the pure half of a thermometer that replaced a
 * gate (roo-extensions#5818, decision of ai-01 2026-12-25).
 *
 * Scenario 3 of Epic #2609 used to gate its JOIN block on the 2026-06-16
 * keyword bag `unified store Postgres join filters Qdrant semantic search
 * results`. Measured on the answer file 2026-12-25: no block shape exceeds
 * 0.62 cosine against that bag (the line itself 0.5863, rank 25 in its file,
 * beyond rank 3 000 in the collection), so neither ranking nor chunking can
 * pass a gate on it — and a gate no lever can pass no longer measures a
 * regression. The gate moved to a sentence; the 16/06 query stays as the
 * RECORDED measure of a future lexical lever (`joinFromQdrant` literally
 * carries two of its words).
 *
 * Four pure functions, so CI pins them (tests/unit/eval-harness):
 *   - `describeAnswerLineInResponse`: what the caller gets today — the answer
 *     line's hit among the tool's results, or ABSENT with the best hit of the
 *     answer file;
 *   - `rankAnswerLineInPage`: where the line's chunk stands in a page of points
 *     ordered by score (the live half, recorded-answer-raw.ts, fetches it);
 *   - `unindexedAnswerReason`: why the answer file's page cannot return the
 *     line (no chunk of the file, none covering the line), null when it can;
 *   - `reReadAbsentAnswer`: ABSENT re-read as UNMEASURED on that reason — a
 *     target outside the indexed corpus is not a ranking fact.
 *
 * None returns a verdict: the bench records the line with `ok: true`.
 */

export type AnswerLineState = 'present' | 'absent' | 'unmeasured';

export interface AnswerLineReading {
	state: AnswerLineState;
	/** rank of the answer-line hit among the results (1-based); null unless `present` */
	rank: number | null;
	/** the one-line reading the bench records */
	line: string;
}

/** `"3279"` or `"3279-3285"` → `[3279, 3285]`; null for anything else (including numbers). */
export function parseLineRange(value: unknown): [number, number] | null {
	const m = typeof value === 'string' ? value.match(/^(\d+)(?:-(\d+))?$/) : null;
	return m ? [Number(m[1]), Number(m[2] ?? m[1])] : null;
}

export function formatScore(value: unknown): string {
	return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(4) : 'n/a';
}

function coversLine(range: [number, number] | null, line: number): boolean {
	return range !== null && range[0] <= line && line <= range[1];
}

/**
 * The lines a hit says the vector MATCHED: `match_lines` when the block was
 * expanded (the stored chunk's span), the chunk's own range otherwise. A block
 * that merely contains the answer line without having matched it (an expanded
 * neighbour) is not the answer being retrieved.
 */
function matchedRangeOf(hit: any): [number, number] | null {
	const highlighted = parseLineRange(hit?.match_lines);
	if (highlighted) return highlighted;
	return typeof hit?.start_line === 'number' && typeof hit?.end_line === 'number'
		? [hit.start_line, hit.end_line]
		: null;
}

/**
 * Read the answer line's place in a codebase_search response.
 *
 * @param response parsed JSON response of the tool (never the raw envelope)
 * @param answerFile regex on the hit's `file_path` (no `g` flag: `test` would alternate)
 * @param answerLine 1-based line of the answer in the CURRENT file (0 = not located)
 */
export function describeAnswerLineInResponse(response: unknown, answerFile: RegExp, answerLine: number): AnswerLineReading {
	const parsed = response as any;
	const unmeasured = (why: string): AnswerLineReading => ({ state: 'unmeasured', rank: null, line: `unmeasured: ${why}` });
	if (!parsed || typeof parsed !== 'object') return unmeasured('no parsed response');
	if (parsed.status !== 'success') return unmeasured(`status=${String(parsed.status)}`);
	if (parsed.fallback_used === true) return unmeasured('text fallback — that path renders no block');

	const results: any[] = Array.isArray(parsed.results) ? parsed.results : [];
	const fileHits = results
		.map((hit, i) => ({ hit, rank: i + 1 }))
		.filter(({ hit }) => answerFile.test(String(hit?.file_path ?? '')));

	if (answerLine > 0) {
		const lineHit = fileHits.find(({ hit }) => coversLine(matchedRangeOf(hit), answerLine));
		if (lineHit) {
			const matched = String(lineHit.hit.match_lines ?? `${lineHit.hit.start_line}-${lineHit.hit.end_line}`);
			return {
				state: 'present',
				rank: lineHit.rank,
				line: `answer line in the response at rank ${lineHit.rank} of ${results.length}: score ${formatScore(lineHit.hit.score)}, block ${lineHit.hit.start_line}-${lineHit.hit.end_line}, matched ${matched}`,
			};
		}
	}

	const best = fileHits[0];
	return {
		state: 'absent',
		rank: null,
		line: best
			? `answer line ABSENT from the ${results.length} results; best hit of the answer file: rank ${best.rank}, score ${formatScore(best.hit.score)}, block ${best.hit.start_line}-${best.hit.end_line}`
			: `answer line ABSENT from the ${results.length} results; no hit of the answer file`,
	};
}

/**
 * Re-read a response that says ABSENT once the index has been asked (ai-01,
 * review of ms#2465). `absent` is a ranking fact — the index holds the answer
 * line and the page cut it — and the response alone cannot tell it from a
 * target the index does not hold. `answerLineIndexed` is what the live half's
 * exact per-file query read (recorded-answer-raw.ts): false re-reads ABSENT as
 * UNMEASURED; true, and null when that query gave no reading (unknown is not
 * outside), leave the reading untouched. PRESENT is never re-read: the
 * response is the reading.
 */
export function reReadAbsentAnswer(reading: AnswerLineReading, answerLineIndexed: boolean | null): AnswerLineReading {
	if (reading.state !== 'absent' || answerLineIndexed !== false) return reading;
	return {
		state: 'unmeasured',
		rank: null,
		line: 'unmeasured: the index holds nothing that could return the answer line — the target is outside the indexed corpus (see raw)',
	};
}

/** One point of a Qdrant page, as much as the readings use. */
export interface RankedPoint {
	score?: number;
	payload?: { filePath?: unknown; startLine?: unknown; endLine?: unknown };
}

export interface PageReading {
	/** points of the page */
	pageLength: number;
	/** chunks of the answer file in the page */
	fileChunks: number;
	/** 1-based rank of the chunk that covers the answer line in the page; null when the page does not hold it */
	rawRank: number | null;
	/** the same chunk among the answer file's chunks of the page; null when absent */
	fileRank: number | null;
	/** the engine's cosine for that chunk; null when absent */
	score: number | null;
}

/**
 * Rank the chunk that covers `answerLine` in a page of points ordered by score
 * (the order Qdrant returned). `fileChunks` always counts the whole page so a
 * reading can say "rank r of n chunks".
 */
export function rankAnswerLineInPage(points: RankedPoint[], answerFile: RegExp, answerLine: number): PageReading {
	const reading: PageReading = { pageLength: points.length, fileChunks: 0, rawRank: null, fileRank: null, score: null };
	for (let i = 0; i < points.length; i++) {
		const payload = points[i]?.payload ?? {};
		if (!answerFile.test(String(payload.filePath ?? ''))) continue;
		reading.fileChunks++;
		if (
			reading.rawRank === null
			&& answerLine > 0
			&& typeof payload.startLine === 'number'
			&& typeof payload.endLine === 'number'
			&& payload.startLine <= answerLine
			&& answerLine <= payload.endLine
		) {
			reading.rawRank = i + 1;
			reading.fileRank = reading.fileChunks;
			const score = points[i].score;
			reading.score = typeof score === 'number' ? score : null;
		}
	}
	return reading;
}

/** Why the answer file's page cannot return the answer line. */
export type UnindexedAnswerReason = 'no chunk of the answer file' | 'no chunk of the answer file covers the line';

/**
 * Say whether the index can return `answerLine` at all, from the answer
 * file's page as the live half's exact per-file query returned it
 * (recorded-answer-raw.ts): null when it can, the reason when it cannot —
 * the collection holds no chunk of the file, or none covering the line.
 */
export function unindexedAnswerReason(points: RankedPoint[], answerFile: RegExp, answerLine: number): UnindexedAnswerReason | null {
	if (rankAnswerLineInPage(points, answerFile, answerLine).fileRank !== null) return null;
	return points.length === 0 ? 'no chunk of the answer file' : 'no chunk of the answer file covers the line';
}
