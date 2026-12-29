/**
 * #5825 — codebase_search resolves a checkout that owns no collection through its
 * GIT ancestors: a linked worktree has the main worktree of the same repository, a
 * submodule has the superproject that lists it (whose ws-writer population already
 * carries its files).
 *
 * Contracts guarded here:
 *  1. the ancestor's ladder is served, with the workspace redirect stated;
 *  2. the results' file_path are relative to the REQUESTED workspace (the ancestor's
 *     path prefix stripped), and the rest of the ancestor's checkout is set aside;
 *  3. the caller's directory_prefix composes with the ancestor's own prefix;
 *  4. the requested root's own content-match still wins when the ancestors' ladders
 *     miss (the ancestor's ladder is tried first, the content-match after);
 *  5. the ancestor's CONTENT-MATCH serves when the requested root's own sweep misses;
 *  6. nothing resolves → the honest diagnostic names the ancestors it tried;
 *  7. the resolution is cached per requested workspace, redirect included.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';

const { mockGetQdrantClient, mockQdrant, mockEmbeddingCreate, mockExistsSync, mockReaddirSync, mockReadFileSync, mockStatSync, mockListGitAncestors } = vi.hoisted(() => ({
	mockGetQdrantClient: vi.fn(),
	mockQdrant: { getCollection: vi.fn(), query: vi.fn(), getCollections: vi.fn(), scroll: vi.fn(), facet: vi.fn() },
	mockEmbeddingCreate: vi.fn(),
	mockExistsSync: vi.fn(() => true),
	mockReaddirSync: vi.fn(() => []),
	mockReadFileSync: vi.fn(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); }),
	mockStatSync: vi.fn(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); }),
	mockListGitAncestors: vi.fn(async () => []),
}));

vi.mock('fs', async (importOriginal) => {
	const actual = await importOriginal<typeof import('fs')>();
	return { ...actual, existsSync: mockExistsSync, readdirSync: mockReaddirSync, readFileSync: mockReadFileSync, statSync: mockStatSync };
});

vi.mock('../../../services/qdrant.js', () => ({ getQdrantClient: mockGetQdrantClient }));
vi.mock('openai', () => ({ default: vi.fn(() => ({ embeddings: { create: mockEmbeddingCreate } })) }));
vi.mock('../../../services/code-index/git-ancestry.js', () => ({ listGitAncestors: mockListGitAncestors }));

import {
	getWorkspaceCollectionName,
	getWorkspaceCollectionVariants,
	handleCodebaseSearch,
	resetCodebaseEmbeddingBreaker,
	_resetContentMatchCacheForTests,
} from '../search-codebase.tool.js';

const REQUESTED = 'D:/Dev/wt-5341-descriptions-lot4';      // a worktree of mcps/internal
const ANCESTOR = 'D:/Dev/roo-extensions/mcps/internal';      // the submodule's main checkout
const SUPER = 'D:/Dev/roo-extensions';                       // the superproject

const ancestorChain = [
	{ root: ANCESTOR.replace(/\\/g, '/'), relation: 'worktree' as const, pathPrefix: '', via: [`worktree of ${ANCESTOR}`] },
	{ root: SUPER.replace(/\\/g, '/'), relation: 'submodule' as const, pathPrefix: 'mcps/internal', via: [`worktree of ${ANCESTOR}`, `submodule of ${SUPER}`] },
];

/** The variant names of a path — the ladder probes them all. */
const variantsOf = (path: string) => new Set(getWorkspaceCollectionVariants(path));

/** getCollection: only the ancestor's variants exist; every other spelling is absent. */
function onlyAncestorHasCollections(ancestorPath: string) {
	const ancestorVariants = variantsOf(ancestorPath);
	mockQdrant.getCollection.mockImplementation(async (name: string) => {
		if (ancestorVariants.has(name)) return { points_count: 5000, status: 'green' };
		throw new Error('not found');
	});
}

/** scroll: the writer sentinel (a filter with has_id) reads EMPTY; a signature scroll returns the dirs. */
function scrollWithSignature(dirs: string[]) {
	mockQdrant.scroll.mockImplementation(async (_name: string, opts: any) => {
		if (opts?.filter?.must?.some((c: any) => c.has_id)) return { points: [] };
		return { points: dirs.map(d => ({ payload: { pathSegments: { '0': d } } })) };
	});
}

