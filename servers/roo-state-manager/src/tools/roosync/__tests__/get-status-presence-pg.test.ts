/**
 * #2431 (jsboige-mcp-servers) — roosync_get_status: the three presence cases
 * of the decision of 25/12 (issue comment 8064488211):
 *
 *   1. "seat fresh in PG and absent from the mirror (today `UNKNOWN`,
 *      tomorrow alive)";
 *   2. "PG down" → the mirror answers as before, and the answer SAYS which
 *      source it used (a mirror value never looks like a PG value);
 *   3. "seat absent from both" → `null` / `UNKNOWN:` — the text of the flags
 *      contract (absence of signal, never a confirmed outage, #3160) stays
 *      true.
 *
 * Only the PG seam is mocked (`readDashboardMachineLastSeenFromPg`). The
 * resolver, the header parser and the archive walk are REAL, on a mirror
 * fixture that carries no single line of the seat under test.
 *
 * roosync_inventory type="status" returns this very result (inventory.ts), so
 * the closing measure of the decision — "from ai-01, web1 shows its real last
 * post" — reads `machineLastSeen.myia-web1` + `machineLastSeenSource: "pg"`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

const {
	mockGetConfig,
	mockLoadDashboard,
	mockGetHeartbeatService,
	mockLoadPendingDecisions,
	mockGetKnownMachineIds,
	mockGetInboxStats,
	mockReadMachineLastSeenFromPg,
} = vi.hoisted(() => ({
	mockGetConfig: vi.fn(),
	mockLoadDashboard: vi.fn(),
	mockGetHeartbeatService: vi.fn(),
	mockLoadPendingDecisions: vi.fn(),
	mockGetKnownMachineIds: vi.fn(),
	mockGetInboxStats: vi.fn(),
	mockReadMachineLastSeenFromPg: vi.fn(),
}));

vi.mock('../../../services/RooSyncService.js', () => ({
	getRooSyncService: vi.fn(() => ({
		getConfig: mockGetConfig,
		loadDashboard: mockLoadDashboard,
		loadPendingDecisions: mockLoadPendingDecisions,
		getHeartbeatService: mockGetHeartbeatService,
		getKnownMachineIds: mockGetKnownMachineIds
	})),
	RooSyncServiceError: class extends Error {
		code: string;
		constructor(message: string, code: string) {
			super(message); this.name = 'RooSyncServiceError'; this.code = code;
		}
	},
	RooSyncService: { resetInstance: vi.fn() }
}));

vi.mock('../../../services/MessageManager.js', () => ({
	getMessageManager: vi.fn(() => ({
		getInboxStats: mockGetInboxStats
	}))
}));

vi.mock('../../../services/unified-store/roosync-dashboard-store.js', () => ({
	readDashboardMachineLastSeenFromPg: mockReadMachineLastSeenFromPg,
}));

import { GetStatusResultSchema, roosyncGetStatus } from '../get-status.js';
import { clearMachineVerdictsForTests } from '../../../utils/dashboard-activity.js';

const REGISTRY = ['myia-ai-01', 'myia-po-2023', 'myia-web1'];

describe('#2431 — roosync_get_status presence (PG first, mirror fallback)', () => {
	let tmpDir: string;
	let dashboardsDir: string;
	let mirrorAi01: string;
	let mirrorPo2023: string;

	const recent = (minutesAgo: number): string =>
		new Date(Date.now() - minutesAgo * 60_000).toISOString();

	beforeEach(() => {
		vi.clearAllMocks();
		// The STALE verdict cache is process-global — every test walks afresh.
		clearMachineVerdictsForTests();
		tmpDir = mkdtempSync(join(tmpdir(), 'get-status-2431-'));
		dashboardsDir = join(tmpDir, 'dashboards');
		mkdirSync(dashboardsDir, { recursive: true });
		process.env.ROOSYNC_SHARED_PATH = tmpDir;

		// The observer's mirror: other machines post here, myia-web1 never does
		// (its mirror write is disabled — kill-switch of roo-extensions#4596).
		mirrorAi01 = recent(10);
		mirrorPo2023 = recent(12);
		writeFileSync(
			join(dashboardsDir, 'workspace-roo-extensions.md'),
			[
				`### [${mirrorAi01}] myia-ai-01|roo-extensions`,
				'[DONE] something',
				'---',
				`### [${mirrorPo2023}] myia-po-2023|roo-extensions`,
				'[DONE] something else',
			].join('\n'),
			'utf-8'
		);

		mockGetConfig.mockReturnValue({ machineId: 'myia-ai-01', sharedPath: tmpDir });
		mockLoadDashboard.mockResolvedValue({
			overallStatus: 'synced',
			lastUpdate: new Date().toISOString(),
			machines: {},
		});
		mockGetHeartbeatService.mockReturnValue({
			checkHeartbeats: vi.fn(),
			getState: vi.fn(() => ({ onlineMachines: [], unknownMachines: [], idleMachines: [] })),
			getAllSchedulerMetrics: vi.fn().mockReturnValue(new Map()),
		});
		mockGetInboxStats.mockResolvedValue({ unread: 0, by_priority: {}, by_priority_unread: {} });
		mockLoadPendingDecisions.mockResolvedValue([]);
		mockGetKnownMachineIds.mockReturnValue([...REGISTRY]);
		// Default: PG has no story on this seat (the "before" of every case).
		mockReadMachineLastSeenFromPg.mockReset().mockResolvedValue(null);
	});

	afterEach(() => {
		clearMachineVerdictsForTests();
		delete process.env.ROOSYNC_SHARED_PATH;
		rmSync(tmpDir, { recursive: true, force: true });
	});

	it('PG down → the mirror answers as before (web1 UNKNOWN: absent from this mirror) and the result names the source', async () => {
		const result = await roosyncGetStatus({});

		expect(result.machineLastSeenSource).toBe('mirror');
		expect(result.machineLastSeen).toEqual({
			'myia-ai-01': mirrorAi01,
			'myia-po-2023': mirrorPo2023,
			'myia-web1': null,
		});
		expect(result.flags).toEqual(['UNKNOWN:myia-web1']);
		expect(result.status).toBe('CRITICAL');
		// No mirror value is dressed as a PG one: the field is absent.
		expect(result).not.toHaveProperty('machineLastSeenFromMirror');
	});

	it('seat fresh in PG and absent from the mirror → alive with its real last post (the founding case)', async () => {
		const pgWeb1 = recent(5);
		const pgAi01 = recent(1);
		const pgPo2023 = recent(2);
		mockReadMachineLastSeenFromPg.mockResolvedValue(new Map([
			['myia-web1', pgWeb1],
			['myia-ai-01', pgAi01],
			['myia-po-2023', pgPo2023],
		]));

		const result = await roosyncGetStatus({});

		expect(result.machineLastSeenSource).toBe('pg');
		// The journal's values, not the mirror's (the mirror's are older here).
		expect(result.machineLastSeen).toEqual({
			'myia-ai-01': pgAi01,
			'myia-po-2023': pgPo2023,
			'myia-web1': pgWeb1,
		});
		expect(result.flags).not.toContain('UNKNOWN:myia-web1');
		expect(result.machines).toMatchObject({ online: 3, unknown: 0, total: 3 });
		expect(result.status).toBe('HEALTHY');
		expect(result).not.toHaveProperty('machineLastSeenFromMirror');
	});

	it('seat absent from BOTH surfaces → null / UNKNOWN, exactly as the flags contract says', async () => {
		mockReadMachineLastSeenFromPg.mockResolvedValue(new Map([
			['myia-ai-01', recent(1)],
			['myia-po-2023', recent(2)],
		]));

		const result = await roosyncGetStatus({});

		expect(result.machineLastSeenSource).toBe('pg');
		expect(result.machineLastSeen?.['myia-web1']).toBeNull();
		expect(result.flags).toEqual(['UNKNOWN:myia-web1']);
		expect(result.machines).toMatchObject({ online: 2, unknown: 1, total: 3 });
		expect(result.status).toBe('CRITICAL');
		expect(result).not.toHaveProperty('machineLastSeenFromMirror');
	});

	it('PG answered but a registry machine lives only on the mirror → its value is flagged as a mirror value', async () => {
		const pgWeb1 = recent(5);
		const pgAi01 = recent(1);
		mockReadMachineLastSeenFromPg.mockResolvedValue(new Map([
			['myia-web1', pgWeb1],
			['myia-ai-01', pgAi01],
		]));

		const result = await roosyncGetStatus({});

		expect(result.machineLastSeenSource).toBe('pg');
		expect(result.machineLastSeen).toEqual({
			'myia-ai-01': pgAi01,
			'myia-po-2023': mirrorPo2023,
			'myia-web1': pgWeb1,
		});
		expect(result.machineLastSeenFromMirror).toEqual(['myia-po-2023']);
		expect(result.flags).toEqual([]);
	});

	it('the result contract carries the two new fields (every case parses)', async () => {
		for (const pgAnswer of [null, new Map<string, string>()]) {
			mockReadMachineLastSeenFromPg.mockResolvedValue(pgAnswer);
			const parsed = GetStatusResultSchema.parse(await roosyncGetStatus({}));
			expect(parsed.machineLastSeenSource).toBe(pgAnswer === null ? 'mirror' : 'pg');
		}
		mockReadMachineLastSeenFromPg.mockResolvedValue(new Map([['myia-web1', recent(5)]]));
		const parsed = GetStatusResultSchema.parse(await roosyncGetStatus({}));
		expect(parsed.machineLastSeenSource).toBe('pg');
		expect(parsed.machineLastSeenFromMirror).toEqual(['myia-ai-01', 'myia-po-2023']);
	});

	it('the flags contract text is unchanged: UNKNOWN stays "absence of signal, not a confirmed outage" (#3160)', () => {
		const flagsSchema = GetStatusResultSchema.shape.flags as unknown as { _def: { description?: string } };
		expect(flagsSchema._def.description).toContain('absence de signal observée, PAS une panne confirmée');
	});
});
