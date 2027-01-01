/**
 * #5990: a query that NAMES a file finds that file.
 *
 * Measured on ai-01, 30/12 (sup-7070b227d8b36c11, build-8290dc3a9c4e3a72):
 * `codebase_search("counter-evidence.ps1")` returned 10 hits, none the file — its
 * 5 points were in the collection, its best chunk scored 0.43 against its own name,
 * under min_score at Qdrant's threshold and under the page cut at 0.05. Filed by web2
 * as "absent from the corpus"; the corpus was whole, the ranking was blind to a name.
 *
 * What is pinned here:
 *  - which tokens of a query are file names (and which are not: versions, Latin
 *    abbreviations, URLs);
 *  - the named file's chunks are fetched by `filePath` keyword, both separator
 *    spellings, with NO score threshold, from BOTH corpora;
 *  - they are pinned: first on the page, `filename_match: true`, score 1, whatever
 *    min_score and whatever malus their class would have taken;
 *  - the pin stops at FILENAME_ANCHOR_MAX_FILES files: a shared name is a word;
 *  - a name that resolves to nothing fetches nothing and says so; a failed fetch
 *    leaves the search intact (fail-open, like the supplement);
 *  - a query that names no file issues exactly the two queries it always did.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';

const { mockQdrant, mockEmbeddingCreate, mockExecFile, mockListGitAncestors, state } = vi.hoisted(() => {
	const state = {
		originUrl: 'https://github.com/jsboige/roo-extensions.git' as string | null,
		gitFiles: null as string | null,
		alignedQueries: [] as string[],
		// #6075: what `git check-ignore` answers. `null` = exit 0 (the path is ignored); an error
		// carrying another exit code (1 = not ignored); undefined = git does not answer at all.
		checkIgnoreErr: undefined as Error | null | undefined,
	};
	const mockListGitAncestors = vi.fn();
	const mockExecFile = vi.fn((_cmd: string, args: string[], _opts: unknown, cb: (err: any, stdout?: string) => void) => {
		if (args.includes('check-ignore')) {
			cb(state.checkIgnoreErr === undefined ? Object.assign(new Error('not a git repository'), { code: 128 }) : state.checkIgnoreErr, '');
			return;
		}
		if (args.includes('config') && state.originUrl !== null) {
			cb(null, `${state.originUrl}\n`);
			return;
		}
		if (args.includes('ls-files')) {
			cb(null, args.includes('--others') ? '' : (state.gitFiles ?? ''));
			return;
		}
		cb(Object.assign(new Error('not a git repository'), { code: 128 }));
	});
	const mockQdrant = {
		getCollection: vi.fn(),
		getCollections: vi.fn(),
		query: vi.fn(),
		scroll: vi.fn(),
	};
	const mockEmbeddingCreate = vi.fn();
	return { mockQdrant, mockEmbeddingCreate, mockExecFile, mockListGitAncestors, state };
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

vi.mock('../../../services/qdrant.js', () => ({
	getQdrantClient: (opts?: { timeoutMs?: number }) => {
		if (!opts?.timeoutMs) return mockQdrant;
		return {
			...mockQdrant,
			query: (collection: string, params: unknown) => {
				state.alignedQueries.push(collection);
				return mockQdrant.query(collection, params);
			},
		};
	},
}));

vi.mock('../../../services/code-index/embedding-client.js', () => ({
	getCodebaseEmbeddingClient: () => ({ embeddings: { create: mockEmbeddingCreate } }),
	getCodebaseEmbeddingQueryClient: () => ({ embeddings: { create: mockEmbeddingCreate } }),
	getCodebaseEmbeddingModel: () => 'text-embedding-3-small',
	resetCodebaseEmbeddingClient: vi.fn(),
}));

import * as fs from 'fs';
import { handleCodebaseSearch, getWorkspaceCollectionName, getWorkspaceCollectionVariants } from '../search-codebase.tool.js';
import {
	filenameAnchorsOf,
	filePathMatchesFilenameAnchor,
	filesNamedByAnchors,
	dedupePointsById,
	FILENAME_ANCHOR_SCORE,
	FILENAME_ANCHOR_MAX_FILES,
	FILENAME_ANCHOR_LOT,
	FILENAME_ANCHOR_FILES_SHOWN,
	selectRankedHits,
} from '../search-codebase.tool.js';
import {
	supplementCollectionName,
	clearSupplementCollectionCache,
} from '../../../services/code-index/supplement-index.js';

const WORKSPACE = '/test/ws';
const SUPPLEMENT = supplementCollectionName('https://github.com/jsboige/roo-extensions.git')!;
const MAIN = getWorkspaceCollectionName(WORKSPACE);
const TARGET = 'scripts/scheduling/counter-evidence.ps1';

function point(filePath: string, score: number, codeChunk = 'some code here for the query', startLine = 1, id?: string) {
	return { id: id ?? `${filePath}-${startLine}-${score}`, score, payload: { filePath, codeChunk, startLine, endLine: startLine + 2, pathSegments: { '0': filePath.split(/[\\/]/)[0] } } };
}

function parse(result: any) {
	return JSON.parse(result.content[0].text);
}

/**
 * True for the query params of an anchored fetch: a `filePath` keyword filter at the
 * anchor lot. (#5824 also puts a `filePath` filter in the query for a directory_prefix
 * or an ancestor's prefix — that one is at the candidate lot, with a score threshold.)
 */
