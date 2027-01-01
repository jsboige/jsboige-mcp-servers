/**
 * live-twin.test.ts — roo-extensions#6074: a search whose path hashes to a collection
 * no writer refreshes serves the live collection of the same repository.
 *
 * Measured case (po-2024, 2027-01-01): `D:/Dev/CoursIA-2` and `D:/Dev/CoursIA-3` hash
 * to two writer-less collections of 880 945 and 672 022 points, while the collection
 * refreshed every day for the same repository sits beside them under another seat's
 * path spelling.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, readdirSync } from 'fs';

const { mockGetQdrantClient, mockQdrant, mockEmbeddingCreate, mockListGitAncestors } = vi.hoisted(() => ({
	mockGetQdrantClient: vi.fn(),
	mockQdrant: {
		getCollection: vi.fn(),
		getCollections: vi.fn(),
		query: vi.fn(),
		scroll: vi.fn(),
		retrieve: vi.fn(),
	},
	mockEmbeddingCreate: vi.fn(),
	mockListGitAncestors: vi.fn(),
}));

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

vi.mock('../../../services/code-index/git-ancestry.js', () => ({ listGitAncestors: mockListGitAncestors }));
vi.mock('../../../services/qdrant.js', () => ({ getQdrantClient: mockGetQdrantClient }));
vi.mock('openai', () => ({ default: vi.fn(() => ({ embeddings: { create: mockEmbeddingCreate } })) }));

import { findLiveTwin } from '../../../services/code-index/live-twin.js';
import {
	handleCodebaseSearch,
	getWorkspaceCollectionName,
	_resetContentMatchCacheForTests,
} from '../search-codebase.tool.js';

const WORKSPACE = 'D:/Dev/courses-2';
const FROZEN = getWorkspaceCollectionName(WORKSPACE);
const LIVE = 'ws-1111111111111111';
const OTHER = 'ws-2222222222222222';
const HOUR = 3_600_000;
const TOP_DIRS = ['notebooks', 'lean-proofs', 'teaching'];
const claim = (hours: number) => ({ writer: 'myia-ai-01:courses', since: new Date(Date.now() - hours * HOUR).toISOString() });

/** Sentinel payload of each collection; absent = read, and holds none. */
let claims: Record<string, { writer: string; since: string }>;
/** Top-level dirs each collection indexed. */
let indexedDirs: Record<string, string[]>;
let collections: string[];

beforeEach(() => {
	vi.clearAllMocks();
	_resetContentMatchCacheForTests();
	process.env.EMBEDDING_API_KEY = 'test-key';
	mockGetQdrantClient.mockReturnValue(mockQdrant);
	mockEmbeddingCreate.mockResolvedValue({ data: [{ embedding: new Array(8).fill(0.1) }] });
	vi.mocked(existsSync).mockReturnValue(true);
	mockListGitAncestors.mockResolvedValue([]);
	vi.mocked(readdirSync).mockReturnValue(TOP_DIRS.map(name => ({ name, isDirectory: () => true })) as any);
	claims = { [LIVE]: claim(3) };
	indexedDirs = { [FROZEN]: TOP_DIRS, [LIVE]: TOP_DIRS, [OTHER]: ['firmware', 'boards', 'kicad'] };
	collections = [FROZEN, LIVE, OTHER];
	mockQdrant.getCollection.mockImplementation(async (name: string) => {
		if (name === FROZEN) return { status: 'green', points_count: 880945 };
		if (name === LIVE) return { status: 'green', points_count: 300000 };
		throw new Error('not found');
	});
	mockQdrant.getCollections.mockImplementation(async () => ({ collections: collections.map(name => ({ name })) }));
	mockQdrant.retrieve.mockImplementation(async (name: string) => (claims[name] ? [{ payload: claims[name] }] : []));
	mockQdrant.scroll.mockImplementation(async (name: string) => ({
		points: (indexedDirs[name] ?? []).map(dir => ({
			payload: { filePath: `${dir}\\a.ts`, pathSegments: { '0': dir, '1': 'a.ts' } },
		})),
	}));
	mockQdrant.query.mockImplementation(async (name: string) => ({
		points: [{ score: 0.7, payload: { filePath: `notebooks/${name}.ts`, codeChunk: 'export function foo() {}', startLine: 1, endLine: 5 } }],
	}));
});

