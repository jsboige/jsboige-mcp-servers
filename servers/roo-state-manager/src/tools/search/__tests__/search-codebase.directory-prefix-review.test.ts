/**
 * #5824 review (ai-01, 30/12) — two defects of ms#2557, both seen through an
 * ancestor redirect (#5825) where the caller passes NO directory_prefix and the
 * served subtree is named by the ancestor's own path prefix (`mcps/internal`):
 *
 *  1. when that served subtree holds no file of the ancestor's listing, the
 *     no-file answer printed `directory_prefix 'undefined'` (the caller's
 *     `directory_prefix` is undefined) — it now names the served prefix;
 *  2. the text fallback's `directory_prefix_filter` block had the same hole —
 *     its prefix and warning now name the effective prefix too.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { join } from 'path';

const { mockGetQdrantClient, mockQdrant, mockEmbeddingCreate, mockExistsSync, mockReaddirSync, mockReadFileSync, mockStatSync, mockListGitAncestors, mockExecFile } = vi.hoisted(() => ({
	mockGetQdrantClient: vi.fn(),
	mockQdrant: { getCollection: vi.fn(), query: vi.fn(), getCollections: vi.fn(), scroll: vi.fn(), facet: vi.fn() },
	mockEmbeddingCreate: vi.fn(),
	mockExistsSync: vi.fn(() => true),
	mockReaddirSync: vi.fn(() => []),
	mockReadFileSync: vi.fn(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); }),
	mockStatSync: vi.fn(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); }),
	mockListGitAncestors: vi.fn(async () => []),
	mockExecFile: vi.fn(),
}));

vi.mock('child_process', async (importOriginal) => {
	const actual = await importOriginal<typeof import('child_process')>();
	return { ...actual, execFile: mockExecFile };
});

vi.mock('fs', async (importOriginal) => {
	const actual = await importOriginal<typeof import('fs')>();
	return { ...actual, existsSync: mockExistsSync, readdirSync: mockReaddirSync, readFileSync: mockReadFileSync, statSync: mockStatSync };
});

vi.mock('../../../services/qdrant.js', () => ({ getQdrantClient: mockGetQdrantClient }));
vi.mock('openai', () => ({ default: vi.fn(() => ({ embeddings: { create: mockEmbeddingCreate } })) }));
vi.mock('../../../services/code-index/git-ancestry.js', () => ({ listGitAncestors: mockListGitAncestors }));

import {
	getWorkspaceCollectionVariants,
	handleCodebaseSearch,
	resetCodebaseEmbeddingBreaker,
	resetCodebaseEmbeddingClient,
	clearCoverageCache,
	_resetContentMatchCacheForTests,
} from '../search-codebase.tool.js';

const REQUESTED = 'D:/Dev/wt-5824-review';
const SUPER = 'D:/Dev/super-5824-review';
const SUB = join(SUPER, 'mcps/internal');

const ancestorChain = [
	{ root: SUPER, relation: 'submodule' as const, pathPrefix: 'mcps/internal', via: [`submodule of ${SUPER}`] },
];

/** getCollection: only the ancestor's variants exist. */
function onlyAncestorHasCollections(ancestorPath: string) {
	const ancestorVariants = new Set(getWorkspaceCollectionVariants(ancestorPath));
	mockQdrant.getCollection.mockImplementation(async (name: string) => {
		if (ancestorVariants.has(name)) return { points_count: 5000, status: 'green' };
		throw new Error('not found');
	});
}

/** git ls-files for the ancestor root and its populated submodule; anything else fails. */
const gitListing = (repos: Record<string, { tracked: string[]; untracked?: string[] }>) =>
	(_cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout?: string) => void) => {
		const repo = repos[args[1]];
		if (!repo || !args.includes('ls-files')) {
			cb(Object.assign(new Error(`unexpected git call: ${args.join(' ')}`), { code: 128 }));
			return;
		}
		if (args.includes('--others')) cb(null, (repo.untracked ?? []).join('\0'));
		else cb(null, repo.tracked.join('\0') + (repo.tracked.length ? '\0' : ''));
	};

