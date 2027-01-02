/**
 * roo-extensions #5342 (volet B of #5338) — output contract of `conversation_browser`.
 *
 * Same rule as `dashboard-json-contract.test.ts` and its messaging twin: one case per
 * action and per notable state, and what is frozen is the SHAPE of the answer as it goes
 * on the wire — keys, JSON types and key ORDER (a cut output keeps its first keys) — never
 * the values. Three actions answer JSON (`list`, `tree`, `current`) and two of the four
 * forms of `summarize`; the others answer text, recorded here as `'text'`, so that a move
 * from text to JSON, or back, shows up as a contract change too.
 *
 * To change the contract on purpose: `UPDATE_GOLDEN=1` rewrites the golden, and its diff
 * is read in the PR like any other API change.
 */

import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { readFile, writeFile } from 'fs/promises';
import * as path from 'path';
import { fileURLToPath } from 'url';

vi.mock('../../task/disk-scanner.js', () => ({
  scanDiskForNewTasks: vi.fn(async () => []),
  evictGoneLocalTasks: vi.fn(async () => ({ evicted: [], skippedRemote: 0, failOpenRoo: true, failOpenClaude: true })),
}));
vi.mock('../../../utils/task-instruction-index.js', () => ({
  globalTaskInstructionIndex: {
    getStats: vi.fn(() => ({ totalInstructions: 1 })),
    getParentsForInstruction: vi.fn(async () => []),
    addInstruction: vi.fn(),
  },
}));

import { handleConversationBrowser } from '../conversation-browser.js';
import { RooStorageDetector } from '../../../utils/roo-storage-detector.js';
import type { StoredConversation } from '../../../services/unified-store/types.js';

const GOLDEN_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'conversation-browser-json-contract.golden.json');
const UPDATE_GOLDEN = process.env.UPDATE_GOLDEN === '1';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** One shape per DISTINCT element shape in an array, in order of first appearance. */
function shapeOf(value: Json): Json {
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    const shapes = value.map(item => JSON.stringify(shapeOf(item)));
    return [...new Set(shapes)].map(shape => JSON.parse(shape) as Json);
  }
  if (typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shapeOf(item)]));
  }
  return typeof value;
}

/** A shape for the file and its diff: on one line when it holds, one key per line otherwise. */
function render(shape: Json, indent = ''): string {
  const inline = JSON.stringify(shape);
  if (inline.length <= 100 || shape === null || typeof shape !== 'object') return inline;
  const pad = `${indent} `;
  return Array.isArray(shape)
    ? `[\n${shape.map(item => pad + render(item, pad)).join(',\n')}\n${indent}]`
    : `{\n${Object.entries(shape).map(([key, item]) => `${pad}${JSON.stringify(key)}: ${render(item, pad)}`).join(',\n')}\n${indent}}`;
}

/** The answer on the wire: its error flag, and the shape of its JSON or `'text'`. */
function wireShape(result: { isError?: boolean; content: unknown[] }): Json {
  const shape = (text: string): Json => {
    try {
      return shapeOf(JSON.parse(text) as Json);
    } catch {
      return 'text';
    }
  };
  return {
    isError: result.isError === true,
    content: (result.content as Array<{ type: string; text: string }>).map(item => ({ type: item.type, text: shape(item.text) })),
  };
}

// ─── Store ────────────────────────────────────────────────────────────────

const WORKSPACE = 'D:/contract';

function conversation(taskId: string, overrides: Record<string, unknown> = {}): StoredConversation {
  const { metadata, ...rest } = overrides as { metadata?: object };
  return {
    taskId,
    truncatedInstruction: `Instruction of ${taskId}`,
    isCompleted: true,
    metadata: {
      workspace: WORKSPACE,
      mode: 'code',
      title: `Title of ${taskId}`,
      createdAt: '2026-11-01T12:00:00.000Z',
      lastActivity: '2026-11-02T12:00:00.000Z',
      messageCount: 2,
      actionCount: 1,
      totalSize: 2048,
      source: 'roo',
      dataSource: 'roo',
      ...metadata,
    },
    sequence: [
      { role: 'user', timestamp: '2026-11-01T12:00:00.000Z', content: 'Question', isTruncated: false },
      { role: 'assistant', timestamp: '2026-11-01T12:00:01.000Z', content: 'Réponse', isTruncated: false },
    ],
    ...rest,
  } as unknown as StoredConversation;
}

let store: Map<string, StoredConversation>;

