/**
 * jsboige-mcp-servers#2092: two unbounded passes are SPACED, not only made
 * mutually exclusive. Before, a cache that cannot complete (a live transcript
 * whose mtime moves under the pass, a file nobody can read) re-armed a full
 * pass on every call the moment the previous one ended — measured ~284 s over
 * 6.3 GB on ai-01, once per call.
 *
 * The stamp lives in the cache file (`last_refresh_at`), so it also spaces
 * the passes of the several host processes a seat runs; the tests read and
 * write that stamp rather than wait. The Roo parser takes the deadline too,
 * and a budget-aborted Claude parse destroys its file stream (the same shape
 * as services/task-indexer/ChunkExtractor.ts).
 *
 * @module tools/indexing/__tests__/tool-usage-rescan-cooldown
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as nodeFs from 'fs';
import * as os from 'os';
import * as path from 'path';

const { mockDetectStorageLocations, io } = vi.hoisted(() => ({
	mockDetectStorageLocations: vi.fn(),
	/** Called with every path `fs/promises.readFile` finished reading (pass-through). */
	io: { onRead: null as null | ((p: string) => void) },
}));

vi.mock('fs/promises', async (importOriginal) => {
	const actual = await importOriginal<typeof import('fs/promises')>();
	return {
		...actual,
		readFile: (async (...args: any[]) => {
			const result = await (actual.readFile as any)(...args);
			io.onRead?.(String(args[0]));
			return result;
		}) as typeof actual.readFile,
	};
});

const realHomedir = os.homedir;
let fakeHomedir: string;
let baseDir: string;
let cacheDir: string;
let sharedDir: string;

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

async function writeSession(dir: string, file: string, entries: any[]): Promise<string> {
	await fs.mkdir(dir, { recursive: true });
	const fp = path.join(dir, file);
	await fs.writeFile(fp, entries.map((e) => JSON.stringify(e)).join('\n'), 'utf-8');
	return fp;
}

function assistantToolUse(ts: string, uses: Array<{ id: string; name: string }>): any {
	return {
		type: 'assistant',
		message: {
			role: 'assistant',
			content: uses.map((u) => ({ type: 'tool_use', id: u.id, name: u.name, input: {} })),
		},
		timestamp: ts,
	};
}

function userResult(toolUseId: string): any {
	return {
		type: 'user',
		message: {
			role: 'user',
			content: [{ type: 'tool_result', tool_use_id: toolUseId, is_error: false, content: 'ok' }],
		},
	};
}

/** Replace the transcript by a directory: discovery stats it, the read fails. */
async function becomeADirectory(fp: string): Promise<void> {
	await fs.rm(fp, { force: true });
	await fs.mkdir(fp);
}

