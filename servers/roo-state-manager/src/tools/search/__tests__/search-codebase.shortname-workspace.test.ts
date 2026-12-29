/**
 * #5875 (1) — a workspace short name is refused at once.
 *
 * Measured on 27/12 (web1 + ai-01, rebuilt host): `codebase_search` with
 * workspace: "roo-extensions" hashed the short name into a ws-* name that never
 * existed (1 variant), had no on-disk signature to content-match (null), found
 * no git ancestor, and answered collection_not_found with a re-index hint —
 * sending the reader to re-index a workspace that is already indexed.
 *
 * Pinned here:
 *   1. the absolute-path predicate (POSIX, Windows drive, UNC; short name and
 *      relative path are refused),
 *   2. a short name is refused before any Qdrant call, and the reply says
 *      workspace_not_absolute + pass the absolute path,
 *   3. a known local root sharing the short name's last segment is offered,
 *   4. an absolute path still reaches the resolution pipeline.
 *
 * @module tools/search/__tests__/search-codebase.shortname-workspace
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockGetQdrantClient, mockQdrant, mockEmbeddingCreate } = vi.hoisted(() => ({
	mockGetQdrantClient: vi.fn(),
	mockQdrant: { getCollection: vi.fn(), query: vi.fn(), getCollections: vi.fn(), scroll: vi.fn() },
	mockEmbeddingCreate: vi.fn(),
}));

vi.mock('../../../services/qdrant.js', () => ({
	getQdrantClient: mockGetQdrantClient,
}));

vi.mock('openai', () => ({
	default: vi.fn(() => ({
		embeddings: { create: mockEmbeddingCreate },
	})),
}));

import {
	handleCodebaseSearch,
	isAbsoluteWorkspacePath,
	resetCodebaseEmbeddingBreaker,
	resetCodebaseEmbeddingClient,
	clearCoverageCache,
} from '../search-codebase.tool.js';
import { resetWorkspaceResolver, setServerReference } from '../../../utils/workspace-resolver.js';

function parse(result: any): any {
	return JSON.parse(result.content[0].text);
}

describe('#5875 (1) — isAbsoluteWorkspacePath', () => {
	test('absolute forms pass on every platform; short name and relative path fail', () => {
		for (const ok of ['/ws', '/ws/proj', 'D:/Dev/roo-extensions', 'D:\\Dev\\roo-extensions', '\\\\server\\share', '  C:/dev/roo-extensions  ']) {
			expect(isAbsoluteWorkspacePath(ok), ok).toBe(true);
		}
		for (const ko of ['roo-extensions', './roo-extensions', 'Dev/roo-extensions', '', '   ']) {
			expect(isAbsoluteWorkspacePath(ko), ko).toBe(false);
		}
	});
});

describe('#5875 (1) — handleCodebaseSearch refuses a non-absolute workspace at once', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		resetWorkspaceResolver();
		delete process.env.WORKSPACE_PATH;
		mockGetQdrantClient.mockReturnValue(mockQdrant);
		resetCodebaseEmbeddingBreaker();
		resetCodebaseEmbeddingClient();
		clearCoverageCache();
		process.env.EMBEDDING_API_KEY = 'test-key';
	});

	afterEach(() => {
		delete process.env.EMBEDDING_API_KEY;
		delete process.env.WORKSPACE_PATH;
		resetWorkspaceResolver();
	});

	test('the short name "roo-extensions" → workspace_not_absolute, no Qdrant call, "pass the absolute path"', async () => {
		const result = await handleCodebaseSearch({ query: 'workspace resolution', workspace: 'roo-extensions' });
		expect(result.isError).toBe(true);
		const body = parse(result);
		expect(body.status).toBe('workspace_not_absolute');
		expect(body.message).toContain('not an absolute path');
		expect(body.hint).toContain('absolute path');
		expect(body.hint).not.toContain('re-index');
		expect(mockGetQdrantClient).not.toHaveBeenCalled();
	});

	test('a relative path is refused the same way', async () => {
		const result = await handleCodebaseSearch({ query: 'x', workspace: './project' });
		expect(result.isError).toBe(true);
		expect(parse(result).status).toBe('workspace_not_absolute');
	});

	test('a known local root sharing the short name is offered', async () => {
		setServerReference({
			listRoots: vi.fn().mockResolvedValue({ roots: [{ uri: 'file:///D:/Dev/roo-extensions' }] }),
		} as any);
		const result = await handleCodebaseSearch({ query: 'x', workspace: 'roo-extensions' });
		const body = parse(result);
		expect(body.known_matching_roots).toEqual(['D:/Dev/roo-extensions']);
		expect(body.hint).toContain('D:/Dev/roo-extensions');
	});

	test('WORKSPACE_PATH is suggested when its last segment matches', async () => {
		process.env.WORKSPACE_PATH = 'C:/Users/x/roo-extensions';
		const result = await handleCodebaseSearch({ query: 'x', workspace: 'roo-extensions' });
		expect(parse(result).known_matching_roots).toEqual(['C:/Users/x/roo-extensions']);
	});

	test('an absolute path still reaches the resolution pipeline (no false refusal)', async () => {
		mockQdrant.getCollection.mockRejectedValue(new Error('not found'));
		mockQdrant.getCollections.mockResolvedValue({ collections: [] });
		const result = await handleCodebaseSearch({ query: 'x', workspace: '/ws/somewhere' });
		expect(result.isError).toBe(false);
		expect(parse(result).status).not.toBe('workspace_not_absolute');
	});
});
