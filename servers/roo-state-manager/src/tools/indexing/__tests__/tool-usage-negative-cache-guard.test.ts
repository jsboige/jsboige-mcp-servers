/**
 * Guard test for the NEGATIVE cache entry (#5292, review ai-01 12/12).
 *
 * The negative cache entry is written for ONE reason only: the bytes of this
 * version of the file cannot be parsed at all. Two other failures look alike
 * from the outside and must stay FAIL-OPEN (nothing cached):
 *
 *  - an I/O error (the file may become readable);
 *  - a budget cut (transient — the background pass retries).
 *
 * Nothing in the suite kept that ranking: the two mutations that also write a
 * negative entry for these two cases pass the whole suite. This file is the
 * guard that kills them.
 *
 * @module tools/indexing/__tests__/tool-usage-negative-cache-guard
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

const state = vi.hoisted(() => ({
	/** Paths whose read must fail with an I/O error. */
	ioErrorPaths: new Set<string>(),
	/** Every path `readFile` was asked for (proof that a read was attempted). */
	readCalls: [] as string[],
	/** Fake the line reader (the budget cut has to happen INSIDE a file). */
	fakeReader: false,
	fakeLines: [] as string[],
	/** Frozen clock: the deadline is computed on it, then jumped. */
	now: 1_700_000_000_000,
	/** Set when the parse of a file starts (the fake reader). */
	flipped: false,
}));

const { mockDetectStorageLocations } = vi.hoisted(() => ({
	mockDetectStorageLocations: vi.fn(),
}));

const realHomedir = os.homedir;
let fakeHomedir: string;
let cacheDir: string;
let baseDir: string;
let projDir: string;
let rooBase: string;

/**
 * `fs/promises` is mocked so that ONE path can fail with an I/O error
 * (EIO) and so that every read is recorded — the record is what proves the
 * scan really tried to read the file (a test that never reads anything would
 * pass for the wrong reason).
 */
vi.mock('fs/promises', async (importOriginal) => {
	const actual = await importOriginal<typeof import('fs/promises')>();
	const readFile = (actual as any).readFile;
	return {
		...(actual as any),
		default: actual,
		readFile: async (p: any, ...rest: any[]) => {
			const key = String(p);
			state.readCalls.push(key);
			if (state.ioErrorPaths.has(key)) {
				const err: any = new Error(`EIO: simulated I/O error, read '${key}'`);
				err.code = 'EIO';
				throw err;
			}
			return readFile(p, ...rest);
		},
	};
});

/**
 * The line reader is faked only for the budget test: the cut has to happen
 * INSIDE a file (the check runs every 4096 lines), and the fake is also the
 * signal that tells the frozen clock the parse has started — so the deadline
 * (computed BEFORE the parse) is already passed when the check runs.
 */
vi.mock('readline', async (importOriginal) => {
	const actual = await importOriginal<typeof import('readline')>();
	const realCreateInterface = (actual as any).createInterface;
	return {
		...(actual as any),
		default: actual,
		createInterface: (opts: any) => {
			if (!state.fakeReader) return realCreateInterface(opts);
			state.flipped = true;
			return {
				async *[Symbol.asyncIterator]() {
					for (const line of state.fakeLines) yield line;
				},
				close() { /* the real interface is not open on a fake stream */ },
			};
		},
	};
});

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

/** A valid Roo history (its content is irrelevant: the read is what fails). */
const VALID_ROO_JSON = JSON.stringify([
	{ role: 'assistant', ts: '2026-05-20T09:00:00Z', content: [{ type: 'tool_use', id: 'r1', name: 'Bash', input: {} }] },
]);

async function writeRooHistory(dir: string, content: string): Promise<string> {
	const taskDir = path.join(dir, 'tasks', 'task-1');
	await fs.mkdir(taskDir, { recursive: true });
	const fp = path.join(taskDir, 'api_conversation_history.json');
	await fs.writeFile(fp, content, 'utf-8');
	return fp;
}

async function writeSession(dir: string, file: string, entries: any[]): Promise<string> {
	await fs.mkdir(dir, { recursive: true });
	const jsonl = entries.map((e) => JSON.stringify(e)).join('\n');
	const fp = path.join(dir, file);
	await fs.writeFile(fp, jsonl, 'utf-8');
	return fp;
}

/** The cache file the scan writes (`ROOSYNC_TOOL_USAGE_CACHE_DIR` + hostname). */
function cacheFilePath(): string {
	return path.join(cacheDir, `tool-usage-cache-${os.hostname()}.json`);
}

