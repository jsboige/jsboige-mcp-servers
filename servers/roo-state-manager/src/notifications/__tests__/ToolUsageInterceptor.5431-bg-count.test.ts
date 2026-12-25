/**
 * roo-extensions#5431 volet 2 (a) — the background tick reads 50 rows and
 * counts the truth.
 *
 * The tick used to read a page of 1,000 unread rows every minute: a cost
 * proportional to the backlog, and — above 1,000 unread — a LOWER bound for
 * the URGENT/HIGH numbers the footer displays, because the counts were taken
 * from the page and the page was full.
 *
 * Option (a) of the issue: ONE aggregate row carries the unread total and the
 * URGENT/HIGH breakdown, and the page shrinks to the 50 newest unread (the
 * base of the id-diff — which ids the tick has not announced yet).
 *
 * The acceptance the issue states:
 *  - the footer string is IDENTICAL to the current one when ≤ 1,000 are
 *    unread — the counts and the page agree there;
 *  - the URGENT/HIGH counts are EXACT above 1,000 — a page of 50 could not
 *    carry them.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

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

function makeConfig(overrides: Partial<InterceptorConfig> = {}): InterceptorConfig {
  return {
    machineId: 'test-machine',
    checkInbox: true,
    refreshCache: false,
    minPriority: 'LOW',
    ...overrides,
  };
}

function makeItem(id: string, priority = 'MEDIUM') {
  return {
    id,
    from: 'myia-ai-01',
    to: 'test-machine',
    subject: 's',
    priority,
    status: 'unread',
    timestamp: '2026-01-01T10:00:00.000Z',
  };
}

/** A page of the 50 newest unread — one URGENT among them. */
function pageOfFifty(): ReturnType<typeof makeItem>[] {
  return Array.from({ length: BACKGROUND_UNREAD_PAGE_SIZE }, (_, i) =>
    makeItem(`m${i}`, i === 0 ? 'URGENT' : 'MEDIUM')
  );
}

/** Drive one background tick directly (deterministic — no fake-timer coupling). */
async function runTick(interceptor: ToolUsageInterceptor): Promise<void> {
  await (interceptor as any).backgroundInboxCheck();
}

/** The footer the tick left pending, as the next tool response carries it. */
async function footerOf(interceptor: ToolUsageInterceptor): Promise<string> {
  const result = await interceptor.interceptToolCall('tool', {}, async () => 'R');
  return String(result).slice(1);
}

beforeEach(() => {
  vi.clearAllMocks();
  mockScanDiskForNewTasks.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('#5431 volet 2 (a) — the background tick', () => {
  test('the page asked for is 50 rows, not 1,000', async () => {
    const readInbox = vi.fn().mockResolvedValue(pageOfFifty());
    const interceptor = new ToolUsageInterceptor(
      new NotificationService(),
      {
        readInbox,
        getUnreadPriorityCounts: vi.fn().mockResolvedValue({ unread: 50, urgent: 1, high: 0 }),
        isInboxCachePartial: vi.fn(() => false),
      } as any,
      new Map(),
      makeConfig()
    );

    await runTick(interceptor);

    expect(BACKGROUND_UNREAD_PAGE_SIZE).toBe(50);
    expect(readInbox).toHaveBeenCalledWith(
      'test-machine', 'unread', undefined, 'test-workspace', 1, BACKGROUND_UNREAD_PAGE_SIZE
    );
    interceptor.dispose();
  });

  test('above 1,000 unread the URGENT/HIGH counts are the exact ones', async () => {
    // The page holds 50 rows and ONE of them is URGENT; the aggregate knows
    // of three, among 1,200 unread. The footer must say three.
    const interceptor = new ToolUsageInterceptor(
      new NotificationService(),
      {
        readInbox: vi.fn().mockResolvedValue(pageOfFifty()),
        getUnreadPriorityCounts: vi.fn().mockResolvedValue({ unread: 1200, urgent: 3, high: 2 }),
        isInboxCachePartial: vi.fn(() => false),
      } as any,
      new Map(),
      makeConfig()
    );

    await runTick(interceptor);
    const footer = await footerOf(interceptor);

    expect(footer).toContain('(3 URGENT)');
    expect(footer).not.toContain('(1 URGENT)');
    expect(footer).toContain('5+ message(s) non lu(s) en inbox');
    interceptor.dispose();
  });

  test('at or below 1,000 unread the footer string is the one it was', async () => {
    const items = [
      makeItem('m1', 'URGENT'),
      makeItem('m2', 'MEDIUM'),
      makeItem('m3', 'HIGH'),
    ];

    // (a) the aggregate answered — counts and page agree.
    const withCounts = new ToolUsageInterceptor(
      new NotificationService(),
      {
        readInbox: vi.fn().mockResolvedValue(items),
        getUnreadPriorityCounts: vi.fn().mockResolvedValue({ unread: 3, urgent: 1, high: 1 }),
        isInboxCachePartial: vi.fn(() => false),
      } as any,
      new Map(),
      makeConfig()
    );
    // (b) the aggregate did not answer (a degraded tick): the page's own
    // numbers are the fallback.
    const withoutCounts = new ToolUsageInterceptor(
      new NotificationService(),
      {
        readInbox: vi.fn().mockResolvedValue(items),
        getUnreadPriorityCounts: vi.fn().mockResolvedValue(null),
        isInboxCachePartial: vi.fn(() => false),
      } as any,
      new Map(),
      makeConfig()
    );

    await runTick(withCounts);
    await runTick(withoutCounts);
    const a = await footerOf(withCounts);
    const b = await footerOf(withoutCounts);

    expect(a).toBe(b);
    expect(a).toContain('3 message(s) non lu(s) en inbox (1 URGENT)');
    withCounts.dispose();
    withoutCounts.dispose();
  });

  test('a count failure costs the tick its counts, never its footer', async () => {
    const interceptor = new ToolUsageInterceptor(
      new NotificationService(),
      {
        readInbox: vi.fn().mockResolvedValue([makeItem('m1', 'URGENT')]),
        getUnreadPriorityCounts: vi.fn().mockRejectedValue(new Error('PG down')),
        isInboxCachePartial: vi.fn(() => false),
      } as any,
      new Map(),
      makeConfig()
    );

    await runTick(interceptor);
    const footer = await footerOf(interceptor);

    expect(footer).toContain('[NOTIF]');
    expect(footer).toContain('1 message(s) non lu(s)');
    expect(footer).toContain('(1 URGENT)');
    interceptor.dispose();
  });
});
