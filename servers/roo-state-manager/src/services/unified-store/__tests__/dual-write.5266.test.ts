/**
 * #5266 — the rows of a Claude Code skeleton follow the FILE order.
 *
 * The sequence is sorted by timestamp, and a transcript's timestamps are not
 * monotone; numbering the rows by that sort moved a late entry below rows the
 * store already held. When every message carries a `fileOrder` the rows are
 * numbered in the file's order; a skeleton without it (Roo, Zoo) is unchanged.
 *
 * @module services/unified-store/__tests__/dual-write.5266.test
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { dualWriteConversationToStore, mapConversationSliceToRows } from '../dual-write.js';
import { resetWriterInstance } from '../writer-factory.js';
import { NullUnifiedStoreWriter } from '../UnifiedStoreWriter.js';
import type { MessageSkeleton } from '../../../types/conversation.js';
import type { MessageRow, StoredConversation } from '../types.js';

type Item = StoredConversation['sequence'][number];

function message(content: string, timestamp: string, fileOrder?: number): MessageSkeleton {
  return { role: 'user', content, timestamp, isTruncated: false, ...(fileOrder === undefined ? {} : { fileOrder }) };
}

function action(timestamp: string, name: string): Item {
  return { type: 'tool', name, status: 'success', parameters: {}, timestamp };
}

function clearUnifiedStoreEnv(): void {
  delete process.env.UNIFIED_STORE_DUAL_WRITE;
  delete process.env.UNIFIED_STORE_PG_URL;
}

describe('mapSequenceToMessageRows — #5266 file order', () => {
  test('a sequence with fileOrder is numbered in the file order, not the timestamp order', () => {
    // By timestamp: a (0), late (1), b (2). In the file: a, b, late.
    const rows = mapConversationSliceToRows('task-1', [
      message('a', '2026-06-01T10:00:00Z', 0),
      message('late', '2026-06-01T10:01:00Z', 2),
      message('b', '2026-06-01T10:02:00Z', 1),
    ], 0);

    expect(rows.map(r => [r.seq, r.content])).toEqual([[0, 'a'], [1, 'b'], [2, 'late']]);
  });

  test('a sequence WITHOUT fileOrder keeps the timestamp order (Roo, Zoo)', () => {
    const rows = mapConversationSliceToRows('task-1', [
      message('b', '2026-06-01T10:02:00Z'),
      message('a', '2026-06-01T10:00:00Z'),
    ], 0);

    expect(rows.map(r => [r.seq, r.content])).toEqual([[0, 'b'], [1, 'a']]);
  });

  test('a sequence where only SOME messages carry fileOrder is left in its order', () => {
    const rows = mapConversationSliceToRows('task-1', [
      message('b', '2026-06-01T10:02:00Z', 1),
      message('a', '2026-06-01T10:00:00Z'),
    ], 0);

    expect(rows.map(r => r.content)).toEqual(['b', 'a']);
  });

  test('an action stays attached to the message it follows, in the file order', () => {
    const rows = mapConversationSliceToRows('task-1', [
      message('a', '2026-06-01T10:00:00Z', 0),
      message('late', '2026-06-01T10:03:00Z', 2),
      action('2026-06-01T10:03:00Z', 'late-tool'),
      message('b', '2026-06-01T10:02:00Z', 1),
      action('2026-06-01T10:02:00Z', 'b-tool'),
    ], 0);

    expect(rows.map(r => r.content)).toEqual(['a', 'b', 'late']);
    expect(rows[1].tool_calls).toEqual([expect.objectContaining({ name: 'b-tool' })]);
    expect(rows[2].tool_calls).toEqual([expect.objectContaining({ name: 'late-tool' })]);
    expect(rows[0].tool_calls).toBeNull();
  });

  test('seqOffset starts the numbering past the rows the store already holds', () => {
    const rows = mapConversationSliceToRows('task-1', [
      message('a', '2026-06-01T10:00:00Z', 0),
      message('b', '2026-06-01T10:01:00Z', 1),
    ], 4_132);

    expect(rows.map(r => r.seq)).toEqual([4_132, 4_133]);
    expect(rows.every(r => r.task_id === 'task-1' && r.message_id === null)).toBe(true);
  });
});

describe('dualWriteConversationToStore — #5266 file order', () => {
  let rowsSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetWriterInstance();
    vi.unstubAllEnvs();
    clearUnifiedStoreEnv();
    vi.spyOn(console, 'info').mockImplementation(() => {});
    rowsSpy = vi.spyOn(NullUnifiedStoreWriter.prototype, 'upsertMessages').mockResolvedValue({ ok: true, reason: 'written' });
  });

  afterEach(() => {
    resetWriterInstance();
    rowsSpy.mockRestore();
    vi.restoreAllMocks();
  });

  test('a windowed Claude skeleton is written in the file order of the entries it kept', async () => {
    const skeleton: StoredConversation = {
      taskId: 'claude-proj--session',
      metadata: {
        lastActivity: '2026-06-01T10:05:00Z',
        createdAt: '2026-06-01T10:00:00Z',
        messageCount: 4,
        actionCount: 0,
        totalSize: 0,
        source: 'claude-code',
      },
      sequence: [
        message('head', '2026-06-01T10:00:00Z', 0),
        message('tail-2', '2026-06-01T10:03:00Z', 3),
        message('tail-0', '2026-06-01T10:04:00Z', 1),
        message('tail-1', '2026-06-01T10:05:00Z', 2),
      ],
    };

    const result = await dualWriteConversationToStore('claude-proj--session', skeleton);

    expect(result.ok).toBe(true);
    expect(rowsSpy).toHaveBeenCalledTimes(1);
    const rows = rowsSpy.mock.calls[0][0] as MessageRow[];
    expect(rows.map(r => [r.seq, r.content])).toEqual([[0, 'head'], [1, 'tail-0'], [2, 'tail-1'], [3, 'tail-2']]);
  });
});