/** The cache as it is ON DISK, or null when the scan wrote nothing. */
async function readCache(): Promise<any | null> {
	try {
		return JSON.parse(await fs.readFile(cacheFilePath(), 'utf-8'));
	} catch {
		return null;
	}
}

describe('tool_usage_stats — the negative cache entry is written for a PARSE failure only (#5292)', () => {
	const cache = new Map();
	const ensureFresh = vi.fn().mockResolvedValue(true);
	const saveSkeleton = vi.fn();
	const setEnabled = vi.fn();
	const rebuildHandler = vi.fn();

	beforeEach(async () => {
		vi.clearAllMocks();
		state.ioErrorPaths.clear();
		state.readCalls.length = 0;
		state.fakeReader = false;
		state.fakeLines = [];
		state.flipped = false;
		mockDetectStorageLocations.mockResolvedValue([]);
		baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tus-guard-'));
		fakeHomedir = baseDir;
		cacheDir = path.join(baseDir, 'cache');
		process.env.ROOSYNC_TOOL_USAGE_CACHE_DIR = cacheDir;
		projDir = path.join(baseDir, '.claude', 'projects', 'proj');
		rooBase = path.join(baseDir, 'roo-storage');
	});

	afterEach(async () => {
		delete process.env.ROOSYNC_TOOL_USAGE_CACHE_DIR;
		delete process.env.ROOSYNC_TOOL_USAGE_BUDGET_MS;
		vi.restoreAllMocks();
		await settleToolUsageRefresh();
		await fs.rm(baseDir, { recursive: true, force: true });
		fakeHomedir = realHomedir();
	});

	const call = (args: any) =>
		handleRooSyncIndexing(args, cache, ensureFresh, saveSkeleton, new Set(), setEnabled, rebuildHandler);

	const args = { action: 'tool_usage_stats', start_date: '2026-05-19', end_date: '2026-05-21' };

	test('an I/O error writes NO negative entry: the file stays a hole to retry', async () => {
		mockDetectStorageLocations.mockResolvedValue([rooBase]);
		const fp = await writeRooHistory(rooBase, VALID_ROO_JSON);
		state.ioErrorPaths.add(fp);

		const res = JSON.parse((await call(args)).content[0].text);

		// The scan really read the file — and the read failed.
		expect(state.readCalls).toContain(fp);
		// An I/O error is not a parse failure: the file is neither pending nor
		// missing, it is simply unknown again.
		expect(res.files_unreadable).toBe(0);
		expect(res.files_pending).toBe(1);
		expect(res.files_missing).toBe(1);
		// Nothing was cached for it — not even a negative entry.
		await settleToolUsageRefresh();
		const onDisk = await readCache();
		expect(onDisk?.files?.[fp]).toBeUndefined();
	});

	test('a budget cut writes NO negative entry: the file is retried, not declared unreadable', async () => {
		mockDetectStorageLocations.mockResolvedValue([]);
		const jsonl = await writeSession(projDir, 'session.jsonl', [
			{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'g1', name: 'Edit', input: {} }] }, timestamp: '2026-05-20T10:00:00Z' },
		]);
		// The cut must happen INSIDE the file: the check runs every 4096 lines.
		state.fakeReader = true;
		state.fakeLines = Array.from({ length: 4096 }, () => JSON.stringify({ type: 'user', message: { role: 'user', content: 'x' } }));
		// A huge budget: the pre-check before the file cannot cut it off — only
		// the check inside the file can, once the frozen clock has jumped.
		process.env.ROOSYNC_TOOL_USAGE_BUDGET_MS = '1000000000';
		vi.spyOn(Date, 'now').mockImplementation(() => (state.flipped ? state.now + 2_000_000_000 : state.now));

		const res = JSON.parse((await call(args)).content[0].text);

		// The file was parsed (a cache miss) and the cut happened inside it.
		expect(res.cache_misses).toBe(1);
		expect(state.flipped).toBe(true);
		// A budget cut is transient: the file is neither unreadable nor served.
		expect(res.files_unreadable).toBe(0);
		expect(res.files_pending).toBe(1);
		expect(res.files_missing).toBe(1);
		// Nothing negative was written for it.
		await settleToolUsageRefresh();
		const onDisk = await readCache();
		expect(onDisk?.files?.[jsonl]?.unparsable).toBeUndefined();
	});
});
