/**
 * Tests for search-codebase.tool.ts
 * Issue #492 - Coverage for codebase search tool helpers
 *
 * @module tools/search/__tests__/search-codebase.tool
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { join } from 'path';

const { mockGetQdrantClient, mockQdrant, mockEmbeddingCreate, mockExistsSync, mockReaddirSync, mockReadFileSync, mockStatSync } = vi.hoisted(() => ({
	mockGetQdrantClient: vi.fn(),
	mockQdrant: { getCollection: vi.fn(), query: vi.fn(), getCollections: vi.fn(), scroll: vi.fn(), facet: vi.fn() },
	mockEmbeddingCreate: vi.fn(),
	// #2609/#2554: mock existsSync so dead-path filtering is deterministic.
	// Default true = all files reachable (preserves existing test expectations).
	mockExistsSync: vi.fn(() => true),
	// #2609/#2554 L1: mock readdirSync so content-based collection matching is deterministic.
	// Default: empty array = no workspace dirs = content-match skipped. Individual tests override.
	mockReaddirSync: vi.fn(() => []),
	// #2609 V2(a): mock readFileSync/statSync so block expansion is deterministic.
	// Defaults simulate an absent file (statSync throws ENOENT) → expansion safely
	// skips to the raw chunk snippet — the existing tests' expectations hold.
	mockReadFileSync: vi.fn(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); }),
	mockStatSync: vi.fn(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); })
}));

// #4352: the coverage denominator asks git first. Default: not a git workspace, so the
// other tests keep exercising the disk walk.
const { mockExecFile, gitFails } = vi.hoisted(() => {
	const gitFails = (_cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout?: string) => void) =>
		cb(Object.assign(new Error('not a git repository'), { code: 128 }));
	return { mockExecFile: vi.fn(gitFails), gitFails };
});

vi.mock('child_process', async (importOriginal) => {
	const actual = await importOriginal<typeof import('child_process')>();
	return { ...actual, execFile: mockExecFile };
});

vi.mock('fs', async (importOriginal) => {
	const actual = await importOriginal<typeof import('fs')>();
	return {
		...actual,
		existsSync: mockExistsSync,
		readdirSync: mockReaddirSync,
		readFileSync: mockReadFileSync,
		statSync: mockStatSync
	};
});

vi.mock('../../../services/qdrant.js', () => ({
	getQdrantClient: mockGetQdrantClient
}));

vi.mock('openai', () => ({
	default: vi.fn(() => ({
		embeddings: { create: mockEmbeddingCreate }
	}))
}));

// #5564: this file pins the cosine, the maluses, the caps and the filters, with exact scores.
// The words a query shares with a candidate are left out of it (a share of 0 keeps the cosine);
// search-codebase.word-signal.test.ts runs the same handler with them.
vi.mock('../word-signal.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('../word-signal.js')>()),
	wordShares: (_query: string, candidates: unknown[]) => candidates.map(() => 0),
}));

/**
 * #4863: the COVERAGE scroll, named precisely.
 *
 * Three scroll consumers share the Qdrant client: the coverage count (asks for
 * ['filePath']), the liveness probe (['pathSegments','filePath']) and the new
 * ws-writer sentinel probe (the whole payload, no include list). A counter that
 * merely excludes the liveness probe counts the sentinel scroll as coverage —
 * so the subject is named by what it ASKS for, not by what it is not.
 */
const isCoverageScroll = (opts: any): boolean => {
	const include = opts?.with_payload?.include;
	return Array.isArray(include) && include.includes('filePath') && !include.includes('pathSegments');
};

import {
	getWorkspaceCollectionName,
	getWorkspaceCollectionVariants,
	listWorkspaceCollections,
	findCollectionByContent,
	codebaseSearchTool,
	handleCodebaseSearch,
	CANDIDATE_LOT,
	resetCodebaseEmbeddingBreaker,
	resetCodebaseEmbeddingClient,
	computeBlockRange,
	verifyAnchor,
	relocateAnchor,
	renderBlock,
	expandHitBlock,
	evaluateCoverage,
	clearCoverageCache,
	getServedBuildId,
	dropOverlappingWindows,
	dropIdenticalChunks,
	selectRankedHits,
	// #5493: directory_prefix is enforced by a filePath post-filter (ws-* points carry no pathSegments)
	directoryPrefixSegments,
	filePathMatchesDirectoryPrefix,
	// #5824: directory_prefix goes INTO the Qdrant query
	pathsUnderDirectoryPrefix,
	filePathFilterVariants,
	closestExistingDirectories
} from '../search-codebase.tool.js';

