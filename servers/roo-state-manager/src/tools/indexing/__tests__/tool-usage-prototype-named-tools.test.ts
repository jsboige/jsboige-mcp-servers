/**
 * Tests for tool_usage_stats when a tool_use is named after a member of
 * Object.prototype (roo-extensions #5333).
 *
 * The per-tool counters are maps keyed by the tool's name, and the name is
 * data. On an object literal, reading `map["constructor"]` returns the
 * inherited `Object` (so `|| 0` adds 1 to a function), `map["toString"]`
 * returns `Object.prototype.toString` itself, and writing `map["__proto__"]`
 * sets the prototype instead of a count. Measured before the fix on synthetic
 * files: `constructor` was answered with `calls` as a string
 * ("00function Object() { [native code] }1"), `__proto__` vanished from the
 * answer, and `toString` failed every call with "Cannot convert object to
 * primitive value".
 *
 * That last failure is a write on a built-in. The raw-variant map of a tool
 * named `toString` IS `Object.prototype.toString`; its count lands there as an
 * own `toString` string, and `retry_rate` then divides the function by the
 * call count. So every test also checks that the scan leaves the built-in
 * objects as it found them.
 *
 * A cache entry comes back from JSON as an ordinary object: its own
 * "__proto__" key is a property like any other, and the entry is only ever
 * read through its own keys. A cache the code before the fix wrote is not
 * served at all: its normalizer version is the one this code no longer
 * computes.
 *
 * @module tools/indexing/__tests__/tool-usage-prototype-named-tools
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

const { mockDetectStorageLocations } = vi.hoisted(() => ({
    mockDetectStorageLocations: vi.fn(),
}));

let fakeHomedir: string | undefined;
let baseDir: string;
let rooBase: string;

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
        // The fallback must be the REAL homedir, taken from the actual module.
        // `vi.mock` is hoisted above module-level code, so a `const realHomedir
        // = os.homedir` at module scope captures the mock itself — a
        // self-referential fallback that recurses forever once fakeHomedir is
        // undefined.
        homedir: () => fakeHomedir ?? actual.homedir(),
    };
});

import { getToolUsageNormalizerVersion, handleRooSyncIndexing, settleToolUsageRefresh } from '../roosync-indexing.tool.js';

const DAY = '2026-05-20';
const at = (minute: number) => `${DAY}T09:${String(minute).padStart(2, '0')}:00Z`;
const window = { action: 'tool_usage_stats', start_date: '2026-05-19', end_date: '2026-05-21' };

/** Every own property of Object.prototype: each is what `map[name]` reads on an object literal. */
const MEMBER_NAMES = Object.getOwnPropertyNames(Object.prototype);

/** `Object`, `Object.prototype`, and every function these names hand back: what a scan could write on. */
const builtInObjects = (): unknown[] => [
    Object,
    Object.prototype,
    ...MEMBER_NAMES.map((name) => (Object.prototype as any)[name]).filter((member) => typeof member === 'function'),
];
const ownPropertyKeysOfBuiltIns = (): string[][] => builtInObjects().map((object) => Object.getOwnPropertyNames(object).sort());
const BUILT_INS_BEFORE = ownPropertyKeysOfBuiltIns();

interface Message {
    role: 'assistant' | 'user';
    ts?: string;
    content: any[];
}

const toolUse = (id: string, name: string, ts = at(0)): Message => ({ role: 'assistant', ts, content: [{ type: 'tool_use', id, name, input: {} }] });
const text = (ts = at(1)): Message => ({ role: 'assistant', ts, content: [{ type: 'text', text: 'done' }] });
const toolResult = (id: string, isError = false, ts = at(2), errorText = 'boom'): Message => ({
    role: 'user',
    ts,
    content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content: isError ? errorText : 'ok' }],
});

