/**
 * #2431 (jsboige-mcp-servers) — machine presence: PostgreSQL first, the
 * GDrive mirror as the fallback.
 *
 * Decision of 25/12 (issue comment 8064488211): "presence is read from
 * PostgreSQL, the mirror becomes the fallback … the answer says which source
 * it used. A mirror value must never look like a PG value. A seat absent from
 * both keeps null / UNKNOWN."
 *
 * Only the PG seam is mocked (`readDashboardMachineLastSeenFromPg`, covered
 * with its gate and budget in services/unified-store/__tests__/
 * roosync-dashboard-presence-pg.test.ts). The mirror side is REAL: files on
 * disk, the real header parser and the real bounded archive walk.
 *
 * The STALE verdict cache of dashboard-activity is process-global — cleared
 * around every test (same reason as dashboard-activity.test.ts).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

const { mockReadMachineLastSeenFromPg } = vi.hoisted(() => ({
	mockReadMachineLastSeenFromPg: vi.fn(),
}));

vi.mock('../../services/unified-store/roosync-dashboard-store.js', () => ({
	readDashboardMachineLastSeenFromPg: mockReadMachineLastSeenFromPg,
}));

import {
	resolveMachinePresence,
	readMirrorDashboardContents,
} from '../machine-presence.js';
import {
	clearMachineVerdictsForTests,
	extractMachineActivity,
	lookupMachineActivityInArchives,
} from '../dashboard-activity.js';

const TS = {
	web1: '2026-12-26T10:00:00.000Z',
	ai01: '2026-12-26T09:50:00.000Z',
	po2023Live: '2026-12-26T09:30:00.000Z',
	po2027Archive: '2026-12-20T09:00:00.000Z',
	po2025: '2026-12-26T08:00:00.000Z',
};

describe('#2431 — resolveMachinePresence (PG first, mirror fallback)', () => {
	let tmpDir: string;
	let dashboardsDir: string;
	let mirrorLoads: number;

	// Counts the mirror reads: a call served by PG for the whole registry must
	// not open a single dashboard file.
	const loadMirrorContents = (): string[] => {
		mirrorLoads++;
		return readMirrorDashboardContents(dashboardsDir);
	};

	/** A live dashboard file of the mirror (headers as the file writer emits them). */
	const live = (name: string, ...headers: string[]): void => {
		writeFileSync(join(dashboardsDir, name), headers.map(h => `${h}\nbody`).join('\n\n'), 'utf-8');
	};

	/** A condensation archive (`dashboards/archive/<name>`). */
	const archive = (name: string, ...headers: string[]): void => {
		writeFileSync(join(dashboardsDir, 'archive', name), headers.map(h => `${h}\nbody`).join('\n\n'), 'utf-8');
	};

	const pgAnswers = (entries: Record<string, string>): void => {
		mockReadMachineLastSeenFromPg.mockResolvedValue(new Map(Object.entries(entries)));
	};

	beforeEach(() => {
		clearMachineVerdictsForTests();
		mockReadMachineLastSeenFromPg.mockReset().mockResolvedValue(new Map());
		tmpDir = mkdtempSync(join(tmpdir(), 'presence-2431-'));
		dashboardsDir = join(tmpDir, 'dashboards');
		mkdirSync(join(dashboardsDir, 'archive'), { recursive: true });
		mirrorLoads = 0;
	});

	afterEach(() => {
		clearMachineVerdictsForTests();
		rmSync(tmpDir, { recursive: true, force: true });
	});

	it('PG answers for the whole registry → source "pg", the mirror is never opened', async () => {
		pgAnswers({ 'myia-web1': TS.web1, 'myia-ai-01': TS.ai01 });

		const presence = await resolveMachinePresence({
			registryMachineIds: ['myia-web1', 'myia-ai-01'],
			dashboardsDir,
			loadMirrorContents,
		});

		expect(presence.source).toBe('pg');
		expect(presence.fromMirror).toEqual([]);
		expect(Object.fromEntries(presence.activity)).toEqual({ 'myia-web1': TS.web1, 'myia-ai-01': TS.ai01 });
		expect(mirrorLoads).toBe(0);
	});

	it('a seat fresh in PG and ABSENT from the mirror is alive — the founding case (yesterday UNKNOWN)', async () => {
		// The mirror carries another machine, not a single line of web1 (mirror
		// write disabled on that seat, roo-extensions#4596).
		live('workspace-roo-extensions.md', `### [${TS.po2023Live}] myia-po-2023|roo-extensions`);
		pgAnswers({ 'myia-web1': TS.web1 });

		const presence = await resolveMachinePresence({
			registryMachineIds: ['myia-web1', 'myia-po-2023'],
			dashboardsDir,
			loadMirrorContents,
		});

		expect(presence.source).toBe('pg');
		expect(presence.activity.get('myia-web1')).toBe(TS.web1);
	});

	it('PG answered, but the journal holds no row of a registry machine: the mirror fills the gap and the machine is NAMED', async () => {
		live('workspace-roo-extensions.md', `### [${TS.po2023Live}] myia-po-2023|roo-extensions`);
		pgAnswers({ 'myia-web1': TS.web1 });

		const presence = await resolveMachinePresence({
			registryMachineIds: ['myia-web1', 'myia-po-2023'],
			dashboardsDir,
			loadMirrorContents,
		});

		// PG values untouched, the mirror value present, and the two told apart.
		expect(presence.activity.get('myia-web1')).toBe(TS.web1);
		expect(presence.activity.get('myia-po-2023')).toBe(TS.po2023Live);
		expect(presence.fromMirror).toEqual(['myia-po-2023']);
		expect(mirrorLoads).toBe(1);
	});

	it('a registry machine absent from PG whose only trace is in a condensation archive is recovered by the bounded walk — and named', async () => {
		archive('workspace-ws-2026-12-20T10-00-00.md', `### [${TS.po2027Archive}] myia-po-2027|ws`);
		pgAnswers({ 'myia-web1': TS.web1 });

		const presence = await resolveMachinePresence({
			registryMachineIds: ['myia-web1', 'myia-po-2027'],
			dashboardsDir,
			loadMirrorContents,
		});

		expect(presence.source).toBe('pg');
		expect(presence.activity.get('myia-po-2027')).toBe(TS.po2027Archive);
		expect(presence.fromMirror).toEqual(['myia-po-2027']);
	});

	it('a seat absent from BOTH surfaces stays absent (the caller keeps its null / UNKNOWN)', async () => {
		live('workspace-roo-extensions.md', `### [${TS.po2023Live}] myia-po-2023|roo-extensions`);
		archive('workspace-ws-2026-12-20T10-00-00.md', `### [${TS.po2027Archive}] myia-po-2024|ws`);
		pgAnswers({ 'myia-web1': TS.web1 });

		const presence = await resolveMachinePresence({
			registryMachineIds: ['myia-web1', 'myia-never-seen'],
			dashboardsDir,
			loadMirrorContents,
		});

		expect(presence.source).toBe('pg');
		expect(presence.activity.has('myia-never-seen')).toBe(false);
		expect(presence.fromMirror).toEqual([]);
	});

	it('an EMPTY journal is a valid answer (store reachable, no rows) — not a fallback: every registry machine goes to the mirror', async () => {
		live('workspace-roo-extensions.md', `### [${TS.po2023Live}] myia-po-2023|roo-extensions`);

		const presence = await resolveMachinePresence({
			registryMachineIds: ['myia-web1', 'myia-po-2023'],
			dashboardsDir,
			loadMirrorContents,
		});

		expect(presence.source).toBe('pg');
		expect(presence.activity.has('myia-web1')).toBe(false);
		expect(presence.activity.get('myia-po-2023')).toBe(TS.po2023Live);
		expect(presence.fromMirror).toEqual(['myia-po-2023']);
	});

	it('PG has no story on this seat → source "mirror", the derivation of before #2431, for the whole registry', async () => {
		live(
			'workspace-roo-extensions.md',
			`### [${TS.po2023Live}] myia-po-2023|roo-extensions`,
			`### [${TS.web1}] myia-web1|roo-extensions`,
		);
		archive('workspace-ws-2026-12-20T10-00-00.md', `### [${TS.po2027Archive}] myia-po-2027|ws`);
		mockReadMachineLastSeenFromPg.mockResolvedValue(null);
		const registryMachineIds = ['myia-web1', 'myia-po-2023', 'myia-po-2027', 'myia-never-seen'];

		const presence = await resolveMachinePresence({ registryMachineIds, dashboardsDir, loadMirrorContents });

		expect(presence.source).toBe('mirror');
		expect(presence.fromMirror).toEqual([]);
		expect(Object.fromEntries(presence.activity)).toEqual({
			'myia-web1': TS.web1,
			'myia-po-2023': TS.po2023Live,
			'myia-po-2027': TS.po2027Archive,
		});
		expect(mirrorLoads).toBe(1);

		// Parity with what get-status.ts / inventory.ts computed inline before
		// #2431 (live headers, then the archive walk floored by the live values).
		clearMachineVerdictsForTests();
		const before = extractMachineActivity(readMirrorDashboardContents(dashboardsDir));
		const archiveFloors = new Map<string, string>();
		for (const mid of registryMachineIds) {
			const liveTs = before.get(mid.toLowerCase());
			if (liveTs) archiveFloors.set(mid.toLowerCase(), liveTs);
		}
		for (const [mid, ts] of lookupMachineActivityInArchives(dashboardsDir, registryMachineIds, archiveFloors)) {
			const existing = before.get(mid);
			if (!existing || ts > existing) before.set(mid, ts);
		}
		expect(Object.fromEntries(presence.activity)).toEqual(Object.fromEntries(before));
	});

	it('a platform-suffixed ghost inherits its host\'s PG value — no mirror read, not a mirror value', async () => {
		pgAnswers({ 'myia-po-2025': TS.po2025 });

		const presence = await resolveMachinePresence({
			registryMachineIds: ['myia-po-2025', 'myia-po-2025-win32-x64'],
			dashboardsDir,
			loadMirrorContents,
		});

		expect(presence.source).toBe('pg');
		expect(presence.activity.get('myia-po-2025-win32-x64')).toBe(TS.po2025);
		expect(presence.fromMirror).toEqual([]);
		expect(mirrorLoads).toBe(0);
	});

	it('a registry ghost holding its OWN older journal row still takes its host\'s newer value (the mirror walk\'s attach rule)', async () => {
		// Measured on the live journal 26/12: the ghost's own row is 07/09, its host posted today.
		pgAnswers({ 'myia-po-2025': TS.po2025, 'myia-po-2025-win32-x64': TS.po2027Archive });

		const presence = await resolveMachinePresence({
			registryMachineIds: ['myia-po-2025', 'myia-po-2025-win32-x64'],
			dashboardsDir,
			loadMirrorContents,
		});

		expect(presence.activity.get('myia-po-2025-win32-x64')).toBe(TS.po2025);
		expect(presence.activity.get('myia-po-2025')).toBe(TS.po2025);
		expect(mirrorLoads).toBe(0);
	});

	it('a ghost\'s journal row NEWER than its host\'s is the pair\'s value (headers of the ghost credit the host)', async () => {
		pgAnswers({ 'myia-po-2025': TS.po2025, 'myia-po-2025-win32-x64': TS.web1 });

		const presence = await resolveMachinePresence({
			registryMachineIds: ['myia-po-2025-win32-x64'],
			dashboardsDir,
			loadMirrorContents,
		});

		expect(presence.activity.get('myia-po-2025-win32-x64')).toBe(TS.web1);
	});

	it('a ghost whose host is absent from PG follows its host to the mirror — both named', async () => {
		live('workspace-ws.md', `### [${TS.web1}] myia-web2|ws`);
		pgAnswers({ 'myia-web1': TS.web1 });

		const presence = await resolveMachinePresence({
			registryMachineIds: ['myia-web1', 'myia-web2', 'myia-web2-win32-x64'],
			dashboardsDir,
			loadMirrorContents,
		});

		expect(presence.activity.get('myia-web2')).toBe(TS.web1);
		expect(presence.activity.get('myia-web2-win32-x64')).toBe(TS.web1);
		expect(presence.fromMirror).toEqual(['myia-web2', 'myia-web2-win32-x64']);
	});

	it('a machine the journal holds but the registry does not stays in the activity (classified by the caller, #4344 residual)', async () => {
		pgAnswers({ 'myia-web1': TS.web1, 'myia-parked-01': '2026-11-01T10:00:00.000Z' });

		const presence = await resolveMachinePresence({
			registryMachineIds: ['myia-web1'],
			dashboardsDir,
			loadMirrorContents,
		});

		expect(presence.activity.get('myia-parked-01')).toBe('2026-11-01T10:00:00.000Z');
	});

	it('the registry spelling is not the journal key: matching is case-insensitive, and `fromMirror` keeps the registry spelling', async () => {
		live('workspace-roo-extensions.md', `### [${TS.po2023Live}] myia-po-2023|roo-extensions`);
		pgAnswers({ 'myia-web1': TS.web1 });

		const presence = await resolveMachinePresence({
			registryMachineIds: ['MyIA-Web1', 'MyIA-PO-2023'],
			dashboardsDir,
			loadMirrorContents,
		});

		expect(presence.activity.get('myia-web1')).toBe(TS.web1);
		expect(presence.fromMirror).toEqual(['MyIA-PO-2023']);
	});
});

