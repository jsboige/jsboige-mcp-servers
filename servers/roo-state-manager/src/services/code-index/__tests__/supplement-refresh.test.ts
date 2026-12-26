/**
 * roo-extensions#5821 — the refresh loop also refreshes the supplement collection.
 *
 * Measured on the fleet (25/12): `sup-7070b227d8b36c11` was a 31/10 snapshot —
 * 479 fresh / 278 stale / 314 missing of the 1,071 blind-spot files, 17 removed
 * still served — because NOTHING refreshed it after the one manual
 * `index_code_supplement` run. `codebase_search` merged sup points correctly; the
 * corpus itself was frozen, so a `.ps1` committed after 31/10 was never a hit.
 *
 * The acceptance is replicated here in miniature against a REAL temp git repo and
 * the REAL `runSupplementIndex`, driven by `checkWsRefreshOnce(kind:'supplement')`:
 * a first pass indexes the `.ps1` present, an unchanged HEAD runs nothing, and a
 * `.ps1` committed after the first pass becomes a sup point on the next HEAD.
 */
import { describe, test, expect, afterAll } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import {
	checkWsRefreshOnce,
	readWsRefreshState,
	writeWsRefreshState,
	wsRefreshDegradedMessageId,
	type WsRefreshCheckDeps,
	type WsRefreshState,
} from '../ws-refresh-loop.js';
import {
	decideSupplementRefresh,
	parseSupplementRefreshMode,
	supplementRefreshStatePathFor,
} from '../ws-refresh-targets.js';
import {
	buildWsRefreshDegradedContent,
	buildWsRefreshRepairedContent,
	wsRefreshRepairedMessageId,
} from '../ws-refresh-signal.js';
import {
	runSupplementIndex,
	supplementCollectionName,
	type QdrantLike,
} from '../supplement-index.js';

// ── A minimal in-memory Qdrant (same shape as supplement-index.test.ts) ──────

class FakeQdrant implements QdrantLike {
	collections = new Map<string, {
		size: number;
		distance: string;
		declaredPoints: number;
		points: Map<string, { vector: number[]; payload: Record<string, any> }>;
	}>();

	constructor(seed: Record<string, { points?: number; size?: number; distance?: string }> = {}) {
		for (const [name, cfg] of Object.entries(seed)) {
			this.collections.set(name, {
				size: cfg.size ?? 4,
				distance: cfg.distance ?? 'Cosine',
				declaredPoints: cfg.points ?? 0,
				points: new Map(),
			});
		}
	}

	async getCollection(name: string) {
		const c = this.collections.get(name);
		if (!c) throw new Error(`collection ${name} not found`);
		return {
			points_count: c.points.size || c.declaredPoints,
			config: { params: { vectors: { size: c.size, distance: c.distance } } },
		};
	}

	async createCollection(name: string, body: any) {
		this.collections.set(name, {
			size: body?.vectors?.size ?? 0,
			distance: body?.vectors?.distance ?? 'Cosine',
			declaredPoints: 0,
			points: new Map(),
		});
	}

	// The pinned SDK unwraps `response.data.result`: `retrieve` answers a BARE ARRAY.
	async retrieve(name: string, body: any) {
		const c = this.collections.get(name);
		if (!c) throw new Error('not found');
		const ids: string[] = body?.ids ?? [];
		return ids.filter((id) => c.points.has(id)).map((id) => ({ id, payload: c.points.get(id)!.payload }));
	}

	async scroll(name: string, body: any) {
		const c = this.collections.get(name);
		if (!c) throw new Error('not found');
		const must = body?.filter?.must ?? [];
		const hasId: string[] | null = must.find((m: any) => Array.isArray(m?.has_id))?.has_id ?? null;
		const points = [...c.points.entries()]
			.filter(([id]) => !hasId || hasId.includes(id))
			.map(([id, p]) => ({ id, payload: p.payload }));
		return { points: points.slice(0, body?.limit ?? 1000), next_page_offset: null };
	}

	async upsert(name: string, body: any) {
		const c = this.collections.get(name);
		if (!c) throw new Error(`collection ${name} not found`);
		for (const p of body?.points ?? []) c.points.set(String(p.id), { vector: p.vector, payload: p.payload });
	}

