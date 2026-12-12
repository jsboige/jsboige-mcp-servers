/**
 * Tests for the content tolerance of the tool_usage_stats scan (#5328).
 *
 * A file whose bytes parse but whose content has an unreadable shape made the
 * scan throw, and the scan's `catch` reads any throw as a transient I/O
 * failure: nothing was cached, the file was re-read at every call, and the
 * scan could never reach `complete` (`state: computing`, `as_of: null`,
 * `rescan: started` on every call). Measured by the independent review of
 * ms#2151 on synthetic files: a non-empty unreadable `ts` (an Invalid Date is
 * not a null, and `fmtDay` throws on it) and a `null` content block
 * (`TypeError`).
 *
 * Both scans are now total over parsed JSON: an unreadable timestamp costs the
 * message its day (NO_TS_DAY, as an untimed message), and a null message, line
 * or block, or a tool_use without a string name, is ignored. A tool_use named
 * after an Object.prototype member is counted since roo-extensions #5333
 * (`tool-usage-prototype-named-tools.test.ts`).
 *
 * A file that parsed before keeps every counter: only a null block, which made
 * the scan throw, behaves differently. A block that is 0, false or an empty
 * string is still content.
 *
 * @module tools/indexing/__tests__/tool-usage-content-shapes
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

const { mockDetectStorageLocations } = vi.hoisted(() => ({
    mockDetectStorageLocations: vi.fn(),
}));

const realHomedir = os.homedir;
let fakeHomedir: string;
let baseDir: string;
let cacheDir: string;

vi.mock('../../../utils/roo-storage-detector.js', () => ({
    RooStorageDetector: {
        findConversationById: vi.fn(),
        detectStorageLocations: mockDetectStorageLocations,
    },
}));

vi.mock('../index-task.tool.js', () => ({
    indexTaskSemanticTool: { handler: vi.fn() },
}));

vi.mock('../reset-collection.tool.js', () => ({
    resetQdrantCollectionTool: { handler: vi.fn() },
}));

vi.mock('../diagnose-index.tool.js', () => ({
    handleDiagnoseSemanticIndex: vi.fn(),
}));

vi.mock('os', async (importOriginal) => {
    const actual = await importOriginal<typeof os>();
    return {
        ...actual,
        homedir: () => fakeHomedir ?? realHomedir(),
    };
});

import { handleRooSyncIndexing, settleToolUsageRefresh } from '../roosync-indexing.tool.js';

const DAY = '2026-05-20';
const at = (minute: number) => `${DAY}T09:${String(minute).padStart(2, '0')}:00Z`;
const window = { action: 'tool_usage_stats', start_date: '2026-05-19', end_date: '2026-05-21' };
/** A window no message of the fixtures falls in: only the untimed bucket survives it. */
const farAwayWindow = { action: 'tool_usage_stats', start_date: '2020-01-01', end_date: '2020-01-02' };

/** A valid tool_use block, next to whatever shape a case puts in the file. */
const VALID_BLOCK = { type: 'tool_use', id: 'ok', name: 'Read', input: {} };

/**
 * A JSON value `Date` cannot convert to a primitive: `new Date` throws a
 * TypeError on it, so no guard on the resulting date can ever see it.
 */
const UNCONVERTIBLE = { toString: 5 };

/** A Roo message; `ts` is omitted when undefined, so two fixtures differ only by it. */
function rooMessage(role: string, ts: unknown, content: any[]): any {
    return ts === undefined ? { role, content } : { role, ts, content };
}

/** A Claude Code transcript line; `timestamp` is omitted when undefined. */
function claudeLine(role: string, ts: unknown, content: any[]): any {
    const message = { role, content };
    return ts === undefined ? { type: role, message } : { type: role, timestamp: ts, message };
}

/** What a `user` message carries in either source: the tool results of the calls before it. */
const RESULT_BLOCKS = [
    null,
    { type: 'tool_result' },
    { type: 'tool_result', tool_use_id: {} },
    { type: 'tool_result', tool_use_id: 'ok', content: 5 },
    { type: 'tool_result', tool_use_id: 'ok', is_error: true, content: { nested: [null, 5] } },
];

async function writeRooHistory(dir: string, messages: any[]): Promise<string> {
    const taskDir = path.join(dir, 'tasks', 'task-1');
    await fs.mkdir(taskDir, { recursive: true });
    const fp = path.join(taskDir, 'api_conversation_history.json');
    await fs.writeFile(fp, JSON.stringify(messages), 'utf-8');
    return fp;
}

