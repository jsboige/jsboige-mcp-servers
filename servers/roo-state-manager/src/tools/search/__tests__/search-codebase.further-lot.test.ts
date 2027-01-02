/**
 * #6091: a lot cut above the page's floor is read further, and the response says so.
 *
 * Measured 01/01 on two real calls: the chunk looked for sat at raw rank 305 and 635, its
 * score above the one the page ended on, and the lot (150 then) stopped before it — a page of
 * weaker hits, and no field to tell it from an absence.
 *
 * What is pinned here:
 *  - `pageFloor`: the last hit's score on a full page, `min_score` on a page that is short or
 *    completed by the backfill;
 *  - a lot that ends at or under the floor is enough: one vector query, no field;
 *  - a lot that ends above it: ONE further query of 1,000, the page rebuilt from both lots;
 *  - the further lot cut too: `complete: false`, with its last score and the page's floor;
 *  - a further query that fails, does not answer, or has no time left leaves the first page
 *    and says which of the three it was.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockQdrant, mockEmbeddingCreate, mockExecFile, mockListGitAncestors, state } = vi.hoisted(() => {
	const state = { gitFiles: null as string | null };
	return {
		state,
		mockListGitAncestors: vi.fn(),
		mockExecFile: vi.fn((_cmd: string, args: string[], _opts: unknown, cb: (err: any, stdout?: string) => void) => {
			if (args.includes('ls-files') && state.gitFiles !== null) {
				cb(null, args.includes('--others') ? '' : state.gitFiles);
				return;
			}
			cb(Object.assign(new Error('not a git repository'), { code: 128 }));
		}),
		mockQdrant: { getCollection: vi.fn(), getCollections: vi.fn(), query: vi.fn(), scroll: vi.fn() },
		mockEmbeddingCreate: vi.fn(),
	};
});

vi.mock('../../../services/code-index/git-ancestry.js', () => ({ listGitAncestors: mockListGitAncestors }));
vi.mock('child_process', async (importOriginal) => {
	const actual = await importOriginal<typeof import('child_process')>();
	return { ...actual, execFile: mockExecFile };
});
vi.mock('fs', async (importOriginal) => {
	const actual = await importOriginal<typeof import('fs')>();
	return {
		...actual,
		existsSync: vi.fn(() => true),
		readdirSync: vi.fn(() => []),
		readFileSync: vi.fn(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); }),
		statSync: vi.fn(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); }),
	};
});
vi.mock('../../../services/qdrant.js', () => ({ getQdrantClient: () => mockQdrant }));
vi.mock('openai', () => ({ default: vi.fn(() => ({ embeddings: { create: mockEmbeddingCreate } })) }));

import { CANDIDATE_LOT, getWorkspaceCollectionVariants, handleCodebaseSearch, pageFloor } from '../search-codebase.tool.js';

const WORKSPACE = 'D:/Dev/roo-extensions';
const MAIN = getWorkspaceCollectionVariants(WORKSPACE)[0];
const TARGET = 'src/target.ts';

const point = (filePath: string, score: number, id: string) => ({
	id, score, payload: { filePath, codeChunk: `chunk ${id}`, startLine: 1, endLine: 10 },
});
/** `n` chunks of distinct files, raw scores falling from `from` by 0.0001. */
const crowd = (n: number, from: number, pathOf: (i: number) => string) =>
	Array.from({ length: n }, (_, i) => point(pathOf(i), from - i * 0.0001, `c-${i}`));
const testFile = (i: number) => `src/f${i}.test.ts`;
/** A crowd the first lot does not hold whole. */
const BEYOND = CANDIDATE_LOT + 54;

const search = async (args: Record<string, unknown> = {}) => JSON.parse((await handleCodebaseSearch(
	{ query: 'trims the quote of a message', workspace: WORKSPACE, limit: 10, ...args } as any, [] as any, undefined,
)).content[0].text as string);

/** The engine: the `limit` best points of `corpus`, sorted by raw score. */
const engine = (corpus: any[]) => {
	const sorted = [...corpus].sort((a, b) => b.score - a.score);
	mockQdrant.query.mockImplementation(async (_collection: string, params: any) => ({ points: sorted.slice(0, params.limit) }));
};
const lotsAsked = () => mockQdrant.query.mock.calls.filter((c: any[]) => c[0] === MAIN).map((c: any[]) => c[1].limit);

