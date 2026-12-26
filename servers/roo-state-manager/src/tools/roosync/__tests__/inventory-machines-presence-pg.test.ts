/**
 * #2431 (jsboige-mcp-servers) — roosync_inventory type="machines" (and its
 * type="status" delegation): the presence source is part of the answer.
 *
 * type="machines" used to derive presence from this observer's GDrive mirror
 * alone (#2766), so a seat that appends to PG only read UNKNOWN on every
 * other seat. It now goes through the same resolver as get-status.ts
 * (utils/machine-presence.ts): PostgreSQL first, the mirror as the fallback.
 *
 * Only the PG seam is mocked. The resolver, the header parser and the archive
 * walk are real, on a mirror fixture that carries no line of the seat under
 * test.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

const {
	mockGetKnownMachineIds,
	mockLoadDashboard,
	mockLoadPendingDecisions,
	mockGetConfig,
	mockGetInboxStats,
	mockReadMachineLastSeenFromPg,
} = vi.hoisted(() => ({
	mockGetKnownMachineIds: vi.fn(),
	mockLoadDashboard: vi.fn(),
	mockLoadPendingDecisions: vi.fn(),
	mockGetConfig: vi.fn(),
	mockGetInboxStats: vi.fn(),
	mockReadMachineLastSeenFromPg: vi.fn(),
}));

vi.mock('../../../services/roosync/InventoryService.js', () => ({
	InventoryService: { getInstance: vi.fn() },
}));

vi.mock('../../../services/RooSyncService.js', () => ({
	getRooSyncService: vi.fn(() => ({
		getKnownMachineIds: mockGetKnownMachineIds,
		loadDashboard: mockLoadDashboard,
		loadPendingDecisions: mockLoadPendingDecisions,
		getConfig: mockGetConfig,
		getHeartbeatService: vi.fn(() => ({
			checkHeartbeats: vi.fn(),
			getState: vi.fn(() => ({ onlineMachines: [], unknownMachines: [], idleMachines: [], statistics: {}, heartbeats: new Map() })),
			getAllSchedulerMetrics: vi.fn().mockReturnValue(new Map()),
		})),
	})),
}));

vi.mock('../../../services/MessageManager.js', () => ({
	getMessageManager: vi.fn(() => ({
		getInboxStats: mockGetInboxStats
	})),
}));

vi.mock('../../../services/unified-store/roosync-dashboard-store.js', () => ({
	readDashboardMachineLastSeenFromPg: mockReadMachineLastSeenFromPg,
}));

import { inventoryTool, resetLocalInventoryCacheForTest } from '../inventory.js';
import { clearMachineVerdictsForTests } from '../../../utils/dashboard-activity.js';

const REGISTRY = ['myia-ai-01', 'myia-po-2023', 'myia-web1'];

describe('#2431 — roosync_inventory presence source', () => {
	let tmpDir: string;
	let dashboardsDir: string;
	let mirrorAi01: string;

	const recent = (minutesAgo: number): string =>
		new Date(Date.now() - minutesAgo * 60_000).toISOString();

	beforeEach(() => {
		vi.clearAllMocks();
		resetLocalInventoryCacheForTest();
		clearMachineVerdictsForTests();
		tmpDir = mkdtempSync(join(tmpdir(), 'inventory-2431-'));
		dashboardsDir = join(tmpDir, 'dashboards');
		mkdirSync(dashboardsDir, { recursive: true });
		process.env.ROOSYNC_SHARED_PATH = tmpDir;

		// The observer's mirror: myia-web1 never appears on it.
		mirrorAi01 = recent(10);
		writeFileSync(
			join(dashboardsDir, 'workspace-roo-extensions.md'),
			`### [${mirrorAi01}] myia-ai-01|roo-extensions\n[DONE] something`,
			'utf-8'
		);

		mockGetConfig.mockReturnValue({ machineId: 'myia-ai-01', sharedPath: tmpDir });
		mockLoadDashboard.mockResolvedValue({
			overallStatus: 'synced',
			lastUpdate: new Date().toISOString(),
			machines: {},
		});
		mockLoadPendingDecisions.mockResolvedValue([]);
		mockGetInboxStats.mockResolvedValue({ unread: 0, by_priority: {}, by_priority_unread: {} });
		mockGetKnownMachineIds.mockReturnValue([...REGISTRY]);
		mockReadMachineLastSeenFromPg.mockReset().mockResolvedValue(null);
	});

	afterEach(() => {
		clearMachineVerdictsForTests();
		delete process.env.ROOSYNC_SHARED_PATH;
		rmSync(tmpDir, { recursive: true, force: true });
	});

	describe('type="machines"', () => {
		it('seat fresh in PG and absent from the mirror → online with its real last post, source named', async () => {
			const pgWeb1 = recent(5);
			mockReadMachineLastSeenFromPg.mockResolvedValue(new Map([
				['myia-web1', pgWeb1],
				['myia-ai-01', recent(1)],
			]));

			const result: any = await inventoryTool.execute({ type: 'machines' }, {});

			expect(result.success).toBe(true);
			expect(result.data.machineLastSeenSource).toBe('pg');
			expect(result.data.onlineCount).toBe(2);
			expect(result.data.unknownCount).toBe(1); // myia-po-2023: on no surface
			expect(result.data.machineLastSeen['myia-web1']).toBe(pgWeb1);
			expect(result.data.crossMachineWarning).toContain('Source of this call: PostgreSQL journal (canonical');
			expect(result.data).not.toHaveProperty('machineLastSeenFromMirror');
		});

		it('PG down → the mirror answers (web1 unknown here) and the warning names the mirror', async () => {
			const result: any = await inventoryTool.execute({ type: 'machines' }, {});

			expect(result.data.machineLastSeenSource).toBe('mirror');
			expect(result.data.onlineMachines).toEqual(['myia-ai-01']);
			expect(result.data.unknownMachines).toEqual(['myia-po-2023', 'myia-web1']);
			expect(result.data.machineLastSeen['myia-web1']).toBeNull();
			expect(result.data.crossMachineWarning).toContain("Source of this call: this observer's GDrive mirror");
		});

		it('a registry machine the journal holds no row of is named as a mirror value — in the data and in the warning', async () => {
			const mirrorPo2023 = recent(8);
			writeFileSync(
				join(dashboardsDir, 'workspace-ws.md'),
				`### [${mirrorPo2023}] myia-po-2023|ws\n[DONE] elsewhere`,
				'utf-8'
			);
			const pgWeb1 = recent(5);
			mockReadMachineLastSeenFromPg.mockResolvedValue(new Map([['myia-web1', pgWeb1]]));

			const result: any = await inventoryTool.execute({ type: 'machines', includeDetails: true, status: 'online' }, {});

			expect(result.data.machineLastSeenSource).toBe('pg');
			expect(result.data.machineLastSeenFromMirror).toEqual(['myia-ai-01', 'myia-po-2023']);
			expect(result.data.machineLastSeen['myia-po-2023']).toBe(mirrorPo2023);
			// Registry order; the two mirror values sit next to the PG one, told apart by fromMirror.
			expect(result.data.onlineMachines).toEqual([
				{ machineId: 'myia-ai-01', lastSeen: mirrorAi01 },
				{ machineId: 'myia-po-2023', lastSeen: mirrorPo2023 },
				{ machineId: 'myia-web1', lastSeen: pgWeb1 },
			]);
			expect(result.data.crossMachineWarning).toContain('machines absent from PG: myia-ai-01, myia-po-2023');
		});

		it('summary mode names the source too', async () => {
			mockReadMachineLastSeenFromPg.mockResolvedValue(new Map([['myia-web1', recent(5)]]));

			const result: any = await inventoryTool.execute({ type: 'machines', summary: true }, {});

			expect(result.data.summary).toContain('**Machines (dashboard-derived, source=pg):** online=2, unknown=1');
		});
	});

	describe('type="status" (delegates to roosync_get_status)', () => {
		it('carries the source and the real last post of a seat absent from this mirror', async () => {
			const pgWeb1 = recent(5);
			mockReadMachineLastSeenFromPg.mockResolvedValue(new Map([
				['myia-web1', pgWeb1],
				['myia-ai-01', recent(1)],
				['myia-po-2023', recent(2)],
			]));

			const result: any = await inventoryTool.execute({ type: 'status' }, {});

			expect(result.success).toBe(true);
			expect(result.data.machineLastSeenSource).toBe('pg');
			expect(result.data.machineLastSeen['myia-web1']).toBe(pgWeb1);
			expect(result.data.flags).not.toContain('UNKNOWN:myia-web1');
		});
	});
});
