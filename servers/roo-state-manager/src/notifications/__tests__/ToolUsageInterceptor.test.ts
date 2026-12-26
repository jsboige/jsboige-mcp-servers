/**
 * Tests unitaires pour ToolUsageInterceptor v2
 *
 * FIX #1356 v2: Inbox check moved to background interval.
 * Tests verify:
 * - interceptToolCall is zero-I/O for inbox (no readInbox call)
 * - Background interval triggers inbox checks
 * - dispose() cleans up interval
 * - updateConfig toggles background check
 * - Notification emission via background path
 * - Cache refresh still works (non-blocking)
 * - Error resilience
 *
 * @module notifications/__tests__/ToolUsageInterceptor.test
 * @version 2.0.0
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

// ─────────────────── mocks (vi.hoisted pour éviter TDZ) ───────────────────

const { mockScanDiskForNewTasks } = vi.hoisted(() => ({
  mockScanDiskForNewTasks: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../tools/task/disk-scanner.js', () => ({
  scanDiskForNewTasks: (...args: any[]) => mockScanDiskForNewTasks(...args),
}));

vi.mock('../../utils/message-helpers.js', () => ({
  getLocalWorkspaceId: () => 'test-workspace',
}));

import { ToolUsageInterceptor, BACKGROUND_UNREAD_PAGE_SIZE } from '../ToolUsageInterceptor.js';
import { NotificationService } from '../NotificationService.js';
import type { InterceptorConfig } from '../ToolUsageInterceptor.js';
import type { StoredConversation } from '../../services/unified-store/types.js';

// ─────────────────── helpers ───────────────────

/** Flush microtask queue (needed with vi.useFakeTimers for async chains) */
const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

function makeConfig(overrides: Partial<InterceptorConfig> = {}): InterceptorConfig {
  return {
    machineId: 'test-machine',
    checkInbox: false,
    refreshCache: false,
    minPriority: 'MEDIUM',
    ...overrides,
  };
}

function makeMockMessageManager(
  unreadItems: Array<{ id: string; priority?: string }> = [],
  messageMap: Record<string, any> = {},
  inboxCachePartial = false
) {
  return {
    readInbox: vi.fn().mockResolvedValue(unreadItems),
    getMessage: vi.fn((id: string) => Promise.resolve(messageMap[id] ?? null)),
    isInboxCachePartial: vi.fn(() => inboxCachePartial),
    // #5431 volet 2 (a) — the exact counts, as the aggregate would answer
    // them. Derived from the same items here: the page and the counts agree,
    // which is the case the pre-existing footer tests describe.
    getUnreadPriorityCounts: vi.fn(async () => ({
      unread: unreadItems.length,
      urgent: unreadItems.filter((m) => m.priority === 'URGENT').length,
      high: unreadItems.filter((m) => m.priority === 'HIGH').length,
    })),
  };
}

function makeMessage(overrides: any = {}) {
  return {
    id: 'msg-1',
    from: 'myia-ai-01',
    to: 'test-machine',
    subject: 'Test subject',
    body: 'Test body',
    priority: 'MEDIUM' as const,
    status: 'unread' as const,
    timestamp: '2026-01-01T10:00:00.000Z',
    ...overrides,
  };
}

// ─────────────────── setup ───────────────────

let notificationService: NotificationService;
let conversationCache: Map<string, StoredConversation>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  notificationService = new NotificationService();
  conversationCache = new Map();
  mockScanDiskForNewTasks.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
});

// ─────────────────── tests ───────────────────