describe('search-codebase.tool', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockGetQdrantClient.mockReturnValue(mockQdrant);
		// Default: all files reachable. Individual tests override to simulate dead paths.
		mockExistsSync.mockReturnValue(true);
	});

	// ============================================================
	// Tool definition
	// ============================================================

	describe('codebaseSearchTool', () => {
		test('has correct name', () => {
			expect(codebaseSearchTool.name).toBe('codebase_search');
		});

		// #5272: the contract test used to pin `['query']` (workspace optional,
		// auto-detected). The served definition (tool-definitions.ts) has required
		// both since #3999; the handler's own schema now says the same.
		test('requires query and workspace', () => {
			expect(codebaseSearchTool.inputSchema.required).toEqual(['query', 'workspace']);
		});

		test('has workspace property', () => {
			const props = codebaseSearchTool.inputSchema.properties as any;
			expect(props.workspace.type).toBe('string');
		});

		test('has limit property', () => {
			const props = codebaseSearchTool.inputSchema.properties as any;
			expect(props.limit.type).toBe('number');
		});

		test('has min_score property', () => {
			const props = codebaseSearchTool.inputSchema.properties as any;
			expect(props.min_score.type).toBe('number');
		});

		// #5875 (pt 3): the tool's own contract states the relocated-anchor clause and
		// points to the notes that carry the whole contract (the served description is
		// capped at 400 chars by #5341 lot 4 and already ends with the notes pointer).
		test('description carries the relocated-anchor contract and its notes pointer', () => {
			const d = codebaseSearchTool.description;
			expect(d).toContain('porte `relocated: true` et `stored_match_lines`');
			expect(d).toContain("absent quand l'ancre tient, que le hit n'est pas étendu ou que la relocalisation échoue");
			expect(d).toContain('`stale_anchors_relocated` compte les hits rendus réadressés');
			expect(d).toContain('docs/TOOL-CONTRACT-NOTES.md#codebase-search');
		});
	});

	// ============================================================
	// getWorkspaceCollectionName
	// ============================================================

	describe('getWorkspaceCollectionName', () => {
		test('returns ws- prefixed hash', () => {
			const name = getWorkspaceCollectionName('/home/user/project');
			expect(name).toMatch(/^ws-[a-f0-9]{16}$/);
		});

		test('produces deterministic output', () => {
			const a = getWorkspaceCollectionName('/path/to/workspace');
			const b = getWorkspaceCollectionName('/path/to/workspace');
			expect(a).toBe(b);
		});

		test('different paths produce different names', () => {
			const a = getWorkspaceCollectionName('/path/a');
			const b = getWorkspaceCollectionName('/path/b');
			expect(a).not.toBe(b);
		});

		test('strips trailing slash', () => {
			const withSlash = getWorkspaceCollectionName('/path/to/dir/');
			const withoutSlash = getWorkspaceCollectionName('/path/to/dir');
			expect(withSlash).toBe(withoutSlash);
		});

		test('handles Windows paths with backslashes', () => {
			const name = getWorkspaceCollectionName('C:\\Users\\MYIA\\project');
			expect(name).toMatch(/^ws-[a-f0-9]{16}$/);
		});

		test('cleans double-escaped backslashes', () => {
			const doubleEscaped = getWorkspaceCollectionName('C:\\\\Users\\\\MYIA');
			const singleEscaped = getWorkspaceCollectionName('C:\\Users\\MYIA');
			expect(doubleEscaped).toBe(singleEscaped);
		});
	});

	// ============================================================
	// getWorkspaceCollectionVariants
	// ============================================================

	describe('getWorkspaceCollectionVariants', () => {
		test('returns array of ws- prefixed names', () => {
			const variants = getWorkspaceCollectionVariants('/path/to/workspace');
			expect(variants.length).toBeGreaterThan(0);
			for (const v of variants) {
				expect(v).toMatch(/^ws-[a-f0-9]{16}$/);
			}
		});

		test('includes original path variant', () => {
			const name = getWorkspaceCollectionName('/path/to/workspace');
			const variants = getWorkspaceCollectionVariants('/path/to/workspace');
			expect(variants).toContain(name);
		});

		test('Windows path generates multiple variants', () => {
			const variants = getWorkspaceCollectionVariants('D:\\Roo-Extensions');
			// Should have variants for: original, lowercase, forward slashes, etc.
			expect(variants.length).toBeGreaterThanOrEqual(2);
		});

		test('all variants are unique', () => {
			const variants = getWorkspaceCollectionVariants('C:\\Users\\MYIA\\project');
			const unique = new Set(variants);
			expect(unique.size).toBe(variants.length);
		});

		test('Unix path generates fewer variants (no case changes)', () => {
			const unixVariants = getWorkspaceCollectionVariants('/home/user/project');
			const winVariants = getWorkspaceCollectionVariants('C:\\Users\\MYIA\\Project');
			// Windows paths should have more variants due to case and separator differences
			expect(winVariants.length).toBeGreaterThanOrEqual(unixVariants.length);
		});

		test('drive-letter case convergence: d:\\ and D:\\ inputs generate the SAME variant set (mixed-case rest)', () => {
			// Fleet investigation 2026-09-12 (CoursIA-2 collection_not_found): an
			// uppercase-drive input never generated the lowercase-drive spellings
			// (rest preserved), so D:\ queries could not reach an index hashed under
			// d:\ when the path carries uppercase past the drive. The mirror branch
			// makes both inputs converge on one variant set.
			const upper = getWorkspaceCollectionVariants('D:\\dev\\CoursIA-2');
			const lower = getWorkspaceCollectionVariants('d:\\dev\\CoursIA-2');
			expect(new Set(upper)).toEqual(new Set(lower));
			expect(upper).toContain(getWorkspaceCollectionName('d:\\dev\\CoursIA-2'));
			expect(lower).toContain(getWorkspaceCollectionName('D:\\dev\\CoursIA-2'));
		});
	});

		// ============================================================
		// listWorkspaceCollections
		// ============================================================

		describe('listWorkspaceCollections', () => {
			test('returns ws-* collection names', async () => {
				mockQdrant.getCollections.mockResolvedValue({
					collections: [
						{ name: 'ws-abc123' },
						{ name: 'ws-def456' },
						{ name: 'roo_tasks_semantic_index' }
					]
				});

				const collections = await listWorkspaceCollections();
				expect(collections).toEqual(['ws-abc123', 'ws-def456']);
			});

			test('returns empty array on a non-network error', async () => {
				mockQdrant.getCollections.mockRejectedValue(new Error('connection failed'));
				const collections = await listWorkspaceCollections();
				expect(collections).toEqual([]);
			});

			// #2636: a network/TLS failure (Qdrant outage) must propagate so the codebase_search
			// outer catch classifies it as qdrant_unreachable, instead of being swallowed into []
			// (which the caller reports as collection_not_found — masking the outage).
			test('rethrows network errors so a Qdrant outage reaches the classifier (#2636)', async () => {
				mockQdrant.getCollections.mockRejectedValue(
					Object.assign(new Error('fetch failed'), { code: 'ECONNREFUSED' })
				);
				await expect(listWorkspaceCollections()).rejects.toThrow();
			});

			test('returns empty array when no ws-* collections exist', async () => {
				mockQdrant.getCollections.mockResolvedValue({
					collections: [{ name: 'roo_tasks_semantic_index' }]
				});
				const collections = await listWorkspaceCollections();
				expect(collections).toEqual([]);
			});

			// #4736 P2: a TIMED-OUT listing must propagate too. The Qdrant JS
			// client rejects with `Request Timeout` (capital T) on a cold/slow
			// backend — not a NETWORK_ERROR_PATTERNS match — so the old swallow
			// folded it into [] and the reader reported collection_not_found
			// with existing_collections: [] / "0 of 0 ws-* collections" while
			// 65 candidates existed (measured 15/11). It must reach the outer
			// classifier and surface as qdrant_backend_slow, like #2636 did for
			// outages.
			test('rethrows a timed-out listing so a slow Qdrant surfaces as qdrant_backend_slow (#4736)', async () => {
				mockQdrant.getCollections.mockRejectedValue(new Error('Request Timeout'));
				await expect(listWorkspaceCollections()).rejects.toThrow('Request Timeout');
			});

			test('still swallows a genuine 404/unknown listing error into []', async () => {
				mockQdrant.getCollections.mockRejectedValue(new Error('unexpected endpoint shape'));
				await expect(listWorkspaceCollections()).resolves.toEqual([]);
			});
		});

		// ============================================================
		// handleCodebaseSearch - Phase B fallback (#1085)
		// ============================================================

		describe('handleCodebaseSearch - Phase B fallback', () => {
			beforeEach(() => {
				process.env.EMBEDDING_API_KEY = 'test-key';
			});

			afterEach(() => {
				delete process.env.EMBEDDING_API_KEY;
			});

			test('returns collection_not_found with diagnostic info when no hash variant matches (#2455)', async () => {
				// #2455: Phase B no longer blindly selects the first ws-* collection.
				// It returns diagnostic info instead, preventing wrong-workspace results.
				mockQdrant.getCollection.mockImplementation(async (name: string) => {
					if (name === 'ws-fallbackcollection') {
						return { points_count: 5000, status: 'green' };
					}
					throw new Error('not found');
				});

				// Phase B: listCollections returns a ws-* collection (unrelated to workspace)
				mockQdrant.getCollections.mockResolvedValue({
					collections: [{ name: 'ws-fallbackcollection' }]
				});

				const result = await handleCodebaseSearch({ query: 'app', workspace: '/ws' });
				const parsed = JSON.parse(result.content[0].text);
				// Phase B now returns diagnostic info, NOT results from unrelated collection
				expect(parsed.status).toBe('collection_not_found');
				expect(parsed.fallback_list_tried).toBe(true);
				expect(parsed.existing_collections).toBeDefined();
				expect(parsed.troubleshooting).toBeDefined();
				expect(parsed.primary_hash).toMatch(/^ws-[a-f0-9]{16}$/);
			});

			test('returns collection_not_found with fallback_list_tried when both phases fail', async () => {
				// Phase A: all hash variants fail
				mockQdrant.getCollection.mockRejectedValue(new Error('not found'));

				// Phase B: no ws-* collections exist
				mockQdrant.getCollections.mockResolvedValue({
					collections: [{ name: 'roo_tasks_semantic_index' }]
				});

				const result = await handleCodebaseSearch({ query: 'test', workspace: '/fake' });
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.status).toBe('collection_not_found');
				expect(parsed.fallback_list_tried).toBe(true);
			});
		});

	// ============================================================
	// handleCodebaseSearch - validation
	// ============================================================

	describe('handleCodebaseSearch', () => {
		test('handles empty workspace gracefully (resolves it or returns workspace-required guidance)', async () => {
			const result = await handleCodebaseSearch({ query: 'test', workspace: '' });
			const text = typeof result.content[0].text === 'string' ? result.content[0].text : '';
			// #2307 Phase 4: when the workspace cannot be auto-detected (no MCP roots, no WORKSPACE_PATH),
			// the tool hard-fails with clear guidance instead of silently searching the MCP server dir.
			// Depending on the environment it may instead resolve and return a JSON payload — accept
			// both outcomes, but the tool must never crash on an empty workspace.
			try {
				const parsed = JSON.parse(text);
				expect(parsed.workspace || parsed.message || parsed.status).toBeDefined();
			} catch {
				expect((result as any).isError).toBe(true);
				expect(text.toLowerCase()).toContain('workspace');
			}
		});

		test('returns error for empty query', async () => {
			const result = await handleCodebaseSearch({ query: '', workspace: '/ws' });
			expect((result as any).isError).toBe(true);
			expect(result.content[0].text).toContain('query');
		});

		test('returns error for whitespace-only query', async () => {
			const result = await handleCodebaseSearch({ query: '   ', workspace: '/ws' });
			expect((result as any).isError).toBe(true);
		});

		test('returns collection_not_found when no collection exists', async () => {
			mockQdrant.getCollection.mockRejectedValue(new Error('Not found'));

			const result = await handleCodebaseSearch({
				query: 'test search',
				workspace: '/fake/workspace'
			});

			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.status).toBe('collection_not_found');
			expect(parsed.workspace).toBe('/fake/workspace');
		});

		// #2636: a Qdrant *outage* in the variant loop must surface as qdrant_unreachable,
		// NOT be folded into collection_not_found (which masks an outage as a missing index
		// and steers callers toward a wrong "re-index" remediation).
		test('returns qdrant_unreachable when getCollection fails with a network error (#2636)', async () => {
			// #3344: the classifier now probes /healthz to distinguish outage vs client
			// failure — stub the probe as dead so this test asserts the outage branch
			// deterministically (independent of a real Qdrant reachable from CI/dev).
			vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('probe refused')));
			try {
				mockQdrant.getCollection.mockRejectedValue(
					Object.assign(new Error('fetch failed'), { code: 'ECONNREFUSED' })
				);

				const result = await handleCodebaseSearch({
					query: 'test',
					workspace: '/ws'
				});

				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.status).toBe('qdrant_unreachable');
				expect((result as any).isError).toBe(true);
			} finally {
				vi.unstubAllGlobals();
			}
		});

		// #2636: a Qdrant outage reached via the listWorkspaceCollections() fallback
		// (variant loop sees genuine 404s, then getCollections() is down) must also
		// surface as qdrant_unreachable rather than collection_not_found.
		test('returns qdrant_unreachable when getCollections fails with a network error (#2636)', async () => {
			// #3344: stub the /healthz probe as dead — outage branch, deterministic.
			vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('probe refused')));
			try {
				mockQdrant.getCollection.mockRejectedValue(new Error('Not found')); // genuine 404 per variant
				mockQdrant.getCollections.mockRejectedValue(
					Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6333'), { code: 'ECONNREFUSED' })
				);

				const result = await handleCodebaseSearch({
					query: 'test',
					workspace: '/ws'
				});

				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.status).toBe('qdrant_unreachable');
				expect((result as any).isError).toBe(true);
			} finally {
				vi.unstubAllGlobals();
			}
		});
	});

	// ============================================================
	// handleCodebaseSearch - successful search (interpretScore branches)
	// ============================================================

	describe('handleCodebaseSearch - successful search', () => {
		beforeEach(() => {
			process.env.EMBEDDING_API_KEY = 'test-key';
			mockQdrant.getCollection.mockResolvedValue({ status: 'green' });
			mockEmbeddingCreate.mockResolvedValue({
				data: [{ embedding: new Array(8).fill(0.1) }]
			});
		});

		afterEach(() => {
			delete process.env.EMBEDDING_API_KEY;
		});

		test('returns success with moderate relevance (score 0.65)', async () => {
			mockQdrant.query.mockResolvedValue({
				points: [{
					score: 0.65,
					payload: { filePath: 'src/foo.ts', codeChunk: 'export function foo() {}', startLine: 1, endLine: 5 }
				}]
			});

			const result = await handleCodebaseSearch({ query: 'foo function', workspace: '/ws' });
			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.status).toBe('success');
			expect(parsed.results[0].relevance).toBe('moderate');
			expect(parsed.results[0].score).toBe(0.65);
		});

		test('#4352: two spellings of the folder own a collection → the largest is served, not the first found', async () => {
			// D:/Dev/… lowercases to d:/dev/…, which comes BEFORE the drive-only-lowercase
			// d:\Dev\… in the variant order. Pre-fix, the first existing variant won.
			const smaller = getWorkspaceCollectionName('d:/dev/roo-ext');
			const larger = getWorkspaceCollectionName('d:\\Dev\\roo-ext');
			const variants = getWorkspaceCollectionVariants('D:/Dev/roo-ext');
			expect(variants.indexOf(smaller)).toBeGreaterThanOrEqual(0);
			expect(variants.indexOf(smaller)).toBeLessThan(variants.indexOf(larger));
			mockQdrant.getCollection.mockImplementation(async (name: string) => {
				if (name === smaller) return { status: 'green', points_count: 328245 };
				if (name === larger) return { status: 'green', points_count: 486535 };
				throw new Error('not found');
			});
			mockQdrant.query.mockResolvedValue({
				points: [{ score: 0.7, payload: { filePath: 'src/foo.ts', codeChunk: 'export function foo() {}', startLine: 1, endLine: 5 } }]
			});

			const result = await handleCodebaseSearch({ query: 'foo function', workspace: 'D:/Dev/roo-ext' });
			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.status).toBe('success');
			expect(parsed.collection).toBe(larger);
			expect(parsed.collection_resolved_by).toBe('hash');
			expect(parsed.collection_variants).toEqual([
				{ name: smaller, points: 328245 },
				{ name: larger, points: 486535 },
			]);
		});

		test('#2609: three spellings — the live canonical beats two bigger decaying twins (pins ms#1599 hold 1)', async () => {
			// The reviewer's mutant H1 reintroduced a "top 2 by points" probe cap in the
			// handler and 158/158 stayed green: the selector tests pin the pure function,
			// nothing pinned the WIRING. With ≥3 variants the top-2 by points are exactly
			// the two decaying twins the pathology inflates — the live canonical (smallest)
			// is never measured while the response would claim basis:'liveness'.
			delete process.env.CONTENT_MATCH_LIVENESS;
			const canonical = getWorkspaceCollectionName('D:/Dev/roo-ext');   // exact spelling — the live corpus
			const twinA = getWorkspaceCollectionName('d:/dev/roo-ext');       // all-lowercase spelling — decaying
			const twinB = getWorkspaceCollectionName('d:\\Dev\\roo-ext');     // lowercase-drive spelling — decaying
			const variants = getWorkspaceCollectionVariants('D:/Dev/roo-ext');
			expect(variants).toEqual(expect.arrayContaining([canonical, twinA, twinB]));
			expect(new Set([canonical, twinA, twinB]).size).toBe(3);

			mockQdrant.getCollection.mockImplementation(async (name: string) => {
				if (name === canonical) return { status: 'green', points_count: 328245 };
				if (name === twinA) return { status: 'green', points_count: 900000 };
				if (name === twinB) return { status: 'green', points_count: 800000 };
				throw new Error('not found');
			});
			// Signature scrolls keyed by collection: the twins' samples index the
			// decommissioned `zoo-code` tree (dead on disk), the canonical indexes live
			// files. Any other scroll (coverage, …) sees an empty corpus.
			mockQdrant.scroll.mockImplementation((coll: string) => {
				const sample = (live: string[], dead: string[]) => ({
					points: [...live, ...dead].map(filePath => ({ payload: { filePath } }))
				});
				if (coll === canonical) return Promise.resolve(sample(
					['src/live-a.ts', 'src/live-b.ts', 'src/live-c.ts', 'src/live-d.ts', 'src/live-e.ts'], []));
				if (coll === twinA) return Promise.resolve(sample(
					['src/live-a.ts', 'src/live-b.ts'],
					['zoo-code/src/dead-1.ts', 'zoo-code/src/dead-2.ts', 'zoo-code/src/dead-3.ts']));
				if (coll === twinB) return Promise.resolve(sample(
					['src/live-a.ts', 'src/live-b.ts'],
					['zoo-code/src/dead-4.ts', 'zoo-code/src/dead-5.ts', 'zoo-code/src/dead-6.ts']));
				return Promise.resolve({ points: [] });
			});
			// A path is dead iff it belongs to the decommissioned tree.
			mockExistsSync.mockImplementation((p: unknown) => !String(p).includes('zoo-code'));
			mockQdrant.query.mockResolvedValue({
				points: [{ score: 0.7, payload: { filePath: 'src/foo.ts', codeChunk: 'export function foo() {}', startLine: 1, endLine: 5 } }]
			});

			const result = await handleCodebaseSearch({ query: 'foo function', workspace: 'D:/Dev/roo-ext' });
			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.status).toBe('success');
			expect(parsed.collection).toBe(canonical);
			expect(parsed.collection_resolved_by).toBe('hash');
			expect(parsed.variant_selection).toMatchObject({
				basis: 'liveness',
				served: canonical,
				probed_variants: 3,
				flipped_from_largest: true,
			});
			// The liveness of EVERY variant is reported — a partial probe set must stay visible.
			expect(Object.keys(parsed.variant_selection.liveness).sort()).toEqual([canonical, twinA, twinB].sort());
			expect(parsed.variant_selection.liveness[canonical]).toEqual({ ratio: 1, checked: 5 });
			expect(parsed.variant_selection.liveness[twinA]).toEqual({ ratio: 0.4, checked: 5 });
		});

		test('#4352: a network error on every variant surfaces as qdrant_unreachable', async () => {
			vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('probe refused')));
			try {
				mockQdrant.getCollection.mockImplementation(async () => {
					throw Object.assign(new Error('fetch failed'), { code: 'ECONNREFUSED' });
				});

				const result = await handleCodebaseSearch({ query: 'foo', workspace: 'D:/Dev/roo-ext' });
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.status).toBe('qdrant_unreachable');
			} finally {
				vi.unstubAllGlobals();
			}
		});

		test('#4352: a network error on one variant does not fail the search when another answered', async () => {
			const found = getWorkspaceCollectionName('d:\\Dev\\roo-ext');
			const failed = getWorkspaceCollectionName('d:/dev/roo-ext');
			mockQdrant.getCollection.mockImplementation(async (name: string) => {
				if (name === found) return { status: 'green', points_count: 10 };
				if (name === failed) throw Object.assign(new Error('fetch failed'), { code: 'ECONNRESET' });
				throw new Error('not found');
			});
			mockQdrant.query.mockResolvedValue({
				points: [{ score: 0.7, payload: { filePath: 'src/foo.ts', codeChunk: 'export function foo() {}', startLine: 1, endLine: 5 } }]
			});

			const result = await handleCodebaseSearch({ query: 'foo function', workspace: 'D:/Dev/roo-ext' });
			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.status).toBe('success');
			expect(parsed.collection).toBe(found);
			expect(parsed.collection_variants_unreachable).toEqual([failed]);
		});

		test('returns success with marginal relevance (score 0.45)', async () => {
			// Explicit low min_score: this test exercises the relevance labeling at a sub-default
			// score (0.45 < DEFAULT_MIN_SCORE 0.5). Without it, the post-malus min_score filter
			// (re-applied on the adjusted score, PR #972) would drop the hit before labeling.
			mockQdrant.query.mockResolvedValue({
				points: [{
					score: 0.45,
					payload: { filePath: 'src/bar.ts', codeChunk: 'const x = 1;', startLine: 10, endLine: 10 }
				}]
			});

			const result = await handleCodebaseSearch({ query: 'x variable', workspace: '/ws', min_score: 0.2 });
			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.status).toBe('success');
			expect(parsed.results[0].relevance).toBe('marginal');
		});

		test('returns success with marginal relevance (score 0.3)', async () => {
			mockQdrant.query.mockResolvedValue({
				points: [{
					score: 0.3,
					payload: { filePath: 'src/baz.ts', codeChunk: 'let z;', startLine: 1, endLine: 1 }
				}]
			});

			const result = await handleCodebaseSearch({ query: 'z', workspace: '/ws', min_score: 0.2 });
			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.status).toBe('success');
			expect(parsed.results[0].relevance).toBe('marginal');
		});

		test('filters out results without filePath or codeChunk', async () => {
			mockQdrant.query.mockResolvedValue({
				points: [
					{ score: 0.8, payload: { filePath: 'src/valid.ts', codeChunk: 'valid code' } },
					{ score: 0.7, payload: { filePath: '', codeChunk: 'no path' } },
					{ score: 0.6, payload: null }
				]
			});

			const result = await handleCodebaseSearch({ query: 'valid', workspace: '/ws' });
			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.results_count).toBe(1);
			expect(parsed.results[0].file_path).toBe('src/valid.ts');
		});

		test('#5493: directory_prefix is NOT a pathSegments ANN filter — query is over-sampled and filePath post-filtered', async () => {
			mockQdrant.query.mockResolvedValue({ points: [] });

			const result = await handleCodebaseSearch({
				query: 'search',
				workspace: '/ws',
				directory_prefix: 'src/tools'
			});

			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.status).toBe('success');
			expect(parsed.results_count).toBe(0);
			// ws-* points written by runWsIndexWriter carry NO `pathSegments` (Zoo parity
			// payload): a Qdrant `must: pathSegments.*` filter matches only the residual
			// legacy points and empties the result. The query goes out prefix-free and
			// over-sampled; the prefix is applied to filePath after retrieval.
			const [, opts] = mockQdrant.query.mock.calls[0];
			expect(opts.filter.must).toBeUndefined();
			expect(opts.filter.must_not).toEqual(expect.any(Array));
			expect(opts.limit).toBeGreaterThan(15 * 3);
			expect(parsed.directory_prefix_filter).toMatchObject({
				prefix: 'src/tools',
				segments: ['src', 'tools'],
				applied: 'filePath',
			});
		});

		// ============================================================
		// #2609/#2554 — dead-path post-filter (rename-GC gap mitigation)
		// ============================================================

		describe('handleCodebaseSearch - dead-path filtering (#2609/#2554)', () => {
			beforeEach(() => {
				process.env.EMBEDDING_API_KEY = 'test-key';
				mockQdrant.getCollection.mockResolvedValue({ status: 'green' });
				mockEmbeddingCreate.mockResolvedValue({
					data: [{ embedding: new Array(8).fill(0.1) }]
				});
			});

			afterEach(() => {
				delete process.env.EMBEDDING_API_KEY;
			});

			test('filters out hits whose filePath no longer exists on disk', async () => {
				// Simulate a renamed/archived doc: live hit + dead orphan (old path).
				// limit: 2 with 1 live + 1 dead → results_count=1 < limit=2 → the dead-path
				// filter shrank recall below the requested limit, so a partial-shrink warning
				// MUST be emitted (otherwise the caller gets no signal that recall was reduced).
				mockExistsSync.mockImplementation((p: string) =>
					String(p).endsWith('live-doc.ts')
				);
				mockQdrant.query.mockResolvedValue({
					points: [
						{ score: 0.82, payload: { filePath: 'src/live-doc.ts', codeChunk: 'live code', startLine: 1, endLine: 5 } },
						{ score: 0.78, payload: { filePath: 'docs/archive/dead-doc.ts', codeChunk: 'orphan', startLine: 1, endLine: 2 } }
					]
				});

				const result = await handleCodebaseSearch({ query: 'doc', workspace: '/ws', limit: 2 });
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.results_count).toBe(1);
				expect(parsed.results[0].file_path).toBe('src/live-doc.ts');
				expect(parsed.dead_paths_filtered).toBe(1);
				expect(parsed.warning).toMatch(/dead-path filter reduced recall/);
				// #2609: the repair hint must not point at cleanup_orphans — that action
				// only covers the conversation collection (roo_tasks_semantic_index),
				// never ws-* code collections. The honest repair is a re-index.
				expect(parsed.warning).not.toMatch(/cleanup_orphans/);
				expect(parsed.warning).toMatch(/re-index this workspace/);
			});

			test('does NOT warn when dead paths exist but recall did not shrink below limit', async () => {
				// Distinguishing test (anti-faux-positif): limit: 1 with 1 live + 1 dead →
				// results_count=1 === limit=1 → recall was NOT shrunk below the limit, so no
				// warning must be emitted. Proves the warning is gated on the recall shrink,
				// not on the mere presence of dead paths.
				mockExistsSync.mockImplementation((p: string) =>
					String(p).endsWith('live-doc.ts')
				);
				mockQdrant.query.mockResolvedValue({
					points: [
						{ score: 0.82, payload: { filePath: 'src/live-doc.ts', codeChunk: 'live code', startLine: 1, endLine: 5 } },
						{ score: 0.78, payload: { filePath: 'docs/archive/dead-doc.ts', codeChunk: 'orphan', startLine: 1, endLine: 2 } }
					]
				});

				const result = await handleCodebaseSearch({ query: 'doc', workspace: '/ws', limit: 1 });
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.results_count).toBe(1);
				expect(parsed.dead_paths_filtered).toBe(1);
				expect(parsed.warning).toBeUndefined();
			});

			test('returns raw hits with warning when ALL paths are dead (degenerate workspace root)', async () => {
				// Every filePath unreachable → likely wrong workspace root or unmounted drive.
				// Don't silently return 0; surface the raw hits + warning instead.
				mockExistsSync.mockReturnValue(false);
				mockQdrant.query.mockResolvedValue({
					points: [
						{ score: 0.8, payload: { filePath: 'src/a.ts', codeChunk: 'a', startLine: 1, endLine: 1 } },
						{ score: 0.7, payload: { filePath: 'src/b.ts', codeChunk: 'b', startLine: 1, endLine: 1 } }
					]
				});

				const result = await handleCodebaseSearch({ query: 'x', workspace: '/wrong-ws' });
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.results_count).toBe(2);
				expect(parsed.dead_paths_filtered).toBeUndefined();
				expect(parsed.warning).toMatch(/all hits resolved to dead paths/);
			});

			test('resolves relative filePath against the workspace root', async () => {
				// existsSync receives the joined absolute path: workspaceRoot + relative filePath.
				const seen: string[] = [];
				mockExistsSync.mockImplementation((p: string) => {
					seen.push(String(p));
					return true;
				});
				mockQdrant.query.mockResolvedValue({
					points: [{ score: 0.8, payload: { filePath: 'src/foo.ts', codeChunk: 'foo', startLine: 1, endLine: 1 } }]
				});

				await handleCodebaseSearch({ query: 'foo', workspace: '/my/ws' });
				// The joined path must contain both the workspace root and the relative filePath.
				expect(seen.some((p) => p.includes('my') && p.includes('foo.ts'))).toBe(true);
			});
		});

		// ============================================================
		// tests-rank-reranking (po-2024 c.194, GO ai-01 c.197) — test-files-rank-above-source re-ranking (malus B + diversification A)
		// text-embedding-3-small scores descriptive test titles higher than the source they
		// test (natural-language intent vs syntactic noise). Two post-retrieval correctives:
		// B = test-file malus (×0.85 — #5820 PR 1; ×0.95 until 2026-12-27), A = per-file diversification cap (2 chunks/file) +
		// over-fetch so backfill has cross-file candidates to draw from.
		// ============================================================

		describe('handleCodebaseSearch - test-file re-ranking (tests-rank-reranking)', () => {
			test('B — source outranks a higher-scoring test file after the ×0.85 malus', async () => {
				// Raw cosine: test 0.72 > source 0.70 (the measured asymmetry). After malus the
				// test drops to 0.612 < 0.70 → the source must take rank 1, the test rank 2,
				// and the test's exposed score must be the adjusted value (not the raw 0.72).
				mockQdrant.query.mockResolvedValue({
					points: [
						{ score: 0.72, payload: { filePath: 'src/__tests__/foo.test.ts', codeChunk: "test('should send message', () => {})", startLine: 1, endLine: 3 } },
						{ score: 0.70, payload: { filePath: 'src/services/foo.ts', codeChunk: 'export async function send(msg: Msg): Promise<void> {}', startLine: 10, endLine: 12 } }
					]
				});

				const result = await handleCodebaseSearch({ query: 'send message', workspace: '/ws' });
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.status).toBe('success');
				expect(parsed.results[0].file_path).toBe('src/services/foo.ts');
				expect(parsed.results[1].file_path).toBe('src/__tests__/foo.test.ts');
				expect(parsed.results[1].score).toBeCloseTo(0.612, 5);
				expect(parsed.test_file_malus_applied).toBe(1);
			});

			test('A — per-file diversification caps a noisy file so a second file gets promoted', async () => {
				// A single source file would occupy all 3 slots (scores 0.80/0.79/0.78) and
				// evict bar.ts (0.77). The cap (2/file) frees the 3rd slot for bar.ts.
				mockQdrant.query.mockResolvedValue({
					points: [
						{ score: 0.80, payload: { filePath: 'src/foo.ts', codeChunk: 'a', startLine: 1, endLine: 1 } },
						{ score: 0.79, payload: { filePath: 'src/foo.ts', codeChunk: 'b', startLine: 2, endLine: 2 } },
						{ score: 0.78, payload: { filePath: 'src/foo.ts', codeChunk: 'c', startLine: 3, endLine: 3 } },
						{ score: 0.77, payload: { filePath: 'src/bar.ts', codeChunk: 'd', startLine: 1, endLine: 1 } }
					]
				});

				const result = await handleCodebaseSearch({ query: 'foo bar', workspace: '/ws', limit: 3 });
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.status).toBe('success');
				expect(parsed.results_count).toBe(3);
				const paths = parsed.results.map((r: any) => r.file_path);
				expect(paths).toContain('src/bar.ts');
				// foo.ts capped at 2 entries (not 3) — the 3rd foo chunk was demoted to a leftover.
				expect(paths.filter((p: string) => p === 'src/foo.ts').length).toBe(2);
			});

			test('non-test files are unaffected — score and order preserved (regression guard)', async () => {
				// Two source files: no malus, no cap effect. The exact raw scores must surface
				// and order by raw cosine. Guards against the malus firing on ordinary source
				// paths or the diversification reordering single-chunk files.
				mockQdrant.query.mockResolvedValue({
					points: [
						{ score: 0.65, payload: { filePath: 'src/foo.ts', codeChunk: 'export function foo() {}', startLine: 1, endLine: 5 } },
						{ score: 0.60, payload: { filePath: 'src/bar.ts', codeChunk: 'export function bar() {}', startLine: 1, endLine: 5 } }
					]
				});

				const result = await handleCodebaseSearch({ query: 'functions', workspace: '/ws' });
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.results[0].score).toBe(0.65);
				expect(parsed.results[1].score).toBe(0.60);
				expect(parsed.test_file_malus_applied).toBeUndefined();
			});

			test('test-file detection covers .spec. and Windows __tests__ separators', async () => {
				// The malus regex must catch all three conventions: __tests__/ dir, .test.,
				// and .spec. — on both POSIX and Windows separators. A missed form would let
				// that test variant keep ranking above source undegraded.
				mockQdrant.query.mockResolvedValue({
					points: [
						{ score: 0.80, payload: { filePath: 'src\\__tests__\\widget.spec.ts', codeChunk: 'spec', startLine: 1, endLine: 1 } },
						{ score: 0.78, payload: { filePath: 'src/widget.ts', codeChunk: 'export class Widget {}', startLine: 1, endLine: 5 } }
					]
				});

				const result = await handleCodebaseSearch({ query: 'widget', workspace: '/ws' });
				const parsed = JSON.parse(result.content[0].text);
				// spec at 0.80 → malused to 0.68 < source 0.78 → source ranks first.
				expect(parsed.results[0].file_path).toBe('src/widget.ts');
				expect(parsed.test_file_malus_applied).toBe(1);
			});

			test('test-file detection covers tests/manual/ — no .test. suffix needed', async () => {
				// #2609 step 5(a): manual test scripts live under tests/manual/ without any
				// .test./.spec. suffix or __tests__ dir, so they ranked as source. The regex
				// must catch the directory form on both separators, including a repo-root
				// tests/manual path (start-of-string anchor, same as FIXTURE_FILE_RE).
				mockQdrant.query.mockResolvedValue({
					points: [
						{ score: 0.80, payload: { filePath: 'tests\\manual\\probe-search.cjs', codeChunk: 'manual probe script', startLine: 1, endLine: 1 } },
						{ score: 0.78, payload: { filePath: 'src/widget.ts', codeChunk: 'export class Widget {}', startLine: 1, endLine: 5 } }
					]
				});

				const result = await handleCodebaseSearch({ query: 'widget probe', workspace: '/ws' });
				const parsed = JSON.parse(result.content[0].text);
				// manual script at 0.80 → malused to 0.68 < source 0.78 → source ranks first.
				expect(parsed.results[0].file_path).toBe('src/widget.ts');
				expect(parsed.test_file_malus_applied).toBe(1);
			});

			test('test-file detection covers Python test files — test_*.py and *_test.py (#5820)', async () => {
				// pytest names its files test_*.py / *_test.py: no `.test.`/`.spec.` suffix,
				// no `__tests__` dir — they ranked as source (measured 26/12 on p4 of #5820:
				// three scripts/testing/python/test_*.py at full score filled the page of 3
				// above the organ the query asked for). Same anchoring as tests/manual/.
				mockQdrant.query.mockResolvedValue({
					points: [
						{ score: 0.80, payload: { filePath: 'scripts\\testing\\python\\test_organ.py', codeChunk: 'def test_organ_exits_two():', startLine: 1, endLine: 1 } },
						{ score: 0.79, payload: { filePath: 'tests\\unit\\test_foo.py', codeChunk: 'def test_foo():', startLine: 1, endLine: 1 } },
						{ score: 0.78, payload: { filePath: 'tests\\unit\\organ_test.py', codeChunk: 'def test_organ():', startLine: 1, endLine: 1 } },
						{ score: 0.70, payload: { filePath: 'scripts\\diagnostic\\check-organ.py', codeChunk: 'def main():', startLine: 1, endLine: 5 } },
						// Not test files by name: a module that merely starts with "test" or holds it inside its name.
						{ score: 0.69, payload: { filePath: 'scripts\\diagnostic\\testbed.py', codeChunk: 'BED = 1', startLine: 1, endLine: 1 } },
						{ score: 0.68, payload: { filePath: 'scripts\\diagnostic\\latest_run.py', codeChunk: 'RUN = 1', startLine: 1, endLine: 1 } }
					]
				});

				const result = await handleCodebaseSearch({ query: 'organ exit code', workspace: '/ws', limit: 6 });
				const parsed = JSON.parse(result.content[0].text);
				const byPath = Object.fromEntries(parsed.results.map((r: any) => [r.file_path, r.score]));
				// The three Python test files take the malus (0.80 → 0.68) and sit BELOW the
				// organ script at 0.70; the two non-test modules keep their raw score.
				expect(parsed.results[0].file_path).toBe('scripts\\diagnostic\\check-organ.py');
				expect(parsed.results[0].score).toBe(0.70);
				expect(byPath['scripts\\testing\\python\\test_organ.py']).toBeCloseTo(0.68, 5);
				expect(byPath['tests\\unit\\test_foo.py']).toBeCloseTo(0.6715, 5);
				expect(byPath['tests\\unit\\organ_test.py']).toBeCloseTo(0.663, 5);
				expect(byPath['scripts\\diagnostic\\testbed.py']).toBe(0.69);
				expect(byPath['scripts\\diagnostic\\latest_run.py']).toBe(0.68);
				expect(parsed.test_file_malus_applied).toBe(3);
			});

			test('min_score is re-applied on the post-malus score — a borderline test hit is dropped', async () => {
				// Qdrant filters on the RAW score (score_threshold). A test file at raw 0.71
				// passes a 0.70 raw threshold, but the ×0.85 malus drops it to 0.6035 < 0.70.
				// Without re-applying min_score on the adjusted score, this hit would be returned
				// with score 0.6035 while the response announces min_score_used: 0.70 — a
				// self-contradiction (CHANGES_REQUESTED ai-01 on PR #972). The borderline test
				// must be ABSENT; a clear test (raw 0.90 → 0.765) and a source must remain, proving
				// the filter is surgical, not a blanket removal of test files.
				mockQdrant.query.mockResolvedValue({
					points: [
						{ score: 0.71, payload: { filePath: 'src/__tests__/borderline.test.ts', codeChunk: "test('borderline', () => {})", startLine: 1, endLine: 3 } },
						{ score: 0.90, payload: { filePath: 'src/__tests__/clear.test.ts', codeChunk: "test('clear', () => {})", startLine: 1, endLine: 3 } },
						{ score: 0.72, payload: { filePath: 'src/services/foo.ts', codeChunk: 'export function foo() {}', startLine: 10, endLine: 12 } }
					]
				});

				const result = await handleCodebaseSearch({ query: 'foo', workspace: '/ws', min_score: 0.70 });
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.status).toBe('success');
				expect(parsed.min_score_used).toBe(0.70);
				const paths = parsed.results.map((r: any) => r.file_path);
				// The borderline test (raw 0.71 → 0.6035) falls below the announced threshold → absent.
				expect(paths).not.toContain('src/__tests__/borderline.test.ts');
				// The clear test (raw 0.90 → 0.765) and the source survive the threshold.
				expect(paths).toContain('src/__tests__/clear.test.ts');
				expect(paths).toContain('src/services/foo.ts');
				// Invariant: no returned result contradicts its own announced min_score_used.
				for (const r of parsed.results) {
					expect(r.score).toBeGreaterThanOrEqual(0.70);
				}
			});
		});

		// ============================================================
		// #3172 — fixture-file re-ranking (follow-up of tests-rank-reranking)
		// tests/fixtures/** captures embed source code as JSON strings, so they match
		// code queries as well as the code itself and outrank the original (measured
		// ai-01 2026-08-19: fixture 0.702 / test 0.696 / fixture 0.696 all above the
		// real source). Fixture malus ×0.8 (stronger than test ×0.95 at the time — a fixture is
		// never the actionable answer), multiplicative when both classifications hit,
		// and the JSON-container line fields ("1-1") are omitted as non-navigable.
		// ============================================================

		describe('handleCodebaseSearch - fixture-file re-ranking (#3172)', () => {
			test('repro — two fixtures + a test outranking the source all sink below it after the malus', async () => {
				// Exact shape of the ai-01 repro (limit 3): fixture 0.702 and 0.696 embed the
				// source as JSON, test 0.6961 describes it, source sits at 0.65. Adjusted at
				// the ×0.95 of the day: test 0.6613 > source 0.65 > fixture 0.5616 — the source
				// must rank ABOVE
				// both fixtures, which the raw cosine ordering denied.
				mockQdrant.query.mockResolvedValue({
					points: [
						{ score: 0.702, payload: { filePath: 'mcps\\internal\\servers\\roo-state-manager\\tests\\fixtures\\real-tasks\\ac8aa7b4\\api_conversation_history.json', codeChunk: '876 | truncate = Math.max(2, Math.floor(max_output_length / estimatedSize))', startLine: 1, endLine: 1 } },
						{ score: 0.6961, payload: { filePath: 'mcps\\internal\\servers\\roo-state-manager\\src\\tools\\smart-truncation\\__tests__\\content-truncator.test.ts', codeChunk: "test('formatTruncatedOutput - ratio', () => {})", startLine: 427, endLine: 427 } },
						{ score: 0.696, payload: { filePath: 'mcps\\internal\\servers\\roo-state-manager\\tests\\fixtures\\real-tasks\\ac8aa7b4\\ui_messages.json', codeChunk: 'n876 | truncate = Math.max(2, ...)', startLine: 1, endLine: 1 } },
						{ score: 0.65, payload: { filePath: 'mcps\\internal\\servers\\roo-state-manager\\src\\tools\\view-conversation-tree.ts', codeChunk: 'truncate = Math.max(2, Math.floor(max_output_length / (estimatedSize / Math.max(1, totalMessages * 20))));', startLine: 749, endLine: 749 } }
					]
				});

				const result = await handleCodebaseSearch({ query: 'smart truncation compute final output size ratio', workspace: '/ws', limit: 3 });
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.status).toBe('success');
				const paths = parsed.results.map((r: any) => r.file_path);
				// Source ranks above both fixtures (rank 1 since #5820 PR 1: the malused test,
				// 0.6961 × 0.85 = 0.5917, sinks below the 0.65 source too; it was rank 2 at ×0.95).
				const sourceIdx = paths.indexOf('mcps\\internal\\servers\\roo-state-manager\\src\\tools\\view-conversation-tree.ts');
				expect(sourceIdx).toBe(0);
				expect(paths[1]).toBe('mcps\\internal\\servers\\roo-state-manager\\src\\tools\\smart-truncation\\__tests__\\content-truncator.test.ts');
				expect(paths.indexOf('mcps\\internal\\servers\\roo-state-manager\\tests\\fixtures\\real-tasks\\ac8aa7b4\\api_conversation_history.json')).toBe(2);
				// The second fixture (0.696 × 0.8 = 0.5568) falls off the limit-3 slice.
				expect(paths).not.toContain('mcps\\internal\\servers\\roo-state-manager\\tests\\fixtures\\real-tasks\\ac8aa7b4\\ui_messages.json');
				// Adjusted scores surface: test 0.6961 × 0.85, fixture 0.702 × 0.8 = 0.5616.
				expect(parsed.results[1].score).toBeCloseTo(0.591685, 5);
				expect(parsed.results[2].score).toBeCloseTo(0.5616, 5);
				expect(parsed.fixture_malus_applied).toBe(1);
				expect(parsed.test_file_malus_applied).toBe(1);
			});

			test('fixture hits omit the non-navigable JSON-container line fields — never "1-1"', async () => {
				// A fixture chunk stores startLine/endLine of the one-line JSON container,
				// not of the embedded code shown in the snippet. Rendering "1-1" sends the
				// caller to a line that leads nowhere — the fields must be absent instead.
				mockQdrant.query.mockResolvedValue({
					points: [
						{ score: 0.70, payload: { filePath: 'tests/fixtures/real-tasks/abc/ui_messages.json', codeChunk: '876 | truncate = Math.max(2, ...)', startLine: 1, endLine: 1 } }
					]
				});

				const result = await handleCodebaseSearch({ query: 'truncate ratio', workspace: '/ws' });
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.status).toBe('success');
				expect(parsed.results[0].file_path).toBe('tests/fixtures/real-tasks/abc/ui_messages.json');
				expect(parsed.results[0].score).toBeCloseTo(0.56, 5);
				expect(parsed.results[0]).not.toHaveProperty('lines');
				expect(parsed.results[0]).not.toHaveProperty('start_line');
				expect(parsed.results[0]).not.toHaveProperty('end_line');
				expect(parsed.fixture_malus_applied).toBe(1);
				expect(parsed.test_file_malus_applied).toBeUndefined();
			});

			test('a notebook hit says its cells, the handle read_cells takes, not the lines of the JSON (#6085)', async () => {
				mockQdrant.query.mockResolvedValue({
					points: [
						{ score: 0.70, payload: { filePath: 'ML\\Training.ipynb', codeChunk: '## Loop\n\ndef train(x):', startLine: 1200001, endLine: 1300007 } },
						{ score: 0.69, payload: { filePath: 'ML\\Other.ipynb', codeChunk: 'def test(x):', startLine: 3, endLine: 9 } }
					]
				});

				const result = await handleCodebaseSearch({ query: 'training loop', workspace: '/ws' });
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.results.map((r: any) => r.cells)).toEqual(['12-13', '0']);
				for (const hit of parsed.results) {
					for (const field of ['lines', 'start_line', 'end_line', 'match_lines']) expect(hit).not.toHaveProperty(field);
				}
			});

			test('min_score is re-applied on the post-fixture-malus score — a borderline fixture is dropped', async () => {
				// Same invariant as the test-file malus: no returned result may contradict
				// its own announced min_score_used. Fixture raw 0.58 passes a 0.5 raw
				// threshold but lands at 0.464 after ×0.8 → absent; source 0.52 remains.
				mockQdrant.query.mockResolvedValue({
					points: [
						{ score: 0.58, payload: { filePath: 'tests\\fixtures\\real-tasks\\abc\\api_conversation_history.json', codeChunk: 'embedded code', startLine: 1, endLine: 1 } },
						{ score: 0.52, payload: { filePath: 'src/tools/view-conversation-tree.ts', codeChunk: 'export function buildTree() {}', startLine: 10, endLine: 20 } }
					]
				});

				const result = await handleCodebaseSearch({ query: 'build tree', workspace: '/ws', min_score: 0.5 });
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.min_score_used).toBe(0.5);
				const paths = parsed.results.map((r: any) => r.file_path);
				expect(paths).not.toContain('tests\\fixtures\\real-tasks\\abc\\api_conversation_history.json');
				expect(paths).toContain('src/tools/view-conversation-tree.ts');
				for (const r of parsed.results) {
					expect(r.score).toBeGreaterThanOrEqual(0.5);
				}
			});
		});

		// ============================================================
		// #2609 V2 — data/config-file re-ranking
		// V2 names three confusable classes: "data / config / fixtures". Tests and
		// fixtures were demoted (#3172); data/config files were not, and a config VALUE
		// quotes the query vocabulary verbatim, so they won. Measured po-2024 2026-09-21
		// on the Epic's own golden query: two `roo-config/baselines/*.json` at 0.8849 took
		// ranks 1-2 ABOVE every source chunk, with zero hit on the implementing file.
		// ============================================================

		describe('handleCodebaseSearch - data/config-file re-ranking (#2609 V2)', () => {
			test('repro — two config baselines that took ranks 1-2 now sink below every code hit', async () => {
				// Exact shape of the live measurement, query
				// `unified store Postgres join filters Qdrant semantic search results`.
				// Raw cosine order: baseline, baseline, manual .js, .ts source, test file.
				mockQdrant.query.mockResolvedValue({
					points: [
						{ score: 0.8848748, payload: { filePath: 'roo-config\\baselines\\myia-ai-01-settings-baseline.json', codeChunk: '"codebaseIndexQdrantUrl": "https://qdrant.myia.io"', startLine: 700, endLine: 700 } },
						{ score: 0.8848748, payload: { filePath: 'roo-config\\baselines\\myia-web1-settings-baseline.json', codeChunk: '"codebaseIndexQdrantUrl": "https://qdrant.myia.io"', startLine: 891, endLine: 891 } },
						{ score: 0.8454334, payload: { filePath: 'mcps\\internal\\servers\\roo-state-manager\\tests\\manual\\validate-batch-handlers.js', codeChunk: "['search_tasks_semantic', 'index_task_semantic']", startLine: 41, endLine: 41 } },
						{ score: 0.82117, payload: { filePath: 'mcps\\internal\\servers\\roo-state-manager\\src\\tools\\tool-definitions.ts', codeChunk: 'JOIN unified store filters', startLine: 148, endLine: 156 } },
						{ score: 0.786130985, payload: { filePath: 'mcps\\internal\\servers\\roo-state-manager\\src\\tools\\search\\__tests__\\search-semantic.tool.test.ts', codeChunk: 'exclude_tool_results=true adds chunk_type filter', startLine: 1003, endLine: 1003 } }
					]
				});

				const result = await handleCodebaseSearch({
					query: 'unified store Postgres join filters Qdrant semantic search results',
					workspace: '/ws',
					limit: 5
				});
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.status).toBe('success');
				expect(parsed.results_count).toBe(5);
				const paths = parsed.results.map((r: any) => r.file_path);

				// The code hit the query was actually about now leads. Since #2609 step 5(a)
				// the manual .js is a test file (×0.85 → 0.71862), so the defining .ts source
				// (0.82117, unmalused) takes rank 0 and the manual script follows at rank 1.
				expect(paths[0]).toBe('mcps\\internal\\servers\\roo-state-manager\\src\\tools\\tool-definitions.ts');
				expect(paths[1]).toBe('mcps\\internal\\servers\\roo-state-manager\\tests\\manual\\validate-batch-handlers.js');

				// Both config baselines are pushed to the tail — they held ranks 0 and 1 before.
				const ai01Idx = paths.indexOf('roo-config\\baselines\\myia-ai-01-settings-baseline.json');
				expect(ai01Idx).toBeGreaterThanOrEqual(3);
				expect(paths.indexOf('roo-config\\baselines\\myia-web1-settings-baseline.json')).toBeGreaterThanOrEqual(3);

				// Adjusted score: 0.8848748 × 0.75 = 0.6636561.
				const ai01 = parsed.results[ai01Idx];
				expect(ai01.score).toBeCloseTo(0.6636561, 5);
				expect(parsed.data_file_malus_applied).toBe(2);

				// V2 point (c): the label must stop calling a config baseline "good".
				expect(ai01.relevance).toBe('moderate');

				// A .ts source is not a data extension — no malus, rank order unchanged.
				const ts = parsed.results.find((r: any) => String(r.file_path).endsWith('tool-definitions.ts'));
				expect(ts.score).toBeCloseTo(0.82117, 5);
				expect(ts.relevance).toBe('good');
			});

			test('precedence — a fixture keeps its single ×0.8 malus, never compounded with ×0.75', async () => {
				// Compounding would give 0.70 × 0.8 × 0.75 = 0.42, under min_score 0.5 — i.e.
				// silently removing fixtures from recall and breaking the #3172 contract that
				// fixtures stay VISIBLE (degraded, not removed). Precedence, not product.
				mockQdrant.query.mockResolvedValue({
					points: [
						{ score: 0.70, payload: { filePath: 'tests\\fixtures\\real-tasks\\abc\\api_conversation_history.json', codeChunk: 'embedded code', startLine: 1, endLine: 1 } }
					]
				});

				const result = await handleCodebaseSearch({ query: 'embedded code', workspace: '/ws', min_score: 0.5 });
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.results_count).toBe(1);
				expect(parsed.results[0].score).toBeCloseTo(0.56, 5);
				expect(parsed.fixture_malus_applied).toBe(1);
				expect(parsed.data_file_malus_applied).toBeUndefined();
			});

			test('scope — source and markdown hits are untouched; the malus targets data/config extensions only', async () => {
				// A documentation file is a legitimate answer (Epic golden scenario 4 is
				// doc-driven), so `.md` must NOT be swept into the data class.
				mockQdrant.query.mockResolvedValue({
					points: [
						{ score: 0.80, payload: { filePath: '.claude\\rules\\sddd-grounding.md', codeChunk: '## Retrieval', startLine: 1, endLine: 12 } },
						{ score: 0.78, payload: { filePath: 'src\\tools\\search\\search-codebase.tool.ts', codeChunk: 'export async function handleCodebaseSearch', startLine: 689, endLine: 700 } }
					]
				});

				const result = await handleCodebaseSearch({ query: 'retrieval sddd', workspace: '/ws' });
				const parsed = JSON.parse(result.content[0].text);
				const md = parsed.results.find((r: any) => String(r.file_path).endsWith('.md'));
				const ts = parsed.results.find((r: any) => String(r.file_path).endsWith('search-codebase.tool.ts'));
				expect(md.score).toBeCloseTo(0.80, 5);
				expect(ts.score).toBeCloseTo(0.78, 5);
				expect(parsed.data_file_malus_applied).toBeUndefined();
				expect(parsed.test_file_malus_applied).toBeUndefined();
				expect(parsed.fixture_malus_applied).toBeUndefined();
			});
		});

		// ============================================================
		// #3174 (defect 3) — archive-file re-ranking
		// docs/archive/** carries stale-by-design reports that quote current
		// vocabulary verbatim, so they outrank the living code on fresh queries
		// (measured po-2025 2026-09-22: 2 docs/archive/reports/** hits in the
		// top-8 of the MAX_DASHBOARD_SIZE_BYTES probe, 0 hit on the source;
		// corroborated web1 c.287/c.488). Malus ×0.7 — degraded, not removed:
		// the measured archive hits (0.72-0.75) stay above min_score 0.5 where
		// the ×0.5 floated in the issue would silently drop them from recall.
		//
		// #2609 V2(b) follow-up (po-2025, 2026-09-28) — measured verdict: the probe's
		// negative is a CORPUS defect, not a ranking one. Same query, two collections
		// of this workspace: the hash-resolved one (ws-d2ffd…) holds zero dashboard.ts /
		// src/tools/roosync chunk — the file is absent from that corpus, so no lever
		// (malus or bonus) can surface it; a fresh twin of the same repo returns the
		// DEFINING source rank 1 (DashboardSizes interface — the declaration site of
		// the threshold; 0.7607 vs 0.7587 for the tools-list script, docs/data/build
		// malussed below). The `const MAX_DASHBOARD_SIZE_BYTES` line itself is never
		// chunked (the indexer drops nodes under MIN_BLOCK_CHARS=50, roo-code
		// parser.ts:180/226; the const is 43 chars) — "definition in top-3" can only
		// mean the declaration site, and ranks only on a corpus that holds the file.
		// The live-shape describe below pins that contract.
		// ============================================================

			describe('handleCodebaseSearch - compiled-build re-ranking (#2609 V2(a))', () => {
			beforeEach(() => {
				process.env.EMBEDDING_API_KEY = 'test-key';
				mockQdrant.getCollection.mockResolvedValue({ status: 'green' });
				mockEmbeddingCreate.mockResolvedValue({
					data: [{ embedding: new Array(8).fill(0.1) }]
				});
			});

			afterEach(() => {
				delete process.env.EMBEDDING_API_KEY;
			});

			test('repro — a stale build-<hash> vintage that outranked every living source chunk sinks below it', async () => {
				// Exact shape of the live measurement (2026-09-27, golden scenario 3 re-run):
				// the TOP source hit was …/build-80b4b9a14965a403/…compare-config.js, a dead
				// compiled vintage, above every living .ts source chunk.
				mockQdrant.query.mockResolvedValue({
					points: [
						{ score: 0.83, payload: { filePath: 'mcps\\internal\\servers\\roo-state-manager\\build-80b4b9a14965a403\\tools\\roosync\\compare-config.js', codeChunk: 'const divergent_value = [];', startLine: 199, endLine: 199 } },
						{ score: 0.80, payload: { filePath: 'mcps\\internal\\servers\\roo-state-manager\\src\\tools\\search\\search-semantic.tool.ts', codeChunk: 'const joined = await postgres.query(SQL);', startLine: 300, endLine: 300 } }
					]
				});

				const result = await handleCodebaseSearch({
					query: 'unified store Postgres join filters Qdrant semantic search results',
					workspace: '/ws',
					limit: 2
				});
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.status).toBe('success');
				const paths = parsed.results.map((r: any) => r.file_path);

				// The living source now leads; the stale vintage stays visible, degraded.
				expect(paths[0]).toBe('mcps\\internal\\servers\\roo-state-manager\\src\\tools\\search\\search-semantic.tool.ts');
				expect(parsed.results[0].score).toBeCloseTo(0.80, 5);
				expect(parsed.results[1].score).toBeCloseTo(0.83 * 0.7, 5);
				expect(parsed.build_dir_malus_applied).toBe(1);
			});

			test('precedence — build dir wins over the data class, never compounded with ×0.75', async () => {
				// build-x/foo.json is first a compiled artifact: 0.70 × 0.7 = 0.49, still above
				// the min_score floor used here; compounding to 0.7 × 0.75 = 0.3675 would push
				// a 0.70 hit far under any threshold — silently removing it from recall.
				mockQdrant.query.mockResolvedValue({
					points: [
						{ score: 0.70, payload: { filePath: 'mcps\\internal\\build-abc123def4567890\\config.json', codeChunk: '{"x": 1}', startLine: 1, endLine: 1 } }
					]
				});

				const result = await handleCodebaseSearch({ query: 'config', workspace: '/ws', limit: 1, min_score: 0.2 });
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.results_count).toBe(1);
				// ×0.7 (build) only — NOT ×0.7 × 0.75 (build × data).
				expect(parsed.results[0].score).toBeCloseTo(0.70 * 0.7, 5);
				expect(parsed.build_dir_malus_applied).toBe(1);
				expect(parsed.data_file_malus_applied).toBeUndefined();
			});

			test('scope — source dirs named `build-<word>/` (build-tools, build-helpers) are NOT compiled output', async () => {
				mockQdrant.query.mockResolvedValue({
					points: [
						{ score: 0.70, payload: { filePath: 'src\\build-tools\\hammer.ts', codeChunk: 'x', startLine: 1, endLine: 1 } },
						{ score: 0.70, payload: { filePath: 'src\\build-helpers\\util.ts', codeChunk: 'y', startLine: 1, endLine: 1 } }
					]
				});

				const result = await handleCodebaseSearch({ query: 'module', workspace: '/ws', limit: 2, min_score: 0.2 });
				const parsed = JSON.parse(result.content[0].text);
				const byPath = Object.fromEntries(parsed.results.map((r: any) => [r.file_path, r.score]));
				expect(byPath['src\\build-tools\\hammer.ts']).toBeCloseTo(0.70, 5);
				expect(byPath['src\\build-helpers\\util.ts']).toBeCloseTo(0.70, 5);
				expect(parsed.build_dir_malus_applied).toBeUndefined();
			});

			test('cap key — compiled copies of one logical file share ONE budget; a `build-helpers/` source keeps its own', async () => {
				mockQdrant.query.mockResolvedValue({
					points: [
						{ score: 0.99, payload: { filePath: 'src\\util.ts', codeChunk: 'a1', startLine: 1, endLine: 1 } },
						{ score: 0.98, payload: { filePath: 'src\\util.ts', codeChunk: 'a2', startLine: 20, endLine: 20 } },
						{ score: 0.97, payload: { filePath: 'src\\build-helpers\\util.ts', codeChunk: 'b1', startLine: 1, endLine: 1 } },
						{ score: 0.96, payload: { filePath: 'lib\\build\\mod.js', codeChunk: 'c1', startLine: 1, endLine: 1 } },
						{ score: 0.95, payload: { filePath: 'lib\\build-out\\mod.js', codeChunk: 'c2', startLine: 20, endLine: 20 } },
						{ score: 0.94, payload: { filePath: 'lib\\build-80b4b9a14965a403\\mod.js', codeChunk: 'c3', startLine: 40, endLine: 40 } },
						{ score: 0.30, payload: { filePath: 'src\\other.ts', codeChunk: 'd1', startLine: 1, endLine: 1 } }
					]
				});

				// limit 5 < eligible picks: no backfill can rescue a capped hit, so the cap key decides.
				const result = await handleCodebaseSearch({ query: 'module', workspace: '/ws', limit: 5, min_score: 0.2 });
				const parsed = JSON.parse(result.content[0].text);
				const paths = parsed.results.map((r: any) => r.file_path);
				// build-helpers/util.ts is its own file: NOT capped against src/util.ts's two chunks
				// (the old `build(-[a-z0-9]+)?` key stripped it to src/util.ts and dropped it).
				expect(paths).toContain('src\\build-helpers\\util.ts');
				// The three compiled copies of lib/mod.js share one budget of 2. Their line
				// ranges are DISJOINT (post-#2609-follow-up, same-range copies of one
				// logical file are folded by the overlap merge BEFORE the cap — the
				// cross-vintage merge has its own unit test).
				const compiled = paths.filter((p: string) => p.endsWith('mod.js'));
				expect(compiled).toHaveLength(2);
				expect(paths).not.toContain('lib\\build-80b4b9a14965a403\\mod.js');
			});

			test('scope — bare `build/`, hashed `build-<hex>/` and the `build-out/` staging dir match; src/ is untouched', async () => {
				mockQdrant.query.mockResolvedValue({
					points: [
						{ score: 0.70, payload: { filePath: 'frontend\\build\\bundle.js', codeChunk: 'x', startLine: 1, endLine: 1 } },
						{ score: 0.70, payload: { filePath: 'mcps\\internal\\servers\\roo-state-manager\\build-out\\tools\\roosync\\compare-config.js', codeChunk: 'x', startLine: 1, endLine: 1 } },
						{ score: 0.70, payload: { filePath: 'src\\plain\\module.ts', codeChunk: 'y', startLine: 1, endLine: 1 } }
					]
				});

				const result = await handleCodebaseSearch({ query: 'module', workspace: '/ws', limit: 3, min_score: 0.2 });
				const parsed = JSON.parse(result.content[0].text);
				const byPath = Object.fromEntries(parsed.results.map((r: any) => [r.file_path, r.score]));
				expect(byPath['frontend\\build\\bundle.js']).toBeCloseTo(0.70 * 0.7, 5);
				expect(byPath['mcps\\internal\\servers\\roo-state-manager\\build-out\\tools\\roosync\\compare-config.js']).toBeCloseTo(0.70 * 0.7, 5);
				expect(byPath['src\\plain\\module.ts']).toBeCloseTo(0.70, 5);
			});
		});

		describe('handleCodebaseSearch - locale-file re-ranking + family cap (#2609, web1 c.715)', () => {
			test('repro — five identical i18n locales siblings no longer take 5 slots; source leads', async () => {
				// Exact shape of the live measurement (web1 2026-10-28, semantic mode,
				// golden scenario 3): top-5 = five i18n/locales/<lang>/settings.json one-liners
				// — the same UI key in five languages — zero hit on the implementing source.
				// Two levers assert here: (1) the ×0.7 locale malus sinks each sibling under
				// the source; (2) the locales-FAMILY cap key gives all five ONE budget of
				// MAX_CHUNKS_PER_FILE=2, so at most 2 occupy the top ranks and the freed
				// slots backfill with the source files.
				mockQdrant.query.mockResolvedValue({
					points: [
						{ score: 0.76, payload: { filePath: 'zoo-code\\webview-ui\\src\\i18n\\locales\\pt-BR\\settings.json', codeChunk: '"qdrantApiKeyPlaceholder": "Chave de API do Qdrant"', startLine: 118, endLine: 118 } },
						{ score: 0.76, payload: { filePath: 'zoo-code\\webview-ui\\src\\i18n\\locales\\ko\\settings.json', codeChunk: '"qdrantApiKeyPlaceholder": "Qdrant API 키"', startLine: 118, endLine: 118 } },
						{ score: 0.76, payload: { filePath: 'zoo-code\\webview-ui\\src\\i18n\\locales\\fr\\settings.json', codeChunk: '"qdrantApiKeyPlaceholder": "Clé API Qdrant"', startLine: 118, endLine: 118 } },
						{ score: 0.76, payload: { filePath: 'zoo-code\\webview-ui\\src\\i18n\\locales\\pl\\settings.json', codeChunk: '"qdrantApiKeyPlaceholder": "Klucz API Qdrant"', startLine: 118, endLine: 118 } },
						{ score: 0.76, payload: { filePath: 'zoo-code\\webview-ui\\src\\i18n\\locales\\es\\settings.json', codeChunk: '"qdrantApiKeyPlaceholder": "Clave API de Qdrant"', startLine: 118, endLine: 118 } },
						{ score: 0.71, payload: { filePath: 'mcps\\internal\\servers\\roo-state-manager\\src\\tools\\search\\search-semantic.tool.ts', codeChunk: 'searchSemantic query Qdrant filter', startLine: 40, endLine: 52 } },
						{ score: 0.70, payload: { filePath: 'src\\services\\unified-store\\store.ts', codeChunk: 'unified store join filters', startLine: 10, endLine: 22 } }
					]
				});

				const result = await handleCodebaseSearch({
					query: 'unified store Postgres join filters Qdrant semantic search results',
					workspace: '/ws',
					limit: 5
				});
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.status).toBe('success');
				const paths = parsed.results.map((r: any) => r.file_path);

				// Both sources lead — before the fix they were not in the top-5 at all.
				expect(paths[0]).toBe('mcps\\internal\\servers\\roo-state-manager\\src\\tools\\search\\search-semantic.tool.ts');
				expect(paths[1]).toBe('src\\services\\unified-store\\store.ts');

				// Family cap: at most MAX_CHUNKS_PER_FILE (2) locale siblings in the PRIMARY
				// picks + backfill of the 5th slot (only siblings remain in the pool) —
				// 3 locales max in the window instead of the measured 5-of-5, and the
				// siblings keep their OWN identities (fr/ja/de never merged away).
				const localeCount = paths.filter((p: string) => p.includes('i18n\\locales')).length;
				expect(localeCount).toBeLessThanOrEqual(3);

				// Malus: the surviving sibling carries ×0.7 (0.76 × 0.7 = 0.532), not the
				// data ×0.75 and not the compound.
				const sibling = parsed.results.find((r: any) => String(r.file_path).includes('i18n\\locales'));
				expect(sibling.score).toBeCloseTo(0.76 * 0.7, 5);
				expect(parsed.locale_file_malus_applied).toBe(3);
				// Precedence: locale wins over data — data_file_malus_applied must NOT
				// count the locale siblings it already demoted.
				expect(parsed.data_file_malus_applied).toBeUndefined();
			});

			test('family cap — leftovers backfill keeps locale files reachable when nothing else fills the limit', async () => {
				// Degraded, not removed: with ONLY locale hits in the pool, the family cap
				// releases the leftovers into the window — a "where is the German string"
				// query still finds its file at the requested limit.
				mockQdrant.query.mockResolvedValue({
					points: [
						{ score: 0.8, payload: { filePath: 'webview-ui\\src\\i18n\\locales\\de\\chat.json', codeChunk: '"noResults": "Keine Ergebnisse"', startLine: 12, endLine: 12 } },
						{ score: 0.78, payload: { filePath: 'webview-ui\\src\\i18n\\locales\\ja\\chat.json', codeChunk: '"noResults": "結果なし"', startLine: 12, endLine: 12 } },
						{ score: 0.76, payload: { filePath: 'webview-ui\\src\\i18n\\locales\\it\\chat.json', codeChunk: '"noResults": "Nessun risultato"', startLine: 12, endLine: 12 } }
					]
				});

				const result = await handleCodebaseSearch({ query: 'noResults German', workspace: '/ws', limit: 3, min_score: 0.3 });
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.results_count).toBe(3);
				expect(parsed.locale_file_malus_applied).toBe(3);
			});

			test('family cap discriminates where the malus alone does not — many weak sources', async () => {
				// Red-first driver: with five locale siblings at raw 0.9 and five weak but
				// legitimate sources at raw 0.6, the ×0.7 malus leaves siblings (0.63) ABOVE
				// every source (0.60) — no malus alone can put a source in the top-3. Only the
				// locales-FAMILY cap budget (2 primary picks) + backfill lets weak-but-relevant
				// sources surface. This is exactly the golden-q3 shape at weaker source scores.
				const locale = (lang: string, score: number) => ({ score, payload: { filePath: `webview-ui\\src\\i18n\\locales\\${lang}\\settings.json`, codeChunk: `"qdrantApiKeyPlaceholder": "Qdrant (${lang})"`, startLine: 118, endLine: 118 } });
				const source = (name: string, score: number) => ({ score, payload: { filePath: `src\\services\\${name}.ts`, codeChunk: `unified store ${name}`, startLine: 1, endLine: 9 } });
				mockQdrant.query.mockResolvedValue({
					points: [
						locale('pt-BR', 0.9), locale('ko', 0.9), locale('fr', 0.9), locale('pl', 0.9), locale('es', 0.9),
						source('alpha', 0.6), source('beta', 0.6), source('gamma', 0.6), source('delta', 0.6), source('epsilon', 0.6)
					]
				});

				const result = await handleCodebaseSearch({ query: 'qdrant', workspace: '/ws', limit: 5, min_score: 0.3 });
				const parsed = JSON.parse(result.content[0].text);
				const paths = parsed.results.map((r: any) => r.file_path);

				// Primary picks (top of window): exactly the 2-sibling family budget, then
				// weak-but-distinct sources. WITHOUT the family cap (mutant: cap key off)
				// the first three slots are pt-BR/ko/fr — a source never leads.
				expect(paths[0]).toContain('locales');
				expect(paths[1]).toContain('locales');
				expect(paths[2]).toBe('src\\services\\alpha.ts');
				expect(paths[3]).toBe('src\\services\\beta.ts');
				expect(paths[4]).toBe('src\\services\\gamma.ts');
			});

			test('scope — a plain data file keeps ×0.75; a typed locale fr.ts takes the locale class', async () => {
				// Precedence boundaries: (a) `roo-config/baselines/*.json` has no locale
				// directory component → stays data ×0.75; (b) `locales/fr.ts` is a typed
				// translation → locale ×0.7, not data, and despite a source extension it
				// is NOT block-expanded (it is content, not code).
				mockQdrant.query.mockResolvedValue({
					points: [
						{ score: 0.8, payload: { filePath: 'roo-config\\baselines\\myia-web1-settings-baseline.json', codeChunk: '"codebaseIndexQdrantUrl": "https://qdrant.myia.io"', startLine: 891, endLine: 891 } },
						{ score: 0.8, payload: { filePath: 'webview-ui\\src\\locales\\fr.ts', codeChunk: 'export const fr = { settings: { qdrantApiKey: "Clé" } }', startLine: 1, endLine: 3 } }
					]
				});

				const result = await handleCodebaseSearch({ query: 'qdrant api key', workspace: '/ws', limit: 2, min_score: 0.3 });
				const parsed = JSON.parse(result.content[0].text);
				const byPath = Object.fromEntries(parsed.results.map((r: any) => [r.file_path, r.score]));
				expect(byPath['roo-config\\baselines\\myia-web1-settings-baseline.json']).toBeCloseTo(0.8 * 0.75, 5);
				expect(byPath['webview-ui\\src\\locales\\fr.ts']).toBeCloseTo(0.8 * 0.7, 5);
				expect(parsed.data_file_malus_applied).toBe(1);
				expect(parsed.locale_file_malus_applied).toBe(1);
			});

			test('scope — a runtime module under i18n/ keeps normal source treatment (negative)', async () => {
				// Driver of the ai-01 review on 11a102e0: `src/i18n/index.ts` and
				// `src/i18n/setup.ts` are runtime modules that merely live in a localization
				// directory. Classifying them as translations applied the ×0.7 malus, removed
				// block expansion and made them SHARE the family cap budget — a recall
				// regression on exactly the code people search for.
				mockQdrant.query.mockResolvedValue({
					points: [
						{ score: 0.8, payload: { filePath: 'src\\i18n\\index.ts', codeChunk: 'export function setupI18n(locale: string) {', startLine: 10, endLine: 14 } },
						{ score: 0.8, payload: { filePath: 'src\\i18n\\setup.ts', codeChunk: 'initI18n();', startLine: 1, endLine: 3 } },
						{ score: 0.8, payload: { filePath: 'src\\i18n\\hooks.ts', codeChunk: 'export const useTranslation = () => {', startLine: 5, endLine: 9 } }
					]
				});

				const result = await handleCodebaseSearch({ query: 'setup i18n locale', workspace: '/ws', limit: 3, min_score: 0.3 });
				const parsed = JSON.parse(result.content[0].text);
				const byPath = Object.fromEntries(parsed.results.map((r: any) => [r.file_path, r.score]));

				// No malus of ANY class — these are ordinary sources, not translations.
				expect(byPath['src\\i18n\\index.ts']).toBeCloseTo(0.8, 5);
				expect(byPath['src\\i18n\\setup.ts']).toBeCloseTo(0.8, 5);
				expect(byPath['src\\i18n\\hooks.ts']).toBeCloseTo(0.8, 5);
				expect(parsed.locale_file_malus_applied).toBeUndefined();
				// ... AND capKeyOf uses the same class: three runtime modules, three slots.
				// Before the fix all three collapsed into ONE `<locales-family>` budget
				// (MAX_CHUNKS_PER_FILE = 2), so the third was pushed to the leftovers.
				expect(parsed.results_count).toBe(3);
			});

			test('scope — FOUR runtime modules under i18n/ keep four slots, against weak sources (capKeyOf gate)', async () => {
				// ms#1568 review, item 3: the three-module negative above proves the malus,
				// not the cap gate — with nothing else in the pool the leftovers backfill
				// puts the third module back anyway, so a mutant that removes the
				// `isLocaleFilePath()` gate on capKeyOf SURVIVES it (measured).
				// Four candidates + weaker non-locale competitors make the gate observable:
				// with the gate, the four runtime modules hold the four primary slots;
				// without it they collapse into ONE `<locales-family>` budget of
				// MAX_CHUNKS_PER_FILE=2 and two weak services take ranks 3-4.
				// `ui.ts` is also the exact case of the restricted LOCALE_TAG_RE: a
				// two-letter basename that is NOT a language code (ms#1568 review, item 4).
				const module = (name: string) => ({ score: 0.9, payload: { filePath: `src\\i18n\\${name}.ts`, codeChunk: `export const ${name} = (locale: string) => locale;`, startLine: 1, endLine: 4 } });
				const weak = (name: string) => ({ score: 0.6, payload: { filePath: `src\\services\\${name}.ts`, codeChunk: `unified store ${name}`, startLine: 1, endLine: 6 } });
				mockQdrant.query.mockResolvedValue({
					points: [
						module('index'), module('setup'), module('hooks'), module('ui'),
						weak('alpha'), weak('beta'), weak('gamma')
					]
				});

				const result = await handleCodebaseSearch({ query: 'i18n locale setup', workspace: '/ws', limit: 4, min_score: 0.3 });
				const parsed = JSON.parse(result.content[0].text);
				const paths = parsed.results.map((r: any) => r.file_path);
				const byPath = Object.fromEntries(parsed.results.map((r: any) => [r.file_path, r.score]));

				// The gate: four runtime modules, four primary slots — no family budget.
				expect(paths).toHaveLength(4);
				for (const p of paths) expect(String(p)).toContain('i18n');
				// No malus of any class, and `ui.ts` in particular (not a language code).
				expect(parsed.locale_file_malus_applied).toBeUndefined();
				expect(byPath['src\\i18n\\ui.ts']).toBeCloseTo(0.9, 5);
			});

			test('scope — the recognisable translation shapes still take the locale class', async () => {
				// The other half of the boundary: restricting the class must not lose the
				// shapes it exists for — a `locales/` leaf, a locale-code basename, and a
				// gettext file (a .po/.pot is a translation whatever its basename).
				mockQdrant.query.mockResolvedValue({
					points: [
						{ score: 0.9, payload: { filePath: 'webview-ui\\src\\i18n\\locales\\de-DE\\settings.json', codeChunk: '"qdrant": "Qdrant"', startLine: 3, endLine: 3 } },
						{ score: 0.9, payload: { filePath: 'webview-ui\\src\\i18n\\zh_CN.po', codeChunk: 'msgid "qdrant"', startLine: 1, endLine: 4 } },
						{ score: 0.9, payload: { filePath: 'webview-ui\\src\\i18n\\messages.po', codeChunk: 'msgid "settings"', startLine: 1, endLine: 2 } },
						{ score: 0.9, payload: { filePath: 'webview-ui\\src\\i18n\\de-DE.json', codeChunk: '{"settings": "Einstellungen"}', startLine: 1, endLine: 1 } }
					]
				});

				const result = await handleCodebaseSearch({ query: 'qdrant settings', workspace: '/ws', limit: 4, min_score: 0.3 });
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.locale_file_malus_applied).toBe(4);
				expect(parsed.results_count).toBe(4);
				for (const r of parsed.results) {
					expect(r.score).toBeCloseTo(0.9 * 0.7, 5);
				}
			});
		});

		describe('handleCodebaseSearch - archive-file re-ranking (#3174 defect 3)', () => {
			test('repro — archived reports outranking the source sink below it after the malus, staying visible', async () => {
				// Shape of the po-2025 22/09 probe: two docs/archive/reports/** hits above
				// the source. Raw: 0.748 / 0.736 > source 0.70. Adjusted: source 0.70 >
				// 0.748×0.7=0.5236 > 0.736×0.7=0.5152 — both above min_score 0.5 (visible).
				mockQdrant.query.mockResolvedValue({
					points: [
						{ score: 0.748, payload: { filePath: 'docs\\archive\\reports\\2026-03-03-issue-543-validation-framework.md', codeChunk: 'autoCondenseContextPercent CRITICAL drift', startLine: 74, endLine: 75 } },
						{ score: 0.736, payload: { filePath: 'docs\\archive\\reports\\2026-03-03-issue-543-validation-framework.md', codeChunk: 'condensation threshold drift report', startLine: 66, endLine: 67 } },
						{ score: 0.70, payload: { filePath: 'mcps\\internal\\servers\\roo-state-manager\\src\\tools\\roosync\\dashboard.ts', codeChunk: 'const MAX_DASHBOARD_SIZE_BYTES = 50 * 1024;', startLine: 129, endLine: 129 } }
					]
				});

				const result = await handleCodebaseSearch({ query: 'dashboard auto-condensation threshold MAX_DASHBOARD_SIZE_BYTES', workspace: '/ws', limit: 3 });
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.status).toBe('success');
				const paths = parsed.results.map((r: any) => r.file_path);
				// The source the query was actually about now leads.
				expect(paths[0]).toBe('mcps\\internal\\servers\\roo-state-manager\\src\\tools\\roosync\\dashboard.ts');
				// Both archived reports stay in the result set — degraded, not removed.
				expect(paths.filter((p: string) => p.startsWith('docs\\archive\\')).length).toBe(2);
				expect(parsed.results[1].score).toBeCloseTo(0.5236, 5);
				expect(parsed.results[2].score).toBeCloseTo(0.5152, 5);
				expect(parsed.archive_malus_applied).toBe(2);
			});

			test('precedence — an archived config keeps its single ×0.7 malus, never compounded with ×0.75', async () => {
				// docs/archive/foo.json is both an archive and a data extension. Compounding
				// 0.7 × 0.75 = 0.525 would drop a 0.80 hit to 0.42 — under min_score,
				// silently removed from recall. The archive class wins alone.
				mockQdrant.query.mockResolvedValue({
					points: [
						{ score: 0.80, payload: { filePath: 'docs\\archive\\reports\\2026-01-01-baseline-snapshot.json', codeChunk: '"condensationThreshold": 51200', startLine: 12, endLine: 12 } },
						{ score: 0.55, payload: { filePath: 'src\\tools\\roosync\\dashboard.ts', codeChunk: 'export function condense()', startLine: 10, endLine: 20 } }
					]
				});

				const result = await handleCodebaseSearch({ query: 'condensation threshold snapshot', workspace: '/ws', limit: 2 });
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.status).toBe('success');
				const archived = parsed.results.find((r: any) => String(r.file_path).includes('docs\\archive\\'));
				expect(archived.score).toBeCloseTo(0.56, 5);
				expect(parsed.archive_malus_applied).toBe(1);
				expect(parsed.data_file_malus_applied).toBeUndefined();
			});

			test('scope — living documentation is untouched; the malus targets archive path segments only', async () => {
				// docs/harness/reference/** is curated current documentation — a legitimate
				// answer that must keep its raw score. Only an archive path segment demotes
				// (#5820 PR 2: `archive` or `_archive` wherever it sits, no longer docs/archive/ alone).
				mockQdrant.query.mockResolvedValue({
					points: [
						{ score: 0.80, payload: { filePath: 'docs\\harness\\reference\\roosync-tools-guide.md', codeChunk: '## Dashboard', startLine: 198, endLine: 207 } },
						{ score: 0.78, payload: { filePath: 'src\\tools\\roosync\\dashboard.ts', codeChunk: 'export function readDashboard()', startLine: 100, endLine: 110 } }
					]
				});

				const result = await handleCodebaseSearch({ query: 'dashboard read guide', workspace: '/ws' });
				const parsed = JSON.parse(result.content[0].text);
				const md = parsed.results.find((r: any) => String(r.file_path).endsWith('.md'));
				expect(md.score).toBeCloseTo(0.80, 5);
				expect(parsed.archive_malus_applied).toBeUndefined();
				expect(parsed.data_file_malus_applied).toBeUndefined();
			});

			// #5820 PR 2 (decision ai-01, 2026-12-27): an archive is a PATH SEGMENT `archive` or
			// `_archive`. On the PR 1 bench these were on the pages at full score as ordinary
			// documents (golden rank 15, s3-recorded rank 14, p1 ranks 6–8).
			test('#5820 PR 2 — docs/_archive, docs/roosync/archive and scripts/_archive take the same ×0.7', async () => {
				const archives = [
					'docs\\_archive\\v2.1\\GUIDE_UTILISATION_ROOSYNC.md',
					'docs\\roosync\\archive\\integration\\01-grounding-semantique-roo-state-manager.md',
					'scripts\\_archive\\cleanup-3323-2026-08-31\\README.md',
					'docs\\architecture\\archive\\inventaire-outils-mcp-avant-sync.md'
				];
				mockQdrant.query.mockResolvedValue({
					points: [
						...archives.map((filePath, i) => ({ score: 0.80 - i * 0.001, payload: { filePath, codeChunk: `archived passage ${i}`, startLine: 1, endLine: 9 } })),
						{ score: 0.70, payload: { filePath: 'src\\tools\\roosync\\dashboard.ts', codeChunk: 'export function condense()', startLine: 10, endLine: 20 } }
					]
				});

				const result = await handleCodebaseSearch({ query: 'dashboard condense grounding', workspace: '/ws', limit: 5 });
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.status).toBe('success');
				// The source now leads; the four archived documents stay visible at ×0.7.
				expect(parsed.results[0].file_path).toBe('src\\tools\\roosync\\dashboard.ts');
				expect(parsed.archive_malus_applied).toBe(4);
				const rawOf = new Map(archives.map((filePath, i) => [filePath, 0.80 - i * 0.001]));
				expect(parsed.results.slice(1).length).toBe(4);
				for (const r of parsed.results.slice(1)) expect(r.score).toBeCloseTo(rawOf.get(r.file_path)! * 0.7, 5);
			});

			test('#5820 PR 2 — what only looks like an archive keeps its raw score (segment-exact)', async () => {
				// Living directories, the plural, and a file merely NAMED archive: none is in the class.
				const paths = [
					'docs\\dev\\archive-configuration\\configuration-mcp-roo.md',
					'mcps\\internal\\servers\\roo-state-manager\\src\\services\\task-archiver\\TaskArchiver.ts',
					'docs\\meta-analysis\\myia-po-2026\\archives\\2026-03\\INDEX.md',
					'docs\\harness\\archive.md',
					'archive-notes.md'
				];
				mockQdrant.query.mockResolvedValue({
					points: paths.map((filePath, i) => ({ score: 0.80 - i * 0.001, payload: { filePath, codeChunk: `passage ${i}`, startLine: i + 1, endLine: i + 9 } }))
				});

				const result = await handleCodebaseSearch({ query: 'archive notes', workspace: '/ws', limit: 5 });
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.status).toBe('success');
				expect(parsed.results.map((r: any) => r.file_path)).toEqual(paths);
				for (const [i, r] of parsed.results.entries()) expect(r.score).toBeCloseTo(0.80 - i * 0.001, 5);
				expect(parsed.archive_malus_applied).toBeUndefined();
			});
		});

		// ============================================================
		// #2609 V2(b) — defining source vs tools-lists / docs (the :889 probe).
		// Live shape measured 2026-09-28 (po-2025): on a corpus that holds the
		// file, the SAME query returns the defining source rank 1 — the tools-list
		// script 0.2% behind, data/build artifacts malussed below. The production
		// negative on po-2025 is a corpus defect (the hash-resolved collection has
		// no src/tools/roosync chunk at all), not a ranking one. These tests pin
		// the ranking contract the probe checks, plus the doc case (item 3).
		// ============================================================

		describe('handleCodebaseSearch - #2609 V2(b) probe — defining source vs tools-lists (live shape 28/09)', () => {
			beforeEach(() => {
				process.env.EMBEDDING_API_KEY = 'test-key';
				mockQdrant.getCollection.mockResolvedValue({ status: 'green' });
				mockEmbeddingCreate.mockResolvedValue({
					data: [{ embedding: new Array(8).fill(0.1) }]
				});
			});

			afterEach(() => {
				delete process.env.EMBEDDING_API_KEY;
			});

			test('live shape — the defining source leads; the tools-list script stays below; data/build sinks after their malus', async () => {
				// Raw scores = measured response ÷ the malus where one applied, so the
				// ADJUSTED values reproduce the live run (0.7607 / 0.7587 / 0.7484 / — the test
				// file at the malus of the day, ×0.95; 0.6408 since #5820 PR 1, order unchanged —
				// 0.7162 / 0.5914 / 0.5781 / 0.5204 / 0.5185).
				mockQdrant.query.mockResolvedValue({
					points: [
						{ score: 0.7607, payload: { filePath: 'mcps\\internal\\servers\\roo-state-manager\\src\\tools\\roosync\\dashboard.ts', codeChunk: 'export interface DashboardSizes {', startLine: 4173, endLine: 4189 } },
						{ score: 0.7587, payload: { filePath: 'scripts\\validation\\e2e-test-tools.js', codeChunk: "{ name: 'roosync_refresh_dashboard', params: {}, description: 'Refresh dashboard' },", startLine: 50, endLine: 51 } },
						{ score: 0.7484, payload: { filePath: 'mcps\\internal\\servers\\roo-state-manager\\src\\tools\\roosync\\dashboard.ts', codeChunk: '// The dashboard should stay under 50KB thanks to size-based condensation,', startLine: 4779, endLine: 4779 } },
						{ score: 0.7539, payload: { filePath: 'mcps\\internal\\servers\\roo-state-manager\\src\\tools\\roosync\\__tests__\\dashboard.test.ts', codeChunk: "it('auto-condensation triggers based on size, not message count', async () => {", startLine: 677, endLine: 680 } },
						{ score: 0.7885, payload: { filePath: 'docs\\harness\\reference\\superseded-by-closed-issues-audit-table-2026-07-21.json', codeChunk: '"improve(dashboard): condensation status prompt — long-term state memory"', startLine: 10654, endLine: 10654 } },
						{ score: 0.7708, payload: { filePath: 'docs\\harness\\reference\\superseded-by-closed-issues-audit-table-2026-07-21.json', codeChunk: '"title": "improve(dashboard): condensation status prompt"', startLine: 10654, endLine: 10654 } },
						{ score: 0.7434, payload: { filePath: 'mcps\\internal\\servers\\roo-state-manager\\build-out\\tools\\tool-definitions.js', codeChunk: "task_id: { type: 'string', description: 'Required for action=index' },", startLine: 174, endLine: 194 } },
						{ score: 0.7407, payload: { filePath: 'mcps\\internal\\servers\\roo-state-manager\\build-out\\tools\\indexing\\roosync-indexing.tool.d.ts', codeChunk: 'export interface RooSyncIndexingArgs {', startLine: 42, endLine: 88 } }
					]
				});

				const result = await handleCodebaseSearch({
					query: 'dashboard auto-condensation threshold MAX_DASHBOARD_SIZE_BYTES',
					workspace: '/ws',
					limit: 8
				});
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.status).toBe('success');
				const paths = parsed.results.map((r: any) => r.file_path);

				// The defining source leads — above the tools-list script (raw 0.7607 vs
				// 0.7587) and above the two malussed data/build hits that Qdrant ranked
				// FIRST on raw score (0.7885, 0.7708).
				expect(paths[0]).toBe('mcps\\internal\\servers\\roo-state-manager\\src\\tools\\roosync\\dashboard.ts');
				expect(parsed.results[0].score).toBeCloseTo(0.7607, 4);
				expect(paths.indexOf('scripts\\validation\\e2e-test-tools.js')).toBeGreaterThan(0);
				// Both dashboard.ts chunks survive (cap 2) — the second still ahead of the test file.
				expect(paths.filter((p: string) => p.endsWith('roosync\\dashboard.ts'))).toHaveLength(2);
				expect(paths[2]).toBe('mcps\\internal\\servers\\roo-state-manager\\src\\tools\\roosync\\dashboard.ts');
				// #2609 V2 follow-up: the two audit-JSON chunks were BOTH pinned to line
				// 10654 of the same file — same passage stored twice in the live corpus.
				// The overlap merge folds the echo (overlapping_chunks_merged=1): ONE
				// data hit renders, and every rank below shifts up by one.
				expect(paths.filter((p: string) => p.endsWith('audit-table-2026-07-21.json'))).toHaveLength(1);
				expect(parsed.overlapping_chunks_merged).toBe(1);
				// Malus arithmetic agrees with the rendering (single source of truth).
				expect(parsed.results[3].score).toBeCloseTo(0.6408, 4);   // test ×0.85 (#5820 PR 1)
				expect(parsed.results[4].score).toBeCloseTo(0.5914, 4);   // data ×0.75 (single copy)
				expect(parsed.results[5].score).toBeCloseTo(0.5204, 4);   // build ×0.7
				expect(parsed.results[6].score).toBeCloseTo(0.5185, 4);   // build ×0.7
				expect(parsed.test_file_malus_applied).toBe(1);
				expect(parsed.data_file_malus_applied).toBe(1);
				expect(parsed.build_dir_malus_applied).toBe(2);
			});

			test('doc case — a conceptual question keeps the living doc as the answer, untouched by any malus', async () => {
				// #2609 V2(b) dispatch item 3: the source-first levers must never bury
				// the doc when the doc IS the answer. Conceptual intent, no identifier
				// in the query → nothing demotes the guide; the source stays second.
				mockQdrant.query.mockResolvedValue({
					points: [
						{ score: 0.80, payload: { filePath: 'docs\\harness\\reference\\roosync-tools-guide.md', codeChunk: '### Key Actions\n\n| Action | Purpose |\n| `append` | Post an intercom message |', startLine: 198, endLine: 207 } },
						{ score: 0.70, payload: { filePath: 'mcps\\internal\\servers\\roo-state-manager\\src\\tools\\roosync\\dashboard.ts', codeChunk: 'async function handleAppend(dashboard: Dashboard): Promise<void> {', startLine: 3000, endLine: 3020 } }
					]
				});

				const result = await handleCodebaseSearch({ query: 'how to post a message on the workspace dashboard', workspace: '/ws' });
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.status).toBe('success');
				expect(parsed.results[0].file_path).toBe('docs\\harness\\reference\\roosync-tools-guide.md');
				expect(parsed.results[0].score).toBeCloseTo(0.80, 5);
				expect(parsed.archive_malus_applied).toBeUndefined();
				expect(parsed.data_file_malus_applied).toBeUndefined();
				expect(parsed.test_file_malus_applied).toBeUndefined();
			});
		});

		// ============================================================
		// #2609 V2(c)(b) — partial-collection detection at resolution time
		// V2(b) verdict: ws-d2ffdbaa832aed16 was served PARTIAL (883/5013,
		// src/tools/roosync absent) while hash-matching — silence read as coverage.
		// V2(c) exposes `coverage` + `coverage_warning` below a named threshold.
		// ============================================================

		describe('handleCodebaseSearch - partial-collection coverage (#2609 V2(c)(b)/(c))', () => {
			beforeEach(() => {
				clearCoverageCache();
				process.env.EMBEDDING_API_KEY = 'test-key';
				mockQdrant.getCollection.mockResolvedValue({ status: 'green', points_count: 100 });
				mockEmbeddingCreate.mockResolvedValue({
					data: [{ embedding: new Array(8).fill(0.1) }]
				});
				mockQdrant.query.mockResolvedValue({ points: [] });
			});

			afterEach(() => {
				delete process.env.EMBEDDING_API_KEY;
				delete process.env.CODEBASE_COVERAGE_WAIT_MS;
				// Restore the hoisted default so later suites stay deterministic.
				mockReaddirSync.mockReturnValue([]);
			});

			// The exact shape measured on ws-d2ffdbaa832aed16 at V2(b) time
			// (c.5869551111) — the dispatch's named fixture.
			test('evaluateCoverage: 883/5013 → ratio 0.176, below threshold 0.8 (V2(b) fixture)', () => {
				const c = evaluateCoverage(883, 5013);
				expect(c).not.toBeNull();
				expect(c!.indexed_files).toBe(883);
				expect(c!.eligible_files).toBe(5013);
				expect(c!.coverage_ratio).toBeCloseTo(0.176, 2);
				expect(c!.warn_threshold).toBe(0.8);
				expect(c!.below_threshold).toBe(true);
			});

			test('evaluateCoverage: full coverage does not breach the threshold', () => {
				const c = evaluateCoverage(5013, 5013)!;
				expect(c.coverage_ratio).toBe(1);
				expect(c.below_threshold).toBe(false);
			});

			test('evaluateCoverage: null on an undecidable denominator', () => {
				expect(evaluateCoverage(883, 0)).toBeNull();
				expect(evaluateCoverage(Number.NaN, 10)).toBeNull();
			});

			test('response carries coverage + coverage_warning when the collection is partial (mocked scroll + disk)', async () => {
				// 2 distinct indexed files, 10 eligible on disk → 0.2 < 0.8.
				mockQdrant.scroll.mockResolvedValue({
					points: [
						{ payload: { filePath: 'src/a.ts' } },
						{ payload: { filePath: 'src/b.ts' } }
					]
				});
				mockReaddirSync.mockImplementation(() => Array.from({ length: 10 }, (_, i) => ({
					name: `file${i}.ts`,
					isDirectory: () => false,
					isFile: () => true
				})));

				const result = await handleCodebaseSearch({
					query: 'coverage probe',
					workspace: '/ws/v2c-partial'
				});
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.status).toBe('success');
				expect(parsed.coverage).toBeDefined();
				expect(parsed.coverage.indexed_files).toBe(2);
				expect(parsed.coverage.eligible_files).toBe(10);
				expect(parsed.coverage.coverage_ratio).toBe(0.2);
				expect(parsed.coverage.below_threshold).toBe(true);
				expect(parsed.coverage_warning).toContain('PARTIAL');
				expect(parsed.coverage_warning).toContain('/10');
			});

			test('full coverage: coverage block present, no coverage_warning', async () => {
				mockQdrant.scroll.mockResolvedValue({
					points: [
						{ payload: { filePath: 'a.ts' } },
						{ payload: { filePath: 'b.ts' } }
					]
				});
				mockReaddirSync.mockImplementation(() => [
					{ name: 'a.ts', isDirectory: () => false, isFile: () => true },
					{ name: 'b.ts', isDirectory: () => false, isFile: () => true },
					{ name: 'node_modules', isDirectory: () => true, isFile: () => false }
				]);

				const result = await handleCodebaseSearch({
					query: 'coverage probe',
					workspace: '/ws/v2c-full'
				});
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.status).toBe('success');
				expect(parsed.coverage.coverage_ratio).toBe(1);
				expect(parsed.coverage.below_threshold).toBe(false);
				expect(parsed.coverage_warning).toBeUndefined();
			});

			test('no coverage block when the workspace is not on disk (denominator undecidable)', async () => {
				mockQdrant.scroll.mockResolvedValue({
					points: [{ payload: { filePath: 'a.ts' } }]
				});
				mockReaddirSync.mockImplementation(() => {
					throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
				});

				const result = await handleCodebaseSearch({
					query: 'coverage probe',
					workspace: '/ws/v2c-nodisk'
				});
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.status).toBe('success');
				expect(parsed.coverage).toBeUndefined();
				expect(parsed.coverage_warning).toBeUndefined();
			});

			test('coverage is cached per collection: a second search does not re-scroll', async () => {
				mockQdrant.scroll.mockResolvedValue({
					points: [{ payload: { filePath: 'a.ts' } }]
				});
				mockReaddirSync.mockImplementation(() => [
					{ name: 'a.ts', isDirectory: () => false, isFile: () => true },
					{ name: 'b.ts', isDirectory: () => false, isFile: () => true }
				]);

				await handleCodebaseSearch({ query: 'one', workspace: '/ws/v2c-cache' });
				await handleCodebaseSearch({ query: 'two', workspace: '/ws/v2c-cache' });
				// #2609 q3: variant selection now samples liveness (one payload-only scroll
				// per candidate). The property under test is the COVERAGE cache, so count
				// coverage scrolls only — they ask for ['filePath'], the probe for
				// ['pathSegments','filePath'].
				// #4863: a THIRD scroll consumer exists — the ws-writer sentinel probe,
				// which asks for the whole payload (no include list). Naming the subject
				// precisely ('filePath' without 'pathSegments') keeps the counter honest
				// instead of counting every scroll that is not the liveness probe.
				const coverageScrolls = mockQdrant.scroll.mock.calls.filter(
					([, opts]: any[]) => isCoverageScroll(opts)
				).length;
				expect(coverageScrolls).toBe(1);
			});

			// #4352: the count scrolls every point (12-14 s on 486k points, ai-01 25/10) and
			// used to run before the embedding — every search after the TTL waited for it.
			test('a slow coverage count does not hold the search: pending now, from cache next time (#4352)', async () => {
				process.env.CODEBASE_COVERAGE_WAIT_MS = '20';
				let releaseScroll!: (v: any) => void;
				// #2609 q3: the variant liveness probe also scrolls. Resolve it instantly and
				// hang the COVERAGE scroll specifically, which is what this test measures.
				mockQdrant.scroll.mockImplementation((_coll: string, opts: any) =>
					isCoverageScroll(opts)
						? new Promise(r => { releaseScroll = r; })
						: Promise.resolve({ points: [] }));
				mockReaddirSync.mockImplementation(() => [
					{ name: 'a.ts', isDirectory: () => false, isFile: () => true },
					{ name: 'b.ts', isDirectory: () => false, isFile: () => true }
				]);

				const first = JSON.parse((await handleCodebaseSearch({ query: 'slow count', workspace: '/ws/4352-slow' })).content[0].text);
				expect(first.status).toBe('success');
				expect(first.coverage_pending).toBe(true);
				expect(first.coverage).toBeUndefined();

				releaseScroll({ points: [{ payload: { filePath: 'a.ts' } }] });
				await new Promise(r => setTimeout(r, 0));

				const second = JSON.parse((await handleCodebaseSearch({ query: 'after count', workspace: '/ws/4352-slow' })).content[0].text);
				expect(second.coverage_pending).toBeUndefined();
				expect(second.coverage.indexed_files).toBe(1);
				expect(second.coverage.eligible_files).toBe(2);
				const coverageScrolls = mockQdrant.scroll.mock.calls.filter(
					([, opts]: any[]) => isCoverageScroll(opts)
				).length;
				expect(coverageScrolls).toBe(1);
			});

			test('concurrent searches on one collection share one coverage count (#4352)', async () => {
				process.env.CODEBASE_COVERAGE_WAIT_MS = '20';
				let releaseScroll!: (v: any) => void;
				// #2609 q3: hang the coverage scroll only; the liveness probe resolves at once.
				mockQdrant.scroll.mockImplementation((_coll: string, opts: any) =>
					isCoverageScroll(opts)
						? new Promise(r => { releaseScroll = r; })
						: Promise.resolve({ points: [] }));
				mockReaddirSync.mockImplementation(() => [
					{ name: 'a.ts', isDirectory: () => false, isFile: () => true }
				]);

				const [a, b] = await Promise.all([
					handleCodebaseSearch({ query: 'first', workspace: '/ws/4352-shared' }),
					handleCodebaseSearch({ query: 'second', workspace: '/ws/4352-shared' })
				]);
				expect(JSON.parse(a.content[0].text).coverage_pending).toBe(true);
				expect(JSON.parse(b.content[0].text).coverage_pending).toBe(true);
				const coverageScrolls = mockQdrant.scroll.mock.calls.filter(
					([, opts]: any[]) => isCoverageScroll(opts)
				).length;
				expect(coverageScrolls).toBe(1);
				releaseScroll({ points: [] });
			});

			// #5641: the count walked every point of the collection, 256 at a time and up to 1,200
			// requests, in every process; past the cap it returned a partial count as a real one.
			describe('how the indexed files are counted (#5641)', () => {
				const filePathIndex = (points: number) => ({ filePath: { data_type: 'keyword', points } });
				const coverageScrolls = () => mockQdrant.scroll.mock.calls.filter(([, opts]: any[]) => isCoverageScroll(opts));
				const search = async (workspace: string) =>
					JSON.parse((await handleCodebaseSearch({ query: 'count probe', workspace })).content[0].text);

				beforeEach(() => {
					mockQdrant.facet.mockReset();
					mockQdrant.scroll.mockReset();
					mockQdrant.scroll.mockResolvedValue({ points: [] });
					mockReaddirSync.mockImplementation(() => ['a.ts', 'b.ts', 'c.ts', 'd.ts'].map(name => (
						{ name, isDirectory: () => false, isFile: () => true })));
				});

				test('a filePath index: one facet request, no walk, whatever the size', async () => {
					mockQdrant.getCollection.mockResolvedValue({ status: 'green', points_count: 880_945, payload_schema: filePathIndex(880_943) });
					mockQdrant.facet.mockResolvedValue({ hits: [{ value: 'a.ts', count: 9 }, { value: 'b.ts', count: 2 }] });

					const parsed = await search('/ws/5641-facet');
					expect(parsed.coverage).toMatchObject({ indexed_files: 2, eligible_files: 4, coverage_ratio: 0.5 });
					expect(parsed.coverage_unmeasured).toBeUndefined();
					expect(mockQdrant.facet).toHaveBeenCalledTimes(1);
					expect(coverageScrolls()).toHaveLength(0);
				});

				test('no index on a large collection: no walk, no ratio, no PARTIAL warning, and the reason', async () => {
					mockQdrant.getCollection.mockResolvedValue({ status: 'green', points_count: 880_945, payload_schema: {} });

					const parsed = await search('/ws/5641-large');
					expect(parsed.coverage).toBeUndefined();
					expect(parsed.coverage_warning).toBeUndefined();
					expect(parsed.coverage_unmeasured).toContain('880945 points');
					expect(coverageScrolls()).toHaveLength(0);
				});

				test('an index still being built is not counted on', async () => {
					mockQdrant.getCollection.mockResolvedValue({ status: 'yellow', points_count: 1000, payload_schema: filePathIndex(300) });

					const parsed = await search('/ws/5641-building');
					expect(parsed.coverage).toBeUndefined();
					expect(parsed.coverage_unmeasured).toContain('300 of 1000');
					expect(mockQdrant.facet).not.toHaveBeenCalled();
				});

				test('a walk that does not reach the end stops at 5 requests and yields no count', async () => {
					mockQdrant.scroll.mockResolvedValue({ points: [{ payload: { filePath: 'a.ts' } }], next_page_offset: 'more' });

					const parsed = await search('/ws/5641-endless');
					expect(coverageScrolls()).toHaveLength(5);
					expect(parsed.coverage).toBeUndefined();
					expect(parsed.coverage_unmeasured).toBeDefined();
				});

				test('a failed count is remembered: the next search does not start it again', async () => {
					mockQdrant.getCollection.mockResolvedValue({ status: 'green', points_count: 500, payload_schema: filePathIndex(500) });
					mockQdrant.facet.mockRejectedValue(new Error('Internal Server Error'));

					const first = await search('/ws/5641-failed');
					const second = await search('/ws/5641-failed');
					expect(first.status).toBe('success');
					expect(first.coverage_unmeasured).toContain('Internal Server Error');
					expect(second.coverage_unmeasured).toContain('Internal Server Error');
					expect(mockQdrant.facet).toHaveBeenCalledTimes(1);
				});

				// #5877: the ws-writer keeps one `type: metadata` checkpoint per file
				// (source rsm-ws-writer-cache) carrying the file's filePath with forward
				// slashes where content points carry native separators. Counted, every
				// file read twice: coverage ≈ 2 on five ai-01 workspaces (27/12), and a
				// half-empty index passed for complete. The count must ignore them.
				describe('the count ignores metadata points (#5877)', () => {
					const contentPaths = Array.from({ length: 9 }, (_, i) => `src\\f${i}.ts`);
					const checkpointPaths = contentPaths.map(p => p.replace(/\\/g, '/'));
					const contentPoints = contentPaths.map(filePath => ({ payload: { filePath } }));
					const checkpointPoints = checkpointPaths.map(filePath => ({
						payload: { filePath, type: 'metadata', source: 'rsm-ws-writer-cache' }
					}));
					/** True when a request excludes `type: metadata` the way the count must. */
					const excludesMetadata = (filter: any): boolean =>
						!!filter?.must_not?.some((c: any) => c?.key === 'type' && c?.match?.value === 'metadata');

					beforeEach(() => {
						// 20 eligible files on disk, 9 indexed with content: 0.45, below 0.8.
						mockReaddirSync.mockImplementation(() => Array.from({ length: 20 }, (_, i) => (
							{ name: `f${i}.ts`, isDirectory: () => false, isFile: () => true })));
					});

					test('facet path: 9 content files each with their checkpoint read 9, not 18 → PARTIAL', async () => {
						mockQdrant.getCollection.mockResolvedValue({ status: 'green', points_count: 18, payload_schema: filePathIndex(18) });
						mockQdrant.facet.mockImplementation(((_c: string, opts: any) => ({
							hits: (excludesMetadata(opts.filter) ? contentPaths : [...contentPaths, ...checkpointPaths])
								.map(value => ({ value, count: 1 })),
						})));

						const parsed = await search('/ws/5877-facet');
						expect(parsed.coverage).toMatchObject({ indexed_files: 9, eligible_files: 20, coverage_ratio: 0.45, below_threshold: true });
						expect(parsed.coverage_warning).toContain('PARTIAL');
						expect(excludesMetadata(mockQdrant.facet.mock.calls[0][1].filter)).toBe(true);
					});

					test('scroll path: the same collection without a filePath index reads 9 files, not 18 → PARTIAL', async () => {
						mockQdrant.getCollection.mockResolvedValue({ status: 'green', points_count: 18, payload_schema: {} });
						mockQdrant.scroll.mockImplementation((_c: string, opts: any) => {
							if (!isCoverageScroll(opts)) return Promise.resolve({ points: [] });
							const points = excludesMetadata(opts.filter)
								? contentPoints
								: [...contentPoints, ...checkpointPoints];
							return Promise.resolve({ points });
						});

						const parsed = await search('/ws/5877-scroll');
						expect(parsed.coverage_unmeasured).toBeUndefined();
						expect(parsed.coverage).toMatchObject({ indexed_files: 9, eligible_files: 20, coverage_ratio: 0.45, below_threshold: true });
						expect(parsed.coverage_warning).toContain('PARTIAL');
						const coverageScroll = coverageScrolls()[0]?.[1];
						expect(excludesMetadata(coverageScroll?.filter)).toBe(true);
					});
				});
			});

			test('served_build pins the running build dir on every success response (#2609 V2(c)(c))', async () => {
				mockQdrant.scroll.mockResolvedValue({ points: [] });

				const result = await handleCodebaseSearch({
					query: 'served build probe',
					workspace: '/ws/v2c-build'
				});
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.status).toBe('success');
				expect(typeof parsed.served_build).toBe('string');
				expect(parsed.served_build.length).toBeGreaterThan(0);
			});

			test('getServedBuildId: deterministic, never empty', () => {
				const id = getServedBuildId();
				expect(typeof id).toBe('string');
				expect(id.length).toBeGreaterThan(0);
				expect(getServedBuildId()).toBe(id);
			});

			// #2609 V2(c)(b) follow-up (ai-01, 2026-09-30): the denominator must mirror
			// the Roo/Zoo indexer's DIRS_TO_IGNORE — every hidden dir (the ".*" pattern),
			// its explicit names, its two path patterns — while COUNTING compiled dirs
			// (build/, build-<hash>/, build-out/) the indexer does index. Measured on
			// D:/roo-extensions: .claude/worktrees/** alone was 47% of the old denominator
			// (8390/17992 files, 3 agent worktrees) yet ZERO dotdir paths exist in the
			// corpus — coverage read 0.348 where the indexer-aligned ratio is ~0.60.
			test('denominator mirrors the indexer: hidden dirs skipped, build dirs counted, target/dependency pair skipped', async () => {
				mockQdrant.scroll.mockResolvedValue({ points: [{ payload: { filePath: 'a.ts' } }] });
				const F = (name: string) => ({ name, isDirectory: () => false, isFile: () => true });
				const D = (name: string) => ({ name, isDirectory: () => true, isFile: () => false });
				mockReaddirSync.mockImplementation((p: any) => {
					const n = String(p).replace(/\\/g, '/');
					if (n.endsWith('/target')) return [D('dependency')];
					if (n.endsWith('/dependency')) return [F('dep.java')];
					if (n.endsWith('/build-out')) return [F('compiled.js')];
					if (n.endsWith('.claude/worktrees/wt1')) return [F('file.ts')];
					// Root listing — also served for any UNEXPECTED directory: a wrongly
					// descended skip-dir replays this listing and breaks the exact count.
					return [F('a.ts'), D('.claude'), D('build-out'), D('target'), D('node_modules')];
				});

				const result = await handleCodebaseSearch({ query: 'walk probe', workspace: '/ws/v2f-walk' });
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.status).toBe('success');
				// Eligible = a.ts (root) + compiled.js (build-out IS indexed by Roo).
				// NOT eligible: .claude/** (hidden — never indexed, worktrees included),
				// node_modules, target/dependency (indexer path-pattern skip).
				expect(parsed.coverage.eligible_files).toBe(2);
				expect(parsed.coverage.indexed_files).toBe(1);
				expect(parsed.coverage.coverage_ratio).toBe(0.5);
				expect(parsed.coverage_warning).toContain('PARTIAL');
			});

			// #4352: Zoo 3.92 filters on its own extension list — no .ps1, .sh, .yml, .mjs,
			// .cjs, .sql — and does index .html, .txt, .css. Counting the former read
			// roo-extensions as 0.593 « PARTIAL » and told every seat to re-index.
			test('denominator counts only the extensions Zoo indexes (#4352)', async () => {
				mockQdrant.scroll.mockResolvedValue({
					points: ['a.ts', 'page.html', 'notes.txt'].map(filePath => ({ payload: { filePath } }))
				});
				const F = (name: string) => ({ name, isDirectory: () => false, isFile: () => true });
				mockReaddirSync.mockImplementation(() => [
					F('a.ts'), F('page.html'), F('notes.txt'),
					F('deploy.ps1'), F('run.sh'), F('ci.yml'), F('ci.yaml'), F('tool.mjs'), F('tool.cjs'), F('schema.sql')
				]);

				const parsed = JSON.parse((await handleCodebaseSearch({ query: 'ext probe', workspace: '/ws/4352-ext' })).content[0].text);
				expect(parsed.status).toBe('success');
				expect(parsed.coverage.eligible_files).toBe(3);
				expect(parsed.coverage.coverage_ratio).toBe(1);
				expect(parsed.coverage_warning).toBeUndefined();
			});

			// #4352: Zoo's ripgrep listing honours .gitignore. On ai-01 the walk counted 10,856
			// files where git sees 7,604, and 7,017 of the 7,018 indexed files are git-visible.
			test('in a git workspace the denominator is the git-visible set, not the disk walk (#4352)', async () => {
				mockQdrant.scroll.mockResolvedValue({
					points: ['src/a.ts', 'src/b.ts', 'mcps/internal/src/c.ts'].map(filePath => ({ payload: { filePath } }))
				});
				// #2609: same population as the `ws-` writer — the parent's files plus the
				// populated first-hand submodule (listed as a gitlink), no other submodule.
				const gitByRepo = (root: string, tracked: string[], untracked: string[]) =>
					(_cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout?: string) => void) =>
						(args.includes('--others') ? cb(null, untracked) : cb(null, tracked.join('\0') + (tracked.length ? '\0' : '')));
				mockExecFile.mockImplementation((_cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout?: string) => void) => {
					const root = args[1];
					if (root === '/ws/4352-git') return gitByRepo(root, ['src/a.ts', 'src/b.ts', 'mcps/internal', 'roo-code', 'scripts/x.ps1', '.claude/rules/r.md', 'node_modules/p/i.js'], 'notes.txt\0')(_cmd, args, _opts, cb);
					if (root === join('/ws/4352-git', 'mcps/internal')) return gitByRepo(root, ['src/c.ts'], '')(_cmd, args, _opts, cb);
					cb(Object.assign(new Error(`unexpected repo ${root}`), { code: 'ENOENT' }));
				});
				// The walk would see 50 gitignored files: it must not be consulted.
				mockReaddirSync.mockImplementation(() => Array.from({ length: 50 }, (_, i) => ({ name: `ignored${i}.ts`, isDirectory: () => false, isFile: () => true })));
				try {
					const parsed = JSON.parse((await handleCodebaseSearch({ query: 'git probe', workspace: '/ws/4352-git' })).content[0].text);
					expect(parsed.status).toBe('success');
					// Eligible: src/a.ts, src/b.ts, mcps/internal/src/c.ts (first-hand submodule), notes.txt (untracked, not ignored).
					// Not eligible: .ps1 (extension), .claude/** (hidden), node_modules/**; roo-code (gitlink, not first-hand) is not recursed.
					expect(parsed.coverage.eligible_files).toBe(4);
					expect(parsed.coverage.indexed_files).toBe(3);
					expect(parsed.coverage.coverage_ratio).toBe(0.75);
					const gitCalls = mockExecFile.mock.calls.map(c => (c[1] as string[]).join(' '));
					expect(gitCalls).toContain('-C /ws/4352-git ls-files -z');
					expect(gitCalls).toContain('-C /ws/4352-git ls-files --others --exclude-standard -z');
					expect(gitCalls).toContain(`-C ${join('/ws/4352-git', 'mcps/internal')} ls-files -z`);
					// the reference checkout is never listed
					expect(gitCalls.some(c => c.includes('roo-code ls-files'))).toBe(false);
					expect(gitCalls.some(c => c.includes('--recurse-submodules'))).toBe(false);
				} finally {
					mockExecFile.mockImplementation(gitFails);
				}
			});

			// #4352 (a1): Zoo never indexes .ps1/.mjs/.sh/.yml nor hidden dirs, so no ranking can
			// return them; the response names them so an agent does not read silence as absence.
			test('a git workspace reports the files Zoo never indexes, at the top level (#4352 a1)', async () => {
				mockQdrant.scroll.mockResolvedValue({ points: [{ payload: { filePath: 'src/a.ts' } }] });
				mockExecFile.mockImplementation((_cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout?: string) => void) =>
					args.includes('--others')
						? cb(null, '')
						: cb(null, ['src/a.ts', 'scripts/x.ps1', 'scripts/y.ps1', 'tools/read.mjs', '.claude/rules/r.md',
							'docs/img/a.png', 'node_modules/p/i.ps1'].join('\0') + '\0'));
				try {
					const parsed = JSON.parse((await handleCodebaseSearch({ query: 'blind probe', workspace: '/ws/4352-blind' })).content[0].text);
					expect(parsed.status).toBe('success');
					expect(parsed.coverage.eligible_files).toBe(1);
					// The png (binary) and node_modules/** (skipped by name) are not blind spots.
					expect(parsed.not_indexed_by_design.files).toBe(4);
					expect(parsed.not_indexed_by_design.kinds).toEqual({ '.ps1': 2, '.mjs': 1, 'hidden-dir': 1 });
					expect(parsed.not_indexed_by_design.hint).toContain('Grep');
					// Lifted out of the coverage block, never reported twice.
					expect(parsed.coverage.not_indexed_by_design).toBeUndefined();
				} finally {
					mockExecFile.mockImplementation(gitFails);
				}
			});

			test('a workspace that is not a git checkout reports no blind spots (#4352 a1)', async () => {
				mockQdrant.scroll.mockResolvedValue({ points: [{ payload: { filePath: 'a.ts' } }] });
				mockReaddirSync.mockImplementation(() => ['a.ts', 'x.ps1'].map(name => ({ name, isDirectory: () => false, isFile: () => true })));

				const parsed = JSON.parse((await handleCodebaseSearch({ query: 'no-git probe', workspace: '/ws/4352-nogit' })).content[0].text);
				expect(parsed.status).toBe('success');
				expect(parsed.coverage.eligible_files).toBe(1);
				expect(parsed.not_indexed_by_design).toBeUndefined();
			});

			test('the PARTIAL warning names the writing seat, not a local re-index (#4352)', async () => {
				mockQdrant.scroll.mockResolvedValue({ points: [{ payload: { filePath: 'a.ts' } }] });
				mockReaddirSync.mockImplementation(() => ['a.ts', 'b.ts', 'c.ts'].map(name => ({ name, isDirectory: () => false, isFile: () => true })));

				const parsed = JSON.parse((await handleCodebaseSearch({ query: 'warn probe', workspace: '/ws/4352-warn' })).content[0].text);
				expect(parsed.coverage_warning).toContain('PARTIAL');
				expect(parsed.coverage_warning).toContain('the seat that writes this collection');
				expect(parsed.coverage_warning).not.toContain('on this machine');
			});
		});

		// ============================================================
		// #2609/#2554 L1 — content-based collection matching (hash-mismatch fallback)
		// Root cause: the workspace path hash is fragile cross-agent; when no hash variant
		// matches, the right ws-* collection is identified by its indexed top-level dirs vs
		// the workspace's actual directory structure on disk.
		// ============================================================

		describe('handleCodebaseSearch - content-based collection matching (#2609/#2554 L1)', () => {
			beforeEach(() => {
				process.env.EMBEDDING_API_KEY = 'test-key';
				mockEmbeddingCreate.mockResolvedValue({
					data: [{ embedding: new Array(8).fill(0.1) }]
				});
			});

			afterEach(() => {
				delete process.env.EMBEDDING_API_KEY;
			});

			test('hash miss + strict content-match found → serves results with collection_resolved_by=content-match', async () => {
				// Workspace signature: real dirs on disk, incl. discriminant 'roo-code' + 'mcps'.
				mockReaddirSync.mockReturnValue([
					{ name: 'roo-code', isDirectory: () => true },
					{ name: 'mcps', isDirectory: () => true },
					{ name: 'roo-config', isDirectory: () => true },
					{ name: 'docs', isDirectory: () => true },
					{ name: 'a-file.txt', isDirectory: () => false }
				]);
				mockQdrant.getCollections.mockResolvedValue({
					collections: [{ name: 'ws-contentmatched' }, { name: 'ws-unrelated' }]
				});
				mockQdrant.getCollection.mockImplementation(async (name: string) => {
					if (name === 'ws-contentmatched') return { points_count: 9000, status: 'green' };
					if (name === 'ws-unrelated') return { points_count: 100, status: 'green' };
					throw new Error('not found');
				});
				mockQdrant.scroll.mockImplementation(async (name: string) => {
					if (name === 'ws-contentmatched') {
						// A real collection indexes many top-level dirs. Signature should overlap
						// strongly with the workspace dirs (roo-code, mcps, roo-config, docs).
						return { points: [
							{ payload: { pathSegments: { '0': 'mcps' } } },
							{ payload: { pathSegments: { '0': 'roo-code' } } },
							{ payload: { pathSegments: { '0': 'roo-config' } } },
							{ payload: { pathSegments: { '0': 'docs' } } },
							{ payload: { pathSegments: { '0': 'mcps' } } }
						] };
					}
					return { points: Array.from({ length: 5 }, () => ({
						payload: { pathSegments: { '0': 'src', '1': 'lib' } }
					})) };
				});
				mockQdrant.query.mockResolvedValue({
					points: [{
						score: 0.82,
						payload: { filePath: 'mcps/internal/foo.ts', codeChunk: 'export const foo = 1', startLine: 1, endLine: 2 }
					}]
				});

				const result = await handleCodebaseSearch({ query: 'foo', workspace: '/roo-ext' });
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.status).toBe('success');
				expect(parsed.collection).toBe('ws-contentmatched');
				expect(parsed.collection_resolved_by).toBe('content-match');
				expect(parsed.content_match.jaccard).toBeGreaterThanOrEqual(0.6);
				// #2609 follow-up: the accepting criterion is named in the response — a
				// reader must not re-derive the gate to interpret a low jaccard.
				expect(parsed.content_match.accepted_via).toBe('jaccard');
				expect(parsed.content_match.shared_discriminant_dirs).toBeGreaterThanOrEqual(1);
				expect(parsed.results[0].file_path).toBe('mcps/internal/foo.ts');
			});

			test('hash miss + 0 strict content-match → honest diagnostic with collection_signatures', async () => {
				// Workspace dirs all generic → no discriminant possible → strict gate fails.
				mockReaddirSync.mockReturnValue([
					{ name: 'src', isDirectory: () => true },
					{ name: 'docs', isDirectory: () => true },
					{ name: 'tests', isDirectory: () => true }
				]);
				mockQdrant.getCollections.mockResolvedValue({
					collections: [{ name: 'ws-someone' }]
				});
				// Force hash miss: getCollection throws for hash variants, succeeds only for the real candidate.
				mockQdrant.getCollection.mockImplementation(async (name: string) => {
					if (name === 'ws-someone') return { points_count: 500, status: 'green' };
					throw new Error('not found');
				});
				mockQdrant.scroll.mockResolvedValue({
					points: [{ payload: { pathSegments: { '0': 'src' } } }]
				});

				const result = await handleCodebaseSearch({ query: 'x', workspace: '/generic-ws' });
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.status).toBe('collection_not_found');
				expect(parsed.content_match_attempted).toBe(true);
				expect(parsed.collection_signatures).toBeDefined();
				// Discriminant gate: src/docs/tests all generic → must NOT serve a query.
				expect(mockQdrant.query).not.toHaveBeenCalled();
			});

			// #3174 (defect 4): the worktree/hash-mismatch path leaves workspaceSignature
			// null, and the old payload rendered collection_signatures ONLY when the
			// workspace dirs could be read — so exactly the caller who most needs to
			// self-identify (their hash mismatched, their dirs are unreadable to us) got
			// a bare collection list with no directory hints. top_dirs now rides on every
			// existing_collections entry unconditionally.
			test('existing_collections entries carry top_dirs even when the workspace dirs could not be read (#3174 defect 4)', async () => {
				// Workspace root unreadable (unmounted drive / worktree hash mismatch) →
				// workspaceSignature null → content-match skipped entirely.
				mockReaddirSync.mockImplementation(() => {
					throw new Error('ENOENT: no such file or directory');
				});
				mockQdrant.getCollections.mockResolvedValue({
					collections: [{ name: 'ws-someone' }]
				});
				mockQdrant.getCollection.mockImplementation(async (name: string) => {
					if (name === 'ws-someone') return { points_count: 500, status: 'green' };
					throw new Error('not found');
				});
				mockQdrant.scroll.mockResolvedValue({
					points: [{ payload: { pathSegments: { '0': 'mcps', '1': 'internal' } } }]
				});

				const result = await handleCodebaseSearch({ query: 'x', workspace: '/unmounted-ws' });
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.status).toBe('collection_not_found');
				// The legacy shape stays empty when the workspace dirs were unreadable…
				expect(parsed.collection_signatures).toEqual({});
				// …but every diagnostic entry carries its indexed top-level dirs, so the
				// caller can match them against directories they can list themselves.
				expect(parsed.existing_collections).toHaveLength(1);
				expect(parsed.existing_collections[0].collection).toBe('ws-someone');
				expect(parsed.existing_collections[0].top_dirs).toEqual(['mcps']);
				expect(mockQdrant.scroll).toHaveBeenCalledWith('ws-someone', expect.objectContaining({
					// #2609 grain 3: filePath joined the payload include — the same scroll
					// now also samples relative paths for the liveness preference.
					with_payload: { include: ['pathSegments', 'filePath'] }
				}));
			});

			// The diagnostic used to state ONLY the Jaccard arm ("Jaccard >= 0.6 with a
			// discriminant dir required") while the code accepts a SECOND path since
			// #2554/#2766: overlap >= 0.6 with >=2 shared discriminant dirs. A caller whose
			// workspace has exactly 1 discriminant dir and high overlap was told a rule its
			// input satisfied — so the tool read as lying, and the real requirement (a
			// SECOND discriminant dir) was undiscoverable from the failure itself.
			test('the failure diagnostic states the acceptance rule the code actually applies', async () => {
				mockReaddirSync.mockReturnValue([
					{ name: 'src', isDirectory: () => true },
					{ name: 'docs', isDirectory: () => true },
					{ name: 'tests', isDirectory: () => true }
				]);
				mockQdrant.getCollections.mockResolvedValue({ collections: [{ name: 'ws-someone' }] });
				mockQdrant.getCollection.mockImplementation(async (name: string) => {
					if (name === 'ws-someone') return { points_count: 500, status: 'green' };
					throw new Error('not found');
				});
				mockQdrant.scroll.mockResolvedValue({
					points: [{ payload: { pathSegments: { '0': 'src' } } }]
				});

				const result = await handleCodebaseSearch({ query: 'x', workspace: '/generic-ws' });
				const parsed = JSON.parse(result.content[0].text);

				// Both arms must be named, or the caller cannot diagnose the overlap path.
				expect(parsed.message).toMatch(/Jaccard/);
				expect(parsed.message).toMatch(/overlap/i);
				// The overlap arm needs TWO discriminant dirs — the single most misleading
				// omission of the old wording, which said "a discriminant dir required".
				expect(parsed.message).toMatch(/2 shared discriminant dirs/);
				// Thresholds are exposed per arm, not as one anonymous number.
				expect(parsed.content_match_jaccard_threshold).toBe(0.6);
				expect(parsed.content_match_overlap_threshold).toBe(0.6);
				expect(parsed.content_match_discriminant_dirs_required)
					.toEqual({ jaccard_path: 1, overlap_path: 2 });
			});

			test('hash miss + readdir fails (workspace unmounted) → skip content-match, no crash', async () => {
				mockReaddirSync.mockImplementation(() => { throw new Error('ENOENT'); });
				mockQdrant.getCollections.mockResolvedValue({
					collections: [{ name: 'ws-anything' }]
				});
				// Force hash miss: getCollection throws for hash variants, succeeds only for the real candidate.
				mockQdrant.getCollection.mockImplementation(async (name: string) => {
					if (name === 'ws-anything') return { points_count: 50, status: 'green' };
					throw new Error('not found');
				});

				const result = await handleCodebaseSearch({ query: 'x', workspace: '/unmounted' });
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.status).toBe('collection_not_found');
				expect(parsed.workspace_signature).toBeNull();
				// #3174 (defect 4) updated this contract: the signature scrolls now run
				// unconditionally to populate top_dirs on every existing_collections entry —
				// content-matching stays skipped (null signature), but the diagnostic still
				// lets an unmounted-worktree caller self-identify. Payload-only calls.
				expect(mockQdrant.scroll).toHaveBeenCalledWith('ws-anything', expect.objectContaining({
					// #2609 grain 3: payload contract extended with filePath (liveness sample).
					with_payload: { include: ['pathSegments', 'filePath'] }
				}));
			});

			test('hash miss + multiple candidates → strict match picks highest Jaccard, rejects low-overlap', async () => {
				mockReaddirSync.mockReturnValue([
					{ name: 'roo-code', isDirectory: () => true },
					{ name: 'mcps', isDirectory: () => true },
					{ name: 'docs', isDirectory: () => true }
				]);
				mockQdrant.getCollections.mockResolvedValue({
					collections: [{ name: 'ws-high' }, { name: 'ws-low' }]
				});
				mockQdrant.getCollection.mockImplementation(async (name: string) => {
					if (name === 'ws-high') return { points_count: 8000, status: 'green' };
					if (name === 'ws-low') return { points_count: 200, status: 'green' };
					throw new Error('not found');
				});
				mockQdrant.scroll.mockImplementation(async (name: string) => {
					if (name === 'ws-high') {
						return { points: [
							{ payload: { pathSegments: { '0': 'roo-code' } } },
							{ payload: { pathSegments: { '0': 'mcps' } } }
						] };
					}
					return { points: [{ payload: { pathSegments: { '0': 'docs' } } }] };
				});
				mockQdrant.query.mockResolvedValue({
					points: [{ score: 0.7, payload: { filePath: 'roo-code/x.ts', codeChunk: 'x', startLine: 1, endLine: 1 } }]
				});

				const result = await handleCodebaseSearch({ query: 'x', workspace: '/multi-ws' });
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.status).toBe('success');
				expect(parsed.collection).toBe('ws-high');
				expect(parsed.collection_resolved_by).toBe('content-match');
				expect(parsed.collection).not.toBe('ws-low');
			});

			test('hash miss + accepting candidate ranked beyond the old cap (rank 12) → still found and served', async () => {
				// CoursIA-2 fleet finding (2026-09-20, po-203 cross-workspace [TASK]): the only
				// accepting collections sat at ranks 12-13 of 62 by points_count — under
				// CONTENT_MATCH_MAX_CANDIDATES=10 the fallback never probed them and the tool
				// reported collection_not_found for a workspace whose content IS indexed (under
				// sibling-clone hashes). The cap must cover the whole realistic candidate set.
				mockReaddirSync.mockReturnValue([
					{ name: 'roo-code', isDirectory: () => true },
					{ name: 'mcps', isDirectory: () => true },
					{ name: 'docs', isDirectory: () => true }
				]);
				// 12 collections with strictly descending points_count: the ONLY accepting one
				// is the smallest = probed LAST (rank 12).
				const names = Array.from({ length: 12 }, (_, i) => `ws-c${String(i + 1).padStart(2, '0')}`);
				mockQdrant.getCollections.mockResolvedValue({ collections: names.map(name => ({ name })) });
				mockQdrant.getCollection.mockImplementation(async (name: string) => {
					const idx = names.indexOf(name);
					if (idx === -1) throw new Error('not found'); // hash variants miss
					return { points_count: (12 - idx) * 1000, status: 'green' };
				});
				mockQdrant.scroll.mockImplementation(async (name: string) => {
					if (name === 'ws-c12') {
						return { points: [
							{ payload: { pathSegments: { '0': 'roo-code' } } },
							{ payload: { pathSegments: { '0': 'mcps' } } },
							{ payload: { pathSegments: { '0': 'docs' } } }
						] };
					}
					return { points: [{ payload: { pathSegments: { '0': 'elsewhere' } } }] };
				});
				mockQdrant.query.mockResolvedValue({
					points: [{ score: 0.8, payload: { filePath: 'roo-code/z.ts', codeChunk: 'z', startLine: 1, endLine: 1 } }]
				});

				const result = await handleCodebaseSearch({ query: 'z', workspace: '/fleet-ws' });
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.status).toBe('success');
				expect(parsed.collection).toBe('ws-c12');
				expect(parsed.collection_resolved_by).toBe('content-match');
				// All 12 candidates were actually probed — the rank-12 one included.
				// (#2609 V2(c): the success path may add ONE more scroll after resolution
				// — the coverage count, identified by its `filePath` payload projection —
				// which is not a fallback signature probe.)
				const signatureProbes = mockQdrant.scroll.mock.calls.filter(
					(args: any[]) => args[1]?.with_payload?.include?.[0] === 'pathSegments'
				);
				expect(signatureProbes).toHaveLength(12);
			});

			test('no match + candidates exceed the cap → diagnostic discloses scanned of total, not just total', async () => {
				// The old message said "content-based fallback over N ws-* collections" where N
				// was the TOTAL count while only min(N, cap) were probed — the cap was invisible
				// as a failure mode. The message and payload must state the real probe count.
				mockReaddirSync.mockReturnValue([
					{ name: 'roo-code', isDirectory: () => true },
					{ name: 'mcps', isDirectory: () => true },
					{ name: 'docs', isDirectory: () => true }
				]);
				const names = Array.from({ length: 65 }, (_, i) => `ws-x${String(i).padStart(3, '0')}`);
				mockQdrant.getCollections.mockResolvedValue({ collections: names.map(name => ({ name })) });
				mockQdrant.getCollection.mockImplementation(async (name: string) => {
					if (!names.includes(name)) throw new Error('not found');
					return { points_count: 1000 - names.indexOf(name), status: 'green' };
				});
				mockQdrant.scroll.mockResolvedValue({ points: [{ payload: { pathSegments: { '0': 'elsewhere' } } }] });

				const result = await handleCodebaseSearch({ query: 'q', workspace: '/capped-ws' });
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.status).toBe('collection_not_found');
				expect(parsed.content_match_candidates_total).toBe(65);
				expect(parsed.content_match_candidates_scanned).toBe(64);
				expect(parsed.message).toMatch(/over 64 of 65 ws-\* collections/);
				// The disclosed number is the real probe frontier: the first 64 ranked
				// candidates were each probed, the 65th never. (The diagnostic also draws
				// 5 extra signature-sample scrolls after the failed match — count via the
				// set of probed names, not a raw call count.)
				const probedNames = new Set(mockQdrant.scroll.mock.calls.map((c: any[]) => c[0]));
				for (let i = 0; i < 64; i++) expect(probedNames.has(names[i])).toBe(true);
				expect(probedNames.has(names[64])).toBe(false);
			});

			test('hash miss + discriminant dir is a minority in the sample → still matches (large-sample hardening)', async () => {
				// web1 observation: scroll is insertion-ordered; a small biased sample could
				// hide a discriminant dir. The 200-pt sample + Set union must capture the
				// discriminant dir even if it appears rarely among the sampled points.
				mockReaddirSync.mockReturnValue([
					{ name: 'roo-code', isDirectory: () => true },
					{ name: 'mcps', isDirectory: () => true },
					{ name: 'docs', isDirectory: () => true }
				]);
				mockQdrant.getCollections.mockResolvedValue({
					collections: [{ name: 'ws-biased' }]
				});
				mockQdrant.getCollection.mockImplementation(async (name: string) => {
					if (name === 'ws-biased') return { points_count: 50000, status: 'green' };
					throw new Error('not found');
				});
				// The sample is heavily dominated by 'docs' (generic) but contains a few
				// 'mcps' + 'roo-code' (discriminant) points. The signature must include them.
				const biasedSample = [
					...Array.from({ length: 40 }, () => ({ payload: { pathSegments: { '0': 'docs' } } })),
					{ payload: { pathSegments: { '0': 'mcps' } } },
					{ payload: { pathSegments: { '0': 'roo-code' } } }
				];
				mockQdrant.scroll.mockResolvedValue({ points: biasedSample });
				mockQdrant.query.mockResolvedValue({
					points: [{ score: 0.75, payload: { filePath: 'roo-code/y.ts', codeChunk: 'y', startLine: 1, endLine: 1 } }]
				});

				const result = await handleCodebaseSearch({ query: 'y', workspace: '/biased-ws' });
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.status).toBe('success');
				expect(parsed.collection).toBe('ws-biased');
				expect(parsed.collection_resolved_by).toBe('content-match');
			});

			// ─── Follow-up to #644: blind-spot "collection exists but is EMPTY" ─────────
			// Convergent finding (web1 c.N+4 + po-2026 c.46): the hash resolves to a real
			// collection that was never populated (points_count == 0). Phase B must trigger
			// in this sub-case too, not only when no hash variant matches at all.
			test('hash matches an EMPTY collection (points_count=0) → content-match fallback finds the populated one', async () => {
				mockReaddirSync.mockReturnValue([
					{ name: 'roo-code', isDirectory: () => true },
					{ name: 'mcps', isDirectory: () => true },
					{ name: 'roo-config', isDirectory: () => true },
					{ name: 'docs', isDirectory: () => true }
				]);
				// Compute the REAL hash variant for this workspace so the hash loop actually
				// matches it — this is what reproduces the blind-spot (a hash that resolves
				// to an existing-but-empty collection). Without this, the test would only
				// exercise the generic hash-miss path, not the empty-collection sub-case.
				const emptyCollectionName = getWorkspaceCollectionVariants('/empty-hash-ws')[0];
				mockQdrant.getCollections.mockResolvedValue({
					collections: [
						{ name: emptyCollectionName },
						{ name: 'ws-populated' }
					]
				});
				mockQdrant.getCollection.mockImplementation(async (name: string) => {
					if (name === emptyCollectionName) return { points_count: 0, status: 'green' };
					if (name === 'ws-populated') return { points_count: 446000, status: 'green' };
					throw new Error('not found');
				});
				mockQdrant.scroll.mockImplementation(async (name: string) => {
					if (name === 'ws-populated') {
						return { points: [
							{ payload: { pathSegments: { '0': 'mcps' } } },
							{ payload: { pathSegments: { '0': 'roo-code' } } },
							{ payload: { pathSegments: { '0': 'roo-config' } } },
							{ payload: { pathSegments: { '0': 'docs' } } }
						] };
					}
					// Empty collection → scroll returns no points.
					return { points: [] };
				});
				mockQdrant.query.mockResolvedValue({
					points: [{ score: 0.8, payload: { filePath: 'mcps/internal/bar.ts', codeChunk: 'export const bar = 2', startLine: 1, endLine: 2 } }]
				});

				const result = await handleCodebaseSearch({ query: 'bar', workspace: '/empty-hash-ws' });
				const parsed = JSON.parse(result.content[0].text);
				// Must serve the populated collection, NOT return 0 results on the empty one.
				expect(parsed.status).toBe('success');
				expect(parsed.collection).toBe('ws-populated');
				expect(parsed.collection_resolved_by).toBe('content-match');
				expect(parsed.results[0].file_path).toBe('mcps/internal/bar.ts');
			});

			test('hash matches an EMPTY collection + no strict content-match → diagnostic with hash_matched_empty=true', async () => {
				// Same blind-spot trigger, but no candidate collection matches by content
				// → honest diagnostic must report hash_matched_empty=true so the caller
				// understands the empty-collection nuance (not just "collection not found").
				mockReaddirSync.mockReturnValue([
					{ name: 'roo-code', isDirectory: () => true },
					{ name: 'mcps', isDirectory: () => true }
				]);
				const emptyCollectionName = getWorkspaceCollectionVariants('/empty-hash-ws2')[0];
				mockQdrant.getCollections.mockResolvedValue({
					collections: [
						{ name: emptyCollectionName },
						{ name: 'ws-unrelated' }
					]
				});
				mockQdrant.getCollection.mockImplementation(async (name: string) => {
					if (name === emptyCollectionName) return { points_count: 0, status: 'green' };
					if (name === 'ws-unrelated') return { points_count: 100, status: 'green' };
					throw new Error('not found');
				});
				// The only non-empty candidate has unrelated dirs → strict gate fails.
				mockQdrant.scroll.mockResolvedValue({
					points: [{ payload: { pathSegments: { '0': 'wp-content' } } }]
				});

				const result = await handleCodebaseSearch({ query: 'x', workspace: '/empty-hash-ws2' });
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.status).toBe('collection_not_found');
				expect(parsed.hash_matched_empty).toBe(true);
				expect(parsed.content_match_attempted).toBe(true);
				// roo-extensions#6127: the hash is the right one, the collection is empty.
				expect(parsed.hint).toContain(`${emptyCollectionName}), and it is EMPTY`);
				expect(parsed.hint).toContain('bootstrap:true');
				expect(parsed.hint).not.toContain('hash differs');
			});
		});
	});

	// ============================================================
	// findCollectionByContent — overlap-coefficient fallback (#2554 / Epic #2766)
	// Regression: symmetric Jaccard collapses on "inflated" workspaces that accumulated
	// many top-level dirs the indexer never touched. The indexed dirs are still a clean
	// SUBSET of the workspace, so the overlap coefficient (containment) must accept the
	// match that Jaccard-0.226 rejected. Encodes the exact live ai-01 case.
	// ============================================================

	describe('findCollectionByContent - overlap-coefficient fallback (#2554)', () => {
		test('accepts the real roo-extensions collection that symmetric Jaccard (0.226) rejects', async () => {
			// Live ai-01 workspace signature: 30 top-level dirs, most never indexed
			// (build/temp/logs/node_modules/exports/outputs/profiles/backups/.tmp/...).
			const workspaceSignature = new Set([
				'.claude', '.git', '.github', '.playwright-mcp', '.roo', '.shared-state',
				'.temp', '.tmp', '.vscode', 'archive', 'backups', 'demo-roo-code', 'docker',
				'docs', 'exports', 'logs', 'mcps', 'modules', 'node_modules', 'outputs',
				'profiles', 'roo-code', 'roo-code-customization', 'roo-config',
				'scheduled-tasks', 'scripts', 'temp', 'tests', 'zoo-code', '_archives'
			]);

			// The real index ws-59e7574de63c6e62 (446531 pts) indexed only 8 top-level dirs.
			//   intersection = 7 (mcps, docs, archive, roo-code, demo-roo-code, roo-config, scripts)
			//   union = 31 → Jaccard = 7/31 = 0.226 < 0.6 (would be REJECTED by the old gate)
			//   overlap = 7 / min(30, 8) = 0.875 ≥ 0.6 (ACCEPTED via the containment path)
			//   shared discriminant dirs = mcps, archive, roo-code, demo-roo-code, roo-config = 5 (≥2)
			mockQdrant.scroll.mockImplementation(async (name: string) => {
				if (name === 'ws-59e7574de63c6e62') {
					return { points: [
						{ payload: { pathSegments: { '0': 'mcps' } } },
						{ payload: { pathSegments: { '0': 'docs' } } },
						{ payload: { pathSegments: { '0': 'archive' } } },
						{ payload: { pathSegments: { '0': 'roo-code' } } },
						{ payload: { pathSegments: { '0': 'demo-roo-code' } } },
						{ payload: { pathSegments: { '0': 'roo-config' } } },
						{ payload: { pathSegments: { '0': 'scripts' } } },
						{ payload: { pathSegments: { '0': 'demo-quickfiles' } } }
					] };
				}
				return { points: [] };
			});

			const match = await findCollectionByContent(
				mockQdrant,
				['ws-59e7574de63c6e62'],
				workspaceSignature
			);

			expect(match).not.toBeNull();
			expect(match!.name).toBe('ws-59e7574de63c6e62');
			// Jaccard is below the strict threshold (0.6) — proves the overlap path, not
			// Jaccard, served the collection. (7/31 ≈ 0.226.)
			expect(match!.jaccard).toBeLessThan(0.6);
			expect(match!.overlap).toBeGreaterThanOrEqual(0.6);
			// #2609 follow-up: the accepting path must be observable, not re-derived.
			// This fixture is THE overlap-acceptance case — jaccard 0.226 < 0.6.
			expect(match!.sharedDiscriminants).toBeGreaterThanOrEqual(2);
		});
	});

	// ============================================================
	// #2609 grain 3 (ai-01, 2026-10-04) — liveness preference at content-match
	// resolution. Measured live: the decaying twin ws-59e7574de63c6e62 (liveness 0.751,
	// dead build-vintage dirs) was served over the repaired ws-d2ffdbaa832aed16
	// (liveness 0.954) purely on points-count/score — golden q3 returned 12/15
	// unopenable paths. Among accepted candidates, the livelier one must win.
	// ============================================================

	describe('findCollectionByContent - liveness preference (#2609 grain 3)', () => {
		// Same 30-dir inflated-workspace signature as the #2554 fixture above: both
		// candidates accept via the overlap path (0.875 / 0.777), twin scores higher.
		const workspaceSignature = new Set([
			'.claude', '.git', '.github', '.playwright-mcp', '.roo', '.shared-state',
			'.temp', '.tmp', '.vscode', 'archive', 'backups', 'demo-roo-code', 'docker',
			'docs', 'exports', 'logs', 'mcps', 'modules', 'node_modules', 'outputs',
			'profiles', 'roo-code', 'roo-code-customization', 'roo-config',
			'scheduled-tasks', 'scripts', 'temp', 'tests', 'zoo-code', '_archives'
		]);
		// 8-dir twin (7 shared → overlap 7/8 = 0.875) whose sampled paths are half dead.
		const TWIN_POINTS = [
			{ payload: { pathSegments: { '0': 'mcps' }, filePath: 'src/a.ts' } },
			{ payload: { pathSegments: { '0': 'docs' }, filePath: 'src/b.ts' } },
			{ payload: { pathSegments: { '0': 'archive' }, filePath: 'build-x/dead1.js' } },
			{ payload: { pathSegments: { '0': 'roo-code' }, filePath: 'build-x/dead2.js' } },
			{ payload: { pathSegments: { '0': 'demo-roo-code' } } },
			{ payload: { pathSegments: { '0': 'roo-config' } } },
			{ payload: { pathSegments: { '0': 'scripts' } } },
			{ payload: { pathSegments: { '0': 'demo-quickfiles' } } }
		];
		// 9-dir repaired (7 shared → overlap 7/9 ≈ 0.778, LOWER structural score) —
		// all sampled paths alive. Liveness must outrank the structural score.
		const REPAIRED_POINTS = [
			{ payload: { pathSegments: { '0': 'mcps' }, filePath: 'src/a.ts' } },
			{ payload: { pathSegments: { '0': 'docs' }, filePath: 'src/b.ts' } },
			{ payload: { pathSegments: { '0': 'archive' }, filePath: 'src/c.ts' } },
			{ payload: { pathSegments: { '0': 'roo-code' }, filePath: 'src/d.ts' } },
			{ payload: { pathSegments: { '0': 'demo-roo-code' } } },
			{ payload: { pathSegments: { '0': 'roo-config' } } },
			{ payload: { pathSegments: { '0': 'scripts' } } },
			{ payload: { pathSegments: { '0': 'extra-unshared' } } },
			{ payload: { pathSegments: { '0': 'another-unshared' } } }
		];
		const WORKSPACE_ROOT = 'W:/ws';

		beforeEach(() => {
			// A path is "dead" iff it contains 'dead' — deterministic liveness fixture.
			mockExistsSync.mockImplementation((p: any) => !String(p).includes('dead'));
		});

		test('livelier accepted candidate beats the structurally-better decaying twin', async () => {
			mockQdrant.scroll.mockImplementation(async (name: string) => ({
				points: name === 'ws-twin' ? TWIN_POINTS : name === 'ws-repaired' ? REPAIRED_POINTS : []
			}));

			const match = await findCollectionByContent(
				mockQdrant,
				['ws-twin', 'ws-repaired'],
				workspaceSignature,
				WORKSPACE_ROOT
			);

			expect(match).not.toBeNull();
			// The twin scores 0.875 vs 0.778, but half its paths are dead — the repaired
			// collection (all paths alive) must be served instead.
			expect(match!.name).toBe('ws-repaired');
			expect(match!.selection_basis).toBe('liveness');
			expect(match!.liveness_flipped_selection).toBe(true);
			expect(match!.liveness!.ratio).toBe(1);
			expect(match!.liveness!.checked).toBe(4);
		});

		test('CONTENT_MATCH_LIVENESS=0 restores pure structural-score selection (rollback)', async () => {
			mockQdrant.scroll.mockImplementation(async (name: string) => ({
				points: name === 'ws-twin' ? TWIN_POINTS : name === 'ws-repaired' ? REPAIRED_POINTS : []
			}));
			const prev = process.env.CONTENT_MATCH_LIVENESS;
			process.env.CONTENT_MATCH_LIVENESS = '0';
			try {
				const match = await findCollectionByContent(
					mockQdrant,
					['ws-twin', 'ws-repaired'],
					workspaceSignature,
					WORKSPACE_ROOT
				);
				expect(match!.name).toBe('ws-twin');
				expect(match!.selection_basis).toBe('score');
				expect(match!.liveness).toBeUndefined();
				expect(match!.liveness_flipped_selection).toBeUndefined();
			} finally {
				if (prev === undefined) delete process.env.CONTENT_MATCH_LIVENESS;
				else process.env.CONTENT_MATCH_LIVENESS = prev;
			}
		});

		test('single accepted candidate still reports its liveness (observability), selection stays score', async () => {
			mockQdrant.scroll.mockImplementation(async (name: string) => ({
				points: name === 'ws-twin' ? TWIN_POINTS : []
			}));

			const match = await findCollectionByContent(
				mockQdrant,
				['ws-twin', 'ws-other'],
				workspaceSignature,
				WORKSPACE_ROOT
			);

			expect(match!.name).toBe('ws-twin');
			expect(match!.selection_basis).toBe('score');
			expect(match!.liveness!.ratio).toBe(0.5);
		});

		test('undecidable liveness (no filePath payload) falls back to structural score', async () => {
			// Points without filePath → no liveness sample → legacy ranking, no liveness field.
			const noPaths = TWIN_POINTS.map(p => ({ payload: { pathSegments: p.payload.pathSegments } }));
			const noPathsRepaired = REPAIRED_POINTS.map(p => ({ payload: { pathSegments: p.payload.pathSegments } }));
			mockQdrant.scroll.mockImplementation(async (name: string) => ({
				points: name === 'ws-twin' ? noPaths : name === 'ws-repaired' ? noPathsRepaired : []
			}));

			const match = await findCollectionByContent(
				mockQdrant,
				['ws-twin', 'ws-repaired'],
				workspaceSignature,
				WORKSPACE_ROOT
			);

			expect(match!.name).toBe('ws-twin');
			expect(match!.selection_basis).toBe('score');
			expect(match!.liveness).toBeUndefined();
		});

		test('paths escaping the workspace root are not liveness signal — never counted', async () => {
			// All of the repaired candidate's paths escape the root via '..' — checked < 2
			// → undecidable → structural score keeps the twin.
			const escapers = REPAIRED_POINTS.map((p, i) => ({
				payload: { pathSegments: p.payload.pathSegments, filePath: `../outside/file-${i}.ts` }
			}));
			mockQdrant.scroll.mockImplementation(async (name: string) => ({
				points: name === 'ws-twin' ? TWIN_POINTS : name === 'ws-repaired' ? escapers : []
			}));

			const match = await findCollectionByContent(
				mockQdrant,
				['ws-twin', 'ws-repaired'],
				workspaceSignature,
				WORKSPACE_ROOT
			);

			expect(match!.name).toBe('ws-twin');
			// Only the twin is decidable (its 4 paths) → legacy score ranking. The
			// twin's own liveness is still reported — escapers made the REPAIRED
			// candidate undecidable, not the winner unobservable.
			expect(match!.selection_basis).toBe('score');
			expect(match!.liveness!.ratio).toBe(0.5);
			expect(match!.liveness!.checked).toBe(4);
			expect(match!.liveness_flipped_selection).toBeUndefined();
		});
	});

	// ============================================================
	// ============================================================
	// #2609 V2 follow-up (ai-01, 2026-09-30) — overlapping-window merge at ranking
	// Measured live, golden q3 re-run: build-out/compare-config.js rendered windows
	// 183-213 and 184-214 took ranks 2-3 BOTH — two stored ADJACENT single lines (198,
	// 199) that each expanded to an overlapping block. Same passage twice, two of the
	// five top slots, while the defining source sat outside the top-5.
	// ============================================================

	describe('dropOverlappingWindows (#2609 V2 follow-up) — pure merge', () => {
		const key = (fp: string) => fp;
		const hit = (fp: string, s: number, e: number, score: number) => ({
			point: { payload: { filePath: fp, startLine: s, endLine: e } },
			score,
			range: { s, e } as { s: number; e: number } | null,
		});

		test('merges same-file windows that strictly intersect, keeping the higher score', () => {
			const { kept, merged } = dropOverlappingWindows([
				hit('a.ts', 183, 213, 0.9),
				hit('a.ts', 184, 214, 0.85),
			], key);
			expect(kept).toHaveLength(1);
			expect(kept[0].score).toBe(0.9);
			expect(merged).toBe(1);
		});

		test('adjacent-but-disjoint windows are BOTH kept — adjacency is not overlap', () => {
			// The stored chunks of the measured defect were ADJACENT lines; the merge
			// catches them via their EXPANDED ranges (e2e below), never by treating
			// adjacency alone as duplication. Consecutive single-line chunks (the
			// diversification fixture uses lines 1,2,3) must survive.
			const { kept, merged } = dropOverlappingWindows([
				hit('a.ts', 10, 20, 0.9),
				hit('a.ts', 21, 30, 0.85),
			], key);
			expect(kept).toHaveLength(2);
			expect(merged).toBe(0);
		});

		test('distant chunks of the same file are kept (the per-file cap still governs them)', () => {
			const { kept, merged } = dropOverlappingWindows([
				hit('a.ts', 922, 925, 0.9),
				hit('a.ts', 1162, 1177, 0.85),
			], key);
			expect(kept).toHaveLength(2);
			expect(merged).toBe(0);
		});

		test('compiled vintages of the same logical file share the merge key', () => {
			// capKeyOf strips build-<hash>/ and build-out/ — the same passage in two
			// vintages is one echo, exactly like the same passage twice in one file.
			const stripVintage = (fp: string) => fp.replace(/build(-[a-f0-9]{8,}|-out)\//g, '');
			const { kept, merged } = dropOverlappingWindows([
				hit('build-aaa11111/foo.ts', 5, 9, 0.9),
				hit('build-out/foo.ts', 5, 9, 0.85),
			], stripVintage);
			expect(kept).toHaveLength(1);
			expect(merged).toBe(1);
		});

		test('hits without a usable range are kept as-is', () => {
			const noRange = { point: { payload: { filePath: 'a.json' } }, score: 0.9, range: null };
			const { kept, merged } = dropOverlappingWindows([noRange], key);
			expect(kept).toHaveLength(1);
			expect(merged).toBe(0);
		});

		test('the kept window shields EVERY later intersecting echo (transitive containment)', () => {
			const { kept, merged } = dropOverlappingWindows([
				hit('a.ts', 100, 200, 0.95),
				hit('a.ts', 150, 160, 0.9),
				hit('a.ts', 190, 210, 0.85),
			], key);
			expect(kept).toHaveLength(1);
			expect(merged).toBe(2);
		});
	});

	describe('dropIdenticalChunks (#4352) — pure merge', () => {
		const key = (fp: string) => fp;
		const hit = (fp: string, codeChunk: string, line: number, score: number) => ({
			point: { payload: { filePath: fp, codeChunk, startLine: line, endLine: line } },
			score,
		});

		test('same file, same text at distant lines: one kept, the higher score', () => {
			const { kept, merged } = dropIdenticalChunks([
				hit('a.json', '"title": "x"', 9788, 0.61),
				hit('a.json', '  "title":   "x"', 9070, 0.6),
			], key);
			expect(kept).toHaveLength(1);
			expect(kept[0].point.payload.startLine).toBe(9788);
			expect(merged).toBe(1);
		});

		test('same text in two different files is kept twice (two locations are information)', () => {
			const { kept, merged } = dropIdenticalChunks([
				hit('.claude/rules/r.md', 'rule text', 1, 0.8),
				hit('.claude/configs/rules/r.md', 'rule text', 1, 0.79),
			], key);
			expect(kept).toHaveLength(2);
			expect(merged).toBe(0);
		});

		test('different text in the same file is kept', () => {
			const { kept, merged } = dropIdenticalChunks([
				hit('a.ts', 'function a() {}', 1, 0.8),
				hit('a.ts', 'function b() {}', 9, 0.79),
			], key);
			expect(kept).toHaveLength(2);
			expect(merged).toBe(0);
		});

		test('hits without chunk text are kept as-is', () => {
			const { kept, merged } = dropIdenticalChunks([hit('a.ts', '', 1, 0.8), hit('a.ts', '   ', 2, 0.7)], key);
			expect(kept).toHaveLength(2);
			expect(merged).toBe(0);
		});
	});

	describe('selectRankedHits (#5820 PR 2) — the pre-pass bounded by the page', () => {
		type PoolHit = { point: any; score: number };
		const mergeKey = (fp: string) => fp.replace(/(^|[\\/])build(-[a-f0-9]{8,}|-out)?[\\/]/ig, '');
		const capKey = (fp: string) => mergeKey(fp);
		const hit = (fp: string, s: number, e: number, score: number, text = `chunk ${s}`): PoolHit => ({
			point: { payload: { filePath: fp, codeChunk: text, startLine: s, endLine: e } },
			score,
		});
		// The handler's range pre-pass reduced to what the selector reads: the stored lines as the
		// range (a block expansion moves that range; it is exercised end to end below).
		const rangeOf = (a: PoolHit) => ({
			point: a.point, score: a.score, expanded: null, range: { s: a.point.payload.startLine, e: a.point.payload.endLine },
		});
		// The whole-pool walk whose page the selector must return: the code of PR 1, in the test.
		const wholePool = (sorted: PoolHit[], limit: number) => {
			const { kept: windowDeduped, merged: overlapping } = dropOverlappingWindows(sorted.map(rangeOf), mergeKey);
			const { kept: deduped, merged: identical } = dropIdenticalChunks(windowDeduped, mergeKey);
			const perFileCount = new Map<string, number>();
			const picked: ReturnType<typeof rangeOf>[] = [];
			const leftovers: ReturnType<typeof rangeOf>[] = [];
			for (const a of deduped) {
				const k = capKey(String(a.point.payload.filePath || ''));
				if ((perFileCount.get(k) || 0) < 2) {
					picked.push(a);
					perFileCount.set(k, (perFileCount.get(k) || 0) + 1);
				} else {
					leftovers.push(a);
				}
			}
			for (const a of leftovers) {
				if (picked.length >= limit) break;
				picked.push(a);
			}
			return { page: picked.slice(0, limit), overlapping, identical };
		};
		const pageOf = (page: { point: any; range: { s: number; e: number } | null }[]) =>
			page.map(a => `${a.point.payload.filePath}:${a.range?.s}-${a.range?.e}`);

		test('same page as the whole-pool walk — 400 random pools, echoes and cap included, every limit 1 to 15', () => {
			let seed = 0x5820;
			const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
			const files = ['src/a.ts', 'src/b.ts', 'docs/guide.md', 'scripts/c.py', 'build-aaa11111/src/a.ts', 'src/a.test.ts'];
			for (let round = 0; round < 400; round++) {
				const n = 1 + Math.floor(rnd() * 60);
				const sorted = Array.from({ length: n }, (_, i) => hit(
					files[Math.floor(rnd() * files.length)],
					1 + Math.floor(rnd() * 40),
					0,
					1 - i * 0.01,
					rnd() < 0.25 ? 'echo' : `c${i}`
				));
				for (const a of sorted) a.point.payload.endLine = a.point.payload.startLine + Math.floor(rnd() * 3) * 5;
				const limit = 1 + Math.floor(rnd() * 15);
				const ref = wholePool(sorted, limit);
				const out = selectRankedHits(sorted, limit, rangeOf, mergeKey, capKey, 2);
				expect(pageOf(out.ranked), `round ${round}`).toEqual(pageOf(ref.page));
				// Stopped short of the end: the page is full; at the end: the walk WAS the whole-pool one.
				if (out.examined < sorted.length) {
					expect(out.ranked).toHaveLength(limit);
					expect(out.overlappingMerged).toBeLessThanOrEqual(ref.overlapping);
					expect(out.identicalMerged).toBeLessThanOrEqual(ref.identical);
				} else {
					expect(out.overlappingMerged).toBe(ref.overlapping);
					expect(out.identicalMerged).toBe(ref.identical);
				}
			}
		});

		test('stops on a full page: the pool past it is never ranged, and the counters are those of the examined prefix', () => {
			// 10 files, each twice at overlapping lines (an echo), then 5 distinct files.
			const sorted: PoolHit[] = [];
			for (let p = 0; p < 10; p++) {
				sorted.push(hit(`src/f${p}.ts`, 10, 20, 0.9 - p * 0.01, 'same passage'));
				sorted.push(hit(`src/f${p}.ts`, 20, 30, 0.895 - p * 0.01, 'same passage'));
			}
			for (let k = 0; k < 5; k++) sorted.push(hit(`src/g${k}.ts`, 1, 3, 0.5 - k * 0.01));
			const ranged: string[] = [];
			const out = selectRankedHits(sorted, 3, (a) => { ranged.push(String(a.point.payload.filePath)); return rangeOf(a); }, mergeKey, capKey, 2);

			// Lots of 3 then 5: f0's echo and f1's echo merged, f0, f1, f2 picked — full.
			expect(out.examined).toBe(5);
			expect(ranged).toEqual(['src/f0.ts', 'src/f0.ts', 'src/f1.ts', 'src/f1.ts', 'src/f2.ts']);
			expect(pageOf(out.ranked)).toEqual(['src/f0.ts:10-20', 'src/f1.ts:10-20', 'src/f2.ts:10-20']);
			expect(pageOf(out.ranked)).toEqual(pageOf(wholePool(sorted, 3).page));
			// The whole pool holds 10 echoes; only the examined ones are counted — and reported.
			expect(wholePool(sorted, 3).overlapping).toBe(10);
			expect(out.overlappingMerged).toBe(2);
			expect(out.identicalMerged).toBe(0);
		});

		test('a pool shorter than the page is walked to its end; the per-file cap backfills from its leftovers', () => {
			const sorted = [
				hit('src/a.ts', 1, 2, 0.90), hit('src/a.ts', 10, 11, 0.89), hit('src/a.ts', 20, 21, 0.88),
				hit('src/b.ts', 1, 2, 0.80), hit('src/b.ts', 30, 31, 0.79)
			];
			const out = selectRankedHits(sorted, 10, rangeOf, mergeKey, capKey, 2);
			expect(out.examined).toBe(5);
			// Two per file by the cap, then the backfill returns a.ts's third chunk — PR 1's order.
			expect(pageOf(out.ranked)).toEqual([
				'src/a.ts:1-2', 'src/a.ts:10-11', 'src/b.ts:1-2', 'src/b.ts:30-31', 'src/a.ts:20-21'
			]);
			expect(pageOf(out.ranked)).toEqual(pageOf(wholePool(sorted, 10).page));
		});
	});

	describe('identical-chunk merge — end to end (#4352)', () => {
		beforeEach(() => {
			vi.clearAllMocks();
			mockGetQdrantClient.mockReturnValue(mockQdrant);
			mockExistsSync.mockReturnValue(true);
			mockReaddirSync.mockReturnValue([]);
			process.env.EMBEDDING_API_KEY = 'test-key';
			mockQdrant.getCollection.mockResolvedValue({ status: 'green' });
			mockEmbeddingCreate.mockResolvedValue({ data: [{ embedding: new Array(8).fill(0.1) }] });
		});

		afterEach(() => {
			delete process.env.EMBEDDING_API_KEY;
		});

		// The measured shape (ai-01, 25/10, « inject the relevant memory lessons »): one JSON file
		// repeats the same title at 5 lines; the per-file cap's backfill gave it 5 of 6 slots.
		test('the same snippet repeated across one file takes ONE slot (#4352)', async () => {
			const TITLE = '"title": "[FEAT] Auto-inject lessons at task start from MEMORY.md"';
			mockQdrant.query.mockResolvedValue({
				points: [
					...[9788, 9070, 8844, 9687, 9891].map((line, i) => ({
						score: 0.82 - i * 0.001,
						payload: { filePath: 'docs/audit-table.json', codeChunk: `${' '.repeat(i)}${TITLE}`, startLine: line, endLine: line }
					})),
					{ score: 0.7, payload: { filePath: 'docs/other.md', codeChunk: 'memory lessons are injected at task start', startLine: 3, endLine: 3 } }
				]
			});

			const parsed = JSON.parse((await handleCodebaseSearch({ query: 'memory lessons', workspace: '/ws', limit: 6 })).content[0].text);
			expect(parsed.status).toBe('success');
			expect(parsed.identical_chunks_merged).toBe(4);
			expect(parsed.results.filter((r: any) => r.file_path === 'docs/audit-table.json')).toHaveLength(1);
			expect(parsed.results.map((r: any) => r.file_path)).toContain('docs/other.md');
		});
	});

	describe('overlapping-window merge — end to end (#2609 V2 follow-up)', () => {
		// Same synthetic file as the block-expansion suite: searchSemantic spans
		// lines 5-9; body lines 6 and 7 are ADJACENT stored chunks that both expand
		// to the SAME block — the exact shape measured on golden q3.
		const TS_CONTENT = [
			"import { join } from 'path';",
			'',
			'const VALUE = 42;',
			'',
			'export async function searchSemantic(query: string): Promise<Result> {',
			'\tconst filter = buildFilter(query);',
			'\tconst rows = await joinWithPostgres(filter);',
			'\treturn { rows, filter };',
			'}',
			'',
			'export function other() {',
			'\treturn 1;',
			'}'
		].join('\n');
		const LINE_6 = '\tconst filter = buildFilter(query);';
		const LINE_7 = '\tconst rows = await joinWithPostgres(filter);';

		beforeEach(() => {
			vi.clearAllMocks();
			mockGetQdrantClient.mockReturnValue(mockQdrant);
			mockExistsSync.mockReturnValue(true);
			mockReaddirSync.mockReturnValue([]);
			mockStatSync.mockReturnValue({ size: 1000 });
			mockReadFileSync.mockReturnValue(TS_CONTENT);
			process.env.EMBEDDING_API_KEY = 'test-key';
			mockQdrant.getCollection.mockResolvedValue({ status: 'green' });
			mockEmbeddingCreate.mockResolvedValue({ data: [{ embedding: new Array(8).fill(0.1) }] });
		});

		afterEach(() => {
			delete process.env.EMBEDDING_API_KEY;
		});

		test('adjacent stored lines expanding to the same block yield ONE slot; the freed slot backfills with a distinct file', async () => {
			mockQdrant.query.mockResolvedValue({
				points: [
					{ score: 0.9, payload: { filePath: 'src/search-semantic.tool.ts', codeChunk: LINE_7, startLine: 7, endLine: 7 } },
					{ score: 0.85, payload: { filePath: 'src/search-semantic.tool.ts', codeChunk: LINE_6, startLine: 6, endLine: 6 } },
					{ score: 0.7, payload: { filePath: 'src/bar.ts', codeChunk: 'GONE FROM DISK — anchors nowhere', startLine: 1, endLine: 1 } }
				]
			});

			const result = await handleCodebaseSearch({ query: 'postgres join', workspace: '/ws', limit: 2 });
			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.status).toBe('success');
			expect(parsed.overlapping_chunks_merged).toBe(1);
			expect(parsed.results_count).toBe(2);
			// The surviving hit is the higher-scored window, rendered as its block.
			expect(parsed.results[0].file_path).toBe('src/search-semantic.tool.ts');
			expect(parsed.results[0].start_line).toBe(5);
			expect(parsed.results[0].end_line).toBe(9);
			// Without the merge the echo (same file, cap 2 allows it) took the slot;
			// with it, the slot backfills with a DISTINCT file.
			expect(parsed.results[1].file_path).toBe('src/bar.ts');
			expect(parsed.results.filter((r: any) => r.file_path === 'src/search-semantic.tool.ts')).toHaveLength(1);
		});
	});

	// handleCodebaseSearch - outer catch block (embedding errors)
	// ============================================================

	describe('handleCodebaseSearch - embedding error handling', () => {
		beforeEach(() => {
			process.env.EMBEDDING_API_KEY = 'test-key';
			// Collection found successfully
			mockQdrant.getCollection.mockResolvedValue({ status: 'green' });
			// #3279: Reset breaker state between tests to prevent pollution
			resetCodebaseEmbeddingBreaker();
			resetCodebaseEmbeddingClient();
		});

		afterEach(() => {
			delete process.env.EMBEDDING_API_KEY;
			resetCodebaseEmbeddingBreaker();
		});

		test('falls back to text on fetch failed and opens breaker (#3279)', async () => {
			// #3279: fetch failures now trigger text fallback (instead of returning an opaque error).
			// The breaker also opens for CODEBASE_EMBEDDING_CB_TTL_MS so subsequent calls fast-fail.
			mockEmbeddingCreate.mockRejectedValue(new Error('fetch failed: connection refused'));
			mockQdrant.scroll.mockResolvedValue({ points: [] });

			const result = await handleCodebaseSearch({ query: 'test', workspace: '/ws' });
			expect((result as any).isError).toBe(false);
			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.fallback_used).toBe(true);
			expect(parsed.fallback_reason).toBe('embedding_unreachable');

			// Subsequent call should fast-fail via breaker (not 30s wait)
			mockEmbeddingCreate.mockClear();
			const start = Date.now();
			const second = await handleCodebaseSearch({ query: 'test', workspace: '/ws' });
			const elapsed = Date.now() - start;
			expect(elapsed).toBeLessThan(500);
			expect(mockEmbeddingCreate).not.toHaveBeenCalled();
			const secondParsed = JSON.parse(second.content[0].text);
			expect(secondParsed.status).toBe('embedding_unreachable');
			expect(secondParsed.circuit_breaker.open).toBe(true);
		});

		test('falls back to text on ECONNREFUSED and opens breaker (#3279)', async () => {
			// #3279: Same fallback+breaker behavior for ECONNREFUSED.
			mockEmbeddingCreate.mockRejectedValue(new Error('ECONNREFUSED 127.0.0.1:6333'));
			mockQdrant.scroll.mockResolvedValue({ points: [] });

			const result = await handleCodebaseSearch({ query: 'test', workspace: '/ws' });
			expect((result as any).isError).toBe(false);
			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.fallback_used).toBe(true);

			// Subsequent call: breaker open → fast-fail
			mockEmbeddingCreate.mockClear();
			const second = await handleCodebaseSearch({ query: 'test', workspace: '/ws' });
			expect(mockEmbeddingCreate).not.toHaveBeenCalled();
			expect(JSON.parse(second.content[0].text).circuit_breaker.open).toBe(true);
		});

		test('rejects query over 2000 chars before any embedding call (#3999)', async () => {
			const longQuery = 'x'.repeat(2001);
			const result = await handleCodebaseSearch({ query: longQuery, workspace: '/ws' });
			expect((result as any).isError).toBe(true);
			expect(result.content[0].text).toContain('2000');
			expect(mockEmbeddingCreate).not.toHaveBeenCalled();
			expect(mockQdrant.query).not.toHaveBeenCalled();
		});

		test('falls back to text on malformed embedding response — no vector key (#3999)', async () => {
			// Réponse API malformée : data[0] sans embedding → validation #3999 jette
			// dans le try → même chemin que provider failure (breaker + text fallback),
			// au lieu d'un vecteur undefined qui échoue dans Qdrant loin de la cause.
			mockEmbeddingCreate.mockResolvedValue({ data: [{}] });
			mockQdrant.scroll.mockResolvedValue({ points: [] });

			const result = await handleCodebaseSearch({ query: 'test', workspace: '/ws' });
			expect((result as any).isError).toBe(false);
			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.fallback_used).toBe(true);
			expect(parsed.fallback_reason).toBe('embedding_unreachable');
		});

		test('falls back to text on malformed embedding response — empty data array (#3999)', async () => {
			mockEmbeddingCreate.mockResolvedValue({ data: [] });
			mockQdrant.scroll.mockResolvedValue({ points: [] });

			const result = await handleCodebaseSearch({ query: 'test', workspace: '/ws' });
			expect((result as any).isError).toBe(false);
			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.fallback_used).toBe(true);
			expect(parsed.fallback_reason).toBe('embedding_unreachable');
		});

		test('falls back to text on malformed embedding response — non-finite values (#3999)', async () => {
			mockEmbeddingCreate.mockResolvedValue({ data: [{ embedding: [0.1, NaN, 0.3] }] });
			mockQdrant.scroll.mockResolvedValue({ points: [] });

			const result = await handleCodebaseSearch({ query: 'test', workspace: '/ws' });
			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.fallback_used).toBe(true);
		});

		test('returns auth_failed on API key error', async () => {
			mockEmbeddingCreate.mockRejectedValue(new Error('API key not valid'));

			const result = await handleCodebaseSearch({ query: 'test', workspace: '/ws' });
			expect((result as any).isError).toBe(true);
			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.status).toBe('auth_failed');
			expect(parsed.hint).toBeDefined();
		});

		test('returns auth_failed on Unauthorized', async () => {
			mockEmbeddingCreate.mockRejectedValue(new Error('Unauthorized: 401'));

			const result = await handleCodebaseSearch({ query: 'test', workspace: '/ws' });
			expect((result as any).isError).toBe(true);
			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.status).toBe('auth_failed');
		});

		test('returns text-fallback on unexpected exception (#3279)', async () => {
			// #3279: Unexpected errors now go through the text fallback path. With empty mock
			// scroll, the fallback returns success with 0 results — informative, not an opaque error.
			mockEmbeddingCreate.mockRejectedValue(new Error('Unexpected internal error'));
			mockQdrant.scroll.mockResolvedValue({ points: [] });

			const result = await handleCodebaseSearch({ query: 'test', workspace: '/ws' });
			expect((result as any).isError).toBe(false);
			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.fallback_used).toBe(true);
			expect(parsed.fallback_reason).toBe('embedding_unreachable');
			expect(parsed.results_count).toBe(0);
		});

		test('handles non-Error thrown values via text fallback (#3279)', async () => {
			// #3279: Same fallback path for non-Error rejections.
			mockEmbeddingCreate.mockRejectedValue('string error');
			mockQdrant.scroll.mockResolvedValue({ points: [] });

			const result = await handleCodebaseSearch({ query: 'test', workspace: '/ws' });
			expect((result as any).isError).toBe(false);
			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.fallback_used).toBe(true);
		});
	});

	// ============================================================
	// #3279 Circuit-breaker + text fallback
	// ============================================================

	describe('handleCodebaseSearch - circuit-breaker (#3279)', () => {
		beforeEach(() => {
			process.env.EMBEDDING_API_KEY = 'test-key';
			resetCodebaseEmbeddingBreaker();
			resetCodebaseEmbeddingClient();
			mockQdrant.getCollection.mockResolvedValue({ status: 'green' });
		});

		afterEach(() => {
			delete process.env.EMBEDDING_API_KEY;
			resetCodebaseEmbeddingBreaker();
		});

		test('opens breaker after embedding failure', async () => {
			mockEmbeddingCreate.mockRejectedValue(new Error('fetch failed: connection refused'));
			mockQdrant.scroll.mockResolvedValue({ points: [] });

			await handleCodebaseSearch({ query: 'test', workspace: '/ws' });

			// Second call should fast-fail via breaker, NOT hit the embedding API
			mockEmbeddingCreate.mockClear();
			const start = Date.now();
			const result = await handleCodebaseSearch({ query: 'test', workspace: '/ws' });
			const elapsed = Date.now() - start;

			expect(elapsed).toBeLessThan(500); // Fast-fail, not 30s
			expect(mockEmbeddingCreate).not.toHaveBeenCalled();
			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.status).toBe('embedding_unreachable');
			expect(parsed.circuit_breaker.open).toBe(true);
		});

		test('fast-fail response includes TTL and alternative path hint', async () => {
			mockEmbeddingCreate.mockRejectedValue(new Error('ECONNREFUSED'));
			mockQdrant.scroll.mockResolvedValue({ points: [] });

			await handleCodebaseSearch({ query: 'test', workspace: '/ws' });

			const result = await handleCodebaseSearch({ query: 'test', workspace: '/ws' });
			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.hint).toContain('roosync_search');
			expect(parsed.circuit_breaker.ttl_total_seconds).toBeGreaterThan(0);
		});

		test('closes breaker on embedding success', async () => {
			// First call: embedding fails → breaker opens, fallback tried (empty)
			mockEmbeddingCreate.mockRejectedValueOnce(new Error('ECONNREFUSED'));
			mockQdrant.scroll.mockResolvedValueOnce({ points: [] });
			await handleCodebaseSearch({ query: 'test', workspace: '/ws' });

			// Manually close the breaker (simulating TTL expiry) so the next call actually hits embedding
			resetCodebaseEmbeddingBreaker();

			// Now succeed — should NOT open the breaker
			mockEmbeddingCreate.mockResolvedValue({
				data: [{ embedding: new Array(2560).fill(0.1) }]
			});
			mockQdrant.query.mockResolvedValue({ points: [] });

			await handleCodebaseSearch({ query: 'test', workspace: '/ws' });

			// Breaker should still be closed — embedding was called and succeeded
			mockEmbeddingCreate.mockClear();
			mockQdrant.query.mockResolvedValue({ points: [] });
			await handleCodebaseSearch({ query: 'test', workspace: '/ws' });
			expect(mockEmbeddingCreate).toHaveBeenCalled();
		});
	});

	describe('handleCodebaseSearch - text fallback (#3279)', () => {
		beforeEach(() => {
			process.env.EMBEDDING_API_KEY = 'test-key';
			resetCodebaseEmbeddingBreaker();
			resetCodebaseEmbeddingClient();
			mockQdrant.getCollection.mockResolvedValue({ status: 'green' });
		});

		afterEach(() => {
			delete process.env.EMBEDDING_API_KEY;
			resetCodebaseEmbeddingBreaker();
		});

		test('text fallback returns token-matched results when embedding fails', async () => {
			mockEmbeddingCreate.mockRejectedValue(new Error('fetch failed'));
			mockQdrant.scroll.mockResolvedValue({
				points: [
					{
						payload: {
							filePath: 'src/services/auth.ts',
							codeChunk: 'function authenticate(user, token) { return verifyToken(token); }',
							startLine: 1,
							endLine: 5,
							pathSegments: { '0': 'src', '1': 'services' }
						}
					},
					{
						payload: {
							filePath: 'src/utils/helpers.ts',
							codeChunk: '// unrelated content here',
							startLine: 1,
							endLine: 3,
							pathSegments: { '0': 'src', '1': 'utils' }
						}
					}
				]
			});

			const result = await handleCodebaseSearch({ query: 'authenticate user token', workspace: '/ws' });
			expect((result as any).isError).toBe(false);
			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.fallback_used).toBe(true);
			expect(parsed.fallback_reason).toBe('embedding_unreachable');
			expect(parsed.results_count).toBeGreaterThan(0);
			expect(parsed.results[0].file_path).toBe('src/services/auth.ts');
			expect(parsed.results[0].matched_tokens).toEqual(expect.arrayContaining(['authenticate', 'user', 'token']));
		});

		test('a notebook found by the text fallback says its cells (#6085)', async () => {
			mockEmbeddingCreate.mockRejectedValue(new Error('fetch failed'));
			mockQdrant.scroll.mockResolvedValue({
				points: [{ payload: { filePath: 'ML/Auth.ipynb', codeChunk: 'def authenticate(user, token): ...', startLine: 400001, endLine: 400002 } }]
			});
			const parsed = JSON.parse((await handleCodebaseSearch({ query: 'authenticate user token', workspace: '/ws' })).content[0].text);
			expect(parsed.fallback_used).toBe(true);
			expect(parsed.results[0].cells).toBe('4');
			expect(parsed.results[0]).not.toHaveProperty('start_line');
		});

		test('text fallback returns empty results when no token matches', async () => {
			mockEmbeddingCreate.mockRejectedValue(new Error('ECONNREFUSED'));
			mockQdrant.scroll.mockResolvedValue({
				points: [
					{ payload: { filePath: 'a.ts', codeChunk: 'completely unrelated code' } }
				]
			});

			const result = await handleCodebaseSearch({ query: 'xyzzy plover', workspace: '/ws' });
			expect((result as any).isError).toBe(false);
			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.fallback_used).toBe(true);
			expect(parsed.results_count).toBe(0);
		});

		test('text fallback returns error when fallback scroll also fails', async () => {
			mockEmbeddingCreate.mockRejectedValue(new Error('fetch failed'));
			mockQdrant.scroll.mockRejectedValue(new Error('Qdrant also down'));

			const result = await handleCodebaseSearch({ query: 'test', workspace: '/ws' });
			expect((result as any).isError).toBe(true);
			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.status).toBe('embedding_unreachable');
		});
	});
});

