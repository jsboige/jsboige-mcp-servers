/**
 * recorded-answer-measure.test.ts — pins the reading of the thermometer that
 * replaced scenario 3's gate (roo-extensions#5818).
 *
 * A recorded measure cannot fail a run, so the only thing that keeps it honest
 * is this contract: a wrong "present" would tell a future lever it worked, a
 * wrong "absent" would hide that it did. The live bench cannot exercise the
 * "present" branch today (the 2026-06-16 query does not return the answer
 * line), so it is pinned here. So is the re-read of ABSENT as UNMEASURED
 * (ai-01, review of ms#2465): a wrong "unmeasured" hides a lever that did
 * not work the same way.
 *
 * Measured facts the fixtures encode (ai-01, 2026-12-25/26, `search-semantic.tool.ts`):
 * the answer line is 3279 (`joinFromQdrant(qdrantHits, pgFilters)`); the
 * 2026-06-16 keyword bag scores it 0.5863, rank 25 in its file, and the best
 * fragment of the file for that query is a comment at line 2677 (0.7625); the
 * sentence scores it 0.7496, and the deployed build returns it at rank 8 as
 * the block 3264-3294.
 */

import { describe, it, expect } from 'vitest';
import {
	describeAnswerLineInResponse,
	parseLineRange,
	rankAnswerLineInPage,
	reReadAbsentAnswer,
	unindexedAnswerReason,
	type AnswerLineReading,
	type RankedPoint,
} from '../../eval-harness/recorded-answer-measure.js';

const ANSWER_FILE = /search-semantic\.tool\.(ts|js)$/;
const ANSWER_LINE = 3279;
const ANSWER_PATH = 'mcps/internal/servers/roo-state-manager/src/tools/search/search-semantic.tool.ts';

function responseWith(results: unknown[], extra: Record<string, unknown> = {}): unknown {
	return { status: 'success', results, results_count: results.length, ...extra };
}

describe('parseLineRange', () => {
	it('reads a single line and a range', () => {
		expect(parseLineRange('3279')).toEqual([3279, 3279]);
		expect(parseLineRange('3264-3294')).toEqual([3264, 3294]);
	});

	it('refuses anything a rank must never be derived from', () => {
		expect(parseLineRange(3279)).toBeNull();
		expect(parseLineRange('')).toBeNull();
		expect(parseLineRange(undefined)).toBeNull();
		expect(parseLineRange('about 3279')).toBeNull();
	});
});

