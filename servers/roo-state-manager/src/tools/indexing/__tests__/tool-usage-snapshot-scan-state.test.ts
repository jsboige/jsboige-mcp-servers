/**
 * jsboige-mcp-servers#2091: a snapshot says whether its scan was complete,
 * and the trend never compares one that was not.
 *
 * Before, `save_snapshot` answered `saved` without reading the scan's
 * `state`: an unbounded pass that stayed incomplete (a file nobody can read)
 * was written as a `weekly_baseline`, and `trend_report` — which selected
 * snapshots by filename only — compared it. The baseline undercounted, and
 * the next cycle read as growth.
 *
 * @module tools/indexing/__tests__/tool-usage-snapshot-scan-state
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

describe('save_snapshot and trend_report — the scan state of a snapshot (#2091)', () => {
	const cache = new Map();
	const ensureFresh = vi.fn().mockResolvedValue(true);
	const saveSkeleton = vi.fn();
	const setEnabled = vi.fn();
	const rebuildHandler = vi.fn();
	let projDir: string;
	let snapshotsDir: string;

	const call = (args: any) =>
		handleRooSyncIndexing(args, cache, ensureFresh, saveSkeleton, new Set(), setEnabled, rebuildHandler);

	const window = { action: 'tool_usage_stats', start_date: '2026-05-19', end_date: '2026-05-21' };

	/** A snapshot file as save_snapshot writes it (post-#2091: the state in the metadata). */
	async function writeSnapshot(filename: string, total: number, state?: string): Promise<void> {
		const snapshot: any = {
			total_tool_calls: total,
			unique_tools: 1,
			tools: [{ tool_name: 'Bash', calls: total, errors: 0, retries: 0 }],
			snapshot_metadata: { machine: filename.split('-')[0], captured_at: `${filename.slice(-15, -5)}T00:00:00.000Z`, snapshot_type: 'weekly_baseline' },
		};
		if (state) {
			snapshot.state = state;
			snapshot.snapshot_metadata.state = state;
		}
		await fs.writeFile(path.join(snapshotsDir, filename), JSON.stringify(snapshot, null, 2), 'utf-8');
	}

	beforeEach(async () => {
		vi.clearAllMocks();
		mockDetectStorageLocations.mockResolvedValue([]);
		baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tus-snapshot-state-'));
		fakeHomedir = baseDir;
		cacheDir = path.join(baseDir, 'cache');
		sharedDir = path.join(baseDir, 'shared');
		snapshotsDir = path.join(sharedDir, 'tool-usage-snapshots');
		await fs.mkdir(snapshotsDir, { recursive: true });
		process.env.ROOSYNC_TOOL_USAGE_CACHE_DIR = cacheDir;
		process.env.ROOSYNC_SHARED_PATH = sharedDir;
		delete process.env.ROOSYNC_TOOL_USAGE_BUDGET_MS;
		projDir = path.join(baseDir, '.claude', 'projects', 'proj');
	});

	afterEach(async () => {
		await settleToolUsageRefresh();
		delete process.env.ROOSYNC_TOOL_USAGE_CACHE_DIR;
		delete process.env.ROOSYNC_SHARED_PATH;
		delete process.env.ROOSYNC_TOOL_USAGE_BUDGET_MS;
		await fs.rm(baseDir, { recursive: true, force: true });
		fakeHomedir = realHomedir();
	});

	test('save_snapshot says saved-partial when its unbounded pass stayed incomplete', async () => {
		await writeSession(projDir, 'good.jsonl', [
			assistantToolUse('2026-05-20T10:00:00Z', [{ id: 'a1', name: 'Bash' }]),
			userResult('a1'),
		]);
		const hole = await writeSession(projDir, 'hole.jsonl', [
			assistantToolUse('2026-05-20T11:00:00Z', [{ id: 'h1', name: 'Grep' }]),
			userResult('h1'),
		]);
		await becomeADirectory(hole);

		const result = await call({ action: 'save_snapshot', start_date: '2026-05-19', end_date: '2026-05-21' });
		expect(result.isError, result.content?.[0]?.text).toBe(false);
		const saved = JSON.parse(result.content[0].text);
		expect(saved.status).toBe('saved-partial');
		expect(saved.state).toBe('partial');
		expect(saved.files_pending).toBe(1);
		expect(saved.files_missing).toBe(1);
		expect(saved.total_tool_calls).toBe(1);

		const snapshot = JSON.parse(await fs.readFile(saved.path, 'utf-8'));
		expect(snapshot.state).toBe('partial');
		expect(snapshot.snapshot_metadata.snapshot_type).toBe('partial_measurement');
		expect(snapshot.snapshot_metadata.state).toBe('partial');
		// No complete scan has finished on this cache: as_of is null, not a date.
		expect(snapshot.snapshot_metadata.as_of).toBeNull();
	});

	test('save_snapshot on a complete scan stays saved / weekly_baseline, with the state carried', async () => {
		await writeSession(projDir, 's1.jsonl', [
			assistantToolUse('2026-05-20T10:00:00Z', [{ id: 'a1', name: 'Bash' }]),
			userResult('a1'),
		]);
		const result = await call({ action: 'save_snapshot', start_date: '2026-05-19', end_date: '2026-05-21' });
		const saved = JSON.parse(result.content[0].text);
		expect(saved.status).toBe('saved');
		expect(saved.state).toBe('fresh');
		const snapshot = JSON.parse(await fs.readFile(saved.path, 'utf-8'));
		expect(snapshot.snapshot_metadata.snapshot_type).toBe('weekly_baseline');
		expect(snapshot.snapshot_metadata.state).toBe('fresh');
	});

	// ms#2319 review, point 2: the file name is per machine and per day, so two
	// save_snapshot the same day write the same file. A partial scan replacing a
	// complete snapshot took the seat's comparison point for the week away.
	const todaysSnapshot = () => `${os.hostname().toLowerCase()}-${new Date().toISOString().slice(0, 10)}.json`;
	const save = () => call({ action: 'save_snapshot', start_date: '2026-05-19', end_date: '2026-05-21' });
	/** One readable transcript, plus one nobody can read: the pass cannot complete. */
	const anIncompleteDay = async (): Promise<void> => {
		await writeSession(projDir, 'good.jsonl', [
			assistantToolUse('2026-05-20T10:00:00Z', [{ id: 'a1', name: 'Bash' }]),
			userResult('a1'),
		]);
		const hole = await writeSession(projDir, 'hole.jsonl', [
			assistantToolUse('2026-05-20T11:00:00Z', [{ id: 'h1', name: 'Grep' }]),
			userResult('h1'),
		]);
		await becomeADirectory(hole);
	};

	test('a partial scan never replaces the complete snapshot of the same day: the file stays, the answer says so', async () => {
		await writeSession(projDir, 'good.jsonl', [
			assistantToolUse('2026-05-20T10:00:00Z', [{ id: 'a1', name: 'Bash' }, { id: 'a2', name: 'Read' }]),
			userResult('a1'),
			userResult('a2'),
		]);
		const first = JSON.parse((await save()).content[0].text);
		expect(first.status).toBe('saved');
		const complete = await fs.readFile(first.path, 'utf-8');

		// The day goes on: a transcript nobody can read appears.
		const hole = await writeSession(projDir, 'hole.jsonl', [
			assistantToolUse('2026-05-20T12:00:00Z', [{ id: 'h1', name: 'Grep' }]),
			userResult('h1'),
		]);
		await becomeADirectory(hole);

		const second = JSON.parse((await save()).content[0].text);
		expect(second.status).toBe('saved-partial');
		expect(second.state).toBe('partial');
		expect(second.filename).toBe(first.filename);
		// The measurement of the partial pass is still answered…
		expect(second.total_tool_calls).toBe(2);
		// …but it is not what the day keeps: the complete snapshot is intact, byte for byte.
		expect(await fs.readFile(second.path, 'utf-8')).toBe(complete);
		const kept = JSON.parse(complete).snapshot_metadata;
		expect(second.kept_existing).toEqual({ filename: first.filename, state: 'fresh', captured_at: kept.captured_at });
		expect(second.note).toContain('Kept the complete snapshot');
	});

	test('a same-day snapshot from before #2091 (no state) is read as complete, and kept', async () => {
		const today = todaysSnapshot();
		await writeSnapshot(today, 100); // no state: legacy, complete — as trend_report reads it
		await anIncompleteDay();

		const saved = JSON.parse((await save()).content[0].text);
		expect(saved.status).toBe('saved-partial');
		expect(saved.filename).toBe(today);
		const onDisk = JSON.parse(await fs.readFile(path.join(snapshotsDir, today), 'utf-8'));
		expect(onDisk.total_tool_calls).toBe(100);
		expect(onDisk.snapshot_metadata.snapshot_type).toBe('weekly_baseline');
		expect(saved.kept_existing).toEqual({ filename: today, state: 'fresh', captured_at: onDisk.snapshot_metadata.captured_at });
	});

	test('a partial scan still replaces a partial snapshot of the same day; nothing is reported kept', async () => {
		const today = todaysSnapshot();
		await writeSnapshot(today, 50, 'partial');
		await anIncompleteDay();

		const saved = JSON.parse((await save()).content[0].text);
		expect(saved.status).toBe('saved-partial');
		expect(saved.kept_existing).toBeNull();
		expect(saved.note).toBeUndefined();
		const onDisk = JSON.parse(await fs.readFile(path.join(snapshotsDir, today), 'utf-8'));
		expect(onDisk.total_tool_calls).toBe(1);
		expect(onDisk.snapshot_metadata.state).toBe('partial');
	});

	test('a complete scan replaces a partial snapshot of the same day: the day ends comparable', async () => {
		const today = todaysSnapshot();
		await writeSnapshot(today, 50, 'partial');
		await writeSession(projDir, 'good.jsonl', [
			assistantToolUse('2026-05-20T10:00:00Z', [{ id: 'a1', name: 'Bash' }]),
			userResult('a1'),
		]);

		const saved = JSON.parse((await save()).content[0].text);
		expect(saved.status).toBe('saved');
		expect(saved.kept_existing).toBeNull();
		const onDisk = JSON.parse(await fs.readFile(path.join(snapshotsDir, today), 'utf-8'));
		expect(onDisk.total_tool_calls).toBe(1);
		expect(onDisk.snapshot_metadata.state).toBe('fresh');
	});

	test('trend_report compares around a partial snapshot and names it', async () => {
		await writeSnapshot('seat-2026-05-13.json', 100); // before #2091: no state — legacy, compared
		await writeSnapshot('seat-2026-05-20.json', 50, 'partial'); // undercounts: not a comparison point
		await writeSnapshot('seat-2026-05-27.json', 120);

		const report = (await call({ action: 'trend_report' })).content[0].text;
		expect(report).toContain('comparing seat-2026-05-13.json → seat-2026-05-27.json');
		expect(report).toContain('| Total calls | 100 | 120 | ↑+20 |');
		// The skipped one is named, with its state — not silently dropped.
		expect(report).toContain('Not comparable (scan state, #2091):** seat-2026-05-20.json (state=partial)');
		expect(report).toContain('- seat-2026-05-20.json');
	});

	test('trend_report (fleet) compares each machine around its partial snapshot', async () => {
		await writeSnapshot('alpha-2026-05-13.json', 100);
		await writeSnapshot('alpha-2026-05-20.json', 110);
		await writeSnapshot('alpha-2026-05-27.json', 60, 'partial');
		await writeSnapshot('beta-2026-05-20.json', 200);
		await writeSnapshot('beta-2026-05-27.json', 210);

		const report = (await call({ action: 'trend_report', fleet: true })).content[0].text;
		expect(report).toContain('alpha-2026-05-13.json → alpha-2026-05-20.json | 100 | 110 | ↑+10');
		expect(report).toContain('beta-2026-05-20.json → beta-2026-05-27.json | 200 | 210 | ↑+10');
		expect(report).toContain('Not comparable (scan state, #2091):** alpha-2026-05-27.json (state=partial)');
		// Fleet delta over the comparable set: 300 → 320, the partial 60 left out.
		expect(report).toContain('| Total calls | 300 | 320 | ↑+20 |');
	});

	test('trend_report with only partial snapshots refuses the comparison instead of inventing one', async () => {
		await writeSnapshot('seat-2026-05-20.json', 50, 'partial');
		await writeSnapshot('seat-2026-05-27.json', 55, 'partial');

		const result = await call({ action: 'trend_report' });
		expect(result.isError).toBe(false);
		const report = result.content[0].text;
		expect(report).toContain('No comparable snapshot');
		expect(report).not.toContain('| Total calls |');
		expect(report).toContain('seat-2026-05-20.json (state=partial)');
	});

	// roo-extensions#6053: the tail two overlapping writes left behind one seat's
	// file (complete JSON, then the end of a longer document) failed the report
	// of the whole fleet.
	const damage = async (filename: string): Promise<void> => {
		const fp = path.join(snapshotsDir, filename);
		await fs.writeFile(fp, `${await fs.readFile(fp, 'utf-8')}me": "Grep" } ] }`, 'utf-8');
	};

	test('trend_report (fleet) compares around a damaged file and names it', async () => {
		await writeSnapshot('alpha-2026-05-13.json', 100);
		await writeSnapshot('alpha-2026-05-20.json', 999);
		await damage('alpha-2026-05-20.json');
		await writeSnapshot('alpha-2026-05-27.json', 110);
		await writeSnapshot('beta-2026-05-20.json', 200);
		await writeSnapshot('beta-2026-05-27.json', 210);

		const result = await call({ action: 'trend_report', fleet: true });
		expect(result.isError, result.content?.[0]?.text).toBe(false);
		const report = result.content[0].text;
		expect(report).toContain('alpha-2026-05-13.json → alpha-2026-05-27.json | 100 | 110 | ↑+10');
		expect(report).toContain('| Total calls | 300 | 320 | ↑+20 |');
		expect(report).toContain('alpha-2026-05-20.json (state=unreadable)');
	});

	test('trend_report (one machine) compares around a damaged file and names it', async () => {
		await writeSnapshot('seat-2026-05-13.json', 100);
		await writeSnapshot('seat-2026-05-20.json', 120);
		await writeSnapshot('seat-2026-05-27.json', 999);
		await damage('seat-2026-05-27.json');

		const result = await call({ action: 'trend_report' });
		expect(result.isError, result.content?.[0]?.text).toBe(false);
		expect(result.content[0].text).toContain('comparing seat-2026-05-13.json → seat-2026-05-20.json');
		expect(result.content[0].text).toContain('seat-2026-05-27.json (state=unreadable)');
	});

	test('save_snapshot never writes into the file of the day: it replaces it whole, and leaves nothing beside it', async () => {
		const today = todaysSnapshot();
		// A second name on the same file: a write in place would show through it.
		const witness = path.join(baseDir, 'witness.json');
		await writeSnapshot(today, 50, 'partial');
		const before = await fs.readFile(path.join(snapshotsDir, today), 'utf-8');
		await fs.link(path.join(snapshotsDir, today), witness);
		await writeSession(projDir, 'good.jsonl', [
			assistantToolUse('2026-05-20T10:00:00Z', [{ id: 'a1', name: 'Bash' }]),
			userResult('a1'),
		]);

		expect(JSON.parse((await save()).content[0].text).status).toBe('saved');
		expect(JSON.parse(await fs.readFile(path.join(snapshotsDir, today), 'utf-8')).total_tool_calls).toBe(1);
		expect(await fs.readFile(witness, 'utf-8')).toBe(before);
		expect(await fs.readdir(snapshotsDir)).toEqual([today]);
	});
});
