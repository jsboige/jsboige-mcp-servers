/**
 * #5616 — the plan of a session's missing BLOCKS.
 *
 * The store holds a session's rows without its middle: the `seq`s are
 * contiguous, nothing looks missing, the session is only shorter than its
 * transcript. The planner says WHICH transcript rows the store does not hold
 * and WHERE they go — and it writes nothing: there is no write path in it, not
 * one behind a flag (coordinator, 23/12 22:40Z).
 *
 * Real transcript in a temp dir (the real extractor yields the reference
 * rows), in-memory store. Every number asserted here is computed from the
 * case, never copied from a real session.
 *
 * @module services/unified-store/__tests__/plan-block-backfill.test
 */

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { fileURLToPath } from 'node:url';
import type { MessageRow } from '../types.js';
import type { MessageSeqGap, UnifiedStoreMessageRange } from '../UnifiedStoreWriter.js';
import { classifyMissingRow, planBlockBackfill } from '../plan-block-backfill.js';
import { mapConversationSliceToRows } from '../dual-write.js';
import { ClaudeStorageDetector } from '../../../utils/claude-storage-detector.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const BASE_MS = Date.UTC(2026, 0, 1, 0, 0, 0);
const ts = (i: number) => new Date(BASE_MS + Math.round(i * 60_000)).toISOString();
const TASK = 'claude-proj--session';

/** A plain turn of the transcript. */
function line(i: number, at = i, content = `msg-${i}`): string {
  const role = i % 2 === 0 ? 'user' : 'assistant';
  return JSON.stringify({ type: role, message: { role, content }, timestamp: ts(at), uuid: `u-${i}-${at}` });
}

/**
 * A turn of a GIVEN role. `line` alternates the role with the index, so it
 * cannot build the rows the parallel-tools cases need: two DIFFERENT rows of
 * one role and one instant, or a row whose instant equals its neighbour's.
 */
function turn(role: 'user' | 'assistant', at: number, content: string, id: string): string {
  return JSON.stringify({ type: role, message: { role, content }, timestamp: ts(at), uuid: id });
}