// ============================================================
// #3344 — transport resilience, hash convergence, filtered search
// ============================================================

describe('#3344 transport resilience + hash convergence', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockGetQdrantClient.mockReturnValue(mockQdrant);
		mockExistsSync.mockReturnValue(true);
		mockReaddirSync.mockReturnValue([]);
	});

	test('transient fetch failed on getCollection is retried once, search succeeds', async () => {
		process.env.EMBEDDING_API_KEY = 'test-key';
		try {
			// #4352: variants are probed in parallel, so count the calls of the variant that failed.
			const callsByName: Record<string, number> = {};
			let failedName: string | null = null;
			mockQdrant.getCollection.mockImplementation(async (name: string) => {
				callsByName[name] = (callsByName[name] ?? 0) + 1;
				if (failedName === null) {
					failedName = name;
					const inner: any = new Error('read ECONNRESET'); inner.code = 'ECONNRESET';
					const outer: any = new TypeError('fetch failed'); outer.cause = inner;
					throw outer;
				}
				return { status: 'green', points_count: 10 };
			});
			mockEmbeddingCreate.mockResolvedValue({ data: [{ embedding: new Array(8).fill(0.1) }] });
			mockQdrant.query.mockResolvedValue({ points: [] });

			const result = await handleCodebaseSearch({ query: 'foo', workspace: '/ws' });
			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.status).toBe('success');
			expect(callsByName[failedName!]).toBe(2); // exactly one retry, then success
		} finally {
			delete process.env.EMBEDDING_API_KEY;
		}
	});

	test('persistent transport failure surfaces classified error with real errno', async () => {
		const fetchMock = vi.fn().mockRejectedValue(new Error('probe refused'));
		vi.stubGlobal('fetch', fetchMock);
		try {
			const inner: any = new Error('connect ETIMEDOUT 1.2.3.4:443'); inner.code = 'ETIMEDOUT';
			const outer: any = new TypeError('fetch failed'); outer.cause = inner;
			mockQdrant.getCollection.mockRejectedValue(outer);

			const result = await handleCodebaseSearch({ query: 'foo', workspace: '/ws' });
			const parsed = JSON.parse(result.content[0].text);
			expect(result.isError).toBe(true);
			expect(parsed.status).toBe('qdrant_unreachable');
			expect(parsed.message).toContain('ETIMEDOUT');
		} finally {
			vi.unstubAllGlobals();
		}
	});

	test('hash convergence: lowercase-backslash, forward-slash and canonical Windows fsPath forms converge', () => {
		// Criterion added in #3344 (comment 15:11Z): the hash produced for the
		// lowercase-backslash, forward-slash and canonical Windows fsPath forms must
		// converge — every form's variant set contains the canonical fsPath hash, so
		// whatever form the caller passes, the real indexed collection is reachable.
		const fsPathCanonical = 'D:\\dev\\CoursIA-2';
		const fwdSlash = 'D:/dev/CoursIA-2';
		const lowerBackslash = 'd:\\dev\\CoursIA-2';
		const lowerFwd = 'd:/dev/CoursIA-2';

		const canonicalHash = getWorkspaceCollectionName(fsPathCanonical);
		const fwdHash = getWorkspaceCollectionName(fwdSlash);

		const vCanonical = getWorkspaceCollectionVariants(fsPathCanonical);
		const vFwd = getWorkspaceCollectionVariants(fwdSlash);
		const vLowerBack = getWorkspaceCollectionVariants(lowerBackslash);
		const vLowerFwd = getWorkspaceCollectionVariants(lowerFwd);

		// Canonical fsPath hash reachable from every input form
		expect(vCanonical).toContain(canonicalHash);
		expect(vFwd).toContain(canonicalHash);
		expect(vLowerBack).toContain(canonicalHash);
		expect(vLowerFwd).toContain(canonicalHash);
		// Forward-slash canonical hash reachable too
		expect(vCanonical).toContain(fwdHash);
		expect(vLowerBack).toContain(fwdHash);
		// Double-escaped input (JSON/MCP passing) also converges
		const doubleEscaped = getWorkspaceCollectionVariants('d:\\\\dev\\\\CoursIA-2');
		expect(doubleEscaped).toContain(canonicalHash);
	});

	test('#5493: filtered search on a CoursIA-2 workspace drops hits outside directory_prefix (filePath post-filter, no pathSegments must)', async () => {
		process.env.EMBEDDING_API_KEY = 'test-key';
		try {
			mockQdrant.getCollection.mockResolvedValue({ status: 'green', points_count: 42 });
			mockEmbeddingCreate.mockResolvedValue({ data: [{ embedding: new Array(8).fill(0.1) }] });
			mockQdrant.query.mockResolvedValue({
				points: [
					{ score: 0.75, payload: { filePath: 'scripts\\deploy.ps1', codeChunk: 'param($Workspace)', startLine: 1, endLine: 3 } },
					{ score: 0.74, payload: { filePath: 'src\\deploy.ts', codeChunk: 'export function deploy() {}', startLine: 1, endLine: 3 } }
				]
			});

			const result = await handleCodebaseSearch({
				query: 'coordination adjoint dispatch workflow',
				workspace: 'D:\\dev\\CoursIA-2',
				directory_prefix: 'scripts'
			});
			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.status).toBe('success');
			expect(parsed.results_count).toBe(1);
			expect(parsed.results[0].file_path).toBe('scripts\\deploy.ps1');
			expect(parsed.directory_prefix_filter).toMatchObject({
				prefix: 'scripts',
				applied: 'filePath',
				candidates_matched: 1,
				candidates_filtered_out: 1,
			});
			// ws-* points carry no pathSegments: the filter must not be pushed to Qdrant.
			const [, opts] = mockQdrant.query.mock.calls[0];
			expect(opts.filter.must).toBeUndefined();
		} finally {
			delete process.env.EMBEDDING_API_KEY;
		}
	});

	// ============================================================
	// #5493 — directory_prefix on ws-* collections (payload without pathSegments)
	// ============================================================
	describe('handleCodebaseSearch - directory_prefix on ws-* points without pathSegments (#5493)', () => {
		beforeEach(() => {
			process.env.EMBEDDING_API_KEY = 'test-key';
			mockQdrant.getCollection.mockResolvedValue({ status: 'green', points_count: 1000 });
			mockEmbeddingCreate.mockResolvedValue({ data: [{ embedding: new Array(8).fill(0.1) }] });
			resetCodebaseEmbeddingBreaker();
			resetCodebaseEmbeddingClient();
		});

		afterEach(() => {
			delete process.env.EMBEDDING_API_KEY;
			resetCodebaseEmbeddingBreaker();
		});

		// Payload EXACTLY as runWsIndexWriter writes it today (toZooPointPayload):
		// filePath, codeChunk, startLine, endLine, segmentHash — NO pathSegments.
		const wsPoint = (filePath: string, score = 0.8) => ({
			score,
			payload: { filePath, codeChunk: `chunk of ${filePath}`, startLine: 1, endLine: 2 }
		});

		test('returns only hits under the prefix when ws-* points carry no pathSegments (measured scenario)', async () => {
			mockQdrant.query.mockResolvedValue({
				points: [
					wsPoint('argumentation_analysis/agents/core/context/strategist.py', 0.81),
					wsPoint('argumentation_analysis/agents/core/context_extra/other.py', 0.80),
					wsPoint('argumentation_analysis/agents/core/analysis/foo.py', 0.79),
				]
			});

			const result = await handleCodebaseSearch({
				query: 'strategist selection',
				workspace: '/ws',
				directory_prefix: 'argumentation_analysis/agents/core/context',
			});
			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.status).toBe('success');
			expect(parsed.results.map((r: any) => r.file_path)).toEqual([
				'argumentation_analysis/agents/core/context/strategist.py'
			]);
			expect(parsed.directory_prefix_filter).toMatchObject({
				prefix: 'argumentation_analysis/agents/core/context',
				applied: 'filePath',
				candidates_matched: 1,
				candidates_filtered_out: 2,
			});
			// `context_extra` is NOT under `context`: the boundary is segment-wise.
			const [, opts] = mockQdrant.query.mock.calls[0];
			expect(opts.filter.must).toBeUndefined();
		});

		test('normalizes backslash/forward-slash on both prefix and payload filePath', async () => {
			mockQdrant.query.mockResolvedValue({
				points: [
					wsPoint('argumentation_analysis\\agents\\core\\context\\strategist.py', 0.81),
					wsPoint('argumentation_analysis\\agents\\core\\contextual\\other.py', 0.80),
				]
			});
			const result = await handleCodebaseSearch({
				query: 'strategist selection',
				workspace: 'D:\\dev\\CoursIA-2',
				directory_prefix: 'argumentation_analysis\\agents\\core\\context\\',
			});
			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.results.map((r: any) => r.file_path)).toEqual([
				'argumentation_analysis\\agents\\core\\context\\strategist.py'
			]);
			expect(parsed.directory_prefix_filter.segments).toEqual([
				'argumentation_analysis', 'agents', 'core', 'context'
			]);
		});

		test('prefixes deeper than the old 5-segment cap filter on the FULL segment list', async () => {
			mockQdrant.query.mockResolvedValue({
				points: [
					wsPoint('a/b/c/d/e/f/g/target.ts', 0.9),
					wsPoint('a/b/c/d/e/f/h/sibling.ts', 0.89), // shares the first 6, differs on segment 7
					wsPoint('a/b/c/d/e/f/gx/other.ts', 0.88),
				]
			});
			const result = await handleCodebaseSearch({ query: 'target', workspace: '/ws', directory_prefix: 'a/b/c/d/e/f/g' });
			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.results.map((r: any) => r.file_path)).toEqual(['a/b/c/d/e/f/g/target.ts']);
			expect(parsed.directory_prefix_filter.candidates_filtered_out).toBe(2);
		});

		test('all candidates outside the prefix → explicit directory_prefix_warning instead of a silent empty list', async () => {
			mockQdrant.query.mockResolvedValue({
				points: [wsPoint('src/a.ts'), wsPoint('src/b.ts')]
			});
			const result = await handleCodebaseSearch({ query: 'thing', workspace: '/ws', directory_prefix: 'docs/harness' });
			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.status).toBe('success');
			expect(parsed.results_count).toBe(0);
			expect(parsed.directory_prefix_filter).toMatchObject({
				prefix: 'docs/harness',
				applied: 'filePath',
				candidates_matched: 0,
				candidates_filtered_out: 2,
			});
			expect(parsed.directory_prefix_warning).toMatch(/docs\/harness/);
			expect(parsed.directory_prefix_warning).toMatch(/excluded all 2 candidate/);
		});

		test('text fallback (#3279) also filters by filePath — no pathSegments must on scroll', async () => {
			mockQdrant.getCollection.mockResolvedValue({ status: 'green', points_count: 10 });
			mockEmbeddingCreate.mockRejectedValue(new Error('fetch failed: connection refused'));
			mockQdrant.scroll.mockImplementation((_coll: string, opts: any) => {
				const include = opts?.with_payload?.include;
				if (Array.isArray(include) && include.includes('codeChunk')) {
					return Promise.resolve({
						points: [
							{ payload: { filePath: 'src/tools/in.ts', codeChunk: 'export function needle() {}', startLine: 1, endLine: 1 } },
							{ payload: { filePath: 'src/other/out.ts', codeChunk: 'export function needle() {}', startLine: 1, endLine: 1 } },
						]
					});
				}
				return Promise.resolve({ points: [] });
			});

			const result = await handleCodebaseSearch({ query: 'needle', workspace: '/ws', directory_prefix: 'src/tools' });
			expect((result as any).isError).toBe(false);
			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.fallback_used).toBe(true);
			expect(parsed.results_count).toBe(1);
			expect(parsed.results[0].file_path).toBe('src/tools/in.ts');
			expect(parsed.directory_prefix_filter).toMatchObject({ prefix: 'src/tools', applied: 'filePath' });
			const scrollCall = mockQdrant.scroll.mock.calls.find((c: any[]) => c[1]?.with_payload?.include?.includes('codeChunk'));
			expect(scrollCall).toBeTruthy();
			expect(scrollCall![1].filter.must).toBeUndefined();
			expect(scrollCall![1].filter.must_not).toEqual(expect.any(Array));
		});
	});

	describe('#5493 directory_prefix helpers', () => {
		test('directoryPrefixSegments normalizes separators/leading ./ and lowercases', () => {
			expect(directoryPrefixSegments('.\\src\\Tools/')).toEqual(['src', 'tools']);
			expect(directoryPrefixSegments('./src/tools')).toEqual(['src', 'tools']);
			expect(directoryPrefixSegments('///')).toEqual([]);
		});

		test('filePathMatchesDirectoryPrefix is segment-wise (not string-prefix), tolerant to separators/case', () => {
			const segs = directoryPrefixSegments('src/tools');
			expect(filePathMatchesDirectoryPrefix('src/tools/a.ts', segs)).toBe(true);
			expect(filePathMatchesDirectoryPrefix('SRC\\Tools\\sub\\a.ts', segs)).toBe(true);
			expect(filePathMatchesDirectoryPrefix('src/tools-old/a.ts', segs)).toBe(false);
			expect(filePathMatchesDirectoryPrefix('src/a.ts', segs)).toBe(false);
			expect(filePathMatchesDirectoryPrefix('anything', [])).toBe(true);
		});
	});

	// ============================================================
	// #5824 — directory_prefix on a bounded pool: enlarged retry, thin-match warning
	// ============================================================
	describe('handleCodebaseSearch - directory_prefix on a bounded pool (#5824)', () => {
		let prevSeatSearchTimeout: string | undefined;
		beforeEach(() => {
			// #2485 — tests/setup-env.ts loads the seat's .env. A seat that pins
			// QDRANT_SEARCH_TIMEOUT_MS (120 000 ms on po-2024) makes the widened retry's own
			// delay exceed the 50 s default deadline, so the retry is skipped and the tests
			// that expect it read one query. Cleared here; the seat shape is pinned below.
			prevSeatSearchTimeout = process.env.QDRANT_SEARCH_TIMEOUT_MS;
			delete process.env.QDRANT_SEARCH_TIMEOUT_MS;
			process.env.EMBEDDING_API_KEY = 'test-key';
			mockQdrant.getCollection.mockResolvedValue({ status: 'green', points_count: 1000 });
			mockEmbeddingCreate.mockResolvedValue({ data: [{ embedding: new Array(8).fill(0.1) }] });
			resetCodebaseEmbeddingBreaker();
			resetCodebaseEmbeddingClient();
		});

		afterEach(() => {
			delete process.env.EMBEDDING_API_KEY;
			if (prevSeatSearchTimeout === undefined) delete process.env.QDRANT_SEARCH_TIMEOUT_MS;
			else process.env.QDRANT_SEARCH_TIMEOUT_MS = prevSeatSearchTimeout;
			resetCodebaseEmbeddingBreaker();
		});

		const wsPoint = (filePath: string, score = 0.8) => ({
			score,
			payload: { filePath, codeChunk: `chunk of ${filePath}`, startLine: 1, endLine: 2 }
		});

		test('a prefix that empties the first pool retries once over the over-fetch cap and returns the hits found there', async () => {
			// limit 6 -> first pool queryLimit = min(max(300, 60), 500) = 300, the lot of a call
			// that carries a directory_prefix (#5820 PR 1); the retry goes to PREFIX_OVERFETCH_CAP = 500.
			mockQdrant.query
				.mockResolvedValueOnce({ points: [wsPoint('src/a.ts', 0.9), wsPoint('src/b.ts', 0.89)] })
				.mockResolvedValueOnce({
					points: [
						wsPoint('src/a.ts', 0.9),
						wsPoint('docs/harness/clean-cycle-exit.md', 0.82),
						wsPoint('docs/harness/x.md', 0.81),
					]
				});

			const result = await handleCodebaseSearch({ query: 'clean cycle exit postcondition', workspace: '/ws', directory_prefix: 'docs', limit: 6 });
			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.status).toBe('success');
			expect(parsed.results.map((r: any) => r.file_path).sort()).toEqual([
				'docs/harness/clean-cycle-exit.md',
				'docs/harness/x.md',
			]);
			expect(parsed.directory_prefix_filter).toMatchObject({
				prefix: 'docs',
				query_limit: 500,
				retried_from_query_limit: 300,
				candidates_matched: 2,
				candidates_filtered_out: 1,
			});
			expect(mockQdrant.query).toHaveBeenCalledTimes(2);
			expect(mockQdrant.query.mock.calls[1][1].limit).toBe(500);
			expect(parsed.directory_prefix_warning).toBeUndefined();
		});

		test('a retry that finds nothing stays at 0 results, with the warning naming the retried pool', async () => {
			mockQdrant.query.mockResolvedValue({ points: [wsPoint('src/a.ts'), wsPoint('src/b.ts')] });
			const result = await handleCodebaseSearch({ query: 'thing', workspace: '/ws', directory_prefix: 'docs', limit: 6 });
			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.status).toBe('success');
			expect(parsed.results_count).toBe(0);
			expect(mockQdrant.query).toHaveBeenCalledTimes(2);
			expect(parsed.directory_prefix_filter).toMatchObject({
				query_limit: 500,
				retried_from_query_limit: 300,
				candidates_matched: 0,
				candidates_filtered_out: 2,
			});
			expect(parsed.directory_prefix_warning).toMatch(/excluded all 2 candidate/);
			expect(parsed.directory_prefix_warning).toMatch(/retried from 300/);
		});

		test('a widened retry that throws keeps the first bounded pool as the answer instead of returning the error', async () => {
			// First pool: 2 candidates, both outside the prefix. Every later query (the
			// widened one and its transport re-retry) fails on the transport. The
			// classifier's /healthz probe is stubbed dead, so the mode is deterministic.
			vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('probe refused')));
			try {
				mockQdrant.query
					.mockResolvedValueOnce({ points: [wsPoint('src/a.ts', 0.9), wsPoint('src/b.ts', 0.89)] })
					.mockRejectedValue(Object.assign(new Error('fetch failed'), { code: 'ECONNRESET' }));

				const result = await handleCodebaseSearch({ query: 'thing', workspace: '/ws', directory_prefix: 'docs', limit: 6 });
				expect(result.isError).not.toBe(true);
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.status).toBe('success');
				expect(parsed.results_count).toBe(0);
				expect(mockQdrant.query).toHaveBeenCalledTimes(3);
				expect(mockQdrant.query.mock.calls[1][1].limit).toBe(500);
				expect(mockQdrant.query.mock.calls[2][1].limit).toBe(500);
				// The report is the one of the FIRST pool: no widened pool was served.
				expect(parsed.directory_prefix_filter).toMatchObject({
					query_limit: 300,
					candidates_matched: 0,
					candidates_filtered_out: 2,
					retry_failed: { limit: 500, mode: 'qdrant_unreachable' },
				});
				expect(parsed.directory_prefix_filter.retried_from_query_limit).toBeUndefined();
				expect(parsed.directory_prefix_warning).toMatch(/excluded all 2 candidate/);
				expect(parsed.directory_prefix_warning).not.toMatch(/retried from/);
				expect(parsed.directory_prefix_warning).toMatch(/widened retry over 500 candidate\(s\) failed \(qdrant_unreachable\), result kept from the first pool/);
			} finally {
				vi.unstubAllGlobals();
			}
		});
		test('a widened retry is not started when the time left before the deadline is under its own delay (review P3-2)', async () => {
			// The retry's own delay is QDRANT_SEARCH_TIMEOUT_MS (30 s by default); with a
			// 20 s deadline, ~20 s are left at the gate - under 30 s. The widened query
			// could not finish before the deadline response, which would replace the
			// first pool: not started, the first pool stays the answer.
			const prevTimeout = process.env.QDRANT_SEARCH_TIMEOUT_MS;
			const prevDeadline = process.env.CODEBASE_SEARCH_DEADLINE_MS;
			process.env.QDRANT_SEARCH_TIMEOUT_MS = '30000';
			process.env.CODEBASE_SEARCH_DEADLINE_MS = '20000';
			try {
				mockQdrant.query.mockResolvedValue({ points: [wsPoint('src/a.ts', 0.9), wsPoint('src/b.ts', 0.89)] });

				const result = await handleCodebaseSearch({ query: 'thing', workspace: '/ws', directory_prefix: 'docs', limit: 6 });
				expect(result.isError).not.toBe(true);
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.status).toBe('success');
				expect(parsed.results_count).toBe(0);
				expect(mockQdrant.query).toHaveBeenCalledTimes(1);
				expect(parsed.directory_prefix_filter).toMatchObject({
					query_limit: 300,
					candidates_matched: 0,
					candidates_filtered_out: 2,
					retry_skipped: { limit: 500, own_delay_ms: 30000 },
				});
				const skipped = parsed.directory_prefix_filter.retry_skipped;
				expect(skipped.remaining_ms).toBeGreaterThan(0);
				expect(skipped.remaining_ms).toBeLessThanOrEqual(20000);
				expect(parsed.directory_prefix_filter.retried_from_query_limit).toBeUndefined();
				expect(parsed.directory_prefix_filter.retry_failed).toBeUndefined();
				expect(parsed.directory_prefix_warning).toMatch(/excluded all 2 candidate/);
				expect(parsed.directory_prefix_warning).toMatch(/widened retry over 500 candidate\(s\) was not started/);
				expect(parsed.directory_prefix_warning).toMatch(/result kept from the first pool/);
			} finally {
				if (prevTimeout === undefined) delete process.env.QDRANT_SEARCH_TIMEOUT_MS; else process.env.QDRANT_SEARCH_TIMEOUT_MS = prevTimeout;
				if (prevDeadline === undefined) delete process.env.CODEBASE_SEARCH_DEADLINE_MS; else process.env.CODEBASE_SEARCH_DEADLINE_MS = prevDeadline;
			}
		});

		test('a seat QDRANT_SEARCH_TIMEOUT_MS above the default deadline skips the widened retry (#2485)', async () => {
			// po-2024's .env pins 120 000 ms: the widened retry's own delay (120 s) exceeds the
			// 50 s default deadline, so it is not started and the first pool stays the answer.
			process.env.QDRANT_SEARCH_TIMEOUT_MS = '120000';
			mockQdrant.query.mockResolvedValue({ points: [wsPoint('src/a.ts', 0.9), wsPoint('src/b.ts', 0.89)] });

			const result = await handleCodebaseSearch({ query: 'thing', workspace: '/ws', directory_prefix: 'docs', limit: 6 });
			const parsed = JSON.parse(result.content[0].text);
			expect(mockQdrant.query).toHaveBeenCalledTimes(1);
			expect(parsed.directory_prefix_filter.retry_skipped).toMatchObject({ limit: 500, own_delay_ms: 120000 });
			expect(parsed.directory_prefix_filter.retry_skipped.remaining_ms).toBeLessThanOrEqual(50000);
		});

		test('a failing widened retry whose failure probe hangs is capped at 2 s and keeps the first pool (review P3-2)', async () => {
			// The probe never answers: uncapped, the classifier's /healthz (5 s timeout)
			// held the answer past a short deadline and the deadline response replaced
			// the first pool. The race resolves `unknown` at 2 s instead.
			const prevTimeout = process.env.QDRANT_SEARCH_TIMEOUT_MS;
			process.env.QDRANT_SEARCH_TIMEOUT_MS = '30000';
			vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
			const started = Date.now();
			try {
				mockQdrant.query
					.mockResolvedValueOnce({ points: [wsPoint('src/a.ts', 0.9), wsPoint('src/b.ts', 0.89)] })
					.mockRejectedValue(Object.assign(new Error('fetch failed'), { code: 'ECONNRESET' }));

				const result = await handleCodebaseSearch({ query: 'thing', workspace: '/ws', directory_prefix: 'docs', limit: 6 });
				const elapsed = Date.now() - started;
				expect(result.isError).not.toBe(true);
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.status).toBe('success');
				expect(parsed.results_count).toBe(0);
				expect(mockQdrant.query).toHaveBeenCalledTimes(3);
				expect(parsed.directory_prefix_filter).toMatchObject({
					query_limit: 300,
					retry_failed: { limit: 500, mode: 'unknown' },
				});
				expect(parsed.directory_prefix_filter.retried_from_query_limit).toBeUndefined();
				expect(parsed.directory_prefix_warning).toMatch(/widened retry over 500 candidate\(s\) failed \(unknown\), result kept from the first pool/);
				// 400 ms transport backoff + 2 s probe cap; the uncapped /healthz probe
				// would have held the answer ~5.4 s.
				expect(elapsed).toBeGreaterThanOrEqual(2400);
				expect(elapsed).toBeLessThan(4000);
			} finally {
				vi.unstubAllGlobals();
				if (prevTimeout === undefined) delete process.env.QDRANT_SEARCH_TIMEOUT_MS; else process.env.QDRANT_SEARCH_TIMEOUT_MS = prevTimeout;
			}
		});

		test('a deadline that falls during the widened retry names the qdrant_query phase (review P3-1)', async () => {
			// Own delay 1 s, deadline 2 s: the gate lets the retry start; the retry query
			// never answers, so the deadline fires while it runs. Before the fix the phase
			// still read post_processing and the caller got status `unknown`.
			const prevTimeout = process.env.QDRANT_SEARCH_TIMEOUT_MS;
			const prevDeadline = process.env.CODEBASE_SEARCH_DEADLINE_MS;
			process.env.QDRANT_SEARCH_TIMEOUT_MS = '1000';
			process.env.CODEBASE_SEARCH_DEADLINE_MS = '2000';
			try {
				mockQdrant.query
					.mockResolvedValueOnce({ points: [wsPoint('src/a.ts', 0.9), wsPoint('src/b.ts', 0.89)] })
					.mockImplementation(() => new Promise(() => {}));

				const result = await handleCodebaseSearch({ query: 'thing', workspace: '/ws', directory_prefix: 'docs', limit: 6 });
				expect(result.isError).toBe(true);
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.status).toBe('qdrant_backend_slow');
				expect(parsed.phase).toBe('qdrant_query');
				expect(parsed.deadline_ms).toBe(2000);
				expect(mockQdrant.query).toHaveBeenCalledTimes(2);
			} finally {
				if (prevTimeout === undefined) delete process.env.QDRANT_SEARCH_TIMEOUT_MS; else process.env.QDRANT_SEARCH_TIMEOUT_MS = prevTimeout;
				if (prevDeadline === undefined) delete process.env.CODEBASE_SEARCH_DEADLINE_MS; else process.env.CODEBASE_SEARCH_DEADLINE_MS = prevDeadline;
			}
		});

		test('a prefix that keeps 1 candidate of 10 (10 %) with limit 10 warns instead of answering silently (p30 shape)', async () => {
			mockQdrant.query.mockResolvedValue({
				points: [
					wsPoint('mcps/internal/servers/jupyter-mcp-server/package.json', 0.55),
					...Array.from({ length: 9 }, (_, i) => wsPoint(`src/file${i}.ts`, 0.9)),
				]
			});
			// min_score 0.3 keeps the off-topic candidate: package.json takes the ×0.75
			// data-file malus (0.55 -> 0.41), under the 0.5 default.
			// The prefix directory itself does not exist on disk; the matched file stays
			// reachable (existsSync is false on the bare prefix path only).
			mockExistsSync.mockImplementation((p: any) => !String(p).endsWith('jupyter-mcp-server'));
			const result = await handleCodebaseSearch({
				query: 'papermill async job logs progress notebook execution timeout',
				workspace: '/ws',
				directory_prefix: 'mcps/internal/servers/jupyter-mcp-server',
				limit: 10,
				min_score: 0.3,
			});
			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.status).toBe('success');
			expect(parsed.results_count).toBe(1);
			expect(mockQdrant.query).toHaveBeenCalledTimes(1);
			expect(parsed.directory_prefix_filter).toMatchObject({ candidates_matched: 1, candidates_filtered_out: 9 });
			expect(parsed.directory_prefix_warning).toMatch(/kept only 1 of 10 candidate/);
			expect(parsed.directory_prefix_warning).toMatch(/no directory 'mcps\/internal\/servers\/jupyter-mcp-server' exists under/);
		});

		test('a normal partial match (5 of 24, limit 8) carries no warning', async () => {
			mockQdrant.query.mockResolvedValue({
				points: [
					...Array.from({ length: 5 }, (_, i) => wsPoint(`scripts/git/f${i}.py`, 0.8)),
					...Array.from({ length: 19 }, (_, i) => wsPoint(`src/f${i}.ts`, 0.8)),
				]
			});
			const result = await handleCodebaseSearch({ query: 'scripts git', workspace: '/ws', directory_prefix: 'scripts/git', limit: 8 });
			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.directory_prefix_filter).toMatchObject({ candidates_matched: 5, candidates_filtered_out: 19 });
			expect(parsed.directory_prefix_warning).toBeUndefined();
		});
	});

	// ============================================================
	// #5820 PR 1 — the candidate lot no longer follows the page
	// Census of 20/12 on the served collection: 27 of 66 recorded calls missed their target;
	// for the 10 replayed, the target WAS indexed and tests, docs or a file quoting it sat
	// above it in a lot of `min(3 × limit, 50)` (9 to 45 candidates). The re-ranking only
	// orders what the lot holds.
	// ============================================================
	describe('handleCodebaseSearch - candidate lot (#5820 PR 1)', () => {
		beforeEach(() => {
			process.env.EMBEDDING_API_KEY = 'test-key';
			mockQdrant.getCollection.mockResolvedValue({ status: 'green', points_count: 1000 });
			mockEmbeddingCreate.mockResolvedValue({ data: [{ embedding: new Array(8).fill(0.1) }] });
			resetCodebaseEmbeddingBreaker();
			resetCodebaseEmbeddingClient();
		});

		afterEach(() => {
			delete process.env.EMBEDDING_API_KEY;
			resetCodebaseEmbeddingBreaker();
		});

		const wsPoint = (filePath: string, score = 0.8) => ({
			score,
			payload: { filePath, codeChunk: `chunk of ${filePath}`, startLine: 1, endLine: 2 }
		});

		test('the lot is the same whatever the page asked — 3, 15 or 50', async () => {
			for (const limit of [3, 15, 50]) {
				mockQdrant.query.mockClear();
				mockQdrant.query.mockResolvedValue({ points: [wsPoint('src/a.ts', 0.9)] });
				const result = await handleCodebaseSearch({ query: 'thing', workspace: '/ws', limit });
				expect(JSON.parse(result.content[0].text).status).toBe('success');
				// Every vector query of the call (main corpus, supplement) is bounded by the lot.
				expect(mockQdrant.query.mock.calls.length).toBeGreaterThan(0);
				for (const [, opts] of mockQdrant.query.mock.calls) {
					expect(opts.limit).toBe(CANDIDATE_LOT);
				}
			}
		});

		test('a call that carries a directory_prefix gets 300', async () => {
			mockQdrant.query.mockResolvedValue({
				points: [wsPoint('scripts/git/a.py', 0.9), ...Array.from({ length: 6 }, (_, i) => wsPoint(`src/f${i}.ts`))]
			});
			const result = await handleCodebaseSearch({ query: 'scripts git', workspace: '/ws', directory_prefix: 'scripts/git', limit: 8 });
			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.status).toBe('success');
			expect(parsed.results.map((r: any) => r.file_path)).toEqual(['scripts/git/a.py']);
			expect(mockQdrant.query.mock.calls[0][1].limit).toBe(300);
			expect(parsed.directory_prefix_filter).toMatchObject({ query_limit: 300, candidates_matched: 1, candidates_filtered_out: 6 });
		});

		test('a target beyond the old lot of its page is a candidate, and the malus does the rest (p39 of #5820)', async () => {
			// 60 test files, 2 chunks each, at 0.80 — then the organ script at 0.70: raw rank
			// 121. Before #5820 a page of 15 drew 45 candidates: the script was never one.
			// In the fixed lot it is, and 0.80 × 0.85 = 0.68 leaves it first of the page.
			mockQdrant.query.mockResolvedValue({
				points: [
					...Array.from({ length: 60 }, (_, i) => wsPoint(`src/__tests__/t${i}.test.ts`, 0.80)),
					...Array.from({ length: 60 }, (_, i) => wsPoint(`src/__tests__/t${i}.test.ts`, 0.79)),
					wsPoint('scripts/hooks/guard-credential-read.js', 0.70)
				]
			});

			const result = await handleCodebaseSearch({ query: 'PowerShell envelope recognition guard-credential-read hook', workspace: '/ws' });
			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.status).toBe('success');
			expect(parsed.results_count).toBe(15);
			expect(parsed.results[0].file_path).toBe('scripts/hooks/guard-credential-read.js');
			expect(parsed.results[0].score).toBe(0.70);
			expect(parsed.test_file_malus_applied).toBe(14);
		});
	});

	// ============================================================
	// #5820 PR 2 — the block-expansion pre-pass bounded by the page
	// ============================================================
	describe('handleCodebaseSearch - bounded pre-pass (#5820 PR 2)', () => {
		// Same synthetic file as the block-expansion suite: body lines 6 and 7 are ADJACENT
		// stored chunks that both expand to the SAME block (5-9).
		const TS_CONTENT = [
			"import { join } from 'path';",
			'',
			'const VALUE = 42;',
			'',
			'export async function searchSemantic(query: string): Promise<Result> {',
			'\tconst filter = buildFilter(query);',
			'\tconst rows = await joinWithPostgres(filter);',
			'\treturn { rows, filter };',
			'}',
			'',
			'export function other() {',
			'\treturn 1;',
			'}'
		].join('\n');
		const LINE_6 = '\tconst filter = buildFilter(query);';
		const LINE_7 = '\tconst rows = await joinWithPostgres(filter);';
		const point = (filePath: string, line: number, codeChunk: string, score: number) => ({
			score, payload: { filePath, codeChunk, startLine: line, endLine: line }
		});
		const filesRead = () => mockReadFileSync.mock.calls.map(c => String(c[0]).replace(/\\/g, '/'));

		beforeEach(() => {
			vi.clearAllMocks();
			mockGetQdrantClient.mockReturnValue(mockQdrant);
			mockExistsSync.mockReturnValue(true);
			mockReaddirSync.mockReturnValue([]);
			mockStatSync.mockReturnValue({ size: 1000 });
			mockReadFileSync.mockReturnValue(TS_CONTENT);
			process.env.EMBEDDING_API_KEY = 'test-key';
			mockQdrant.getCollection.mockResolvedValue({ status: 'green' });
			mockEmbeddingCreate.mockResolvedValue({ data: [{ embedding: new Array(8).fill(0.1) }] });
		});

		afterEach(() => {
			delete process.env.EMBEDDING_API_KEY;
		});

		test('the walk stops on a full page: a pool of 30 is ranged over its first 3 hits, and 3 files are read', async () => {
			// 30 distinct source files, one hit each. The whole-pool pre-pass expanded all 30
			// (30 files read) to serve 3; the bounded walk ranges the page and stops.
			mockQdrant.query.mockResolvedValue({
				points: Array.from({ length: 30 }, (_, i) => point(`src/f${i}.ts`, 7, LINE_7, 0.9 - i * 0.01))
			});

			const result = await handleCodebaseSearch({ query: 'postgres join', workspace: '/ws', limit: 3 });
			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.status).toBe('success');
			expect(parsed.results.map((r: any) => r.file_path)).toEqual(['src/f0.ts', 'src/f1.ts', 'src/f2.ts']);
			// Rendered as blocks, exactly as before.
			expect(parsed.block_expansion_applied).toBe(3);
			expect(parsed.results[0].start_line).toBe(5);
			expect(parsed.results[0].end_line).toBe(9);
			expect(parsed.results[0].match_lines).toBe('7-7');
			expect(filesRead().filter(p => p.includes('/src/f'))).toEqual(['/ws/src/f0.ts', '/ws/src/f1.ts', '/ws/src/f2.ts']);
			expect(mockReadFileSync).toHaveBeenCalledTimes(3);
		});

		test('an echo on the page extends the walk by a lot, never to the whole pool; the counter counts what was examined', async () => {
			// 5 files × 2 adjacent lines (each pair expands to the same block), page of 4. Lots of
			// 4, 6 then 9 hits: 8 make the page's four files; the 9th (the first line of the 5th
			// file) is ranged for the round that ends the walk. The 10th is past the full page.
			const points: ReturnType<typeof point>[] = [];
			for (let f = 0; f < 5; f++) {
				points.push(point(`src/e${f}.ts`, 7, LINE_7, 0.9 - f * 0.02));
				points.push(point(`src/e${f}.ts`, 6, LINE_6, 0.89 - f * 0.02));
			}
			mockQdrant.query.mockResolvedValue({ points });

			const result = await handleCodebaseSearch({ query: 'postgres join', workspace: '/ws', limit: 4 });
			const parsed = JSON.parse(result.content[0].text);
			expect(parsed.status).toBe('success');
			expect(parsed.results.map((r: any) => r.file_path)).toEqual(['src/e0.ts', 'src/e1.ts', 'src/e2.ts', 'src/e3.ts']);
			// One read per examined file (e4 once for its first line): the echo of e4 — the 10th
			// hit — is past the full page, so it is neither read nor counted: the pool holds 5
			// echoes, 4 are examined and reported.
			expect(filesRead().map(p => p.replace(/^.*?\/ws\//, ''))).toEqual(['src/e0.ts', 'src/e1.ts', 'src/e2.ts', 'src/e3.ts', 'src/e4.ts']);
			expect(parsed.overlapping_chunks_merged).toBe(4);
		});
	});

	// ============================================================
	// #2609 V2(a) — query-time block expansion
	// ============================================================
	describe('block expansion (#2609 V2(a))', () => {
		// Synthetic TS file: the anchor line lives INSIDE searchSemantic (line 7, 1-based).
		// The nearest declaration above is the export function on line 5; braces close on line 9.
		const TS_CONTENT = [
			"import { join } from 'path';",
			'',
			'const VALUE = 42;',
			'',
			'export async function searchSemantic(query: string): Promise<Result> {',
			'\tconst filter = buildFilter(query);',
			'\tconst rows = await joinWithPostgres(filter);',
			'\treturn { rows, filter };',
			'}',
			'',
			'export function other() {',
			'\treturn 1;',
			'}'
		].join('\n');
		const ANCHOR_1BASED = 7; // '\tconst rows = await joinWithPostgres(filter);'
		const ANCHOR_LINE = '\tconst rows = await joinWithPostgres(filter);';

		beforeEach(() => {
			vi.clearAllMocks();
			mockGetQdrantClient.mockReturnValue(mockQdrant);
			mockExistsSync.mockReturnValue(true);
			mockReaddirSync.mockReturnValue([]);
			mockStatSync.mockReturnValue({ size: 1000 });
			mockReadFileSync.mockReturnValue(TS_CONTENT);
			process.env.EMBEDDING_API_KEY = 'test-key';
			mockQdrant.getCollection.mockResolvedValue({ status: 'green' });
			mockEmbeddingCreate.mockResolvedValue({ data: [{ embedding: new Array(8).fill(0.1) }] });
		});

		afterEach(() => {
			delete process.env.CODEBASE_BLOCK_EXPANSION;
			delete process.env.EMBEDDING_API_KEY;
		});

		test('handler renders the enclosing declaration block, not the matched line', async () => {
			mockQdrant.query.mockResolvedValue({
				points: [{
					score: 0.8,
					payload: { filePath: 'src/search-semantic.tool.ts', codeChunk: ANCHOR_LINE, startLine: ANCHOR_1BASED, endLine: ANCHOR_1BASED }
				}]
			});

			const result = await handleCodebaseSearch({ query: 'postgres join', workspace: '/ws' });
			const parsed = JSON.parse(result.content[0].text);

			expect(parsed.status).toBe('success');
			expect(parsed.block_expansion_applied).toBe(1);
			const hit = parsed.results[0];
			// Handle upgraded to the BLOCK range (the whole function), not the single-line chunk
			expect(hit.start_line).toBe(5);
			expect(hit.end_line).toBe(9);
			expect(hit.lines).toBe('5-9');
			// The line(s) the vector matched stay visible
			expect(hit.match_lines).toBe('7-7');
			// The snippet is the block passage: declaration + body + closing brace
			expect(hit.snippet).toContain('export async function searchSemantic');
			expect(hit.snippet).toContain('joinWithPostgres');
			expect(hit.snippet).toContain('}');
			expect(hit.snippet.length).toBeGreaterThan(150);
		});

		test('stale index (anchor not locatable) degrades to the raw chunk snippet', async () => {
			// Chunk text that exists NOWHERE in the current file → verification must fail
			mockQdrant.query.mockResolvedValue({
				points: [{
					score: 0.8,
					payload: { filePath: 'src/search-semantic.tool.ts', codeChunk: 'GONE FROM DISK ages ago', startLine: ANCHOR_1BASED, endLine: ANCHOR_1BASED }
				}]
			});

			const result = await handleCodebaseSearch({ query: 'postgres join', workspace: '/ws' });
			const parsed = JSON.parse(result.content[0].text);

			expect(parsed.block_expansion_applied).toBeUndefined();
			const hit = parsed.results[0];
			// Raw shape preserved: stored (single-line) chunk lines, no match_lines
			expect(hit.start_line).toBe(ANCHOR_1BASED);
			expect(hit.end_line).toBe(ANCHOR_1BASED);
			expect(hit.match_lines).toBeUndefined();
			expect(hit.snippet).toContain('GONE FROM DISK');
		});

		test('data/config files keep the raw shape (no block structure, no expansion)', async () => {
			mockQdrant.query.mockResolvedValue({
				points: [{
					score: 0.8,
					payload: { filePath: 'roo-config/baselines/idx.json', codeChunk: '"codebaseIndexQdrantUrl": "http://localhost:6333"', startLine: 3, endLine: 3 }
				}]
			});

			const result = await handleCodebaseSearch({ query: 'qdrant url', workspace: '/ws', min_score: 0.2 });
			const parsed = JSON.parse(result.content[0].text);

			expect(parsed.block_expansion_applied).toBeUndefined();
			// readFileSync must never be called for a data file
			expect(mockReadFileSync).not.toHaveBeenCalled();
		});

		test('CODEBASE_BLOCK_EXPANSION=0 disables expansion (rollback env)', async () => {
			process.env.CODEBASE_BLOCK_EXPANSION = '0';
			mockQdrant.query.mockResolvedValue({
				points: [{
					score: 0.8,
					payload: { filePath: 'src/search-semantic.tool.ts', codeChunk: ANCHOR_LINE, startLine: ANCHOR_1BASED, endLine: ANCHOR_1BASED }
				}]
			});

			const result = await handleCodebaseSearch({ query: 'postgres join', workspace: '/ws' });
			const parsed = JSON.parse(result.content[0].text);

			expect(parsed.block_expansion_applied).toBeUndefined();
			expect(parsed.results[0].match_lines).toBeUndefined();
			expect(parsed.results[0].start_line).toBe(ANCHOR_1BASED);
		});

		test('oversized file (statSync > 2MB) skips expansion', () => {
			mockStatSync.mockReturnValue({ size: 3 * 1024 * 1024 });
			const cache = new Map<string, string[] | null>();
			const out = expandHitBlock('src/foo.ts', ANCHOR_1BASED, ANCHOR_LINE, '/ws', cache);
			expect(out).toBeNull();
			expect(mockReadFileSync).not.toHaveBeenCalled();
		});

		test('expandHitBlock: a .py hit is served whole although its body holds a dict', () => {
			// The dict line used to cut the block; with the .py path the whole declaration is served.
			const content = [
				'def load(path):',
				'    opts = {"mode": "r"}',
				'    with open(path) as f:',
				'        return parse(f, opts)',
				'',
				'def save(path, opts):',
				'    return None'
			].join('\n');
			mockReadFileSync.mockReturnValue(content);
			const cache = new Map<string, string[] | null>();
			// Anchor on the dict line (1-based line 2).
			const out = expandHitBlock('src/loader.py', 2, '    opts = {"mode": "r"}', '/ws', cache);
			expect(out).not.toBeNull();
			expect(out!.startLine).toBe(1);
			expect(out!.endLine).toBe(4);
			expect(out!.matchStartLine).toBe(2);
			expect(out!.text).toContain('def load(path):');
			expect(out!.text).toContain('return parse(f, opts)');
		});

		test('computeBlockRange: braceless language (python def) closes on dedent', () => {
			const py = [
				'import os',
				'',
				'def run():',
				'    a = 1',
				'    b = 2',
				'',
				'x = 3'
			];
			// anchor on 'b = 2' (idx 4) → block = def run() .. idx 4 (the dedent at 'x = 3' ends it,
			// the blank line at 5 is walked back over)
			const range = computeBlockRange(py, 4, 'src/run.py');
			expect(range).toEqual({ startIdx: 2, endIdx: 4 });
		});

		test('computeBlockRange: blank-line fallback when no declaration above', () => {
			const lines = ['let a = 1;', 'let b = 2;', 'let c = 3;', '', 'let d = 4;'];
			const range = computeBlockRange(lines, 1);
			expect(range).toEqual({ startIdx: 0, endIdx: 2 });
		});

		// roo-extensions#5818 — live shape of search-semantic.tool.ts around the Postgres join
		// (bench #2609 scenario 3): deep in a long handler, no declaration within the backward
		// walk, the call written between two blank lines.
		const LONE_STATEMENT = [
			'// Unified-store Postgres enrichment',       // idx 0
			'const reader = getUnifiedStoreReader();',
			'if (workspace) pgFilters.workspace = workspace;',
			'',                                             // idx 3
			'const pgHits = await reader.joinFromQdrant(qdrantHits, pgFilters);', // idx 4 — ANCHOR
			'',                                             // idx 5
			'// only apply the inner-join filter when Postgres returned rows',
			'if (pgHits.length > 0) {',
			'\tkeep(pgHits);',
			'}',                                            // idx 9
			'',
			'const later = 1;'                              // idx 11
		];

		test('computeBlockRange: a one-line paragraph takes in the paragraph above and the one below (#5818 live case)', () => {
			// Before: { startIdx: 4, endIdx: 4 } — the call alone, a block of one line.
			expect(computeBlockRange(LONE_STATEMENT, 4)).toEqual({ startIdx: 0, endIdx: 9 });
		});

		test('computeBlockRange: only the nearest paragraph on each side is taken in', () => {
			// 'const later = 1;' (idx 11) is a second paragraph below: it stays out.
			const range = computeBlockRange(LONE_STATEMENT, 4)!;
			expect(range.endIdx).toBe(9);
			// anchored on the last line, alone below a blank: the paragraph above, nothing below
			expect(computeBlockRange(LONE_STATEMENT, 11)).toEqual({ startIdx: 6, endIdx: 11 });
		});

		test('computeBlockRange: a paragraph of two lines is served as before', () => {
			// Mutation guard: the rule is for a block of ONE line — `s <= e` instead of `s === e`
			// would take the neighbours of every paragraph.
			const lines = ['a();', '', 'b();', 'c();', '', 'd();'];
			expect(computeBlockRange(lines, 2)).toEqual({ startIdx: 2, endIdx: 3 });
		});

		test('computeBlockRange: a one-line paragraph with no neighbour stays one line', () => {
			expect(computeBlockRange(['', 'only();', ''], 1)).toEqual({ startIdx: 1, endIdx: 1 });
			expect(computeBlockRange(['only();'], 0)).toEqual({ startIdx: 0, endIdx: 0 });
		});

		test('computeBlockRange: the neighbours of a one-line paragraph stay inside the ±15-line bound', () => {
			const above = Array.from({ length: 30 }, (_, i) => `above${i}();`);   // idx 0..29
			const below = Array.from({ length: 30 }, (_, i) => `below${i}();`);   // idx 33..62
			const lines = [...above, '', 'lone();', '', ...below];                  // anchor idx 31
			expect(computeBlockRange(lines, 31)).toEqual({ startIdx: 16, endIdx: 46 });
		});

		test('computeBlockRange: a blank run wider than the bound leaves the one-line paragraph alone', () => {
			const blanks = Array.from({ length: 20 }, () => '');
			const lines = ['far();', ...blanks, 'lone();', ...blanks, 'far();'];    // anchor idx 21
			expect(computeBlockRange(lines, 21)).toEqual({ startIdx: 21, endIdx: 21 });
		});

		test('computeBlockRange: declaration that CLOSES BEFORE the anchor falls back (compiled-JS live case)', () => {
			// Live eval finding (2026-09-27, golden scenario 3): on compiled build-* JS the
			// decl regex latched onto a function above whose braces close before the anchor
			// line — the anchor lives in the NEXT (anonymous, var-assigned) function.
			// The guard must reject that block and serve the anchor-containing window.
			const compiled = [
				'function firstBlock(diffs) {', // idx 0 — matches DECL
				'  const a = 1;',
				'  return a;',
				'}',                            // idx 3 — firstBlock closes here
				'',
				'var handler = function() {',   // idx 5 — NOT matched by the decl regexes (var-assigned)
				'  doWork(target);',            // idx 6 — ANCHOR
				'  return true;',
				'};'
			];
			const range = computeBlockRange(compiled, 6);
			// The naive decl walk would return {0,3} — a block NOT containing the anchor.
			expect(range).toEqual({ startIdx: 5, endIdx: 8 });
		});

		// Measured 2026-12-19 (banc #2609 scenario 3, garde-fou 1, VectorIndexer.ts:897): the balanced
		// inline object type on the first parameter line set `opened` with the depth back at 0, so the
		// block closed on that same line — 2 lines of a 26-line signature for a verified anchor.
		const SIGNATURE_TS = [
			'export async function collectExistingContentHashes(',                          // idx 0
			'\tqdrant: { scroll: (collection: string, params: any) => Promise<any> },',     // idx 1 — inline object type
			'\tbatch: string[],',
			'\t/**',
			'\t * Optional: callers that pass none keep the legacy filter (the exported',
			'\t * regression contract).',
			'\t */',
			'\ttaskId?: string,',
			'\texistingIds?: Set<string>,',
			'): Promise<void> {',                                                          // idx 9
			'\tconst filter: any = {};',
			'',                                                                            // idx 11
			'\tif (taskId !== undefined) {',
			'\t\tfilter.must = [{ key: \'task_id\', match: { value: taskId } }];',          // idx 13
			'\t}',
			'}'                                                                             // idx 15
		];
		const SIGNATURE_PARAM_LINE = SIGNATURE_TS[1];

		test('computeBlockRange: a brace inside the parameter list does not open the body (VectorIndexer live case)', () => {
			// anchor on the parameter line itself: the whole declaration, not the 2-line head
			expect(computeBlockRange(SIGNATURE_TS, 1)).toEqual({ startIdx: 0, endIdx: 15 });
			// anchor in the body: the same declaration block, not the blank-line window below the blank
			expect(computeBlockRange(SIGNATURE_TS, 13)).toEqual({ startIdx: 0, endIdx: 15 });
		});

		test('computeBlockRange: a multi-line object type in a parameter list does not open the body', () => {
			const lines = [
				'export function run(',              // idx 0
				'\tdeps: {',                         // idx 1 — object type across lines
				'\t\tqdrant: QdrantClient,',
				'\t},',                              // idx 3
				'\tdryRun?: boolean,',
				'): Promise<void> {',                // idx 5
				'\tawait step(deps);'
			];
			for (let i = 0; i < 20; i++) lines.push(`\tawait step${i}(deps);`);
			lines.push('}');                          // idx 27
			// Before: the block closed on the `},` of the type (idx 3) and the anchor fell to the ±15 window.
			expect(computeBlockRange(lines, 20)).toEqual({ startIdx: 0, endIdx: 27 });
		});

		test('computeBlockRange: a body brace on the declaration line still opens the body beside an inline object type', () => {
			const lines = [
				'export function f(opts = { a: 1 }) {',   // idx 0
				'\treturn opts.a;',                       // idx 1 — ANCHOR
				'}',
				'',
				'export function g() {',
				'\treturn 2;',
				'}'
			];
			expect(computeBlockRange(lines, 1)).toEqual({ startIdx: 0, endIdx: 2 });
		});

		test('computeBlockRange: a braceless declaration with a multi-line signature closes on the body dedent', () => {
			const py = [
				'def run(',              // idx 0 — multi-line signature
				'    a,',                // idx 1
				'    b,',                // idx 2
				'):',                    // idx 3 — the signature closes here and sets no body indent
				'    step(a)',           // idx 4
				'',                      // idx 5
				'    total = a + b',     // idx 6 — ANCHOR
				'    return total',      // idx 7
				'',                      // idx 8
				'x = 3'                  // idx 9
			];
			// Before: the parameter lines set the body indent (4) and `):` dedented below it — the block
			// was the 3-line signature head, and a body anchor fell to the window below the blank.
			expect(computeBlockRange(py, 6, 'src/run.py')).toEqual({ startIdx: 0, endIdx: 7 });
			expect(computeBlockRange(py, 1, 'src/run.py')).toEqual({ startIdx: 0, endIdx: 7 });
		});

		test('computeBlockRange: a PowerShell param block is a signature — the block runs to the first brace group after it', () => {
			const ps = [
				'function Save-Config {',                   // idx 0
				'\tparam(',                                 // idx 1 — the declaration the backward walk latches onto
				'\t\t[string]$Path',                        // idx 2 — ANCHOR
				'\t\t[object]$Configuration',
				'\t)',                                     // idx 4
				'\ttry {',                                 // idx 5
				'\t\t$json = $Configuration | ConvertTo-Json -Depth 10',
				'\t\tSet-Content -Path $Path -Value $json',
				'\t}',                                     // idx 8
				'\tcatch {',                               // idx 9
				'\t\tthrow',
				'\t}',
				'}'                                        // idx 12
			];
			// Before: the parameter lines set the body indent (8) and `)` dedented below it — the block
			// was the 3-line param block for a parameter anchor, and a window for a body anchor.
			expect(computeBlockRange(ps, 2)).toEqual({ startIdx: 1, endIdx: 8 });
			expect(computeBlockRange(ps, 6)).toEqual({ startIdx: 1, endIdx: 8 });
		});

		test('handler: a chunk anchored on a parameter line renders the whole declaration, not the signature head', async () => {
			mockReadFileSync.mockReturnValue(SIGNATURE_TS.join('\n'));
			mockQdrant.query.mockResolvedValue({
				points: [{
					score: 0.88,
					payload: { filePath: 'src/services/task-indexer/VectorIndexer.ts', codeChunk: SIGNATURE_PARAM_LINE, startLine: 2, endLine: 2 }
				}]
			});

			const result = await handleCodebaseSearch({ query: 'collect existing content hashes', workspace: '/ws' });
			const parsed = JSON.parse(result.content[0].text);

			expect(parsed.block_expansion_applied).toBe(1);
			const hit = parsed.results[0];
			// 1-based handle upgraded to the BLOCK range; the matched line stays visible
			expect(hit.start_line).toBe(1);
			expect(hit.end_line).toBe(16);
			expect(hit.lines).toBe('1-16');
			expect(hit.match_lines).toBe('2-2');
			expect(hit.snippet).toContain('collectExistingContentHashes(');
			expect(hit.snippet).toContain('filter.must');
			// the banc's structural rule for a source-class hit: end > start, snippet >= 200 chars
			expect(hit.snippet.length).toBeGreaterThanOrEqual(200);
		});

		test('computeBlockRange: an IIFE closes on the line that closes its wrapping parenthesis (unchanged behaviour)', () => {
			// Live shape (webview-ui ChatRow.tsx, api_req_rate_limit_wait case): the declaration line leaves a
			// parenthesis open — the IIFE's wrapping, not a parameter list. The brace group opened on it
			// closes together with the parenthesis: that line ends the declaration, as before.
			const iife = [
				'case "api_req_rate_limit_wait": {',                   // idx 0
				'\tconst isWaiting = message.partial === true',
				'',
				'\tconst waitSeconds = (() => {',                       // idx 3
				'\t\tif (!message.text) return undefined',
				'\t\ttry {',
				'\t\t\treturn typeof data.seconds === "number" ? data.seconds : undefined',
				'\t\t} catch {',
				'\t\t\treturn undefined',
				'\t\t}',
				'\t})()',                                              // idx 10
				'',
				'\treturn isWaiting && waitSeconds !== undefined ? (',
				'\t\t<div',
				'\t\t\tclassName={`group text-sm transition-opacity opacity-100`}',
				'\t\t</div>',
				'\t) : null',
				'}',
				'',
				'case "api_req_finished": {'
			];
			expect(computeBlockRange(iife, 4)).toEqual({ startIdx: 3, endIdx: 10 });
			expect(computeBlockRange(iife, 10)).toEqual({ startIdx: 3, endIdx: 10 });
		});

		test('computeBlockRange: an arrow that returns an object literal closes on its own closing line (unchanged behaviour)', () => {
			const arrow = [
				'export const buildQuery = (filters: QueryFilters) => ({',   // idx 0
				'\tquery: {',
				'\t\tbool: {',
				'\t\t\tmust: buildTerms(filters),',
				'\t\t},',
				'\t},',
				'\tsize: 10,',
				'})',                                                           // idx 7
				'',
				'export const DEFAULT_SIZE = 10'
			];
			expect(computeBlockRange(arrow, 3)).toEqual({ startIdx: 0, endIdx: 7 });
			expect(computeBlockRange(arrow, 7)).toEqual({ startIdx: 0, endIdx: 7 });
		});

		test('computeBlockRange: a destructuring brace that closes with the parameter list does not end the declaration', () => {
			// Live shape (webview-ui modal.tsx): the `{ className, ...props }` group opens and closes on the
			// declaration line itself. Only a group opened on an EARLIER line can be the body that
			// `closesBody` ends — here the declaration runs to the parenthesis that closes the JSX wrapper.
			const lines = [
				'const DialogHeader = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (',  // idx 0
				'\t<div className={cn("flex flex-col", className)} {...props}>'                 // idx 1 — ANCHOR
			];
			for (let i = 0; i < 24; i++) lines.push(`\t\t<span>{row${i}}</span>`);
			lines.push('\t</div>', ')');                                                       // idx 27
			// Before: the balanced destructuring braces set `opened` with the depth back at 0 — the block
			// closed on the declaration line and the anchor fell to the ±15 window.
			expect(computeBlockRange(lines, 1)).toEqual({ startIdx: 0, endIdx: 27 });
		});

		test('computeBlockRange: an arrow that returns a parenthesised body closes on its closing parenthesis', () => {
			// Live shape (webview-ui App.tsx): `const AppWithProviders = () => (` holds no body brace — the
			// JSX tree sits between parentheses opened after the arrow. Before: the block closed on the
			// first wrapper line carrying a JSX expression (`client={queryClient}`).
			const lines = [
				'const AppWithProviders = () => (',                          // idx 0
				'\t<QueryClientProvider client={queryClient}>',              // idx 1 — ANCHOR
				'\t\t<TooltipProvider>',
				'\t\t\t<App />',
				'\t\t</TooltipProvider>',
				'\t</QueryClientProvider>',                                 // idx 5 — ANCHOR
				')',                                                         // idx 6
				'',
				'export default AppWithProviders'
			];
			for (const anchor of [1, 5]) {
				expect(computeBlockRange(lines, anchor)).toEqual({ startIdx: 0, endIdx: 6 });
			}
		});

		test('computeBlockRange: a body opened on the declaration line is walked as before, even when a call stays open on that line', () => {
			// Regression witnesses of the first version (independent review, 2026-12-19): the declaration line
			// left a parenthesis open, the signature walk took the line and lost its own body brace — the
			// block ran past the closing brace ({0, 5}, {0, 6}, and {0, 2} for the third shape).
			const oneLine = [
				'function f() { return foo(',   // idx 0 — body brace BEFORE the open call parenthesis
				'  1',                          // idx 1 — ANCHOR
				');',
				'}',                            // idx 3
				'',
				'function g() {',
				'  return 2;',
				'}'
			];
			expect(computeBlockRange(oneLine, 1)).toEqual({ startIdx: 0, endIdx: 3 });
			const method = [
				'class A { m() { return foo(',  // idx 0 — class brace, parameter list closed, then the body brace
				'  1',                          // idx 1 — ANCHOR
				');',
				'}',
				'}',                            // idx 4
				'',
				'class B {',
				'}'
			];
			expect(computeBlockRange(method, 1)).toEqual({ startIdx: 0, endIdx: 4 });
			const objectArgument = [
				'function f() { return call({', // idx 0 — brace opened between the parentheses of the body
				'  a: 1',
				'});',
				'}'                             // idx 3
			];
			expect(computeBlockRange(objectArgument, 1)).toEqual({ startIdx: 0, endIdx: 3 });
		});

		test('computeBlockRange: a destructured parameter closing with the signature does not end the declaration when the body opens on the next line', () => {
			// Same defect as the VectorIndexer case, with the body brace on its own line: the brace group opened
			// on an earlier parameter line closes on the line where the parentheses close. It is a
			// parameter, not the body wrapper of an IIFE — the next code line opens the body.
			const named = [
				'function f(',                 // idx 0
				'  { value',                   // idx 1 — destructured parameter across lines — ANCHOR
				'  }: Options)',               // idx 2
				'{',                           // idx 3 — body brace on its own line
				'  return value;',             // idx 4
				'}'                            // idx 5
			];
			expect(computeBlockRange(named, 1)).toEqual({ startIdx: 0, endIdx: 5 });
			const anonymous = [
				'export default function ({', // idx 0
				'  value',                    // idx 1 — ANCHOR
				'}: Props)',                  // idx 2
				'{',                          // idx 3
				'  return value;',            // idx 4
				'}'                           // idx 5
			];
			expect(computeBlockRange(anonymous, 1)).toEqual({ startIdx: 0, endIdx: 5 });
			// A comment between the closing parenthesis and the body brace: same declaration.
			const commented = [...named.slice(0, 3), '// body', ...named.slice(3)];
			expect(computeBlockRange(commented, 1)).toEqual({ startIdx: 0, endIdx: 6 });
		});

		test('computeBlockRange: a call closed inside a parameter list that stays open is still a multi-line signature', () => {
			// Guard of `declarationOpensBody`: a parenthesis group closes on the declaration line, but no
			// brace sits outside the parentheses — the parameter list is open, the line is a signature head.
			// The blank line makes the fallback window differ from the block, so an over-firing guard fails.
			const lines = [
				'export function f<T>(a: T = make({ x: 1 }),',   // idx 0
				'  b: T,',                                       // idx 1
				'): void {',                                     // idx 2
				'  run(a, b);',                                  // idx 3
				'',                                              // idx 4
				'  run(b, a);',                                  // idx 5 — ANCHOR
				'}'                                              // idx 6
			];
			expect(computeBlockRange(lines, 5)).toEqual({ startIdx: 0, endIdx: 6 });
		});

		test('computeBlockRange: a Python def whose header closes on its own line is not a multi-line signature', () => {
			// Live shape (sk-agent test_rate_limit.py, 2026-12-19, found by re-reading the blocks the signature
			// walk lengthened): the header is closed by its colon, the one-line body opens a call. Read as a
			// signature, the block ran to the forward bound, over the declarations that follow ({0, 8} here).
			const py = [
				'def _gated_agent(agent_id: str = "a-gated", max_calls: int = 3, window_s: int = 100):    return AgentConfig(',   // idx 0
				'        id=agent_id,',                                                        // idx 1 — ANCHOR
				'        model="m-x",',
				'        rate_limit=RateLimitConfig(max_calls=max_calls, window_s=window_s),',
				'    )',                                                                        // idx 4
				'',
				'',
				'def _gate_manager(agent=None):',                                                 // idx 7
				'    return build()'
			];
			// The Python grammar ends the block just before the next declaration: the closing parenthesis
			// line (idx 4) belongs to the call the one-line body opened, so the right end is THAT line —
			// the old brace walk left it out (endIdx 3).
			expect(computeBlockRange(py, 1, 'sk-agent/test_rate_limit.py')).toEqual({ startIdx: 0, endIdx: 4 });
		});

		test('computeBlockRange: a Python def whose parameter list stays open is still a multi-line signature', () => {
			// A colon inside a bracket (a default value, a lambda) or after a comment marker starts no
			// statement: the parameter list stays open over the next line and the body below belongs to
			// the def. The blank line makes the fallback window differ from the block, so a wrong cut fails.
			const py = [
				'def build(config: dict = {"mode": "fast"}, factory=lambda value: value,  # noqa: C901',   // idx 0
				'        fallback=None):',                                                     // idx 1
				'    """Build."""',                                                            // idx 2
				'    return config, factory, fallback',                                         // idx 3
				'',                                                                            // idx 4
				'    return fallback',                                                         // idx 5 — ANCHOR
			];
			expect(computeBlockRange(py, 5, 'src/build.py')).toEqual({ startIdx: 0, endIdx: 5 });
		});

		test('computeBlockRange: a Python def whose body sits on the line that closes its signature ends there', () => {
			// Live shape (anyio abc/_tasks.py, 2026-12-19, audit of the signature walk against the Python
			// tokenizer): the stub of an overload carries its body on the closing line of its parameter list.
			// Read as a signature whose body starts below, the block took the indent of the next declaration
			// for its body indent and ran to the end of the enclosing class.
			const py = [
			'class TaskGroup:',                              // idx 0
			'    @overload',                                 // idx 1
			'    async def start(',                          // idx 2
			'        self,',                                 // idx 3 — ANCHOR
			'        func: Callable[..., T_co],',            // idx 4
			'    ) -> TaskHandle[T_co, Any]: ...',           // idx 5
			'',                                              // idx 6
			'    @overload',                                 // idx 7
			'    async def start(',                          // idx 8
			'        self,',                                 // idx 9
			'    ) -> TaskHandle[Any, Any]: ...',            // idx 10
			'',                                              // idx 11
			'    async def start(self, func):',              // idx 12
			'        return await self._start(func)',        // idx 13
			'',                                              // idx 14
			'class Other:',                                  // idx 15
			'    pass'                                       // idx 16
			];
			expect(computeBlockRange(py, 2, 'anyio/abc/_tasks.py')).toEqual({ startIdx: 2, endIdx: 5 });
			expect(computeBlockRange(py, 5, 'anyio/abc/_tasks.py')).toEqual({ startIdx: 2, endIdx: 5 });
		});

		test('computeBlockRange: a Python def whose signature closes with a trailing comment still walks its body', () => {
			// What follows the header's colon is a comment, so the body starts below and the blank line
			// inside it does not end the block. The blank line makes the fallback window differ from the
			// block, so a wrong cut fails.
			const py = [
			'def load(',                                  // idx 0
			'    path: str,',                             // idx 1
			') -> dict:  # noqa: C901',                   // idx 2
			'    with open(path) as handle:',             // idx 3
			'        return dict(line.split(":"))',       // idx 4
			'',                                          // idx 5
			'    return {}',                              // idx 6 — ANCHOR
			];
			expect(computeBlockRange(py, 6, 'src/loader.py')).toEqual({ startIdx: 0, endIdx: 6 });
		});

		test('computeBlockRange: a dict in a Python body does not cut the block (.py path)', () => {
			// The defect: the brace walk closed the block on the dict line. The Python grammar ends
			// it just before the next declaration, and the blank line is walked back over.
			const py = [
				'def load(path):',               // idx 0
				'    opts = {"mode": "r"}',      // idx 1 — ANCHOR, the dict that used to cut the block
				'    with open(path) as f:',
				'        return parse(f, opts)', // idx 3
				'',                              // idx 4
				'def save(path, opts):',         // idx 5 — bounds the block
				'    return None'
			];
			expect(computeBlockRange(py, 1, 'src/loader.py')).toEqual({ startIdx: 0, endIdx: 3 });
		});

		test('computeBlockRange: a brace inside a Python string does not cut the block', () => {
			// The braces sit inside a single-quoted string: not brackets — and the old brace walk
			// still closed the block on this line (its `opened` flag).
			const py = [
				'def check(output):',                        // idx 0
				'    if output.startswith(\'{"error"}\'):',   // idx 1 — ANCHOR
				'        return True',
				'    return False',                          // idx 3
				'',
				'x = 1'
			];
			expect(computeBlockRange(py, 1, 'src/check.py')).toEqual({ startIdx: 0, endIdx: 3 });
		});

		test('computeBlockRange: a multi-line dict whose closing brace sits at the declaration indentation', () => {
			// The `}` at column 0 is inside the open bracket — not a dedent, not a statement.
			const py = [
				'def load(path):',          // idx 0
				'    opts = {',             // idx 1
				'        "mode": "r",',     // idx 2 — ANCHOR
				'}',                        // idx 3 — closing brace at the declaration's indentation
				'    return opts',          // idx 4
				'',
				'x = 1'
			];
			expect(computeBlockRange(py, 2, 'src/loader.py')).toEqual({ startIdx: 0, endIdx: 4 });
		});

		test('computeBlockRange: a triple-quoted string with unindented lines and a fake def inside', () => {
			// `def fake():` is string content: an open string over a line means it starts no
			// statement — so it is neither a declaration nor a dedent ending the real one.
			const py = [
				'def real():',     // idx 0
				'    s = """',     // idx 1
				'def fake():',     // idx 2 — unindented, inside the string
				'    pass',        // idx 3 — ANCHOR
				'"""',             // idx 4
				'    return s',    // idx 5
				'',
				'x = 1'
			];
			expect(computeBlockRange(py, 3, 'src/real.py')).toEqual({ startIdx: 0, endIdx: 5 });
		});

		test('computeBlockRange: an unindented comment in the middle of a Python body does not end the block', () => {
			// Comment-only lines never end a block, whatever their indentation.
			const py = [
				'def f():',               // idx 0
				'    a = 1',
				'# unindented comment',   // idx 2
				'    b = 2',              // idx 3 — ANCHOR
				'x = 1'
			];
			expect(computeBlockRange(py, 3, 'src/f.py')).toEqual({ startIdx: 0, endIdx: 3 });
		});

		test('computeBlockRange: a body comment indented deeper than the declaration stays in the block', () => {
			// The walk-back trims comment-only lines only at or below the declaration's indent.
			const py = [
				'def f():',                    // idx 0
				'    a = 1',
				'    # trailing body comment', // idx 2 — ANCHOR, deeper than the declaration
				'x = 1'
			];
			expect(computeBlockRange(py, 2, 'src/f.py')).toEqual({ startIdx: 0, endIdx: 2 });
		});

		test('computeBlockRange: a nested def followed by outer code serves the outer function', () => {
			// The innermost declaration CONTAINING the anchor wins: the nested def's block closes
			// before the outer code, so the anchor belongs to the outer function — not to the
			// blank-line window that starts at the blank above it.
			const py = [
				'def outer():',       // idx 0
				'    def inner():',   // idx 1
				'        return 1',
				'',                   // idx 3
				'    x = 2',          // idx 4 — ANCHOR, outer code after the nested def
				'    return x',       // idx 5
				'',
				'y = 3'
			];
			expect(computeBlockRange(py, 4, 'src/outer.py')).toEqual({ startIdx: 0, endIdx: 5 });
		});

		test('computeBlockRange: a backslash continuation line does not start a statement', () => {
			// The unindented `2` continues the previous line — without the carried backslash it
			// would read as a column-0 statement and cut the block above the anchor.
			const py = [
				'def f():',             // idx 0
				'    total = 1 + \\',    // idx 1 — backslash continuation
				'2',                    // idx 2 — unindented continuation line
				'    return total',     // idx 3 — ANCHOR
				'y = 1'
			];
			expect(computeBlockRange(py, 3, 'src/f.py')).toEqual({ startIdx: 0, endIdx: 3 });
		});

		test('computeBlockRange: a class attribute after the first method belongs to the class block', () => {
			// The first method's block closes before the attribute; the innermost declaration
			// containing the anchor is the class itself.
			const py = [
				'class Greeter:',            // idx 0
				'    def hello(self):',      // idx 1
				'        return "hi"',
				'',
				'    kind = "friendly"',     // idx 4 — ANCHOR, class attribute after the first method
				'',
				'    def bye(self):',        // idx 6
				'        return "bye"',
				'y = 1'
			];
			expect(computeBlockRange(py, 4, 'src/greeter.py')).toEqual({ startIdx: 0, endIdx: 7 });
		});

		test('computeBlockRange: an unclosed bracket still terminates with a range containing the anchor', () => {
			// Not valid Python: the bracket never closes, so no later line starts a statement.
			// The walk-back must not cross the blank lines the open bracket runs through.
			const py = [
				'def load(path):',       // idx 0
				'    opts = {',          // idx 1 — never closed
				'        "mode": "r",',  // idx 2 — ANCHOR
				'',
				''
			];
			expect(computeBlockRange(py, 2, 'src/broken.py')).toEqual({ startIdx: 0, endIdx: 4 });
		});

		test('computeBlockRange: a comment above the next Python declaration belongs to that one, and a comment opens neither bracket nor string', () => {
			// The comment at the declaration's indentation is walked back over. Read as code, the
			// `(` of the trailing comment would open a bracket, its apostrophe a string.
			const py = [
				'def f():',                          // idx 0
				'    a = 1  # (doesn\'t matter',    // idx 1
				'    return a',                      // idx 2 — ANCHOR
				'',
				'# --- helpers ---',                 // idx 4 — introduces `g`
				'def g():',                          // idx 5
				'    return 2'
			];
			expect(computeBlockRange(py, 2, 'src/f.py')).toEqual({ startIdx: 0, endIdx: 2 });
			expect(computeBlockRange(py, 6, 'src/f.py')).toEqual({ startIdx: 5, endIdx: 6 });
		});

		test('computeBlockRange: a quote left open on a Python line does not swallow the rest of the file', () => {
			// A file saved mid-edit: a single-quoted string cannot cross the end of its line.
			const py = [
				'def f():',
				'    a = "unterminated',   // idx 1
				'    return a',            // idx 2 — ANCHOR
				'def g():',                // idx 3
				'    return 2'
			];
			expect(computeBlockRange(py, 2, 'src/f.py')).toEqual({ startIdx: 0, endIdx: 2 });
		});

		test('computeBlockRange: Python indentation counts a tab up to the next multiple of 8, and `.PY` is Python', () => {
			// The method is indented by 4 spaces, its body by one tab: 8 columns, deeper than the method.
			const py = [
				'class A:',               // idx 0
				'    def f(self):',       // idx 1
				'\topts = {"k": 1}',      // idx 2 — ANCHOR
				'\treturn opts',          // idx 3
				'x = 1'
			];
			expect(computeBlockRange(py, 2, 'SRC/A.PY')).toEqual({ startIdx: 1, endIdx: 3 });
		});

		test('computeBlockRange: a very long Python declaration is served up to the forward bound', () => {
			const py = ['def f():', ...Array.from({ length: 600 }, (_, i) => `    x${i} = ${i}`)];
			expect(computeBlockRange(py, 3, 'src/f.py')).toEqual({ startIdx: 0, endIdx: 400 });
		});

		test('computeBlockRange: the same Python lines without a path keep the brace cut', () => {
			// No .py path → the brace rules apply unchanged: the block still closes on the dict line.
			const py = [
				'def load(path):',
				'    opts = {"mode": "r"}',   // idx 1 — ANCHOR
				'    with open(path) as f:',
				'        return parse(f, opts)',
				'',
				'def save(path, opts):',
				'    return None'
			];
			expect(computeBlockRange(py, 1)).toEqual({ startIdx: 0, endIdx: 1 });
		});

		test('verifyAnchor: segment chunk (substring of a long line) verifies via containment', () => {
			const lines = ['const config = {"qdrant": "localhost:6333", "pg": "postgres://user:pass@host/db", "retries": 3};'];
			// A segment chunk of that line — not equal to the whole line, but contained in it
			const segmentChunk = '"pg": "postgres://user:pass@host/db", "retries": 3};';
			expect(verifyAnchor(lines, 0, segmentChunk)).toBe(true);
			expect(verifyAnchor(lines, 0, 'TOTALLY ABSENT TEXT')).toBe(false);
		});

		test('renderBlock: oversized block windows around the anchor with omission markers', () => {
			const lines: string[] = ['export function huge() {'];
			for (let i = 0; i < 118; i++) lines.push(`\tline${i}();`);
			lines.push('}');
			const range = computeBlockRange(lines, 60);
			expect(range).toEqual({ startIdx: 0, endIdx: 119 });
			const rendered = renderBlock(lines, range!, 60)!;
			expect(rendered).not.toBeNull();
			// Bounded render: ≤ 80 lines + 2 marker lines
			const renderedLineCount = rendered.text.split('\n').length;
			expect(renderedLineCount).toBeLessThanOrEqual(80 + 2);
			// Markers present and honest
			expect(rendered.text).toMatch(/\[\.\.\. \d+ lines above/);
			expect(rendered.text).toMatch(/\[\.\.\. \d+ lines below/);
			// The anchor stays inside the rendered window
			expect(rendered.text).toContain('line59();');
			// 1-based handle covers the rendered window only
			expect(rendered.endLine - rendered.startLine + 1).toBeLessThanOrEqual(80);
		});

		test('renderBlock: char budget shrinks a long-line block around the anchor (positive control)', () => {
			// 60 lines x ~100 chars = ~6 000 chars: over the 3 000-char budget, but each line is short
			// enough that a line-bounded window fits — the loop must shrink it, not give up.
			const lines: string[] = ['export function wide() {'];
			for (let i = 0; i < 60; i++) lines.push(`\tconst v${i} = '${'y'.repeat(80)}';`);
			lines.push('}');
			const range = computeBlockRange(lines, 30);
			const rendered = renderBlock(lines, range!, 30);
			expect(rendered).not.toBeNull();
			const body = rendered!.text.split('\n').filter(l => !l.startsWith('[... ')).join('\n');
			expect(body.length).toBeLessThanOrEqual(3000);
			expect(rendered!.text).toContain('const v29 =');
		});

		test('renderBlock: a single 500 KB line (minified bundle) → null, never an unbounded render', () => {
			const lines = ['var a=' + 'x'.repeat(500_000) + ';'];
			const range = computeBlockRange(lines, 0);
			expect(range).toEqual({ startIdx: 0, endIdx: 0 });
			expect(renderBlock(lines, range!, 0)).toBeNull();
		});

		test('renderBlock: 5 lines of 1 KB each (below the 5-line floor, over budget) → null', () => {
			const lines = Array.from({ length: 5 }, (_, i) => `const k${i} = '${'z'.repeat(1024)}';`);
			const range = { startIdx: 0, endIdx: 4 };
			expect(renderBlock(lines, range, 2)).toBeNull();
		});

		test('renderBlock: the char-budget shrink never cuts the mustCover span (#2609, 2026-11-13)', () => {
			// Long lines force the budget loop; the matched span (idx 10-12 = v9-v11,
			// line 0 being the declaration) must survive every trim — the window
			// collapses onto it instead of past it.
			const lines: string[] = ['export function wide() {'];
			for (let i = 0; i < 20; i++) lines.push(`\tconst v${i} = '${'y'.repeat(590)}';`);
			lines.push('}');
			const range = { startIdx: 0, endIdx: 21 };
			const mustCover = { spanStart: 10, spanEnd: 12 };
			const rendered = renderBlock(lines, range, 10, mustCover)!;
			expect(rendered).not.toBeNull();
			// All three span lines are in the rendered window
			expect(rendered.text).toContain('const v9 =');
			expect(rendered.text).toContain('const v10 =');
			expect(rendered.text).toContain('const v11 =');
			expect(rendered.startLine).toBeLessThanOrEqual(11);
			expect(rendered.endLine).toBeGreaterThanOrEqual(13);
		});

		test('renderBlock: a span that cannot fit the char budget degrades to null, never cuts the match', () => {
			// The span itself (3 lines x 2 000 chars) exceeds the 3 000-char budget:
			// pinning both sides stops the loop and the final check degrades to null
			// (caller keeps the bounded raw chunk) rather than dropping span lines.
			const lines: string[] = ['export function wide() {'];
			for (let i = 0; i < 15; i++) lines.push(`\tconst v${i} = '${'y'.repeat(2000)}';`);
			lines.push('}');
			const range = { startIdx: 0, endIdx: 16 };
			const mustCover = { spanStart: 10, spanEnd: 12 };
			expect(renderBlock(lines, range, 10, mustCover)).toBeNull();
		});

		test('handler: a hit on a minified one-liner keeps the bounded raw snippet (no 500 KB result)', async () => {
			const minified = 'var a=' + 'x'.repeat(500_000) + ';';
			mockReadFileSync.mockReturnValue(minified);
			mockQdrant.query.mockResolvedValue({
				points: [{
					score: 0.8,
					payload: { filePath: 'dist/bundle.min.js', codeChunk: 'x'.repeat(1000), startLine: 1, endLine: 1 }
				}]
			});

			const result = await handleCodebaseSearch({ query: 'bundle', workspace: '/ws' });
			const parsed = JSON.parse(result.content[0].text);

			expect(parsed.status).toBe('success');
			expect(parsed.block_expansion_applied).toBeUndefined();
			const hit = parsed.results[0];
			expect(hit.match_lines).toBeUndefined();
			expect(hit.snippet.length).toBeLessThanOrEqual(600);
			expect(result.content[0].text.length).toBeLessThan(10_000);
		});

		test('anchor beyond EOF with chunk text absent from the file → null', () => {
			const cache = new Map<string, string[] | null>();
			const out = expandHitBlock('src/foo.ts', 9999, 'GONE FROM DISK ages ago', '/ws', cache);
			expect(out).toBeNull();
		});

		test('relocateAnchor: unique occurrence returns its index, ambiguous or absent returns null', () => {
			const lines = [
				'export function a() {',
				'\tconst rows = await joinWithPostgres(filter);',
				'}',
				'',
				'export function b() {',
				'\tconst other = 1;',
				'}'
			];
			// Unique content → its index
			expect(relocateAnchor(lines, '\tconst rows = await joinWithPostgres(filter);')).toBe(1);
			// Absent content → null
			expect(relocateAnchor(lines, 'TOTALLY ABSENT TEXT')).toBeNull();
			// Ambiguous content (occurs twice) → null — relocation could pick the wrong block
			expect(relocateAnchor(lines, '}')).toBeNull();
			// Empty chunk → null
			expect(relocateAnchor(lines, '   \n  ')).toBeNull();
			// Segment chunk (substring of a long line) relocates to the line containing it
			const oneLongLine = ['const config = {"qdrant": "localhost:6333", "pg": "postgres://u:p@h/db"};'];
			expect(relocateAnchor(oneLongLine, '"pg": "postgres://u:p@h/db"};')).toBe(0);
		});

		test('relocateAnchor corroboration (#2609 follow-up, ms#1497): a unique head match alone does not relocate', () => {
			// Two long declarations share their 40-char head but diverge after —
			// the stored chunk's original line is GONE, and the surviving line is a
			// DIFFERENT declaration. A head-only match would render the wrong block
			// with confident line numbers.
			const sharedHead = '\tconst DEFAULT_EMBEDDING_TUNING_PROFILE: Record<string, number> = {';
			const lines = [
				'import { join } from "node:path";',
				sharedHead + ' fast: 0.9 };', // different body after the shared prefix
				'',
				'export function tune() { return 1; }'
			];
			const chunk = sharedHead + ' slow: 0.1 };';
			// Head probe is unique (only line 1 shares the 40-char prefix)…
			expect(lines.filter(l => l.includes(chunk.trim().slice(0, 40)))).toHaveLength(1);
			// …but neither the full single-line content nor any body line
			// corroborates it → degrade to the raw chunk.
			expect(relocateAnchor(lines, chunk)).toBeNull();
		});

		test('relocateAnchor corroboration: multi-line chunk corroborates with a body probe in its span', () => {
			const lines = [
				'const filler = 0;',
				'export async function searchSemantic(query: string): Promise<Result> {',
				'\tconst filter = buildFilter(query);',
				'\tconst rows = await joinWithPostgres(filter);',
				'\treturn { rows, filter };',
				'}'
			];
			const chunk = 'export async function searchSemantic(query: string): Promise<Result> {\n\tconst filter = buildFilter(query);\n\tconst rows = await joinWithPostgres(filter);';
			// Second non-empty line sits inside the chunk's span below the head → corroborated
			expect(relocateAnchor(lines, chunk)).toBe(1);
			// Same head, but the body diverged (body lines gone from the file) → null
			const divergedBody = lines.slice(0, 2).concat(['\tconst completelyDifferent = true;', '}']);
			expect(relocateAnchor(divergedBody, chunk)).toBeNull();
		});

		test('relocateAnchor corroboration: single-line chunk requires full-line containment, not the 40-char head', () => {
			const head = 'const veryLongDeclarationName = computeSomeValue(argumentOne, arg';
			const fileLines = [
				head + 'umentTwo, 1234);', // shares the 40-char head, diverges after
				'const unrelated = 1;'
			];
			const chunkLine = head.slice(0, 40) + 'umentTwo, 5678);';
			expect(fileLines.filter(l => l.includes(chunkLine.trim().slice(0, 40)))).toHaveLength(1);
			// Head matches line 0 uniquely, but the full trimmed chunk line is NOT
			// contained in it (differs after the prefix) → null.
			expect(relocateAnchor(fileLines, chunkLine)).toBeNull();
			// Full containment on the same line → relocates.
			expect(relocateAnchor(fileLines, fileLines[0])).toBe(0);
		});

		test('stale anchor within bounds but drifted beyond ±5 relocates by unique content (live golden-query case)', async () => {
			// Live shape (2026-10-24): golden-query top-1 stored line 901, real line 944 —
			// 43 lines of drift. Here: chunk stored at line 2, true content at line 12 —
			// verifyAnchor refuses (10 lines > ±5), relocation re-anchors and the block
			// renders with TRUE current line numbers.
			const drifted = [
				'const filler0 = 0;',
				'const filler1 = 1;', // stored (wrong) position, line 2 — the drift replaced it
				'const filler2 = 2;',
				'const filler3 = 3;',
				'const filler4 = 4;',
				'const filler5 = 5;',
				'const filler6 = 6;',
				'const filler7 = 7;',
				'const filler8 = 8;',
				'',
				'export async function searchSemantic(query: string): Promise<Result> {',
				'\tconst filter = buildFilter(query);',
				'\tconst rows = await joinWithPostgres(filter);', // true position, line 13
				'\treturn { rows, filter };',
				'}'
			].join('\n');
			mockReadFileSync.mockReturnValue(drifted);
			mockQdrant.query.mockResolvedValue({
				points: [{
					score: 0.8,
					payload: { filePath: 'src/search-semantic.tool.ts', codeChunk: '\tconst rows = await joinWithPostgres(filter);', startLine: 2, endLine: 2 }
				}]
			});

			const result = await handleCodebaseSearch({ query: 'postgres join', workspace: '/ws' });
			const parsed = JSON.parse(result.content[0].text);

			expect(parsed.block_expansion_applied).toBe(1);
			expect(parsed.stale_anchors_relocated).toBe(1);
			const hit = parsed.results[0];
			// The handle is the block at the TRUE current position (declaration line 11
			// to closing brace line 15), not the drifted stored line 2
			expect(hit.start_line).toBe(11);
			expect(hit.end_line).toBe(15);
			// #2609 residual (2026-11-13): match_lines reports where the matched text
			// lives NOW (inside the rendered block); the stale indexed position moves
			// to stored_match_lines with the per-hit relocated flag.
			expect(hit.match_lines).toBe('13-13');
			expect(hit.relocated).toBe(true);
			expect(hit.stored_match_lines).toBe('2-2');
			expect(hit.snippet).toContain('export async function searchSemantic');
			expect(hit.snippet.length).toBeGreaterThan(150);
		});

		test('block covers the whole stored chunk span (live 2026-11-13 case: window ended mid-chunk)', async () => {
			// Live shape measured on the golden JOIN query: the stored chunk spans
			// 5 lines INCLUDING an internal blank and a follow-up declaration line;
			// the blank-line fallback window stopped at the blank, rendering a block
			// that ended mid-chunk (808-813 vs match 812-816). The block must extend
			// to cover the whole matched span.
			const content = [
				'const upstream = 1;',
				'',
				'const result = await handleWidget();',
				'const parsed = JSON.parse(result);',
				'const check = parsed.results[0];',
				'',
				'test(\'follow-up expectation\', async () => {',
				'\tconst body = 1;',
				'});',
				'',
				'const downstream = 2;'
			].join('\n');
			mockReadFileSync.mockReturnValue(content);
			const chunk = [
				'const parsed = JSON.parse(result);',
				'const check = parsed.results[0];',
				'',
				'test(\'follow-up expectation\', async () => {',
				'\tconst body = 1;'
			].join('\n');
			mockQdrant.query.mockResolvedValue({
				points: [{
					score: 0.8,
					payload: { filePath: 'src/widget.ts', codeChunk: chunk, startLine: 4, endLine: 8 }
				}]
			});

			const result = await handleCodebaseSearch({ query: 'widget parse', workspace: '/ws' });
			const parsed = JSON.parse(result.content[0].text);

			expect(parsed.block_expansion_applied).toBe(1);
			const hit = parsed.results[0];
			// The block extends past the internal blank to the chunk's tail line 8
			expect(hit.start_line).toBe(3);
			expect(hit.end_line).toBe(8);
			expect(hit.match_lines).toBe('4-8');
			// The chunk's tail lines — what the vector matched — are IN the passage
			expect(hit.snippet).toContain("test('follow-up expectation'");
			expect(hit.snippet).toContain('const body = 1;');
		});

		test('within-tolerance anchor reports the refined position, not the stored one', async () => {
			// Stored startLine 4, true content at line 7 — inside the ±5 window, so
			// verifyAnchor passes and no relocation happens, but the stored position
			// is still 3 lines off. match_lines must report where the text IS.
			const drifted = [
				'const filler0 = 0;',
				'const filler1 = 1;',
				'const filler2 = 2;',
				'const filler3 = 3;',
				'export async function searchSemantic(query: string): Promise<Result> {',
				'\tconst filter = buildFilter(query);',
				'\tconst rows = await joinWithPostgres(filter);', // true position, line 7
				'\treturn { rows, filter };',
				'}'
			].join('\n');
			mockReadFileSync.mockReturnValue(drifted);
			mockQdrant.query.mockResolvedValue({
				points: [{
					score: 0.8,
					payload: { filePath: 'src/search-semantic.tool.ts', codeChunk: '\tconst rows = await joinWithPostgres(filter);', startLine: 4, endLine: 4 }
				}]
			});

			const result = await handleCodebaseSearch({ query: 'postgres join', workspace: '/ws' });
			const parsed = JSON.parse(result.content[0].text);

			expect(parsed.block_expansion_applied).toBe(1);
			expect(parsed.stale_anchors_relocated).toBeUndefined();
			const hit = parsed.results[0];
			expect(hit.start_line).toBe(5);
			expect(hit.end_line).toBe(9);
			expect(hit.match_lines).toBe('7-7');
			expect(hit.relocated).toBeUndefined();
			expect(hit.stored_match_lines).toBeUndefined();
		});

		test('ambiguous stale anchor (chunk text twice in the file) degrades to the raw chunk', async () => {
			const duplicated = [
				'export function first() {',
				'\tconst rows = await joinWithPostgres(filter);',
				'}',
				'',
				'export function second() {',
				'\tconst rows = await joinWithPostgres(filter);', // same line twice → ambiguous
				'}'
			].join('\n');
			mockReadFileSync.mockReturnValue(duplicated);
			// Stored position far from BOTH occurrences → verify fails, relocation ambiguous
			mockQdrant.query.mockResolvedValue({
				points: [{
					score: 0.8,
					payload: { filePath: 'src/search-semantic.tool.ts', codeChunk: '\tconst rows = await joinWithPostgres(filter);', startLine: 999, endLine: 999 }
				}]
			});

			const result = await handleCodebaseSearch({ query: 'postgres join', workspace: '/ws' });
			const parsed = JSON.parse(result.content[0].text);

			expect(parsed.block_expansion_applied).toBeUndefined();
			expect(parsed.stale_anchors_relocated).toBeUndefined();
			expect(parsed.results[0].start_line).toBe(999);
			expect(parsed.results[0].match_lines).toBeUndefined();
		});

		test('anchor beyond EOF with unique content relocates (file shrank since indexing)', () => {
			// The stored position is past EOF, but the chunk text exists exactly once —
			// relocation still finds it and the expansion renders the true block.
			const cache = new Map<string, string[] | null>();
			const out = expandHitBlock('src/foo.ts', 9999, ANCHOR_LINE, '/ws', cache);
			expect(out).not.toBeNull();
			expect(out!.relocated).toBe(true);
			// ANCHOR_LINE lives inside searchSemantic (declaration line 5, closes line 9)
			expect(out!.startLine).toBe(5);
			expect(out!.endLine).toBe(9);
		});

		test('unreadable file → null, and the miss is cached (one stat attempt per file)', () => {
			mockStatSync.mockImplementation(() => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); });
			const cache = new Map<string, string[] | null>();
			expect(expandHitBlock('src/foo.ts', 1, 'whatever', '/ws', cache)).toBeNull();
			expect(expandHitBlock('src/foo.ts', 1, 'whatever', '/ws', cache)).toBeNull();
			expect(mockStatSync).toHaveBeenCalledTimes(1);
		});
	});
});

