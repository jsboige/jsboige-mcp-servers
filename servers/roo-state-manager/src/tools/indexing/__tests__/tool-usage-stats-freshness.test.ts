/**
 * Tests for the freshness contract of tool_usage_stats (#5108).
 *
 * A cold scan that does not fit the client budget must no longer be served as
 * if it were a complete measurement: the call returns what the cache actually
 * holds (`state`, `as_of`, `files_pending`) and finishes the pass in the
 * background. `save_snapshot` stays unbounded — a snapshot is a measurement.
 *
 * @module tools/indexing/__tests__/tool-usage-stats-freshness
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

function userResult(toolUseId: string, isError = false): any {
	return {
		type: 'user',
		message: {
			role: 'user',
			content: [{ type: 'tool_result', tool_use_id: toolUseId, is_error: isError, content: isError ? 'fail' : 'ok' }],
		},
	};
}

describe('tool_usage_stats — freshness contract (#5108)', () => {
	const cache = new Map();
	const ensureFresh = vi.fn().mockResolvedValue(true);
	const saveSkeleton = vi.fn();
	const setEnabled = vi.fn();
	const rebuildHandler = vi.fn();
	let projDir: string;

	const call = (args: any) =>
		handleRooSyncIndexing(args, cache, ensureFresh, saveSkeleton, new Set(), setEnabled, rebuildHandler);

	const window = { action: 'tool_usage_stats', start_date: '2026-05-19', end_date: '2026-05-21' };

	beforeEach(async () => {
		vi.clearAllMocks();
		mockDetectStorageLocations.mockResolvedValue([]);
		baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tus-freshness-test-'));
		fakeHomedir = baseDir;
		cacheDir = path.join(baseDir, 'cache');
		sharedDir = path.join(baseDir, 'shared');
		process.env.ROOSYNC_TOOL_USAGE_CACHE_DIR = cacheDir;
		process.env.ROOSYNC_SHARED_PATH = sharedDir;
		delete process.env.ROOSYNC_TOOL_USAGE_BUDGET_MS;
		projDir = path.join(baseDir, '.claude', 'projects', 'proj');
	});

	afterEach(async () => {
		// A background rescan may still be running: let it finish before its dirs vanish.
		await settleToolUsageRefresh();
		delete process.env.ROOSYNC_TOOL_USAGE_CACHE_DIR;
		delete process.env.ROOSYNC_SHARED_PATH;
		delete process.env.ROOSYNC_TOOL_USAGE_BUDGET_MS;
		await fs.rm(baseDir, { recursive: true, force: true });
		fakeHomedir = realHomedir();
	});

	test('a scan that fits the budget publishes state=fresh with an as_of', async () => {
		await writeSession(projDir, 's1.jsonl', [
			assistantToolUse('2026-05-20T10:00:00Z', [{ id: 'a1', name: 'Bash' }]),
			userResult('a1'),
		]);

		const parsed = JSON.parse((await call(window)).content[0].text);
		expect(parsed.state).toBe('fresh');
		expect(parsed.files_pending).toBe(0);
		expect(parsed.files_missing).toBe(0);
		expect(parsed.rescan).toBe('none');
		expect(parsed.as_of).toMatch(/^\d{4}-\d{2}-\d{2}T/);
		expect(parsed.total_tool_calls).toBe(1);
	});

	test('budget exhausted with an outdated entry: serves the cached aggregate as stale, then the rescan refreshes it', async () => {
		const fp = await writeSession(projDir, 's1.jsonl', [
			assistantToolUse('2026-05-20T10:00:00Z', [{ id: 'a1', name: 'Bash' }]),
			userResult('a1'),
		]);
		const first = JSON.parse((await call(window)).content[0].text);
		expect(first.state).toBe('fresh');
		expect(first.total_tool_calls).toBe(1);

		// The file grows; a zero budget makes this call parse nothing.
		await fs.appendFile(fp, '\n' + JSON.stringify(assistantToolUse('2026-05-20T11:00:00Z', [{ id: 'a2', name: 'Read' }])), 'utf-8');
		await fs.appendFile(fp, '\n' + JSON.stringify(userResult('a2')), 'utf-8');
		process.env.ROOSYNC_TOOL_USAGE_BUDGET_MS = '0';

		const stale = JSON.parse((await call(window)).content[0].text);
		expect(stale.state).toBe('stale');
		expect(stale.files_pending).toBe(1);
		expect(stale.files_missing).toBe(0);
		expect(stale.rescan).toBe('started');
		// What is served is the PREVIOUS measurement, not a half-parsed file.
		expect(stale.total_tool_calls).toBe(1);

		await settleToolUsageRefresh();
		const refreshed = JSON.parse((await call(window)).content[0].text);
		expect(refreshed.state).toBe('fresh');
		expect(refreshed.rescan).toBe('none');
		expect(refreshed.total_tool_calls).toBe(2);
	});

	test('budget exhausted with a never-seen file: state=partial says the total undercounts', async () => {
		await writeSession(projDir, 's1.jsonl', [
			assistantToolUse('2026-05-20T10:00:00Z', [{ id: 'a1', name: 'Bash' }]),
			userResult('a1'),
		]);
		await call(window);

		await writeSession(projDir, 's2.jsonl', [
			assistantToolUse('2026-05-20T12:00:00Z', [{ id: 'b1', name: 'Grep' }]),
			userResult('b1'),
		]);
		process.env.ROOSYNC_TOOL_USAGE_BUDGET_MS = '0';

		const partial = JSON.parse((await call(window)).content[0].text);
		expect(partial.state).toBe('partial');
		expect(partial.files_pending).toBe(1);
		expect(partial.files_missing).toBe(1);
		expect(partial.total_tool_calls).toBe(1);

		await settleToolUsageRefresh();
		const refreshed = JSON.parse((await call(window)).content[0].text);
		expect(refreshed.state).toBe('fresh');
		expect(refreshed.total_tool_calls).toBe(2);
	});

	test('budget exhausted with no cache at all: state=computing serves no numbers', async () => {
		await writeSession(projDir, 's1.jsonl', [
			assistantToolUse('2026-05-20T10:00:00Z', [{ id: 'a1', name: 'Bash' }]),
			userResult('a1'),
		]);
		process.env.ROOSYNC_TOOL_USAGE_BUDGET_MS = '0';

		const computing = JSON.parse((await call(window)).content[0].text);
		expect(computing.state).toBe('computing');
		expect(computing.total_tool_calls).toBe(0);
		expect(computing.as_of).toBeNull();
		expect(computing.rescan).toBe('started');

		await settleToolUsageRefresh();
		const refreshed = JSON.parse((await call(window)).content[0].text);
		expect(refreshed.state).toBe('fresh');
		expect(refreshed.total_tool_calls).toBe(1);
	});

	test('save_snapshot ignores the interactive budget: it writes a complete measurement', async () => {
		await writeSession(projDir, 's1.jsonl', [
			assistantToolUse('2026-05-20T10:00:00Z', [{ id: 'a1', name: 'Bash' }]),
			userResult('a1'),
			assistantToolUse('2026-05-20T10:01:00Z', [{ id: 'a2', name: 'Read' }]),
			userResult('a2', true),
		]);
		process.env.ROOSYNC_TOOL_USAGE_BUDGET_MS = '0';
		// save_snapshot writes into <shared>/tool-usage-snapshots; the store trunk
		// is expected to exist on a seat, so the test creates it.
		await fs.mkdir(path.join(sharedDir, 'tool-usage-snapshots'), { recursive: true });

		const result = await call({ action: 'save_snapshot', start_date: '2026-05-19', end_date: '2026-05-21' });
		expect(result.isError, result.content?.[0]?.text).toBe(false);
		const saved = JSON.parse(result.content[0].text);
		expect(saved.status).toBe('saved');

		const snapshot = JSON.parse(await fs.readFile(saved.path, 'utf-8'));
		expect(snapshot.state).toBe('fresh');
		expect(snapshot.total_tool_calls).toBe(2);
	});
});