describe('ToolUsageInterceptor', () => {

  // ============================================================
  // Constructor / getStats
  // ============================================================

  describe('constructor + getStats', () => {
    test('initialise avec la configuration fournie', () => {
      const config = makeConfig({ machineId: 'my-machine', checkInbox: true });
      const interceptor = new ToolUsageInterceptor(
        notificationService,
        makeMockMessageManager() as any,
        conversationCache,
        config
      );
      interceptor.dispose();

      const stats = interceptor.getStats();
      expect(stats.config.machineId).toBe('my-machine');
      expect(stats.config.checkInbox).toBe(true);
    });

    test('isActive = true si checkInbox=true', () => {
      const interceptor = new ToolUsageInterceptor(
        notificationService,
        makeMockMessageManager() as any,
        conversationCache,
        makeConfig({ checkInbox: true })
      );
      interceptor.dispose();
      expect(interceptor.getStats().isActive).toBe(true);
    });

    test('isActive = true si refreshCache=true', () => {
      const interceptor = new ToolUsageInterceptor(
        notificationService,
        makeMockMessageManager() as any,
        conversationCache,
        makeConfig({ refreshCache: true })
      );
      expect(interceptor.getStats().isActive).toBe(true);
    });

    test('isActive = false si tout est désactivé', () => {
      const interceptor = new ToolUsageInterceptor(
        notificationService,
        makeMockMessageManager() as any,
        conversationCache,
        makeConfig({ checkInbox: false, refreshCache: false })
      );
      expect(interceptor.getStats().isActive).toBe(false);
    });
  });

  // ============================================================
  // updateConfig
  // ============================================================

  describe('updateConfig', () => {
    test('met à jour la configuration partiellement', () => {
      const interceptor = new ToolUsageInterceptor(
        notificationService,
        makeMockMessageManager() as any,
        conversationCache,
        makeConfig({ machineId: 'original' })
      );

      interceptor.updateConfig({ machineId: 'updated' });

      expect(interceptor.getStats().config.machineId).toBe('updated');
    });

    test('préserve les autres propriétés de config', () => {
      const interceptor = new ToolUsageInterceptor(
        notificationService,
        makeMockMessageManager() as any,
        conversationCache,
        makeConfig({ checkInbox: true, refreshCache: true })
      );
      interceptor.dispose();

      interceptor.updateConfig({ machineId: 'new-machine' });

      expect(interceptor.getStats().config.checkInbox).toBe(true);
      expect(interceptor.getStats().config.refreshCache).toBe(true);
      interceptor.dispose();
    });

    test('enables background check when checkInbox toggled on', async () => {
      const msgManager = makeMockMessageManager();
      const interceptor = new ToolUsageInterceptor(
        notificationService,
        msgManager as any,
        conversationCache,
        makeConfig({ checkInbox: false })
      );

      // No inbox check initially
      await interceptor.interceptToolCall('tool', {}, async () => 'ok');
      expect(msgManager.readInbox).not.toHaveBeenCalled();

      // Toggle on
      interceptor.updateConfig({ checkInbox: true });

      // Trigger the initial delay (5s)
      await vi.advanceTimersByTimeAsync(6_000);
      expect(msgManager.readInbox).toHaveBeenCalledTimes(1);

      interceptor.dispose();
    });

    test('disposes background check when checkInbox toggled off', async () => {
      const msgManager = makeMockMessageManager();
      const interceptor = new ToolUsageInterceptor(
        notificationService,
        msgManager as any,
        conversationCache,
        makeConfig({ checkInbox: true })
      );

      // Trigger initial check
      await vi.advanceTimersByTimeAsync(6_000);
      expect(msgManager.readInbox).toHaveBeenCalledTimes(1);

      // Toggle off
      interceptor.updateConfig({ checkInbox: false });

      // Advance past interval — should NOT trigger another check
      await vi.advanceTimersByTimeAsync(70_000);
      expect(msgManager.readInbox).toHaveBeenCalledTimes(1);
    });
  });

  // ============================================================
  // interceptToolCall - basic execution
  // ============================================================

  describe('interceptToolCall - exécution de base', () => {
    test('exécute la fonction et retourne son résultat', async () => {
      const interceptor = new ToolUsageInterceptor(
        notificationService,
        makeMockMessageManager() as any,
        conversationCache,
        makeConfig()
      );

      const result = await interceptor.interceptToolCall('my_tool', {}, async () => 'expected-result');

      expect(result).toBe('expected-result');
    });

    test("propage l'erreur de la fonction execute", async () => {
      const interceptor = new ToolUsageInterceptor(
        notificationService,
        makeMockMessageManager() as any,
        conversationCache,
        makeConfig()
      );

      await expect(
        interceptor.interceptToolCall('bad_tool', {}, async () => {
          throw new Error('Tool execution failed');
        })
      ).rejects.toThrow('Tool execution failed');
    });

    test('fonctionne avec refreshCache=false et checkInbox=false', async () => {
      const interceptor = new ToolUsageInterceptor(
        notificationService,
        makeMockMessageManager() as any,
        conversationCache,
        makeConfig({ refreshCache: false, checkInbox: false })
      );

      const result = await interceptor.interceptToolCall('tool', {}, async () => 42);

      expect(result).toBe(42);
      expect(mockScanDiskForNewTasks).not.toHaveBeenCalled();
    });
  });

  // ============================================================
  // FIX #1356 v2: interceptToolCall does NOT call readInbox
  // ============================================================

  describe('interceptToolCall - zero I/O for inbox', () => {
    test('readInbox is NOT called during interceptToolCall', async () => {
      const msgManager = makeMockMessageManager();
      const interceptor = new ToolUsageInterceptor(
        notificationService,
        msgManager as any,
        conversationCache,
        makeConfig({ checkInbox: true })
      );

      await interceptor.interceptToolCall('tool', {}, async () => 'ok');
      await interceptor.interceptToolCall('tool2', {}, async () => 'ok2');
      await interceptor.interceptToolCall('tool3', {}, async () => 'ok3');

      // Tool calls should NOT trigger readInbox
      expect(msgManager.readInbox).not.toHaveBeenCalled();

      interceptor.dispose();
    });
  });

  // ============================================================
  // interceptToolCall - refreshCache=true
  // ============================================================

  describe('interceptToolCall - refreshCache=true', () => {
    test('appelle scanDiskForNewTasks (non-bloquant)', async () => {
      const interceptor = new ToolUsageInterceptor(
        notificationService,
        makeMockMessageManager() as any,
        conversationCache,
        makeConfig({ refreshCache: true })
      );

      await interceptor.interceptToolCall('tool', {}, async () => 'ok');

      await vi.advanceTimersByTimeAsync(10);
      expect(mockScanDiskForNewTasks).toHaveBeenCalled();
    });

    test('ne bloque pas si scanDiskForNewTasks échoue', async () => {
      mockScanDiskForNewTasks.mockRejectedValue(new Error('Scan error'));
      const interceptor = new ToolUsageInterceptor(
        notificationService,
        makeMockMessageManager() as any,
        conversationCache,
        makeConfig({ refreshCache: true })
      );

      const result = await interceptor.interceptToolCall('tool', {}, async () => 'ok');
      expect(result).toBe('ok');
    });
  });

  // ============================================================
  // Background inbox check
  // ============================================================

  describe('background inbox check', () => {
    test('first check fires after initial delay', async () => {
      const msgManager = makeMockMessageManager([]);
      const interceptor = new ToolUsageInterceptor(
        notificationService,
        msgManager as any,
        conversationCache,
        makeConfig({ checkInbox: true })
      );

      // Before delay
      expect(msgManager.readInbox).not.toHaveBeenCalled();

      // After initial delay (5s)
      await vi.advanceTimersByTimeAsync(6_000);
      expect(msgManager.readInbox).toHaveBeenCalledTimes(1);

      interceptor.dispose();
    });

    test('the tick asks a page: the unread filter runs in SQL, not on the whole mailbox', async () => {
      const msgManager = makeMockMessageManager([]);
      const interceptor = new ToolUsageInterceptor(
        notificationService,
        msgManager as any,
        conversationCache,
        makeConfig({ checkInbox: true })
      );

      await vi.advanceTimersByTimeAsync(6_000);
      await vi.advanceTimersByTimeAsync(60_000);

      expect(msgManager.readInbox).toHaveBeenNthCalledWith(
        1, 'test-machine', 'unread', undefined, 'test-workspace', 1, BACKGROUND_UNREAD_PAGE_SIZE
      );
      expect(msgManager.readInbox).toHaveBeenNthCalledWith(
        2, 'test-machine', 'unread', undefined, 'test-workspace', 1, BACKGROUND_UNREAD_PAGE_SIZE
      );

      interceptor.dispose();
    });

    test('subsequent checks fire at interval', async () => {
      const msgManager = makeMockMessageManager([]);
      const interceptor = new ToolUsageInterceptor(
        notificationService,
        msgManager as any,
        conversationCache,
        makeConfig({ checkInbox: true })
      );

      // Initial delay
      await vi.advanceTimersByTimeAsync(6_000);
      expect(msgManager.readInbox).toHaveBeenCalledTimes(1);

      // First interval
      await vi.advanceTimersByTimeAsync(60_000);
      expect(msgManager.readInbox).toHaveBeenCalledTimes(2);

      // Second interval
      await vi.advanceTimersByTimeAsync(60_000);
      expect(msgManager.readInbox).toHaveBeenCalledTimes(3);

      interceptor.dispose();
    });

    test('avec nouveaux messages : émet une notification', async () => {
      const msg = makeMessage({ id: 'msg-1', priority: 'HIGH' });
      const msgManager = makeMockMessageManager([msg]);
      const notifySpy = vi.spyOn(notificationService, 'notify').mockResolvedValue(undefined);

      notificationService.loadFilterRules([{
        id: 'allow-all', eventType: 'new_message', condition: {},
        action: 'allow', notifyUser: false,
      }]);

      const interceptor = new ToolUsageInterceptor(
        notificationService,
        msgManager as any,
        conversationCache,
        makeConfig({ checkInbox: true, minPriority: 'LOW' })
      );

      // Trigger initial delay + let async chain resolve
      await vi.advanceTimersByTimeAsync(6_000);
      // Allow the promise chain (readInbox → notifyNewMessages) to settle
      await flushMicrotasks();
      // Flush remaining microtasks
      await vi.advanceTimersByTimeAsync(0);

      expect(notifySpy).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'new_message' })
      );

      interceptor.dispose();
    });

    test('sans nouveaux messages : ne notifie pas', async () => {
      const msgManager = makeMockMessageManager([]);
      const notifySpy = vi.spyOn(notificationService, 'notify');

      const interceptor = new ToolUsageInterceptor(
        notificationService,
        msgManager as any,
        conversationCache,
        makeConfig({ checkInbox: true })
      );

      await vi.advanceTimersByTimeAsync(6_000);

      expect(notifySpy).not.toHaveBeenCalled();

      interceptor.dispose();
    });

    test('déduit les messages déjà notifiés', async () => {
      const msg = makeMessage({ id: 'msg-1', priority: 'HIGH' });
      const msgManager = makeMockMessageManager([msg]);
      const notifySpy = vi.spyOn(notificationService, 'notify').mockResolvedValue(undefined);

      notificationService.loadFilterRules([{
        id: 'allow-all', eventType: 'new_message', condition: {},
        action: 'allow', notifyUser: false,
      }]);

      const interceptor = new ToolUsageInterceptor(
        notificationService,
        msgManager as any,
        conversationCache,
        makeConfig({ checkInbox: true, minPriority: 'LOW' })
      );

      // First check — notifies
      await vi.advanceTimersByTimeAsync(6_000);
      await flushMicrotasks();
      expect(notifySpy).toHaveBeenCalledTimes(1);

      // Second check — same message, should NOT notify again
      notifySpy.mockClear();
      await vi.advanceTimersByTimeAsync(60_000);
      await flushMicrotasks();
      expect(notifySpy).not.toHaveBeenCalled();

      interceptor.dispose();
    });

    test('jsboige/Maintenance#28: the tick does NOT re-resolve unread items through getMessage', async () => {
      const msg = makeMessage({ id: 'msg-1', priority: 'HIGH' });
      const msgManager = makeMockMessageManager([msg]);
      const notifySpy = vi.spyOn(notificationService, 'notify').mockResolvedValue(undefined);

      notificationService.loadFilterRules([{
        id: 'allow-all', eventType: 'new_message', condition: {},
        action: 'allow', notifyUser: false,
      }]);

      const interceptor = new ToolUsageInterceptor(
        notificationService,
        msgManager as any,
        conversationCache,
        makeConfig({ checkInbox: true, minPriority: 'LOW' })
      );

      await vi.advanceTimersByTimeAsync(6_000);
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(60_000);
      await flushMicrotasks();

      // The list items from readInbox are used as-is: zero getMessage
      // round-trips per tick. The old per-unread disk reads (existsSync x3 +
      // readFile per message every 60s) were the sustained DriveFS flood.
      expect(msgManager.readInbox).toHaveBeenCalled();
      expect(msgManager.getMessage).not.toHaveBeenCalled();
      // The notification still fires from the list item alone.
      expect(notifySpy).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'new_message' })
      );

      interceptor.dispose();
    });

    test('erreur readInbox ne crash pas le background check', async () => {
      const msgManager = makeMockMessageManager();
      msgManager.readInbox.mockRejectedValue(new Error('GDrive down'));

      const interceptor = new ToolUsageInterceptor(
        notificationService,
        msgManager as any,
        conversationCache,
        makeConfig({ checkInbox: true })
      );

      // Should not throw
      await vi.advanceTimersByTimeAsync(6_000);

      // Subsequent interval should still fire (resilient)
      await vi.advanceTimersByTimeAsync(60_000);
      expect(msgManager.readInbox).toHaveBeenCalledTimes(2);

      interceptor.dispose();
    });
  });

  // ============================================================
  // dispose
  // ============================================================

  describe('dispose', () => {
    test('stops background interval', async () => {
      const msgManager = makeMockMessageManager([]);
      const interceptor = new ToolUsageInterceptor(
        notificationService,
        msgManager as any,
        conversationCache,
        makeConfig({ checkInbox: true })
      );

      // Trigger initial check
      await vi.advanceTimersByTimeAsync(6_000);
      expect(msgManager.readInbox).toHaveBeenCalledTimes(1);

      interceptor.dispose();

      // Advance past interval — should NOT trigger another check
      await vi.advanceTimersByTimeAsync(120_000);
      expect(msgManager.readInbox).toHaveBeenCalledTimes(1);
    });

    test('safe to call dispose when no interval active', () => {
      const interceptor = new ToolUsageInterceptor(
        notificationService,
        makeMockMessageManager() as any,
        conversationCache,
        makeConfig({ checkInbox: false })
      );

      // Should not throw
      interceptor.dispose();
    });
  });

  // ============================================================
  // refreshCache - cache integration
  // ============================================================

  describe('interceptToolCall - refreshCache integrates new tasks into cache', () => {
    test('new tasks from disk scan are added to conversationCache', async () => {
      const newTask = {
        taskId: 'discovered-task-123',
        metadata: {
          title: 'New Task',
          createdAt: '2026-03-05T01:00:00.000Z',
          lastActivity: '2026-03-05T01:00:00.000Z',
          mode: 'code-simple',
          messageCount: 5,
          actionCount: 2,
          totalSize: 512,
          workspace: '/test/workspace',
        },
        parentTaskId: undefined,
        sequence: [],
      };
      mockScanDiskForNewTasks.mockResolvedValue([newTask]);

      const interceptor = new ToolUsageInterceptor(
        notificationService,
        makeMockMessageManager() as any,
        conversationCache,
        makeConfig({ refreshCache: true })
      );

      await interceptor.interceptToolCall('tool', {}, async () => 'ok');
      await vi.advanceTimersByTimeAsync(50);

      expect(conversationCache.has('discovered-task-123')).toBe(true);
      expect(conversationCache.get('discovered-task-123')?.taskId).toBe('discovered-task-123');
    });

    test('empty scan results do not corrupt cache', async () => {
      conversationCache.set('existing-task', {
        taskId: 'existing-task',
        metadata: {
          title: 'Existing',
          createdAt: '2026-01-01T00:00:00.000Z',
          lastActivity: '2026-01-01T00:00:00.000Z',
          mode: 'code-simple',
          messageCount: 1,
          actionCount: 0,
          totalSize: 100,
        },
      } as any);
      mockScanDiskForNewTasks.mockResolvedValue([]);

      const interceptor = new ToolUsageInterceptor(
        notificationService,
        makeMockMessageManager() as any,
        conversationCache,
        makeConfig({ refreshCache: true })
      );

      await interceptor.interceptToolCall('tool', {}, async () => 'ok');
      await vi.advanceTimersByTimeAsync(50);

      expect(conversationCache.has('existing-task')).toBe(true);
      expect(conversationCache.size).toBe(1);
    });
  });

  // ============================================================
  // Priority handling (via background check)
  // ============================================================

  describe('priorité maximale des messages', () => {
    test('URGENT est la priorité maximale', async () => {
      const msgs = [
        makeMessage({ id: 'm1', priority: 'LOW' }),
        makeMessage({ id: 'm2', priority: 'URGENT' }),
        makeMessage({ id: 'm3', priority: 'HIGH' }),
      ];
      const msgManager = makeMockMessageManager(msgs);
      const notifySpy = vi.spyOn(notificationService, 'notify').mockResolvedValue(undefined);
      notificationService.loadFilterRules([{
        id: 'allow-all', eventType: 'new_message', condition: {},
        action: 'allow', notifyUser: false,
      }]);

      const interceptor = new ToolUsageInterceptor(
        notificationService, msgManager as any, conversationCache,
        makeConfig({ checkInbox: true, minPriority: 'LOW' })
      );

      // Trigger background check
      await vi.advanceTimersByTimeAsync(6_000);
      await flushMicrotasks();

      expect(notifySpy).toHaveBeenCalledWith(
        expect.objectContaining({ priority: 'URGENT' })
      );

      interceptor.dispose();
    });

    test('message en dessous du seuil minPriority : pas de notification', async () => {
      const msg = makeMessage({ id: 'msg-low', priority: 'LOW' });
      const msgManager = makeMockMessageManager([msg]);
      const notifySpy = vi.spyOn(notificationService, 'notify');

      const interceptor = new ToolUsageInterceptor(
        notificationService,
        msgManager as any,
        conversationCache,
        makeConfig({ checkInbox: true, minPriority: 'HIGH' })
      );

      await vi.advanceTimersByTimeAsync(6_000);
      await flushMicrotasks();

      expect(notifySpy).not.toHaveBeenCalled();

      interceptor.dispose();
    });
  });

  // ============================================================
  // #2192 Push notification footer
  // ============================================================

  describe('#2192 push notification footer', () => {
    test('appends footer to string result when unread messages exist', async () => {
      const msg = makeMessage({ id: 'msg-1' });
      const msgManager = makeMockMessageManager([msg]);

      const interceptor = new ToolUsageInterceptor(
        notificationService, msgManager as any, conversationCache,
        makeConfig({ checkInbox: true, minPriority: 'LOW' })
      );

      // Trigger background check to populate pendingFooter
      await vi.advanceTimersByTimeAsync(6_000);
      await flushMicrotasks();

      const result = await interceptor.interceptToolCall('tool', {}, async () => 'result-text');
      expect(result).toContain('[NOTIF]');
      expect(result).toContain('1 message(s) non lu(s)');
      expect(result).toContain('test-machine:test-workspace');
      expect(result).toContain('roosync_messages');

      interceptor.dispose();
    });

    test('no footer when no unread messages', async () => {
      const msgManager = makeMockMessageManager([]);

      const interceptor = new ToolUsageInterceptor(
        notificationService, msgManager as any, conversationCache,
        makeConfig({ checkInbox: true })
      );

      await vi.advanceTimersByTimeAsync(6_000);
      await flushMicrotasks();

      const result = await interceptor.interceptToolCall('tool', {}, async () => 'clean-result');
      expect(result).toBe('clean-result');

      interceptor.dispose();
    });

    test('footer consumed — not repeated on second call without new messages', async () => {
      const msg = makeMessage({ id: 'msg-1' });
      const msgManager = makeMockMessageManager([msg]);

      const interceptor = new ToolUsageInterceptor(
        notificationService, msgManager as any, conversationCache,
        makeConfig({ checkInbox: true, minPriority: 'LOW' })
      );

      await vi.advanceTimersByTimeAsync(6_000);
      await flushMicrotasks();

      // First call consumes footer
      const result1 = await interceptor.interceptToolCall('tool', {}, async () => 'r1');
      expect(result1).toContain('[NOTIF]');

      // Second call — same messages, already notified, but footer rebuilt from all unread
      // After the background check runs again, footer will be rebuilt if messages still unread
      const result2 = await interceptor.interceptToolCall('tool', {}, async () => 'r2');
      expect(result2).toBe('r2'); // No new background check, footer was consumed

      interceptor.dispose();
    });

    test('URGENT count displayed in footer', async () => {
      const msgs = [
        makeMessage({ id: 'm1', priority: 'URGENT' }),
        makeMessage({ id: 'm2', priority: 'MEDIUM' }),
      ];
      const msgManager = makeMockMessageManager(msgs);

      const interceptor = new ToolUsageInterceptor(
        notificationService, msgManager as any, conversationCache,
        makeConfig({ checkInbox: true, minPriority: 'LOW' })
      );

      await vi.advanceTimersByTimeAsync(6_000);
      await flushMicrotasks();

      const result = await interceptor.interceptToolCall('tool', {}, async () => 'r');
      expect(result).toContain('1 URGENT');

      interceptor.dispose();
    });

    test('HIGH count displayed when no URGENT', async () => {
      const msgs = [
        makeMessage({ id: 'm1', priority: 'HIGH' }),
        makeMessage({ id: 'm2', priority: 'MEDIUM' }),
      ];
      const msgManager = makeMockMessageManager(msgs);

      const interceptor = new ToolUsageInterceptor(
        notificationService, msgManager as any, conversationCache,
        makeConfig({ checkInbox: true, minPriority: 'LOW' })
      );

      await vi.advanceTimersByTimeAsync(6_000);
      await flushMicrotasks();

      const result = await interceptor.interceptToolCall('tool', {}, async () => 'r');
      expect(result).toContain('1 HIGH');
      expect(result).not.toContain('URGENT');

      interceptor.dispose();
    });

    test('count capped at max (NOTIFICATIONS_MAX_COUNT)', async () => {
      const items = Array.from({ length: 8 }, (_, i) => makeMessage({ id: `m${i}`, priority: 'MEDIUM' }));
      const msgManager = makeMockMessageManager(items);

      const original = process.env.NOTIFICATIONS_MAX_COUNT;
      process.env.NOTIFICATIONS_MAX_COUNT = '3';

      const interceptor = new ToolUsageInterceptor(
        notificationService, msgManager as any, conversationCache,
        makeConfig({ checkInbox: true, minPriority: 'LOW' })
      );

      await vi.advanceTimersByTimeAsync(6_000);
      await flushMicrotasks();

      const result = await interceptor.interceptToolCall('tool', {}, async () => 'r');
      expect(result).toContain('3+ message(s)');

      // `= undefined` would ASSIGN the string 'undefined' (env vars are strings),
      // leaking a NaN into every later footer build in this worker (#3488).
      if (original === undefined) {
        delete process.env.NOTIFICATIONS_MAX_COUNT;
      } else {
        process.env.NOTIFICATIONS_MAX_COUNT = original;
      }
      interceptor.dispose();
    });

    test('NOTIFICATIONS_FOOTER_ENABLED=false disables footer', async () => {
      const msg = makeMessage({ id: 'msg-1' });
      const msgManager = makeMockMessageManager([msg]);

      const original = process.env.NOTIFICATIONS_FOOTER_ENABLED;
      process.env.NOTIFICATIONS_FOOTER_ENABLED = 'false';

      const interceptor = new ToolUsageInterceptor(
        notificationService, msgManager as any, conversationCache,
        makeConfig({ checkInbox: true, minPriority: 'LOW' })
      );

      await vi.advanceTimersByTimeAsync(6_000);
      await flushMicrotasks();

      const result = await interceptor.interceptToolCall('tool', {}, async () => 'clean');
      expect(result).toBe('clean');

      process.env.NOTIFICATIONS_FOOTER_ENABLED = original;
      interceptor.dispose();
    });

    test('appends footer to MCP text content array', async () => {
      const msg = makeMessage({ id: 'msg-1' });
      const msgManager = makeMockMessageManager([msg]);

      const interceptor = new ToolUsageInterceptor(
        notificationService, msgManager as any, conversationCache,
        makeConfig({ checkInbox: true, minPriority: 'LOW' })
      );

      await vi.advanceTimersByTimeAsync(6_000);
      await flushMicrotasks();

      const toolResult = [{ type: 'text' as const, text: 'original content' }];
      const result = await interceptor.interceptToolCall('tool', {}, async () => toolResult);

      expect(Array.isArray(result)).toBe(true);
      expect((result as any[])[0].text).toContain('[NOTIF]');

      interceptor.dispose();
    });

    test('no footer without background check (no unread)', async () => {
      const interceptor = new ToolUsageInterceptor(
        notificationService, makeMockMessageManager() as any, conversationCache,
        makeConfig({ checkInbox: false })
      );

      // No background check started, no unread messages
      const result = await interceptor.interceptToolCall('tool', {}, async () => 'plain');
      expect(result).toBe('plain');

      interceptor.dispose();
    });

    // #3488: the footer must name its scope. The background tick reads the same
    // recent-slice base as a non-deep inbox call, so on a partial cache it can
    // legitimately disagree with a deep read — but only if the footer SAYS so.
    test('footer names the recent-slice base on a partial cache (#3488)', async () => {
      const msg = makeMessage({ id: 'msg-1' });
      const msgManager = makeMockMessageManager([msg], {}, true);

      const interceptor = new ToolUsageInterceptor(
        notificationService, msgManager as any, conversationCache,
        makeConfig({ checkInbox: true, minPriority: 'LOW' })
      );

      await vi.advanceTimersByTimeAsync(6_000);
      await flushMicrotasks();

      const result = await interceptor.interceptToolCall('tool', {}, async () => 'footer-target');
      expect(result).toContain('[NOTIF]');
      expect(result).toContain('tranche récente du cache');
      expect(result).toContain('deep: true');

      interceptor.dispose();
    });

    // #3488: complete cache — no scope caveat, the count IS pool-wide.
    test('footer carries no slice caveat on a complete cache (#3488)', async () => {
      const msg = makeMessage({ id: 'msg-1' });
      const msgManager = makeMockMessageManager([msg], {}, false);

      const interceptor = new ToolUsageInterceptor(
        notificationService, msgManager as any, conversationCache,
        makeConfig({ checkInbox: true, minPriority: 'LOW' })
      );

      await vi.advanceTimersByTimeAsync(6_000);
      await flushMicrotasks();

      const result = await interceptor.interceptToolCall('tool', {}, async () => 'footer-target');
      expect(result).toContain('[NOTIF]');
      expect(result).not.toContain('tranche récente');

      interceptor.dispose();
    });

    // #3488: "N+" is a display cap, not a count. The incident read three
    // different numbers (33 / 2 / 0 / 421) under one word — a capped counter
    // that doesn't say it's capped is one of them.
    test('footer flags the display cap when unread count exceeds max (#3488)', async () => {
      const unreadItems = Array.from({ length: 7 }, (_, i) => makeMessage({ id: `msg-${i}` }));
      const msgManager = makeMockMessageManager(unreadItems, {}, false);

      const interceptor = new ToolUsageInterceptor(
        notificationService, msgManager as any, conversationCache,
        makeConfig({ checkInbox: true, minPriority: 'LOW' })
      );

      await vi.advanceTimersByTimeAsync(6_000);
      await flushMicrotasks();

      const result = await interceptor.interceptToolCall('tool', {}, async () => 'footer-target');
      expect(result).toContain('5+');
      expect(result).toContain(`plafond d'affichage`);
      expect(result).not.toContain('7 message(s)');

      interceptor.dispose();
    });

    // DEFECT #2192: roosync_messages annexed a stale footer computed at the last
    // 60s background tick — observed as "[NOTIF] N non lu(s)" in the very response
    // of a mark_read/inbox call that had just cleared the inbox. This test MUST
    // fail on origin/main (footer annexed) and pass once the footer is dropped
    // for roosync_messages. Dispatch ai-01 c.203 (option 4: drop, don't recompute).
    test('roosync_messages response carries no stale footer (defect #2192)', async () => {
      const msg = makeMessage({ id: 'msg-1' });
      const msgManager = makeMockMessageManager([msg]);

      const interceptor = new ToolUsageInterceptor(
        notificationService, msgManager as any, conversationCache,
        makeConfig({ checkInbox: true, minPriority: 'LOW' })
      );

      // Background check populates pendingFooter ("[NOTIF] 1 message(s) non lu(s)").
      await vi.advanceTimersByTimeAsync(6_000);
      await flushMicrotasks();

      // Sanity: a normal tool receives the footer (proves pendingFooter is live,
      // so the assertion below is meaningful — not a trivial pass on empty state).
      const otherResult = await interceptor.interceptToolCall('other_tool', {}, async () => 'r-other');
      expect(otherResult).toContain('[NOTIF]');

      // Re-arm pendingFooter via the next background tick (the call above consumed it).
      await vi.advanceTimersByTimeAsync(60_000);
      await flushMicrotasks();

      // DEFECT under test: roosync_messages just read/mutated the inbox, so the
      // pendingFooter (computed at the 60s tick) is stale. Annexing it to this very
      // response is both wrong and useless — the agent just saw its inbox.
      const inboxResult = await interceptor.interceptToolCall('roosync_messages', {}, async () => 'inbox-response');
      expect(inboxResult).toBe('inbox-response');

      interceptor.dispose();
    });
  });
});
