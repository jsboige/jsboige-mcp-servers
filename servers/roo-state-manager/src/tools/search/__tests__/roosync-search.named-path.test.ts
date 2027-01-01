/**
 * #6075: a search whose query NAMES a file says what the index holds.
 *
 * Measured on po-2024 (the replay of #5564, 27/12): three `roosync_search` calls about
 * `.tmp/cycle-20261227-1356/34937_table_lot5.md` returned 26, 10 and 15 plausible
 * passages and a success, without a word on the file. The index holds conversations; a
 * `.tmp/` file is in none. The caller read each page as a miss of the search.
 *
 * What is pinned here:
 *  - the three calls carry ONE structured field, `named_path`, ahead of the passages;
 *  - the page does not change: its text keeps every byte it had, around the field;
 *  - a query that names no file carries nothing;
 *  - `on_disk` is `false` only for a path that is nowhere under a workspace that is a
 *    local folder; anything else is "not_checked" — never a guess.
 */
import { describe, test, expect, vi, beforeEach, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// Hoisted mocks for ESM compatibility — the same two as roosync-search.test.ts
const { mockSemanticHandler, mockFallbackHandler } = vi.hoisted(() => ({
	mockSemanticHandler: vi.fn(),
	mockFallbackHandler: vi.fn()
}));

vi.mock('../search-semantic.tool.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../search-semantic.tool.js')>();
	return {
		...actual,
		searchTasksByContentTool: {
			handler: mockSemanticHandler
		},
	};
});

vi.mock('../search-fallback.tool.js', () => ({
	handleSearchTasksSemanticFallback: mockFallbackHandler,
	SearchFallbackArgs: {}
}));

import { handleRooSyncSearch, RooSyncSearchArgs } from '../roosync-search.tool.js';
import type { StoredConversation } from '../../../services/unified-store/types.js';

// The file of the issue: on the disk, inside a folder git ignores.
const TARGET = '.tmp/cycle-20261227-1356/34937_table_lot5.md';
const NOTE = 'this index holds conversations, not files: read the file directly; the passages below only mention it';
const NOTE_NOT_CHECKED = `${NOTE} (the disk was not looked at: on_disk is tested only under a workspace that is a local folder, for a name that spells its path)`;
const NOTE_ABSENT = 'this index holds conversations, not files, and no file of that path exists on disk under the workspace of the call: the passages below only mention it (a past state, another machine, or a misspelled path)';

// A real folder: the disk answers for real, no double stands between the field and a stat.
const WORKSPACE = mkdtempSync(join(tmpdir(), 'rs-named-path-'));
mkdirSync(join(WORKSPACE, '.tmp', 'cycle-20261227-1356'), { recursive: true });
writeFileSync(join(WORKSPACE, TARGET), 'lot 5\n');
writeFileSync(join(WORKSPACE, 'counter-evidence.ps1'), '# a file at the root of the workspace\n');
afterAll(() => rmSync(WORKSPACE, { recursive: true, force: true }));

// The page the two handlers answer: passages that MENTION the file, none of them the file.
const PAGE = {
	status: 'success',
	results: [
		{ task_id: 't1', score: 0.81, text: `the table of the nine lots was written to ${TARGET}` },
		{ task_id: 't2', score: 0.77, text: 'The list of the nine is NOT on my machine' },
	],
	results_count: 2,
};
const PAGE_TEXT = JSON.stringify(PAGE);

/**
 * Calls #18 to #20 of the issue, as po-2024 replayed them: the same target, twice at
 * 22:08 and once at 22:10, pages of 26, 10 and 15 passages. Their original parameters
 * were asked of po-2024 on 01/01; until they arrive, the three lines below carry the
 * target and the sizes the replay measured.
 */
const CALLS: RooSyncSearchArgs[] = [
	{ action: 'semantic', search_query: `the table of the nine lots ${TARGET}`, workspace: WORKSPACE, max_results: 30 },
	{ action: 'semantic', search_query: `${TARGET}`, workspace: WORKSPACE, max_results: 10 },
	{ action: 'semantic', search_query: `what does ${TARGET} hold`, workspace: WORKSPACE, max_results: 15 },
];

function run(args: RooSyncSearchArgs) {
	return handleRooSyncSearch(args, new Map<string, StoredConversation>(), vi.fn(async () => true), mockFallbackHandler);
}