afterEach(() => {
	delete process.env.EMBEDDING_API_KEY;
	delete process.env.WRITER_SIGNAL;
	vi.useRealTimers();
});

const search = async (workspace = WORKSPACE) =>
	JSON.parse((await handleCodebaseSearch({ query: 'foo function', workspace })).content[0].text as string);

/** A frozen index is served as before, and says so. */
function expectFrozen(parsed: any) {
	expect(parsed.status).toBe('success');
	expect(parsed.collection).toBe(FROZEN);
	expect(parsed.collection_resolved_by).toBe('hash');
	expect(parsed.collection_writer).toEqual({ status: 'writer-less' });
	expect(parsed.corpus_frozen).toBe(true);
	expect(parsed.writer_warning).toContain('WRITER-LESS');
}

describe('codebase_search — a frozen hash match is left for the live collection (#6074)', () => {
	it('serves the live twin, names its writer and the collection it left', async () => {
		const parsed = await search();
		expect(parsed.status).toBe('success');
		expect(parsed.collection).toBe(LIVE);
		expect(parsed.results[0].file_path).toBe(`notebooks/${LIVE}.ts`);
		expect(parsed.collection_resolved_by).toBe('content-match');
		expect(parsed.content_match.left_frozen_collection).toBe(FROZEN);
		expect(parsed.content_match.liveness_ratio).toBe(1);
		expect(parsed.collection_writer).toEqual({ status: 'claimed', ...claims[LIVE] });
		expect(parsed.corpus_frozen).toBeUndefined();
		expect(parsed.writer_warning).toBeUndefined();
	});

	it('a claimed hash match never looks for a twin', async () => {
		claims[FROZEN] = claim(1);
		const parsed = await search();
		expect(parsed.collection).toBe(FROZEN);
		expect(parsed.collection_resolved_by).toBe('hash');
		expect(parsed.corpus_frozen).toBeUndefined();
		expect(mockQdrant.getCollections).not.toHaveBeenCalled();
	});

	it('an unread sentinel on the hash match is not a frozen verdict', async () => {
		mockQdrant.retrieve.mockImplementation(async (name: string) => {
			if (name === FROZEN) throw new Error('fetch failed');
			return [{ payload: claims[LIVE] }];
		});
		const parsed = await search();
		expect(parsed.collection).toBe(FROZEN);
		expect(parsed.corpus_frozen).toBeUndefined();
	});

	it.each([
		['no collection of the repository is claimed', () => { claims = {}; }],
		['the claim is older than 48 h', () => { claims[LIVE] = claim(49); }],
		['the claim carries no readable date', () => { claims[LIVE] = { writer: 'myia-ai-01:courses', since: 'x' }; }],
		['the only claimed collection is another repository', () => { claims = { [OTHER]: claim(1) }; }],
		['the folder names match but not the files', () => {
			vi.mocked(existsSync).mockImplementation((p: any) => !/teaching|lean-proofs/.test(String(p)));
		}],
		['the collections cannot be listed', () => { mockQdrant.getCollections.mockRejectedValue(new Error('fetch failed')); }],
	])('keeps the frozen collection, and says so, when %s', async (_why, arrange) => {
		arrange();
		expectFrozen(await search());
	});

	it('WRITER_SIGNAL=0 keeps the previous behaviour', async () => {
		process.env.WRITER_SIGNAL = '0';
		const parsed = await search();
		expect(parsed.collection).toBe(FROZEN);
		expect(parsed.corpus_frozen).toBeUndefined();
		expect(mockQdrant.getCollections).not.toHaveBeenCalled();
	});

	it('the twin is looked up once per checkout, its sentinel read at every search', async () => {
		await search();
		claims[LIVE] = { ...claims[LIVE], writer: 'myia-po-2026:courses' };
		const parsed = await search();
		expect(parsed.collection).toBe(LIVE);
		expect(parsed.content_match.cached).toBe(true);
		expect(parsed.collection_writer.writer).toBe('myia-po-2026:courses');
		expect(mockQdrant.getCollections).toHaveBeenCalledTimes(1);
	});

	it('a remembered twin whose sentinel cannot be read is still served, writer undecidable', async () => {
		await search();
		mockQdrant.retrieve.mockImplementation(async (name: string) => {
			if (name === LIVE) throw new Error('fetch failed');
			return [];
		});
		const parsed = await search();
		expect(parsed.collection).toBe(LIVE);
		expect(parsed.collection_writer).toEqual({ status: 'undecidable' });
	});

	it('a remembered twin that lost its writer is looked up again', async () => {
		await search();
		claims = {};
		expectFrozen(await search());
		expect(mockQdrant.getCollections).toHaveBeenCalledTimes(2);
	});

	it('a complete miss is remembered, an incomplete one is not', async () => {
		claims = {};
		await search();
		await search();
		expect(mockQdrant.getCollections).toHaveBeenCalledTimes(1);

		_resetContentMatchCacheForTests();
		mockQdrant.getCollections.mockClear();
		mockQdrant.retrieve.mockImplementation(async (name: string) => {
			if (name === LIVE) throw new Error('fetch failed');
			return [];
		});
		await search();
		await search();
		expect(mockQdrant.getCollections).toHaveBeenCalledTimes(2);
	});

	it('a remembered twin that disappeared is dropped', async () => {
		await search();
		mockQdrant.query.mockRejectedValueOnce(Object.assign(new Error(`Collection ${LIVE} not found`), { status: 404 }));
		await search();
		mockQdrant.getCollections.mockClear();
		await search();
		expect(mockQdrant.getCollections).toHaveBeenCalledTimes(1);
	});

	it('the frozen spellings it leaves are not reported as variants of what it serves', async () => {
		const otherSpelling = getWorkspaceCollectionName('d:\\dev\\courses-2');
		expect(otherSpelling).not.toBe(FROZEN);
		const points: Record<string, number> = { [FROZEN]: 880945, [otherSpelling]: 5000, [LIVE]: 300000 };
		mockQdrant.getCollection.mockImplementation(async (name: string) => {
			if (points[name]) return { status: 'green', points_count: points[name] };
			throw new Error('not found');
		});
		claims = {};
		expect((await search()).collection_variants).toHaveLength(2);

		_resetContentMatchCacheForTests();
		claims = { [LIVE]: claim(3) };
		mockListGitAncestors.mockResolvedValue([{ root: WORKSPACE, relation: 'worktree', pathPrefix: '', via: [WORKSPACE] }]);
		for (const workspace of [WORKSPACE, 'D:/Dev/wt-of-courses']) {
			const parsed = await search(workspace);
			expect(parsed.collection).toBe(LIVE);
			expect(parsed.collection_variants).toBeUndefined();
			expect(parsed.variant_selection).toBeUndefined();
		}
	});

	it('a worktree of a frozen checkout reaches the live collection too', async () => {
		const worktree = 'D:/Dev/courses-2/.claude/worktrees/wt-x';
		mockListGitAncestors.mockResolvedValue([{ root: WORKSPACE, relation: 'worktree', pathPrefix: '', via: [WORKSPACE] }]);
		const first = await search(worktree);
		expect(first.collection).toBe(LIVE);
		expect(first.collection_resolved_by).toBe('git-ancestor');
		expect(first.workspace_redirect.served_by).toBe('content-match');
		expect(first.content_match.left_frozen_collection).toBe(FROZEN);
		expect(first.collection_writer).toEqual({ status: 'claimed', ...claims[LIVE] });
		const second = await search(worktree);
		expect(second.collection).toBe(LIVE);
		expect(second.collection_writer.status).toBe('claimed');
	});
});

describe('findLiveTwin — bounded, never throws', () => {
	const list = async () => collections;

	it('gives up on the budget and reports an incomplete lookup', async () => {
		mockQdrant.retrieve.mockImplementation(() => new Promise(() => { /* cold */ }));
		await expect(findLiveTwin(mockQdrant, WORKSPACE, FROZEN, list, 48 * HOUR, 20))
			.resolves.toEqual({ match: null, complete: false });
	}, 1000); // below the 1 500 ms bound of one sentinel probe: only the budget can end it

	it('a folder with no readable top-level dirs has no twin', async () => {
		vi.mocked(readdirSync).mockReturnValue([] as any);
		await expect(findLiveTwin(mockQdrant, WORKSPACE, FROZEN, list, 48 * HOUR))
			.resolves.toMatchObject({ match: null });
	});

	it('never probes the collection it is asked to leave', async () => {
		await findLiveTwin(mockQdrant, WORKSPACE, FROZEN, list, 48 * HOUR);
		expect(mockQdrant.retrieve.mock.calls.map(c => c[0])).not.toContain(FROZEN);
	});
});