describe('tool_usage_stats — background rescans are spaced (#2092)', () => {
	const cache = new Map();
	const ensureFresh = vi.fn().mockResolvedValue(true);
	const saveSkeleton = vi.fn();
	const setEnabled = vi.fn();
	const rebuildHandler = vi.fn();
	let projDir: string;
	let rooBase: string;
	/** Restored in afterEach: the wall clock and the read hook of one test. */
	let restore: Array<() => void> = [];

	const call = (args: any) =>
		handleRooSyncIndexing(args, cache, ensureFresh, saveSkeleton, new Set(), setEnabled, rebuildHandler);

	const window = { action: 'tool_usage_stats', start_date: '2026-05-19', end_date: '2026-05-21' };

	const cachePath = () => path.join(cacheDir, `tool-usage-cache-${os.hostname()}.json`);
	const readCache = async () => JSON.parse(await fs.readFile(cachePath(), 'utf-8'));
	const writeCacheField = async (patch: (c: any) => void) => {
		const c = await readCache();
		patch(c);
		await fs.writeFile(cachePath(), JSON.stringify(c), 'utf-8');
	};

	/** Only `Date.now()` moves (timers, fs and promises keep running): the scan sees the wall clock pass the deadline. */
	const ageWallClockWhen = (expired: () => boolean): void => {
		const realNow = Date.now;
		const spy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + (expired() ? 60_000 : 0));
		restore.push(() => spy.mockRestore());
	};

	beforeEach(async () => {
		vi.clearAllMocks();
		restore = [];
		io.onRead = null;
		mockDetectStorageLocations.mockResolvedValue([]);
		baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tus-cooldown-'));
		fakeHomedir = baseDir;
		cacheDir = path.join(baseDir, 'cache');
		sharedDir = path.join(baseDir, 'shared');
		process.env.ROOSYNC_TOOL_USAGE_CACHE_DIR = cacheDir;
		process.env.ROOSYNC_SHARED_PATH = sharedDir;
		delete process.env.ROOSYNC_TOOL_USAGE_BUDGET_MS;
		projDir = path.join(baseDir, '.claude', 'projects', 'proj');
		rooBase = path.join(baseDir, 'roo-storage');
		mockDetectStorageLocations.mockResolvedValue([rooBase]);
	});

	afterEach(async () => {
		// The clock first: a background pass that reads a jumped clock must
		// not be left running against it.
		restoreWallClockAndHooks();
		await settleToolUsageRefresh();
		delete process.env.ROOSYNC_TOOL_USAGE_CACHE_DIR;
		delete process.env.ROOSYNC_SHARED_PATH;
		delete process.env.ROOSYNC_TOOL_USAGE_BUDGET_MS;
		await fs.rm(baseDir, { recursive: true, force: true });
		fakeHomedir = realHomedir();
	});

	function restoreWallClockAndHooks(): void {
		for (const fn of restore.splice(0).reverse()) fn();
		io.onRead = null;
	}

	async function anIncompleteCache(): Promise<void> {
		const bad = await writeSession(projDir, 'bad.jsonl', [
			assistantToolUse('2026-05-20T10:00:00Z', [{ id: 'b1', name: 'Read' }]),
			userResult('b1'),
		]);
		await call(window);
		await becomeADirectory(bad);
	}

	test('a pass that ended inside the cooldown defers the next one; an old stamp re-arms it', async () => {
		await anIncompleteCache();

		// First call on the incomplete cache: a pass starts, and it cannot
		// complete either — the very case the cooldown is for.
		const first = JSON.parse((await call(window)).content[0].text);
		expect(first.rescan).toBe('started');
		await settleToolUsageRefresh();
		expect(typeof (await readCache()).last_refresh_at).toBe('string');

		const second = JSON.parse((await call(window)).content[0].text);
		expect(second.rescan).toBe('deferred');
		expect(second.state).toBe('stale');
		expect(second.files_pending).toBe(1);
		expect(second.summary).toContain('deferred');
		await settleToolUsageRefresh(); // nothing was started: returns at once.

		await writeCacheField((c) => { c.last_refresh_at = new Date(Date.now() - 10 * 60_000).toISOString(); });
		const third = JSON.parse((await call(window)).content[0].text);
		expect(third.rescan).toBe('started');
		await settleToolUsageRefresh();
	});

	test('a stamp that cannot be read as a date is no cooldown', async () => {
		await anIncompleteCache();
		await call(window);
		await settleToolUsageRefresh();

		await writeCacheField((c) => { c.last_refresh_at = 'not-a-date'; });
		const second = JSON.parse((await call(window)).content[0].text);
		expect(second.rescan).toBe('started');
		await settleToolUsageRefresh();
	});

	test('a stamp in the future is outside the cooldown: it never defers a rescan (ms#2319 review, point 3)', async () => {
		await anIncompleteCache();
		await call(window);
		await settleToolUsageRefresh();

		// A clock set back, or a cache written by a process whose clock runs
		// ahead: the stamp's age is negative, and it used to read as "inside
		// the cooldown" — every rescan deferred until that date.
		await writeCacheField((c) => { c.last_refresh_at = new Date(Date.now() + 24 * 60 * 60_000).toISOString(); });
		const next = JSON.parse((await call(window)).content[0].text);
		expect(next.rescan).toBe('started');
		await settleToolUsageRefresh();
	});

	test('the cooldown is five minutes: four minutes fifty-nine defers, five minutes one starts (ms#2319 review, point 4)', async () => {
		await anIncompleteCache();
		await call(window);
		await settleToolUsageRefresh();

		await writeCacheField((c) => { c.last_refresh_at = new Date(Date.now() - (4 * 60_000 + 59_000)).toISOString(); });
		const inside = JSON.parse((await call(window)).content[0].text);
		expect(inside.rescan).toBe('deferred');
		await settleToolUsageRefresh(); // nothing was started: returns at once.

		await writeCacheField((c) => { c.last_refresh_at = new Date(Date.now() - (5 * 60_000 + 1_000)).toISOString(); });
		const outside = JSON.parse((await call(window)).content[0].text);
		expect(outside.rescan).toBe('started');
		await settleToolUsageRefresh();
	});

	test('a cache written before the stamp re-arms one pass, then defers', async () => {
		await anIncompleteCache();
		await call(window);
		await settleToolUsageRefresh();
		await writeCacheField((c) => { delete c.last_refresh_at; });

		const first = JSON.parse((await call(window)).content[0].text);
		expect(first.rescan).toBe('started');
		await settleToolUsageRefresh();
		expect(typeof (await readCache()).last_refresh_at).toBe('string');
		const second = JSON.parse((await call(window)).content[0].text);
		expect(second.rescan).toBe('deferred');
	});

	test('a complete pass stamps its end too (save_snapshot)', async () => {
		await writeSession(projDir, 's1.jsonl', [
			assistantToolUse('2026-05-20T10:00:00Z', [{ id: 'a1', name: 'Bash' }]),
			userResult('a1'),
		]);
		await fs.mkdir(path.join(sharedDir, 'tool-usage-snapshots'), { recursive: true });
		const saved = JSON.parse((await call({ action: 'save_snapshot', start_date: '2026-05-19', end_date: '2026-05-21' })).content[0].text);
		expect(saved.status).toBe('saved');
		const c = await readCache();
		expect(typeof c.last_refresh_at).toBe('string');
		expect(typeof c.last_scan_at).toBe('string');
		// The snapshot takes no interactive budget: nothing left to re-arm.
		const after = JSON.parse((await call(window)).content[0].text);
		expect(after.rescan).toBe('none');
	});

	test('a Roo history whose read used up the budget is left to the background pass', async () => {
		const taskDir = path.join(rooBase, 'tasks', 'task-1');
		await fs.mkdir(taskDir, { recursive: true });
		const fp = path.join(taskDir, 'api_conversation_history.json');
		const history = (ids: string[]) => JSON.stringify(ids.map((id) => (
			{ role: 'assistant', ts: '2026-05-20T09:00:00Z', content: [{ type: 'tool_use', id, name: 'Bash', input: {} }] }
		)));
		await fs.writeFile(fp, history(['r1']), 'utf-8');
		const first = JSON.parse((await call(window)).content[0].text);
		expect(first.state).toBe('fresh');
		expect(first.total_tool_calls).toBe(1);

		// The file grows; the wall clock passes the deadline while it is read.
		await fs.writeFile(fp, history(['r1', 'r2']), 'utf-8');
		let read = false;
		io.onRead = (p) => { if (p === fp) read = true; };
		restore.push(() => { io.onRead = null; });
		ageWallClockWhen(() => read);

		const after = JSON.parse((await call(window)).content[0].text);
		expect(read).toBe(true); // the parser was reached: the budget check between files let it through
		expect(after.state).toBe('stale');
		expect(after.files_pending).toBe(1);
		// The parse was skipped once the read had outlived the budget: the
		// answer serves the previous measurement of the file.
		expect(after.total_tool_calls).toBe(1);
		expect(after.rescan).toBe('started');

		restoreWallClockAndHooks();
		await settleToolUsageRefresh();
		const done = JSON.parse((await call(window)).content[0].text);
		// The unbounded pass is not subject to the deadline.
		expect(done.state).toBe('fresh');
		expect(done.total_tool_calls).toBe(2);
	});

	/**
	 * Two Roo histories, nothing parsed in the foreground: the background pass
	 * reads both. Returns the cache file as it stood on disk when the pass
	 * read the SECOND one (null: no file yet) — what a killed host would leave.
	 */
	async function cacheOnDiskWhileThePassRuns(clockJumps: boolean): Promise<any> {
		for (const id of ['task-1', 'task-2']) {
			const taskDir = path.join(rooBase, 'tasks', id);
			await fs.mkdir(taskDir, { recursive: true });
			await fs.writeFile(path.join(taskDir, 'api_conversation_history.json'), JSON.stringify([
				{ role: 'assistant', ts: '2026-05-20T09:00:00Z', content: [{ type: 'tool_use', id, name: 'Bash', input: {} }] },
			]), 'utf-8');
		}
		process.env.ROOSYNC_TOOL_USAGE_BUDGET_MS = '0';
		let reads = 0;
		let onDisk: any;
		io.onRead = (p) => {
			if (!p.endsWith('api_conversation_history.json') || ++reads !== 2) return;
			onDisk = nodeFs.existsSync(cachePath()) ? JSON.parse(nodeFs.readFileSync(cachePath(), 'utf-8')) : null;
		};
		if (clockJumps) ageWallClockWhen(() => reads >= 1);
		const first = JSON.parse((await call(window)).content[0].text);
		expect(first.rescan).toBe('started');
		await settleToolUsageRefresh();
		expect(reads).toBe(2);
		restoreWallClockAndHooks();
		return onDisk;
	}

	test('a background pass saves what it has parsed as it goes, and the next pass resumes it (roo-extensions#5720)', async () => {
		const onDisk = await cacheOnDiskWhileThePassRuns(true);
		expect(Object.keys(onDisk.files)).toHaveLength(1);
		// Not the end of a pass: no stamp, so a host killed here defers nothing.
		expect(onDisk.last_refresh_at).toBeUndefined();
		expect(onDisk.last_scan_at).toBeUndefined();

		// The host is killed here: the next one finds that file, and resumes.
		await fs.writeFile(cachePath(), JSON.stringify(onDisk), 'utf-8');
		const resumed = JSON.parse((await call(window)).content[0].text);
		expect(resumed.cache_hits).toBe(1);
		expect(resumed.files_missing).toBe(1);
		expect(resumed.rescan).toBe('started');
		await settleToolUsageRefresh();
		const done = JSON.parse((await call(window)).content[0].text);
		expect(done.state).toBe('fresh');
		expect(done.total_tool_calls).toBe(2);
	});

	test('a pass shorter than the checkpoint interval writes once, at its end', async () => {
		expect(await cacheOnDiskWhileThePassRuns(false)).toBeNull();
		expect(Object.keys((await readCache()).files)).toHaveLength(2);
	});

	test('a Claude parse aborted by the deadline destroys its file stream', async () => {
		// The deadline is checked every 4096 lines: 4098 lines reach it once.
		const fp = await writeSession(projDir, 'long.jsonl', Array.from({ length: 4098 }, (_, i) => userResult(`id-${i}`)));
		await call(window);

		// The clock passes the deadline once the parser is INSIDE the file:
		// driven by the lines it has parsed, not by a timing race.
		const realParse = JSON.parse;
		let parses = 0;
		const parseSpy = vi.spyOn(JSON, 'parse').mockImplementation((text: string, reviver?: any) => {
			parses++;
			return (realParse as any)(text, reviver);
		});
		restore.push(() => parseSpy.mockRestore());
		ageWallClockWhen(() => parses >= 4000);
		const destroySpy = vi.spyOn(nodeFs.ReadStream.prototype, 'destroy');
		restore.push(() => destroySpy.mockRestore());

		await fs.appendFile(fp, '\n' + JSON.stringify(userResult('extra')), 'utf-8');
		const after = JSON.parse((await call(window)).content[0].text);
		expect(after.state).toBe('stale');
		expect(after.files_pending).toBe(1);
		// `close()` releases the readline side only — measured on Node 24, zero
		// destroy calls: the file stream stayed open until a GC nobody schedules.
		expect(destroySpy.mock.contexts.some((stream: any) => stream.path === fp)).toBe(true);
	});
});