/** The page and the field, read apart: the field is cut out of the text, the rest must be the page byte for byte. */
function split(text: string): { field: any; page: string } {
	const parsed = JSON.parse(text);
	expect(Object.keys(parsed)[0]).toBe('named_path');
	const { named_path, ...rest } = parsed;
	expect(Object.keys(rest)).toEqual(Object.keys(PAGE));
	return { field: named_path, page: JSON.stringify(rest) };
}

describe('roosync_search — the file the query names (#6075)', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockSemanticHandler.mockResolvedValue({ content: [{ type: 'text', text: PAGE_TEXT }] });
		mockFallbackHandler.mockResolvedValue({ content: [{ type: 'text', text: PAGE_TEXT }] });
	});

	test('the three calls of the issue carry the field, ahead of the passages, and the page does not change', async () => {
		for (const call of CALLS) {
			const result = await run(call);
			expect(result.isError, call.search_query).toBeFalsy();
			expect(result.content, call.search_query).toHaveLength(1);
			const { field, page } = split((result.content[0] as any).text);
			expect(field, call.search_query).toEqual({ path: TARGET, on_disk: true, note: NOTE });
			// the page keeps every byte it had: the same passages, the same order, the same text
			expect(page, call.search_query).toBe(PAGE_TEXT);
		}
		// the handlers were asked exactly what the calls said: the field costs them nothing
		expect(mockSemanticHandler).toHaveBeenCalledTimes(3);
		expect(mockSemanticHandler.mock.calls[2][0]).toMatchObject({ search_query: CALLS[2].search_query, workspace: WORKSPACE, max_results: 15 });
	});

	test('the text action carries the field too', async () => {
		const result = await run({ action: 'text', search_query: `${TARGET} lots`, workspace: WORKSPACE });
		expect(split((result.content[0] as any).text).field).toEqual({ path: TARGET, on_disk: true, note: NOTE });
	});

	test('a pretty page gets a pretty field, and keeps its own text around it', async () => {
		const pretty = JSON.stringify(PAGE, null, 2);
		mockSemanticHandler.mockResolvedValue({ content: [{ type: 'text', text: pretty }] });
		const text = (await run(CALLS[1])).content[0] as any;
		// from its first key on, the page is byte for byte what the handler answered
		const firstKey = pretty.indexOf('"status"');
		expect(text.text.slice(text.text.indexOf('"status"'))).toBe(pretty.slice(firstKey));
		expect(text.text.slice(0, text.text.indexOf('"status"'))).toBe(`{\n  "named_path": ${JSON.stringify({ path: TARGET, on_disk: true, note: NOTE }, null, 2).replace(/\n/g, '\n  ')},\n  `);
		expect(JSON.parse(text.text)).toEqual({ named_path: { path: TARGET, on_disk: true, note: NOTE }, ...PAGE });
	});

	test('an empty page gets the field as its only key: no comma is left behind', async () => {
		const field = { path: TARGET, on_disk: true, note: NOTE };
		const pages: [string, string][] = [
			['{}', `{"named_path": ${JSON.stringify(field)}}`],
			['{ }', `{"named_path": ${JSON.stringify(field)} }`],
			['{\n}', `{\n  "named_path": ${JSON.stringify(field, null, 2).replace(/\n/g, '\n  ')}\n}`],
		];
		for (const [page, expected] of pages) {
			const answer = { content: [{ type: 'text' as const, text: page }] };
			mockSemanticHandler.mockResolvedValue(answer);
			mockFallbackHandler.mockResolvedValue(answer);
			for (const action of ['semantic', 'text'] as const) {
				const result = await run({ action, search_query: TARGET, workspace: WORKSPACE } as RooSyncSearchArgs);
				expect((result.content[0] as any).text, JSON.stringify(page)).toBe(expected);
			}
		}
	});

	test('a query that names no file carries nothing', async () => {
		for (const search_query of ['the table of the nine lots', 'compare 0.5 and 3.92, e.g. v1.2', 'the counter evidence of the scheduling']) {
			const result = await run({ action: 'semantic', search_query, workspace: WORKSPACE });
			expect((result.content[0] as any).text, search_query).toBe(PAGE_TEXT);
		}
	});

	test('on_disk is "not_checked" when the workspace of the call is not a local folder', async () => {
		for (const workspace of [undefined, '*', 'all', 'roo-extensions', 'C:\\no-such-folder\\roo-extensions', 'relative/path']) {
			const result = await run({ action: 'semantic', search_query: TARGET, workspace } as RooSyncSearchArgs);
			expect(split((result.content[0] as any).text).field, String(workspace)).toEqual({ path: TARGET, on_disk: 'not_checked', note: NOTE_NOT_CHECKED });
		}
	});

	test('a spelled path that is nowhere under the workspace is the one case on_disk says false', async () => {
		const result = await run({ action: 'semantic', search_query: '.tmp/elsewhere/no-such-file.md', workspace: WORKSPACE });
		expect(split((result.content[0] as any).text).field).toEqual({ path: '.tmp/elsewhere/no-such-file.md', on_disk: false, note: NOTE_ABSENT });
	});

	test('a bare name is looked for at the root of the workspace alone: a miss there proves nothing', async () => {
		const found = await run({ action: 'semantic', search_query: 'counter-evidence.ps1', workspace: WORKSPACE });
		expect(split((found.content[0] as any).text).field).toEqual({ path: 'counter-evidence.ps1', on_disk: true, note: NOTE });
		// the file of the issue, named without its folder: it IS on the disk, one folder down
		const bare = await run({ action: 'semantic', search_query: '34937_table_lot5.md', workspace: WORKSPACE });
		expect(split((bare.content[0] as any).text).field).toEqual({ path: '34937_table_lot5.md', on_disk: 'not_checked', note: NOTE_NOT_CHECKED });
	});

	test('a name written with a wildcard is named, and not looked for on the disk', async () => {
		const result = await run({ action: 'semantic', search_query: 'DL-08-Representations-Contrastives-CSharp*.ipynb', workspace: WORKSPACE });
		expect(split((result.content[0] as any).text).field).toEqual({
			path: 'dl-08-representations-contrastives-csharp*.ipynb', on_disk: 'not_checked', note: NOTE_NOT_CHECKED,
		});
	});

	test('two files named: the one that spells a path goes first, the other follows', async () => {
		const result = await run({ action: 'semantic', search_query: `counter-evidence.ps1 and ${TARGET}`, workspace: WORKSPACE });
		expect(split((result.content[0] as any).text).field).toEqual({
			path: TARGET,
			on_disk: true,
			note: NOTE,
			also: [{ path: 'counter-evidence.ps1', on_disk: true }],
		});
	});

	test('the degraded path carries the field in its payload block: the banner stays first', async () => {
		mockSemanticHandler.mockResolvedValue({ isError: true, content: [{ type: 'text', text: 'embedding backend unreachable' }] });
		const result = await run(CALLS[1]);
		expect(result.content).toHaveLength(2);
		expect((result.content[0] as any).text).toMatch(/^⚠️ SEMANTIC DEGRADED/);
		const parsed = JSON.parse((result.content[1] as any).text);
		expect(parsed.named_path).toEqual({ path: TARGET, on_disk: true, note: NOTE });
		// the degraded payload's own keys are untouched
		expect(parsed).toMatchObject({ semantic_degraded: true, fallback_used: true, actual_search_mode: 'text' });
	});

	test('an answer that is not a JSON object is returned as it is: no field can go into it', async () => {
		for (const text of ['semantic results', '[1, 2, 3]', '"a json string { with a brace }"', '42']) {
			mockSemanticHandler.mockResolvedValue({ content: [{ type: 'text', text }] });
			const result = await run(CALLS[1]);
			expect(result.content, text).toEqual([{ type: 'text', text }]);
		}
	});

	test('an error from the search is returned as it is: no field goes into it', async () => {
		mockSemanticHandler.mockResolvedValue({ isError: true, content: [{ type: 'text', text: 'embedding backend unreachable' }] });
		mockFallbackHandler.mockResolvedValue({ isError: true, content: [{ type: 'text', text: PAGE_TEXT }] });
		const result = await run(CALLS[1]);
		expect(result.isError).toBe(true);
		// the banner first, then the fallback's own payload (which the degraded path
		// re-serialises, as it always did) — without the field
		expect((result.content[0] as any).text).toMatch(/^⚠️ SEMANTIC DEGRADED/);
		const parsed = JSON.parse((result.content[1] as any).text);
		expect(parsed.named_path).toBeUndefined();
		expect(parsed).toMatchObject({ ...PAGE, semantic_degraded: true, fallback_used: true });
	});

	test('the diagnose action never carries the field', async () => {
		mockSemanticHandler.mockResolvedValue({ content: [{ type: 'text', text: PAGE_TEXT }] });
		const result = await handleRooSyncSearch({ action: 'diagnose' }, new Map<string, StoredConversation>(), vi.fn(async () => true), mockFallbackHandler, vi.fn(async () => ({ content: [] })));
		expect((result.content[0] as any).text).toBe(PAGE_TEXT);
	});
});