	async delete(name: string, body: any) {
		const c = this.collections.get(name);
		if (!c) throw new Error('not found');
		for (const id of body?.points ?? []) c.points.delete(String(id));
	}

	pointsOf(name: string) {
		return [...(this.collections.get(name)?.points.entries() ?? [])];
	}

	filePathsOf(name: string): string[] {
		return this.pointsOf(name)
			.map(([, p]) => p.payload?.filePath)
			.filter((fp): fp is string => typeof fp === 'string');
	}
}

// ── A real temporary git repo with an origin remote ─────────────────────────

const tempDirs: string[] = [];

afterAll(() => {
	for (const dir of tempDirs) {
		try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
	}
});

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function git(dir: string, ...args: string[]): string {
	return String(execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' })).trim();
}

const PS1_INITIAL = [
	'# install-session-view-publisher-schtask helper (fixture)',
	'param([string]$Action = "install")',
	'Write-Host "Registering the scheduled task for the session view publisher ($Action)"',
	'$taskName = "Claude-SessionViewPublisher"',
	'Write-Host "done: $taskName"',
].join('\n');

const PS1_ADDED_LATER = [
	'# install-session-view-publisher-schtask.ps1 (fixture, committed after the snapshot)',
	'param([string]$Action = "install")',
	'Write-Host "Registering the scheduled task for the session view publisher, second fixture"',
	'$taskName = "Claude-SessionViewPublisher"',
	'Write-Host "installed $taskName"',
].join('\n');

function makeRepo(): string {
	const dir = tempDir('sup-refresh-repo-');
	git(dir, 'init');
	git(dir, 'config', 'user.email', 'test@example.com');
	git(dir, 'config', 'user.name', 'test');
	git(dir, 'config', 'core.autocrlf', 'false');
	git(dir, 'remote', 'add', 'origin', 'git@github.com:jsboige/supplement-fixture.git');
	mkdirSync(join(dir, 'scripts'), { recursive: true });
	writeFileSync(join(dir, 'scripts', 'initial.ps1'), PS1_INITIAL);
	git(dir, 'add', '-A');
	git(dir, 'commit', '-m', 'initial');
	return dir;
}

const WRITER = 'myia-po-2026:roo-extensions';
const REMOTE = 'git@github.com:jsboige/supplement-fixture.git';
const TEMPLATE = 'ws-template-5821';

async function embed(texts: string[]): Promise<number[][]> {
	return texts.map(() => [0.1, 0.2, 0.3, 0.4]);
}

function supplementDeps(
	dir: string,
	qdrant: FakeQdrant,
	statePath: string,
	onRun: () => void,
): WsRefreshCheckDeps {
	return {
		workspaceRoot: dir,
		writer: WRITER,
		hashPathPrefix: '',
		pollSeconds: 120,
		kind: 'supplement',
		statePath,
		runWriter: async () => {
			onRun();
			return runSupplementIndex({
				client: qdrant,
				workspaceRoot: dir,
				writer: WRITER,
				dryRun: false,
				templateCollection: TEMPLATE,
				embeddingModelId: 'qwen3-4b-awq-embedding',
				embeddingEndpoint: 'embeddings.myia.io',
				embed,
				throttleMs: 0,
				now: () => '2026-12-26T20:00:00.000Z',
			});
		},
	};
}

describe('supplement refresh — the loop drives the real runSupplementIndex (#5821)', () => {
	test('a .ps1 committed after the first pass becomes a sup point on the next HEAD', async () => {
		const dir = makeRepo();
		const qdrant = new FakeQdrant({ [TEMPLATE]: { size: 4, distance: 'Cosine', points: 10 } });
		const collection = supplementCollectionName(REMOTE)!;
		const statePath = join(tempDir('sup-refresh-state-'), 'supplement-refresh-state.json');
		let runs = 0;
		const deps = supplementDeps(dir, qdrant, statePath, () => { runs++; });
		const head1 = git(dir, 'rev-parse', 'HEAD');

		const first = await checkWsRefreshOnce(deps);
		expect(first).toMatchObject({ ran: true, reason: 'refreshed' });
		expect(first.state.indexed_head).toBe(head1);
		expect(qdrant.filePathsOf(collection)).toContain('scripts/initial.ps1');
		expect(runs).toBe(1);

		// Same HEAD: nothing to do, the writer is not even called.
		const second = await checkWsRefreshOnce(deps);
		expect(second).toMatchObject({ ran: false, reason: 'unchanged' });
		expect(runs).toBe(1);

		// A .ps1 committed AFTER the first pass — the #5821 shape (absent from the snapshot).
		writeFileSync(join(dir, 'scripts', 'install-session-view-publisher-schtask.ps1'), PS1_ADDED_LATER);
		git(dir, 'add', '-A');
		git(dir, 'commit', '-m', 'add the ps1 after the snapshot');
		const head2 = git(dir, 'rev-parse', 'HEAD');
		expect(head2).not.toBe(head1);

		const third = await checkWsRefreshOnce(deps);
		expect(third).toMatchObject({ ran: true, reason: 'refreshed' });
		expect(third.state.indexed_head).toBe(head2);
		expect(runs).toBe(2);
		const files = qdrant.filePathsOf(collection);
		expect(files).toContain('scripts/install-session-view-publisher-schtask.ps1');
		expect(files).toContain('scripts/initial.ps1');
		// The state file really carries the supplement check's own record.
		const persisted = readWsRefreshState(statePath);
		expect(persisted?.indexed_head).toBe(head2);
		expect(persisted?.consecutive_failures).toBe(0);
	});
});

describe('supplement refresh — its own escalation, ids and wording (#5821)', () => {
	const baseState = (overrides: Partial<WsRefreshState> = {}): WsRefreshState => ({
		workspace_root: '/w/a',
		writer: WRITER,
		poll_seconds: 120,
		indexed_head: null,
		last_run: null,
		last_error: null,
		consecutive_failures: 0,
		retry_not_before_ms: 0,
		announced_delay_s: null,
		last_refresh_ms: null,
		updated_at: '2026-12-26T00:00:00.000Z',
		degraded_escalation: null,
		...overrides,
	});

	test('a supplement check escalates under its own sup-refresh-degraded id and log label', async () => {
		const dir = tempDir('sup-refresh-degraded-');
		const statePath = join(dir, 'supplement-refresh-state.json');
		writeWsRefreshState(statePath, baseState({ consecutive_failures: 11 }));
		const signals: Array<{ kind: string; messageId: string }> = [];
		const logs: string[] = [];
		const result = await checkWsRefreshOnce({
			workspaceRoot: '/w/a',
			writer: WRITER,
			hashPathPrefix: '',
			pollSeconds: 120,
			kind: 'supplement',
			statePath,
			readHead: async () => 'b'.repeat(40),
			now: () => ({ iso: '2026-12-26T20:00:00.000Z', ms: Date.parse('2026-12-26T20:00:00.000Z') }),
			runWriter: async () => { throw new Error('embedding refused'); },
			signal: async ({ kind, messageId }) => { signals.push({ kind, messageId }); },
			log: (m) => logs.push(m),
		});

		expect(result.reason).toBe('run-failed');
		expect(result.state.consecutive_failures).toBe(12);
		const id = result.state.degraded_escalation?.message_id;
		expect(id).toMatch(/^sup-refresh-degraded-/);
		expect(id).toBe(wsRefreshDegradedMessageId(WRITER, '2026-12-26T20:00:00.000Z', 'supplement'));
		expect(signals).toEqual([{ kind: 'degraded', messageId: id }]);
		expect(logs.some((m) => m.includes('[SupRefresh]'))).toBe(true);
		expect(logs.every((m) => !m.includes('[WsRefresh]'))).toBe(true);
	});

	test('the ws check keeps its ws-refresh-degraded id (no regression)', async () => {
		const dir = tempDir('ws-refresh-degraded-');
		const statePath = join(dir, 'ws-refresh-state.json');
		writeWsRefreshState(statePath, baseState({ consecutive_failures: 11 }));
		const result = await checkWsRefreshOnce({
			workspaceRoot: '/w/a',
			writer: WRITER,
			hashPathPrefix: '/w/a',
			pollSeconds: 120,
			statePath,
			readHead: async () => 'b'.repeat(40),
			runWriter: async () => { throw new Error('boom'); },
			signal: async () => {},
		});
		expect(result.state.degraded_escalation?.message_id).toMatch(/^ws-refresh-degraded-/);
	});

	test('the closing id mirrors the opening one for both corpora', () => {
		expect(wsRefreshRepairedMessageId('ws-refresh-degraded-a-b-20261226T200000Z')).toBe(
			'ws-refresh-repaired-a-b-20261226T200000Z'
		);
		expect(wsRefreshRepairedMessageId('sup-refresh-degraded-a-b-20261226T200000Z')).toBe(
			'sup-refresh-repaired-a-b-20261226T200000Z'
		);
	});

	test('the supplement wording names the supplement, not the froze-ws-index story', () => {
		const state = baseState({ consecutive_failures: 12, last_error: 'guard refused', writer: WRITER });
		const degraded = buildWsRefreshDegradedContent('sup-refresh-degraded-x', state, 'supplement');
		expect(degraded).toContain('[DEGRADED] supplement-index-refresh');
		expect(degraded).toContain('index_code_supplement');
		expect(degraded).not.toContain('index_code_ws');
		expect(degraded).toContain('scope: sup-refresh-degraded-x');
		const repaired = buildWsRefreshRepairedContent('sup-refresh-degraded-x', state, 'supplement');
		expect(repaired).toContain('[REPAIRED] supplement-index-refresh');
		// Default kind unchanged.
		expect(buildWsRefreshDegradedContent('ws-refresh-degraded-x', state)).toContain('[DEGRADED] ws-index-refresh');
		expect(buildWsRefreshDegradedContent('ws-refresh-degraded-x', state)).toContain('index_code_ws');
	});
});

describe('supplement refresh — env mode and ownership policy (#5821)', () => {
	test.each([
		[undefined, 'off'],
		['', 'off'],
		['off', 'off'],
		['false', 'off'],
		['yes', 'off'],
		['true', 'own'],
		['own', 'own'],
		[' OWN ', 'own'],
		['takeover', 'takeover'],
		['TakeOver', 'takeover'],
	])('WS_INDEX_REFRESH_SUPPLEMENT=%j → %s', (value, expected) => {
		expect(parseSupplementRefreshMode({ WS_INDEX_REFRESH_SUPPLEMENT: value } as NodeJS.ProcessEnv)).toBe(expected);
	});

	test('off never arms; takeover arms a foreign collection with the ownership decision', () => {
		expect(decideSupplementRefresh({ mode: 'off', seatWriter: 'a:b', sentinelWriter: 'a:b' })).toMatchObject({ arm: false });
		expect(decideSupplementRefresh({ mode: 'takeover', seatWriter: 'web2:roo', sentinelWriter: 'ai-01:roo' })).toEqual({
			arm: true,
			takeover: true,
		});
	});

	test('own arms its own collection (or an absent one) and steps back from a foreign sentinel', () => {
		expect(decideSupplementRefresh({ mode: 'own', seatWriter: 'ai-01:roo', sentinelWriter: 'ai-01:roo' })).toEqual({
			arm: true,
			takeover: false,
		});
		expect(decideSupplementRefresh({ mode: 'own', seatWriter: 'ai-01:roo', sentinelWriter: null })).toEqual({
			arm: true,
			takeover: false,
		});
		const foreign = decideSupplementRefresh({ mode: 'own', seatWriter: 'web2:roo', sentinelWriter: 'ai-01:roo' });
		expect(foreign).toMatchObject({ arm: false, takeover: false });
		expect(foreign.reason).toMatch(/ai-01:roo.*takeover/);
	});

	test('the supplement state file lives beside the ws one, under its own name, one per workspace', () => {
		const dir = tempDir('sup-refresh-paths-');
		const legacy = join(dir, 'ws-refresh-state.json');
		const single = supplementRefreshStatePathFor('/w/a', 1, legacy);
		expect(single).toBe(join(dir, 'supplement-refresh-state.json'));
		expect(dirname(single)).toBe(dirname(legacy));
		const a = supplementRefreshStatePathFor('/w/a', 2, legacy);
		const b = supplementRefreshStatePathFor('/w/b', 2, legacy);
		const homonym = supplementRefreshStatePathFor('/other/a', 2, legacy);
		expect(new Set([legacy, single, a, b, homonym]).size).toBe(5);
		expect(a).toMatch(/supplement-refresh-state\.a-[0-9a-f]{8}\.json$/);
		expect(supplementRefreshStatePathFor('/w/a/', 2, legacy)).toBe(a);
	});
});
