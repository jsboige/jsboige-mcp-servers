/**
 * roo-extensions#5655 — one host watches several workspaces.
 *
 * The acceptance test, from the issue: "two workspaces where the first one fails
 * and the second one is still refreshed". The rest pins what that costs: the
 * list syntax (one value unchanged), one state file per workspace, and a state
 * that follows its workspace when the list changes shape.
 */
import { describe, test, expect, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, dirname, join } from 'path';
import type { WsIndexWriterReport } from '../ws-index-writer.js';
import {
	readWsRefreshState,
	writeWsRefreshState,
	startWsRefreshLoop,
	stopWsRefreshLoop,
	type WsRefreshCheckDeps,
	type WsRefreshState,
} from '../ws-refresh-loop.js';
import {
	adoptWsRefreshState,
	buildWsRefreshLoopConfig,
	parseWsRefreshTargets,
	wsRefreshStatePathFor,
	type WsRefreshWiring,
} from '../ws-refresh-targets.js';
// @ts-expect-error The independent Node CLI is plain JavaScript.
import { combineVerdicts, statePathFor } from '../../../../scripts/probe-ws-refresh.mjs';

const HEAD = 'a'.repeat(40);
const tempDirs: string[] = [];

afterEach(() => {
	stopWsRefreshLoop();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), 'ws-refresh-multi-'));
	tempDirs.push(dir);
	return dir;
}

function report(elapsedMs = 5_000, chunksReused = 0): WsIndexWriterReport {
	return {
		status: 'success', files_indexed: 1, files_removed: 0, points_written: 1,
		points_deleted: 0, chunks_reused: chunksReused, elapsed_ms: elapsedMs,
	} as WsIndexWriterReport;
}

function target(dir: string, name: string, runWriter: () => Promise<WsIndexWriterReport>): WsRefreshCheckDeps {
	return {
		workspaceRoot: join(dir, name),
		writer: `seat:${name}`,
		hashPathPrefix: join(dir, name),
		pollSeconds: 120,
		statePath: join(dir, `${name}.json`),
		readHead: async () => HEAD,
		runWriter,
	};
}

/** Starts the loop on manual timers; `round()` runs one tick to its next arming. */
function startOnManualTimers(dir: string, targets: WsRefreshCheckDeps[], log?: (m: string) => void) {
	const queue: Array<() => void> = [];
	const [first, ...moreWorkspaces] = targets;
	const loop = startWsRefreshLoop({
		...first,
		moreWorkspaces,
		log,
		leasePath: join(dir, 'loop.lock'),
		schedule: (fn) => { queue.push(fn); return queue.length; },
		cancel: () => {},
	});
	const round = async () => {
		queue.shift()!();
		await vi.waitFor(() => expect(queue.length).toBe(1));
	};
	return { loop, queue, round };
}