/** The two scanned sources: where the file is written, and the line shape each reads. */
const SOURCES = [
    {
        label: 'Roo history (api_conversation_history.json)',
        sourceKey: 'roo',
        async write(messages: Message[]): Promise<void> {
            const taskDir = path.join(rooBase, 'tasks', 'task-1');
            await fs.mkdir(taskDir, { recursive: true });
            const lines = messages.map((m) => (m.ts === undefined ? { role: m.role, content: m.content } : { role: m.role, ts: m.ts, content: m.content }));
            await fs.writeFile(path.join(taskDir, 'api_conversation_history.json'), JSON.stringify(lines), 'utf-8');
        },
    },
    {
        label: 'Claude Code session (*.jsonl)',
        sourceKey: 'claude-code',
        async write(messages: Message[]): Promise<void> {
            const projDir = path.join(baseDir, '.claude', 'projects', 'proj');
            await fs.mkdir(projDir, { recursive: true });
            const lines = messages.map((m) => JSON.stringify({ type: m.role, ...(m.ts === undefined ? {} : { timestamp: m.ts }), message: { role: m.role, content: m.content } }));
            await fs.writeFile(path.join(projDir, 's1.jsonl'), lines.join('\n'), 'utf-8');
        },
    },
];

const conversationCache = new Map();
const ensureFresh = vi.fn().mockResolvedValue(true);
const saveSkeleton = vi.fn();
const setEnabled = vi.fn();
const rebuildHandler = vi.fn();

/** One call over the fixtures; the answer, with the failing text when the tool answers an error. */
const call = async (args: Record<string, unknown> = window): Promise<any> => {
    const res: any = await handleRooSyncIndexing(args as any, conversationCache, ensureFresh, saveSkeleton, new Set(), setEnabled, rebuildHandler);
    expect(res.isError, res.isError ? res.content[0].text : 'the tool answered isError').toBe(false);
    return JSON.parse(res.content[0].text);
};

/** The scan reached `complete`: nothing pending, nothing missing, no rescan left to start. */
const expectScanComplete = (res: any): void => {
    expect(res.state).toBe('fresh');
    expect(res.files_pending).toBe(0);
    expect(res.files_missing).toBe(0);
    expect(res.rescan).toBe('none');
    expect(res.as_of).not.toBeNull();
};

/** The answer's row for the only tool of a file, when nothing else happened to it. */
const plainRow = (name: string) => ({
    tool_name: name,
    calls: 1,
    raw_variants: [{ raw_name: name, calls: 1 }],
    errors: 0,
    error_rate: null,
    retries: 0,
    retry_rate: 0,
    downstream_actions: 0,
    downstream_action_rate: 0,
});

beforeEach(async () => {
    vi.clearAllMocks();
    baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tus-prototype-names-'));
    fakeHomedir = baseDir;
    rooBase = path.join(baseDir, 'roo-storage');
    process.env.ROOSYNC_TOOL_USAGE_CACHE_DIR = path.join(baseDir, 'cache');
    delete process.env.ROOSYNC_TOOL_USAGE_BUDGET_MS;
    mockDetectStorageLocations.mockResolvedValue([rooBase]);
});

afterEach(async () => {
    // A background rescan may still be running: let it finish before its dirs vanish.
    await settleToolUsageRefresh();
    delete process.env.ROOSYNC_TOOL_USAGE_CACHE_DIR;
    delete process.env.ROOSYNC_TOOL_USAGE_BUDGET_MS;
    await fs.rm(baseDir, { recursive: true, force: true });
    expect(ownPropertyKeysOfBuiltIns(), 'the scan wrote a property on a built-in object').toEqual(BUILT_INS_BEFORE);
});

