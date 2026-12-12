/**
 * Tests for the NEGATIVE cache entry of a file whose content cannot be
 * parsed at all (#5292).
 *
 * The measured case (ai-01, 05/12): a Roo `api_conversation_history.json`
 * truncated mid-write makes every `tool_usage_stats` call answer
 * `state: partial`, `files_missing: 1` and `rescan: started` — forever,
 * because the parse failure was never cached and the scan could never reach
 * `complete`.
 *
 * @module tools/indexing/__tests__/tool-usage-unparsable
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
let cacheDir: string;
let baseDir: string;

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

import { handleRooSyncIndexing } from '../roosync-indexing.tool.js';

/** A Roo history whose JSON is truncated mid-write (the measured case). */
const TRUNCATED_ROO_JSON = '[{"role":"assistant","ts":"2026-05-20T09:00:00Z","content":[{"type":"tool_use","id":"r1","name":"Bash"';

async function writeRooHistory(dir: string, content: string): Promise<string> {
	const taskDir = path.join(dir, 'tasks', 'task-1');
	await fs.mkdir(taskDir, { recursive: true });
	const fp = path.join(taskDir, 'api_conversation_history.json');
	await fs.writeFile(fp, content, 'utf-8');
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

async function writeSession(dir: string, file: string, entries: any[]): Promise<string> {
	await fs.mkdir(dir, { recursive: true });
	const jsonl = entries.map((e) => JSON.stringify(e)).join('\n');
	const fp = path.join(dir, file);
	await fs.writeFile(fp, jsonl, 'utf-8');
	return fp;
}

describe('tool_usage_stats — negative cache entry for an unparsable file (#5292)', () => {
	const cache = new Map();
	const ensureFresh = vi.fn().mockResolvedValue(true);
	const saveSkeleton = vi.fn();
	const setEnabled = vi.fn();
	const rebuildHandler = vi.fn();
	let rooBase: string;
	let projDir: string;

	beforeEach(async () => {
		vi.clearAllMocks();
		mockDetectStorageLocations.mockResolvedValue([]);
		baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tus-unparsable-'));
		fakeHomedir = baseDir;
		cacheDir = path.join(baseDir, 'cache');
		process.env.ROOSYNC_TOOL_USAGE_CACHE_DIR = cacheDir;
		projDir = path.join(baseDir, '.claude', 'projects', 'proj');
		rooBase = path.join(baseDir, 'roo-storage');
		mockDetectStorageLocations.mockResolvedValue([rooBase]);
	});

	afterEach(async () => {
		delete process.env.ROOSYNC_TOOL_USAGE_CACHE_DIR;
		await fs.rm(baseDir, { recursive: true, force: true });
		fakeHomedir = realHomedir();
	});

	const call = (args: any) =>
		handleRooSyncIndexing(args, cache, ensureFresh, saveSkeleton, new Set(), setEnabled, rebuildHandler);

	const args = { action: 'tool_usage_stats', start_date: '2026-05-19', end_date: '2026-05-21' };

	test('an invalid JSON file becomes a known hole: the scan completes and the state is fresh', async () => {
		await writeRooHistory(rooBase, TRUNCATED_ROO_JSON);

		const res = JSON.parse((await call(args)).content[0].text);

		// The hole is counted apart, and it is NOT a pending/missing file:
		// the scan knows the file, so `complete` is reached.
		expect(res.files_unreadable).toBe(1);
		expect(res.files_pending).toBe(0);
		expect(res.files_missing).toBe(0);
		expect(res.state).toBe('fresh');
		expect(res.as_of).not.toBeNull();
		expect(res.rescan).toBe('none');
		expect(res.total_tool_calls).toBe(0);
	});

	test('the second call hits the cache and starts no rescan (the file is not re-read)', async () => {
		await writeRooHistory(rooBase, TRUNCATED_ROO_JSON);
		await call(args);

		const second = JSON.parse((await call(args)).content[0].text);

		expect(second.cache_hits).toBe(1);
		expect(second.cache_misses).toBe(0);
		expect(second.files_unreadable).toBe(1);
		expect(second.files_pending).toBe(0);
		expect(second.files_missing).toBe(0);
		expect(second.state).toBe('fresh');
		expect(second.rescan).toBe('none');
	});

	test('a repaired file is parsed again and the hole closes', async () => {
		await writeRooHistory(rooBase, TRUNCATED_ROO_JSON);
		await call(args);

		// The writer completes the file: valid JSON, different size.
		await writeRooHistory(
			rooBase,
			JSON.stringify([
				{ role: 'assistant', ts: '2026-05-20T09:00:00Z', content: [{ type: 'tool_use', id: 'r1', name: 'Bash', input: {} }] },
			]),
		);

		const repaired = JSON.parse((await call(args)).content[0].text);

		expect(repaired.cache_misses).toBe(1);
		expect(repaired.files_unreadable).toBe(0);
		expect(repaired.files_pending).toBe(0);
		expect(repaired.files_missing).toBe(0);
		expect(repaired.state).toBe('fresh');
		expect(repaired.total_tool_calls).toBe(1);
	});

	test('a readable file next to an unparsable one is still served, and the hole is counted', async () => {
		await writeSession(projDir, 'good.jsonl', [assistantToolUse('2026-05-20T10:00:00Z', [{ id: 'g1', name: 'Edit' }])]);
		await writeRooHistory(rooBase, TRUNCATED_ROO_JSON);

		const res = JSON.parse((await call(args)).content[0].text);

		expect(res.files_unreadable).toBe(1);
		expect(res.files_pending).toBe(0);
		expect(res.files_missing).toBe(0);
		expect(res.state).toBe('fresh');
		expect(res.total_tool_calls).toBe(1);
		expect(res.tools.find((t: any) => t.tool_name === 'Edit').calls).toBe(1);
	});
});
