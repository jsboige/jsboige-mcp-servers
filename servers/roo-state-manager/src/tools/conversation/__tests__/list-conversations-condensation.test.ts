/**
 * #5234 — synthetic condensation tasks in `conversation_browser list`.
 *
 * When a dashboard condensation falls back to truncation, dashboard.ts writes a
 * synthetic task `_cond-<dashboard key>-<stamp>` into the first Roo/Zoo storage
 * location (#2825 volet A) so the indexer makes the archive searchable. The
 * local disk scan then reads it like any task and derives its `source` from the
 * directory it lies in: the synthetic entry was listed as `source: "zoo"`
 * (7 of the first 100 rows on two seats).
 *
 * Contract asserted here (closure criterion of the issue): with a `_cond-*`
 * task and a real task in the cache, the first never leaves `list` by default
 * and never carries `zoo`; it comes back only behind `source: 'condensation'`,
 * under its own source.
 *
 * @module tools/conversation/__tests__/list-conversations-condensation
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

// ─────────────────── mocks (hoisted) ───────────────────

const { mockScanDisk, mockDetectClaudeLocations } = vi.hoisted(() => ({
  mockScanDisk: vi.fn().mockResolvedValue([]),
  mockDetectClaudeLocations: vi.fn().mockResolvedValue([]),
}));

vi.mock('../../task/disk-scanner.js', () => ({
  scanDiskForNewTasks: (...args: any[]) => mockScanDisk(...args),
  evictGoneLocalTasks: vi.fn(async () => ({ evicted: [], skippedRemote: 0, failOpenRoo: true, failOpenClaude: true })),
}));

// Hermetic Claude tier: `source: 'all'` must not scan this seat's real sessions.
vi.mock('../../../utils/claude-storage-detector.js', () => ({
  ClaudeStorageDetector: {
    detectStorageLocations: (...args: any[]) => mockDetectClaudeLocations(...args),
    analyzeConversation: vi.fn(),
  },
}));

import { listConversationsTool } from '../list-conversations.tool.js';
import { RooStorageDetector } from '../../../utils/roo-storage-detector.js';
import type { StoredConversation } from '../../../services/unified-store/types.js';

// ─────────────────── fixture ───────────────────

const COND_ID = '_cond-workspace-roo-extensions-2026-12-23T04-50-41';
const REAL_ID = '6b175c67-1f2a-4c3d-9e4f-0a1b2c3d4e5f';

function makeTask(taskId: string, title: string): StoredConversation {
  return {
    taskId,
    metadata: {
      // What `quickAnalyze` derives from the directory (Zoo storage dir), for
      // the synthetic task too: `task_metadata.source` is not consulted there.
      source: 'zoo-code',
      title,
      workspace: 'system',
      mode: 'code-simple',
      timestamp: '2026-12-23T04:50:41.000Z',
      lastActivity: '2026-12-23T04:50:41.000Z',
      createdAt: '2026-12-23T04:50:41.000Z',
      messageCount: 1,
      actionCount: 0,
      totalSize: 512,
    },
    messages: [],
  } as unknown as StoredConversation;
}

function makeCache(): Map<string, StoredConversation> {
  return new Map<string, StoredConversation>([
    [REAL_ID, makeTask(REAL_ID, 'a real task')],
    [COND_ID, makeTask(COND_ID, '[Condensation summary] workspace-roo-extensions')],
  ]);
}

async function listResponse(args: Record<string, unknown>): Promise<Record<string, any>> {
  const result = await listConversationsTool.handler(args, makeCache());
  return JSON.parse((result.content[0] as any).text);
}

async function list(args: Record<string, unknown>): Promise<Array<Record<string, unknown>>> {
  return (await listResponse(args)).conversations;
}

// ─────────────────── setup ───────────────────

beforeEach(() => {
  vi.clearAllMocks();
  mockScanDisk.mockResolvedValue([]);
  mockDetectClaudeLocations.mockResolvedValue([]);
  // vi.spyOn works where vi.mock fails for RooStorageDetector (#1123)
  vi.spyOn(RooStorageDetector, 'detectStorageLocations').mockResolvedValue(['/mock/storage']);
});

// ─────────────────── tests ───────────────────

describe('#5234 — list leaves the synthetic condensation tasks out', () => {
  test('default call: the real task is listed, the _cond-* one is not', async () => {
    const rows = await list({});
    expect(rows.map(r => r.taskId)).toEqual([REAL_ID]);
  });

  test('source: "roo" — same as the default', async () => {
    const rows = await list({ source: 'roo' });
    expect(rows.map(r => r.taskId)).toEqual([REAL_ID]);
  });

  test('source: "all" — the Zoo-vs-Claude reading no longer counts it', async () => {
    const rows = await list({ source: 'all' });
    expect(rows.map(r => r.taskId)).toEqual([REAL_ID]);
    expect(rows.some(r => isCond(r))).toBe(false);
  });

  test('source: "claude" — nothing synthetic either', async () => {
    const rows = await list({ source: 'claude' });
    expect(rows.some(r => isCond(r))).toBe(false);
  });

  test('the rows left out are counted: condensation_rows_omitted = 1 when one is omitted', async () => {
    for (const args of [{}, { source: 'roo' }, { source: 'all' }]) {
      const response = await listResponse(args);
      expect(response.condensation_rows_omitted).toBe(1);
    }
  });

  test('the count is absent when no condensation row was left out', async () => {
    // source: 'condensation' keeps them — nothing left out.
    expect('condensation_rows_omitted' in await listResponse({ source: 'condensation' })).toBe(false);
    // source: 'claude' never reads the Roo/Zoo tasks: nothing synthetic in its rows.
    expect('condensation_rows_omitted' in await listResponse({ source: 'claude' })).toBe(false);
    // A cache with no synthetic row at all.
    mockScanDisk.mockResolvedValue([]);
    const onlyReal = new Map<string, StoredConversation>([[REAL_ID, makeTask(REAL_ID, 'a real task')]]);
    const result = await listConversationsTool.handler({}, onlyReal);
    const response = JSON.parse((result.content[0] as any).text);
    expect(response.conversations.map((r: any) => r.taskId)).toEqual([REAL_ID]);
    expect('condensation_rows_omitted' in response).toBe(false);
  });
});

describe('#5234 — source: "condensation" is the only way they come back', () => {
  test('only the _cond-* task is returned, under its own source', async () => {
    const rows = await list({ source: 'condensation' });
    expect(rows.map(r => r.taskId)).toEqual([COND_ID]);
    expect(rows[0].source).toBe('condensation');
  });

  test('a synthetic row never carries "zoo", whatever the metadata says', async () => {
    const rows = await list({ source: 'condensation' });
    for (const row of rows.filter(isCond)) {
      expect(row.source).not.toBe('zoo');
      expect(row.source).not.toBe('roo');
    }
    // Both sources in the cache: the discriminator is the id, not the directory.
    expect(new Set(rows.map(r => r.source))).toEqual(new Set(['condensation']));
  });
});

function isCond(row: Record<string, unknown>): boolean {
  return String(row.taskId).startsWith('_cond-');
}