describe('#5825 — codebase_search through a git ancestor', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		_resetContentMatchCacheForTests();
		mockGetQdrantClient.mockReturnValue(mockQdrant);
		mockExistsSync.mockReturnValue(true);
		mockReaddirSync.mockReturnValue([]);
		mockEmbeddingCreate.mockResolvedValue({ data: [{ embedding: [0.1, 0.2, 0.3] }] });
		mockListGitAncestors.mockResolvedValue([]);
	});

	test('1. the ancestor\'s collection is served, with the redirect stated and the paths made relative', async () => {
		mockListGitAncestors.mockResolvedValue([ancestorChain[1]]);
		onlyAncestorHasCollections(SUPER);
		scrollWithSignature(['mcps']);
		mockQdrant.query.mockResolvedValue({
			points: [
				{ score: 0.8, payload: { filePath: 'mcps/internal/servers/roo-state-manager/src/x.ts', codeChunk: 'export const x = 1', startLine: 1, endLine: 2 } },
				{ score: 0.7, payload: { filePath: 'docs/other.md', codeChunk: 'other', startLine: 1, endLine: 2 } },
			],
		});

		const result = await handleCodebaseSearch({ query: 'x', workspace: REQUESTED });
		const parsed = JSON.parse(result.content[0].text);
		expect(parsed.status).toBe('success');
		expect(parsed.collection_resolved_by).toBe('git-ancestor');
		expect(parsed.collection).toBe(getWorkspaceCollectionName(SUPER));
		expect(parsed.workspace).toBe(REQUESTED);
		expect(parsed.workspace_redirect.requested_workspace).toBe(REQUESTED);
		expect(parsed.workspace_redirect.served_workspace).toBe(SUPER.replace(/\\/g, '/'));
		expect(parsed.workspace_redirect.relation).toBe('submodule');
		expect(parsed.workspace_redirect.served_by).toBe('hash');
		expect(parsed.workspace_redirect.path_prefix).toBe('mcps/internal');
		expect(parsed.workspace_redirect.note).toContain('relative to the REQUESTED workspace');
		// #2: the paths are relative to the REQUESTED workspace; the rest of the
		// ancestor's checkout is set aside and counted.
		expect(parsed.results[0].file_path).toBe('servers/roo-state-manager/src/x.ts');
		expect(parsed.ancestor_outside_filtered).toBe(1);
		expect(parsed.results.some((r: any) => r.file_path === 'docs/other.md')).toBe(false);
	});

	test('2. the requested root\'s own content-match still wins when the ancestors\' ladders miss', async () => {
		mockListGitAncestors.mockResolvedValue(ancestorChain);
		// No ancestor has a collection: every spelling is absent.
		mockQdrant.getCollection.mockImplementation(async (name: string) => {
			if (name === 'ws-contentmatched') return { points_count: 9000, status: 'green' };
			throw new Error('not found');
		});
		mockQdrant.getCollections.mockResolvedValue({ collections: [{ name: 'ws-contentmatched' }] });
		mockReaddirSync.mockReturnValue([
			{ name: 'mcps', isDirectory: () => true },
			{ name: 'docs', isDirectory: () => true },
			{ name: 'roo-code', isDirectory: () => true },
		]);
		scrollWithSignature(['mcps', 'docs', 'roo-code']);
		mockQdrant.query.mockResolvedValue({
			points: [{ score: 0.8, payload: { filePath: 'mcps/internal/foo.ts', codeChunk: 'export const foo = 1', startLine: 1, endLine: 2 } }],
		});

		const result = await handleCodebaseSearch({ query: 'foo', workspace: REQUESTED });
		const parsed = JSON.parse(result.content[0].text);
		expect(parsed.collection_resolved_by).toBe('content-match');
		expect(parsed.workspace_redirect).toBeUndefined();
		expect(parsed.results[0].file_path).toBe('mcps/internal/foo.ts');
	});

	test('3. the ancestor\'s CONTENT-MATCH serves when the requested root\'s own sweep misses', async () => {
		mockListGitAncestors.mockResolvedValue(ancestorChain);
		// The content-match sweep is the only resolver: the root's dirs are generic
		// (no discriminant), the ancestor's are the repository's.
		mockReaddirSync.mockImplementation((dir: string) => (
			dir === SUPER
				? [{ name: 'mcps', isDirectory: () => true }, { name: 'docs', isDirectory: () => true }, { name: 'scripts', isDirectory: () => true }]
				: [{ name: 'src', isDirectory: () => true }, { name: 'tests', isDirectory: () => true }]
		));
		mockQdrant.getCollection.mockImplementation(async (name: string) => {
			if (name === 'ws-contentmatched') return { points_count: 9000, status: 'green' };
			throw new Error('not found');
		});
		mockQdrant.getCollections.mockResolvedValue({ collections: [{ name: 'ws-contentmatched' }] });
		mockQdrant.scroll.mockImplementation(async (_name: string, opts: any) => {
			if (opts?.filter?.must?.some((c: any) => c.has_id)) return { points: [] };
			return { points: [{ payload: { pathSegments: { '0': 'mcps' } } }, { payload: { pathSegments: { '0': 'docs' } } }, { payload: { pathSegments: { '0': 'scripts' } } }] };
		});
		mockQdrant.query.mockResolvedValue({
			points: [{ score: 0.8, payload: { filePath: 'mcps/internal/foo.ts', codeChunk: 'export const foo = 1', startLine: 1, endLine: 2 } }],
		});

		const result = await handleCodebaseSearch({ query: 'foo', workspace: REQUESTED });
		const parsed = JSON.parse(result.content[0].text);
		expect(parsed.collection_resolved_by).toBe('git-ancestor');
		expect(parsed.workspace_redirect.served_workspace).toBe(SUPER.replace(/\\/g, '/'));
		expect(parsed.workspace_redirect.served_by).toBe('content-match');
		expect(parsed.workspace_redirect.path_prefix).toBe('mcps/internal');
		expect(parsed.results[0].file_path).toBe('foo.ts');
	});

	test('4. the caller\'s directory_prefix composes with the ancestor\'s own prefix', async () => {
		mockListGitAncestors.mockResolvedValue([ancestorChain[1]]);
		onlyAncestorHasCollections(SUPER);
		scrollWithSignature(['mcps']);
		mockQdrant.query.mockResolvedValue({
			points: [
				{ score: 0.8, payload: { filePath: 'mcps/internal/servers/keep.ts', codeChunk: 'keep', startLine: 1, endLine: 2 } },
				{ score: 0.7, payload: { filePath: 'mcps/internal/docs/drop.md', codeChunk: 'drop', startLine: 1, endLine: 2 } },
				{ score: 0.6, payload: { filePath: 'docs/elsewhere.md', codeChunk: 'else', startLine: 1, endLine: 2 } },
			],
		});

		const result = await handleCodebaseSearch({ query: 'x', workspace: REQUESTED, directory_prefix: 'servers' });
		const parsed = JSON.parse(result.content[0].text);
		expect(parsed.collection_resolved_by).toBe('git-ancestor');
		// The ancestor's prefix (mcps/internal) restricts the corpus; the caller's
		// prefix (servers) filters inside it; the reported path keeps the caller's
		// scope and drops the ancestor's.
		expect(parsed.results.map((r: any) => r.file_path)).toEqual(['servers/keep.ts']);
		expect(parsed.directory_prefix_filter.prefix).toBe('servers');
		expect(parsed.ancestor_outside_filtered).toBe(1);
	});

	test('5. nothing resolves → the diagnostic names the ancestors it tried', async () => {
		mockListGitAncestors.mockResolvedValue(ancestorChain);
		mockQdrant.getCollection.mockImplementation(async () => { throw new Error('not found'); });
		mockQdrant.getCollections.mockResolvedValue({ collections: [{ name: 'ws-someone' }] });
		scrollWithSignature(['src']);

		const result = await handleCodebaseSearch({ query: 'x', workspace: REQUESTED });
		const parsed = JSON.parse(result.content[0].text);
		expect(parsed.status).toBe('collection_not_found');
		expect(parsed.git_ancestors_tried.map((a: any) => a.root)).toEqual([
			ANCESTOR.replace(/\\/g, '/'),
			SUPER.replace(/\\/g, '/'),
		]);
		expect(parsed.git_ancestors_tried[1].path_prefix).toBe('mcps/internal');
		expect(parsed.message).toContain('git worktree of');
		expect(parsed.hint).toContain('git_ancestors_tried');
	});

	test('6. the resolution is cached per requested workspace, redirect included', async () => {
		mockListGitAncestors.mockResolvedValue(ancestorChain);
		onlyAncestorHasCollections(ANCESTOR);
		scrollWithSignature(['servers']);
		mockQdrant.query.mockResolvedValue({
			points: [{ score: 0.8, payload: { filePath: 'servers/x.ts', codeChunk: 'export const x = 1', startLine: 1, endLine: 2 } }],
		});

		const first = JSON.parse((await handleCodebaseSearch({ query: 'x', workspace: REQUESTED })).content[0].text);
		expect(first.collection_resolved_by).toBe('git-ancestor');
		// The second call must NOT re-run the ancestry (cached), yet still redirect.
		mockListGitAncestors.mockResolvedValue([]);
		const second = JSON.parse((await handleCodebaseSearch({ query: 'x', workspace: REQUESTED })).content[0].text);
		expect(second.collection_resolved_by).toBe('git-ancestor');
		expect(second.workspace_redirect.served_workspace).toBe(ANCESTOR.replace(/\\/g, '/'));
		expect(second.workspace).toBe(REQUESTED);
	});

	test('7. without any git ancestor the behaviour is unchanged (no redirect, no ancestor noise)', async () => {
		mockListGitAncestors.mockResolvedValue([]);
		onlyAncestorHasCollections(REQUESTED);
		scrollWithSignature(['src']);
		mockQdrant.query.mockResolvedValue({
			points: [{ score: 0.8, payload: { filePath: 'src/x.ts', codeChunk: 'export const x = 1', startLine: 1, endLine: 2 } }],
		});

		const parsed = JSON.parse((await handleCodebaseSearch({ query: 'x', workspace: REQUESTED })).content[0].text);
		expect(parsed.collection_resolved_by).toBe('hash');
		expect(parsed.workspace_redirect).toBeUndefined();
		expect(parsed.results[0].file_path).toBe('src/x.ts');
		expect(getWorkspaceCollectionName(REQUESTED)).toMatch(/^ws-[a-f0-9]{16}$/);
	});

	test('8. the text fallback states the redirect under the same two fields as the semantic path', async () => {
		mockListGitAncestors.mockResolvedValue([ancestorChain[1]]);
		onlyAncestorHasCollections(SUPER);
		mockEmbeddingCreate.mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:1'));
		mockQdrant.scroll.mockImplementation(async (_name: string, opts: any) => {
			if (opts?.filter?.must?.some((c: any) => c.has_id)) return { points: [] };
			return {
				points: [
					{ id: 1, payload: { filePath: 'mcps/internal/src/needle.ts', codeChunk: 'export const needle = 1', startLine: 1, endLine: 1 } },
					{ id: 2, payload: { filePath: 'docs/needle.md', codeChunk: 'a needle elsewhere', startLine: 1, endLine: 1 } },
				],
			};
		});
		try {
			const parsed = JSON.parse((await handleCodebaseSearch({ query: 'needle', workspace: REQUESTED })).content[0].text);
			expect(parsed.fallback_used).toBe(true);
			expect(parsed.collection_resolved_by).toBe('git-ancestor');
			expect(parsed.workspace_redirect.served_workspace).toBe(SUPER);
			expect(parsed.workspace_redirect.path_prefix).toBe('mcps/internal');
			// the redirect is one block, never spread at the root of the answer
			expect(parsed.served_workspace).toBeUndefined();
			expect(parsed.results.map((r: any) => r.file_path)).toEqual(['src/needle.ts']);
		} finally {
			resetCodebaseEmbeddingBreaker();
		}
	});
});