describe('ws-refresh loop with several workspaces (#5655)', () => {
	test('the first workspace fails, the second one is still refreshed, each with its own state', async () => {
		const dir = tempDir();
		const calls: string[] = [];
		const targets = [
			target(dir, 'broken', async () => { calls.push('broken'); throw new Error('embedding endpoint down'); }),
			target(dir, 'healthy', async () => { calls.push('healthy'); return report(); }),
		];
		const { round } = startOnManualTimers(dir, targets);
		await round();

		expect(calls).toEqual(['broken', 'healthy']);
		const broken = readWsRefreshState(targets[0].statePath!);
		const healthy = readWsRefreshState(targets[1].statePath!);
		expect(broken).toMatchObject({ indexed_head: null, consecutive_failures: 1, writer: 'seat:broken' });
		expect(broken?.last_error).toMatch(/embedding endpoint down/);
		expect(healthy).toMatchObject({ indexed_head: HEAD, consecutive_failures: 0, writer: 'seat:healthy' });
	});

	test('a crash outside the writer (unreadable HEAD seam) does not hold back the next workspace', async () => {
		const dir = tempDir();
		const logs: string[] = [];
		const targets = [
			{ ...target(dir, 'crashing', async () => report()), readHead: async () => { throw new Error('boom'); } },
			target(dir, 'healthy', async () => report()),
		];
		const { round } = startOnManualTimers(dir, targets, (m) => logs.push(m));
		await round();

		expect(readWsRefreshState(targets[1].statePath!)?.indexed_head).toBe(HEAD);
		expect(logs.some((m) => m.includes('tick crashed: boom') && m.includes('crashing'))).toBe(true);
	});

	test('passes run one after the other, and a stop mid-pass starts no further one', async () => {
		const dir = tempDir();
		let finishFirst: () => void = () => {};
		let secondCalls = 0;
		const targets = [
			target(dir, 'slow', () => new Promise((resolve) => { finishFirst = () => resolve(report()); })),
			target(dir, 'next', async () => { secondCalls++; return report(); }),
		];
		const { loop, queue } = startOnManualTimers(dir, targets);
		queue.shift()!();
		await new Promise((r) => setTimeout(r, 20));
		expect(secondCalls).toBe(0); // no overlap while the first pass is in flight
		loop.stop();
		finishFirst();
		await vi.waitFor(() => expect(existsSync(join(dir, 'loop.lock'))).toBe(false));
		expect(secondCalls).toBe(0);
		expect(queue.length).toBe(0);
	});

	test('the announced delay counts the run time of the other watched workspaces', async () => {
		const dir = tempDir();
		const targets = [
			target(dir, 'big', async () => report(60_000)),
			target(dir, 'small', async () => report(5_000)),
		];
		const { round } = startOnManualTimers(dir, targets);
		await round();
		// poll 120 + own 5 s + the other's 60 s
		expect(readWsRefreshState(targets[1].statePath!)?.announced_delay_s).toBe(185);
	});

	test('the state of the adoption hook is in place before the first tick', () => {
		const dir = tempDir();
		const seen: string[] = [];
		startWsRefreshLoop({
			...target(dir, 'one', async () => report()),
			leasePath: join(dir, 'loop.lock'),
			onLeaseHeld: () => seen.push('held'),
			schedule: () => { seen.push('armed'); return 1; },
			cancel: () => {},
		});
		expect(seen).toEqual(['held', 'armed']);
	});

	test('the adoption hook never runs when another process holds the lease', () => {
		const dir = tempDir();
		const leasePath = join(dir, 'loop.lock');
		writeFileSync(leasePath, JSON.stringify({ pid: process.pid === 4 ? 5 : 4, timestamp: Date.now() }));
		let adopted = false;
		expect(() => startWsRefreshLoop({
			...target(dir, 'one', async () => report()),
			leasePath,
			onLeaseHeld: () => { adopted = true; },
			schedule: () => 1,
			cancel: () => {},
		})).toThrow(/held by another process/);
		expect(adopted).toBe(false);
	});

	test('a pass marks itself in flight, and the marker is gone once it settles', async () => {
		const dir = tempDir();
		const seen: Array<string | null | undefined> = [];
		const statePath = join(dir, 'one.json');
		const targets = [target(dir, 'one', async () => {
			seen.push(readWsRefreshState(statePath)?.run_started_at);
			return report();
		})];
		const { round } = startOnManualTimers(dir, targets);
		await round();

		expect(seen).toEqual([expect.stringMatching(/^\d{4}-\d\d-\d\dT/)]);
		expect(readWsRefreshState(statePath)?.run_started_at).toBeNull();
	});

	test('markers left by a dead host are dropped before the first pass, on every workspace', async () => {
		const dir = tempDir();
		const seen: Array<string | null | undefined> = [];
		let targets: WsRefreshCheckDeps[] = [];
		targets = [
			target(dir, 'first', async () => {
				seen.push(readWsRefreshState(targets[1].statePath!)?.run_started_at);
				return report();
			}),
			target(dir, 'died-mid-pass', async () => report()),
		];
		writeWsRefreshState(targets[1].statePath!, {
			workspace_root: targets[1].workspaceRoot, writer: 'seat:x', poll_seconds: 120, indexed_head: null,
			last_run: null, last_error: null, consecutive_failures: 0, retry_not_before_ms: 0,
			announced_delay_s: null, last_refresh_ms: null, updated_at: '2026-12-01T00:00:00Z',
			run_started_at: '2026-12-01T00:00:00Z',
		});
		const { round } = startOnManualTimers(dir, targets);
		await round();

		expect(seen).toEqual([null]);
	});
});