describe('tool_usage_stats — a tool_use named after an Object.prototype member (roo-extensions #5333)', () => {
    test('the names under test are those of the constat', () => {
        expect(MEMBER_NAMES).toEqual(expect.arrayContaining(['__proto__', 'constructor', 'toString', 'valueOf', 'hasOwnProperty']));
    });

    test('a cache the code before the fix wrote is not served', async () => {
        await SOURCES[0].write([toolUse('t1', 'constructor'), toolUse('t2', '__proto__')]);
        const first = await call();
        expect(first.tools.map((t: any) => [t.tool_name, t.calls])).toEqual([['constructor', 1], ['__proto__', 1]]);

        // The code before the fix computed its version with no revision at all.
        const previous = getToolUsageNormalizerVersion(null);
        expect(previous).not.toBe(getToolUsageNormalizerVersion());
        // The default carries revision 1: another revision is another version.
        expect(getToolUsageNormalizerVersion(1)).toBe(getToolUsageNormalizerVersion());
        expect(getToolUsageNormalizerVersion(2)).not.toBe(getToolUsageNormalizerVersion());

        // What that code left of this file: a string for a count, and nothing at all for `__proto__`.
        const cacheFile = path.join(process.env.ROOSYNC_TOOL_USAGE_CACHE_DIR!, `tool-usage-cache-${os.hostname()}.json`);
        const stale = JSON.parse(await fs.readFile(cacheFile, 'utf-8'));
        expect(stale.normalizer_version).toBe(getToolUsageNormalizerVersion());
        stale.normalizer_version = previous;
        for (const entry of Object.values<any>(stale.files)) {
            for (const bucket of Object.values<any>(entry.perDay)) {
                bucket.toolCounts = { constructor: '00function Object() { [native code] }1' };
                bucket.rawVariants = { constructor: { constructor: '0function Object() { [native code] }1' } };
            }
        }
        await fs.writeFile(cacheFile, JSON.stringify(stale), 'utf-8');

        const second = await call();

        expect(second.cache_misses).toBe(first.cache_misses);
        expect(second.tools.map((t: any) => [t.tool_name, t.calls])).toEqual([['constructor', 1], ['__proto__', 1]]);
    });

    describe.each(SOURCES)('$label', (source) => {
        test.each(MEMBER_NAMES)('a file whose only tool_use is named %s counts it once', async (name) => {
            await source.write([toolUse('t1', name)]);

            const res = await call();

            expectScanComplete(res);
            expect(res.tools).toEqual([plainRow(name)]);
            expect([res.total_tool_calls, res.unique_tools]).toEqual([1, 1]);
            expect(res.source_distribution).toEqual({ [source.sourceKey]: 1 });
            expect(res.weekly_trend).toEqual([{ week: '2026-W21', total_calls: 1, top_tools: [{ tool_name: name, calls: 1 }] }]);
        });

        test.each(MEMBER_NAMES)('the next call is served from the cache: %s is still counted', async (name) => {
            await source.write([toolUse('t1', name)]);
            await call();

            const second = await call();

            expectScanComplete(second);
            expect([second.cache_hits, second.cache_misses]).toEqual([1, 0]);
            expect(second.tools).toEqual([plainRow(name)]);
        });

        test.each(MEMBER_NAMES)('%s: an error, and the call of the tool that follows it, are counted', async (name) => {
            await source.write([toolUse('t1', name, at(0)), toolResult('t1', true, at(1)), toolUse('t2', name, at(2))]);

            const res = await call();

            expectScanComplete(res);
            expect(res.tools).toHaveLength(1);
            expect(res.tools[0]).toMatchObject({ tool_name: name, calls: 2, errors: 1, retries: 1, error_class_sum: 1 });
            // The retry is the one of that error: the class partition keeps both.
            expect(Object.values(res.tools[0].error_classes)).toEqual([
                { errors: 1, retries: 1, retry_rate_after_error: 100, errors_retried: 1, errors_retried_pct: 100 },
            ]);
            expect(res.error_class_totals.unclassified).toEqual({ errors: 1, retries: 1, retry_rate_after_error: 100, errors_retried: 1, errors_retried_pct: 100 });
            expect(res.errors_total).toBe(1);
        });

        test.each(MEMBER_NAMES)('%s: an error that two calls follow is one error retried once', async (name) => {
            await source.write([toolUse('t1', name, at(0)), toolResult('t1', true, at(1)), toolUse('t2', name, at(2)), toolUse('t3', name, at(3))]);

            const res = await call();

            expect(res.tools).toHaveLength(1);
            expect(res.tools[0]).toMatchObject({ tool_name: name, calls: 3, errors: 1, retries: 2, error_class_sum: 1 });
            expect(Object.values(res.tools[0].error_classes)).toEqual([
                { errors: 1, retries: 2, retry_rate_after_error: 200, errors_retried: 1, errors_retried_pct: 100 },
            ]);
        });

        test.each(MEMBER_NAMES)('%s: two errors, each followed by a call, are two errors retried', async (name) => {
            await source.write([
                toolUse('t1', name, at(0)), toolResult('t1', true, at(1)),
                toolUse('t2', name, at(2)), toolResult('t2', false, at(3)),
                toolUse('t3', name, at(4)), toolResult('t3', true, at(5)),
                toolUse('t4', name, at(6)),
            ]);

            const res = await call();

            expect(res.tools).toHaveLength(1);
            expect(res.tools[0]).toMatchObject({ tool_name: name, calls: 4, errors: 2, retries: 2, error_class_sum: 2 });
            // The second error is a new one, so its retry is a second error retried.
            expect(Object.values(res.tools[0].error_classes)).toEqual([
                { errors: 2, retries: 2, retry_rate_after_error: 100, errors_retried: 2, errors_retried_pct: 100 },
            ]);
        });

        test.each(MEMBER_NAMES)('%s: an error retried twice, and an error never retried, are one error retried', async (name) => {
            await source.write([
                toolUse('t1', name, at(0)), toolResult('t1', true, at(1)),
                toolUse('t2', name, at(2)), toolUse('t3', name, at(3)), toolResult('t3', false, at(4)),
                toolUse('t4', name, at(5)), toolResult('t4', true, at(6)),
            ]);

            const res = await call();

            expect(res.tools).toHaveLength(1);
            expect(res.tools[0]).toMatchObject({ tool_name: name, calls: 4, errors: 2, retries: 2, error_class_sum: 2 });
            // Both retries follow the first error: it is retried once, the second one never.
            expect(Object.values(res.tools[0].error_classes)).toEqual([
                { errors: 2, retries: 2, retry_rate_after_error: 100, errors_retried: 1, errors_retried_pct: 50 },
            ]);
        });

        test.each(MEMBER_NAMES)('%s: a second call with no error before it is not a retry', async (name) => {
            await source.write([toolUse('t1', name, at(0)), toolResult('t1', false, at(1)), toolUse('t2', name, at(2))]);

            const res = await call();

            expect(res.tools).toHaveLength(1);
            expect(res.tools[0]).toMatchObject({ tool_name: name, calls: 2, errors: 0, retries: 0, retry_rate: 0 });
        });

        test.each(MEMBER_NAMES)('%s: a tool_use followed by a text message is a downstream action', async (name) => {
            await source.write([toolUse('t1', name, at(0)), text(at(1))]);

            const res = await call();

            expect(res.tools).toHaveLength(1);
            expect(res.tools[0]).toMatchObject({ tool_name: name, calls: 1, downstream_actions: 1, downstream_action_rate: 100 });
        });

        test('every member name in one file: each tool is counted', async () => {
            await source.write(MEMBER_NAMES.map((name, i) => toolUse(`t${i}`, name)));

            const res = await call();

            expectScanComplete(res);
            const byName = (rows: any[]) => rows.map((t) => [t.tool_name, t.calls] as [string, number]).sort((a, b) => a[0].localeCompare(b[0]));
            expect(byName(res.tools)).toEqual(byName(MEMBER_NAMES.map((name) => ({ tool_name: name, calls: 1 }))));
            expect(res.total_tool_calls).toBe(MEMBER_NAMES.length);
        });

        test('a raw name under the server prefix resolves to its member name', async () => {
            const raw = 'mcp__roo-state-manager__toString';
            await source.write([toolUse('t1', raw)]);

            const res = await call();

            expect(res.tools).toHaveLength(1);
            expect(res.tools[0]).toMatchObject({ tool_name: 'toString', calls: 1, raw_variants: [{ raw_name: raw, calls: 1 }] });
            expect(res.unknown_server_tools).toEqual([{ raw_name: raw, calls: 1 }]);
        });

        test.each(['__proto__', 'constructor'])('the texts of the errors of %s that no rule classified are listed under its name', async (name) => {
            await source.write([toolUse('t1', name, at(0)), toolResult('t1', true, at(1))]);

            const res = await call({ ...window, tool_name: name, error_texts: true });

            expect(res.tool_error_rules_scope).toBe(name);
            expect(res.tool_error_rules).toEqual([expect.objectContaining({ errors: 1, retries: 0, errors_retried: 0 })]);
            expect(res.unclassified_errors_scope).toBe(name);
            expect(res.unclassified_errors_listed).toEqual([{ tool_name: name, text: 'boom', count: 1 }]);
            expect(res.unclassified_errors_total).toBe(1);
        });

        test('a text that spells __proto__ is a text, not the prototype of its map', async () => {
            await source.write([toolUse('t1', 'Read', at(0)), toolResult('t1', true, at(1), '__proto__')]);

            const res = await call({ ...window, error_texts: true });

            expect(res.unclassified_errors_listed).toEqual([{ tool_name: 'Read', text: '__proto__', count: 1 }]);
            expect(res.unclassified_errors_total).toBe(1);
        });
    });
});