describe('describeAnswerLineInResponse', () => {
	it('reads PRESENT for the deployed shape: an expanded block whose matched line is the answer (rank 8 of 15)', () => {
		const before = Array.from({ length: 7 }, () => ({ file_path: 'other.ts', start_line: 1, end_line: 2, score: 0.8 }));
		const after = Array.from({ length: 7 }, () => ({ file_path: 'other2.ts', start_line: 1, end_line: 2, score: 0.6 }));
		const results = [
			...before,
			{ file_path: ANSWER_PATH, start_line: 3264, end_line: 3294, match_lines: '3279', score: 0.7497 },
			...after,
		];

		const reading = describeAnswerLineInResponse(responseWith(results), ANSWER_FILE, ANSWER_LINE);

		expect(reading.state).toBe('present');
		expect(reading.rank).toBe(8);
		expect(reading.line).toContain('rank 8 of 15');
		expect(reading.line).toContain('0.7497');
		expect(reading.line).toContain('block 3264-3294');
		expect(reading.line).toContain('matched 3279');
	});

	it('reads PRESENT for an unexpanded single-line chunk that is the answer (no match_lines handle)', () => {
		const results = [{ file_path: ANSWER_PATH, start_line: 3279, end_line: 3279, score: 0.7497 }];

		const reading = describeAnswerLineInResponse(responseWith(results), ANSWER_FILE, ANSWER_LINE);

		expect(reading.state).toBe('present');
		expect(reading.rank).toBe(1);
	});

	it('reads PRESENT for the compiled echo of the answer file', () => {
		const results = [{ file_path: 'mcps/internal/servers/roo-state-manager/build/tools/search/search-semantic.tool.js', start_line: 3270, end_line: 3290, match_lines: '3279-3279', score: 0.71 }];

		expect(describeAnswerLineInResponse(responseWith(results), ANSWER_FILE, ANSWER_LINE).state).toBe('present');
	});

	it('does NOT read present for a block that contains the line without having matched it (the expanded neighbour)', () => {
		// Discriminating case: the comment block above the call, rendered down to the
		// answer line by a larger window — the vector matched 3258-3266, not the answer.
		const results = [{ file_path: ANSWER_PATH, start_line: 3258, end_line: 3279, match_lines: '3258-3266', score: 0.74 }];

		const reading = describeAnswerLineInResponse(responseWith(results), ANSWER_FILE, ANSWER_LINE);

		expect(reading.state).toBe('absent');
		expect(reading.rank).toBeNull();
	});

	it('reads ABSENT with the best hit of the answer file for the 2026-06-16 shape (comment at 2677, rank 6)', () => {
		const results = [
			...Array.from({ length: 5 }, () => ({ file_path: 'tests/fixtures/baseline.json', start_line: 1, end_line: 1, score: 0.84 })),
			{ file_path: ANSWER_PATH, start_line: 2677, end_line: 2677, score: 0.7625 },
		];

		const reading = describeAnswerLineInResponse(responseWith(results), ANSWER_FILE, ANSWER_LINE);

		expect(reading.state).toBe('absent');
		expect(reading.rank).toBeNull();
		expect(reading.line).toContain('ABSENT from the 6 results');
		expect(reading.line).toContain('rank 6');
		expect(reading.line).toContain('0.7625');
	});

	it('reads ABSENT with no file hit when nothing of the answer file is returned', () => {
		const results = [{ file_path: 'src/other.ts', start_line: 1, end_line: 2, score: 0.8 }];

		const reading = describeAnswerLineInResponse(responseWith(results), ANSWER_FILE, ANSWER_LINE);

		expect(reading.state).toBe('absent');
		expect(reading.line).toContain('no hit of the answer file');
	});

	it('never reads PRESENT when the answer line could not be located in the current file', () => {
		const results = [{ file_path: ANSWER_PATH, start_line: 3279, end_line: 3279, score: 0.7497 }];

		const reading = describeAnswerLineInResponse(responseWith(results), ANSWER_FILE, 0);

		expect(reading.state).toBe('absent');
	});

	it('reads UNMEASURED — never absent — for the shapes where nothing was measured', () => {
		// An environment state is not a reading: "absent" must mean a real search ran.
		expect(describeAnswerLineInResponse({ status: 'collection_not_found' }, ANSWER_FILE, ANSWER_LINE).line)
			.toBe('unmeasured: status=collection_not_found');
		expect(describeAnswerLineInResponse({ status: 'success', results: [], fallback_used: true }, ANSWER_FILE, ANSWER_LINE).state)
			.toBe('unmeasured');
		expect(describeAnswerLineInResponse(null, ANSWER_FILE, ANSWER_LINE).state).toBe('unmeasured');
		expect(describeAnswerLineInResponse('not json', ANSWER_FILE, ANSWER_LINE).state).toBe('unmeasured');
	});
});

describe('reReadAbsentAnswer', () => {
	const noHit: AnswerLineReading = { state: 'absent', rank: null, line: 'answer line ABSENT from the 15 results; no hit of the answer file' };
	const withHit: AnswerLineReading = { state: 'absent', rank: null, line: 'answer line ABSENT from the 6 results; best hit of the answer file: rank 6, score 0.7625, block 2677-2677' };

	it('re-reads ABSENT as UNMEASURED when the index holds nothing that could return the line', () => {
		// ai-01, review of ms#2465: a target outside the indexed corpus is not a
		// ranking fact — "absent" would read as a lever that did not work.
		for (const absent of [noHit, withHit]) {
			const reading = reReadAbsentAnswer(absent, false);

			expect(reading.state).toBe('unmeasured');
			expect(reading.rank).toBeNull();
			expect(reading.line).toBe('unmeasured: the index holds nothing that could return the answer line — the target is outside the indexed corpus (see raw)');
		}
	});

	it('keeps ABSENT when the index holds the line: the page cut it (a ranking fact, today\'s reading)', () => {
		expect(reReadAbsentAnswer(withHit, true)).toBe(withHit);
	});

	it('keeps ABSENT when the per-file query gave no reading — unknown is not outside', () => {
		expect(reReadAbsentAnswer(noHit, null)).toBe(noHit);
	});

	it('never re-reads PRESENT: the response is the reading', () => {
		const present: AnswerLineReading = { state: 'present', rank: 8, line: 'answer line in the response at rank 8 of 15: score 0.7497' };

		expect(reReadAbsentAnswer(present, false)).toBe(present);
	});
});

