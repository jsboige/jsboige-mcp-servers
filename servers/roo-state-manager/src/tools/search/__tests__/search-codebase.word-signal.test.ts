/**
 * #5564, #6099: codebase_search with the words a query shares with its candidates.
 *
 * Same handler and same mocks as search-codebase.further-lot.test.ts; the words are real
 * (word-signal.ts is not mocked, unlike in search-codebase.tool.test.ts).
 *
 * What is pinned here:
 *  - a candidate that holds the rare word of the query passes a higher cosine that does not;
 *  - a query that shares no word with the lot keeps the order and the scores of the cosine;
 *  - `min_score` bounds the similarity: shared words bring nothing in;
 *  - the malus applies to the raised score, and a test that quotes the query in full can lead
 *    a source that only shares its subject;
 *  - a hit a name or a file name pins stays above the raised ones.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';

const { mockQdrant, mockEmbeddingCreate, state } = vi.hoisted(() => ({
	state: { gitFiles: null as string | null },
	mockQdrant: { getCollection: vi.fn(), getCollections: vi.fn(), query: vi.fn(), scroll: vi.fn() },
	mockEmbeddingCreate: vi.fn(),
}));

vi.mock('../../../services/code-index/git-ancestry.js', () => ({ listGitAncestors: vi.fn(async () => []) }));
vi.mock('child_process', async (importOriginal) => ({
	...(await importOriginal<typeof import('child_process')>()),
	execFile: vi.fn((_cmd: string, args: string[], _opts: unknown, cb: (err: any, stdout?: string) => void) => {
		if (args.includes('ls-files') && state.gitFiles !== null) cb(null, args.includes('--others') ? '' : state.gitFiles);
		else cb(Object.assign(new Error('not a git repository'), { code: 128 }));
	}),
}));
vi.mock('fs', async (importOriginal) => ({
	...(await importOriginal<typeof import('fs')>()),
	existsSync: vi.fn(() => true),
	readdirSync: vi.fn(() => []),
	readFileSync: vi.fn(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); }),
	statSync: vi.fn(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); }),
}));
vi.mock('../../../services/qdrant.js', () => ({ getQdrantClient: () => mockQdrant }));
vi.mock('openai', () => ({ default: vi.fn(() => ({ embeddings: { create: mockEmbeddingCreate } })) }));

import { getWorkspaceCollectionVariants, handleCodebaseSearch } from '../search-codebase.tool.js';
import { withWordSignal } from '../word-signal.js';

const WORKSPACE = 'D:/Dev/roo-extensions';
const MAIN = getWorkspaceCollectionVariants(WORKSPACE)[0];

const point = (filePath: string, score: number, codeChunk: string) => ({
	id: `${filePath}:${score}`, score, payload: { filePath, codeChunk, startLine: 1, endLine: 3 },
});
const search = async (query: string, args: Record<string, unknown> = {}) => JSON.parse((await handleCodebaseSearch(
	{ query, workspace: WORKSPACE, limit: 10, ...args } as any, [] as any, undefined,
)).content[0].text as string);
const pathsOf = (body: any) => body.results.map((r: any) => r.file_path);

describe('codebase_search counts the words a query shares with a candidate (#5564)', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		state.gitFiles = null;
		mockEmbeddingCreate.mockResolvedValue({ data: [{ embedding: [0.1, 0.2, 0.3] }] });
		mockQdrant.getCollection.mockImplementation(async (name: string) => {
			if (name === MAIN) return { status: 'green', points_count: 5000 };
			throw Object.assign(new Error('Not found'), { status: 404 });
		});
		mockQdrant.getCollections.mockResolvedValue({ collections: [] });
		mockQdrant.scroll.mockResolvedValue({ points: [], next_page_offset: null });
	});

	test('the rare word of the query passes a higher cosine that lacks it, and the score says so', async () => {
		mockQdrant.query.mockResolvedValue({ points: [
			point('src/queue/worker.ts', 0.68, 'export function drainQueue() { return pending }'),
			point('src/queue/ring.ts', 0.67, 'const pending = []'),
			point('src/queue/store.ts', 0.64, 'const deque = new Deque(MAX)'),
		] });

		const body = await search('bounded deque');

		expect(pathsOf(body)[0]).toBe('src/queue/store.ts');
		// `bounded` is in no candidate and weighs nothing: store.ts holds all that can be measured
		expect(body.results[0].score).toBeCloseTo(withWordSignal(0.64, 1), 5);
		expect(body.results.slice(1).map((r: any) => r.score)).toEqual([0.68, 0.67]);
	});

	test('no shared word: the order and the scores are those of the cosine', async () => {
		mockQdrant.query.mockResolvedValue({ points: [
			point('src/a.ts', 0.68, 'alpha'), point('src/b.ts', 0.67, 'beta'), point('src/c.ts', 0.64, 'gamma'),
		] });

		const body = await search('zebra crossing');

		expect(pathsOf(body)).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
		expect(body.results.map((r: any) => r.score)).toEqual([0.68, 0.67, 0.64]);
	});

	test('min_score bounds the similarity: a demoted test that holds every word is not let in', async () => {
		mockQdrant.query.mockResolvedValue({ points: [
			point('src/claim-lock.test.ts', 0.71, 'the claim lock'), // × 0.85 = 0.6035, raised: 0.77
			point('src/other.ts', 0.70, 'nothing of the query'),
		] });

		const body = await search('claim lock', { min_score: 0.7 });

		expect(pathsOf(body)).toEqual(['src/other.ts']);
	});

	test('min_score bounds a hit a name pins as well: 0.995 is above the score it is pinned at', async () => {
		mockQdrant.query.mockResolvedValue({ points: [
			{ ...point('src/claim.ts', 0.7, 'function releaseClaimLock() {}'), __named: ['releaseClaimLock'] },
		] });

		expect(pathsOf(await search('claim lock', { min_score: 0.98 }))).toEqual(['src/claim.ts']);
		expect(pathsOf(await search('claim lock', { min_score: 0.995 }))).toEqual([]);
	});

	test('the malus applies to the raised score: at equal words, the source leads its test', async () => {
		mockQdrant.query.mockResolvedValue({ points: [
			point('src/claim.test.ts', 0.74, 'it releases the claim lock'),
			point('src/claim.ts', 0.70, 'function releaseClaimLock() {}'),
		] });

		const body = await search('claim lock');

		expect(pathsOf(body)).toEqual(['src/claim.ts', 'src/claim.test.ts']);
		expect(body.results[1].score).toBeCloseTo(withWordSignal(0.74, 1) * 0.85, 5);
		expect(body.test_file_malus_applied).toBe(1);
	});

	test('a test that holds the words of the query leads a source that holds none', async () => {
		mockQdrant.query.mockResolvedValue({ points: [
			point('src/send.test.ts', 0.72, "test('should send message', () => {})"),
			point('src/post.ts', 0.70, 'export async function post(body: Body) {}'),
		] });

		expect(pathsOf(await search('send message'))).toEqual(['src/send.test.ts', 'src/post.ts']);
	});

	test('a file the query names stays above a hit that holds all its words', async () => {
		state.gitFiles = ['docs/notes.md', 'src/queue/worker.ts'].join('\0') + '\0';
		mockQdrant.query.mockResolvedValue({ points: [
			point('docs/notes.md', 0.9, 'worker.ts drains the pending queue'),
			point('src/queue/worker.ts', 0.55, 'export function run() {}'),
		] });

		const body = await search('worker.ts pending queue');

		expect(pathsOf(body)[0]).toBe('src/queue/worker.ts');
		expect(body.results[1].score).toBeLessThan(1);
	});
});
