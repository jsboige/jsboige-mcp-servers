/**
 * rx#6061 — the store holds the session's size; a windowed skeleton announces it.
 *
 * A Claude transcript past the window (#4352 g9) is read as its head plus its
 * last window: the extract counted 2 162 messages for a session of 46 099 (ai-01,
 * 01/01), and the header announced the extract. The store holds the whole
 * session — one primary-key read gives its size.
 *
 * These tests pin the composition: the pure helper, the read that feeds it, and
 * the counts the PG tier hands back for the rows it dropped (the local skeleton
 * always wins over its PG row).
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ConversationListRow } from '../UnifiedStoreReader.js';
import type { StoredConversation } from '../types.js';

// ─── Reader factory mock (controllable double) ──────────────────────

const mockListConversations = vi.fn().mockResolvedValue([]);
const mockIsNull = vi.fn().mockReturnValue(false);
const mockInit = vi.fn().mockResolvedValue(undefined);
const mockGetConversation = vi.fn().mockResolvedValue(null);
const mockGetMessages = vi.fn().mockResolvedValue([]);

vi.mock('../reader-factory.js', () => ({
  getUnifiedStoreReader: () => ({
    isNull: () => mockIsNull(),
    listConversations: mockListConversations,
    init: mockInit,
    getConversation: mockGetConversation,
    getMessages: mockGetMessages,
  }),
  resetReaderInstance: vi.fn(),
}));

const { mockLoggerWarn } = vi.hoisted(() => ({ mockLoggerWarn: vi.fn() }));

vi.mock('@vibesync/core/utils/logger', () => ({
  createLogger: () => ({
    warn: mockLoggerWarn,
    info: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  }),
}));

import {
  withStoredMessageCount,
  announceStoredMessageCount,
  loadPgConversationTier,
} from '../conversation-list-store.js';

// ─── Fixtures ───────────────────────────────────────────────────────

const WINDOW = 2_162;
const STORED = 46_099;

function windowedSkeleton(messageCount = WINDOW): StoredConversation {
  return {
    taskId: 'claude-c--project--6061',
    metadata: {
      title: 'A long session',
      messageCount,
      actionCount: 0,
      totalSize: 574_000_000,
      lastActivity: '2026-12-31T23:00:00.000Z',
      createdAt: '2026-11-01T00:00:00.000Z',
      machineId: 'myia-po-2023',
      source: 'claude-code',
      dataSource: 'claude',
      partialRead: true,
    } as any,
    sequence: [],
  };
}

function completeSkeleton(messageCount = 3): StoredConversation {
  return {
    taskId: 'claude-c--project--short',
    metadata: {
      title: 'A short session',
      messageCount,
      actionCount: 0,
      totalSize: 4_096,
      lastActivity: '2026-12-31T23:00:00.000Z',
      createdAt: '2026-12-31T21:00:00.000Z',
      machineId: 'myia-po-2023',
      source: 'claude-code',
      dataSource: 'claude',
    } as any,
    sequence: [],
  };
}

function listRow(overrides: Partial<ConversationListRow> = {}): ConversationListRow {
  return {
    task_id: 'task-1',
    machine_id: 'myia-po-2023',
    harness: 'claude',
    workspace: 'c:/project',
    parent_task_id: null,
    title: 'A long session',
    first_ts: '2026-11-01T00:00:00.000Z',
    last_ts: '2026-12-31T23:00:00.000Z',
    msg_count: STORED,
    metadata: { messageCount: WINDOW, partialRead: true },
    first_user_message: null,
    ...overrides,
  };
}

const ORIGINAL_ENV = { ...process.env };

beforeEach(() => {
  vi.clearAllMocks();
  mockIsNull.mockReturnValue(false);
  mockListConversations.mockResolvedValue([]);
  mockInit.mockResolvedValue(undefined);
  mockGetConversation.mockResolvedValue(null);
  mockGetMessages.mockResolvedValue([]);
  // The gate is read at CALL time (#4131): a URL arms it, the flag is not a
  // spelling of "off".
  process.env.UNIFIED_STORE_PG_URL = 'postgres://user@host:5432/db';
  delete process.env.UNIFIED_STORE_CONVERSATION_READ_PG;
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe('rx#6061 — withStoredMessageCount', () => {
  test('a partial read takes the count the store holds', () => {
    const skeleton = windowedSkeleton();

    const announced = withStoredMessageCount(skeleton, STORED);

    expect(announced.metadata.messageCount).toBe(STORED);
    // The floor's flag stays: the SEQUENCE is still a window.
    expect(announced.metadata.partialRead).toBe(true);
    // The count's origin is said, not guessed.
    expect(announced.metadata.messageCountFromStore).toBe(true);
    // Nothing else moves.
    expect(announced.metadata.title).toBe(skeleton.metadata.title);
    expect(announced.taskId).toBe(skeleton.taskId);
  });

  test('a count that is not greater leaves the skeleton alone', () => {
    const skeleton = windowedSkeleton();

    expect(withStoredMessageCount(skeleton, WINDOW)).toBe(skeleton);
    expect(withStoredMessageCount(skeleton, WINDOW - 1)).toBe(skeleton);
  });

  test('no store row leaves the skeleton alone', () => {
    const skeleton = windowedSkeleton();

    expect(withStoredMessageCount(skeleton, null)).toBe(skeleton);
    expect(skeleton.metadata.messageCount).toBe(WINDOW);
  });

  test('a complete read keeps its own count', () => {
    const skeleton = completeSkeleton();

    expect(withStoredMessageCount(skeleton, STORED)).toBe(skeleton);
    expect(skeleton.metadata.messageCount).toBe(3);
  });

  test('a guess takes the count the store holds, in both directions', () => {
    const guess = completeSkeleton();
    guess.metadata = { ...guess.metadata, messageCount: 80_128, messageCountEstimated: true };

    const lower = withStoredMessageCount(guess, 11_570);
    expect(lower.metadata.messageCount).toBe(11_570);
    expect(lower.metadata.messageCountFromStore).toBe(true);
    expect('messageCountEstimated' in lower.metadata).toBe(false);
    expect(withStoredMessageCount(guess, 266_514).metadata.messageCount).toBe(266_514);

    // Nothing better is known: the guess stands, and the input is never rewritten.
    expect(withStoredMessageCount(guess, null)).toBe(guess);
    expect(withStoredMessageCount(guess, 0)).toBe(guess);
    expect(guess.metadata.messageCount).toBe(80_128);
  });
});

describe('rx#6061 — announceStoredMessageCount', () => {
  test('a partial read asks the store, by key', async () => {
    mockGetConversation.mockResolvedValue(listRow());

    const announced = await announceStoredMessageCount(windowedSkeleton());

    expect(announced.metadata.messageCount).toBe(STORED);
    expect(mockGetConversation).toHaveBeenCalledTimes(1);
    expect(mockGetConversation).toHaveBeenCalledWith('claude-c--project--6061');
  });

  test('a complete read asks nothing', async () => {
    const announced = await announceStoredMessageCount(completeSkeleton());

    expect(announced.metadata.messageCount).toBe(3);
    expect(mockGetConversation).not.toHaveBeenCalled();
  });

  test('a store without the row keeps the floor', async () => {
    mockGetConversation.mockResolvedValue(null);

    const announced = await announceStoredMessageCount(windowedSkeleton());

    expect(announced.metadata.messageCount).toBe(WINDOW);
  });

  test('a store that is away keeps the floor, and never throws', async () => {
    mockGetConversation.mockRejectedValue(new Error('connection refused'));

    const announced = await announceStoredMessageCount(windowedSkeleton());

    expect(announced.metadata.messageCount).toBe(WINDOW);
    expect(mockLoggerWarn).toHaveBeenCalled();
  });

  test('no store URL: the skeleton stands, nothing is read', async () => {
    delete process.env.UNIFIED_STORE_PG_URL;

    const announced = await announceStoredMessageCount(windowedSkeleton());

    expect(announced.metadata.messageCount).toBe(WINDOW);
    expect(mockGetConversation).not.toHaveBeenCalled();
  });
});

describe('rx#6061 — the PG tier reports the header of the rows it dropped', () => {
  test('the rows an earlier tier already produced come back as counts', async () => {
    mockListConversations.mockResolvedValue([
      listRow({ task_id: 'already-local', msg_count: STORED }),
      listRow({ task_id: 'pg-only', msg_count: 12 }),
    ]);

    const result = await loadPgConversationTier({}, new Set(['already-local']));

    expect(result.skeletons.map(s => s.taskId)).toEqual(['pg-only']);
    expect(result.headerCounts).toEqual([{ taskId: 'already-local', msgCount: STORED }]);
  });

  test('nothing dropped, no counts: the result keeps its shape', async () => {
    mockListConversations.mockResolvedValue([listRow({ task_id: 'pg-only' })]);

    const result = await loadPgConversationTier({}, new Set());

    expect(result).toEqual({
      status: 'ready',
      rows_read: 1,
      truncated: false,
      skeletons: [expect.objectContaining({ taskId: 'pg-only' })],
      epoch1970_filtered: 0,
    });
    expect(result.headerCounts).toBeUndefined();
  });
});
