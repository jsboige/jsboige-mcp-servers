/**
 * #5825 — the read-only probe reports a collection reached through a git ancestor
 * under its own `resolved_by`, so the WRITER never takes another checkout's
 * collection for this path's own (runWsIndexWriter refuses it).
 *
 * The ancestry itself is mocked here: the git topology is exercised for real in
 * git-ancestry.test.ts; what is pinned here is the probe's CONTRACT.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const { mockListGitAncestors } = vi.hoisted(() => ({
	mockListGitAncestors: vi.fn(async () => [] as any[]),
}));

vi.mock('../git-ancestry.js', () => ({ listGitAncestors: mockListGitAncestors }));

import { getWorkspaceCollectionVariants, probeWorkspaceCollections } from '../collection-naming.js';

const absent = (name: string) => {
	const err = new Error(`Collection ${name} not found!`);
	(Object as any).assign(err, { status: 404 });
	throw err;
};

const roots: string[] = [];
/** A directory tree on disk — the probe reads the workspace's own top-level dirs. */
function makeRoot(dirs: string[]): string {
	const root = mkdtempSync(join(tmpdir(), 'rsm-5825-probe-'));
	roots.push(root);
	for (const d of dirs) {
		mkdirSync(join(root, d));
		writeFileSync(join(root, d, 'x.ts'), 'export const x = 1;');
	}
	return root;
}

afterAll(() => {
	// the temp roots are disposable
	for (const root of roots) {
		try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
	}
});

describe('#5825 — probeWorkspaceCollections through a git ancestor', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockListGitAncestors.mockResolvedValue([]);
	});

	it('serves the ancestor\'s own collection and says so (resolved_by: git-ancestor)', async () => {
		const requested = makeRoot(['src']);
		const ancestor = makeRoot(['mcps', 'docs']);
		const ancestorVariant = getWorkspaceCollectionVariants(ancestor)[0];
		mockListGitAncestors.mockResolvedValue([
			{ root: ancestor, relation: 'submodule', pathPrefix: 'mcps/internal', via: [`submodule of ${ancestor}`] },
		]);
		const client = {
			getCollection: vi.fn((name: string) => {
				if (name === ancestorVariant) {
					return { points_count: 12, config: { params: { vectors: { size: 2560, distance: 'Cosine' } } } };
				}
				absent(name);
			}),
			getCollections: vi.fn(() => ({ collections: [{ name: ancestorVariant }] })),
			scroll: vi.fn(() => ({ points: [{ payload: { pathSegments: { 0: 'mcps' } } }] })),
		};

		const probe = await probeWorkspaceCollections(client as any, requested);
		expect(probe.resolved).toBe(ancestorVariant);
		expect(probe.resolved_by).toBe('git-ancestor');
		expect(probe.git_ancestry?.match).toEqual({
			root: ancestor,
			relation: 'submodule',
			path_prefix: 'mcps/internal',
			resolved: ancestorVariant,
			resolved_by: 'hash',
		});
		expect(probe.git_ancestry?.ancestors).toHaveLength(1);
		expect(probe.resolved_vectors).toEqual({ size: 2560, distance: 'Cosine' });
		// the ancestor's ladder answered first: the content-match never ran
		expect(probe.content_match).toBeNull();
	});

	it('falls back to the ancestor\'s CONTENT-MATCH when every ladder misses', async () => {
		const requested = makeRoot(['src', 'tests']);        // generic only: no discriminant
		const ancestor = makeRoot(['mcps', 'docs']);
		const twin = 'ws-twin';
		mockListGitAncestors.mockResolvedValue([
			{ root: ancestor, relation: 'submodule', pathPrefix: 'mcps/internal', via: [`submodule of ${ancestor}`] },
		]);
		const client = {
			getCollection: vi.fn((name: string) => {
				if (name === twin) return { points_count: 10, config: { params: { vectors: { size: 2560, distance: 'Cosine' } } } };
				absent(name);
			}),
			getCollections: vi.fn(() => ({ collections: [{ name: twin }] })),
			scroll: vi.fn(() => ({
				points: [
					{ payload: { pathSegments: { 0: 'mcps' }, filePath: 'mcps/x.ts' } },
					{ payload: { pathSegments: { 0: 'docs' }, filePath: 'docs/y.ts' } },
				],
			})),
		};

		const probe = await probeWorkspaceCollections(client as any, requested);
		expect(probe.resolved).toBe(twin);
		expect(probe.resolved_by).toBe('git-ancestor');
		expect(probe.git_ancestry?.match?.resolved_by).toBe('content-match');
		expect(probe.git_ancestry?.match?.path_prefix).toBe('mcps/internal');
	});

	it('skips an EMPTY ancestor ladder hit, like the reader (no git-ancestor on the word of an empty collection)', async () => {
		const requested = makeRoot(['src']);
		const ancestor = makeRoot(['mcps', 'docs']);
		const ancestorVariant = getWorkspaceCollectionVariants(ancestor)[0];
		mockListGitAncestors.mockResolvedValue([
			{ root: ancestor, relation: 'submodule', pathPrefix: 'mcps/internal', via: [`submodule of ${ancestor}`] },
		]);
		const client = {
			getCollection: vi.fn((name: string) => {
				if (name === ancestorVariant) {
					return { points_count: 0, config: { params: { vectors: { size: 2560, distance: 'Cosine' } } } };
				}
				absent(name);
			}),
			getCollections: vi.fn(() => ({ collections: [{ name: ancestorVariant }] })),
			scroll: vi.fn(() => ({ points: [] })),
		};

		const probe = await probeWorkspaceCollections(client as any, requested);
		expect(probe.resolved_by).toBe('none');
		expect(probe.resolved).toBeNull();
		expect(probe.git_ancestry?.ancestors).toHaveLength(1);
		expect(probe.git_ancestry?.match).toBeNull();
	});

	it('without any ancestor the probe is unchanged (git_ancestry: null)', async () => {
		const requested = makeRoot(['src']);
		const client = { getCollection: vi.fn((name: string) => absent(name)) };
		const probe = await probeWorkspaceCollections(client as any, requested);
		expect(probe.git_ancestry).toBeNull();
		expect(probe.resolved).toBeNull();
		expect(probe.resolved_by).toBe('none');
	});

	it('mode: ladder replays ONE root\'s ladder — no ancestry, no content-match', async () => {
		const requested = makeRoot(['src']);
		const client = {
			getCollection: vi.fn((name: string) => absent(name)),
			getCollections: vi.fn(() => ({ collections: [{ name: 'ws-twin' }] })),
			scroll: vi.fn(() => ({ points: [{ payload: { pathSegments: { 0: 'mcps' } } }] })),
		};
		const probe = await probeWorkspaceCollections(client as any, requested, { mode: 'ladder' });
		expect(mockListGitAncestors).not.toHaveBeenCalled();
		expect(probe.content_match).toBeNull();
		expect(probe.resolved).toBeNull();
		expect(probe.resolved_by).toBe('none');
	});
});
