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
 *  - a query that names no file carries nothing, and asks the client nothing;
 *  - `on_disk` is `false` only for a SPELLED path that is nowhere under the FOLDER of the
 *    call — and then `under` names that folder: the tree was not searched deeper;
 *  - anything else is "not_checked" — never a guess — and the note says why.
 *
 * Step 2 (ai-01, 01/01, due 05/01): the folder of the call is the client's own root when
 * `workspace` is absent, `*`, `all`, or the name of that root. Measured by ai-01 on its
 * 348 real calls: none passed a folder of its own disk, so the disk was never looked at.
 */
import { describe, test, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, join } from 'path';
import { pathToFileURL } from 'url';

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
import { resetWorkspaceResolver, setServerReference } from '../../../utils/workspace-resolver.js';
import { runWithCallerContext } from '../../../transport/caller-context.js';

// The file of the issue: on the disk, inside a folder git ignores.
const TARGET = '.tmp/cycle-20261227-1356/34937_table_lot5.md';
// The same path with one letter changed (the entry test of step 2).
const MISS = TARGET.replace('lot5', 'lot6');

const NOTE_FOUND = 'this index holds conversations, not files: read the file directly; the passages below only mention it';
const NOTE_ABSENT = (under: string) => `no file at that path under "${under}": this index holds conversations, not files, and the passages below only mention it `
    + '(a past state, another machine, or a misspelled path; the tree was not searched deeper — a path spelled from a submodule or a package folder may exist behind it)';
const NOT_CHECKED = (read: string, why: string) => `this index holds conversations, not files: ${read}; the passages below only mention it (on_disk is not checked: ${why})`;
const READ_IF_FILE = 'if this names a file, read it directly';
const READ = 'read the file directly';
const WHY_NO_ROOT = 'the call gives no folder, and no root of the client answered on this disk';
const WHY_OTHER_WORKSPACE = (name: string) => `"${name}" is not a root of this client: the folder of that workspace is not known here`;
const WHY_NOT_A_FOLDER = (workspace: string) => `"${workspace}" is not a folder of this disk`;
const WHY_HTTP = 'through the HTTP daemon no folder of the caller is known, and the call names no folder of this disk';
const NOTE_NO_ROOT = NOT_CHECKED(READ, WHY_NO_ROOT);
const NOTE_WILDCARD = NOT_CHECKED(READ_IF_FILE, 'a name written with a wildcard is not looked for');
const NOTE_BARE_MISSED = (under: string) => NOT_CHECKED(READ_IF_FILE, `a bare name is looked for at the root of "${under}" alone, and none is there — it may sit one folder down, or not be a file at all`);

// A real folder: the disk answers for real, no double stands between the field and a stat.
const WORKSPACE = mkdtempSync(join(tmpdir(), 'rs-named-path-'));
mkdirSync(join(WORKSPACE, '.tmp', 'cycle-20261227-1356'), { recursive: true });
mkdirSync(join(WORKSPACE, 'servers', 'roo-state-manager', 'src', 'tools', 'search'), { recursive: true });
writeFileSync(join(WORKSPACE, TARGET), 'lot 5\n');
writeFileSync(join(WORKSPACE, 'counter-evidence.ps1'), '# a file at the root of the workspace\n');
writeFileSync(join(WORKSPACE, 'servers', 'roo-state-manager', 'src', 'tools', 'search', 'x.ts'), '// a file that a query spells from its submodule folder\n');
afterAll(() => rmSync(WORKSPACE, { recursive: true, force: true }));

/** The root as the client declares it (a `file://` URI). */
const ROOT_URI = pathToFileURL(WORKSPACE).href;
/** The same root as `resolveWorkspace()` reads the URI back: forward slashes, no leading slash before a drive. */
const ROOT = decodeURIComponent(ROOT_URI.slice(7)).replace(/^\/([A-Za-z]:)/, '$1');
/** The name of the client's own root: the last segment of its path. */
const ROOT_NAME = basename(WORKSPACE);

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

/** The client declares these roots (`roots/list`); the mock is returned so a test can say it was never asked. */
function declareRoots(uris: string[]) {
    const listRoots = vi.fn().mockResolvedValue({ roots: uris.map(uri => ({ uri })) });
    setServerReference({ listRoots } as any);
    return listRoots;
}

/** The page and the field, read apart: the field is cut out of the text, the rest must be the page byte for byte. */
function split(text: string): { field: any; page: string } {
    const parsed = JSON.parse(text);
    expect(Object.keys(parsed)[0]).toBe('named_path');
    const { named_path, ...rest } = parsed;
    expect(Object.keys(rest)).toEqual(Object.keys(PAGE));
    return { field: named_path, page: JSON.stringify(rest) };
}