async function writeSession(dir: string, entries: any[]): Promise<string> {
    await fs.mkdir(dir, { recursive: true });
    const fp = path.join(dir, 's1.jsonl');
    await fs.writeFile(fp, entries.map((e) => JSON.stringify(e)).join('\n'), 'utf-8');
    return fp;
}

describe('tool_usage_stats — a parseable file is not lost over its content (#5328)', () => {
    const cache = new Map();
    const ensureFresh = vi.fn().mockResolvedValue(true);
    const saveSkeleton = vi.fn();
    const setEnabled = vi.fn();
    const rebuildHandler = vi.fn();
    let rooBase: string;
    let projDir: string;

    const call = (args: any) =>
        handleRooSyncIndexing(args, cache, ensureFresh, saveSkeleton, new Set(), setEnabled, rebuildHandler);

    /** `[tool, calls]`, by name: the answer's own order is by count. */
    const toolCalls = (res: any): Array<[string, number]> =>
        res.tools.map((t: any) => [t.tool_name, t.calls] as [string, number]).sort((a, b) => a[0].localeCompare(b[0]));

    /** The scan reached `complete`: nothing pending, nothing missing, no rescan left to start. */
    const expectScanComplete = (res: any) => {
        expect(res.state).toBe('fresh');
        expect(res.files_pending).toBe(0);
        expect(res.files_missing).toBe(0);
        expect(res.rescan).toBe('none');
        expect(res.as_of).not.toBeNull();
    };

    beforeEach(async () => {
        vi.clearAllMocks();
        mockDetectStorageLocations.mockResolvedValue([]);
        baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tus-content-shapes-'));
        fakeHomedir = baseDir;
        cacheDir = path.join(baseDir, 'cache');
        process.env.ROOSYNC_TOOL_USAGE_CACHE_DIR = cacheDir;
        delete process.env.ROOSYNC_TOOL_USAGE_BUDGET_MS;
        rooBase = path.join(baseDir, 'roo-storage');
        projDir = path.join(baseDir, '.claude', 'projects', 'proj');
    });

    afterEach(async () => {
        // A background rescan may still be running: let it finish before its dirs vanish.
        await settleToolUsageRefresh();
        delete process.env.ROOSYNC_TOOL_USAGE_CACHE_DIR;
        delete process.env.ROOSYNC_TOOL_USAGE_BUDGET_MS;
        await fs.rm(baseDir, { recursive: true, force: true });
        fakeHomedir = realHomedir();
    });

    /**
     * The contract of a message the scan files under NO_TS_DAY: counted in
     * every window (an untimed message is never date-filtered), in no week,
     * while a timed neighbor is filtered like any other.
     */
    const expectCountedAsUntimed = async (): Promise<void> => {
        const res = JSON.parse((await call(window)).content[0].text);
        expectScanComplete(res);
        expect(toolCalls(res)).toEqual([['Bash', 1], ['Read', 1]]);
        expect(res.date_range.weeks).toBe(1);
        expect(res.weekly_trend.map((w: any) => w.total_calls)).toEqual([1]);

        const farAway = JSON.parse((await call(farAwayWindow)).content[0].text);
        expect(toolCalls(farAway)).toEqual([['Bash', 1]]);
        expect(farAway.weekly_trend).toEqual([]);
    };

    describe('Roo history (api_conversation_history.json)', () => {
        beforeEach(() => {
            mockDetectStorageLocations.mockResolvedValue([rooBase]);
        });

        test.each([
            ['unreadable', 'garbage'],
            ['an object Date cannot convert', UNCONVERTIBLE],
            ['an array holding an object Date cannot convert', [UNCONVERTIBLE]],
            ['null', null],
            ['the number 0', 0],
            ['false', false],
            ['an empty string', ''],
            ['absent', undefined],
        ])('a message whose timestamp is %s costs the message its day, not the file its counts', async (_label, ts) => {
            await writeRooHistory(rooBase, [
                rooMessage('assistant', ts, [{ type: 'tool_use', id: 'r1', name: 'Bash', input: {} }]),
                rooMessage('assistant', at(0), [{ type: 'tool_use', id: 'r2', name: 'Read', input: {} }]),
            ]);

            await expectCountedAsUntimed();
        });

        test('the next call is served from the cache: the file is not re-read and no rescan starts', async () => {
            await writeRooHistory(rooBase, [
                rooMessage('assistant', 'garbage', [{ type: 'tool_use', id: 'r1', name: 'Bash', input: {} }]),
            ]);

            await call(window);
            const second = JSON.parse((await call(window)).content[0].text);

            expectScanComplete(second);
            expect(second.cache_hits).toBe(1);
            expect(second.cache_misses).toBe(0);
        });

        test('a timestamp Date cannot convert is filed as untimed wherever a timestamp is read', async () => {
            await writeRooHistory(rooBase, [
                // The message's own day.
                rooMessage('assistant', UNCONVERTIBLE, [{ type: 'tool_use', id: 'r1', name: 'Bash', input: {} }]),
                // The tool_use's own timestamp, read again for the downstream action.
                rooMessage('assistant', at(1), [{ type: 'text', text: 'done' }]),
                // The result line's own day, where its error lands.
                rooMessage('user', UNCONVERTIBLE, [
                    { type: 'tool_result', tool_use_id: 'r1', is_error: true, content: 'boom' },
                ]),
                rooMessage('assistant', at(2), [VALID_BLOCK]),
            ]);

            const res = JSON.parse((await call(window)).content[0].text);

            expectScanComplete(res);
            expect(toolCalls(res)).toEqual([['Bash', 1], ['Read', 1]]);
            // Filed on the untimed day, Bash's three counters survive a window no message falls in.
            const farAway = JSON.parse((await call(farAwayWindow)).content[0].text);
            expect(farAway.tools.map((t: any) => [t.tool_name, t.calls, t.downstream_actions, t.errors])).toEqual([['Bash', 1, 1, 1]]);
            expect(farAway.errors_total).toBe(1);
        });

        test('a null content block is ignored: the rest of its message is still counted', async () => {
            await writeRooHistory(rooBase, [
                rooMessage('assistant', at(0), [{ type: 'tool_use', id: 'r1', name: 'Bash', input: {} }]),
                // A null block is absent, not content: this is no downstream action for Bash.
                rooMessage('assistant', at(1), [null]),
                rooMessage('assistant', at(2), [null, { type: 'tool_use', id: 'r2', name: 'Read', input: {} }]),
                rooMessage('assistant', at(3), [null, { type: 'text', text: 'done' }]),
                rooMessage('user', at(4), [
                    null,
                    { type: 'tool_result', tool_use_id: 'r2', is_error: true, content: 'boom' },
                ]),
            ]);

            const res = JSON.parse((await call(window)).content[0].text);

            expectScanComplete(res);
            expect(toolCalls(res)).toEqual([['Bash', 1], ['Read', 1]]);
            const byName = Object.fromEntries(res.tools.map((t: any) => [t.tool_name, t]));
            expect(byName.Bash.downstream_actions).toBe(0);
            expect(byName.Read.downstream_actions).toBe(1);
            expect(byName.Read.errors).toBe(1);
            expect(res.errors_total).toBe(1);
        });

        test('a block that is 0, false or an empty string is content, not a null block: it counts as a downstream action', async () => {
            await writeRooHistory(rooBase, [
                rooMessage('assistant', at(0), [{ type: 'tool_use', id: 'r1', name: 'Bash', input: {} }]),
                rooMessage('assistant', at(1), [0]),
                rooMessage('assistant', at(2), [{ type: 'tool_use', id: 'r2', name: 'Read', input: {} }]),
                rooMessage('assistant', at(3), [false]),
                rooMessage('assistant', at(4), [{ type: 'tool_use', id: 'r3', name: 'Edit', input: {} }]),
                rooMessage('assistant', at(5), ['']),
            ]);

            const res = JSON.parse((await call(window)).content[0].text);

            expectScanComplete(res);
            const byName = Object.fromEntries(res.tools.map((t: any) => [t.tool_name, t]));
            expect([byName.Bash.downstream_actions, byName.Read.downstream_actions, byName.Edit.downstream_actions]).toEqual([1, 1, 1]);
        });

        test('a dated downstream action lands on its tool_use day, not on the untimed day', async () => {
            await writeRooHistory(rooBase, [
                // An untimed Bash call keeps Bash in a window no dated message falls in.
                rooMessage('assistant', undefined, [{ type: 'tool_use', id: 'r1', name: 'Bash', input: {} }]),
                rooMessage('assistant', at(0), [{ type: 'tool_use', id: 'r2', name: 'Bash', input: {} }]),
                // The downstream action of the dated call only.
                rooMessage('assistant', at(1), [{ type: 'text', text: 'done' }]),
            ]);

            const res = JSON.parse((await call(window)).content[0].text);

            expectScanComplete(res);
            expect(res.tools.map((t: any) => [t.tool_name, t.calls, t.downstream_actions])).toEqual([['Bash', 2, 1]]);
            const farAway = JSON.parse((await call(farAwayWindow)).content[0].text);
            expect(farAway.tools.map((t: any) => [t.tool_name, t.calls, t.downstream_actions])).toEqual([['Bash', 1, 0]]);
        });

        test.each([
            ['a null message before and after a tool_use message', [
                null,
                rooMessage('assistant', at(0), [VALID_BLOCK]),
                null,
                rooMessage('assistant', at(2), [{ type: 'text', text: 'done' }]),
            ]],
            ['a message that is not an object', [[], 5, 'text', true, rooMessage('assistant', at(0), [VALID_BLOCK])]],
            ['a content block that is not an object', [rooMessage('assistant', at(0), [[], 5, 'text', true, VALID_BLOCK])]],
            ['tool_use blocks whose name is not a string', [
                rooMessage('assistant', at(0), [
                    { type: 'tool_use', id: 'x1', name: 5 },
                    { type: 'tool_use', id: 'x2', name: {} },
                    { type: 'tool_use', id: 'x3', name: true },
                    { type: 'tool_use', id: 'x4' },
                    VALID_BLOCK,
                ]),
            ]],
            ['a timestamp that is not a string', [rooMessage('assistant', {}, [VALID_BLOCK])]],
            ['tool_result blocks of arbitrary shape', [
                rooMessage('assistant', at(0), [VALID_BLOCK]),
                rooMessage('user', at(1), RESULT_BLOCKS),
            ]],
        ])('%s does not fail the scan', async (_label, messages) => {
            await writeRooHistory(rooBase, messages);

            const res = JSON.parse((await call(window)).content[0].text);

            expectScanComplete(res);
            expect(toolCalls(res)).toEqual([['Read', 1]]);
        });
    });

    describe('Claude Code session (*.jsonl)', () => {
        test.each([
            ['unreadable', 'garbage'],
            ['an object Date cannot convert', UNCONVERTIBLE],
            ['an array holding an object Date cannot convert', [UNCONVERTIBLE]],
            ['null', null],
            ['the number 0', 0],
            ['false', false],
            ['an empty string', ''],
            ['absent', undefined],
        ])('a line whose timestamp is %s costs the message its day, not the file its counts', async (_label, ts) => {
            await writeSession(projDir, [
                claudeLine('assistant', ts, [{ type: 'tool_use', id: 'c1', name: 'Bash', input: {} }]),
                claudeLine('assistant', at(0), [{ type: 'tool_use', id: 'c2', name: 'Read', input: {} }]),
            ]);

            await expectCountedAsUntimed();
        });

        test('the next call is served from the cache: the file is not re-read and no rescan starts', async () => {
            await writeSession(projDir, [
                claudeLine('assistant', 'garbage', [{ type: 'tool_use', id: 'c1', name: 'Bash', input: {} }]),
            ]);

            await call(window);
            const second = JSON.parse((await call(window)).content[0].text);

            expectScanComplete(second);
            expect(second.cache_hits).toBe(1);
            expect(second.cache_misses).toBe(0);
        });

        test('a timestamp Date cannot convert is filed as untimed wherever a timestamp is read', async () => {
            await writeSession(projDir, [
                // The line's own day.
                claudeLine('assistant', UNCONVERTIBLE, [{ type: 'tool_use', id: 'c1', name: 'Bash', input: {} }]),
                // The previous assistant line's timestamp, read again for the downstream action.
                claudeLine('assistant', at(1), [{ type: 'text', text: 'done' }]),
                // The user line's own day, read from the message here: where its error lands.
                {
                    type: 'user',
                    message: {
                        role: 'user',
                        timestamp: UNCONVERTIBLE,
                        content: [{ type: 'tool_result', tool_use_id: 'c1', is_error: true, content: 'boom' }],
                    },
                },
                claudeLine('assistant', at(2), [VALID_BLOCK]),
            ]);

            const res = JSON.parse((await call(window)).content[0].text);

            expectScanComplete(res);
            expect(toolCalls(res)).toEqual([['Bash', 1], ['Read', 1]]);
            // Filed on the untimed day, Bash's three counters survive a window no message falls in.
            const farAway = JSON.parse((await call(farAwayWindow)).content[0].text);
            expect(farAway.tools.map((t: any) => [t.tool_name, t.calls, t.downstream_actions, t.errors])).toEqual([['Bash', 1, 1, 1]]);
            expect(farAway.errors_total).toBe(1);
        });

        test('a null block is ignored: the rest of its line is still counted', async () => {
            await writeSession(projDir, [
                claudeLine('assistant', at(0), [{ type: 'tool_use', id: 'c1', name: 'Bash', input: {} }]),
                // A null block is absent, not content: this is no downstream action for Bash.
                claudeLine('assistant', at(1), [null]),
                claudeLine('assistant', at(2), [null, { type: 'tool_use', id: 'c2', name: 'Read', input: {} }]),
                claudeLine('assistant', at(3), [null, { type: 'text', text: 'done' }]),
                claudeLine('user', at(4), [
                    null,
                    { type: 'tool_result', tool_use_id: 'c2', is_error: true, content: 'boom' },
                ]),
            ]);

            const res = JSON.parse((await call(window)).content[0].text);

            expectScanComplete(res);
            expect(toolCalls(res)).toEqual([['Bash', 1], ['Read', 1]]);
            const byName = Object.fromEntries(res.tools.map((t: any) => [t.tool_name, t]));
            expect(byName.Bash.downstream_actions).toBe(0);
            expect(byName.Read.downstream_actions).toBe(1);
            expect(byName.Read.errors).toBe(1);
            expect(res.errors_total).toBe(1);
        });

        test('a block that is 0, false or an empty string is content, not a null block: it counts as a downstream action', async () => {
            await writeSession(projDir, [
                claudeLine('assistant', at(0), [{ type: 'tool_use', id: 'c1', name: 'Bash', input: {} }]),
                claudeLine('assistant', at(1), [0]),
                claudeLine('assistant', at(2), [{ type: 'tool_use', id: 'c2', name: 'Read', input: {} }]),
                claudeLine('assistant', at(3), [false]),
                claudeLine('assistant', at(4), [{ type: 'tool_use', id: 'c3', name: 'Edit', input: {} }]),
                claudeLine('assistant', at(5), ['']),
            ]);

            const res = JSON.parse((await call(window)).content[0].text);

            expectScanComplete(res);
            const byName = Object.fromEntries(res.tools.map((t: any) => [t.tool_name, t]));
            expect([byName.Bash.downstream_actions, byName.Read.downstream_actions, byName.Edit.downstream_actions]).toEqual([1, 1, 1]);
        });

        test('a dated downstream action lands on the previous line day, not on the untimed day', async () => {
            await writeSession(projDir, [
                // An untimed Bash call keeps Bash in a window no dated line falls in.
                claudeLine('assistant', undefined, [{ type: 'tool_use', id: 'c1', name: 'Bash', input: {} }]),
                claudeLine('assistant', at(0), [{ type: 'tool_use', id: 'c2', name: 'Bash', input: {} }]),
                // The downstream action of the dated call only.
                claudeLine('assistant', at(1), [{ type: 'text', text: 'done' }]),
            ]);

            const res = JSON.parse((await call(window)).content[0].text);

            expectScanComplete(res);
            expect(res.tools.map((t: any) => [t.tool_name, t.calls, t.downstream_actions])).toEqual([['Bash', 2, 1]]);
            const farAway = JSON.parse((await call(farAwayWindow)).content[0].text);
            expect(farAway.tools.map((t: any) => [t.tool_name, t.calls, t.downstream_actions])).toEqual([['Bash', 1, 0]]);
        });

        test.each([
            ['a null line', [null, claudeLine('assistant', at(0), [VALID_BLOCK])]],
            ['a line that is not an object', [[], 5, 'text', true, claudeLine('assistant', at(0), [VALID_BLOCK])]],
            ['a line whose message is null', [{ type: 'assistant', message: null }, claudeLine('assistant', at(0), [VALID_BLOCK])]],
            ['a content block that is not an object', [claudeLine('assistant', at(0), [[], 5, 'text', true, VALID_BLOCK])]],
            ['tool_use blocks whose name is not a string', [
                claudeLine('assistant', at(0), [
                    { type: 'tool_use', id: 'x1', name: 5 },
                    { type: 'tool_use', id: 'x2', name: {} },
                    { type: 'tool_use', id: 'x3', name: true },
                    { type: 'tool_use', id: 'x4' },
                    VALID_BLOCK,
                ]),
            ]],
            ['a timestamp that is not a string', [claudeLine('assistant', {}, [VALID_BLOCK])]],
            ['a timestamp Date cannot convert, read from the message', [
                { type: 'assistant', message: { role: 'assistant', timestamp: UNCONVERTIBLE, content: [VALID_BLOCK] } },
            ]],
            ['tool_result blocks of arbitrary shape', [
                claudeLine('assistant', at(0), [VALID_BLOCK]),
                claudeLine('user', at(1), RESULT_BLOCKS),
            ]],
        ])('%s does not fail the scan', async (_label, entries) => {
            await writeSession(projDir, entries);

            const res = JSON.parse((await call(window)).content[0].text);

            expectScanComplete(res);
            expect(toolCalls(res)).toEqual([['Read', 1]]);
        });
    });
});
