/**
 * roo-extensions #5342 — no answer of `conversation_browser` grows with the conversation.
 *
 * Every test goes through the tool's own entry point, on a store large enough to be cut,
 * and checks the same two things: the answer holds in `max_output_length`, and what it
 * says at its top is enough to get the rest (the pointer is FOLLOWED, not just read).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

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
import {
  DEFAULT_MAX_OUTPUT_LENGTH, MIN_MAX_OUTPUT_LENGTH, largestFit, resolveMaxOutputLength,
} from '../output-bound.js';
import { RooStorageDetector } from '../../../utils/roo-storage-detector.js';
import type { StoredConversation } from '../../../services/unified-store/types.js';

const WORKSPACE = 'D:/bounds';
const ROOT = '00000000-root';

// ─── Store ────────────────────────────────────────────────────────────────

function conversation(taskId: string, overrides: Record<string, unknown> = {}): StoredConversation {
  const { metadata, ...rest } = overrides as { metadata?: object };
  return {
    taskId,
    truncatedInstruction: `Instruction of ${taskId} `.repeat(6),
    isCompleted: false,
    metadata: {
      workspace: WORKSPACE,
      mode: 'code',
      title: `Title of ${taskId} `.repeat(3),
      createdAt: '2026-11-01T08:00:00.000Z',
      lastActivity: '2026-11-02T08:00:00.000Z',
      messageCount: 4,
      actionCount: 2,
      totalSize: 2048,
      ...metadata,
    },
    sequence: [],
    ...rest,
  } as unknown as StoredConversation;
}

const marker = (n: number): string => `<<m${String(n).padStart(4, '0')}>>`;
const markersOf = (text: string): number[] =>
  [...new Set([...text.matchAll(/(?:<<|&lt;&lt;)m(\d{4})(?:>>|&gt;&gt;)/g)].map(match => Number(match[1])))].sort((a, b) => a - b);

/** `count` messages of `size` characters, user and assistant in turn, each with its own marker. */
function withMessages(taskId: string, count: number, size: number, metadata: object = {}): StoredConversation {
  return conversation(taskId, {
    metadata: { messageCount: count, ...metadata },
    sequence: Array.from({ length: count }, (_, index) => ({
      role: index % 2 === 0 ? 'user' : 'assistant',
      timestamp: new Date(Date.UTC(2026, 10, 1, 8, 0, index)).toISOString(),
      content: `${'lorem ipsum '.repeat(Math.ceil(size / 12)).slice(0, size)} ${marker(index + 1)}`,
      isTruncated: false,
    })),
  });
}

let store: Map<string, StoredConversation>;

const childrenOf = (id: string): StoredConversation[] =>
  [...store.values()].filter(task => (task as { parentTaskId?: string }).parentTaskId === id);

async function call(args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const result = await handleConversationBrowser(
    args as never, store, async () => {}, WORKSPACE,
    async id => store.get(id) ?? null,
    async id => childrenOf(id),
  );
  return { text: (result.content[0] as { text: string }).text, isError: result.isError === true };
}

/** The answer of a call that must succeed. */
async function answer(args: Record<string, unknown>): Promise<string> {
  const { text, isError } = await call(args);
  expect(isError, text.slice(0, 300)).toBe(false);
  return text;
}