// ============================================================
// #5824 — directory_prefix INTO the Qdrant query (ai-01 GO, 2026-12-27)
// ============================================================
describe('handleCodebaseSearch - directory_prefix in the query (#5824)', () => {
	let prevSeatSearchTimeout: string | undefined;

	beforeEach(() => {
		vi.clearAllMocks();
		mockGetQdrantClient.mockReturnValue(mockQdrant);
		mockExistsSync.mockImplementation(() => true);
		mockReaddirSync.mockImplementation(() => []);
		mockReadFileSync.mockImplementation(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); });
		mockStatSync.mockImplementation(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); });
		mockExecFile.mockImplementation(gitFails);
		mockQdrant.getCollection.mockReset();
		mockQdrant.getCollection.mockResolvedValue({ status: 'green', points_count: 1000 });
		mockQdrant.query.mockReset();
		mockQdrant.scroll.mockReset();
		mockQdrant.scroll.mockResolvedValue({ points: [] });
		mockQdrant.facet.mockReset();
		mockEmbeddingCreate.mockReset();
		mockEmbeddingCreate.mockResolvedValue({ data: [{ embedding: new Array(8).fill(0.1) }] });
		clearCoverageCache();
		prevSeatSearchTimeout = process.env.QDRANT_SEARCH_TIMEOUT_MS;
		delete process.env.QDRANT_SEARCH_TIMEOUT_MS;
		process.env.EMBEDDING_API_KEY = 'test-key';
		resetCodebaseEmbeddingBreaker();
		resetCodebaseEmbeddingClient();
	});

	afterEach(() => {
		delete process.env.EMBEDDING_API_KEY;
		if (prevSeatSearchTimeout === undefined) delete process.env.QDRANT_SEARCH_TIMEOUT_MS;
		else process.env.QDRANT_SEARCH_TIMEOUT_MS = prevSeatSearchTimeout;
		mockExecFile.mockImplementation(gitFails);
		resetCodebaseEmbeddingBreaker();
		clearCoverageCache();
	});

	// git ls-files for the workspace root and its populated first-hand submodule;
	// every other git call (config, ancestry) fails like a non-git path.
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

	const wsPoint = (filePath: string, score = 0.8) => ({
		score,
		payload: { filePath, codeChunk: `chunk of ${filePath}`, startLine: 1, endLine: 2 }
	});

	describe('helpers', () => {
		test('pathsUnderDirectoryPrefix is segment-wise from the root, and the empty prefix keeps the population', () => {
			const population = ['docs/a.md', 'docs/b/c.md', 'src/d.ts', 'mcps/internal/servers/docs/x.md'];
			expect(pathsUnderDirectoryPrefix(population, ['docs'])).toEqual(['docs/a.md', 'docs/b/c.md']);
			expect(pathsUnderDirectoryPrefix(population, [])).toEqual(population);
		});

		test('filePathFilterVariants emits both separator spellings, deduped', () => {
			expect(filePathFilterVariants(['docs/a.md', 'docs/b/c.md'])).toEqual([
				'docs/a.md', 'docs\\a.md', 'docs/b/c.md', 'docs\\b\\c.md',
			]);
			expect(filePathFilterVariants(['README.md'])).toEqual(['README.md']);
		});

		test('closestExistingDirectories suggests the nearest siblings of the missing segment, missing segment first', () => {
			const population = [
				'mcps/internal/servers/jupyter-papermill-mcp-server/README.md',
				'mcps/internal/servers/other/x.js',
				'mcps/internal/servers/y/z.ts',
				'src/a.ts',
				'docs/a.md',
			];
			expect(closestExistingDirectories(population, ['mcps', 'internal', 'servers', 'jupyter-mcp-server']))
				.toEqual(['mcps/internal/servers/jupyter-papermill-mcp-server', 'mcps/internal/servers/other', 'mcps/internal/servers/y']);
			// no prefix segment exists: the top-level folders, the nearest name first
			expect(closestExistingDirectories(population, ['docz'])).toEqual(['docs', 'mcps', 'src']);
			expect(closestExistingDirectories(population, ['mcps', 'internal', 'servers', 'jupyter-mcp-server'], 1))
				.toEqual(['mcps/internal/servers/jupyter-papermill-mcp-server']);
		});
	});

	test('p24 shape: directory_prefix "docs" filters the QUERY on the workspace docs files and returns their passages', async () => {
		const ws = '/ws/5824-p24';
		const docsFiles = [
			'docs/architecture/team-pipeline.md',
			'docs/harness/a.md', 'docs/harness/b.md', 'docs/harness/c.md',
			'docs/harness/d.md', 'docs/harness/e.md', 'docs/harness/f.md', 'docs/harness/g.md',
		];
		mockExecFile.mockImplementation(gitListing({ [ws]: { tracked: [...docsFiles, 'src/a.ts', 'src/b.ts', 'mcps/internal'] } }));
		mockQdrant.query.mockResolvedValue({
			points: [
				wsPoint('docs/architecture/team-pipeline.md', 0.82),
				wsPoint('docs/harness/a.md', 0.78),
				wsPoint('docs/harness/b.md', 0.74),
			]
		});

		const result = await handleCodebaseSearch({ query: 'team pipeline stages', workspace: ws, directory_prefix: 'docs', limit: 6 });
		const parsed = JSON.parse(result.content[0].text);
		expect(parsed.status).toBe('success');
		expect(parsed.results.map((r: any) => r.file_path)).toEqual([
			'docs/architecture/team-pipeline.md', 'docs/harness/a.md', 'docs/harness/b.md',
		]);
		// The filter went INTO the query: keyword filePath any-list, both separators, only docs files.
		expect(mockQdrant.query).toHaveBeenCalledTimes(1);
		const [, opts] = mockQdrant.query.mock.calls[0];
		expect(opts.limit).toBe(CANDIDATE_LOT);
		expect(opts.filter.must).toEqual([{ key: 'filePath', match: { any: expect.arrayContaining([
			'docs/architecture/team-pipeline.md', 'docs\\architecture\\team-pipeline.md',
			'docs\\harness\\g.md', 'docs/harness/g.md',
		]) } }]);
		expect(opts.filter.must[0].match.any).not.toContain('src/a.ts');
		expect(opts.filter.must_not).toEqual(expect.any(Array));
		expect(parsed.directory_prefix_filter).toMatchObject({
			prefix: 'docs',
			segments: ['docs'],
			applied: 'query',
			filter_files: 8,
			query_limit: CANDIDATE_LOT,
			candidates_matched: 3,
			candidates_filtered_out: 0,
		});
		expect(parsed.directory_prefix_warning).toBeUndefined();
	});

	// #6099: CoursIA keeps 12,080 registry `.yaml` under `scripts/`, which this index never
	// holds. Counted, they took the folder over the bound and its searches lost the filter.
	test('over the bound, only the files the index can hold are counted and sent', async () => {
		const ws = '/ws/6099-registry';
		const registry = Array.from({ length: 10001 }, (_, i) => `scripts/twin_pairs.d/p${i}.yaml`);
		mockExecFile.mockImplementation(gitListing({ [ws]: { tracked: [...registry, 'scripts/ci/gh_identity.py', 'scripts/README.md', 'src/a.ts'] } }));
		mockQdrant.query.mockResolvedValue({ points: [wsPoint('scripts/ci/gh_identity.py', 0.8)] });

		const parsed = JSON.parse((await handleCodebaseSearch({ query: 'x', workspace: ws, directory_prefix: 'scripts', limit: 1 })).content[0].text);
		const [, opts] = mockQdrant.query.mock.calls[0];
		expect([...opts.filter.must[0].match.any].sort()).toEqual([
			'scripts/README.md', 'scripts/ci/gh_identity.py', 'scripts\\README.md', 'scripts\\ci\\gh_identity.py',
		].sort());
		expect(parsed.directory_prefix_filter).toMatchObject({ applied: 'query', filter_files: 2, query_limit: CANDIDATE_LOT });
	});

	test('over the bound with no indexable file, the search stays on the post-filtered pool', async () => {
		const ws = '/ws/6099-registry-only';
		const registry = Array.from({ length: 10001 }, (_, i) => `scripts/twin_pairs.d/p${i}.yaml`);
		mockExecFile.mockImplementation(gitListing({ [ws]: { tracked: [...registry, 'src/a.ts'] } }));
		mockQdrant.query.mockResolvedValue({ points: [wsPoint('src/a.ts', 0.8)] });

		const parsed = JSON.parse((await handleCodebaseSearch({ query: 'x', workspace: ws, directory_prefix: 'scripts', limit: 1 })).content[0].text);
		expect(mockQdrant.query.mock.calls[0][1].filter.must).toBeUndefined();
		expect(parsed.directory_prefix_filter).toMatchObject({ applied: 'filePath' });
	});

	test('p30 shape: a prefix holding 6 files keeps a warning when it returns fewer hits than the limit', async () => {
		const ws = '/ws/5824-p30';
		const sub = join(ws, 'mcps/internal');
		const inner = [
			'servers/jupyter-mcp-server/README.md',
			'servers/jupyter-mcp-server/jest.config.js',
			'servers/jupyter-mcp-server/package.json',
			'servers/jupyter-mcp-server/package-lock.json',
			'servers/jupyter-mcp-server/__tests__/a.test.js',
			'servers/jupyter-mcp-server/__tests__/b.test.js',
		];
		mockExecFile.mockImplementation(gitListing({
			[ws]: { tracked: ['mcps/internal', 'src/a.ts', 'README.md'] },
			[sub]: { tracked: inner },
		}));
		mockQdrant.query.mockResolvedValue({
			points: [wsPoint('mcps/internal/servers/jupyter-mcp-server/package.json', 0.55)]
		});

		const result = await handleCodebaseSearch({
			query: 'papermill async job logs progress notebook execution timeout',
			workspace: ws,
			directory_prefix: 'mcps/internal/servers/jupyter-mcp-server',
			limit: 10,
			min_score: 0.3,
		});
		const parsed = JSON.parse(result.content[0].text);
		expect(parsed.status).toBe('success');
		expect(parsed.results_count).toBe(1);
		expect(mockQdrant.query).toHaveBeenCalledTimes(1);
		const [, opts] = mockQdrant.query.mock.calls[0];
		expect(opts.filter.must[0].match.any).toEqual(expect.arrayContaining([
			'mcps/internal/servers/jupyter-mcp-server/package.json',
			'mcps\\internal\\servers\\jupyter-mcp-server\\package.json',
		]));
		expect(opts.filter.must[0].match.any).toHaveLength(12);
		expect(parsed.directory_prefix_filter).toMatchObject({
			prefix: 'mcps/internal/servers/jupyter-mcp-server',
			applied: 'query',
			filter_files: 6,
			query_limit: CANDIDATE_LOT,
			candidates_matched: 1,
			candidates_filtered_out: 0,
		});
		expect(parsed.directory_prefix_warning).toMatch(/holds only 6 workspace file\(s\)/);
		expect(parsed.directory_prefix_warning).toMatch(/kept 1 candidate\(s\), fewer than the requested limit 10/);
	});

	// #5824 point 4, p30 replayed on the served build (30/12 22:07Z): 150 raw candidates
	// at or above min_score, every one a package-lock.json chunk demoted under the floor
	// by the data-file malus — 0 result and NO warning. The four warnings read the raw
	// pool, and the raw pool was full; the page is built after them.
	const p30Pool = (files: string[], scoreOf: (file: string, i: number) => number) => ({
		points: files.map((file, i) => wsPoint(file, scoreOf(file, i))),
	});
	const p30Listing = (ws: string) => {
		const sub = join(ws, 'mcps/internal');
		mockExecFile.mockImplementation(gitListing({
			[ws]: { tracked: ['mcps/internal', 'src/a.ts', 'README.md'] },
			[sub]: { tracked: [
				'servers/jupyter-mcp-server/README.md',
				'servers/jupyter-mcp-server/jest.config.js',
				'servers/jupyter-mcp-server/package.json',
				'servers/jupyter-mcp-server/package-lock.json',
				'servers/jupyter-mcp-server/__tests__/a.test.js',
				'servers/jupyter-mcp-server/__tests__/b.test.js',
			] },
		}));
	};

	test('p30 replayed: a full pool whose candidates all fall under min_score after de-ranking answers 0 result with a warning', async () => {
		const ws = '/ws/5824-p30-full';
		p30Listing(ws);
		const base = 'mcps/internal/servers/jupyter-mcp-server/';
		mockQdrant.query.mockResolvedValue(p30Pool(
			Array.from({ length: 12 }, () => `${base}package-lock.json`),
			(_file, i) => 0.55 + i * 0.01,
		));

		const result = await handleCodebaseSearch({
			query: 'papermill async job logs progress notebook execution timeout',
			workspace: ws,
			directory_prefix: 'mcps/internal/servers/jupyter-mcp-server',
			limit: 10,
			min_score: 0.5,
		});
		const parsed = JSON.parse(result.content[0].text);
		expect(parsed.status).toBe('success');
		expect(parsed.results_count).toBe(0);
		expect(parsed.directory_prefix_filter).toMatchObject({
			prefix: 'mcps/internal/servers/jupyter-mcp-server',
			applied: 'query',
			filter_files: 6,
			candidates_matched: 12,
		});
		expect(parsed.directory_prefix_warning).toMatch(/holds 6 workspace file\(s\); the query was filtered to them and 12 candidate\(s\) stand under min_score 0\.5 once de-ranked — none remains on the page/);
		expect(parsed.directory_prefix_warning).toMatch(/lower min_score, widen the prefix, or drop directory_prefix/);
	});

	test('p30 shape on a full pool: de-ranking that cuts the page below the limit keeps the thin warning', async () => {
		const ws = '/ws/5824-p30-thin';
		p30Listing(ws);
		const base = 'mcps/internal/servers/jupyter-mcp-server/';
		mockQdrant.query.mockResolvedValue(p30Pool([
			`${base}README.md`,
			`${base}jest.config.js`,
			...Array.from({ length: 8 }, () => `${base}package-lock.json`),
		], (file) => (file.endsWith('package-lock.json') ? 0.55 : 0.8)));

		const result = await handleCodebaseSearch({
			query: 'papermill async job logs progress notebook execution timeout',
			workspace: ws,
			directory_prefix: 'mcps/internal/servers/jupyter-mcp-server',
			limit: 10,
			min_score: 0.5,
		});
		const parsed = JSON.parse(result.content[0].text);
		expect(parsed.status).toBe('success');
		expect(parsed.results_count).toBe(2);
		expect(parsed.directory_prefix_filter).toMatchObject({ applied: 'query', filter_files: 6, candidates_matched: 10 });
		expect(parsed.directory_prefix_warning).toMatch(/holds only 6 workspace file\(s\)/);
		expect(parsed.directory_prefix_warning).toMatch(/: 8 candidate\(s\) stand under min_score 0\.5 once de-ranked, 2 remain, fewer than the requested limit 10/);
	});

	test('a full pool that de-ranking leaves at the limit stays silent', async () => {
		const ws = '/ws/5824-full-kept';
		mockExecFile.mockImplementation(gitListing({
			[ws]: { tracked: [...Array.from({ length: 10 }, (_, i) => `docs/f${i}.md`), 'src/a.ts'] },
		}));
		mockQdrant.query.mockResolvedValue(p30Pool(
			Array.from({ length: 10 }, (_, i) => `docs/f${i}.md`),
			(_file, i) => 0.9 - i * 0.01,
		));

		const result = await handleCodebaseSearch({ query: 'ten documents', workspace: ws, directory_prefix: 'docs', limit: 10, min_score: 0.5 });
		const parsed = JSON.parse(result.content[0].text);
		expect(parsed.status).toBe('success');
		expect(parsed.results_count).toBe(10);
		expect(parsed.directory_prefix_filter).toMatchObject({ applied: 'query', filter_files: 10, candidates_matched: 10 });
		expect(parsed.directory_prefix_warning).toBeUndefined();
	});

	test('a prefix that holds NO workspace file answers at once with the closest folders, without embedding or query', async () => {
		const ws = '/ws/5824-nofile';
		const sub = join(ws, 'mcps/internal');
		mockExecFile.mockImplementation(gitListing({
			[ws]: { tracked: ['docs/a.md', 'src/c.ts', 'mcps/internal'] },
			[sub]: { tracked: ['servers/jupyter-papermill-mcp-server/README.md', 'servers/other/x.js'] },
		}));

		const result = await handleCodebaseSearch({
			query: 'papermill async job logs progress',
			workspace: ws,
			directory_prefix: 'mcps/internal/servers/jupyter-mcp-server',
			limit: 10,
		});
		const parsed = JSON.parse(result.content[0].text);
		expect(parsed.status).toBe('success');
		expect(parsed.results_count).toBe(0);
		expect(parsed.results).toEqual([]);
		expect(parsed.search_skipped).toBe('directory_prefix_no_files');
		expect(parsed.collection_resolved_by).toEqual(expect.any(String));
		expect(parsed.directory_prefix_filter).toMatchObject({
			prefix: 'mcps/internal/servers/jupyter-mcp-server',
			applied: 'none',
			workspace_files_under_prefix: 0,
			closest_directories: [
				'mcps/internal/servers/jupyter-papermill-mcp-server',
				'mcps/internal/servers/other',
			],
		});
		expect(parsed.directory_prefix_warning).toMatch(/holds no file of the workspace/);
		expect(parsed.directory_prefix_warning).toMatch(/mcps\/internal\/servers\/jupyter-papermill-mcp-server/);
		expect(mockQdrant.query).not.toHaveBeenCalled();
		expect(mockEmbeddingCreate).not.toHaveBeenCalled();
	});

	// #6075: the no-file answer reads the folder itself (probeDirectoryOnDisk). The three
	// answers of a real repository are in search-codebase.ignored-folder.test.ts; these two
	// need a git, or a disk, that does not answer.
	test('the folder is on the disk and git does not answer: the answer says so, never that git does not ignore it (#6075)', async () => {
		const ws = '/ws/6075-folder-nogit';
		mockExecFile.mockImplementation((_cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout?: string) => void) => {
			if (args.includes('ls-files')) cb(null, args.includes('--others') ? '' : 'README.md\0');
			else cb(Object.assign(new Error('fatal: not a git repository'), { code: 128 }));
		});
		mockStatSync.mockImplementation(((path: unknown) => {
			if (String(path).replace(/\\/g, '/').toLowerCase() === `${ws}/logs`) return { isDirectory: () => true, isFile: () => false };
			throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
		}) as any);

		const parsed = JSON.parse((await handleCodebaseSearch({ query: 'logs', workspace: ws, directory_prefix: 'logs', limit: 5 })).content[0].text);
		expect(parsed.search_skipped).toBe('directory_prefix_no_files');
		expect(parsed.directory_prefix_filter.folder).toEqual({ on_disk: true, not_indexed: 'no_listed_file' });
		expect(parsed.directory_prefix_warning).toContain('The folder exists on disk, git did not say whether it ignores it, and the listing the corpora are built from holds no file under it — no index holds it: use Grep or Read under that folder.');
		expect(parsed.directory_prefix_warning).not.toMatch(/git does not ignore|git ignores it/);
	});

	test('a disk that does not let the read through changes nothing: the answer of before (#6075)', async () => {
		const ws = '/ws/6075-folder-unreadable';
		mockExecFile.mockImplementation(gitListing({ [ws]: { tracked: ['README.md', 'docs/a.md'] } }));
		mockStatSync.mockImplementation(((path: unknown) => {
			if (String(path).replace(/\\/g, '/').toLowerCase() === `${ws}/logs`) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
			throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
		}) as any);

		const parsed = JSON.parse((await handleCodebaseSearch({ query: 'logs', workspace: ws, directory_prefix: 'logs', limit: 5 })).content[0].text);
		expect(parsed.search_skipped).toBe('directory_prefix_no_files');
		expect(parsed.directory_prefix_filter.folder).toEqual({ on_disk: 'not_checked', not_indexed: null });
		expect(parsed.directory_prefix_warning).toMatch(
			/^directory_prefix 'logs' holds no file of the workspace \S+ — no search was run \(no embedding, no vector query\)\. Closest existing folders under the workspace: docs\. Check the path spelling or widen the prefix\.$/
		);
	});

	test('a query-filtered call where no candidate reaches min_score warns instead of reading as an absence of match', async () => {
		const ws = '/ws/5824-zero';
		const docsFiles = Array.from({ length: 8 }, (_, i) => `docs/h${i}.md`);
		mockExecFile.mockImplementation(gitListing({ [ws]: { tracked: [...docsFiles, 'src/a.ts'] } }));
		mockQdrant.query.mockResolvedValue({ points: [] });

		const result = await handleCodebaseSearch({ query: 'anything', workspace: ws, directory_prefix: 'docs', limit: 6 });
		const parsed = JSON.parse(result.content[0].text);
		expect(parsed.status).toBe('success');
		expect(parsed.results_count).toBe(0);
		// No retry: the query was filtered and returned nothing — the post-filter excluded nothing.
		expect(mockQdrant.query).toHaveBeenCalledTimes(1);
		expect(parsed.directory_prefix_filter).toMatchObject({ applied: 'query', filter_files: 8, candidates_matched: 0, candidates_filtered_out: 0 });
		expect(parsed.directory_prefix_warning).toMatch(/holds 8 workspace file\(s\); the query was filtered to them and no candidate reached min_score/);
	});

	test('above 10,000 files under the prefix the filter is not sent and the #5493 post-filtered pool stays the path', async () => {
		const ws = '/ws/5824-big';
		const big = Array.from({ length: 10001 }, (_, i) => `docs/f${i}.md`);
		mockExecFile.mockImplementation(gitListing({ [ws]: { tracked: [...big, 'src/a.ts'] } }));
		mockQdrant.query.mockResolvedValue({
			points: [wsPoint('docs/f0.md', 0.9), wsPoint('src/a.ts', 0.89)]
		});

		const result = await handleCodebaseSearch({ query: 'big prefix', workspace: ws, directory_prefix: 'docs', limit: 6 });
		const parsed = JSON.parse(result.content[0].text);
		expect(parsed.status).toBe('success');
		expect(parsed.results.map((r: any) => r.file_path)).toEqual(['docs/f0.md']);
		expect(mockQdrant.query).toHaveBeenCalledTimes(1);
		const [, opts] = mockQdrant.query.mock.calls[0];
		expect(opts.filter.must).toBeUndefined();
		expect(opts.limit).toBe(300);
		expect(parsed.directory_prefix_filter).toMatchObject({
			applied: 'filePath',
			query_limit: 300,
			candidates_matched: 1,
			candidates_filtered_out: 1,
		});
		expect(parsed.directory_prefix_filter.filter_files).toBeUndefined();
	});

	test('a workspace whose listing cannot be read keeps the #5493 post-filtered pool (no filePath filter on the query)', async () => {
		mockQdrant.query.mockResolvedValue({ points: [wsPoint('docs/a.md', 0.9), wsPoint('src/b.ts', 0.8)] });

		const result = await handleCodebaseSearch({ query: 'docs', workspace: '/ws/5824-nogit', directory_prefix: 'docs', limit: 6 });
		const parsed = JSON.parse(result.content[0].text);
		expect(parsed.results.map((r: any) => r.file_path)).toEqual(['docs/a.md']);
		const [, opts] = mockQdrant.query.mock.calls[0];
		expect(opts.filter.must).toBeUndefined();
		expect(opts.limit).toBe(300);
		expect(parsed.directory_prefix_filter).toMatchObject({ applied: 'filePath', candidates_matched: 1, candidates_filtered_out: 1 });
	});

	// #5824 review (ai-01, 30/12): an EMPTY git listing (index unreadable or behind)
	// proves nothing — it used to read as "no file under the prefix" and answer
	// directory_prefix_no_files. The previous #5493 post-filtered path stays.
	test('an EMPTY git listing keeps the previous post-filtered path instead of answering no file', async () => {
		const ws = '/ws/5824-emptylist';
		mockExecFile.mockImplementation(gitListing({ [ws]: { tracked: [], untracked: [] } }));
		mockQdrant.query.mockResolvedValue({ points: [wsPoint('docs/a.md', 0.9), wsPoint('src/b.ts', 0.8)] });

		const result = await handleCodebaseSearch({ query: 'docs', workspace: ws, directory_prefix: 'docs', limit: 6 });
		const parsed = JSON.parse(result.content[0].text);
		expect(parsed.status).toBe('success');
		expect(parsed.search_skipped).toBeUndefined();
		expect(mockEmbeddingCreate).toHaveBeenCalled();
		expect(mockQdrant.query).toHaveBeenCalledTimes(1);
		const [, opts] = mockQdrant.query.mock.calls[0];
		expect(opts.filter.must).toBeUndefined();
		expect(opts.limit).toBe(300);
		expect(parsed.results.map((r: any) => r.file_path)).toEqual(['docs/a.md']);
		expect(parsed.directory_prefix_filter).toMatchObject({ applied: 'filePath', candidates_matched: 1, candidates_filtered_out: 1 });
	});
});
