/**
 * Tests pour roosync_diagnose (CONS-#443 Groupe 5)
 * Consolidation de diagnose_env + debug_reset + minimal_test_tool
 *
 * @module tools/roosync/__tests__/diagnose
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { roosyncDiagnose, DiagnoseArgs, DiagnoseResult } from '../diagnose.js';
import { RooSyncService, getRooSyncService } from '../../../services/RooSyncService.js';
import { SkeletonCacheService } from '../../../services/skeleton-cache.service.js';
import * as fs from 'fs/promises';

// Mock du module fs
vi.mock('fs/promises');

// #4004: mock du hot-reload — l'action 'reload' ne doit dépendre ni d'un .env
// réel ni du graphe openai/qdrant que config-reload tire.
vi.mock('../../../services/config-reload.js', () => ({
  reloadConfig: vi.fn()
}));

// #4701: health probes the PG conversation tier through this helper. Mocked so
// the unit tests never reach a database; each test re-arms the default below.
vi.mock('../../../services/unified-store/conversation-list-store.js', () => ({
  getPgConversationTierStatus: vi.fn(),
}));

// #5278: health reads the writer's message-append counters through this
// function. Mocked so the unit tests never depend on a live writer; the default
// ("no PG writer in this process") is re-armed before each test below.
vi.mock('../../../services/unified-store/writer-factory.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../services/unified-store/writer-factory.js')>()),
  readMessageAppendCounters: vi.fn(),
  readWriteOutcomeCounters: vi.fn(),
}));

// #5324: health reads the Worker A lock and the leader's published counters through
// this function. Mocked so the unit tests never touch the lock or the status file of
// a REAL RSM process on this machine; the default ("a follower, no leader status")
// is re-armed before each test below.
vi.mock('../../../services/worker-a-status.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../services/worker-a-status.js')>()),
  readWorkerAStatus: vi.fn(),
}));

import { reloadConfig } from '../../../services/config-reload.js';
import { getPgConversationTierStatus } from '../../../services/unified-store/conversation-list-store.js';
import { readMessageAppendCounters, readWriteOutcomeCounters } from '../../../services/unified-store/writer-factory.js';
import { readWorkerAStatus } from '../../../services/worker-a-status.js';
import type { WorkerAReading, WorkerALeaderStatus } from '../../../services/worker-a-status.js';

// Mock du module os
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return {
    ...actual,
    hostname: vi.fn(() => 'test-machine'),
    uptime: vi.fn(() => 12345),
    totalmem: vi.fn(() => 16000000000),
    freemem: vi.fn(() => 8000000000),
    // #5789 — tmpdir() reste le vrai : le Logger crée son dossier dessous dès sa
    // construction, et '/tmp' désigne <lecteur>:\tmp sous Windows.
    homedir: vi.fn(() => '/home/test')
  };
});

// Mock de RooSyncService
vi.mock('../../../services/RooSyncService.js', async () => {
  const actual = await vi.importActual('../../../services/RooSyncService.js');
  return {
    ...(actual as object),
    getRooSyncService: vi.fn(),
    RooSyncService: {
      getInstance: vi.fn(),
      resetInstance: vi.fn()
    }
  };
});

describe('roosync_diagnose', () => {
  const mockService = {
    getConfig: vi.fn(),
    loadDashboard: vi.fn(),
    clearCache: vi.fn()
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(RooSyncService.getInstance).mockReturnValue(mockService as any);
    mockService.getConfig.mockReturnValue({ machineId: 'test-machine' });
    // #4701 — `restoreAllMocks` in afterEach wipes the implementation of the
    // module-mock factory's vi.fn, so the default is re-armed before each test.
    vi.mocked(getPgConversationTierStatus).mockResolvedValue({ status: 'disabled', conversations: null });
    vi.mocked(readMessageAppendCounters).mockReturnValue(null);
    vi.mocked(readWriteOutcomeCounters).mockReturnValue(null);
    vi.mocked(readWorkerAStatus).mockResolvedValue({ lockPid: 424242, thisProcessIsLeader: false, published: null });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ============================================================
  // Tests action: 'env'
  // ============================================================

  describe('action: env', () => {
    it('should return environment diagnostics with OK status', async () => {
      // Mock fs.access pour réussir toutes les vérifications
      vi.mocked(fs.access).mockResolvedValue(undefined);

      const args: DiagnoseArgs = {
        action: 'env'
      };

      const result: DiagnoseResult = await roosyncDiagnose(args);

      expect(result.success).toBe(true);
      expect(result.action).toBe('env');
      expect(result.message).toContain('OK');
      expect(result.data).toBeDefined();
      expect(result.data.system).toBeDefined();
      expect(result.data.system.platform).toBeDefined();
      expect(result.data.container).toBeDefined();
      expect(result.data.container).toHaveProperty('dockerHost');
      expect(result.data.container).toHaveProperty('isWSL');
      expect(result.data.directories).toBeDefined();
      expect(result.data.status).toBe('OK');
    });

    it('should surface WARNING in the body but keep success:true (warning is not a failure)', async () => {
      // #2766 S2+ (P3) regression guard: a WARNING-level finding (missing dir) must
      // NOT flip success to false. The diagnostic completed; the warning is surfaced
      // in data.status + data.directories for the consumer.
      // Mock fs.access pour échouer sur certains répertoires
      vi.mocked(fs.access).mockRejectedValue({ code: 'ENOENT' });

      const args: DiagnoseArgs = {
        action: 'env'
      };

      const result: DiagnoseResult = await roosyncDiagnose(args);

      expect(result.success).toBe(true);
      expect(result.action).toBe('env');
      expect(result.message).toContain('WARNING');
      expect(result.data.status).toBe('WARNING');
      // #3993: clés renommées — plus de collision directories['.'] entre cwd et
      // sharedState ; les DEUX entrées sont désormais visibles dans le rapport.
      expect(result.data.directories['cwd']).toEqual(
        expect.objectContaining({ exists: false, error: 'ENOENT' })
      );
      expect(result.data.directories['sharedState']).toEqual(
        expect.objectContaining({ exists: false, error: 'ENOENT' })
      );
    });

    it('should keep success:true when only capabilities are DEGRADED', async () => {
      // #2766 S2+ (P3) regression guard: a DEGRADED capability (e.g. embeddings down)
      // is a diagnostic finding surfaced in data.capabilities, not a call failure.
      vi.mocked(fs.access).mockResolvedValue(undefined);
      const capsModule = await import('@vibesync/core/utils/server-capabilities');
      const capsSpy = vi.spyOn(capsModule, 'getServerCapabilities').mockReturnValue({
        isDegraded: () => true,
        getAllDegraded: () => [{ capability: 'embeddings', reason: 'provider 503', since: 'now' }],
        getReport: () => ({ embeddings: 'down' }),
      } as any);

      const result: DiagnoseResult = await roosyncDiagnose({ action: 'env' });

      expect(result.success).toBe(true);
      expect(result.data.status).toBe('DEGRADED');
      expect(result.data.capabilities.available).toBe(false);
      expect(result.data.capabilities.degraded).toHaveLength(1);
      capsSpy.mockRestore();
    });

    it('should check disk space when checkDiskSpace is true', async () => {
      vi.mocked(fs.access).mockResolvedValue(undefined);
      // #3993: statfs mocké — bsize 4096, 1000 blocs dont 400 disponibles
      vi.mocked(fs.statfs).mockResolvedValue({
        bsize: 4096, blocks: 1000, bfree: 500, bavail: 400, files: 0, ffree: 0
      } as any);

      const args: DiagnoseArgs = {
        action: 'env',
        checkDiskSpace: true
      };

      const result: DiagnoseResult = await roosyncDiagnose(args);

      expect(result.success).toBe(true);
      expect(result.action).toBe('env');
      // freeBytes = bavail*bsize = 400*4096 ; totalBytes = blocks*bsize = 1000*4096
      expect(result.data.directories['cwd'].disk).toEqual({
        freeBytes: 400 * 4096,
        totalBytes: 1000 * 4096,
        freePct: 40
      });
      expect(fs.statfs).toHaveBeenCalled();
    });

    it('should NOT call statfs when checkDiskSpace is omitted (#3993 opt-in)', async () => {
      vi.mocked(fs.access).mockResolvedValue(undefined);
      vi.mocked(fs.statfs).mockResolvedValue({
        bsize: 4096, blocks: 1000, bfree: 500, bavail: 400, files: 0, ffree: 0
      } as any);

      await roosyncDiagnose({ action: 'env' });

      expect(fs.statfs).not.toHaveBeenCalled();
    });

    it('should survive a statfs failure with STATFS_UNAVAILABLE, not an error (#3993)', async () => {
      vi.mocked(fs.access).mockResolvedValue(undefined);
      vi.mocked(fs.statfs).mockRejectedValue(Object.assign(new Error('EIO'), { code: 'EIO' }));

      const result: DiagnoseResult = await roosyncDiagnose({ action: 'env', checkDiskSpace: true });

      expect(result.success).toBe(true);
      expect(result.data.status).toBe('OK');
      expect(result.data.directories['cwd'].disk).toEqual(
        expect.objectContaining({ error: 'STATFS_UNAVAILABLE' })
      );
    });

    it('names the resolved identity and each half\'s provenance (#4707)', async () => {
      // Une lane qui se voit attribuer une identité inattendue n'avait aucun
      // moyen de la lire — le rapport nomme maintenant les deux moitiés et la
      // source qui les a produites.
      vi.mocked(fs.access).mockResolvedValue(undefined);
      const savedMachine = process.env.ROOSYNC_MACHINE_ID;
      const savedWorkspace = process.env.ROOSYNC_WORKSPACE_ID;
      process.env.ROOSYNC_MACHINE_ID = 'myia-web1';
      process.env.ROOSYNC_WORKSPACE_ID = 'test-workspace';
      try {
        const result = await roosyncDiagnose({ action: 'env' });

        expect(result.success).toBe(true);
        expect(result.data.identity).toEqual(expect.objectContaining({
          machineId: 'myia-web1',
          workspaceId: 'test-workspace',
          fullId: 'myia-web1:test-workspace',
          machineSource: 'ROOSYNC_MACHINE_ID',
          workspaceSource: 'ROOSYNC_WORKSPACE_ID',
        }));
        // État de la liste de confiance : présence + nombre d'entrées, jamais
        // les valeurs (ce n'est pas un secret, mais le rapport n'en a pas besoin).
        expect(result.data.identity.trustedCallerIds).toEqual(expect.objectContaining({
          present: expect.any(Boolean),
          entries: expect.any(Number),
        }));
      } finally {
        if (savedMachine === undefined) delete process.env.ROOSYNC_MACHINE_ID;
        else process.env.ROOSYNC_MACHINE_ID = savedMachine;
        if (savedWorkspace === undefined) delete process.env.ROOSYNC_WORKSPACE_ID;
        else process.env.ROOSYNC_WORKSPACE_ID = savedWorkspace;
      }
    });
  });

  // ============================================================
  // Tests action: 'debug'
  // ============================================================

  describe('action: debug', () => {
    it('should debug dashboard and reset instance', async () => {
      const mockDashboard = { machines: [], lastUpdate: new Date().toISOString() };
      mockService.loadDashboard.mockResolvedValue(mockDashboard);

      const args: DiagnoseArgs = {
        action: 'debug'
      };

      const result: DiagnoseResult = await roosyncDiagnose(args);

      expect(result.success).toBe(true);
      expect(result.action).toBe('debug');
      expect(result.message).toContain('Dashboard debuggé avec succès');
      expect(RooSyncService.resetInstance).toHaveBeenCalled();
      expect(RooSyncService.getInstance).toHaveBeenCalledWith({ enabled: false });
      expect(mockService.loadDashboard).toHaveBeenCalled();
    });

    it('should include verbose dashboard data when verbose=true', async () => {
      const mockDashboard = { machines: ['machine1', 'machine2'], lastUpdate: new Date().toISOString() };
      mockService.loadDashboard.mockResolvedValue(mockDashboard);

      const args: DiagnoseArgs = {
        action: 'debug',
        verbose: true
      };

      const result: DiagnoseResult = await roosyncDiagnose(args);

      expect(result.success).toBe(true);
      expect(result.action).toBe('debug');
      expect(result.data.debugInfo.dashboard).toEqual(mockDashboard);
    });

    it('should hide dashboard data when verbose=false', async () => {
      const mockDashboard = { machines: ['machine1'], lastUpdate: new Date().toISOString() };
      mockService.loadDashboard.mockResolvedValue(mockDashboard);

      const args: DiagnoseArgs = {
        action: 'debug',
        verbose: false
      };

      const result: DiagnoseResult = await roosyncDiagnose(args);

      expect(result.success).toBe(true);
      expect(result.data.debugInfo.dashboard).toContain('use verbose: true');
    });
  });

  // ============================================================
  // Tests action: 'reset'
  // ============================================================

  describe('action: reset', () => {
    it('should require confirmation to reset service', async () => {
      const args: DiagnoseArgs = {
        action: 'reset'
      };

      const result: DiagnoseResult = await roosyncDiagnose(args);

      expect(result.success).toBe(false);
      expect(result.action).toBe('reset');
      expect(result.message).toContain('Veuillez confirmer');
      expect(RooSyncService.resetInstance).not.toHaveBeenCalled();
    });

    it('should reset service when confirm=true', async () => {
      vi.mocked(getRooSyncService).mockReturnValue(mockService as any);

      const args: DiagnoseArgs = {
        action: 'reset',
        confirm: true
      };

      const result: DiagnoseResult = await roosyncDiagnose(args);

      expect(result.success).toBe(true);
      expect(result.action).toBe('reset');
      expect(result.message).toContain('réinitialisée avec succès');
      expect(RooSyncService.resetInstance).toHaveBeenCalled();
    });

    it('should clear cache when clearCache=true', async () => {
      vi.mocked(getRooSyncService).mockReturnValue(mockService as any);

      const args: DiagnoseArgs = {
        action: 'reset',
        confirm: true,
        clearCache: true
      };

      const result: DiagnoseResult = await roosyncDiagnose(args);

      expect(result.success).toBe(true);
      expect(result.data.debugInfo.cacheCleared).toBe(true);
      expect(mockService.clearCache).toHaveBeenCalled();
    });
  });

  // ============================================================
  // Tests action: 'test'
  // ============================================================

  describe('action: test', () => {
    it('should run minimal test with default message', async () => {
      const args: DiagnoseArgs = {
        action: 'test'
      };

      const result: DiagnoseResult = await roosyncDiagnose(args);

      expect(result.success).toBe(true);
      expect(result.action).toBe('test');
      expect(result.message).toContain('Test minimal réussi');
      expect(result.data.testMessage).toBe('Test minimal OK');
      expect(result.data.mcpStatus).toBe('OK');
    });

    it('should run minimal test with custom message', async () => {
      const customMessage = 'Mon message de test personnalisé';

      const args: DiagnoseArgs = {
        action: 'test',
        message: customMessage
      };

      const result: DiagnoseResult = await roosyncDiagnose(args);

      expect(result.success).toBe(true);
      expect(result.action).toBe('test');
      expect(result.data.testMessage).toBe(customMessage);
    });
  });

  // ============================================================
  // Tests action: 'health' (#1747 sub-issue B)
  // ============================================================

  describe('action: health', () => {
    it('should return skeleton cache tier statistics', async () => {
      const mockStats = {
        tier1_roo: 652,
        tier2_claude: 9,
        tier3_archives: 11562,
        total: 12223,
        config: { enableClaudeTier: true, enableArchiveTier: true },
        cacheAgeMs: 5000,
        stale: false,
        tier3_snapshot: { seeded: false, savedAt: null, ageMs: null, entries: 0 },
      };
      vi.spyOn(SkeletonCacheService, 'getInstance').mockReturnValue({
        getCacheTierStats: vi.fn(() => Promise.resolve(mockStats)),
      } as any);

      const result = await roosyncDiagnose({ action: 'health' });

      expect(result.success).toBe(true);
      expect(result.action).toBe('health');
      expect(result.message).toContain('Tier1(Roo): 652');
      expect(result.message).toContain('Tier2(Claude): 9');
      expect(result.message).toContain('Tier3(Archives): 11562');
      expect(result.message).toContain('Total: 12223');
      expect(result.data.tiers.tier1_roo.count).toBe(652);
      expect(result.data.tiers.tier2_claude.enabled).toBe(true);
      expect(result.data.tiers.tier2_claude.count).toBe(9);
      expect(result.data.tiers.tier3_archives.enabled).toBe(true);
      expect(result.data.totalSkeletons).toBe(12223);
      expect(result.data.envConfig.SKELETON_CLAUDE_TIER).toBe(true);
    });

    // #1747 E — le health-check expose l'état du snapshot Tier 3 (seed boot).
    it('#1747 E: surfaces tier3 snapshot seed state when seeded', async () => {
      const mockStats = {
        tier1_roo: 10,
        tier2_claude: 5,
        tier3_archives: 4500,
        total: 4515,
        config: { enableClaudeTier: true, enableArchiveTier: true },
        cacheAgeMs: null,
        stale: true,
        tier3_snapshot: { seeded: true, savedAt: 123456, ageMs: 7200000, entries: 4500 },
      };
      vi.spyOn(SkeletonCacheService, 'getInstance').mockReturnValue({
        getCacheTierStats: vi.fn(() => Promise.resolve(mockStats)),
      } as any);

      const result = await roosyncDiagnose({ action: 'health' });

      expect(result.success).toBe(true);
      expect(result.message).toContain('Tier3 snapshot: seeded 4500');
      expect(result.message).toContain('7200s ago');
      expect(result.data.tiers.tier3_archives.snapshot).toEqual({
        seeded: true, savedAt: 123456, ageMs: 7200000, entries: 4500,
      });
    });

    it('should show OFF for disabled tiers', async () => {
      const mockStats = {
        tier1_roo: 100,
        tier2_claude: 0,
        tier3_archives: 0,
        total: 100,
        config: { enableClaudeTier: false, enableArchiveTier: false },
        cacheAgeMs: 5000,
        stale: false,
        tier3_snapshot: { seeded: false, savedAt: null, ageMs: null, entries: 0 },
      };
      vi.spyOn(SkeletonCacheService, 'getInstance').mockReturnValue({
        getCacheTierStats: vi.fn(() => Promise.resolve(mockStats)),
      } as any);

      const result = await roosyncDiagnose({ action: 'health' });

      expect(result.success).toBe(true);
      expect(result.message).toContain('Tier2(Claude): OFF');
      expect(result.message).toContain('Tier3(Archives): OFF');
      expect(result.data.tiers.tier2_claude.enabled).toBe(false);
      expect(result.data.tiers.tier3_archives.enabled).toBe(false);
    });

    it('should return valid ISO timestamp', async () => {
      const mockStats = {
        tier1_roo: 0, tier2_claude: 0, tier3_archives: 0, total: 0,
        config: { enableClaudeTier: false, enableArchiveTier: false },
        cacheAgeMs: 5000, stale: false,
        tier3_snapshot: { seeded: false, savedAt: null, ageMs: null, entries: 0 },
      };
      vi.spyOn(SkeletonCacheService, 'getInstance').mockReturnValue({
        getCacheTierStats: vi.fn(() => Promise.resolve(mockStats)),
      } as any);

      const result = await roosyncDiagnose({ action: 'health' });

      expect(result.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });

    // #2963 (rule #1): cache never refreshed → cacheAgeMs null, NOT 56 years
    it('#2963: surfaces "NOT YET MEASURED" when cache has never been refreshed', async () => {
      const mockStats = {
        tier1_roo: 0, tier2_claude: 0, tier3_archives: 0, total: 0,
        config: { enableClaudeTier: false, enableArchiveTier: false },
        cacheAgeMs: null,  // SkeletonCacheService.getCacheTierStats returns null when lastRefreshTime===0
        stale: true,
        tier3_snapshot: { seeded: false, savedAt: null, ageMs: null, entries: 0 },
      };
      vi.spyOn(SkeletonCacheService, 'getInstance').mockReturnValue({
        getCacheTierStats: vi.fn(() => Promise.resolve(mockStats)),
      } as any);

      const result = await roosyncDiagnose({ action: 'health' });

      expect(result.success).toBe(true);
      // Message must distinguish "not yet measured" from "measured at N seconds".
      expect(result.message).toContain('NOT YET MEASURED');
      // The data field preserves the null so consumers can branch on it.
      expect(result.data.cacheAgeMs).toBeNull();
      expect(result.data.stale).toBe(true);
    });

    // #4701 — health must name the source it measures, and measure the tier
    // `list` actually serves. On ai-01 (13/11) it said "Total: 0" while `list`
    // answered 4,753 conversations from PostgreSQL.
    it('#4701: names both sources and reports the PG tier count when ready', async () => {
      const mockStats = {
        tier1_roo: 0, tier2_claude: 0, tier3_archives: 0, total: 0,
        config: { enableClaudeTier: false, enableArchiveTier: false },
        cacheAgeMs: null,  // empty / never-refreshed skeleton cache
        stale: true,
        tier3_snapshot: { seeded: false, savedAt: null, ageMs: null, entries: 0 },
      };
      vi.spyOn(SkeletonCacheService, 'getInstance').mockReturnValue({
        getCacheTierStats: vi.fn(() => Promise.resolve(mockStats)),
      } as any);
      vi.mocked(getPgConversationTierStatus).mockResolvedValueOnce({
        status: 'ready',
        conversations: 4753,
      });

      const result = await roosyncDiagnose({ action: 'health' });

      // Both sources are named, and the served count is present.
      expect(result.message).toContain('memory skeleton cache');
      expect(result.message).toContain('PostgreSQL conversation tier');
      expect(result.message).toContain('4753');
      // Not "Total: 0" as the whole answer — the served tier follows it.
      expect(result.message.indexOf('PostgreSQL conversation tier'))
        .toBeGreaterThan(result.message.indexOf('Total: 0'));
      expect(result.message).toContain('NOT YET MEASURED');
      expect(result.data.measuredSource).toBe('memory-skeleton-cache');
      expect(result.data.pgConversationTier).toEqual({ status: 'ready', conversations: 4753 });
    });

    it('#4701: reports the PG tier as disabled when its gate is off', async () => {
      const mockStats = {
        tier1_roo: 0, tier2_claude: 0, tier3_archives: 0, total: 0,
        config: { enableClaudeTier: false, enableArchiveTier: false },
        cacheAgeMs: 1000, stale: false,
        tier3_snapshot: { seeded: false, savedAt: null, ageMs: null, entries: 0 },
      };
      vi.spyOn(SkeletonCacheService, 'getInstance').mockReturnValue({
        getCacheTierStats: vi.fn(() => Promise.resolve(mockStats)),
      } as any);

      const result = await roosyncDiagnose({ action: 'health' });

      expect(result.message).toContain('PostgreSQL conversation tier');
      expect(result.message).toContain('disabled');
      expect(result.data.pgConversationTier).toEqual({ status: 'disabled', conversations: null });
    });

    it('#4701: surfaces a PG tier failure verbatim, never a silent 0', async () => {
      const mockStats = {
        tier1_roo: 0, tier2_claude: 0, tier3_archives: 0, total: 0,
        config: { enableClaudeTier: false, enableArchiveTier: false },
        cacheAgeMs: 1000, stale: false,
        tier3_snapshot: { seeded: false, savedAt: null, ageMs: null, entries: 0 },
      };
      vi.spyOn(SkeletonCacheService, 'getInstance').mockReturnValue({
        getCacheTierStats: vi.fn(() => Promise.resolve(mockStats)),
      } as any);
      vi.mocked(getPgConversationTierStatus).mockResolvedValueOnce({
        status: 'failed', conversations: null, error: 'connect ECONNREFUSED',
      });

      const result = await roosyncDiagnose({ action: 'health' });

      expect(result.message).toContain('failed — connect ECONNREFUSED');
      expect(result.data.pgConversationTier).toEqual({
        status: 'failed', conversations: null, error: 'connect ECONNREFUSED',
      });
    });
    // #5278/#5324 — a batch held for long was visible only through a console.warn
    // limited to one line per task per hour. health carries the writer's counters;
    // they are the machine's Worker A LEADER's (the refresh that appends runs
    // there alone) — a follower reports what the leader published, and says so.
    const LEADER_PID = 137160;
    const SINCE = '2026-12-11T21:43:52.000Z';
    const LEADER_COUNTS = { anchored: 7, held: 3, ambiguous: 1, preAnchorSkipped: 2, preAnchorAbsent: 1 };
    const ZERO_COUNTS = { anchored: 0, held: 0, ambiguous: 0, preAnchorSkipped: 0, preAnchorAbsent: 0 };
    const COUNTS_LINE = 'anchored 7, held 3 (ambiguous 1), pre-anchor skips 2 (absent 1; per append, not distinct rows)';

    const LEADER_MEMORY = { rss: 1251, heapTotal: 900, heapUsed: 840, external: 210, arrayBuffers: 190 };

    function leaderStatus(over: Partial<WorkerALeaderStatus> = {}): WorkerALeaderStatus {
      return {
        pid: LEADER_PID,
        memory: LEADER_MEMORY,
        since: SINCE,
        updatedAt: Date.now() - 12_000,
        ageMs: 12_000,
        stale: false,
        staleAfterMs: 600_000,
        fromCurrentLeader: true,
        counters: LEADER_COUNTS,
        writeFailures: null,
        deterministicRefused: {},
        heldClaudeSessions: {},
        ...over,
      };
    }

    function stubHealthCache(): void {
      vi.spyOn(SkeletonCacheService, 'getInstance').mockReturnValue({
        getCacheTierStats: vi.fn(() => Promise.resolve({
          tier1_roo: 0, tier2_claude: 0, tier3_archives: 0, total: 0,
          config: { enableClaudeTier: false, enableArchiveTier: false },
          cacheAgeMs: 1000, stale: false,
          tier3_snapshot: { seeded: false, savedAt: null, ageMs: null, entries: 0 },
        })),
      } as any);
    }

    it("#5324: a follower reports the LEADER's published counters — its own zeros never stand for the machine", async () => {
      stubHealthCache();
      // The constat of 11/12 22:33Z: the answering process counts nothing while
      // the leader of the machine appends rows.
      vi.mocked(readMessageAppendCounters).mockReturnValue(ZERO_COUNTS);
      vi.mocked(readWorkerAStatus).mockResolvedValue({
        lockPid: LEADER_PID, thisProcessIsLeader: false, published: leaderStatus(),
      });

      const result = await roosyncDiagnose({ action: 'health' });

      expect(result.data.messageAppends).toEqual({
        scope: 'machine-leader',
        role: 'follower',
        pid: process.pid,
        leaderPid: LEADER_PID,
        source: 'leader-status',
        status: 'counted',
        since: SINCE,
        publishedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        stale: false,
        currentLeader: true,
        ...LEADER_COUNTS,
        writeFailures: null,
        deterministicRefused: {},
        heldClaudeSessions: {},
        thisProcess: { status: 'counted', ...ZERO_COUNTS },
      });
      expect(result.message).toContain('Worker A leader of this machine, PID 137160, since 2026-12-11T21:43:52.000Z, published 12s ago');
      expect(result.message).toContain('is a follower');
      expect(result.message).toContain(`): ${COUNTS_LINE}`);
    });

    it('#5616 review: a session with held rows is named on its own health line, never as refused for good', async () => {
      stubHealthCache();
      vi.mocked(readMessageAppendCounters).mockReturnValue(ZERO_COUNTS);
      vi.mocked(readWorkerAStatus).mockResolvedValue({
        lockPid: LEADER_PID,
        thisProcessIsLeader: false,
        published: leaderStatus({
          deterministicRefused: { 'claude-refused--a': '2026-12-22T20:01:00.000Z' },
          heldClaudeSessions: { 'claude-held--b': '2026-12-22T20:02:00.000Z' },
        }),
      });

      const result = await roosyncDiagnose({ action: 'health' });

      expect(result.data.messageAppends).toMatchObject({
        deterministicRefused: { 'claude-refused--a': '2026-12-22T20:01:00.000Z' },
        heldClaudeSessions: { 'claude-held--b': '2026-12-22T20:02:00.000Z' },
      });
      expect(result.message).toContain('refused for good (deterministic, cursor not frozen): claude-refused--a');
      expect(result.message).toContain('rows held (budget spent, cursor not frozen): claude-held--b');
      expect(result.message, 'the held session is not listed as refused').not.toContain('refused for good (deterministic, cursor not frozen): claude-refused--a, claude-held--b');
    });

    it('#5324: the lookup is keyed by the machineId the Worker A lock uses', async () => {
      stubHealthCache();

      await roosyncDiagnose({ action: 'health' });

      expect(readWorkerAStatus).toHaveBeenCalledWith((process.env.ROOSYNC_MACHINE_ID || 'local').toLowerCase());
    });

    it('#5324: a follower with no leader status says NOT COUNTED and names the leader — never a counted 0', async () => {
      stubHealthCache();
      vi.mocked(readMessageAppendCounters).mockReturnValue(ZERO_COUNTS);
      vi.mocked(readWorkerAStatus).mockResolvedValue({ lockPid: LEADER_PID, thisProcessIsLeader: false, published: null });

      const result = await roosyncDiagnose({ action: 'health' });

      expect(result.data.messageAppends).toEqual({
        scope: 'machine-leader',
        role: 'follower',
        pid: process.pid,
        leaderPid: LEADER_PID,
        source: 'none',
        status: 'no-leader-status',
        since: null,
        publishedAt: null,
        stale: null,
        currentLeader: null,
        anchored: null,
        held: null,
        ambiguous: null,
        preAnchorSkipped: null,
        preAnchorAbsent: null,
        writeFailures: null,
        deterministicRefused: {},
        heldClaudeSessions: {},
        thisProcess: { status: 'counted', ...ZERO_COUNTS },
      });
      expect(result.message).toContain(`Message appends: NOT COUNTED — this process (PID ${process.pid}) is a Worker A follower`);
      expect(result.message).toContain("machine's leader (PID 137160), which published no counters");
    });

    it('#5324: no readable Worker A lock and no status — the message says so', async () => {
      stubHealthCache();
      vi.mocked(readWorkerAStatus).mockResolvedValue({ lockPid: null, thisProcessIsLeader: false, published: null });

      const result = await roosyncDiagnose({ action: 'health' });

      expect(result.data.messageAppends).toMatchObject({ role: 'follower', leaderPid: null, status: 'no-leader-status' });
      expect(result.message).toContain('no readable Worker A lock on this machine');
    });

    it('#5278/#5324: the leader process reports its own live counters', async () => {
      stubHealthCache();
      vi.mocked(readMessageAppendCounters).mockReturnValue(LEADER_COUNTS);
      // What another process published must not win over the leader's live counts.
      vi.mocked(readWorkerAStatus).mockResolvedValue({
        lockPid: process.pid, thisProcessIsLeader: true, published: leaderStatus({ pid: 999, counters: ZERO_COUNTS }),
      });

      const result = await roosyncDiagnose({ action: 'health' });

      expect(result.data.messageAppends).toEqual({
        scope: 'machine-leader',
        role: 'leader',
        pid: process.pid,
        leaderPid: process.pid,
        source: 'this-process',
        status: 'counted',
        since: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        publishedAt: null,
        stale: null,
        currentLeader: true,
        ...LEADER_COUNTS,
        writeFailures: null,
        deterministicRefused: {},
        heldClaudeSessions: {},
        thisProcess: null,
      });
      expect(result.message).toContain(`this process is the Worker A leader of this machine, PID ${process.pid}, since `);
      expect(result.message).toContain(`): ${COUNTS_LINE}`);
    });

    it('#5278/#5324: the leader holding no PG writer says "not counted" — never a bare 0', async () => {
      stubHealthCache();
      vi.mocked(readWorkerAStatus).mockResolvedValue({ lockPid: process.pid, thisProcessIsLeader: true, published: null });

      const result = await roosyncDiagnose({ action: 'health' });

      // A process that counts nothing is not a process that held nothing.
      expect(result.data.messageAppends).toMatchObject({
        role: 'leader', source: 'this-process', status: 'no-pg-writer',
        anchored: null, held: null, ambiguous: null, preAnchorSkipped: null, preAnchorAbsent: null,
        thisProcess: null,
      });
      expect(result.message).toContain('): not counted (no PG writer in this process)');
    });

    it('#5324: a leader that published no PG writer reads "not counted" on a follower too', async () => {
      stubHealthCache();
      vi.mocked(readWorkerAStatus).mockResolvedValue({
        lockPid: LEADER_PID, thisProcessIsLeader: false, published: leaderStatus({ counters: null }),
      });

      const result = await roosyncDiagnose({ action: 'health' });

      expect(result.data.messageAppends).toMatchObject({ status: 'no-pg-writer', anchored: null, held: null });
      expect(result.message).toContain('not counted (no PG writer in the leader process)');
    });

    it('#5324: a stale status, or one from a previous leader, is flagged — never served as current', async () => {
      stubHealthCache();
      vi.mocked(readWorkerAStatus).mockResolvedValue({
        lockPid: 999,
        thisProcessIsLeader: false,
        published: leaderStatus({ stale: true, fromCurrentLeader: false, ageMs: 15 * 60_000, updatedAt: Date.now() - 15 * 60_000 }),
      });

      const result = await roosyncDiagnose({ action: 'health' });

      expect(result.data.messageAppends).toMatchObject({ status: 'counted', stale: true, currentLeader: false, leaderPid: LEADER_PID, anchored: 7 });
      expect(result.message).toContain('published 15 min ago');
      expect(result.message).toContain('STALE: no leader tick completed within the 10-min lock window');
      expect(result.message).toContain('from the PREVIOUS leader: the lock is now held by PID 999');
    });

    it('#5324: an unreadable lock leaves currentLeader null and says it cannot tell', async () => {
      stubHealthCache();
      vi.mocked(readWorkerAStatus).mockResolvedValue({
        lockPid: null, thisProcessIsLeader: false, published: leaderStatus({ fromCurrentLeader: null }),
      });

      const result = await roosyncDiagnose({ action: 'health' });

      expect(result.data.messageAppends).toMatchObject({ currentLeader: null, status: 'counted' });
      expect(result.message).toContain('Worker A lock unreadable: cannot tell whether this leader is current');
    });

    it("#5324: a follower's own appends stay apart from the leader's counts", async () => {
      stubHealthCache();
      vi.mocked(readMessageAppendCounters).mockReturnValue({ anchored: 1, held: 0, ambiguous: 0, preAnchorSkipped: 0, preAnchorAbsent: 0 });
      vi.mocked(readWorkerAStatus).mockResolvedValue({
        lockPid: LEADER_PID, thisProcessIsLeader: false, published: leaderStatus(),
      });

      const result = await roosyncDiagnose({ action: 'health' });

      expect(result.data.messageAppends).toMatchObject({
        ...LEADER_COUNTS,
        thisProcess: { status: 'counted', anchored: 1, held: 0, ambiguous: 0, preAnchorSkipped: 0, preAnchorAbsent: 0 },
      });
    });

    it("roo-extensions#5670: a follower reports the leader's memory next to its own", async () => {
      stubHealthCache();
      vi.mocked(readWorkerAStatus).mockResolvedValue({
        lockPid: LEADER_PID, thisProcessIsLeader: false, published: leaderStatus(),
      });

      const result = await roosyncDiagnose({ action: 'health' });

      expect(result.data.memoryMb).toEqual({
        thisProcess: {
          pid: process.pid, isLeader: false,
          rss: expect.any(Number), heapTotal: expect.any(Number), heapUsed: expect.any(Number),
          external: expect.any(Number), arrayBuffers: expect.any(Number),
        },
        leader: {
          pid: LEADER_PID, publishedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
          stale: false, currentLeader: true, ...LEADER_MEMORY,
        },
      });
      expect((result.data.memoryMb as any).thisProcess.rss).toBeGreaterThan(0);
      expect(result.message).toContain(
        'Worker A leader (PID 137160) 1251 MB (heap used 840 of 900, external 210), published 12s ago');
    });

    it('roo-extensions#5670: a leader on a build that published no memory reads NOT MEASURED — never 0 MB', async () => {
      stubHealthCache();
      vi.mocked(readWorkerAStatus).mockResolvedValue({
        lockPid: LEADER_PID, thisProcessIsLeader: false, published: leaderStatus({ memory: null }),
      });

      const result = await roosyncDiagnose({ action: 'health' });

      expect((result.data.memoryMb as any).leader).toBeNull();
      expect(result.message).toContain('Worker A leader (PID 137160) NOT MEASURED');
      // The counters of the same status stay served.
      expect(result.data.messageAppends).toMatchObject({ status: 'counted', ...LEADER_COUNTS });
    });

    it('roo-extensions#5670: without a leader lock the sentence names no process', async () => {
      stubHealthCache();
      vi.mocked(readWorkerAStatus).mockResolvedValue({ lockPid: null, thisProcessIsLeader: false, published: null });

      const result = await roosyncDiagnose({ action: 'health' });

      expect((result.data.memoryMb as any).leader).toBeNull();
      expect(result.message).toContain('Worker A leader NOT MEASURED (no readable leader lock, no published memory)');
    });

    it('roo-extensions#5670: the leader answers with its own live memory, not with a published one', async () => {
      stubHealthCache();
      vi.mocked(readWorkerAStatus).mockResolvedValue({
        lockPid: process.pid, thisProcessIsLeader: true, published: leaderStatus({ pid: 999 }),
      });

      const result = await roosyncDiagnose({ action: 'health' });

      expect(result.data.memoryMb).toMatchObject({ thisProcess: { pid: process.pid, isLeader: true }, leader: null });
      expect(result.message).toMatch(new RegExp(`Memory: this process \\(PID ${process.pid}\\) \\d+ MB .*, Worker A leader of this machine`));
    });

    it('roo-extensions#5670: a stale memory, or one of a previous leader, is flagged', async () => {
      stubHealthCache();
      vi.mocked(readWorkerAStatus).mockResolvedValue({
        lockPid: 999, thisProcessIsLeader: false,
        published: leaderStatus({ stale: true, fromCurrentLeader: false, ageMs: 15 * 60_000 }),
      });

      const result = await roosyncDiagnose({ action: 'health' });

      expect(result.message).toContain('published 15 min ago — STALE — PREVIOUS leader, the lock is now held by PID 999');
    });

    it('#5324: a follower holding no PG writer reports its own status as no-pg-writer', async () => {
      stubHealthCache();

      const result = await roosyncDiagnose({ action: 'health' });

      expect(result.data.messageAppends.thisProcess).toEqual({
        status: 'no-pg-writer', anchored: null, held: null, ambiguous: null, preAnchorSkipped: null, preAnchorAbsent: null,
      });
    });
  });

  // ============================================================
  // Tests action: 'lifecycle' (#1320, #512 arbitrage A)
  // ============================================================

  describe('action: lifecycle', () => {
    it('should route to reportLifecycle and return success', async () => {
      vi.doMock('../lifecycle.js', () => ({
        reportLifecycle: vi.fn().mockResolvedValue({
          success: true,
          fromState: 'idle',
          toState: 'active',
          machineId: 'test-machine',
          timestamp: new Date().toISOString(),
        }),
      }));

      const args: DiagnoseArgs = {
        action: 'lifecycle',
        state: 'active',
        reason: 'Starting task',
      };

      const result = await roosyncDiagnose(args);

      expect(result.success).toBe(true);
      expect(result.action).toBe('lifecycle');
      expect(result.message).toContain('idle → active');
      expect(result.data.success).toBe(true);
    });

    it('should handle failed lifecycle transition', async () => {
      vi.doMock('../lifecycle.js', () => ({
        reportLifecycle: vi.fn().mockResolvedValue({
          success: false,
          error: 'Invalid transition',
          fromState: 'unknown',
          toState: 'unknown',
        }),
      }));

      const args: DiagnoseArgs = {
        action: 'lifecycle',
        state: 'invalid_state',
      };

      const result = await roosyncDiagnose(args);

      expect(result.success).toBe(false);
      expect(result.message).toContain('Lifecycle transition failed');
    });
  });

  // ============================================================
  // Tests action: 'best-practices' (#1935 Cluster D)
  // ============================================================

  describe('action: best-practices', () => {
    it('should dispatch to getMcpBestPractices and return structured result', async () => {
      const mockResult = {
        content: [{ type: 'text' as const, text: '# MCP Best Practices\n\nGeneral guidance...' }]
      };

      vi.doMock('../../../tools/get_mcp_best_practices.js', () => ({
        getMcpBestPractices: {
          handler: vi.fn().mockResolvedValue(mockResult)
        }
      }));

      const args: DiagnoseArgs = { action: 'best-practices' };
      const result = await roosyncDiagnose(args);

      expect(result.success).toBe(true);
      expect(result.action).toBe('best-practices');
      expect(result.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(result.data).toEqual(mockResult);
    });

    it('should forward mcp_name to handler', async () => {
      const mockHandler = vi.fn().mockResolvedValue({
        content: [{ type: 'text' as const, text: 'Specific MCP guide' }]
      });

      vi.doMock('../../../tools/get_mcp_best_practices.js', () => ({
        getMcpBestPractices: { handler: mockHandler }
      }));

      const args: DiagnoseArgs = { action: 'best-practices', mcp_name: 'roo-state-manager' };
      await roosyncDiagnose(args);

      expect(mockHandler).toHaveBeenCalledWith({ mcp_name: 'roo-state-manager' });
    });
  });

  // ============================================================
  // Tests action: 'analyze' (#1935 Cluster D — routing)
  // ============================================================

  describe('action: analyze', () => {
    it('should dispatch to analyzeRooSyncProblems and return success', async () => {
      const mockResult = {
        content: [{ type: 'text' as const, text: JSON.stringify({ success: true, totalDecisions: 5 }) }],
        isError: false,
      };

      vi.doMock('../../diagnostic/analyze_problems.js', () => ({
        analyzeRooSyncProblems: vi.fn().mockResolvedValue(mockResult)
      }));

      const args: DiagnoseArgs = { action: 'analyze' };
      const result = await roosyncDiagnose(args);

      expect(result.success).toBe(true);
      expect(result.action).toBe('analyze');
      expect(result.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(result.data).toEqual(mockResult);
    });

    it('should forward analyze result data even when isError=true', async () => {
      const mockResult = {
        content: [{ type: 'text' as const, text: JSON.stringify({ success: false, error: 'roadmap not found' }) }],
        isError: true,
      };

      vi.doMock('../../diagnostic/analyze_problems.js', () => ({
        analyzeRooSyncProblems: vi.fn().mockResolvedValue(mockResult)
      }));

      const args: DiagnoseArgs = { action: 'analyze', roadmapPath: '/nonexistent/roadmap.md' };
      const result = await roosyncDiagnose(args);

      expect(result.action).toBe('analyze');
      expect(result.data).toEqual(mockResult);
    });

    it('should report success=false when the parsed payload says so (#2307)', async () => {
      // ROADMAP_NOT_FOUND shape: friendly error, isError UNDEFINED, the verdict
      // lives only in the JSON of content[0].text. The old code read
      // `analyzeResult.success` on the MCP envelope — a field that never
      // exists there — so this case returned success:true (always-green).
      const mockResult = {
        content: [{ type: 'text' as const, text: JSON.stringify({ success: false, code: 'ROADMAP_NOT_FOUND', error: 'sync-roadmap.md introuvable' }) }],
      };

      vi.doMock('../../diagnostic/analyze_problems.js', () => ({
        analyzeRooSyncProblems: vi.fn().mockResolvedValue(mockResult)
      }));

      const args: DiagnoseArgs = { action: 'analyze', roadmapPath: '/gone/roadmap.md' };
      const result = await roosyncDiagnose(args);

      expect(result.success).toBe(false);
      expect(result.action).toBe('analyze');
      expect(result.data).toEqual(mockResult);
    });

    it('should report success=false when the payload text is not JSON (#2307)', async () => {
      const mockResult = {
        content: [{ type: 'text' as const, text: 'not json at all' }],
      };

      vi.doMock('../../diagnostic/analyze_problems.js', () => ({
        analyzeRooSyncProblems: vi.fn().mockResolvedValue(mockResult)
      }));

      const args: DiagnoseArgs = { action: 'analyze' };
      const result = await roosyncDiagnose(args);

      expect(result.success).toBe(false);
    });
  });

  // ============================================================
  // Tests d'erreurs
  // ============================================================

  describe('error handling', () => {
    it('should throw error for unknown action', async () => {
      const args: any = {
        action: 'unknown_action'
      };

      await expect(roosyncDiagnose(args)).rejects.toThrow(/Action non reconnue/);
    });

    it('should wrap errors from env action', async () => {
      vi.mocked(fs.access).mockRejectedValue(new Error('Filesystem error'));

      const args: DiagnoseArgs = {
        action: 'env'
      };

      // L'erreur filesystem est gérée gracieusement, pas d'exception lancée
      const result = await roosyncDiagnose(args);
      expect(result.data.status).toBe('WARNING');
    });

    it('should wrap errors from debug action', async () => {
      mockService.loadDashboard.mockRejectedValue(new Error('Dashboard error'));

      const args: DiagnoseArgs = {
        action: 'debug'
      };

      await expect(roosyncDiagnose(args)).rejects.toThrow(/Dashboard error/);
    });
  });

  // ============================================================
  // Tests de format de sortie
  // ============================================================

  describe('output format', () => {
    it('should return correct result structure for env', async () => {
      vi.mocked(fs.access).mockResolvedValue(undefined);

      const args: DiagnoseArgs = {
        action: 'env'
      };

      const result: DiagnoseResult = await roosyncDiagnose(args);

      expect(result).toHaveProperty('success');
      expect(result).toHaveProperty('action');
      expect(result).toHaveProperty('timestamp');
      expect(result).toHaveProperty('message');
      expect(result).toHaveProperty('data');
      expect(typeof result.timestamp).toBe('string');
      expect(result.action).toBe('env');
    });

    it('should return correct result structure for test', async () => {
      const args: DiagnoseArgs = {
        action: 'test',
        message: 'Test structure'
      };

      const result: DiagnoseResult = await roosyncDiagnose(args);

      expect(result).toHaveProperty('success');
      expect(result).toHaveProperty('action');
      expect(result).toHaveProperty('timestamp');
      expect(result).toHaveProperty('message');
      expect(result).toHaveProperty('data');
      expect(result.action).toBe('test');
    });
  });

  // ============================================================
  // Tests action: 'reload' (#4004 — host-owned muet)
  // ============================================================

  describe('action: reload', () => {
    const baseReport = {
      envPath: '/pkg/.env',
      envFileFound: false,
      changed: [],
      unchangedCount: 0,
      skippedKeys: [],
      hostOwnedKeys: [],
      clientsReset: []
    };

    it('.env absent + clés host-owned → le message dit que la rotation est invisible au reload', async () => {
      vi.mocked(reloadConfig).mockReturnValueOnce({ ...baseReport, hostOnlyCount: 3 } as any);

      const result: DiagnoseResult = await roosyncDiagnose({ action: 'reload' });

      expect(result.success).toBe(true);
      expect(result.message).toContain('rien rechargé');
      expect(result.message).toContain('INVISIBLE');
      expect(result.message).toContain('3 clé(s)');
      expect(result.message).toContain('re-spawn');
    });

    it('.env absent sans clé host-owned → message sobre, pas de fausse alerte', async () => {
      vi.mocked(reloadConfig).mockReturnValueOnce({ ...baseReport, hostOnlyCount: 0 } as any);

      const result: DiagnoseResult = await roosyncDiagnose({ action: 'reload' });

      expect(result.message).toContain('rien rechargé');
      expect(result.message).not.toContain('INVISIBLE');
    });

    it('.env présent avec changement → message de rotation inchangé (non-régression)', async () => {
      vi.mocked(reloadConfig).mockReturnValueOnce({
        ...baseReport,
        envFileFound: true,
        changed: [{ key: 'QDRANT_API_KEY', before: 'len=1 fp=aaaaaaaa', after: 'len=2 fp=bbbbbbbb' }],
        clientsReset: ['qdrantClient']
      } as any);

      const result: DiagnoseResult = await roosyncDiagnose({ action: 'reload' });

      expect(result.message).toContain('1 clé(s) changée(s)');
      expect(result.message).not.toContain('INVISIBLE');
    });
  });
});