describe('#5824 review — prefix named when the ancestor serves and no caller prefix exists', () => {
	let prevEmbeddingKey: string | undefined;

	beforeEach(() => {
		vi.clearAllMocks();
		_resetContentMatchCacheForTests();
		mockGetQdrantClient.mockReturnValue(mockQdrant);
		mockExistsSync.mockImplementation(() => true);
		mockReaddirSync.mockImplementation(() => []);
		mockReadFileSync.mockImplementation(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); });
		mockStatSync.mockImplementation(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); });
		mockEmbeddingCreate.mockReset();
		mockEmbeddingCreate.mockResolvedValue({ data: [{ embedding: [0.1, 0.2, 0.3] }] });
		mockListGitAncestors.mockReset();
		mockListGitAncestors.mockResolvedValue([]);
		mockQdrant.getCollection.mockReset();
		mockQdrant.query.mockReset();
		mockQdrant.scroll.mockReset();
		mockQdrant.getCollections.mockReset();
		mockQdrant.facet.mockReset();
		mockExecFile.mockReset();
		clearCoverageCache();
		prevEmbeddingKey = process.env.EMBEDDING_API_KEY;
		process.env.EMBEDDING_API_KEY = 'test-key';
		resetCodebaseEmbeddingBreaker();
		resetCodebaseEmbeddingClient();
	});

	afterEach(() => {
		if (prevEmbeddingKey === undefined) delete process.env.EMBEDDING_API_KEY;
		else process.env.EMBEDDING_API_KEY = prevEmbeddingKey;
		resetCodebaseEmbeddingBreaker();
		clearCoverageCache();
	});

	test('an empty served subtree answers no file naming the served prefix, never undefined', async () => {
		mockListGitAncestors.mockResolvedValue(ancestorChain);
		onlyAncestorHasCollections(SUPER);
		mockQdrant.scroll.mockImplementation(async (_name: string, opts: any) => {
			if (opts?.filter?.must?.some((c: any) => c.has_id)) return { points: [] };
			return { points: [{ payload: { pathSegments: { '0': 'mcps' } } }] };
		});
		// The parent checkout lists its own files only: the served subtree (the
		// submodule path) holds no file in its listing.
		mockExecFile.mockImplementation(gitListing({
			[SUPER]: { tracked: ['README.md'] },
		}));

		const result = await handleCodebaseSearch({ query: 'x', workspace: REQUESTED });
		const parsed = JSON.parse(result.content[0].text);
		expect(parsed.status, JSON.stringify(parsed).slice(0, 900)).toBe('success');
		expect(parsed.collection_resolved_by).toBe('git-ancestor');
		expect(parsed.search_skipped).toBe('directory_prefix_no_files');
		expect(parsed.directory_prefix_filter.prefix).toBe('mcps/internal');
		expect(parsed.directory_prefix_filter.segments).toEqual(['mcps', 'internal']);
		expect(parsed.directory_prefix_warning).toContain("directory_prefix 'mcps/internal'");
		expect(parsed.directory_prefix_warning).not.toContain('undefined');
		expect(mockQdrant.query).not.toHaveBeenCalled();
		expect(mockEmbeddingCreate).not.toHaveBeenCalled();
	});

	test('the text fallback names the served prefix, never undefined', async () => {
		mockListGitAncestors.mockResolvedValue(ancestorChain);
		onlyAncestorHasCollections(SUPER);
		mockEmbeddingCreate.mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:1'));
		mockExecFile.mockImplementation(gitListing({
			[SUPER]: { tracked: ['README.md', 'mcps/internal'] },
			[SUB]: { tracked: ['src/needle.ts'] },
		}));
		mockQdrant.scroll.mockImplementation(async (_name: string, opts: any) => {
			if (opts?.filter?.must?.some((c: any) => c.has_id)) return { points: [] };
			return {
				points: [
					{ id: 1, payload: { filePath: 'docs/needle.md', codeChunk: 'export const needle = 1', startLine: 1, endLine: 1 } },
				],
			};
		});

		const parsed = JSON.parse((await handleCodebaseSearch({ query: 'needle', workspace: REQUESTED })).content[0].text);
		expect(parsed.fallback_used).toBe(true);
		expect(parsed.directory_prefix_filter.prefix).toBe('mcps/internal');
		expect(parsed.directory_prefix_filter.directory_prefix_warning, JSON.stringify(parsed).slice(0, 1200)).toContain("directory_prefix 'mcps/internal'");
		expect(parsed.directory_prefix_filter.directory_prefix_warning).not.toContain('undefined');
	});
});
