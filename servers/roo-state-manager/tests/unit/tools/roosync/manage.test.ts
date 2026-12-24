/**
 * Tests for roosync_manage tool
 *
 * Covers: action routing, mark_read, archive, bulk_mark_read,
 * bulk_archive, cleanup, stats, error handling
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { roosyncManage } from '../../../../src/tools/roosync/manage.js';
// #4731 W3 — real breaker accounting (unmocked in this harness): the mocks
// below reproduce the exact state transitions the real sweeps perform.
import {
    channelPgBreakerState,
    noteChannelPgBackgroundFailure,
    noteChannelPgSweepDeferred,
    resetChannelPgBreakerForTests,
} from '../../../../src/services/unified-store/channel-pg-breaker.js';
void channelPgBreakerState;

const {
    mockGetMessageManager,
    mockGetLocalMachineId,
    mockGetRooSyncService,
    mockParseMachineWorkspace,
    mockMarkAsRead,
    mockGetMessage,
    mockArchiveMessage,
    mockBulkOperation,
    mockGetInboxStats,
    mockCleanupExpiredMessages,
    mockSendExpiryReminders,
    mockReadSeatDaemonStatus,
} = vi.hoisted(() => ({
    mockGetMessageManager: vi.fn(),
    mockGetLocalMachineId: vi.fn(() => 'myia-po-2025'),
    mockGetRooSyncService: vi.fn(),
    mockParseMachineWorkspace: vi.fn((id: string) => ({ machineId: id, workspaceId: 'roo-extensions' })),
    mockMarkAsRead: vi.fn(),
    mockGetMessage: vi.fn(),
    mockArchiveMessage: vi.fn(),
    mockBulkOperation: vi.fn(),
    mockGetInboxStats: vi.fn(),
    mockCleanupExpiredMessages: vi.fn(() => 0),
    mockSendExpiryReminders: vi.fn(() => 0),
    mockReadSeatDaemonStatus: vi.fn(async (_name: string): Promise<any> => null),
}));

vi.mock('../../../../src/services/seat-daemon-lock.js', () => ({
    readSeatDaemonStatus: mockReadSeatDaemonStatus,
}));

vi.mock('../../../../src/services/MessageManager.js', () => ({
    getMessageManager: mockGetMessageManager,
}));

vi.mock('../../../../src/utils/message-helpers.js', async () => {
    // perReaderStatus is the single source of truth for read state: stub it and
    // this test stops exercising the decision it is meant to cover.
    const helpers: Record<string, unknown> = {
        perReaderStatus: (await vi.importActual<any>('../../../../src/utils/message-helpers.js')).perReaderStatus,
        getLocalMachineId: mockGetLocalMachineId,
        getLocalFullId: vi.fn(() => 'myia-po-2025:roo-extensions'),
        parseMachineWorkspace: mockParseMachineWorkspace,
        formatDate: vi.fn((d: string) => d?.substring(0, 10) || ''),
        formatDateFull: vi.fn((d: string) => d || ''),
        getPriorityIcon: vi.fn((p: string) => ''),
        getStatusIcon: vi.fn((s: string) => ''),
        getLocalWorkspaceId: vi.fn(() => 'roo-extensions'),
    };
    return {
        ...helpers,
        // #3591: delegates to this factory's own mocks.
        resolveCallerIdentity: vi.fn((as?: string) => {
            if (!as) {
                return {
                    machineId: (helpers.getLocalMachineId as () => string)(),
                    workspaceId: (helpers.getLocalWorkspaceId as () => string)(),
                    fullId: (helpers.getLocalFullId as () => string)(),
                };
            }
            const idx = as.indexOf(':');
            return idx === -1
                ? { machineId: as, workspaceId: undefined, fullId: as }
                : { machineId: as.substring(0, idx), workspaceId: as.substring(idx + 1), fullId: as };
        }),
    };
});

vi.mock('../../../../src/services/lazy-roosync.js', () => ({
    getRooSyncService: mockGetRooSyncService,
}));

vi.mock('../../../../src/tools/roosync/heartbeat-activity.js', () => ({
    recordRooSyncActivityAsync: vi.fn(),
}));

vi.mock('@vibesync/core/utils/logger', () => ({
    createLogger: () => ({
        info: vi.fn(),
        debug: vi.fn(),
        error: vi.fn(),
        warn: vi.fn(),
    }),
}));

function setupMM() {
    const mm = {
        markAsRead: mockMarkAsRead,
        getMessage: mockGetMessage,
        archiveMessage: mockArchiveMessage,
        bulkOperation: mockBulkOperation,
        getInboxStats: mockGetInboxStats,
        // #3292: stats action also reads the shared-pool histogram + rotation state
        getInboxPoolAges: vi.fn().mockResolvedValue({ total: 0, d0_7: 0, d7_30: 0, d30_90: 0, d90_plus: 0, undated: 0 }),
        getAutoArchiveStatus: vi.fn().mockReturnValue({ running: false, config: null, lastRun: null }),
        // #3292: stats also surfaces the GDrive→PG reconcile daemon state
        getChannelReconcileStatus: vi.fn().mockReturnValue({ running: false, config: null, lastRun: null }),
        cleanupExpiredMessages: mockCleanupExpiredMessages,
        sendExpiryReminders: mockSendExpiryReminders,
    };
    mockGetMessageManager.mockReturnValue(mm);

    mockGetRooSyncService.mockResolvedValue({
        getHeartbeatService: () => ({
            registerHeartbeat: vi.fn().mockResolvedValue(undefined),
        }),
    });

    return mm;
}

describe('roosync_manage', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        setupMM();
    });

    describe('action=mark_read', () => {
        it('marks unread message as read', async () => {
            mockGetMessage.mockResolvedValue({
                id: 'msg-1', subject: 'Test', from: 'ai-01', to: 'po-2025',
                status: 'unread', timestamp: '2026-05-04T00:00:00.000Z',
            });
            const result = await roosyncManage({ action: 'mark_read', message_id: 'msg-1' });
            expect(result.content[0].text).toContain('marqué comme lu');
            expect(mockMarkAsRead).toHaveBeenCalledWith('msg-1', 'myia-po-2025:roo-extensions');
        });

        it('returns not found for missing message', async () => {
            mockGetMessage.mockResolvedValue(null);
            const result = await roosyncManage({ action: 'mark_read', message_id: 'missing' });
            expect(result.content[0].text).toContain('introuvable');
        });

        it('returns already read for read message', async () => {
            mockGetMessage.mockResolvedValue({
                id: 'msg-1', subject: 'Test', from: 'ai-01', to: 'po-2025',
                status: 'read', timestamp: '2026-05-04T00:00:00.000Z',
            });
            const result = await roosyncManage({ action: 'mark_read', message_id: 'msg-1' });
            expect(result.content[0].text).toContain('déjà');
        });

        it('handles broadcast messages with per-machine tracking', async () => {
            mockGetMessage.mockResolvedValue({
                id: 'msg-bc', subject: 'Broadcast', from: 'ai-01', to: 'all',
                status: 'unread', timestamp: '2026-05-04T00:00:00.000Z',
                read_by: [],
            });
            const result = await roosyncManage({ action: 'mark_read', message_id: 'msg-bc' });
            expect(result.content[0].text).toContain('marqué comme lu');
        });

        it('handles already-read broadcast', async () => {
            mockGetMessage.mockResolvedValue({
                id: 'msg-bc', subject: 'Broadcast', from: 'ai-01', to: 'all',
                status: 'unread', timestamp: '2026-05-04T00:00:00.000Z',
                read_by: ['myia-po-2025'],
            });
            const result = await roosyncManage({ action: 'mark_read', message_id: 'msg-bc' });
            expect(result.content[0].text).toContain('déjà');
        });

        it('throws when message_id missing', async () => {
            const result = await roosyncManage({ action: 'mark_read' });
            // The top-level handler catches and returns error content
            expect(result.content[0].text).toContain('Erreur');
        });
    });

    describe('action=archive', () => {
        it('archives a read message', async () => {
            mockGetMessage.mockResolvedValue({
                id: 'msg-2', subject: 'Archive me', from: 'ai-01', to: 'po-2025',
                status: 'read', timestamp: '2026-05-04T00:00:00.000Z',
            });
            const result = await roosyncManage({ action: 'archive', message_id: 'msg-2' });
            expect(result.content[0].text).toContain('archivé');
            expect(mockArchiveMessage).toHaveBeenCalledWith('msg-2');
        });

        it('returns already archived for archived message', async () => {
            mockGetMessage.mockResolvedValue({
                id: 'msg-2', subject: 'Done', from: 'ai-01', to: 'po-2025',
                status: 'archived', timestamp: '2026-05-04T00:00:00.000Z',
            });
            const result = await roosyncManage({ action: 'archive', message_id: 'msg-2' });
            expect(result.content[0].text).toContain('déjà archivé');
        });

        it('returns not found for missing message', async () => {
            mockGetMessage.mockResolvedValue(null);
            const result = await roosyncManage({ action: 'archive', message_id: 'missing' });
            expect(result.content[0].text).toContain('introuvable');
        });

        it('throws when message_id missing', async () => {
            const result = await roosyncManage({ action: 'archive' });
            expect(result.content[0].text).toContain('Erreur');
        });
    });

    describe('action=bulk_mark_read', () => {
        it('calls bulk operation with filters', async () => {
            mockBulkOperation.mockResolvedValue({
                operation: 'mark_read', matched: 3, processed: 3, errors: 0, message_ids: ['a', 'b', 'c'], failed_ids: [],
            });
            const result = await roosyncManage({
                action: 'bulk_mark_read', from: 'test-machine', priority: 'LOW',
            });
            expect(result.content[0].text).toContain('3');
            expect(mockBulkOperation).toHaveBeenCalledWith(
                'myia-po-2025', 'mark_read',
                expect.objectContaining({ from: 'test-machine', priority: 'LOW', status: 'unread' }),
                'roo-extensions' // workspace pass-through (#4285/ms#1466, override #1498/#3702)
            );
        });

        it('handles zero matches', async () => {
            mockBulkOperation.mockResolvedValue({
                operation: 'mark_read', matched: 0, processed: 0, errors: 0, message_ids: [], failed_ids: [],
            });
            const result = await roosyncManage({ action: 'bulk_mark_read' });
            expect(result.content[0].text).toContain('0');
        });
    });

    describe('action=bulk_archive', () => {
        it('calls bulk operation with archive operation', async () => {
            mockBulkOperation.mockResolvedValue({
                operation: 'archive', matched: 5, processed: 5, errors: 0, message_ids: ['x1', 'x2', 'x3', 'x4', 'x5'], failed_ids: [],
            });
            const result = await roosyncManage({
                action: 'bulk_archive', before_date: '2026-04-01T00:00:00Z',
            });
            expect(result.content[0].text).toContain('5');
            expect(mockBulkOperation).toHaveBeenCalledWith(
                'myia-po-2025', 'archive',
                expect.objectContaining({ before_date: '2026-04-01T00:00:00Z' }),
                'roo-extensions' // workspace pass-through (#4285/ms#1466, override #1498/#3702)
            );
        });
    });

    describe('action=cleanup', () => {
        it('runs cleanup steps and returns stats', async () => {
            mockCleanupExpiredMessages.mockResolvedValue(2);
            mockSendExpiryReminders.mockResolvedValue(1);
            mockBulkOperation.mockResolvedValue({
                operation: 'mark_read', matched: 3, processed: 3, errors: 0, message_ids: [], failed_ids: [],
            });
            mockGetInboxStats.mockResolvedValue({
                total: 10, unread: 2, read: 8,
                by_priority: { LOW: 2, MEDIUM: 5, HIGH: 3 },
                by_sender: { 'ai-01': 8, 'po-2023': 2 },
            });
            const result = await roosyncManage({ action: 'cleanup' });
            const text = result.content[0].text;
            expect(text).toContain('Cleanup terminé');
            expect(mockCleanupExpiredMessages).toHaveBeenCalled();
            expect(mockSendExpiryReminders).toHaveBeenCalled();
        });

        it('handles empty cleanup', async () => {
            mockBulkOperation.mockResolvedValue({
                operation: 'mark_read', matched: 0, processed: 0, errors: 0, message_ids: [], failed_ids: [],
            });
            mockGetInboxStats.mockResolvedValue({
                total: 0, unread: 0, read: 0,
                by_priority: {}, by_sender: {},
            });
            const result = await roosyncManage({ action: 'cleanup' });
            expect(result.content[0].text).toContain('Aucune action nécessaire');
        });

        // #4731 W3 — a degraded sweep returns 0 BY DESIGN (B16 deferral):
        // the tool must SAY so; a silent "nothing" would read as a clean pass.
        describe('#4731 W3 — degraded zero is reported, never silent', () => {
            let savedEnv: Record<string, string | undefined>;

            beforeEach(() => {
                resetChannelPgBreakerForTests();
                savedEnv = {
                    UNIFIED_STORE_CHANNEL_PG_PRIMARY: process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY,
                    UNIFIED_STORE_DUAL_WRITE: process.env.UNIFIED_STORE_DUAL_WRITE,
                    UNIFIED_STORE_PG_URL: process.env.UNIFIED_STORE_PG_URL,
                };
                // The DEGRADED branch only fires on a PG_PRIMARY seat; on a
                // READ_PG seat the GDrive fallback serves a REAL count.
                process.env.UNIFIED_STORE_CHANNEL_PG_PRIMARY = '1';
                process.env.UNIFIED_STORE_DUAL_WRITE = '1';
                process.env.UNIFIED_STORE_PG_URL = 'postgres://unit-test.invalid:5432/rsm';
                mockBulkOperation.mockResolvedValue({
                    operation: 'mark_read', matched: 0, processed: 0, errors: 0, message_ids: [], failed_ids: [],
                });
                mockGetInboxStats.mockResolvedValue({
                    total: 0, unread: 0, read: 0,
                    by_priority: {}, by_sender: {},
                });
            });

            afterEach(() => {
                resetChannelPgBreakerForTests();
                for (const [k, v] of Object.entries(savedEnv)) {
                    if (v === undefined) delete process.env[k];
                    else process.env[k] = v;
                }
            });

            it('reports a DEFERRED cleanup sweep (backoff) instead of a silent 0', async () => {
                // The real sweep defers under PG_PRIMARY backoff: counted in
                // the breaker state, returns 0. The mock reproduces exactly
                // that state transition.
                mockCleanupExpiredMessages.mockImplementation(async () => {
                    noteChannelPgSweepDeferred('cleanup');
                    return 0;
                });
                mockSendExpiryReminders.mockResolvedValue(0);
                const result = await roosyncManage({ action: 'cleanup' });
                const text = result.content[0].text;
                expect(text).toContain('Auto-destruct cleanup DIFFÉRÉ');
                expect(text).toContain('rien n\'a été scanné');
            });

            it('reports a DEGRADED cleanup sweep (PG read failure) instead of a silent 0', async () => {
                mockCleanupExpiredMessages.mockImplementation(async () => {
                    noteChannelPgBackgroundFailure();
                    return 0;
                });
                mockSendExpiryReminders.mockResolvedValue(0);
                const result = await roosyncManage({ action: 'cleanup' });
                const text = result.content[0].text;
                expect(text).toContain('Auto-destruct cleanup DÉGRADÉ');
            });

            it('reports a DEFERRED reminder sweep the same way', async () => {
                mockCleanupExpiredMessages.mockResolvedValue(0);
                mockSendExpiryReminders.mockImplementation(async () => {
                    noteChannelPgSweepDeferred('reminder');
                    return 0;
                });
                const result = await roosyncManage({ action: 'cleanup' });
                expect(result.content[0].text).toContain('Rappels d\'expiration DIFFÉRÉS');
            });

            it('a REAL zero stays silent — no false degradation line', async () => {
                mockCleanupExpiredMessages.mockResolvedValue(0);
                mockSendExpiryReminders.mockResolvedValue(0);
                const result = await roosyncManage({ action: 'cleanup' });
                const text = result.content[0].text;
                expect(text).not.toContain('DIFFÉRÉ');
                expect(text).not.toContain('DÉGRADÉ');
            });
        });
    });

    describe('action=stats', () => {
        it('labels unauthenticated peer claims without promoting them to seat status', async () => {
            mockGetInboxStats.mockResolvedValue({ total: 0, unread: 0, read: 0, by_priority: {}, by_sender: {} });
            mockReadSeatDaemonStatus.mockImplementation(async (name: string) => name === 'auto-archive'
                ? { running: true, config: { maxAgeDays: 30, unreadMaxAgeDays: 90, intervalHours: 6 }, lastRun: null }
                : { running: true, config: { lookbackDays: 7, intervalHours: 6 }, lastRun: null });
            const result = await roosyncManage({ action: 'stats', format: 'json' });
            const parsed = JSON.parse(result.content[0].text);
            expect(parsed.rotation.running).toBe(false);
            expect(parsed.rotation_scope).toBe('process');
            expect(parsed.rotation_peer_claim).toBe('running-unverified');
            expect(parsed.channel_reconcile.running).toBe(false);
            expect(parsed.channel_reconcile_scope).toBe('process');
            expect(parsed.channel_reconcile_peer_claim).toBe('running-unverified');
            mockReadSeatDaemonStatus.mockReset().mockResolvedValue(null);
        });

        it('returns inbox statistics', async () => {
            mockGetInboxStats.mockResolvedValue({
                total: 15, unread: 3, read: 12,
                oldest_unread: '2026-05-01T00:00:00.000Z',
                by_priority: { LOW: 5, MEDIUM: 7, HIGH: 3 },
                by_sender: { 'ai-01': 10, 'po-2023': 5 },
            });
            const result = await roosyncManage({ action: 'stats' });
            const text = result.content[0].text;
            expect(text).toContain('Statistiques');
            expect(text).toContain('15');
        });

        it('renders the shared-pool histogram + rotation state (#3292)', async () => {
            mockGetInboxStats.mockResolvedValue({
                total: 0, unread: 0, read: 0,
                by_priority: {}, by_sender: {},
            });
            const result = await roosyncManage({ action: 'stats' });
            const text = result.content[0].text;
            expect(text).toContain('Pool partagé & rotation (#3292)');
            expect(text).toContain('| **Total** | **0** |');
            // Daemon never started on this (mocked) process — stated, not hidden
            expect(text).toContain('jamais démarrée sur ce process');
        });

        it('derives rotation interval from config, not hardcoded defaults (review #1056)', async () => {
            mockGetInboxStats.mockResolvedValue({
                total: 0, unread: 0, read: 0,
                by_priority: {}, by_sender: {},
            });
            const mm = setupMM();
            mm.getAutoArchiveStatus = vi.fn().mockReturnValue({
                running: true,
                config: { maxAgeDays: 30, intervalHours: 12, unreadMaxAgeDays: 90 },
                lastRun: null,
            });
            const result = await roosyncManage({ action: 'stats' });
            const text = result.content[0].text;
            expect(text).toContain('toutes les 12 h');
            expect(text).not.toContain('toutes les 6 h');
        });

        it('renders the GDrive→PG reconcile daemon state (#3292)', async () => {
            mockGetInboxStats.mockResolvedValue({
                total: 0, unread: 0, read: 0,
                by_priority: {}, by_sender: {},
            });
            const mm = setupMM();
            mm.getChannelReconcileStatus = vi.fn().mockReturnValue({
                running: true,
                config: { intervalHours: 12, lookbackDays: 5 },
                lastRun: {
                    at: '2026-09-05T00:00:00.000Z',
                    result: {
                        status: 'ok', sinceId: 'msg-20260829T000000', candidates: 6, candidateIds: 4,
                        alreadyPresent: 3, reconciled: 1, skipped: 0, errors: 0, durationMs: 850,
                    },
                },
            });
            const result = await roosyncManage({ action: 'stats' });
            const text = result.content[0].text;
            expect(text).toContain('Reconcile PG : ✅ actif — lookback 5 j, toutes les 12 h');
            expect(text).toContain('1 row(s) réimportée(s) sur 4 id(s) fenêtre');
        });

        it('stats json format carries pool_files and rotation (#3292)', async () => {
            mockGetInboxStats.mockResolvedValue({
                total: 0, unread: 0, read: 0,
                by_priority: {}, by_sender: {},
            });
            const result = await roosyncManage({ action: 'stats', format: 'json' });
            const parsed = JSON.parse(result.content[0].text);
            expect(parsed.pool_files).toEqual({ total: 0, d0_7: 0, d7_30: 0, d30_90: 0, d90_plus: 0, undated: 0 });
            expect(parsed.rotation).toEqual({ running: false, config: null, lastRun: null });
            expect(parsed.rotation_scope).toBe('process');
            expect(parsed.channel_reconcile).toEqual({ running: false, config: null, lastRun: null });
            expect(parsed.channel_reconcile_scope).toBe('process');
        });
    });

    describe('action validation', () => {
        it('returns error for unknown action', async () => {
            const result = await roosyncManage({ action: 'unknown' as any });
            expect(result.content[0].text).toContain('Erreur');
        });

        it('returns error when no action', async () => {
            const result = await roosyncManage({ action: undefined as any });
            expect(result.content[0].text).toContain('Erreur');
        });
    });

    describe('error handling', () => {
        it('catches and formats exception', async () => {
            mockBulkOperation.mockRejectedValue(new Error('DB connection lost'));
            const result = await roosyncManage({ action: 'bulk_mark_read' });
            expect(result.content[0].text).toContain('Erreur');
            expect(result.content[0].text).toContain('DB connection lost');
        });
    });
});