function isAnchoredQuery(params: any): boolean {
	return params?.filter?.must?.[0]?.key === 'filePath' && params?.limit === FILENAME_ANCHOR_LOT;
}

describe('filenameAnchorsOf — which tokens are file names', () => {
	test('a bare name, a path, a dotfile; lowercased, deduplicated', () => {
		expect(filenameAnchorsOf('counter-evidence.ps1')).toEqual([{ name: 'counter-evidence.ps1', path: null }]);
		expect(filenameAnchorsOf('Counter-Evidence.PS1')).toEqual([{ name: 'counter-evidence.ps1', path: null }]);
		expect(filenameAnchorsOf('how does `scripts/scheduling/counter-evidence.ps1` pick the session?'))
			.toEqual([{ name: 'counter-evidence.ps1', path: 'scripts/scheduling/counter-evidence.ps1' }]);
		expect(filenameAnchorsOf('scripts\\scheduling\\counter-evidence.ps1'))
			.toEqual([{ name: 'counter-evidence.ps1', path: 'scripts/scheduling/counter-evidence.ps1' }]);
		expect(filenameAnchorsOf('.env and .gitignore')).toEqual([
			{ name: '.env', path: null },
			{ name: '.gitignore', path: null },
		]);
		expect(filenameAnchorsOf('start-meta-audit.Tests.ps1 twice: start-meta-audit.Tests.ps1.'))
			.toEqual([{ name: 'start-meta-audit.tests.ps1', path: null }]);
	});

	test('versions, Latin abbreviations, sentence punctuation, URLs and absolute paths are not names', () => {
		expect(filenameAnchorsOf('compare 0.5 and 3.92, e.g. v1.2, i.e. etc.')).toEqual([]);
		expect(filenameAnchorsOf('see https://x.io/a.ps1 and http://y/z.ts')).toEqual([]);
		// the five one-letter extensions that are extensions
		expect(filenameAnchorsOf('main.c parser.h and lexer.l')).toEqual([
			{ name: 'main.c', path: null },
			{ name: 'parser.h', path: null },
		]);
		// an absolute Windows path names its file, not a relative path
		expect(filenameAnchorsOf('C:\\work\\x\\deploy.ps1')).toEqual([{ name: 'deploy.ps1', path: null }]);
		expect(filenameAnchorsOf('')).toEqual([]);
	});

	test('#6075: a wildcard extends a name; a stem with nothing but wildcards is a folder, not a file', () => {
		expect(filenameAnchorsOf('DL-08-Representations-Contrastives-CSharp*.ipynb'))
			.toEqual([{ name: 'dl-08-representations-contrastives-csharp*.ipynb', path: null }]);
		expect(filenameAnchorsOf('where is coursia/DL-08*.ipynb used'))
			.toEqual([{ name: 'dl-08*.ipynb', path: 'coursia/dl-08*.ipynb' }]);
		expect(filenameAnchorsOf('main*.c')).toEqual([{ name: 'main*.c', path: null }]);
		// `*.ipynb` alone matches every notebook of the workspace: not a name
		expect(filenameAnchorsOf('list *.ipynb, **/*.ts and *.log')).toEqual([]);
	});
});