/** A root, its child, its grandchild. */
function seedFamily(): void {
  store.set('root-0001', conversation('root-0001', { metadata: { lastActivity: '2026-11-03T12:00:00.000Z' } }));
  store.set('child-0001', conversation('child-0001', { parentTaskId: 'root-0001' }));
  store.set('grand-0001', conversation('grand-0001', { parentTaskId: 'child-0001' }));
}

/** The same root with enough children to go over a small limit. */
function seedWideFamily(): void {
  seedFamily();
  for (let i = 2; i <= 120; i++) {
    const id = `wide-${String(i).padStart(4, '0')}`;
    store.set(id, conversation(id, { parentTaskId: 'root-0001' }));
  }
}

const trace = { action: 'summarize', summarize_type: 'trace', taskId: 'root-0001' };
const cluster = { action: 'summarize', summarize_type: 'cluster', taskId: 'root-0001' };

const CASES: Array<{ name: string; setup?: () => void; args: Record<string, unknown> }> = [
  { name: 'list', setup: seedFamily, args: { action: 'list', source: 'roo' } },
  { name: 'list / empty', args: { action: 'list', source: 'roo' } },
  { name: 'list / refused argument', args: { action: 'list', source: 'roo', per_page: 5_000 } },
  { name: 'current', setup: seedFamily, args: { action: 'current', workspace: WORKSPACE } },
  { name: 'current / none', args: { action: 'current', workspace: WORKSPACE } },
  { name: 'tree json', setup: seedFamily, args: { action: 'tree', conversation_id: 'child-0001' } },
  { name: 'tree json / over the limit', setup: seedWideFamily, args: { action: 'tree', conversation_id: 'child-0001', max_output_length: 6_000 } },
  { name: 'tree ascii-tree', setup: seedFamily, args: { action: 'tree', conversation_id: 'child-0001', output_format: 'ascii-tree' } },
  { name: 'tree / unknown task', setup: seedFamily, args: { action: 'tree', conversation_id: 'nobody' } },
  { name: 'view', setup: seedFamily, args: { action: 'view', task_id: 'root-0001', workspace: WORKSPACE } },
  { name: 'summarize trace markdown', setup: seedFamily, args: trace },
  { name: 'summarize trace json', setup: seedFamily, args: { ...trace, summarize_output_format: 'json' } },
  {
    name: 'summarize trace json / read from both ends',
    setup: () => { store.set('root-0001', conversation('root-0001', { metadata: { partialRead: true } })); },
    args: { ...trace, summarize_output_format: 'json' },
  },
  { name: 'summarize trace / unknown task', args: trace },
  { name: 'summarize cluster markdown', setup: seedFamily, args: cluster },
  { name: 'summarize cluster json', setup: seedFamily, args: { ...cluster, summarize_output_format: 'json' } },
  { name: 'summarize cluster json / over the limit', setup: seedWideFamily, args: { ...cluster, summarize_output_format: 'json', max_output_length: 20_000 } },
  { name: 'summarize synthesis', setup: seedFamily, args: { ...trace, summarize_type: 'synthesis' } },
  { name: 'unknown action', args: { action: 'nothing' } },
];

describe('conversation_browser — output contract', () => {
  const seen: Record<string, Json> = {};

  beforeEach(() => {
    store = new Map();
    vi.spyOn(RooStorageDetector, 'detectStorageLocations').mockResolvedValue([]);
    for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => {
    if (UPDATE_GOLDEN) await writeFile(GOLDEN_PATH, `${render(seen)}\n`, 'utf8');
  });

  it.each(CASES)('$name', async ({ name, setup, args }) => {
    setup?.();
    const result = await handleConversationBrowser(
      args as never, store, async () => {}, WORKSPACE,
      async id => store.get(id) ?? null,
      async id => [...store.values()].filter(task => (task as { parentTaskId?: string }).parentTaskId === id),
    );
    seen[name] = wireShape(result as never);
    if (UPDATE_GOLDEN) return;

    const golden = JSON.parse(await readFile(GOLDEN_PATH, 'utf8')) as Record<string, Json>;
    // Compared as text: the order of the keys is part of the contract.
    expect(render(seen[name])).toBe(render(golden[name] ?? null));
  });

  it('the golden holds these cases and no other', async () => {
    if (UPDATE_GOLDEN) return;
    const golden = JSON.parse(await readFile(GOLDEN_PATH, 'utf8')) as Record<string, Json>;
    expect(Object.keys(golden)).toEqual(CASES.map(({ name }) => name));
  });
});