describe('unindexedAnswerReason', () => {
	it('says the collection holds no chunk of the answer file (empty page)', () => {
		expect(unindexedAnswerReason([], ANSWER_FILE, ANSWER_LINE)).toBe('no chunk of the answer file');
	});

	it('says no chunk covers the line (chunks of the file, but the index stops before the answer)', () => {
		const page: RankedPoint[] = [
			{ score: 0.7625, payload: { filePath: ANSWER_PATH, startLine: 2677, endLine: 2677 } },
			{ score: 0.70, payload: { filePath: ANSWER_PATH, startLine: 2670, endLine: 2674 } },
		];

		expect(unindexedAnswerReason(page, ANSWER_FILE, ANSWER_LINE)).toBe('no chunk of the answer file covers the line');
	});

	it('says nothing when a chunk covers the line, backslash spelling included', () => {
		const page: RankedPoint[] = [
			{ score: 0.70, payload: { filePath: 'servers\\x\\search-semantic.tool.ts', startLine: 3270, endLine: 3290 } },
		];

		expect(unindexedAnswerReason(page, ANSWER_FILE, ANSWER_LINE)).toBeNull();
	});
});

describe('rankAnswerLineInPage', () => {
	const point = (filePath: string, startLine: number, endLine: number, score: number): RankedPoint =>
		({ score, payload: { filePath, startLine, endLine } });

	it('ranks the line in the page and among the chunks of its file', () => {
		const page: RankedPoint[] = [
			point('tests/a.test.ts', 10, 12, 0.80),
			point('tests/b.test.ts', 5, 9, 0.79),
			point('src/other.ts', 30, 40, 0.77),
			point(ANSWER_PATH, 3279, 3279, 0.7496),
			point(ANSWER_PATH, 3285, 3285, 0.65),
		];

		const reading = rankAnswerLineInPage(page, ANSWER_FILE, ANSWER_LINE);

		expect(reading).toEqual({ pageLength: 5, fileChunks: 2, rawRank: 4, fileRank: 1, score: 0.7496 });
	});

	it('counts the file chunks of the whole page (rank 25 of 832 is read even when the line comes late)', () => {
		const page: RankedPoint[] = [
			...Array.from({ length: 24 }, (_, i) => point(ANSWER_PATH, 1000 + i, 1000 + i, 0.9 - i / 100)),
			point(ANSWER_PATH, 3279, 3279, 0.5863),
			...Array.from({ length: 7 }, (_, i) => point(ANSWER_PATH, 2000 + i, 2000 + i, 0.5)),
		];

		const reading = rankAnswerLineInPage(page, ANSWER_FILE, ANSWER_LINE);

		expect(reading.rawRank).toBe(25);
		expect(reading.fileRank).toBe(25);
		expect(reading.fileChunks).toBe(32);
		expect(reading.score).toBe(0.5863);
	});

	it('says the line is beyond the page while still counting its file (the 2026-06-16 shape at limit 15)', () => {
		const page: RankedPoint[] = [
			point('tests/a.test.ts', 1, 2, 0.84),
			point(ANSWER_PATH, 2677, 2677, 0.7625),
		];

		const reading = rankAnswerLineInPage(page, ANSWER_FILE, ANSWER_LINE);

		expect(reading).toEqual({ pageLength: 2, fileChunks: 1, rawRank: null, fileRank: null, score: null });
	});

	it('matches a multi-line chunk that covers the line, and the backslash spelling of the path', () => {
		const page: RankedPoint[] = [
			point('servers\\x\\search-semantic.tool.ts', 3270, 3290, 0.70),
			point('servers/x/search-semantic.tool.ts', 3279, 3279, 0.69),
		];

		// Overlapping chunks: the first (best-scored) one is the reading, as in Qdrant order.
		expect(rankAnswerLineInPage(page, ANSWER_FILE, ANSWER_LINE)).toMatchObject({ rawRank: 1, fileRank: 1, fileChunks: 2 });
	});

	it('ignores a file hit that carries no line fields or does not cover the line', () => {
		const page: RankedPoint[] = [
			{ score: 0.9, payload: { filePath: ANSWER_PATH } },
			point(ANSWER_PATH, 3258, 3274, 0.74),
			point('mcps/roo-code/x/search-semantic.tool.ts', 3279, 3279, 0.95),
		];

		const reading = rankAnswerLineInPage(page, ANSWER_FILE, ANSWER_LINE);

		// Counted as a chunk of the file, ranked as the line only when its range says so.
		expect(reading.fileChunks).toBe(3);
		expect(reading.rawRank).toBe(3);
	});

	it('ranks nothing for an answer line that was not located (file chunks are still counted)', () => {
		const page: RankedPoint[] = [point(ANSWER_PATH, 3279, 3279, 0.7496)];

		expect(rankAnswerLineInPage(page, ANSWER_FILE, 0)).toEqual({ pageLength: 1, fileChunks: 1, rawRank: null, fileRank: null, score: null });
	});
});