describe('filePathMatchesFilenameAnchor / filesNamedByAnchors / dedupePointsById', () => {
	test('either separator, any case; a path anchor wants that path', () => {
		const name = filenameAnchorsOf('counter-evidence.ps1')[0];
		expect(filePathMatchesFilenameAnchor('scripts/scheduling/counter-evidence.ps1', name)).toBe(true);
		expect(filePathMatchesFilenameAnchor('scripts\\scheduling\\Counter-Evidence.PS1', name)).toBe(true);
		expect(filePathMatchesFilenameAnchor('scripts/scheduling/counter-evidence.Tests.ps1', name)).toBe(false);
		const path = filenameAnchorsOf('scheduling/counter-evidence.ps1')[0];
		expect(filePathMatchesFilenameAnchor('scripts/scheduling/counter-evidence.ps1', path)).toBe(true);
		expect(filePathMatchesFilenameAnchor('other/counter-evidence.ps1', path)).toBe(false);
		expect(filesNamedByAnchors(['a/counter-evidence.ps1', 'b/x.ts', 'c/counter-evidence.ps1'], [name]))
			.toEqual(['a/counter-evidence.ps1', 'c/counter-evidence.ps1']);
	});

	test('#6075: a wildcard matches any run of characters but a separator, in the name or in a spelled path', () => {
		const name = filenameAnchorsOf('DL-08-Representations-Contrastives-CSharp*.ipynb')[0];
		expect(filesNamedByAnchors([
			'docs/README.md',
			'coursia/DL-08-Representations-Contrastives-CSharp-Fr.ipynb',
			'CoursIA/DL-08-Representations-Contrastives-CSharp/notes.md',
			'x/DL-08-Representations-Contrastives-CSharp.ipynb',
		], [name])).toEqual([
			'coursia/DL-08-Representations-Contrastives-CSharp-Fr.ipynb',
			'x/DL-08-Representations-Contrastives-CSharp.ipynb',
		]);
		const path = filenameAnchorsOf('coursia/DL-08*.ipynb')[0];
		expect(filePathMatchesFilenameAnchor('CoursIA\\DL-08-Contrastives.ipynb', path)).toBe(true);
		// the tail of a deeper path: a submodule's file is listed behind its submodule
		expect(filePathMatchesFilenameAnchor('mcps/x/coursia/DL-08-Contrastives.ipynb', path)).toBe(true);
		expect(filePathMatchesFilenameAnchor('other/DL-08-Contrastives.ipynb', path)).toBe(false);
		// the star does not cross a separator
		expect(filePathMatchesFilenameAnchor('coursia/sub/DL-08-Contrastives.ipynb', path)).toBe(false);
	});

	test('#6075: a run of stars is one star — it does not freeze the server on the names that do not match', () => {
		const long = `docs/${'notebook-with-a-long-name-'.repeat(8)}fr.ipynb`;
		const stars = filenameAnchorsOf('*****q.ipynb')[0];
		const started = Date.now();
		// five adjacent runs over this one name are billions of steps; one run is a microsecond
		expect(filesNamedByAnchors([long], [stars])).toEqual([]);
		expect(Date.now() - started).toBeLessThan(1_000);
		expect(filePathMatchesFilenameAnchor('docs/fa-q.ipynb', stars)).toBe(true);
	});

	test('dedupePointsById keeps a chunk once, by point id; id-less points are kept', () => {
		const base = [point('a.ts', 0.9, 'c', 1, 'id-1')];
		expect(dedupePointsById(base, [point('a.ts', 0.9, 'c', 1, 'id-1'), point('b.ts', 0.5, 'd', 2, 'id-2')]))
			.toEqual([base[0], point('b.ts', 0.5, 'd', 2, 'id-2')]);
		expect(dedupePointsById(base, [{ id: undefined, score: 1, payload: {} }])).toHaveLength(2);
		expect(dedupePointsById(base, [])).toBe(base);
	});
});

describe('selectRankedHits carries the anchor flag through the cap (generic over the hit type)', () => {
	test('an anchored hit is picked first and keeps `anchored: true`', () => {
		// PRECONDITION of the walk: the pool sorted by score descending, as the caller sorts it
		const ranked = selectRankedHits([
			{ point: point('x.ps1', 0.43), score: FILENAME_ANCHOR_SCORE, anchored: true },
			{ point: point('src/a.ts', 0.6), score: 0.6, anchored: false },
		], 5, (a) => ({ point: a.point, score: a.score, expanded: null, range: null, anchored: a.anchored }), (fp) => fp, (fp) => fp, 2);
		expect(ranked.ranked.map((h) => h.point.payload.filePath)).toEqual(['x.ps1', 'src/a.ts']);
		expect(ranked.ranked[0].anchored).toBe(true);
		expect(ranked.ranked[1].anchored).toBe(false);
	});
});

