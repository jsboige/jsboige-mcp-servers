/**
 * #6080: a query that names a file WITHOUT its extension, or a rare identifier, finds it.
 *
 * Census of one seat, 02/12 to 01/01, 355 real searches: a file named by its stem was on
 * the page 3 times out of 13, an identifier held by 1 to 5 tracked files 12 out of 22.
 *
 * What is pinned here:
 *  - which tokens are stems and identifiers, and which are plain words;
 *  - one chunk per name, its declaration first, labelled `name_match`, at most half the page;
 *  - a common name pins nothing; a name git finds nowhere is said to be nowhere; a lookup
 *    that failed is said to be unmeasured, never absent;
 *  - a query that names nothing starts no process, sends no extra query, gets no block.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';

const { mockQdrant, mockEmbeddingCreate, mockExecFile, mockListGitAncestors, state } = vi.hoisted(() => {
	const state = {
		originUrl: 'https://github.com/jsboige/roo-extensions.git' as string | null,
		gitFiles: null as string | null,
		/** word -> the files `git grep` prints for it; absent word -> exit 1; Error -> that failure */
		held: {} as Record<string, string[] | Error>,
		greps: [] as string[],
		alignedQueries: [] as string[],
	};
	const mockListGitAncestors = vi.fn();
	const mockExecFile = vi.fn((_cmd: string, args: string[], _opts: unknown, cb: (err: any, stdout?: string) => void) => {
		if (args.includes('config') && state.originUrl !== null) {
			cb(null, `${state.originUrl}\n`);
			return;
		}
		if (args.includes('grep')) {
			// the submodule is not populated in this double: only the root is read
			const word = args[args.length - 1];
			state.greps.push(word);
			const held = state.held[word];
			if (held instanceof Error) cb(held);
			else if (held === undefined || args[1] !== '/test/ws') cb(Object.assign(new Error('no match'), { code: 1 }));
			else cb(null, held.map((f) => `${f}\0`).join(''));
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

import { handleCodebaseSearch, getWorkspaceCollectionName } from '../search-codebase.tool.js';
import {
	definitionRank,
	filesWithStem,
	identifiersOf,
	NAME_ANCHOR_LOT,
	NAME_ANCHOR_MAX_WORDS,
	NAME_ANCHOR_SCORE,
	pickNamedChunk,
	stemsOf,
} from '../name-anchors.js';
import { supplementCollectionName, clearSupplementCollectionCache } from '../../../services/code-index/supplement-index.js';

const WORKSPACE = '/test/ws';
const SUPPLEMENT = supplementCollectionName('https://github.com/jsboige/roo-extensions.git')!;
const MAIN = getWorkspaceCollectionName(WORKSPACE);

const point = (filePath: string, score: number, codeChunk = 'some code', startLine = 1) => (
	{ id: `${filePath}-${startLine}`, score, payload: { filePath, codeChunk, startLine, endLine: startLine + 2 } });
const search = async (args: Record<string, unknown>) => JSON.parse(
	(await handleCodebaseSearch({ workspace: WORKSPACE, ...args } as any, [] as any, undefined) as any).content[0].text);

describe('which tokens are names', () => {
	test('stems: compound or camel-case, whole token, without extension', () => {
		expect(stemsOf('merge_ready scheduled task, `index-vibesync` and XmlExporterService.')).toEqual(['merge_ready', 'index-vibesync', 'XmlExporterService']);
		// a plain word, a date, a full file name, a path, a URL
		expect(stemsOf('dashboard 2026-12-30 x-y.ps1 scripts/ci/run_guarded https://x.io/a_b')).toEqual([]);
	});

	test('identifiers: snake or camel-case, six characters at least, also inside a call', () => {
		expect(identifiersOf('how does handler.processData() use NO_TS_DAY, _surname_form and strip_quote_tail?'))
			.toEqual(['processData', 'NO_TS_DAY', '_surname_form', 'strip_quote_tail']);
		// kebab-case is not an identifier; a full file name is left to #5990; `a_b` is too short
		expect(identifiersOf('index-vibesync start_meta_audit.ps1 a_b claim discipline')).toEqual([]);
		expect(identifiersOf(Array.from({ length: 9 }, (_, i) => `name_no_${i}`).join(' '))).toHaveLength(NAME_ANCHOR_MAX_WORDS);
	});

	test('a compound stem ignores case, a camel-case one does not; data files never answer', () => {
		const files = ['scripts/Merge_Ready.py', 'data/merge_ready.json', 'src/RooSync.ts', 'src/roosync.ts'];
		expect(filesWithStem(files, 'merge_ready')).toEqual(['scripts/Merge_Ready.py']);
		expect(filesWithStem(files, 'RooSync')).toEqual(['src/RooSync.ts']);
	});
});

describe('which chunk answers an identifier', () => {
	test('declared, assigned, mentioned, or only a longer word', () => {
		for (const chunk of ['def strip_quote_tail(x):', 'export async function strip_quote_tail(', '  const strip_quote_tail = 1', 'public class strip_quote_tail {',
			'\tasync strip_quote_tail(', '    private static async Task<List<int>> strip_quote_tail(int x)', 'public get strip_quote_tail()']) {
			expect(definitionRank(chunk, 'strip_quote_tail'), chunk).toBe(2);
		}
		expect(definitionRank('x = 1\nNO_TS_DAY: str = "0000"', 'NO_TS_DAY')).toBe(1);
		expect(definitionRank('$NoTsDay = 1', 'NoTsDay')).toBe(1);
		expect(definitionRank('return strip_quote_tail(x)', 'strip_quote_tail')).toBe(0);
		expect(definitionRank('\tawait strip_quote_tail(x);', 'strip_quote_tail')).toBe(0);
		expect(definitionRank('if (NO_TS_DAY == day)', 'NO_TS_DAY')).toBe(0);
		expect(definitionRank('def strip_quote_tails(x):', 'strip_quote_tail')).toBe(-1);
	});

	test('outside the tests first, then the declaration, then the closest', () => {
		const at = (codeChunk: string, score: number, filePath = 'src/a.py') => ({ point: { score, payload: { filePath, codeChunk } } });
		const isTest = (file: string) => file.startsWith('tests/');
		const [use, def, far] = [at('strip_quote_tail(x)', 0.9), at('def strip_quote_tail(x):', 0.2), at('strip_quote_tail(y)', 0.5)];
		expect(pickNamedChunk([use, def, far], 'strip_quote_tail', isTest)).toBe(def);
		expect(pickNamedChunk([far, use], 'strip_quote_tail', isTest)).toBe(use);
		expect(pickNamedChunk([at('nothing', 0.9)], 'strip_quote_tail', isTest)).toBeNull();
		expect(pickNamedChunk([at('a', 0.1), use], null, isTest)).toBe(use);
		const double = at('def strip_quote_tail(x):', 0.95, 'tests/test_a.py');
		expect(pickNamedChunk([double, far], 'strip_quote_tail', isTest)).toBe(far);
		expect(pickNamedChunk([double], 'strip_quote_tail', isTest)).toBe(double);
	});
});

describe('codebase_search pins what a query names without an extension', () => {
	const TAIL = 'src/plugins/fallacy_workflow.py';
	const READY = 'scripts/coordination/merge_ready.py';
	/** the points each corpus holds, answered like Qdrant: keyword on filePath, substring on codeChunk */
	let corpus: Record<string, any[]>;
	const isNamedFetch = (params: any): boolean => params?.filter?.must?.[0]?.key === 'filePath' && params?.score_threshold === undefined;
	const namedCalls = () => mockQdrant.query.mock.calls.filter((c: any[]) => isNamedFetch(c[1]));

	beforeEach(() => {
		vi.clearAllMocks();
		clearSupplementCollectionCache();
		state.gitFiles = ['src/a.ts', TAIL, READY].join('\0') + '\0';
		state.held = {};
		state.greps = [];
		corpus = { [MAIN]: [], [SUPPLEMENT]: [] };
		mockEmbeddingCreate.mockResolvedValue({ data: [{ embedding: [0.1, 0.2, 0.3] }] });
		mockQdrant.getCollection.mockImplementation(async (name: string) => {
			if (name === MAIN || name === SUPPLEMENT) return { status: 'green', points_count: 500 };
			throw Object.assign(new Error('Not found'), { status: 404 });
		});
		mockQdrant.getCollections.mockResolvedValue({ collections: [] });
		mockQdrant.scroll.mockResolvedValue({ points: [], next_page_offset: null });
		mockListGitAncestors.mockResolvedValue([]);
		mockQdrant.query.mockImplementation(async (collection: string, params: any) => {
			if (!isNamedFetch(params)) return { points: collection === MAIN ? [point('src/a.ts', 0.9), point('src/b.ts', 0.8)] : [] };
			const [path, text] = params.filter.must;
			return { points: corpus[collection]
				.filter((p) => path.match.any.includes(p.payload.filePath) && (!text || p.payload.codeChunk.includes(text.match.text)))
				.slice(0, params.limit) };
		});
	});

	test('the measured case: the function of that name, under min_score, comes first and says why', async () => {
		state.held = { strip_quote_tail: [TAIL, 'tests/test_tail.py'] };
		corpus[MAIN] = [point('tests\\test_tail.py', 0.48, 'assert strip_quote_tail(x)'), point('src\\plugins\\fallacy_workflow.py', 0.31, 'def strip_quote_tail(x):', 40)];
		const body = await search({ query: 'strip_quote_tail removes writer evidence' });
		expect(body.results.map((r: any) => [r.file_path, r.score, r.name_match])).toEqual([
			['src\\plugins\\fallacy_workflow.py', NAME_ANCHOR_SCORE, ['strip_quote_tail']],
			['src/a.ts', 0.9, undefined],
			['src/b.ts', 0.8, undefined],
		]);
		expect(body.results[0].filename_match).toBeUndefined();
		expect(body.name_anchor).toEqual({ names: [{ name: 'strip_quote_tail', kind: 'identifier', files: [TAIL, 'tests/test_tail.py'], pinned: true }] });
		// both corpora, both separators, inside those files only, no score threshold
		expect(namedCalls().map((c: any[]) => [c[0], c[1].limit])).toEqual([[MAIN, NAME_ANCHOR_LOT], [SUPPLEMENT, NAME_ANCHOR_LOT]]);
		expect(namedCalls()[0][1].filter.must).toEqual([
			{ key: 'filePath', match: { any: [TAIL, TAIL.replace(/\//g, '\\'), 'tests/test_tail.py', 'tests\\test_tail.py'] } },
			{ key: 'codeChunk', match: { text: 'strip_quote_tail' } },
		]);
	});

	test('a file named by its stem, found in the supplement corpus; the same token is not pinned twice', async () => {
		state.held = { merge_ready: [READY, 'docs/x.md'] };
		corpus[SUPPLEMENT] = [point(READY, 0.3, 'import sys')];
		const body = await search({ query: 'merge_ready lock exit code' });
		expect(body.results[0]).toMatchObject({ file_path: READY, name_match: ['merge_ready'], index: 'supplement' });
		expect(body.name_anchor).toEqual({ names: [{ name: 'merge_ready', kind: 'file', files: [READY], pinned: true }] });
		expect(body.results.filter((r: any) => r.name_match)).toHaveLength(1);
	});

	test('names hold half the page at most; the one left out is said', async () => {
		const names = ['first_name', 'second_name', 'third_name'];
		state.held = Object.fromEntries(names.map((n) => [n, [`src/${n}_x.py`]]));
		corpus[MAIN] = names.map((n) => point(`src/${n}_x.py`, 0.3, `def ${n}():`));
		const body = await search({ query: names.join(' '), limit: 4 });
		expect(body.results.map((r: any) => r.name_match)).toEqual([['first_name'], ['second_name'], undefined, undefined]);
		expect(body.name_anchor.names.map((n: any) => n.pinned)).toEqual([true, true, false]);
		expect(body.name_anchor.names[2].reason).toMatch(/half the page/);
	});

	test('two names answered by one chunk: one hit, both names, one share of the page', async () => {
		state.held = { outer_name: [TAIL], inner_name: [TAIL], other_name: [READY] };
		corpus[MAIN] = [point(TAIL, 0.3, 'def outer_name():\n\tinner_name = 1'), point(READY, 0.3, 'other_name = 2')];
		const body = await search({ query: 'outer_name inner_name other_name', limit: 4 });
		expect(body.results.map((r: any) => r.name_match)).toEqual([['outer_name', 'inner_name'], ['other_name'], undefined, undefined]);
		expect(body.name_anchor.names.map((n: any) => n.pinned)).toEqual([true, true, true]);
	});

	test('the test that declares a double does not answer for the source that holds the name', async () => {
		state.held = { strip_quote_tail: [TAIL, 'tests/test_tail.py'] };
		corpus[MAIN] = [point('tests/test_tail.py', 0.6, 'def strip_quote_tail(x):'), point(TAIL, 0.3, 'x = strip_quote_tail(y)')];
		const body = await search({ query: 'strip_quote_tail' });
		expect(body.results[0]).toMatchObject({ file_path: TAIL, name_match: ['strip_quote_tail'] });
	});

	test('a name too common pins nothing and is not reported; a data file does not count', async () => {
		state.held = {
			common_name: Array.from({ length: 6 }, (_, i) => `src/f${i}.py`),
			rare_name: [TAIL, ...Array.from({ length: 9 }, (_, i) => `data/f${i}.json`)],
		};
		corpus[MAIN] = [point(TAIL, 0.3, 'rare_name')];
		const body = await search({ query: 'common_name rare_name' });
		expect(body.name_anchor.names.map((n: any) => n.name)).toEqual(['rare_name']);
		expect(body.results.filter((r: any) => r.name_match)).toHaveLength(1);
	});

	test('held by no tracked file, and not measured: two different answers', async () => {
		state.held = { slow_lookup: Object.assign(new Error('timeout'), { killed: true, code: null }) };
		const body = await search({ query: 'imagined_name slow_lookup' });
		expect(body.name_anchor).toEqual({ in_no_tracked_file: ['imagined_name'], not_measured: ['slow_lookup'] });
		expect(body.results.map((r: any) => r.file_path)).toEqual(['src/a.ts', 'src/b.ts']);
		expect(namedCalls()).toEqual([]);
	});

	test('the file listing came back empty: a stem is not measured, an identifier git finds still pins', async () => {
		state.gitFiles = '';
		state.held = { strip_quote_tail: [TAIL] };
		corpus[MAIN] = [point(TAIL, 0.3, 'def strip_quote_tail(text):')];
		const body = await search({ query: 'merge-ready unknown_name strip_quote_tail' });
		expect(body.name_anchor).toMatchObject({
			names: [{ name: 'strip_quote_tail', pinned: true }],
			not_measured: ['merge-ready', 'unknown_name'],
		});
		expect(body.name_anchor.in_no_tracked_file).toBeUndefined();
	});

	test('a corpus without the file, and a failed fetch: not pinned, each with its own reason', async () => {
		state.held = { strip_quote_tail: [TAIL] };
		let body = await search({ query: 'strip_quote_tail' });
		expect(body.name_anchor.names[0]).toMatchObject({ pinned: false });
		expect(body.name_anchor.names[0].reason).toMatch(/no corpus holds a chunk/);
		const answer = mockQdrant.query.getMockImplementation()!;
		mockQdrant.query.mockImplementation(async (collection: string, params: any) => {
			if (isNamedFetch(params)) throw new Error('bad request');
			return answer(collection, params);
		});
		body = await search({ query: 'strip_quote_tail' });
		expect(body.status).toBe('success');
		expect(body.results).toHaveLength(2);
		expect(body.name_anchor.names[0].reason).toMatch(/the fetch failed/);
	});

	test('directory_prefix: rarity is counted under it, and a name that lives elsewhere says where', async () => {
		state.held = {
			shared_name: ['src/plugins/fallacy_workflow.py', ...Array.from({ length: 7 }, (_, i) => `docs/d${i}.md`)],
			other_name: [READY],
		};
		corpus[MAIN] = [point(TAIL, 0.3, 'shared_name')];
		const body = await search({ query: 'shared_name other_name', directory_prefix: 'src' });
		expect(body.results[0]).toMatchObject({ file_path: TAIL, name_match: ['shared_name'] });
		expect(body.name_anchor.names[1]).toEqual({ name: 'other_name', kind: 'identifier', files: [READY], pinned: false, reason: 'outside directory_prefix' });
	});

	test('a file named in full keeps its own pin, first', async () => {
		state.held = { strip_quote_tail: [TAIL] };
		corpus[MAIN] = [point(TAIL, 0.3, 'def strip_quote_tail(x):'), point(READY, 0.2, 'x')];
		const body = await search({ query: 'strip_quote_tail in merge_ready.py' });
		expect(body.results.slice(0, 2).map((r: any) => [r.file_path, r.filename_match, r.name_match])).toEqual([
			[READY, true, undefined],
			[TAIL, undefined, ['strip_quote_tail']],
		]);
	});

	test('an identifier inside the file named in full: the file pin keeps its score, both labels are there', async () => {
		state.held = { strip_quote_tail: [READY] };
		corpus[MAIN] = [point(READY, 0.3, 'def strip_quote_tail(x):')];
		const body = await search({ query: 'strip_quote_tail in merge_ready.py' });
		expect(body.results[0]).toMatchObject({ file_path: READY, score: 1, filename_match: true, name_match: ['strip_quote_tail'] });
		expect(body.name_anchor.names[0].pinned).toBe(true);
	});

	test('a query that names nothing: no git grep, the two usual queries, no block', async () => {
		const body = await search({ query: 'claim discipline' });
		expect(state.greps).toEqual([]);
		expect(mockQdrant.query).toHaveBeenCalledTimes(2);
		expect(body.name_anchor).toBeUndefined();
	});
});