describe('#2431 — readMirrorDashboardContents (the mirror files this observer reads)', () => {
	let tmpDir: string;
	let dashboardsDir: string;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), 'presence-2431-mirror-'));
		dashboardsDir = join(tmpDir, 'dashboards');
		mkdirSync(join(dashboardsDir, 'archive'), { recursive: true });
	});

	afterEach(() => {
		rmSync(tmpDir, { recursive: true, force: true });
	});

	it('reads every *.md of the directory, skips .tmp files and directories', () => {
		writeFileSync(join(dashboardsDir, 'global.md'), '### [2026-12-26T10:00:00.000Z] myia-web1|roo-extensions', 'utf-8');
		writeFileSync(join(dashboardsDir, 'workspace-ws.md'), '### [2026-12-26T10:01:00.000Z] myia-po-2023|ws', 'utf-8');
		writeFileSync(join(dashboardsDir, 'workspace-ws.md.tmp'), '### [2026-12-26T10:02:00.000Z] myia-po-2024|ws', 'utf-8');
		mkdirSync(join(dashboardsDir, 'nested.md'));

		const contents = readMirrorDashboardContents(dashboardsDir);

		expect(contents).toHaveLength(2);
		expect(extractMachineActivity(contents).size).toBe(2);
	});

	it('a missing directory is an empty mirror, not a throw', () => {
		expect(readMirrorDashboardContents(join(tmpDir, 'nope'))).toEqual([]);
	});
});