describe('codebase_search pins the file a query names (#5990)', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		clearSupplementCollectionCache();
		state.originUrl = 'https://github.com/jsboige/roo-extensions.git';
		state.gitFiles = `src/a.ts\0${TARGET}\0`;
		state.alignedQueries = [];
		state.checkIgnoreErr = undefined;
		delete process.env.QDRANT_SEARCH_TIMEOUT_ALIGN;
		delete process.env.QDRANT_SEARCH_TIMEOUT_MS;
		mockEmbeddingCreate.mockResolvedValue({ data: [{ embedding: [0.1, 0.2, 0.3] }] });
		mockQdrant.getCollection.mockImplementation(async (name: string) => {
			if (name === MAIN) return { status: 'green', points_count: 500 };
			if (name === SUPPLEMENT) return { status: 'green', points_count: 40 };
			throw Object.assign(new Error('Not found'), { status: 404 });
		});
		mockQdrant.getCollections.mockResolvedValue({ collections: [] });
		mockQdrant.scroll.mockResolvedValue({ points: [], next_page_offset: null });
		mockListGitAncestors.mockResolvedValue([]);
	});

	test('the measured case: a 0.43 chunk under min_score 0.5 is fetched by name, pinned first, labelled', async () => {
		mockQdrant.query.mockImplementation(async (collection: string, params: any) => {
			if (isAnchoredQuery(params)) {
				return { points: collection === SUPPLEMENT ? [point(TARGET, 0.4318, '# Counter-evidence: prove the fix changes the verdict.', 1, 'q-1')] : [] };
			}
			return { points: collection === MAIN ? [point('src/a.ts', 0.9)] : [point('scripts/other.ps1', 0.6)] };
		});

		const body = parse(await handleCodebaseSearch({ query: 'counter-evidence.ps1', workspace: WORKSPACE } as any, [] as any, undefined));

		expect(body.status).toBe('success');
		expect(body.min_score_used).toBe(0.5);
		expect(body.results[0]).toMatchObject({ file_path: TARGET, index: 'supplement', filename_match: true, score: FILENAME_ANCHOR_SCORE });
		// the rest of the page is untouched: the semantic order stands behind the pin
		expect(body.results.slice(1).map((r: any) => r.file_path)).toEqual(['src/a.ts', 'scripts/other.ps1']);
		expect(body.supplement).toMatchObject({ points: 2, hits: 2 });
		expect(body.filename_anchor).toEqual({
			names: ['counter-evidence.ps1'],
			files: [TARGET],
			fetched: 1,
			pinned: 1,
			pin_applied: true,
		});
		// the anchored fetch went to BOTH corpora, by `filePath` keyword, both spellings,
		// same vector, NO score threshold
		const anchoredCalls = mockQdrant.query.mock.calls.filter((c: any[]) => isAnchoredQuery(c[1]));
		expect(anchoredCalls.map((c: any[]) => c[0])).toEqual([MAIN, SUPPLEMENT]);
		for (const [, params] of anchoredCalls) {
			expect(params.query).toEqual([0.1, 0.2, 0.3]);
			expect(params.score_threshold).toBeUndefined();
			expect(params.limit).toBe(FILENAME_ANCHOR_LOT);
			expect(params.filter.must[0].match.any).toEqual([TARGET, TARGET.replace(/\//g, '\\')]);
		}
		expect(state.alignedQueries).toEqual([MAIN, SUPPLEMENT, MAIN, SUPPLEMENT]);
	});

	test('a path-spelled name pins only that path; a hit already on the page is not fetched twice', async () => {
		const already = point(TARGET, 0.68, 'chunk already ranked', 1, 'q-same');
		mockQdrant.query.mockImplementation(async (collection: string, params: any) => {
			if (isAnchoredQuery(params)) return { points: collection === SUPPLEMENT ? [already, point(TARGET, 0.5, 'second chunk', 40, 'q-2')] : [] };
			return { points: collection === MAIN ? [point('docs/cite.md', 0.8)] : [already] };
		});

		const body = parse(await handleCodebaseSearch({ query: 'what does scripts/scheduling/counter-evidence.ps1 prove', workspace: WORKSPACE } as any, [] as any, undefined));

		expect(body.filename_anchor).toMatchObject({ names: [TARGET], files: [TARGET], fetched: 2, pinned: 2, pin_applied: true });
		const pinned = body.results.filter((r: any) => r.filename_match);
		expect(pinned.map((r: any) => r.file_path)).toEqual([TARGET, TARGET]);
		// deduplicated by point id: the ranked query's copy and the fetch's copy are one chunk
		expect(body.results.filter((r: any) => r.file_path === TARGET)).toHaveLength(2);
		expect(body.results[2].file_path).toBe('docs/cite.md');
	});

	test('the per-file cap still applies to a pinned file: three chunks, a page of 2, two on it', async () => {
		mockQdrant.query.mockImplementation(async (collection: string, params: any) => {
			if (isAnchoredQuery(params)) {
				return { points: [1, 40, 80].map((l) => point(TARGET, 0.4, `chunk ${l}`, l, `q-${l}`)) };
			}
			return { points: [] };
		});
		// limit 2: the cap (2 per file) fills the page, the third chunk is a leftover the
		// backfill has no slot for — a larger page keeps it (that backfill is the existing
		// contract, not the anchor's).
		const body = parse(await handleCodebaseSearch({ query: 'counter-evidence.ps1', workspace: WORKSPACE, limit: 2 } as any, [] as any, undefined));
		expect(body.results).toHaveLength(2);
		expect(body.results.every((r: any) => r.filename_match)).toBe(true);
		expect(body.filename_anchor).toMatchObject({ fetched: 6, pinned: 2 });
	});

	test('a pinned hit takes no malus and is not counted as malussed: a named test file stays at the anchor score', async () => {
		const test = 'scripts/testing/unit/foo.test.ts';
		state.gitFiles = `src/a.ts\0${test}\0`;
		mockQdrant.query.mockImplementation(async (collection: string, params: any) => {
			if (isAnchoredQuery(params)) return { points: collection === MAIN ? [point(test, 0.4, 'describe', 1)] : [] };
			return { points: collection === MAIN ? [point('src/a.ts', 0.9)] : [] };
		});
		const body = parse(await handleCodebaseSearch({ query: 'foo.test.ts', workspace: WORKSPACE } as any, [] as any, undefined));
		expect(body.results[0]).toMatchObject({ file_path: test, filename_match: true, score: FILENAME_ANCHOR_SCORE });
		// no hit was demoted, so the counter is not emitted
		expect(body.test_file_malus_applied).toBeUndefined();
		expect(body.results[1].file_path).toBe('src/a.ts');
	});

	test('a name shared by more than FILENAME_ANCHOR_MAX_FILES files pins nothing and fetches nothing', async () => {
		state.gitFiles = ['a', 'b', 'c', 'd'].map((d) => `${d}/README.md`).join('\0') + '\0src/a.ts\0';
		mockQdrant.query.mockImplementation(async (collection: string) => ({ points: collection === MAIN ? [point('src/a.ts', 0.9)] : [] }));

		const body = parse(await handleCodebaseSearch({ query: 'README.md', workspace: WORKSPACE } as any, [] as any, undefined));

		expect(mockQdrant.query).toHaveBeenCalledTimes(2);
		expect(body.results.map((r: any) => r.file_path)).toEqual(['src/a.ts']);
		expect(body.filename_anchor).toMatchObject({ names: ['readme.md'], pin_applied: false });
		expect(body.filename_anchor.files).toHaveLength(FILENAME_ANCHOR_MAX_FILES + 1);
		expect(body.filename_anchor.reason).toMatch(/4 files carry that name/);
	});

	test('a name no workspace file carries: no fetch, the block says so and points to Grep', async () => {
		state.gitFiles = 'src/a.ts\0';
		mockQdrant.query.mockImplementation(async (collection: string) => ({ points: collection === MAIN ? [point('src/a.ts', 0.9)] : [] }));
		const body = parse(await handleCodebaseSearch({ query: 'no-such-file.ps1', workspace: WORKSPACE } as any, [] as any, undefined));
		expect(mockQdrant.query).toHaveBeenCalledTimes(2);
		expect(body.results.map((r: any) => r.file_path)).toEqual(['src/a.ts']);
		expect(body.filename_anchor).toMatchObject({ names: ['no-such-file.ps1'], files: [], fetched: 0, pinned: 0, pin_applied: false });
		expect(body.filename_anchor.reason).toMatch(/use Grep/);
		// #6075: a bare name is looked for under the roots alone, so the disk says "not checked"
		expect(body.filename_anchor.disk).toEqual([{ path: 'no-such-file.ps1', on_disk: 'not_checked' }]);
	});

	test('a failed anchored fetch leaves the search intact (fail-open)', async () => {
		mockQdrant.query.mockImplementation(async (collection: string, params: any) => {
			if (isAnchoredQuery(params)) throw new Error('connection reset by peer');
			return { points: collection === MAIN ? [point('src/a.ts', 0.9)] : [] };
		});
		const body = parse(await handleCodebaseSearch({ query: 'counter-evidence.ps1', workspace: WORKSPACE } as any, [] as any, undefined));
		expect(body.status).toBe('success');
		expect(body.results.map((r: any) => r.file_path)).toEqual(['src/a.ts']);
		// nothing is pinned: the block must not claim it, and must say the fetch FAILED —
		// "no corpus holds it" would be a conclusion drawn from no measurement
		expect(body.filename_anchor).toMatchObject({ files: [TARGET], fetched: 0, fetch_failures: 2, pinned: 0, pin_applied: false });
		expect(body.filename_anchor.reason).toMatch(/fetch by name failed/);
	});

	test('the file exists but no corpus holds a chunk of it: not pinned, and said apart from a failed fetch', async () => {
		mockQdrant.query.mockImplementation(async (collection: string, params: any) => (
			{ points: !isAnchoredQuery(params) && collection === MAIN ? [point('src/a.ts', 0.9)] : [] }));
		const body = parse(await handleCodebaseSearch({ query: 'counter-evidence.ps1', workspace: WORKSPACE } as any, [] as any, undefined));
		expect(body.filename_anchor).toMatchObject({ files: [TARGET], fetched: 0, pinned: 0, pin_applied: false });
		expect(body.filename_anchor.fetch_failures).toBeUndefined();
		expect(body.filename_anchor.reason).toMatch(/no corpus holds a chunk/);
	});

	test('a named file outside the directory_prefix is dropped like any hit, and the block says so', async () => {
		mockQdrant.query.mockImplementation(async (collection: string, params: any) => {
			if (isAnchoredQuery(params)) return { points: collection === SUPPLEMENT ? [point(TARGET, 0.4, 'chunk', 1, 'q-1')] : [] };
			return { points: collection === MAIN ? [point('src/a.ts', 0.9)] : [] };
		});
		const body = parse(await handleCodebaseSearch({ query: 'counter-evidence.ps1', workspace: WORKSPACE, directory_prefix: 'src' } as any, [] as any, undefined));
		expect(body.results.map((r: any) => r.file_path)).toEqual(['src/a.ts']);
		expect(body.filename_anchor).toMatchObject({ fetched: 1, pinned: 0, pin_applied: false });
		expect(body.filename_anchor.reason).toMatch(/dropped by a filter/);
	});

	test('an empty listing proves nothing: the name is not declared absent', async () => {
		state.gitFiles = '';
		mockQdrant.query.mockImplementation(async (collection: string) => ({ points: collection === MAIN ? [point('src/a.ts', 0.9)] : [] }));
		const body = parse(await handleCodebaseSearch({ query: 'counter-evidence.ps1', workspace: WORKSPACE } as any, [] as any, undefined));
		expect(body.filename_anchor).toMatchObject({ files: [], pinned: 0, pin_applied: false });
		expect(body.filename_anchor.reason).toMatch(/could not be read .* or is empty/);
		expect(body.filename_anchor.reason).not.toMatch(/no workspace file carries/);
	});

	test('a name hundreds of files share does not flood the response: 5 paths and a total', async () => {
		state.gitFiles = Array.from({ length: 400 }, (_, i) => `d${i}/README.md`).join('\0') + '\0';
		mockQdrant.query.mockImplementation(async (collection: string) => ({ points: collection === MAIN ? [point('src/a.ts', 0.9)] : [] }));
		const body = parse(await handleCodebaseSearch({ query: 'README.md', workspace: WORKSPACE } as any, [] as any, undefined));
		expect(body.filename_anchor.files).toHaveLength(FILENAME_ANCHOR_FILES_SHOWN);
		expect(body.filename_anchor.files_total).toBe(400);
		expect(body.filename_anchor.reason).toMatch(/400 files carry that name/);
	});

	test('a query that names no file issues exactly the two queries it always did, and no anchor block', async () => {
		mockQdrant.query.mockImplementation(async (collection: string) => ({ points: collection === MAIN ? [point('src/a.ts', 0.9)] : [] }));
		const body = parse(await handleCodebaseSearch({ query: 'claim discipline', workspace: WORKSPACE } as any, [] as any, undefined));
		expect(mockQdrant.query).toHaveBeenCalledTimes(2);
		expect(body.filename_anchor).toBeUndefined();
		expect(body.results.map((r: any) => r.file_path)).toEqual(['src/a.ts']);
	});

	test('a workspace outside git (population null) names nothing: inert', async () => {
		mockExecFile.mockImplementation((_c: string, _a: string[], _o: unknown, cb: (err: any, stdout?: string) => void) => cb(Object.assign(new Error('not a git repository'), { code: 128 })));
		mockQdrant.query.mockImplementation(async (collection: string) => ({ points: collection === MAIN ? [point('src/a.ts', 0.9)] : [] }));
		const body = parse(await handleCodebaseSearch({ query: 'counter-evidence.ps1', workspace: WORKSPACE } as any, [] as any, undefined));
		expect(mockQdrant.query).toHaveBeenCalledTimes(1); // no remote either: no supplement
		expect(body.filename_anchor).toMatchObject({ files: [], fetched: 0, pin_applied: false });
		expect(body.filename_anchor.reason).toMatch(/listing could not be read/);
	});

	test('a collection served from a git ancestor (#5825): the named file is pinned once its path is made relative to the requested root', async () => {
		const ANCESTOR = '/test/anc';
		mockListGitAncestors.mockResolvedValue([
			{ root: ANCESTOR, relation: 'worktree', pathPrefix: 'sub', via: [`worktree of ${ANCESTOR}`] },
		]);
		const ancestorVariants = new Set(getWorkspaceCollectionVariants(ANCESTOR));
		mockQdrant.getCollection.mockImplementation(async (name: string) => {
			if (ancestorVariants.has(name)) return { status: 'green', points_count: 5000 };
			if (name === SUPPLEMENT) return { status: 'green', points_count: 40 };
			throw Object.assign(new Error('Not found'), { status: 404 });
		});
		// the ancestor's listing and its stored points carry the file under `sub/`
		state.gitFiles = `sub/${TARGET}\0`;
		const stored = `sub/${TARGET}`;
		mockQdrant.query.mockImplementation(async (collection: string, params: any) => {
			if (isAnchoredQuery(params)) {
				return { points: collection === getWorkspaceCollectionName(ANCESTOR) ? [{ score: 0.43, id: 'q-anc', payload: { filePath: stored, codeChunk: '# Counter-evidence', startLine: 1, endLine: 19 } }] : [] };
			}
			return { points: collection === getWorkspaceCollectionName(ANCESTOR) ? [{ score: 0.8, id: 'q-other', payload: { filePath: 'sub/src/a.ts', codeChunk: 'a', startLine: 1, endLine: 2 } }] : [] };
		});

		const body = parse(await handleCodebaseSearch({ query: 'what does scripts/scheduling/counter-evidence.ps1 prove', workspace: WORKSPACE } as any, [] as any, undefined));

		expect(body.collection_resolved_by).toBe('git-ancestor');
		// the stored path (`sub/...`) was fetched by the ancestor-relative listing…
		const anchoredCall = mockQdrant.query.mock.calls.find((c: any[]) => isAnchoredQuery(c[1]));
		expect(anchoredCall[1].filter.must[0].match.any).toContain(stored);
		// …and the hit is pinned under the path RELATIVE TO THE REQUESTED ROOT
		expect(body.results[0]).toMatchObject({ file_path: TARGET, filename_match: true, score: FILENAME_ANCHOR_SCORE });
		expect(body.filename_anchor).toMatchObject({ files: [stored], fetched: 1, pinned: 1, pin_applied: true });
		expect(body.results.map((r: any) => [r.file_path, r.score, r.index ?? 'ws'])).toEqual([
			[TARGET, FILENAME_ANCHOR_SCORE, 'ws'],
			['src/a.ts', 0.8, 'ws'],
		]);
	});

	test('served from an ancestor, the SUPPLEMENT is keyed on the requested remote: the file is asked in both spellings and pinned', async () => {
		// the submodule case: the superproject lists `sub/scripts/…`, while the submodule's own
		// `sup-` collection stores `scripts/…` — asked only for the first, it returned nothing
		const ANCESTOR = '/test/anc-sup';
		mockListGitAncestors.mockResolvedValue([
			{ root: ANCESTOR, relation: 'submodule', pathPrefix: 'sub', via: [`submodule of ${ANCESTOR}`] },
		]);
		const ancestorVariants = new Set(getWorkspaceCollectionVariants(ANCESTOR));
		mockQdrant.getCollection.mockImplementation(async (name: string) => {
			if (ancestorVariants.has(name)) return { status: 'green', points_count: 5000 };
			if (name === SUPPLEMENT) return { status: 'green', points_count: 40 };
			throw Object.assign(new Error('Not found'), { status: 404 });
		});
		state.gitFiles = `sub/src/a.ts\0sub/${TARGET}\0`;
		// the double answers like Qdrant: a keyword match on the STORED path, nothing else
		mockQdrant.query.mockImplementation(async (collection: string, params: any) => {
			if (isAnchoredQuery(params)) {
				const asked: string[] = params.filter.must[0].match.any;
				return { points: collection === SUPPLEMENT && asked.includes(TARGET) ? [point(TARGET, 0.43, '# Counter-evidence', 1, 'q-sup')] : [] };
			}
			return { points: collection === SUPPLEMENT ? [] : [{ score: 0.8, id: 'q-other', payload: { filePath: 'sub/src/a.ts', codeChunk: 'a', startLine: 1, endLine: 2 } }] };
		});

		// spelled with the superproject's path: the stored path is SHORTER than the name
		for (const query of ['counter-evidence.ps1', `what does sub/${TARGET} prove`]) {
			const body = parse(await handleCodebaseSearch({ query, workspace: WORKSPACE } as any, [] as any, undefined));
			expect(body.results[0], query).toMatchObject({ file_path: TARGET, filename_match: true, index: 'supplement' });
			expect(body.filename_anchor, query).toMatchObject({ files: [`sub/${TARGET}`], fetched: 1, pinned: 1, pin_applied: true });
		}
		// the main corpus is asked for the served spelling only
		const mainAsked = mockQdrant.query.mock.calls.find((c: any[]) => isAnchoredQuery(c[1]) && c[0] !== SUPPLEMENT)![1].filter.must[0].match.any;
		expect(mainAsked).not.toContain(TARGET);
	});

	// ─── #6075: the name with a wildcard, and the file the disk holds but git does not list ───
	//
	// Measured on po-2024 (the replay of #5564, 01/01): five calls ended on a miss that
	// read like a success. Call #6 named `DL-08-Representations-Contrastives-CSharp*.ipynb`
	// — a name with a wildcard, which the reader did not take for a file name. Calls #18 to
	// #20 named `.tmp/cycle-20261227-1356/34937_table_lot5.md`, a file that IS on the disk
	// and that git ignores: the answer said "no workspace file carries that name", and the
	// caller read the page as a search that had nothing to do with the file.

	test('#6075: a name written with a wildcard is a name, and pins the file it stands for', async () => {
		const notebook = 'coursia/DL-08-Representations-Contrastives-CSharp-Fr.ipynb';
		state.gitFiles = `src/a.ts\0${notebook}\0`;
		mockQdrant.query.mockImplementation(async (collection: string, params: any) => {
			if (isAnchoredQuery(params)) return { points: collection === MAIN ? [point(notebook, 0.4, 'notebook cell', 1, 'q-nb')] : [] };
			return { points: collection === MAIN ? [point('src/a.ts', 0.9)] : [] };
		});

		const body = parse(await handleCodebaseSearch({ query: 'DL-08-Representations-Contrastives-CSharp*.ipynb', workspace: WORKSPACE } as any, [] as any, undefined));

		expect(body.filename_anchor).toMatchObject({
			names: ['dl-08-representations-contrastives-csharp*.ipynb'],
			files: [notebook],
			fetched: 1,
			pinned: 1,
			pin_applied: true,
		});
		expect(body.results[0]).toMatchObject({ file_path: notebook, filename_match: true, score: FILENAME_ANCHOR_SCORE });
	});

	test('#6075: the same wildcard on a seat where the file does not exist says so, and names nothing', async () => {
		state.gitFiles = 'src/a.ts\0docs/README.md\0';
		mockQdrant.query.mockImplementation(async (collection: string) => ({ points: collection === MAIN ? [point('src/a.ts', 0.9)] : [] }));

		const body = parse(await handleCodebaseSearch({ query: 'DL-08-Representations-Contrastives-CSharp*.ipynb', workspace: WORKSPACE } as any, [] as any, undefined));

		expect(body.filename_anchor).toMatchObject({ files: [], fetched: 0, pinned: 0, pin_applied: false });
		// a wildcard is not stat'ed: nothing was looked at, and the answer says so
		expect(body.filename_anchor.disk).toEqual([{ path: 'dl-08-representations-contrastives-csharp*.ipynb', on_disk: 'not_checked' }]);
		expect(body.filename_anchor.reason).toMatch(/no workspace file carries that name/);
	});

	test('#6075: a file on disk that git ignores is told apart from a name no file carries', async () => {
		const ignored = '.tmp/cycle-20261227-1356/34937_table_lot5.md';
		state.gitFiles = 'src/a.ts\0';
		state.checkIgnoreErr = null; // `git check-ignore` exits 0: the path IS ignored
		const stat = vi.mocked(fs.statSync);
		const original = stat.getMockImplementation();
		stat.mockImplementation(((p: any) => {
			if (String(p).endsWith('34937_table_lot5.md')) return { isFile: () => true } as fs.Stats;
			throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
		}) as any);
		mockQdrant.query.mockImplementation(async (collection: string) => ({ points: collection === MAIN ? [point('src/a.ts', 0.9)] : [] }));
		try {
			const body = parse(await handleCodebaseSearch({ query: ignored, workspace: WORKSPACE } as any, [] as any, undefined));

			expect(body.filename_anchor).toMatchObject({ names: [ignored], files: [], fetched: 0, pinned: 0, pin_applied: false });
			expect(body.filename_anchor.disk).toEqual([{ path: ignored, on_disk: true, git_ignored: true }]);
			expect(body.filename_anchor.reason).toMatch(/exists on disk but git ignores it/);
			// the old sentence would have sent the caller to Grep for a file that is there
			expect(body.filename_anchor.reason).not.toMatch(/no workspace file carries/);
			// the one git call the probe costs, under the requested root
			const probe = mockExecFile.mock.calls.find((c: any[]) => c[1].includes('check-ignore'));
			expect(probe?.[1]).toEqual(['-C', WORKSPACE, 'check-ignore', '-q', '--', ignored]);
		} finally {
			stat.mockImplementation(original as any);
		}
	});

	test('#6075: a file on disk that git does NOT ignore is said apart from an ignored one', async () => {
		const present = 'docs/huberman.csv';
		state.gitFiles = 'src/a.ts\0';
		state.checkIgnoreErr = Object.assign(new Error('exit 1'), { code: 1 }); // git: not ignored
		const stat = vi.mocked(fs.statSync);
		const original = stat.getMockImplementation();
		stat.mockImplementation(((p: any) => {
			if (String(p).endsWith('huberman.csv')) return { isFile: () => true } as fs.Stats;
			throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
		}) as any);
		mockQdrant.query.mockImplementation(async (collection: string) => ({ points: collection === MAIN ? [point('src/a.ts', 0.9)] : [] }));
		try {
			const body = parse(await handleCodebaseSearch({ query: present, workspace: WORKSPACE } as any, [] as any, undefined));
			expect(body.filename_anchor.disk).toEqual([{ path: present, on_disk: true, git_ignored: false }]);
			expect(body.filename_anchor.reason).toMatch(/git does not ignore it/);
		} finally {
			stat.mockImplementation(original as any);
		}
	});

	test('#6075: git not answering is not "not ignored" — the block says the disk answered, git did not', async () => {
		const present = '.tmp/x.md';
		state.gitFiles = 'src/a.ts\0';
		state.checkIgnoreErr = undefined; // git does not answer (not a repository)
		const stat = vi.mocked(fs.statSync);
		const original = stat.getMockImplementation();
		stat.mockImplementation(((p: any) => {
			if (String(p).endsWith('x.md')) return { isFile: () => true } as fs.Stats;
			throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
		}) as any);
		mockQdrant.query.mockImplementation(async (collection: string) => ({ points: collection === MAIN ? [point('src/a.ts', 0.9)] : [] }));
		try {
			const body = parse(await handleCodebaseSearch({ query: present, workspace: WORKSPACE } as any, [] as any, undefined));
			expect(body.filename_anchor.disk).toEqual([{ path: present, on_disk: true }]);
			expect(body.filename_anchor.reason).toMatch(/git did not say whether it ignores it/);
		} finally {
			stat.mockImplementation(original as any);
		}
	});

	test('#6075: a spelled path that is nowhere says so — absent from the disk AND from the listing', async () => {
		const absent = 'scripts/scheduling/no-such-file.ps1';
		state.gitFiles = 'src/a.ts\0';
		mockQdrant.query.mockImplementation(async (collection: string) => ({ points: collection === MAIN ? [point('src/a.ts', 0.9)] : [] }));

		const body = parse(await handleCodebaseSearch({ query: absent, workspace: WORKSPACE } as any, [] as any, undefined));

		expect(body.filename_anchor.disk).toEqual([{ path: absent, on_disk: false }]);
		expect(body.filename_anchor.reason).toMatch(/no file of that path exists on disk, and no workspace file carries that name/);
		// nothing on disk to ask git about
		expect(mockExecFile.mock.calls.some((c: any[]) => c[1].includes('check-ignore'))).toBe(false);
	});
});