describe('pageFloor — the score a candidate must exceed to enter the page (#6091)', () => {
	const ranked = [{ score: 0.8 }, { score: 0.7 }];
	test('a full page: its last hit', () => expect(pageFloor({ ranked, backfilled: 0 }, 2, 0.5)).toBe(0.7));
	test('a short page: min_score', () => expect(pageFloor({ ranked, backfilled: 0 }, 3, 0.5)).toBe(0.5));
	test('a page completed by the backfill: min_score', () => expect(pageFloor({ ranked, backfilled: 1 }, 2, 0.5)).toBe(0.5));
	test('an empty page: min_score', () => expect(pageFloor({ ranked: [], backfilled: 0 }, 2, 0.5)).toBe(0.5));
});

describe('codebase_search reads a further lot when the first one ends above the page floor (#6091)', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		state.gitFiles = null;
		delete process.env.CODEBASE_SEARCH_DEADLINE_MS;
		mockEmbeddingCreate.mockResolvedValue({ data: [{ embedding: [0.1, 0.2, 0.3] }] });
		mockQdrant.getCollection.mockImplementation(async (name: string) => {
			if (name === MAIN) return { status: 'green', points_count: 5000 };
			throw Object.assign(new Error('Not found'), { status: 404 });
		});
		mockQdrant.getCollections.mockResolvedValue({ collections: [] });
		mockQdrant.scroll.mockResolvedValue({ points: [], next_page_offset: null });
		mockListGitAncestors.mockResolvedValue([]);
	});
	afterEach(() => {
		vi.useRealTimers();
		delete process.env.CODEBASE_SEARCH_DEADLINE_MS;
	});

	test('the measured case: more test files above the target than the lot holds, and it leads the page once they are demoted', async () => {
		// raw 0.72 → 0.66, × 0.85 = 0.612 → 0.565; the target's 0.65 beats them all, past the first lot
		engine([...crowd(BEYOND, 0.72, testFile), point(TARGET, 0.65, 'target'), ...crowd(400, 0.58, (i) => `src/low${i}.ts`).map((p) => ({ ...p, id: `low-${p.id}` }))]);

		const body = await search();

		expect(body.results[0]).toMatchObject({ file_path: TARGET, score: 0.65 });
		expect(body.results).toHaveLength(10);
		expect(lotsAsked()).toEqual([CANDIDATE_LOT, 1000]);
		expect(body.candidate_lot).toEqual({ read: 1000, first_read: CANDIDATE_LOT, complete: true });
		// same search, same bounds: only the lot and its delay differ
		const [first, further] = mockQdrant.query.mock.calls.filter((c: any[]) => c[0] === MAIN).map((c: any[]) => c[1]);
		expect({ ...further, limit: 0, timeout: 0 }).toEqual({ ...first, limit: 0, timeout: 0 });
		expect(further.timeout).toBe(5);
	});

	test('a lot that ends under the page floor is enough: one query, no field', async () => {
		// the 10th source hit is at 0.90; the lot's last raw score is 0.67
		engine([...crowd(10, 0.9, (i) => `src/a${i}.ts`), ...crowd(BEYOND, 0.72, testFile).map((p) => ({ ...p, id: `t-${p.id}` }))]);

		const body = await search();

		expect(lotsAsked()).toEqual([CANDIDATE_LOT]);
		expect(body.candidate_lot).toBeUndefined();
	});

	test('a corpus smaller than the lot hides nothing, however short the page', async () => {
		engine(crowd(4, 0.72, testFile));
		const body = await search();
		expect(body.results).toHaveLength(4);
		expect(lotsAsked()).toEqual([CANDIDATE_LOT]);
		expect(body.candidate_lot).toBeUndefined();
	});

	test('a page completed with a third hit of a file is not final: another file takes the slot', async () => {
		// a whole lot of three files' chunks: the cap leaves 6 hits, the backfill completes the page
		engine([...crowd(CANDIDATE_LOT + 10, 0.8, (i) => `src/big${i % 3}.ts`).map((p, i) => ({ ...p, payload: { ...p.payload, startLine: i * 20, endLine: i * 20 + 5 } })), point(TARGET, 0.6, 'target')]);

		const body = await search();

		expect(lotsAsked()).toEqual([CANDIDATE_LOT, 1000]);
		expect(body.results.map((r: any) => r.file_path)).toContain(TARGET);
		expect(body.candidate_lot).toEqual({ read: 1000, first_read: CANDIDATE_LOT, complete: true });
	});

	test('the further lot is cut too: the response says it, with both scores and what to do', async () => {
		engine(crowd(1200, 0.8, testFile)); // last of 1,000 raw: 0.7001, page floor 0.8 × 0.85 = 0.679

		const body = await search();

		expect(lotsAsked()).toEqual([CANDIDATE_LOT, 1000]); // once, never a third lot
		expect(body.candidate_lot).toMatchObject({ read: 1000, first_read: CANDIDATE_LOT, complete: false, last_score: 0.7001 });
		expect(body.candidate_lot.page_floor).toBeCloseTo((0.8 - 9 * 0.0001) * 0.85, 4);
		expect(body.candidate_lot.note).toContain('directory_prefix');
	});

	test('a further query that fails leaves the first page, and the response says it was not read', async () => {
		const corpus = crowd(BEYOND, 0.72, testFile);
		mockQdrant.query.mockImplementation(async (_c: string, params: any) => {
			if (params.limit === 1000) throw new Error('boom');
			return { points: corpus.slice(0, params.limit) };
		});

		const body = await search();

		expect(body.status).toBe('success');
		expect(body.results.map((r: any) => r.file_path)).toEqual(corpus.slice(0, 10).map((p) => p.payload.filePath));
		expect(body.candidate_lot).toMatchObject({ read: CANDIDATE_LOT, first_read: CANDIDATE_LOT, complete: false, further_lot_not_read: 'the query failed' });
		expect(lotsAsked()).toEqual([CANDIDATE_LOT, 1000]); // not retried
	});

	test('a further query that does not answer costs at most its own delay', async () => {
		vi.useFakeTimers();
		const corpus = crowd(BEYOND, 0.72, testFile);
		mockQdrant.query.mockImplementation((_c: string, params: any) => (params.limit === 1000
			? new Promise(() => {})
			: Promise.resolve({ points: corpus.slice(0, params.limit) })));

		const pending = search();
		await vi.advanceTimersByTimeAsync(5000);
		const body = await pending;

		expect(body.results).toHaveLength(10);
		expect(body.candidate_lot).toMatchObject({ read: CANDIDATE_LOT, complete: false, further_lot_not_read: 'no answer within 5000 ms' });
	});

	test('with no time left before the deadline the further query is not started', async () => {
		process.env.CODEBASE_SEARCH_DEADLINE_MS = '900'; // under the 1,000 ms kept for the page itself
		engine(crowd(BEYOND, 0.72, testFile));

		const body = await search();

		expect(body.results).toHaveLength(10);
		expect(lotsAsked()).toEqual([CANDIDATE_LOT]);
		expect(body.candidate_lot).toMatchObject({ read: CANDIDATE_LOT, complete: false, further_lot_not_read: 'no time left before the deadline' });
	});

	test('under a directory_prefix the further lot keeps the filter, and the block counts the final pool', async () => {
		state.gitFiles = [TARGET, ...Array.from({ length: BEYOND }, (_, i) => testFile(i))].join('\0') + '\0';
		engine([...crowd(BEYOND, 0.72, testFile), point(TARGET, 0.65, 'target')]);

		const body = await search({ directory_prefix: 'src' });

		expect(body.results[0].file_path).toBe(TARGET);
		expect(body.directory_prefix_filter).toMatchObject({ applied: 'query', query_limit: 1000, candidates_matched: BEYOND + 1 });
		const filters = mockQdrant.query.mock.calls.filter((c: any[]) => c[0] === MAIN).map((c: any[]) => c[1].filter);
		expect(filters[1]).toEqual(filters[0]);
	});
});