async function fieldOf(args: RooSyncSearchArgs): Promise<any> {
    const result = await run(args);
    expect(result.isError, JSON.stringify(args)).toBeFalsy();
    return split((result.content[0] as any).text).field;
}

const ORIGINAL_WORKSPACE_PATH = process.env.WORKSPACE_PATH;

/** No root of any client, no workspace of any launcher: a folder comes only from what a test declares. */
function isolateTheClient() {
    vi.clearAllMocks();
    resetWorkspaceResolver();
    delete process.env.WORKSPACE_PATH;
    mockSemanticHandler.mockResolvedValue({ content: [{ type: 'text', text: PAGE_TEXT }] });
    mockFallbackHandler.mockResolvedValue({ content: [{ type: 'text', text: PAGE_TEXT }] });
}

function restoreTheClient() {
    if (ORIGINAL_WORKSPACE_PATH === undefined) delete process.env.WORKSPACE_PATH;
    else process.env.WORKSPACE_PATH = ORIGINAL_WORKSPACE_PATH;
    resetWorkspaceResolver();
}

describe('roosync_search — the file the query names (#6075)', () => {
    beforeEach(isolateTheClient);
    afterEach(restoreTheClient);

    test('the three calls of the issue carry the field, ahead of the passages, and the page does not change', async () => {
        for (const call of CALLS) {
            const result = await run(call);
            expect(result.isError, call.search_query).toBeFalsy();
            expect(result.content, call.search_query).toHaveLength(1);
            const { field, page } = split((result.content[0] as any).text);
            expect(field, call.search_query).toEqual({ path: TARGET, on_disk: true, under: WORKSPACE, note: NOTE_FOUND });
            // the page keeps every byte it had: the same passages, the same order, the same text
            expect(page, call.search_query).toBe(PAGE_TEXT);
        }
        // the handlers were asked exactly what the calls said: the field costs them nothing
        expect(mockSemanticHandler).toHaveBeenCalledTimes(3);
        expect(mockSemanticHandler.mock.calls[2][0]).toMatchObject({ search_query: CALLS[2].search_query, workspace: WORKSPACE, max_results: 15 });
    });

    test('the text action carries the field too', async () => {
        const result = await run({ action: 'text', search_query: `${TARGET} lots`, workspace: WORKSPACE });
        expect(split((result.content[0] as any).text).field).toEqual({ path: TARGET, on_disk: true, under: WORKSPACE, note: NOTE_FOUND });
    });

    test('a pretty page gets a pretty field, and keeps its own text around it', async () => {
        const pretty = JSON.stringify(PAGE, null, 2);
        mockSemanticHandler.mockResolvedValue({ content: [{ type: 'text', text: pretty }] });
        const text = (await run(CALLS[1])).content[0] as any;
        const field = { path: TARGET, on_disk: true, under: WORKSPACE, note: NOTE_FOUND };
        // from its first key on, the page is byte for byte what the handler answered
        const firstKey = pretty.indexOf('"status"');
        expect(text.text.slice(text.text.indexOf('"status"'))).toBe(pretty.slice(firstKey));
        expect(text.text.slice(0, text.text.indexOf('"status"'))).toBe(`{\n  "named_path": ${JSON.stringify(field, null, 2).replace(/\n/g, '\n  ')},\n  `);
        expect(JSON.parse(text.text)).toEqual({ named_path: field, ...PAGE });
    });

    test('an empty page gets the field as its only key: no comma is left behind', async () => {
        const field = { path: TARGET, on_disk: true, under: WORKSPACE, note: NOTE_FOUND };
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

    test('a query that names no file carries nothing, and the client is not asked for its roots', async () => {
        const listRoots = declareRoots([ROOT_URI]);
        for (const search_query of ['the table of the nine lots', 'compare 0.5 and 3.92, e.g. v1.2', 'the counter evidence of the scheduling']) {
            const result = await run({ action: 'semantic', search_query });
            expect((result.content[0] as any).text, search_query).toBe(PAGE_TEXT);
        }
        expect(listRoots).not.toHaveBeenCalled();
    });

    test('a spelled path that is nowhere under the workspace is the one case on_disk says false, and it names the folder', async () => {
        expect(await fieldOf({ action: 'semantic', search_query: '.tmp/elsewhere/no-such-file.md', workspace: WORKSPACE }))
            .toEqual({ path: '.tmp/elsewhere/no-such-file.md', on_disk: false, under: WORKSPACE, note: NOTE_ABSENT(WORKSPACE) });
    });

    test('a false is exact: a path spelled from a submodule exists deeper in the tree, and the note says the tree was not searched', async () => {
        // the file IS under the workspace, behind `servers/roo-state-manager/`; the query
        // spells it from the submodule folder, where it is nowhere
        const spelled = 'src/tools/search/x.ts';
        expect(await fieldOf({ action: 'semantic', search_query: spelled, workspace: WORKSPACE }))
            .toEqual({ path: spelled, on_disk: false, under: WORKSPACE, note: NOTE_ABSENT(WORKSPACE) });
    });

    test('a bare name is looked for at the root of the workspace alone: a miss there proves nothing', async () => {
        expect(await fieldOf({ action: 'semantic', search_query: 'counter-evidence.ps1', workspace: WORKSPACE }))
            .toEqual({ path: 'counter-evidence.ps1', on_disk: true, under: WORKSPACE, note: NOTE_FOUND });
        // the file of the issue, named without its folder: it IS on the disk, one folder down
        expect(await fieldOf({ action: 'semantic', search_query: '34937_table_lot5.md', workspace: WORKSPACE }))
            .toEqual({ path: '34937_table_lot5.md', on_disk: 'not_checked', under: WORKSPACE, note: NOTE_BARE_MISSED(WORKSPACE) });
    });

    test('a bare name may not be a file at all: the caller is not sent to read it without a condition', async () => {
        // 4 of the 14 real names of ai-01 (02/12 to 01/01) are not files
        for (const name of ['myia.io', 'tar.zst', 'seat.fault.c']) {
            expect(await fieldOf({ action: 'semantic', search_query: `the archive ${name} of the seat`, workspace: WORKSPACE }), name)
                .toEqual({ path: name, on_disk: 'not_checked', under: WORKSPACE, note: NOTE_BARE_MISSED(WORKSPACE) });
        }
    });

    test('a name written with a wildcard is named, and not looked for on the disk', async () => {
        expect(await fieldOf({ action: 'semantic', search_query: 'DL-08-Representations-Contrastives-CSharp*.ipynb', workspace: WORKSPACE }))
            .toEqual({ path: 'dl-08-representations-contrastives-csharp*.ipynb', on_disk: 'not_checked', under: WORKSPACE, note: NOTE_WILDCARD });
    });

    test('two files named: the one that spells a path goes first, the other follows', async () => {
        expect(await fieldOf({ action: 'semantic', search_query: `counter-evidence.ps1 and ${TARGET}`, workspace: WORKSPACE }))
            .toEqual({ path: TARGET, on_disk: true, under: WORKSPACE, note: NOTE_FOUND, also: [{ path: 'counter-evidence.ps1', on_disk: true }] });
    });

    test('the degraded path carries the field in its payload block: the banner stays first', async () => {
        mockSemanticHandler.mockResolvedValue({ isError: true, content: [{ type: 'text', text: 'embedding backend unreachable' }] });
        const result = await run(CALLS[1]);
        expect(result.content).toHaveLength(2);
        expect((result.content[0] as any).text).toMatch(/^⚠️ SEMANTIC DEGRADED/);
        const parsed = JSON.parse((result.content[1] as any).text);
        expect(parsed.named_path).toEqual({ path: TARGET, on_disk: true, under: WORKSPACE, note: NOTE_FOUND });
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

describe('roosync_search — the folder of the call (#6075, step 2)', () => {
    beforeEach(isolateTheClient);
    afterEach(restoreTheClient);

    test('ENTRY TEST (ai-01): no workspace — a path under the client\'s root is on_disk: true; one letter changed is false and names the folder; another workspace\'s name is not_checked', async () => {
        declareRoots([ROOT_URI]);
        expect(await fieldOf({ action: 'semantic', search_query: TARGET }))
            .toEqual({ path: TARGET, on_disk: true, under: ROOT, note: NOTE_FOUND });
        expect(await fieldOf({ action: 'semantic', search_query: MISS }))
            .toEqual({ path: MISS, on_disk: false, under: ROOT, note: NOTE_ABSENT(ROOT) });
        expect(await fieldOf({ action: 'semantic', search_query: TARGET, workspace: 'CoursIA' }))
            .toEqual({ path: TARGET, on_disk: 'not_checked', under: null, note: NOT_CHECKED(READ, WHY_OTHER_WORKSPACE('CoursIA')) });
    });

    test('"*" and "all" look under the client\'s root, like a call with no workspace', async () => {
        declareRoots([ROOT_URI]);
        for (const workspace of ['*', 'all']) {
            expect(await fieldOf({ action: 'semantic', search_query: TARGET, workspace }), workspace)
                .toEqual({ path: TARGET, on_disk: true, under: ROOT, note: NOTE_FOUND });
        }
    });

    test('the name of the client\'s own root is that root, whatever the case', async () => {
        declareRoots([ROOT_URI]);
        for (const workspace of [ROOT_NAME, ROOT_NAME.toUpperCase()]) {
            expect(await fieldOf({ action: 'semantic', search_query: MISS, workspace }), workspace)
                .toEqual({ path: MISS, on_disk: false, under: ROOT, note: NOTE_ABSENT(ROOT) });
        }
    });

    test('a folder the caller names is never replaced by the client\'s root: a path that is no folder of this disk is not_checked', async () => {
        declareRoots([ROOT_URI]);
        for (const workspace of [`C:\\no-such-folder\\${ROOT_NAME}`, 'relative/path', `./${ROOT_NAME}`, `${ROOT_NAME}/src`]) {
            expect(await fieldOf({ action: 'semantic', search_query: MISS, workspace }), workspace)
                .toEqual({ path: MISS, on_disk: 'not_checked', under: null, note: NOT_CHECKED(READ, WHY_NOT_A_FOLDER(workspace)) });
        }
    });

    test('the workspace the launcher injected serves when the client declares no root; a declared root comes first', async () => {
        process.env.WORKSPACE_PATH = WORKSPACE;
        expect(await fieldOf({ action: 'semantic', search_query: TARGET }))
            .toEqual({ path: TARGET, on_disk: true, under: WORKSPACE, note: NOTE_FOUND });
        declareRoots([ROOT_URI]);
        expect(await fieldOf({ action: 'semantic', search_query: TARGET }))
            .toEqual({ path: TARGET, on_disk: true, under: ROOT, note: NOTE_FOUND });
    });

    test('a client that has no root on this disk: nothing is looked at, and the note says so', async () => {
        for (const workspace of [undefined, '*', 'all']) {
            expect(await fieldOf({ action: 'semantic', search_query: MISS, workspace } as RooSyncSearchArgs), String(workspace))
                .toEqual({ path: MISS, on_disk: 'not_checked', under: null, note: NOTE_NO_ROOT });
        }
        // the name of a root this client does not have
        expect(await fieldOf({ action: 'semantic', search_query: MISS, workspace: ROOT_NAME }))
            .toEqual({ path: MISS, on_disk: 'not_checked', under: null, note: NOT_CHECKED(READ, WHY_OTHER_WORKSPACE(ROOT_NAME)) });
    });

    test('a client that never answers does not hold the search: it runs at once, the field waits 2 s then says not_checked', async () => {
        setServerReference({ listRoots: vi.fn().mockReturnValue(new Promise(() => {})) } as any);
        vi.useFakeTimers();
        try {
            const pending = run({ action: 'semantic', search_query: TARGET });
            await vi.advanceTimersByTimeAsync(0);
            // the search ran before the client answered anything
            expect(mockSemanticHandler).toHaveBeenCalledTimes(1);
            await vi.advanceTimersByTimeAsync(1_999);
            await vi.advanceTimersByTimeAsync(1);
            expect(split(((await pending).content[0] as any).text).field)
                .toEqual({ path: TARGET, on_disk: 'not_checked', under: null, note: NOTE_NO_ROOT });
        } finally {
            vi.useRealTimers();
        }
    });

    test('through the HTTP daemon the environment of the daemon holds for no client: only a folder the call passes is looked at', async () => {
        process.env.WORKSPACE_PATH = WORKSPACE;
        const overHttp = (args: RooSyncSearchArgs) => runWithCallerContext({ transport: 'http' }, () => run(args));
        let result = await overHttp({ action: 'semantic', search_query: TARGET });
        expect(split((result.content[0] as any).text).field)
            .toEqual({ path: TARGET, on_disk: 'not_checked', under: null, note: NOT_CHECKED(READ, WHY_HTTP) });
        result = await overHttp({ action: 'semantic', search_query: TARGET, workspace: WORKSPACE });
        expect(split((result.content[0] as any).text).field)
            .toEqual({ path: TARGET, on_disk: true, under: WORKSPACE, note: NOTE_FOUND });
    });

    test('with no workspace a bare name is looked for at the root of the client\'s root, and a found one keeps the plain sentence', async () => {
        declareRoots([ROOT_URI]);
        expect(await fieldOf({ action: 'semantic', search_query: '34937_table_lot5.md' }))
            .toEqual({ path: '34937_table_lot5.md', on_disk: 'not_checked', under: ROOT, note: NOTE_BARE_MISSED(ROOT) });
        expect(await fieldOf({ action: 'semantic', search_query: 'counter-evidence.ps1' }))
            .toEqual({ path: 'counter-evidence.ps1', on_disk: true, under: ROOT, note: NOTE_FOUND });
    });

    test('the text action reads the folder of the call the same way', async () => {
        declareRoots([ROOT_URI]);
        expect(await fieldOf({ action: 'text', search_query: MISS }))
            .toEqual({ path: MISS, on_disk: false, under: ROOT, note: NOTE_ABSENT(ROOT) });
    });
});