describe('buildWsRefreshLoopConfig — the host wiring (#5655)', () => {
	function wiring(dir: string, overrides: Partial<WsRefreshWiring> = {}): WsRefreshWiring {
		return {
			pollSeconds: 120,
			writerIdentity: (workspaceRoot) => `seat:${workspaceRoot}`,
			runWriter: async () => report(),
			log: () => {},
			legacyStatePath: join(dir, 'ws-refresh-state.json'),
			...overrides,
		};
	}

	const two = (dir: string) => [
		{ workspaceRoot: join(dir, 'a'), hashPathPrefix: 'prefix-a' },
		{ workspaceRoot: join(dir, 'b'), hashPathPrefix: 'prefix-b' },
	];

	// #5671 — the per-workspace state file is the one the issue names
	// (`ws-refresh-state.<key>-<digest>.json`): it must carry the blocks the
	// writer reused, like the single-workspace file does.
	test('#5671: every workspace state file carries the blocks the writer reused', async () => {
		const dir = tempDir();
		const targets = two(dir);
		const config = buildWsRefreshLoopConfig(targets, wiring(dir, {
			runWriter: async () => report(5_000, 42),
		}));
		const queue: Array<() => void> = [];
		startWsRefreshLoop({
			...config,
			readHead: async () => HEAD,
			moreWorkspaces: config.moreWorkspaces?.map((c) => ({ ...c, readHead: async () => HEAD })),
			leasePath: join(dir, 'loop.lock'),
			schedule: (fn) => { queue.push(fn); return queue.length; },
			cancel: () => {},
		});
		queue.shift()!();
		await vi.waitFor(() => expect(queue.length).toBe(1));

		for (const check of [config, ...(config.moreWorkspaces ?? [])]) {
			expect(basename(check.statePath!)).toMatch(/^ws-refresh-state\..+-[0-9a-f]{8}\.json$/);
			expect(readWsRefreshState(check.statePath!)?.last_run?.chunks_reused).toBe(42);
		}
	});

	test('every declared workspace is refreshed, with its own writer, prefix and state file', async () => {
		const dir = tempDir();
		const targets = two(dir);
		const calls: unknown[] = [];
		const config = buildWsRefreshLoopConfig(targets, wiring(dir, {
			runWriter: async (run) => { calls.push(run); return report(); },
		}));
		const checks = [config, ...(config.moreWorkspaces ?? [])];
		expect(new Set(checks.map((c) => c.statePath)).size).toBe(2);

		const queue: Array<() => void> = [];
		startWsRefreshLoop({
			...config,
			readHead: async () => HEAD,
			moreWorkspaces: config.moreWorkspaces?.map((c) => ({ ...c, readHead: async () => HEAD })),
			leasePath: join(dir, 'loop.lock'),
			schedule: (fn) => { queue.push(fn); return queue.length; },
			cancel: () => {},
		});
		queue.shift()!();
		await vi.waitFor(() => expect(queue.length).toBe(1));

		expect(calls).toEqual(targets.map((t) => ({ ...t, writer: `seat:${t.workspaceRoot}` })));
		for (const check of checks) {
			expect(readWsRefreshState(check.statePath!)).toMatchObject({ workspace_root: check.workspaceRoot, indexed_head: HEAD });
		}
	});

	test('log lines name the workspace once, and only when there are several', () => {
		const dir = tempDir();
		const logs: string[] = [];
		const targets = two(dir);
		const several = buildWsRefreshLoopConfig(targets, wiring(dir, { log: (m) => logs.push(m) }));
		several.moreWorkspaces![0].log!('pass done');
		several.moreWorkspaces![0].log!(`tick crashed [${targets[1].workspaceRoot}]`);
		buildWsRefreshLoopConfig([targets[0]], wiring(dir, { log: (m) => logs.push(m) })).log!('pass done');

		expect(logs).toEqual([
			`pass done [${targets[1].workspaceRoot}]`,
			`tick crashed [${targets[1].workspaceRoot}]`,
			'pass done',
		]);
	});

	test('a state that cannot be adopted is logged, and the loop still arms', () => {
		const dir = tempDir();
		const logs: string[] = [];
		const config = buildWsRefreshLoopConfig(two(dir), wiring(dir, { log: (m) => logs.push(m) }));
		// The single-workspace record names the second target, whose new path is blocked.
		const blocked = config.moreWorkspaces![0];
		writeWsRefreshState(join(dir, 'ws-refresh-state.json'), {
			workspace_root: blocked.workspaceRoot, writer: 'seat:x', poll_seconds: 120, indexed_head: HEAD,
			last_run: null, last_error: null, consecutive_failures: 0, retry_not_before_ms: 0,
			announced_delay_s: null, last_refresh_ms: null, updated_at: '2026-12-01T00:00:00Z',
		});
		mkdirSync(blocked.statePath!, { recursive: true });

		let armed = 0;
		startWsRefreshLoop({
			...config,
			leasePath: join(dir, 'loop.lock'),
			schedule: () => { armed++; return 1; },
			cancel: () => {},
		});

		expect(armed).toBe(1);
		expect(logs.some((m) => m.includes('state adoption failed'))).toBe(true);
	});
});

