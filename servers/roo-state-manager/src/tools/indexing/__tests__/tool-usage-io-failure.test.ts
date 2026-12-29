/**
 * jsboige-mcp-servers#2093: a file whose parse fails for an I/O reason (it
 * moved, or became unreadable, between discovery and the read) used to drop
 * its contribution to ZERO while the answer claimed `state: 'stale'` — the
 * label whose contract is "full coverage, lagging entries". Only a budget
 * expiry re-absorbed the cached aggregates. Now any parse failure serves what
 * was last measured for that file; the entry stays outdated, so the file
 * still counts in `files_pending` and the background pass re-reads it.
 *
 * The I/O failure is produced by replacing the file with a DIRECTORY: `stat`
 * succeeds (discovery sees it, with a size that differs from the cached
 * entry), the read fails with EISDIR on both parsers (measured on Node 24,
 * myia-web2) — no permissions, no OS-dependent chmod.
 *
 * @module tools/indexing/__tests__/tool-usage-io-failure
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

describe('tool_usage_stats — an I/O failure keeps the cached aggregates (#2093)', () => {
	const cache = new Map();
	const ensureFresh = vi.fn().mockResolvedValue(true);
	const saveSkeleton = vi.fn();
	const setEnabled = vi.fn();
	const rebuildHandler = vi.fn();
	let projDir: string;
	let rooBase: string;

	const call = (args: any) =>
		handleRooSyncIndexing(args, cache, ensureFresh, saveSkeleton, new Set(), setEnabled, rebuildHandler);

	const window = { action: 'tool_usage_stats', start_date: '2026-05-19', end_date: '2026-05-21' };

	beforeEach(async () => {
		vi.clearAllMocks();
		mockDetectStorageLocations.mockResolvedValue([]);
		baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tus-io-failure-'));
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
		await settleToolUsageRefresh();
		delete process.env.ROOSYNC_TOOL_USAGE_CACHE_DIR;
		delete process.env.ROOSYNC_SHARED_PATH;
		delete process.env.ROOSYNC_TOOL_USAGE_BUDGET_MS;
		await fs.rm(baseDir, { recursive: true, force: true });
		fakeHomedir = realHomedir();
	});

	test('a Claude transcript that cannot be read is served from its cached entry, as stale', async () => {
		const good = await writeSession(projDir, 'good.jsonl', [
			assistantToolUse('2026-05-20T10:00:00Z', [{ id: 'a1', name: 'Bash' }]),
			userResult('a1'),
		]);
		const bad = await writeSession(projDir, 'bad.jsonl', [
			assistantToolUse('2026-05-20T10:05:00Z', [{ id: 'b1', name: 'Read' }]),
			userResult('b1'),
			assistantToolUse('2026-05-20T10:06:00Z', [{ id: 'b2', name: 'Read' }]),
			userResult('b2'),
		]);
		const first = JSON.parse((await call(window)).content[0].text);
		expect(first.state).toBe('fresh');
		expect(first.total_tool_calls).toBe(3);

		await becomeADirectory(bad);
		const after = JSON.parse((await call(window)).content[0].text);
		expect(after.state).toBe('stale');
		expect(after.files_pending).toBe(1);
		expect(after.files_missing).toBe(0);
		expect(after.files_unreadable).toBe(0);
		// The failure costs the file its LAG, not its whole measurement.
		expect(after.total_tool_calls).toBe(3);
		expect(after.tools.find((t: any) => t.tool_name === 'Read').calls).toBe(2);
		expect(after.tools.find((t: any) => t.tool_name === 'Bash').calls).toBe(1);
		expect(after.rescan).toBe('started');

		await settleToolUsageRefresh();
		// The background pass fails on the same read: the entry is still
		// outdated, and still what the next call serves.
		const again = JSON.parse((await call(window)).content[0].text);
		expect(again.state).toBe('stale');
		expect(again.files_pending).toBe(1);
		expect(again.total_tool_calls).toBe(3);
		expect(good).toBeTruthy();
	});

	test('a Roo history that cannot be read is served from its cached entry, as stale', async () => {
		const taskDir = path.join(rooBase, 'tasks', 'task-1');
		await fs.mkdir(taskDir, { recursive: true });
		const fp = path.join(taskDir, 'api_conversation_history.json');
		await fs.writeFile(fp, JSON.stringify([
			{ role: 'assistant', ts: '2026-05-20T09:00:00Z', content: [{ type: 'tool_use', id: 'r1', name: 'Bash', input: {} }] },
		]), 'utf-8');
		const first = JSON.parse((await call(window)).content[0].text);
		expect(first.state).toBe('fresh');
		expect(first.total_tool_calls).toBe(1);

		await becomeADirectory(fp);
		const after = JSON.parse((await call(window)).content[0].text);
		expect(after.state).toBe('stale');
		expect(after.files_pending).toBe(1);
		expect(after.files_missing).toBe(0);
		expect(after.total_tool_calls).toBe(1);
	});

	test('a file with no cached entry at all stays a coverage hole (partial)', async () => {
		await writeSession(projDir, 'good.jsonl', [
			assistantToolUse('2026-05-20T10:00:00Z', [{ id: 'a1', name: 'Bash' }]),
			userResult('a1'),
		]);
		await call(window);

		const hole = await writeSession(projDir, 'hole.jsonl', [
			assistantToolUse('2026-05-20T11:00:00Z', [{ id: 'h1', name: 'Grep' }]),
			userResult('h1'),
		]);
		await becomeADirectory(hole);
		const after = JSON.parse((await call(window)).content[0].text);
		expect(after.state).toBe('partial');
		expect(after.files_pending).toBe(1);
		expect(after.files_missing).toBe(1);
		expect(after.total_tool_calls).toBe(1);
	});
});