beforeEach(() => {
  store = new Map();
  vi.spyOn(RooStorageDetector, 'detectStorageLocations').mockResolvedValue([]);
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

// ─── The limit itself ─────────────────────────────────────────────────────

describe('max_output_length', () => {
  it('has the default of `view` and a floor', () => {
    for (const absent of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(resolveMaxOutputLength(absent)).toBe(DEFAULT_MAX_OUTPUT_LENGTH);
    }
    expect(resolveMaxOutputLength(10)).toBe(MIN_MAX_OUTPUT_LENGTH);
    expect(resolveMaxOutputLength(50_000.7)).toBe(50_000);
  });

  it('largestFit keeps the longest run that fits, and says when not even one does', async () => {
    const render = (k: number): string => 'x'.repeat(k * 10);
    expect(await largestFit(9, 45, render)).toEqual({ k: 4, text: 'x'.repeat(40) });
    expect((await largestFit(9, 1_000, render)).k).toBe(9);
    expect(await largestFit(9, 5, render)).toEqual({ k: 0, text: '' });
  });
});

// ─── summarize / trace ────────────────────────────────────────────────────

describe('summarize trace', () => {
  const trace = (args: Record<string, unknown>): Promise<string> =>
    answer({ action: 'summarize', summarize_type: 'trace', taskId: 'long', detailLevel: 'Full', ...args });

  it('without a limit, a 600,000-character conversation holds in the default', async () => {
    store.set('long', withMessages('long', 300, 2_000));
    const text = await trace({});

    expect(text.length).toBeLessThanOrEqual(DEFAULT_MAX_OUTPUT_LENGTH);
    expect(text.length).toBeGreaterThan(DEFAULT_MAX_OUTPUT_LENGTH * 0.9);
    const head = text.match(/^> \*\*Réponse partielle\*\* : messages 1 à (\d+) sur 300 \(trace demandée : (\d+) caractères, plafond 300000\)/);
    expect(head, text.slice(0, 200)).not.toBeNull();
    expect(Number(head![2])).toBeGreaterThan(600_000);
    expect(markersOf(text)).toEqual(Array.from({ length: Number(head![1]) }, (_, i) => i + 1));
  });

  it.each(['markdown', 'html'])('%s: following the pointer gives every message once, in order', async format => {
    store.set('long', withMessages('long', 120, 900));
    const seen: number[] = [];
    let startIndex: number | undefined;
    for (let page = 0; page < 60; page++) {
      const text = await trace({ summarize_output_format: format, max_output_length: 20_000, startIndex });
      expect(text.length).toBeLessThanOrEqual(20_000);
      seen.push(...markersOf(text));
      const next = text.match(/Suite : même appel avec startIndex: (\d+)\./);
      if (!next) break;
      startIndex = Number(next[1]);
    }
    expect(seen).toEqual(Array.from({ length: 120 }, (_, i) => i + 1));
  });

  it('keeps the requested end in the pointer', async () => {
    store.set('long', withMessages('long', 120, 900));
    const text = await trace({ startIndex: 11, endIndex: 90, max_output_length: 20_000 });

    expect(text).toMatch(/^> \*\*Réponse partielle\*\* : messages 11 à \d+ sur 120 /);
    expect(text).toMatch(/Suite : même appel avec startIndex: \d+, endIndex: 90\./);
    expect(markersOf(text)[0]).toBe(11);
  });

  it('one message over the limit is cut inside, says so, and the next one can be reached', async () => {
    store.set('long', withMessages('long', 3, 30_000));
    const text = await trace({ max_output_length: 8_000 });

    expect(text.length).toBeLessThanOrEqual(8_000);
    expect(text).toContain('messages 1 à 1 sur 3');
    expect(text).toContain('Ce message dépasse le plafond à lui seul : son milieu est coupé.');
    expect(text).toContain('Suite : même appel avec startIndex: 2.');

    const last = await trace({ max_output_length: 8_000, startIndex: 3 });
    expect(last).toContain('messages 3 à 3 sur 3');
    expect(last).not.toContain('Suite :');
  });

  it('an answer under the limit carries no notice', async () => {
    store.set('long', withMessages('long', 6, 200));
    expect(await trace({})).not.toContain('Réponse partielle');
  });

  it('filePath writes the whole trace whatever the limit', async () => {
    const folder = await mkdtemp(path.join(os.tmpdir(), 'bounds-'));
    try {
      store.set('long', withMessages('long', 120, 900));
      const filePath = path.join(folder, 'trace.md');
      const text = await trace({ filePath, max_output_length: 5_000 });

      expect(text.length).toBeLessThanOrEqual(5_000);
      expect(markersOf(await readFile(filePath, 'utf8'))).toHaveLength(120);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it('json carries counters only: small, whole, parseable', async () => {
    store.set('long', withMessages('long', 300, 2_000));
    const text = await trace({ summarize_output_format: 'json', max_output_length: MIN_MAX_OUTPUT_LENGTH });
    expect(text.length).toBeLessThanOrEqual(MIN_MAX_OUTPUT_LENGTH);
    expect(JSON.parse(text)).not.toHaveProperty('truncation');
  });

  it('a range of one message is a range; a reversed one is refused', async () => {
    store.set('long', withMessages('long', 10, 200));
    expect(markersOf(await trace({ startIndex: 4, endIndex: 4 }))).toEqual([4]);

    const reversed = await call({
      action: 'summarize', summarize_type: 'trace', taskId: 'long', detailLevel: 'Full', startIndex: 5, endIndex: 4,
    });
    expect(reversed.isError).toBe(true);
    expect(reversed.text).toMatch(/startIndex \(5\).*endIndex \(4\)/);
  });

  it('a file read from both ends says so, with the count of the conversation', async () => {
    const counted = (extra: object) => withMessages('long', 10, 200, { messageCount: 9_000, partialRead: true, ...extra });
    store.set('long', counted({}));
    expect(await trace({})).toMatch(/\*\*Lecture partielle :\*\* .* la conversation compte (au moins )?9000 messages/);
    expect(JSON.parse(await trace({ summarize_output_format: 'json' })).conversations[0].partialRead).toBe(true);

    store.set('long', withMessages('long', 10, 200));
    expect(await trace({})).not.toContain('Lecture partielle');
  });
});

// ─── summarize / cluster ──────────────────────────────────────────────────

describe('summarize cluster', () => {
  const CHILDREN = 320;
  const cluster = (args: Record<string, unknown>): Promise<string> =>
    answer({ action: 'summarize', summarize_type: 'cluster', taskId: ROOT, detailLevel: 'Full', ...args });

  beforeEach(() => {
    store.set(ROOT, withMessages(ROOT, 10, 1_500));
    for (let i = 1; i <= CHILDREN; i++) {
      const id = `child-${String(i).padStart(4, '0')}`;
      store.set(id, { ...withMessages(id, 4, 400), parentTaskId: ROOT } as StoredConversation);
    }
  });

  it('json stays parseable: the content is cut first, the task list is whole', async () => {
    const text = await cluster({ summarize_output_format: 'json', max_output_length: 100_000 });
    const parsed = JSON.parse(text);

    expect(text.length).toBeLessThanOrEqual(100_000);
    expect(parsed.taskIndex).toHaveLength(CHILDREN + 1);
    expect(parsed.truncation).toMatchObject({
      max_output_length: 100_000, content_shown: parsed.content.length, tasks_shown: CHILDREN + 1, tasks_total: CHILDREN + 1,
    });
    expect(parsed.truncation.content_total).toBeGreaterThan(parsed.content.length);
    expect(parsed.truncation.next).toContain('childTaskIds');
  });

  it('json: a task list over the limit by itself is cut too', async () => {
    const text = await cluster({ summarize_output_format: 'json', max_output_length: 20_000 });
    const { taskIndex, truncation, clusterMetadata } = JSON.parse(text);

    expect(text.length).toBeLessThanOrEqual(20_000);
    expect(truncation.tasks_shown).toBe(taskIndex.length);
    expect(taskIndex.length).toBeGreaterThan(0);
    expect(truncation.tasks_total).toBe(CHILDREN + 1);
    expect(clusterMetadata.totalTasks).toBe(CHILDREN + 1);
  });

  it.each(['markdown', 'html'])('%s: cut with its notice', async format => {
    const text = await cluster({ summarize_output_format: format, max_output_length: 20_000 });
    expect(text.length).toBeLessThanOrEqual(20_000);
    expect(text).toMatch(/^> \*\*Grappe partielle\*\* : \d+ caractères, plafond 20000/);
    expect(text).toContain('childTaskIds');
  });

  it.each(['json', 'markdown', 'html'])('%s: the smallest limit holds too', async format => {
    const text = await cluster({ summarize_output_format: format, max_output_length: 1 });
    expect(text.length).toBeLessThanOrEqual(MIN_MAX_OUTPUT_LENGTH);
  });

  it('the pointer leads to a whole answer: a few tasks by childTaskIds', async () => {
    const text = await cluster({
      summarize_output_format: 'json', max_output_length: 20_000, childTaskIds: ['child-0001', 'child-0002'],
    });
    expect(JSON.parse(text)).not.toHaveProperty('truncation');
    expect(JSON.parse(text).taskIndex).toHaveLength(3);
  });

  it.each(['json', 'markdown', 'html'])('%s: the shorter mode the pointer names is shorter', async format => {
    const whole = { summarize_output_format: format, max_output_length: 100_000_000 };
    const cut = await cluster({ summarize_output_format: format, max_output_length: 20_000 });
    const mode = cut.match(/Plus court : clusterMode \\?"(\w+)/)![1];

    expect((await cluster({ ...whole, clusterMode: mode })).length).toBeLessThan((await cluster(whole)).length / 2);
  });
});

// ─── tree ─────────────────────────────────────────────────────────────────

interface Node { taskId: string; childrenOmitted?: number; children?: Node[] }

describe('tree', () => {
  const WIDE = 400;
  const DEEP = 'n0399-b-deep';
  const LIMIT = 12_000;
  const TOTAL = 1 + WIDE + 2;
  const tree = (args: Record<string, unknown>): Promise<string> =>
    answer({ action: 'tree', conversation_id: ROOT, show_metadata: true, ...args });

  /** A root with 400 children; the last but one has two children of its own. */
  beforeEach(() => {
    const at = (n: number): object => ({ createdAt: new Date(Date.UTC(2026, 10, 1, 0, n)).toISOString() });
    store.set(ROOT, conversation(ROOT));
    for (let i = 1; i <= WIDE; i++) {
      const id = `n${String(i).padStart(4, '0')}-child`;
      store.set(id, conversation(id, { parentTaskId: ROOT, metadata: at(i) }));
    }
    store.set('n0399-a-deep', conversation('n0399-a-deep', { parentTaskId: 'n0399-child', metadata: at(900) }));
    store.set(DEEP, conversation(DEEP, { parentTaskId: 'n0399-child', metadata: at(901) }));
  });

  const formats = ['json', 'ascii-tree', 'hierarchical', 'markdown'];
  /** What every format prints of a task: its title, or its instruction (ascii-tree). */
  const shows = (text: string, id: string): boolean => new RegExp(`(Title|Instruction) of ${id}`).test(text);

  it.each(formats)('%s: holds in the limit, keeps the way to the requested task', async output_format => {
    const text = await tree({ conversation_id: DEEP, output_format, max_output_length: LIMIT });
    expect(text.length).toBeLessThanOrEqual(LIMIT);
    expect(shows(text, DEEP)).toBe(true);
    expect(shows(text, 'n0399-child')).toBe(true);
    expect(shows(text, 'n0200-child')).toBe(false);
  });

  it.each(formats)('%s: the size it gives is the one that renders the whole tree', async output_format => {
    const cut = await tree({ output_format, max_output_length: LIMIT });
    const size = Number(cut.match(/Arbre entier : max_output_length: (\d+)/)![1]);
    const whole = await tree({ output_format, max_output_length: size });

    expect(whole.length).toBeLessThanOrEqual(size);
    expect(whole).not.toContain('Arbre entier : max_output_length');
    for (const id of ['n0001-child', 'n0400-child', DEEP]) expect(shows(whole, id), id).toBe(true);
  });

  it.each(formats)('%s: the smallest limit holds too, with one task at least', async output_format => {
    const text = await tree({ output_format, max_output_length: 1 });
    expect(text.length).toBeLessThanOrEqual(MIN_MAX_OUTPUT_LENGTH);
    expect(shows(text, ROOT)).toBe(true);
  });

  it('json: says what it shows, and every missing task is counted where it is missing', async () => {
    const parsed = JSON.parse(await tree({ output_format: 'json', max_output_length: LIMIT }));
    let shown = 0;
    let omitted = 0;
    const walk = (node: Node): void => {
      shown++;
      omitted += node.childrenOmitted ?? 0;
      node.children?.forEach(walk);
    };
    parsed.tree.forEach(walk);

    expect(parsed.truncation).toMatchObject({ max_output_length: LIMIT, shown_nodes: shown, total_nodes: TOTAL });
    expect(parsed.metadata.total_nodes).toBe(TOTAL);
    // The two grandchildren hang under a child that is itself missing.
    expect(shown + omitted + 2).toBe(TOTAL);
  });

  it('text formats open with the count of the tasks shown', async () => {
    for (const output_format of formats.slice(1)) {
      const text = await tree({ output_format, max_output_length: LIMIT });
      expect(text).toMatch(new RegExp(`^> \\*\\*Arbre partiel\\*\\* : \\d+ tâches sur ${TOTAL} \\(plafond ${LIMIT} caractères\\)`));
      expect(text).toMatch(/\d+ sous-tâche\(s\) non affichée\(s\)/);
    }
  });

  it('without a limit, a tree under the default is whole and carries no notice', async () => {
    const parsed = JSON.parse(await tree({ output_format: 'json', conversation_id: 'n0399-child', include_siblings: false }));
    expect(parsed).not.toHaveProperty('truncation');
    expect(JSON.stringify(parsed)).not.toContain('childrenOmitted');
  });
});

// ─── list ─────────────────────────────────────────────────────────────────

describe('list', () => {
  it('the largest page of the heaviest rows stays under the default, and is paginated', async () => {
    for (let i = 0; i < 250; i++) {
      const id = `row-${String(i).padStart(4, '0')}`;
      store.set(id, {
        ...withMessages(id, 6, 20_000, { title: 'T'.repeat(5_000) }),
        truncatedInstruction: 'I'.repeat(20_000),
        ...(i % 10 ? { parentTaskId: `row-${String(i - (i % 10)).padStart(4, '0')}` } : {}),
      } as StoredConversation);
    }
    const text = await answer({ action: 'list', source: 'roo', per_page: 100 });
    const { conversations, pagination } = JSON.parse(text);

    expect(text.length).toBeLessThanOrEqual(DEFAULT_MAX_OUTPUT_LENGTH);
    expect(conversations.length).toBeGreaterThan(0);
    expect(pagination).toMatchObject({ per_page: 100 });

    const over = await call({ action: 'list', source: 'roo', per_page: 5_000 });
    expect(over.isError).toBe(true);
  });
});