/** A tool result, as the transcript writes it. */
function toolResultLine(id: string, at: number, content: string): string {
  return JSON.stringify({
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${id}`, content }] },
    timestamp: ts(at),
    uuid: `u-tr-${id}`,
  });
}

/** An assistant turn that issues a tool, as the transcript writes it. */
function toolUseLine(id: string, at: number): string {
  return JSON.stringify({
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id: `toolu_${id}`, name: 'Read', input: { file_path: '/x' } }],
    },
    timestamp: ts(at),
    uuid: `u-tu-${id}`,
  });
}

let tempDir: string;

/** Read a transcript with the REAL extractor: these rows are the reference. */
async function referenceRows(lines: string[]): Promise<{ rows: MessageRow[]; file: string }> {
  const project = path.join(tempDir, 'proj');
  await fs.mkdir(project, { recursive: true });
  const file = path.join(project, 'session.jsonl');
  await fs.writeFile(file, lines.join('\n') + '\n', 'utf-8');
  const rows: MessageRow[] = [];
  const stream = await ClaudeStorageDetector.streamSessionChunks(file, { chunkEntries: 2000 }, (sequence) => {
    for (const row of mapConversationSliceToRows(TASK, sequence, 0)) rows.push(row);
    return true;
  });
  expect(stream.complete, 'the reference transcript must read whole').toBe(true);
  return { rows, file };
}

/**
 * The store: the rows a windowed skeleton would have kept, numbered from 0 in
 * the order given. A number is a reference row; a literal is a row the
 * transcript does not carry as such (another text, or no twin at all).
 */
type Kept = number | MessageRow;

function rangeOf(rows: MessageRow[], overrides: Partial<UnifiedStoreMessageRange> = {}): UnifiedStoreMessageRange {
  return {
    task_id: TASK,
    rows: rows.length,
    max_seq: rows.length ? rows.length - 1 : 0,
    min_seq: 0,
    first_msg_ts: rows[0]?.ts ?? null,
    last_msg_ts: rows[rows.length - 1]?.ts ?? null,
    header_last_ts: null,
    header_msg_count: null,
    ...overrides,
  };
}

function storeOf(rows: MessageRow[], asDates = false) {
  const calls = { getMessages: 0 };
  return {
    calls,
    async getMessages(_taskId: string, opts: { limit: number; offset: number }): Promise<MessageRow[]> {
      calls.getMessages++;
      return rows.slice(opts.offset, opts.offset + opts.limit).map(row => ({
        ...row,
        // The reader's driver hands back a `Date` where the type says `string`.
        ts: asDates ? new Date(row.ts) : row.ts,
      })) as MessageRow[];
    },
  };
}

function stored(kept: Kept[], reference: MessageRow[]): MessageRow[] {
  return kept.map((item, seq) => ({
    ...(typeof item === 'number' ? reference[item] : item),
    task_id: TASK,
    message_id: null,
    seq,
    // The identity ignores the actions; a row written before #2191 carries none.
    tool_calls: null,
  }));
}

async function plan(
  reference: MessageRow[],
  kept: Kept[],
  options: { asDates?: boolean; pageSize?: number; gaps?: MessageSeqGap[]; range?: Partial<UnifiedStoreMessageRange>; transcriptPath?: string | null } = {},
) {
  const rows = stored(kept, reference);
  const store = storeOf(rows, options.asDates);
  const report = await planBlockBackfill(TASK, {
    store,
    range: rangeOf(rows, options.range),
    gaps: options.gaps ?? [],
    transcriptPath: options.transcriptPath === undefined ? path.join(tempDir, 'proj', 'session.jsonl') : options.transcriptPath,
    ...(options.pageSize === undefined ? {} : { pageSize: options.pageSize }),
  });
  return { report, rows, store };
}

/** A plain session: 10 turns, one minute apart. */
const PLAIN = Array.from({ length: 10 }, (_, i) => line(i));

let plain: MessageRow[];

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rsm-block-plan-test-'));
  plain = (await referenceRows(PLAIN)).rows;
});

afterEach(async () => {
  await fs.rm(tempDir, { recursive: true, force: true });
});

// ─── the shape the plan rests on ─────────────────────────────────────

describe('plan-block-backfill — what a missing row is, to a reader', () => {
  test('a row with tool calls is a tool call, whatever its text', () => {
    expect(classifyMissingRow({ content: 'I will read the file', tool_calls: [{ name: 'Read' }] })).toBe('tool-call');
    expect(classifyMissingRow({ content: null, tool_calls: [{}] })).toBe('tool-call');
  });

  test('a tool result is the row the transcript writes as `[tool] Result:`', () => {
    expect(classifyMissingRow({ content: '[tool_result] Result: a.ts', tool_calls: null })).toBe('tool-result');
    expect(classifyMissingRow({ content: '  [Read] Result: 42 lines', tool_calls: null })).toBe('tool-result');
  });

  test('the harness rows are counted apart from the prose', () => {
    for (const content of [
      '<system-reminder>be careful</system-reminder>',
      '<command-name>/executor</command-name>',
      '<task-notification>\n<task-id>abc</task-id>\n</task-notification>',
      '<teammate-message>done</teammate-message>',
      'This session is being continued from a previous conversation',
      '[claudish] You are serving this session as a gateway',
      'API Error: 500',
    ]) {
      expect(classifyMissingRow({ content, tool_calls: null }), content.slice(0, 40)).toBe('harness');
    }
  });

  test('a turn a reader looks for is text; an empty row is empty', () => {
    expect(classifyMissingRow({ content: 'Fix the reader and open the PR', tool_calls: null })).toBe('text');
    expect(classifyMissingRow({ content: '', tool_calls: null })).toBe('empty');
    expect(classifyMissingRow({ content: '   \n', tool_calls: null })).toBe('empty');
    expect(classifyMissingRow({ content: null, tool_calls: undefined })).toBe('empty');
  });

  test('a tool result outranks the harness, and the harness outranks the text', () => {
    expect(classifyMissingRow({ content: '[Bash] Result: <system-reminder>x</system-reminder>', tool_calls: null })).toBe('tool-result');
    expect(classifyMissingRow({ content: '<system-reminder>Fix the reader</system-reminder>', tool_calls: null })).toBe('harness');
  });
});

// ─── the plan ────────────────────────────────────────────────────────

describe('plan-block-backfill — the plan (#5616)', () => {
  test('the reference: the real extractor yields one row per turn, in file order', () => {
    expect(plain).toHaveLength(10);
    expect(plain.map(row => row.seq)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(plain[3].content).toBe('msg-3');
  });

  test('a store that holds every row of the transcript: nothing is missing', async () => {
    const { report } = await plan(plain, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);

    expect(report.status).toBe('no-blocks');
    expect(report.missingRows).toBe(0);
    expect(report.storeOnlyRows).toBe(0);
    expect(report.blocks).toEqual([]);
    expect(report.accountingGap).toBe(0);
  });

  test('ONE median block: the rows the store does not hold, between the two stored rows that bracket them', async () => {
    // The skeleton kept the head (0..2) and the tail (7..9): the store numbers them 0..5.
    const { report } = await plan(plain, [0, 1, 2, 7, 8, 9]);

    expect(report.status).toBe('planned');
    expect(report.storeRows).toBe(6);
    expect(report.transcriptRows).toBe(10);
    expect(report.missingRows).toBe(4);
    expect(report.plannedBlocks).toBe(1);
    expect(report.refusedBlocks).toBe(0);
    expect(report.rowsToInsert).toBe(4);
    expect(report.accountingGap).toBe(0);
    expect(report.blocks).toHaveLength(1);
    const [block] = report.blocks;
    expect(block.status).toBe('planned');
    expect(block.afterSeq).toBe(2);
    expect(block.beforeSeq).toBe(3);
    expect(block.rows).toBe(4);
    expect(block.transcriptFrom).toBe(3);
    expect(block.transcriptTo).toBe(6);
    // The stored rows above the block change their seq: seq 3, 4 and 5.
    expect(block.renumberRows).toBe(3);
    expect(report.renumberRows).toBe(3);
    expect(report.renumberTotal).toBe(3);
    expect(block.kinds).toEqual({ text: 4, 'tool-result': 0, 'tool-call': 0, harness: 0, empty: 0 });
    expect(report.kinds).toEqual(block.kinds);
    expect(report.plannedKinds).toEqual(block.kinds);
    // The edges carry their instants.
    expect(block.beforeTs).toBe(plain[2].ts);
    expect(block.firstTs).toBe(plain[3].ts);
    expect(block.lastTs).toBe(plain[6].ts);
    expect(block.afterTs).toBe(plain[7].ts);
    expect(block.weakAnchor).toBe(false);
  });

  test('several blocks: each between its own two neighbours, the lowest one setting the renumbering', async () => {
    const { report } = await plan(plain, [0, 1, 5, 6, 9]);

    expect(report.plannedBlocks).toBe(2);
    expect(report.blocks.map(block => [block.afterSeq, block.beforeSeq, block.rows])).toEqual([
      [1, 2, 3], // transcript rows 2, 3, 4
      [3, 4, 2], // transcript rows 7, 8
    ]);
    // Every stored row above seq 1 changes its seq: seq 2, 3, 4.
    expect(report.renumberRows).toBe(3);
    // What a sequential write would touch, block by block: 3 + 1.
    expect(report.renumberTotal).toBe(4);
    expect(report.rowsToInsert).toBe(5);
    expect(report.missingRows).toBe(5);
    expect(report.accountingGap).toBe(0);
  });

  test('a block AND the missing end: the end is not a block, and the end heal is the tool for it', async () => {
    const { report } = await plan(plain, [0, 1, 4]);

    expect(report.status).toBe('planned');
    expect(report.plannedBlocks).toBe(1);
    expect(report.tailRows).toBe(5);
    expect(report.blocks.map(block => [block.status, block.afterSeq, block.beforeSeq, block.rows])).toEqual([
      ['planned', 1, 2, 2], // transcript rows 2, 3
      ['tail', 2, -1, 5], // transcript rows 5..9
    ]);
    expect(report.blocks[1].reason).toContain('#5266');
    expect(report.accountingGap).toBe(0);
  });

  test('a session whose store holds only the head: everything missing is the END', async () => {
    const { report } = await plan(plain, [0, 1, 2]);

    expect(report.status).toBe('tail');
    expect(report.plannedBlocks).toBe(0);
    expect(report.refusedBlocks).toBe(0);
    expect(report.tailRows).toBe(7);
    expect(report.rowsToInsert).toBe(0);
  });

  test('what the block carries: prose, tool results, tool calls and harness turns are counted apart', async () => {
    const lines = [
      line(0),
      toolUseLine('a', 1),
      toolResultLine('a', 2, 'a.ts'),
      toolResultLine('a', 3, '<system-reminder>hidden</system-reminder>'),
      line(4, 4, '<task-notification>\n<task-id>abc</task-id>\n</task-notification>'),
      line(5, 5, 'I fixed the reader and opened the PR.'),
      line(6),
    ];
    const { rows, file } = await referenceRows(lines);
    const { report } = await plan(rows, [0, rows.length - 1], { transcriptPath: file });

    expect(report.status).toBe('planned');
    expect(report.plannedBlocks).toBe(1);
    const [block] = report.blocks;
    // The measured shape of these lines is what the kinds say — nothing here is
    // assumed: the expectation is the classifier applied to the reference rows.
    const expected = { text: 0, 'tool-result': 0, 'tool-call': 0, harness: 0, empty: 0 };
    for (const row of rows.slice(1, -1)) {
      expected[classifyMissingRow({ content: row.content, tool_calls: row.tool_calls ? [{}] : null })]++;
    }
    expect(block.kinds).toEqual(expected);
    const total = Object.values(block.kinds).reduce((sum, count) => sum + count, 0);
    expect(total).toBe(block.rows);
    expect(block.kinds['tool-result']).toBe(2);
    expect(block.kinds['tool-call']).toBeGreaterThanOrEqual(1);
    expect(block.kinds.harness).toBeGreaterThanOrEqual(1);
    expect(block.kinds.text).toBeGreaterThanOrEqual(1);
    // A tool result that CARRIES a harness marker is a tool result first.
    expect(classifyMissingRow({ content: '[tool_result] Result: <system-reminder>x</system-reminder>', tool_calls: null }))
      .toBe('tool-result');
  });

  test('the store is read page by page until the range is covered — a small page gives the same plan', async () => {
    const whole = await plan(plain, [0, 1, 2, 7, 8, 9]);
    const paged = await plan(plain, [0, 1, 2, 7, 8, 9], { pageSize: 2 });

    expect(paged.store.calls.getMessages).toBe(3);
    expect(paged.report).toEqual(whole.report);
  });

  test('the driver hands back a `Date` where the type says `string`: the identity still holds to the millisecond', async () => {
    const asDates = await plan(plain, [0, 1, 2, 7, 8, 9], { asDates: true });
    const asStrings = await plan(plain, [0, 1, 2, 7, 8, 9]);

    expect(asDates.report).toEqual(asStrings.report);
    expect(asDates.report.missingRows).toBe(4);
  });

  test('a session whose only difference is another text has NO block and refuses nothing', async () => {
    // Regression: `missingRows` is 0 once the weak pair is accounted for, so the
    // status must be `no-blocks` — never `refused` with an empty refusal list.
    const { rows } = await referenceRows([line(0), line(1), line(2)]);
    const original = { ...rows[1], content: 'msg-1 with the original, unredacted text' };

    const { report } = await plan(rows, [0, original, 2]);

    expect(report.status).toBe('no-blocks');
    expect(report.refusedBlocks).toBe(0);
    expect(report.blocks).toEqual([]);
    expect(report.contentDiffers).toBe(1);
    // The multiset is RAW: the rewritten row is one the store does not hold as
    // such. The weak pair accounts for it — it is not a row to insert.
    expect(report.missingRows).toBe(1);
    expect(report.storeOnlyRows).toBe(1);
    expect(report.rowsToInsert).toBe(0);
    expect(report.accountingGap).toBe(0);
  });

  test('two turns of the same millisecond are two rows: the content keeps them apart', async () => {
    const lines = [line(0, 0), line(1, 1, 'first'), line(2, 1, 'second'), line(3, 3)];
    const { rows } = await referenceRows(lines);

    const { report } = await plan(rows, [0, 2, 3]);

    expect(report.missingRows).toBe(1);
    expect(report.plannedBlocks).toBe(1);
    expect(report.blocks[0]).toMatchObject({ afterSeq: 0, beforeSeq: 1, status: 'planned' });
  });
});

// ─── the measured facts of a real store ──────────────────────────────

describe('plan-block-backfill — the two measured facts of a real store (#5616)', () => {
  test('the store in TIMESTAMP order, the transcript in FILE order: a transposed pair plans NO block', async () => {
    // The file says msg-1 then msg-2; msg-2 is stamped EARLIER (a late entry).
    // The store was written in timestamp order: msg-2 sits at seq 1, msg-1 at seq 2.
    const { rows, file } = await referenceRows([line(0, 0), line(1, 2), line(2, 1), line(3, 3)]);
    const { report } = await plan(rows, [0, 2, 1, 3], { transcriptPath: file });

    expect(report.orderDiffers).toBe(2);
    expect(report.missingRows).toBe(0);
    expect(report.status).toBe('no-blocks');
    // Measured on `73aaa423…` before the walk followed the transcript: one
    // phantom one-row block per transposed row.
    expect(report.blocks).toEqual([]);
    expect(report.accountingGap).toBe(0);
  });

  test('the same row under another text: counted apart, paired by a unique instant, NOTHING inserted for it', async () => {
    // The transcript carries a redaction where the store keeps the original.
    // Its instant must NOT be another row's instant (a same-millisecond pair is
    // the parallel-tools case, not this one).
    const { rows } = await referenceRows([line(0), line(1), line(2, 2, 'fixtures Bearer <redacted> at 7/7'), line(3)]);
    const original = { ...rows[2], content: 'fixtures Bearer non-conformes au guard. Je lis' };

    const { report } = await plan(rows, [0, 1, original, 3]);

    expect(report.status).toBe('no-blocks');
    // The multiset counts the rewritten row as missing on one side and as
    // store-only on the other; the weak pair is what accounts for both.
    expect(report.missingRows).toBe(1);
    expect(report.storeOnlyRows).toBe(1);
    expect(report.rowsToInsert).toBe(0);
    expect(report.contentDiffers).toBe(1);
    expect(report.contentDiffersByLength).toBe(0);
    expect(report.differsShorter).toBe(1);
    expect(report.differsLonger).toBe(0);
    expect(report.storeOnlyUnplaced).toBe(0);
    expect(report.accountingGap).toBe(0);
    expect(report.weakPairs).toHaveLength(1);
    expect(report.weakPairs[0]).toMatchObject({
      store: 2,
      transcript: 2,
      byLength: false,
      candidatesStore: 1,
      candidatesTranscript: 1,
    });
    expect(report.weakPairs[0].storeLength).toBeGreaterThan(report.weakPairs[0].transcriptLength);
  });

  test('a "same row, another text" row is an ANCHOR: the block next to it is bracketed by it, not by the row beyond', async () => {
    // transcript: msg-0, msg-1(redacted), msg-2, msg-3, msg-4 ; store: 0, msg-1(original), msg-4.
    const { rows } = await referenceRows([line(0), line(1), line(2), line(3), line(4)]);
    const original = { ...rows[1], content: 'msg-1 with the original text' };

    const { report } = await plan(rows, [0, original, 4]);

    expect(report.contentDiffers).toBe(1);
    expect(report.plannedBlocks).toBe(1);
    expect(report.blocks[0]).toMatchObject({ afterSeq: 1, beforeSeq: 2, status: 'planned', weakAnchor: true });
    expect(report.blocks[0].rows).toBe(2);
  });

  test('two candidates on both sides at one instant (parallel tools): the closest text length decides, and the pair says so', async () => {
    const long = 'x'.repeat(400);
    // TWO rows of the SAME role and the SAME instant: the results of parallel
    // tools. `line` alternates the role with the index, so these two are built
    // with an explicit role — otherwise they never form one candidate group.
    const { rows } = await referenceRows([
      line(0, 0),
      turn('assistant', 1, `tool a ${long}`, 'u-a'),
      turn('assistant', 1, `tool b ${long.slice(0, 300)}`, 'u-b'),
      line(3, 3),
    ]);
    // The store holds the first one under a shorter text (a truncation): closer to a than to b.
    const truncated = { ...rows[1], content: `tool a ${long.slice(0, 380)}` };

    const { report } = await plan(rows, [0, truncated, 3]);

    expect(report.weakPairs).toHaveLength(1);
    expect(report.weakPairs[0]).toMatchObject({
      store: 1,
      transcript: 1,
      byLength: true,
      candidatesStore: 1,
      candidatesTranscript: 2,
    });
    expect(report.contentDiffersByLength).toBe(1);
    // The other candidate is a row the store does not hold, and the rewritten
    // one counts too: the multiset is raw, the weak pair accounts for its own.
    expect(report.missingRows).toBe(2);
    expect(report.rowsToInsert).toBe(1);
    expect(report.plannedBlocks).toBe(1);
    expect(report.blocks[0]).toMatchObject({ afterSeq: 1, beforeSeq: 2, status: 'planned', weakAnchor: true });
    expect(report.accountingGap).toBe(0);
  });

  test('two candidates EQUALLY close in length: nothing is paired, and the block is refused rather than guessed', async () => {
    const { rows } = await referenceRows([
      line(0, 0),
      turn('assistant', 1, 'tool a 12345', 'u-a'),
      turn('assistant', 1, 'tool b 12345', 'u-b'),
      line(3, 3),
    ]);
    const other = { ...rows[1], content: 'tool a 12' };

    const { report } = await plan(rows, [0, other, 3]);

    expect(report.contentDiffers).toBe(0);
    expect(report.weakPairs).toEqual([]);
    expect(report.storeOnlyUnplaced).toBe(1);
    expect(report.refusedBlocks).toBe(1);
    expect(report.plannedBlocks).toBe(0);
  });

  test('a NUL byte and a lone surrogate are stored as U+FFFD: the row is the transcript\'s, not another one', async () => {
    const { rows } = await referenceRows([line(0), line(1, 1, 'before\u0000after'), line(2)]);
    const storedRow = { ...rows[1], content: 'before\uFFFDafter' };

    const { report } = await plan(rows, [0, storedRow, 2]);

    expect(report.status).toBe('no-blocks');
    expect(report.missingRows).toBe(0);
    expect(report.contentDiffers).toBe(0);
  });
});

// ─── what is refused ─────────────────────────────────────────────────

describe('plan-block-backfill — what is refused, and why (#5616)', () => {
  test('edges-apart: a stored row with no twin sits between the block\'s two edges — its place is not proven', async () => {
    const { rows } = await referenceRows([line(0), line(1, 0.5, 'msg-X'), line(2)]);
    const stranger = { ...rows[0], role: 'assistant', content: 'msg-W', ts: ts(0.25) };

    const { report } = await plan(rows, [0, stranger, 2]);

    expect(report.status).toBe('refused');
    expect(report.plannedBlocks).toBe(0);
    expect(report.refusedBlocks).toBe(1);
    expect(report.refusedByRefusal['edges-apart']).toBe(1);
    expect(report.refusedRows).toBe(1);
    expect(report.storeOnlyUnplaced).toBe(1);
    const [block] = report.blocks;
    expect(block).toMatchObject({ afterSeq: 0, beforeSeq: 2, status: 'refused', refusal: 'edges-apart', rows: 1 });
    expect(block.reason).toContain('1 row(s) between');
    expect(block.reason).toContain('1 of them with no transcript twin at all');
    expect(report.accountingGap).toBe(0);
  });

  test('edges-inverted: the store holds the block\'s two edges in the other order', async () => {
    // Measured shape (24/12): BOTH edges are "same row, another text" anchors.
    // The embedding drops both of them, so each weak pair is bracketed by the
    // same exact neighbours and is accepted on its own; the store holds them in
    // the other order. With one edge exact the walk absorbs the block into the
    // transposition instead, and the refusal is `row-held-elsewhere`.
    // File: 0, A, X, B, Z ; store: 0, B(other text), A(other text), Z.
    const { rows, file } = await referenceRows([
      line(0, 0), line(1, 2, 'msg-A'), line(2, 3, 'msg-X'), line(3, 1, 'msg-B'), line(4, 4, 'msg-Z'),
    ]);
    const weakA = { ...rows[1], content: 'msg-A held under another, longer text' };
    const weakB = { ...rows[3], content: 'msg-B held under another, longer text' };

    const { report } = await plan(rows, [0, weakB, weakA, 4], { transcriptPath: file });

    expect(report.contentDiffers).toBe(2);
    expect(report.refusedByRefusal['edges-inverted']).toBe(1);
    expect(report.plannedBlocks).toBe(0);
    expect(report.blocks[0]).toMatchObject({
      afterSeq: 2, beforeSeq: 1, status: 'refused', refusal: 'edges-inverted', rows: 1, weakAnchor: true,
    });
    expect(report.accountingGap).toBe(0);
  });

  test('edges-apart with NO orphan between the edges: the row between them is held in the other order', async () => {
    // Measured shape: the transposed pair brackets the missing row, and the
    // store holds a third row between the block's edges — but that row HAS a
    // transcript twin, so the reason must not claim an orphan.
    // File: 0, X, A, B, Z ; store: 0, B, A, Z.
    const { rows, file } = await referenceRows([
      line(0, 0), line(1, 0.5, 'msg-X'), line(2, 2, 'msg-A'), line(3, 1, 'msg-B'), line(4, 3, 'msg-Z'),
    ]);

    const { report } = await plan(rows, [0, 3, 2, 4], { transcriptPath: file });

    expect(report.orderDiffers).toBe(2);
    expect(report.storeOnlyUnplaced).toBe(0);
    expect(report.refusedByRefusal['edges-apart']).toBe(1);
    const [block] = report.blocks;
    expect(block).toMatchObject({ afterSeq: 0, beforeSeq: 2, status: 'refused', refusal: 'edges-apart', rows: 1 });
    expect(block.reason).toContain('1 row(s) between');
    expect(block.reason).not.toContain('no transcript twin');
    expect(report.accountingGap).toBe(0);
  });

  test('row-held-elsewhere: the store holds one of the block\'s rows far above — out of the window, out of order', async () => {
    // Store in timestamp order with msg-9 stamped right after msg-0: the store
    // holds rows 1..8, but ABOVE the place the transcript gives them.
    const { rows, file } = await referenceRows([
      line(0, 0), line(1, 2), line(2, 3), line(3, 4), line(4, 5), line(5, 6),
      line(6, 7), line(7, 8), line(8, 9), line(9, 1),
    ]);
    const store = [rows[0], rows[9], rows[1], rows[2], rows[3], rows[4], rows[5], rows[6], rows[7], rows[8]];

    const { report } = await plan(rows, store, { transcriptPath: file });

    expect(report.refusedByRefusal['row-held-elsewhere']).toBe(1);
    expect(report.plannedBlocks).toBe(0);
    expect(report.missingRows).toBe(0);
    // The multiset needs no alignment: it says the store holds everything.
    expect(report.storeOnlyRows).toBe(0);
    expect(report.storeOnlyUnplaced).toBe(8);
    expect(report.accountingGap).toBe(-8);
    const [block] = report.blocks;
    expect(block).toMatchObject({ status: 'refused', refusal: 'row-held-elsewhere', rows: 8 });
    expect(block.reason).toContain('8 of the block\'s 8 rows elsewhere');
  });

  test('row-held-elsewhere, in the head: a row the store holds above is not planned again', async () => {
    // The transcript's rows 0 and 1 are the head; the store holds row 1 at its
    // top, out of order and out of the window of a local transposition.
    // Planning both rows would write row 1 twice.
    const { rows, file } = await referenceRows([
      line(0, 0), line(1, 11), line(2, 2), line(3, 3), line(4, 4), line(5, 5),
      line(6, 6), line(7, 7), line(8, 8), line(9, 9), line(10, 10),
    ]);

    const { report } = await plan(rows, [2, 3, 4, 5, 6, 7, 8, 9, 10, 1], { transcriptPath: file });

    expect(report.refusedByRefusal['row-held-elsewhere']).toBe(1);
    expect(report.plannedBlocks).toBe(0);
    expect(report.rowsToInsert).toBe(0);
    expect(report.missingRows).toBe(1);
    expect(report.accountingGap).toBe(-1);
    const [block] = report.blocks;
    expect(block).toMatchObject({ afterSeq: -1, beforeSeq: 0, status: 'refused', refusal: 'row-held-elsewhere', rows: 2 });
  });

  test('ambiguous-head: the row stored at seq 0 occurs twice in the transcript — the head\'s length is not proven', async () => {
    // The SAME row twice (role, instant and text): the embedding takes the first
    // copy, the head it leaves is ambiguous by construction.
    const { rows } = await referenceRows([
      turn('user', 0, 'msg-X', 'u-x'),
      turn('assistant', 1, 'same', 'u-dup-a'),
      turn('assistant', 1, 'same', 'u-dup-b'),
      line(3, 3),
    ]);

    const { report } = await plan(rows, [1, 3]);

    expect(report.refusedByRefusal['ambiguous-head']).toBe(1);
    expect(report.blocks[0]).toMatchObject({ afterSeq: -1, beforeSeq: 0, status: 'refused', refusal: 'ambiguous-head' });
    expect(report.blocks[0].reason).toContain('occurs 2 times');
  });

  test('head-not-at-zero: the first row the two sides share is not the store\'s seq 0', async () => {
    // A stored row with no twin in the transcript sits UNDER the first shared
    // row: that row is seq 1, and the transcript's first row is a head above
    // it. Its place cannot be proven, because the stranger occupies seq 0.
    const { rows } = await referenceRows([line(0), line(1), line(2)]);
    const stranger = { ...rows[0], role: 'assistant', content: 'msg-W', ts: ts(0.5) };

    const { report } = await plan(rows, [stranger, 1, 2]);

    expect(report.refusedByRefusal['head-not-at-zero']).toBe(1);
    expect(report.blocks[0]).toMatchObject({ afterSeq: -1, beforeSeq: 1, status: 'refused', refusal: 'head-not-at-zero' });
    expect(report.plannedBlocks).toBe(0);
  });

  test('a proven head is planned before seq 0, and renumbers the whole store', async () => {
    const { rows } = await referenceRows([line(0, 0, 'msg-X'), line(1, 1), line(2, 2)]);

    const { report } = await plan(rows, [1, 2]);

    expect(report.status).toBe('planned');
    expect(report.blocks[0]).toMatchObject({ afterSeq: -1, beforeSeq: 0, status: 'planned', rows: 1, renumberRows: 2 });
    expect(report.renumberRows).toBe(2);
    expect(report.accountingGap).toBe(0);
  });
});

// ─── fail closed ─────────────────────────────────────────────────────

describe('plan-block-backfill — it fails closed, and it writes nothing', () => {
  test('no transcript on the seat: nothing is measured', async () => {
    const { report } = await plan(plain, [0, 1, 2], { transcriptPath: null });

    expect(report.status).toBe('no-transcript');
    expect(report.blocks).toEqual([]);
  });

  test('the task is not in the store', async () => {
    const { report } = await plan(plain, [], { range: { rows: 0 } });

    expect(report.status).toBe('not-in-store');
  });

  test('inner holes are --fill-gaps\' business (#5303): refused before anything is read', async () => {
    const store = storeOf([]);
    const report = await planBlockBackfill(TASK, {
      store,
      range: rangeOf([], { rows: 10, max_seq: 12 }),
      gaps: [{ from: 4, to: 6 }],
      transcriptPath: path.join(tempDir, 'proj', 'session.jsonl'),
    });

    expect(report.status).toBe('store-not-contiguous');
    expect(report.error).toContain('1 inner hole');
    expect(report.error).toContain('--fill-gaps is the tool');
    expect(store.calls.getMessages).toBe(0);
  });

  test('a missing head (lowest seq above 0, #5355) is --fill-gaps\' business too', async () => {
    const { report } = await plan(plain, [0, 1, 2], { range: { min_seq: 500 } });

    expect(report.status).toBe('store-not-contiguous');
    expect(report.error).toContain('lowest seq is 500');
  });

  test('a read that comes back short of the range is an error — never "nothing missing"', async () => {
    const { report } = await plan(plain, [0, 1, 2], { range: { rows: 100, max_seq: 99 } });

    expect(report.status).toBe('error');
    expect(report.storeRows).toBe(3);
    expect(report.error).toContain('says it holds 100 rows and the read returned 3');
    expect(report.blocks).toEqual([]);
  });

  test('a store whose rows are not seq 0..n-1 is an error', async () => {
    const rows = stored([0, 1, 2], plain).map(row => ({ ...row, seq: row.seq + 7 }));

    const report = await planBlockBackfill(TASK, {
      store: storeOf(rows),
      range: rangeOf(rows),
      gaps: [],
      transcriptPath: path.join(tempDir, 'proj', 'session.jsonl'),
    });

    expect(report.status).toBe('error');
    expect(report.error).toContain('the row at index 0 carries seq 7');
  });

  test('a transcript that could not be read to its end proves nothing: error, no block', async () => {
    // A last line without its newline is NOT a failed read: the reader takes it.
    // What fails is a path the stream cannot read to its end — a directory here
    // (EISDIR mid-read). `complete` is then false and the plan is withdrawn.
    const unreadable = path.join(tempDir, 'proj');
    const { report } = await plan(plain, [0, 1, 2], { transcriptPath: unreadable });

    expect(report.status).toBe('error');
    expect(report.error).toContain('could not be read to its end');
    expect(report.blocks).toEqual([]);
  });

  test('the module holds no write method: the store it is given is asked to READ, and nothing else', async () => {
    const asked = new Set<string>();
    const store = {
      getMessages(taskId: string, opts: { limit: number; offset: number }) {
        asked.add('getMessages');
        return Promise.resolve(stored([0, 1, 2, 7, 8, 9], plain).slice(opts.offset, opts.offset + opts.limit));
      },
    };

    const report = await planBlockBackfill(TASK, {
      store,
      range: rangeOf(stored([0, 1, 2, 7, 8, 9], plain)),
      gaps: [],
      transcriptPath: path.join(tempDir, 'proj', 'session.jsonl'),
    });

    expect(report.status).toBe('planned');
    expect([...asked]).toEqual(['getMessages']);
  });

  test('the source holds no write path at all — not an upsert, not a writer, not an apply flag', async () => {
    // Reads names in the source: a write under a name absent from this list is not seen.
    const source = await fs.readFile(path.join(HERE, '..', 'plan-block-backfill.ts'), 'utf-8');

    expect(source).not.toMatch(/from '(?:node:)?(?:fs|fs\/promises|pg)'/);
    expect(source).not.toMatch(/\b(?:INSERT INTO|UPDATE|DELETE FROM)\s+[a-z_"]/);
    expect(source).not.toMatch(/\bupsertMessages\b/);
    expect(source).not.toMatch(/\bgetUnifiedStoreWriter\b/);
    expect(source).not.toMatch(/\binsertMessages\b/);
    expect(source).not.toMatch(/\bwriteMessages\b/);
    expect(source).not.toMatch(/\bapply\b\s*[:?]/);
    expect(source).not.toMatch(/from '\.\/writer-factory\.js'/);
    expect(source).not.toMatch(/from '\.\/PgUnifiedStoreWriter\.js'/);
  });
});