describe('parseWsRefreshTargets (#5655)', () => {
	const env = (workspace?: string, prefix?: string) =>
		({ WS_INDEX_REFRESH_WORKSPACE: workspace, WS_INDEX_REFRESH_HASH_PREFIX: prefix }) as NodeJS.ProcessEnv;

	test('a single value is a list of one, unchanged', () => {
		expect(parseWsRefreshTargets(env('D:\\dev\\a', 'd:\\dev\\a'))).toEqual({
			targets: [{ workspaceRoot: 'D:\\dev\\a', hashPathPrefix: 'd:\\dev\\a' }],
		});
	});

	test('two lists pair by position; spaces and a trailing separator are ignored', () => {
		expect(parseWsRefreshTargets(env('/w/a ; /w/b;', '/h/a;/h/b')).targets).toEqual([
			{ workspaceRoot: '/w/a', hashPathPrefix: '/h/a' },
			{ workspaceRoot: '/w/b', hashPathPrefix: '/h/b' },
		]);
	});

	test.each([
		['missing workspace', undefined, '/h/a', /manquant/],
		['missing prefix', '/w/a', '', /manquant/],
		['unequal lengths', '/w/a;/w/b', '/h/a', /2 workspace\(s\) pour 1/],
		['workspace listed twice', '/w/a;/w/a/', '/h/a;/h/b', /deux fois/],
	])('%s arms nothing', (_label, workspace, prefix, expected) => {
		const parsed = parseWsRefreshTargets(env(workspace, prefix));
		expect(parsed.targets).toEqual([]);
		expect(parsed.error).toMatch(expected);
	});
});

describe('per-workspace state files (#5655)', () => {
	const state = (workspaceRoot: string, updatedAt: string, indexedHead: string): WsRefreshState => ({
		workspace_root: workspaceRoot, writer: 'seat:x', poll_seconds: 120, indexed_head: indexedHead,
		last_run: null, last_error: null, consecutive_failures: 12, retry_not_before_ms: 0,
		announced_delay_s: null, last_refresh_ms: null, updated_at: updatedAt,
		degraded_escalation: { message_id: 'm1', degraded_posted_at: updatedAt, repaired_posted_at: null },
	});

	test('one watched workspace keeps the historical file; several get one file each', () => {
		const legacy = join(tempDir(), 'ws-refresh-state.json');
		expect(wsRefreshStatePathFor('/w/a', 1, legacy)).toBe(legacy);
		const a = wsRefreshStatePathFor('/w/a', 2, legacy);
		const b = wsRefreshStatePathFor('/w/b', 2, legacy);
		const homonym = wsRefreshStatePathFor('/other/a', 2, legacy);
		expect(new Set([legacy, a, b, homonym]).size).toBe(4);
		expect(dirname(a)).toBe(dirname(legacy));
		expect(wsRefreshStatePathFor('/w/a/', 2, legacy)).toBe(a);
	});

	test('an open escalation follows its workspace from one to several, and back', () => {
		const legacy = join(tempDir(), 'ws-refresh-state.json');
		const keyed = wsRefreshStatePathFor('/w/a', 2, legacy);
		writeWsRefreshState(legacy, state('/w/a', '2026-12-01T00:00:00Z', 'old'));

		adoptWsRefreshState('/w/a', keyed, legacy);
		expect(readWsRefreshState(keyed)?.degraded_escalation?.message_id).toBe('m1');

		writeWsRefreshState(keyed, state('/w/a', '2026-12-02T00:00:00Z', 'newer'));
		adoptWsRefreshState('/w/a', legacy, legacy);
		expect(readWsRefreshState(legacy)?.indexed_head).toBe('newer');
	});

	test('the record of another workspace is never adopted', () => {
		const legacy = join(tempDir(), 'ws-refresh-state.json');
		const keyed = wsRefreshStatePathFor('/w/b', 2, legacy);
		writeWsRefreshState(legacy, state('/w/a', '2026-12-01T00:00:00Z', 'a-head'));
		adoptWsRefreshState('/w/b', keyed, legacy);
		expect(existsSync(keyed)).toBe(false);
	});

	test('the independent probe reads the same files as the loop writes', () => {
		const legacy = join(tempDir(), 'ws-refresh-state.json');
		for (const [workspace, watched] of [['D:\\dev\\A', 1], ['D:\\dev\\A', 2], ['/w/b/', 3]] as const) {
			expect(statePathFor(workspace, watched, legacy)).toBe(wsRefreshStatePathFor(workspace, watched, legacy));
		}
	});

	test('the probe reports the worst workspace and names each one', () => {
		const green = { code: 0, reason: 'current', workspace: '/w/a', message: 'ws-refresh current' };
		const unknown = { code: 3, reason: 'missing-announced-delay', workspace: '/w/b', message: 'ws-refresh missing-announced-delay' };
		const fault = { code: 2, reason: 'no-progress', workspace: '/w/c', message: 'ws-refresh no-progress' };
		expect(combineVerdicts([green])).toBe(green);
		expect(combineVerdicts([green, unknown]).code).toBe(3);
		const combined = combineVerdicts([green, unknown, fault]);
		expect(combined).toMatchObject({ code: 2, reason: 'no-progress' });
		expect(combined.message.split('\n')).toEqual([
			'ws-refresh current workspace=/w/a',
			'ws-refresh missing-announced-delay workspace=/w/b',
			'ws-refresh no-progress workspace=/w/c',
		]);
	});
});
