/**
 * #6075 (residual 1, decision ai-01 02/01): a `directory_prefix` that names a folder git
 * ignores answered « holds no file of the workspace … Check the path spelling » while the
 * folder was on the disk, holding files (po-2024: `.tmp/census-po2024`). The no-file answer
 * now reads the folder under the served root, asks git about it, and says which case it is.
 *
 * These tests read a REAL repository on a REAL disk through the whole handler: a mocked
 * `git check-ignore` would prove that the code calls what it says, not that the answer it
 * reads is git's. Only what a no-file answer never needs is mocked (the vector store, the
 * embedding client, the ancestor lookup); a test fails if any of the two is asked for.
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const { mockGetQdrantClient, mockQdrant, mockEmbeddingCreate, mockListGitAncestors } = vi.hoisted(() => ({
	mockGetQdrantClient: vi.fn(),
	mockQdrant: { getCollection: vi.fn(), query: vi.fn(), getCollections: vi.fn(), scroll: vi.fn(), facet: vi.fn() },
	mockEmbeddingCreate: vi.fn(),
	mockListGitAncestors: vi.fn(async () => []),
}));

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

let root: string;
let prevEmbeddingKey: string | undefined;

/** The prefix is lowercased by the reader, as a real call spells it or not. */
const search = (directory_prefix: string) => handleCodebaseSearch({ query: 'census notes', workspace: root, directory_prefix, limit: 5 });
const parse = (result: any) => JSON.parse(result.content[0].text);

beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), 'codebase-ignored-folder-'));
	execFileSync('git', ['-C', root, 'init'], { stdio: 'ignore'});
	writeFileSync(join(root, '.gitignore'), '.tmp/\n*.log\n');
	writeFileSync(join(root, 'README.md'), '# readme\n');
	mkdirSync(join(root, 'docs'), { recursive: true });
	writeFileSync(join(root, 'docs', 'a.md'), '# a\n');
	// the folder of the issue: on the disk, holding a file, ignored as a whole
	mkdirSync(join(root, '.tmp', 'census'), { recursive: true });
	writeFileSync(join(root, '.tmp', 'census', 'notes.md'), 'notes\n');
	// on the disk, not ignored as a folder, no listed file under it
	mkdirSync(join(root, 'empty'), { recursive: true });
	mkdirSync(join(root, 'logs'), { recursive: true });
	writeFileSync(join(root, 'logs', 'app.log'), 'line\n');
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

beforeEach(() => {
	vi.clearAllMocks();
	_resetContentMatchCacheForTests();
	clearCoverageCache();
	mockGetQdrantClient.mockReturnValue(mockQdrant);
	// the workspace's own collection exists: the listing, then, is what decides
	const own = new Set(getWorkspaceCollectionVariants(root));
	mockQdrant.getCollection.mockImplementation(async (name: string) => {
		if (own.has(name)) return { points_count: 5000, status: 'green' };
		throw new Error('not found');
	});
	mockListGitAncestors.mockResolvedValue([]);
	mockEmbeddingCreate.mockReset();
	mockQdrant.query.mockReset();
	mockQdrant.scroll.mockReset();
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

describe('#6075 — a prefix that names no listed file says what the disk and git hold of the folder', () => {
	test('the folder is on the disk and git ignores it: no index can hold it, the answer says Grep or Read', async () => {
		const parsed = parse(await search('.tmp/census'));
		expect(parsed.status, JSON.stringify(parsed).slice(0, 900)).toBe('success');
		expect(parsed.search_skipped).toBe('directory_prefix_no_files');
		expect(parsed.directory_prefix_filter).toMatchObject({
			prefix: '.tmp/census',
			applied: 'none',
			workspace_files_under_prefix: 0,
			folder: { on_disk: true, git_ignored: true, not_indexed: 'git_ignored' },
		});
		expect(parsed.directory_prefix_warning).toMatch(/holds no file of the workspace/);
		expect(parsed.directory_prefix_warning).toContain('The folder exists on disk but git ignores it (a .gitignore rule): no index can hold it — use Grep or Read under that folder.');
		// the spelling was checked against the disk: nothing to correct
		expect(parsed.directory_prefix_warning).not.toMatch(/Check the path spelling|widen the prefix/);
		expect(mockQdrant.query).not.toHaveBeenCalled();
		expect(mockEmbeddingCreate).not.toHaveBeenCalled();
	});

	test('the folder is on the disk, git does not ignore it, and no file is listed under it', async () => {
		const parsed = parse(await search('logs'));
		expect(parsed.search_skipped).toBe('directory_prefix_no_files');
		expect(parsed.directory_prefix_filter.folder).toEqual({ on_disk: true, git_ignored: false, not_indexed: 'no_listed_file' });
		expect(parsed.directory_prefix_warning).toContain('The folder exists on disk and git does not ignore it, but the listing the corpora are built from holds no file under it (an empty folder, or files ignored by their own rule) — no index holds it: use Grep or Read under that folder.');
		// the same answer for a folder that is simply empty
		const empty = parse(await search('empty'));
		expect(empty.search_skipped).toBe('directory_prefix_no_files');
		expect(empty.directory_prefix_filter.folder).toEqual({ on_disk: true, git_ignored: false, not_indexed: 'no_listed_file' });
		expect(empty.directory_prefix_warning).toContain('git does not ignore it');
		expect(mockQdrant.query).not.toHaveBeenCalled();
	});

	test('no folder of that path exists: the answer of before, with the closest folders', async () => {
		const parsed = parse(await search('docz'));
		expect(parsed.search_skipped).toBe('directory_prefix_no_files');
		expect(parsed.directory_prefix_filter).toMatchObject({
			prefix: 'docz',
			closest_directories: ['docs'],
			folder: { on_disk: false, not_indexed: null },
		});
		expect(parsed.directory_prefix_warning).toMatch(new RegExp(
			"^directory_prefix 'docz' holds no file of the workspace .+ — no search was run \\(no embedding, no vector query\\)\\."
			+ ' No folder of that path exists on disk\\. Closest existing folders under the workspace: docs\\. Check the path spelling or widen the prefix\\.$'
		));
		expect(mockQdrant.query).not.toHaveBeenCalled();
	});

	test('the reader lowercases the prefix: the folder is still found on a disk that distinguishes case', async () => {
		mkdirSync(join(root, 'Temp-Census'), { recursive: true });
		writeFileSync(join(root, 'Temp-Census', 'notes.md'), 'notes\n');
		try {
			writeFileSync(join(root, '.gitignore'), '.tmp/\n*.log\nTemp-Census/\n');
			const parsed = parse(await search('TEMP-CENSUS'));
			expect(parsed.search_skipped).toBe('directory_prefix_no_files');
			expect(parsed.directory_prefix_filter.folder).toEqual({ on_disk: true, git_ignored: true, not_indexed: 'git_ignored' });
			// the label is the caller's spelling; the segments are the reader's
			expect(parsed.directory_prefix_filter.prefix).toBe('TEMP-CENSUS');
			expect(parsed.directory_prefix_filter.segments).toEqual(['temp-census']);
		} finally {
			writeFileSync(join(root, '.gitignore'), '.tmp/\n*.log\n');
			rmSync(join(root, 'Temp-Census'), { recursive: true, force: true });
		}
	});
});
