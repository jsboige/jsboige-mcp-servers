/**
 * #5616 — the plan of a session's missing BLOCKS: read-only, and it writes nothing.
 *
 * @module services/unified-store/plan-block-backfill
 *
 * The store can hold a session's rows WITHOUT its middle. A windowed skeleton
 * (#4352 g9) kept the head and the tail of a transcript and numbered the rows
 * that followed on: the `seq`s are CONTIGUOUS and nothing looks missing — the
 * session is only SHORTER than its transcript. `--fill-gaps` (#5303) cannot see
 * that form: it fills absent `seq`s, and there are none. This module measures
 * the other form: WHICH transcript rows the store does not hold, and WHERE they
 * go.
 *
 * IT PLANS. There is no write path in this module — not one behind a flag, and
 * none in the script that calls it. A write would renumber rows the readers
 * already serve (the search index, the archives, the fork detection): that is a
 * separate decision, taken by the coordinator on the counts this returns
 * (#5616, coordinator 23/12 22:40Z).
 *
 * THE IDENTITY. Two rows are the same row when their role, their instant and
 * their content are equal, the content normalized the way the store normalized
 * it (`\0` and lone surrogates stored as U+FFFD, #3342/#5303). `tool_calls`
 * are NOT part of it: they were added later (#2191) and a row written before
 * that carries none.
 *
 * FIRST THE MULTISET, THEN THE PLACES. The counts need no alignment at all:
 * count each identity on both sides, and the transcript holds
 * `Σ max(0, t − s)` rows the store does not, and the store holds
 * `Σ max(0, s − t)` rows the transcript does not. THAT is the fact the plan
 * rests on.
 *
 * The places come from an embedding: the stored rows, in `seq` order, each at
 * the transcript row that is its twin. Three kinds of row sit between them:
 *   - an exact twin (the ordinary case);
 *   - the same row under another text: the same role and the same instant, but
 *     a different content — the store keeps the original where the transcript
 *     carries a redaction, or the transcript carries a truncation the store
 *     never saw (#5616: "the file is not always more complete than the
 *     store"). Such a pair is counted apart and NOTHING is inserted for it;
 *   - a stored row with NO twin: the store holds a row the transcript does not
 *     carry, or carries it in another order.
 *
 * TWO MEASURED FACTS SHAPE THE EMBEDDING (both measured on two real sessions,
 * 23/12: `claude-d--Dev-claudish--73aaa423…` and
 * `claude-d--Dev-CoursIA-3--7b2e7e7e…`):
 *   - the store's rows were written in TIMESTAMP order and the transcript's
 *     order is the FILE order; a compaction writes a late entry with an older
 *     stamp, and the two orders then differ by an adjacent transposition (18
 *     rows in the first session, 3 in the second). The embedding looks for
 *     that transposition in a window and matches the pair across, so those rows
 *     are not mistaken for missing ones;
 *   - the rows the store holds under another text are unique at their instant
 *     (role + instant), which is what makes the pairing provable.
 *
 * With both, the accounting is EXACT: every stored row is matched, permuted or
 * paired, and the rows left over are the missing ones — their number is the
 * difference between the two sides (17078 and 7908 on those sessions).
 *
 * A block is a run of transcript rows the store does not hold, between two
 * ANCHORS — the transcript rows the store does hold. The anchor carries the
 * stored row's seq, and a block's place is proven only when its two anchors are
 * ADJACENT in the store: `beforeSeq === afterSeq + 1`. The walk follows the
 * TRANSCRIPT, never the stored rows, so a row matched across a transposition
 * is never planned twice (the accounting below is what catches it).
 *
 * WHAT IS REFUSED (nothing is planned for them, and the reason is named):
 *   - `edges-apart`: the store holds rows between the block's two anchors that
 *     the transcript places elsewhere — among them, a stored row with no twin
 *     at all, whose place among the inserted rows is not proven;
 *   - `edges-inverted`: the store holds the block's two anchors in the other
 *     order;
 *   - `row-held-elsewhere`: the store holds one of the block's own rows
 *     elsewhere, out of order — an insertion cannot fix that;
 *   - `ambiguous-head`: the head's only edge row has more than one twin in the
 *     transcript, so the length of the head depends on which copy is stored;
 *   - `head-not-at-zero`: the first row the two sides share is not the store's
 *     seq 0 — the store's rows under it are not the transcript's first rows;
 *   - everything, when the transcript could not be read to its end, when the
 *     store's rows are not the contiguous `0..max_seq` (inner holes and a
 *     missing head are `--fill-gaps`' business, #5303/#5355), and when the plan
 *     does not add up (`unproven`: a defect of the plan, not of the session).
 *
 * The rows past the LAST anchor are NOT a block: they are the missing END of
 * #5266 (`tail`), and the end heal is the tool for them.
 */

import { createHash } from 'crypto';
import type { MessageRow } from './types.js';
import type { MessageSeqGap, UnifiedStoreMessageRange } from './UnifiedStoreWriter.js';
import { mapConversationSliceToRows } from './dual-write.js';
import { ClaudeStorageDetector } from '../../utils/claude-storage-detector.js';

/**
 * What a missing row is, to a reader of the session. The coordinator needs
 * this split before deciding whether a write is worth its cost (#5616): a block
 * of tool results is machinery, a block of prose is what a reader looks for.
 */
export type MissingRowKind = 'text' | 'tool-result' | 'tool-call' | 'harness' | 'empty';

export interface RowKindCounts {
  text: number;
  'tool-result': number;
  'tool-call': number;
  harness: number;
  empty: number;
}

export type BlockOutcome =
  /** The block's place and its rows are proven; the plan is a plan, nothing was written. */
  | 'planned'
  /** The place cannot be proven; the reason is named. */
  | 'refused'
  /** The rows past the stored top: the missing END (#5266), not a median block. */
  | 'tail';

export type BlockRefusal =
  /** The store holds one of the block's rows elsewhere, out of order. */
  | 'row-held-elsewhere'
  /** The store holds rows between the block's two edges that the transcript places elsewhere. */
  | 'edges-apart'
  /** The store holds the block's two edges in the other order. */
  | 'edges-inverted'
  /** The first row the store and the transcript share is not the store's seq 0. */
  | 'head-not-at-zero'
  /** The head's only edge has more than one twin: the length of the head is not proven. */
  | 'ambiguous-head'
  /** The plan does not add up: withdrawn whole (a defect of the plan, not of the session). */
  | 'unproven';

export interface BlockPlanEntry {
  /** The stored seq the block goes AFTER (-1: before the seq 0). */
  afterSeq: number;
  /** The stored seq the block goes BEFORE (-1: past the stored top). */
  beforeSeq: number;
  status: BlockOutcome;
  /** Why the block was refused (absent when it was planned). */
  refusal?: BlockRefusal;
  /** A sentence naming the refusal, for the report. */
  reason?: string;
  /** The transcript rows the block holds. */
  rows: number;
  /** The block's first and last transcript position (file order). */
  transcriptFrom: number;
  transcriptTo: number;
  /** The stored rows whose seq would change if this block were inserted (the rows above it). */
  renumberRows: number;
  /** What the block's rows are, to a reader. */
  kinds: RowKindCounts;
  /** The ts of the stored row before the block, of the block's first and last row, of the row after. */
  beforeTs: string | null;
  firstTs: string | null;
  lastTs: string | null;
  afterTs: string | null;
  /** An anchor of the block is a "same row, another text" row. */
  weakAnchor: boolean;
}

export type BlockBackfillStatus =
  /** At least one block was planned. */
  | 'planned'
  /** The store holds every row of the transcript: nothing is missing. */
  | 'no-blocks'
  /** The store holds no row for this task. */
  | 'not-in-store'
  /** This seat holds no transcript for the task. */
  | 'no-transcript'
  /** The store's rows are not the contiguous 0..max_seq: `--fill-gaps` is the tool for that. */
  | 'store-not-contiguous'
  /** The plan cannot be proven: no block is planned and the reason is named. */
  | 'refused'
  /** Nothing is missing but the END of the session: the end heal (#5266) is the tool. */
  | 'tail'
  | 'error';

export interface BlockBackfillReport {
  taskId: string;
  status: BlockBackfillStatus;
  /** The rows the store holds for the task. */
  storeRows: number;
  /** The rows the transcript yields. */
  transcriptRows: number;
  /** The rows the transcript holds and the store does not (multiset, exact identity). */
  missingRows: number;
  /** The rows the store holds and the transcript does not (multiset, exact identity). */
  storeOnlyRows: number;
  /** The rows the store holds under another text (same role and instant). */
  contentDiffers: number;
  /** Of those: the pair was decided by the text length, not by a unique instant. */
  contentDiffersByLength: number;
  /** The "same row, another text" pairs, with the evidence that made each of them. */
  weakPairs: WeakPair[];
  /** Of those: the transcript carries less text than the store (the redaction case). */
  differsShorter: number;
  /** Of those: the transcript carries more text than the store. */
  differsLonger: number;
  /** Of those: both carry the same length (the text differs anyway). */
  differsSameLength: number;
  /** The rows the store holds in another order than the transcript (the measured transpositions). */
  orderDiffers: number;
  /** The stored rows with no transcript twin at all. */
  storeOnlyUnplaced: number;
  blocks: BlockPlanEntry[];
  /** The blocks that can be planned. */
  plannedBlocks: number;
  /** The blocks refused, and why. */
  refusedBlocks: number;
  /** The refused blocks, counted by reason. */
  refusedByRefusal: Record<BlockRefusal, number>;
  /** The rows the planned blocks would insert. */
  rowsToInsert: number;
  /** What the missing rows are, to a reader (every missing row, planned or not). */
  kinds: RowKindCounts;
  /** What the PLANNED rows are, to a reader. */
  plannedKinds: RowKindCounts;
  /** The rows the refused blocks hold. */
  refusedRows: number;
  /** The rows past the stored top (the missing end, #5266). */
  tailRows: number;
  /** The stored rows above the LOWEST planned block: the renumbering cost of the plan. */
  renumberRows: number;
  /** The sum of the per-block renumbering cost: what a sequential write would touch. */
  renumberTotal: number;
  /**
   * The multiset count of missing rows MINUS the rows the blocks hold: what the
   * embedding could not place on either side. Zero on a clean session; not
   * zero means a stored row sits out of order, and the block it touches is
   * refused.
   */
  accountingGap: number;
  /** Lines of the transcript the reader set aside (`streamSessionChunks().invalid`). */
  skippedLines?: number;
  error?: string;
}

/**
 * The store's rows, read in `seq` order. The narrow seam the planner needs —
 * the reader's `getMessages` — and nothing else: no writer, no write method.
 */
export interface BlockBackfillStore {
  getMessages(taskId: string, opts: { limit: number; offset: number }): Promise<MessageRow[]>;
}

export interface BlockBackfillOptions {
  /** The store's rows of the task. */
  store: BlockBackfillStore;
  /** What the store holds of the task (the writer's range). */
  range: UnifiedStoreMessageRange;
  /** The inner holes of the task's rows (the writer's gaps). */
  gaps: MessageSeqGap[];
  /** The task's transcript on this seat; null when the seat holds none. */
  transcriptPath: string | null;
  /** Rows per transcript chunk. Default 2000. */
  chunkRows?: number;
  /** Rows per store page. Default 5000. */
  pageSize?: number;
}

// ─── identity ────────────────────────────────────────────────────────

/**
 * #3342 — the store replaces the NUL bytes PostgreSQL rejects with U+FFFD, and
 * a UTF-16 surrogate without its partner is stored as U+FFFD too (#5303): a
 * row that carries one is the same row as the transcript's, not a different one.
 */
const NUL_RE = /\x00/g;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function normalizeStoredText(text: string | null | undefined): string {
  return (text ?? '').replace(NUL_RE, '\uFFFD').replace(LONE_SURROGATE_RE, '\uFFFD');
}

/**
 * The instant of a row, in ms.
 *
 * `messages.ts` is a `timestamptz`: the driver hands back a **Date**, not the
 * string the `MessageRow` type declares. `Date.parse(date)` would go through
 * `Date.toString()` and DROP the milliseconds — the identity would then never
 * match a transcript row. The writer's own reader converts it (`toMessageRow`
 * does `r.ts.toISOString()`); the READER does not, so the planner accepts both
 * shapes and never trusts the declared type.
 */
function instantOf(ts: string | Date | undefined | null): number {
  if (ts instanceof Date) return ts.getTime();
  const parsed = Date.parse(ts ?? '');
  return Number.isFinite(parsed) ? parsed : NaN;
}

/**
 * The identity of a row: role, instant, content. Hashed — a session holds
 * hundreds of thousands of rows and the plan keeps the KEYS, never the texts.
 */
function identityKey(role: string, instant: number, content: string | null): string {
  return createHash('sha1')
    .update(`${role}\u0000${instant}\u0000`)
    .update(normalizeStoredText(content))
    .digest('base64');
}

/** One side of the comparison: the store's rows or the transcript's. */
interface Side {
  key: string[];
  /** role + instant: the instant alone, without the content. */
  weak: string[];
  ts: string[];
  content: (string | null)[];
  hasTool: boolean[];
}

function buildSide(rows: MessageRow[]): Side {
  const n = rows.length;
  const key = new Array<string>(n);
  const weak = new Array<string>(n);
  const ts = new Array<string>(n);
  const content = new Array<string | null>(n);
  const hasTool = new Array<boolean>(n);
  for (let i = 0; i < n; i++) {
    const row = rows[i];
    // The declared type says `string`; the driver hands back a `Date`.
    const raw = row.ts as unknown as string | Date;
    const instant = instantOf(raw);
    // An undated row never twins another undated row: `Date.parse(NaN)` is
    // never equal to itself, and the store's identity is the same rule.
    const dated = Number.isFinite(instant);
    ts[i] = raw instanceof Date ? raw.toISOString() : String(raw ?? '');
    content[i] = row.content;
    hasTool[i] = Boolean(row.tool_calls && row.tool_calls.length > 0);
    key[i] = dated ? identityKey(row.role, instant, row.content) : `undated:${i}`;
    weak[i] = `${row.role}\u0000${dated ? instant : `undated:${i}`}`;
  }
  return { key, weak, ts, content, hasTool };
}

function countKeys(keys: Iterable<string>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return counts;
}

function decrement(counts: Map<string, number>, key: string): void {
  const left = counts.get(key);
  if (left === undefined) return;
  if (left <= 1) counts.delete(key);
  else counts.set(key, left - 1);
}

// ─── what a missing row is, to a reader ─────────────────────────────

/**
 * A tool result, as the transcript writes it: `[tool_result] Result: …`. The
 * marker is the one the extractor writes (#2946 and the store's own classifier
 * regex `^\[([^\]]+)\] Result:`), so the plan counts a row the same way the
 * store classifies it.
 */
const TOOL_RESULT_RE = /^\s*\[[^\]\n]{1,80}\] Result:/;

/**
 * The machinery rows: the harness's own turns. Counted apart from the prose a
 * reader looks for — the coordinator asked for exactly that split (#5616,
 * 23/12 22:40Z). Every pattern here was measured on the two sessions: the
 * task notifications, the command wrappers, the provider banner, the compaction
 * and resume preambles.
 */
const HARNESS_RES: RegExp[] = [
  /^<system-reminder>/i,
  /^<command-name>/i,
  /^<command-message>/i,
  /^<command-args>/i,
  /^<command-contents>/i,
  /^<local-command-stdout>/i,
  /^<local-command-stderr>/i,
  /^<user-prompt-submit-hook>/i,
  /^<task-notification>/i,
  /^<subagent_notification>/i,
  /^<teammate-message>/i,
  /^\[[a-z0-9_-]+\] You are serving this session as/i,
  /^This session is being continued from a previous conversation/i,
  /^Caveat: The messages below were generated by the user/i,
  /^1\. \*\*Previous Conversation:\*\*/i,
  /^New instructions for task continuation:/i,
  /^Base directory for this skill:/i,
  /^API Error/i,
];

/**
 * What one row is, to a reader of the session.
 *
 * A row that carries tool calls is an assistant turn that issued tools (#2191
 * puts the actions in the row's `tool_calls`); a row whose text opens with
 * `[tool_result] Result:` is a tool result; the harness rows are the ones the
 * session's own machinery writes; an empty row is a turn that carried nothing
 * (the assistant's half of a tool call).
 */
export function classifyMissingRow(row: {
  content: string | null;
  tool_calls?: unknown[] | null;
}): MissingRowKind {
  if (row.tool_calls && row.tool_calls.length > 0) return 'tool-call';
  const content = row.content ?? '';
  if (content.trim() === '') return 'empty';
  if (TOOL_RESULT_RE.test(content)) return 'tool-result';
  for (const pattern of HARNESS_RES) {
    if (pattern.test(content)) return 'harness';
  }
  return 'text';
}

function emptyKinds(): RowKindCounts {
  return { text: 0, 'tool-result': 0, 'tool-call': 0, harness: 0, empty: 0 };
}

/** The kinds, in the order the report prints them. */
const KINDS: MissingRowKind[] = ['text', 'tool-result', 'tool-call', 'harness', 'empty'];

function addKind(counts: RowKindCounts, kind: MissingRowKind): void {
  counts[kind]++;
}

// ─── the embedding ───────────────────────────────────────────────────

/**
 * How far the embedding looks for a local transposition. The measured
 * inversions are ONE row wide (a late entry written after a compaction), so a
 * window of 8 covers them with room; it is a bound, not a threshold.
 */
const PERMUTATION_WINDOW = 8;

/** How many times the embedding may pair the "same row, another text" rows. */
const WEAK_ROUNDS = 8;

interface Embedding {
  /** store index -> transcript index (-1: unplaced). */
  matchOf: Int32Array;
  /** transcript index -> store index (-1: not held by the store). */
  coverOf: Int32Array;
  /** the rows matched across a local transposition (the store holds them in another order). */
  permuted: number;
}

/**
 * A "same row, another text" pair, with the evidence that made it.
 *
 * `byLength` is true when the pair was NOT unique on both sides and the text
 * lengths had to decide it (the coordinator's rule: count the candidates on
 * both sides, compare the lengths when there is more than one).
 */
export interface WeakPair {
  store: number;
  transcript: number;
  /** The pair was decided by the length, not by the uniqueness of the instant. */
  byLength: boolean;
  /** The stored rows that share the pair's role and instant. */
  candidatesStore: number;
  /** The transcript rows that share the pair's role and instant. */
  candidatesTranscript: number;
  /** The length of the stored row's text. */
  storeLength: number;
  /** The length of the transcript row's text. */
  transcriptLength: number;
}

/**
 * The width of the local permutation at (i, j): the smallest k ≥ 2 whose two
 * windows hold the SAME identities, in another order. Zero when there is none.
 */
function permutationWidth(sKeys: string[], tKeys: string[], i: number, j: number): number {
  const need = new Map<string, number>();
  const max = Math.min(PERMUTATION_WINDOW, sKeys.length - i, tKeys.length - j);
  for (let k = 1; k <= max; k++) {
    const sk = sKeys[i + k - 1];
    const tk = tKeys[j + k - 1];
    bump(need, sk, -1);
    bump(need, tk, 1);
    if (k >= 2 && need.size === 0) return k;
  }
  return 0;
}

function bump(counts: Map<string, number>, key: string, delta: number): void {
  const value = (counts.get(key) ?? 0) + delta;
  if (value === 0) counts.delete(key);
  else counts.set(key, value);
}

/**
 * Embed the stored rows in the transcript. Every stored row lands on its twin,
 * across a transposition when the two sides disagree on the order; the
 * transcript rows left over are the ones the store does not hold.
 */
function embed(
  store: Side,
  transcript: Side,
  excludedStore: Set<number>,
  excludedTranscript: Set<number>
): Embedding {
  const sIdx: number[] = [];
  const tIdx: number[] = [];
  for (let i = 0; i < store.key.length; i++) if (!excludedStore.has(i)) sIdx.push(i);
  for (let j = 0; j < transcript.key.length; j++) if (!excludedTranscript.has(j)) tIdx.push(j);
  const sKeys = sIdx.map(i => store.key[i]);
  const tKeys = tIdx.map(j => transcript.key[j]);

  const matchOf = new Int32Array(store.key.length).fill(-1);
  const coverOf = new Int32Array(transcript.key.length).fill(-1);
  const sAhead = countKeys(sKeys);
  const tAhead = countKeys(tKeys);
  let permuted = 0;
  let i = 0;
  let j = 0;
  while (i < sIdx.length && j < tIdx.length) {
    const si = sIdx[i];
    const ti = tIdx[j];
    if (store.key[si] === transcript.key[ti]) {
      matchOf[si] = ti;
      coverOf[ti] = si;
      decrement(tAhead, transcript.key[ti]);
      decrement(sAhead, store.key[si]);
      i++;
      j++;
      continue;
    }
    const width = permutationWidth(sKeys, tKeys, i, j);
    if (width > 0) {
      const used = new Set<number>();
      for (let a = 0; a < width; a++) {
        for (let b = 0; b < width; b++) {
          if (used.has(b)) continue;
          if (sKeys[i + a] === tKeys[j + b]) {
            matchOf[sIdx[i + a]] = tIdx[j + b];
            coverOf[tIdx[j + b]] = sIdx[i + a];
            used.add(b);
            if (a !== b) permuted++;
            break;
          }
        }
        decrement(sAhead, sKeys[i + a]);
        decrement(tAhead, tKeys[j + a]);
      }
      i += width;
      j += width;
      continue;
    }
    if ((tAhead.get(store.key[si]) ?? 0) > 0) {
      // The stored row has a twin further down: this transcript row is a row
      // the store does not hold.
      decrement(tAhead, transcript.key[ti]);
      j++;
      continue;
    }
    // The stored row has no twin: the transcript does not carry it.
    decrement(sAhead, store.key[si]);
    i++;
  }
  return { matchOf, coverOf, permuted };
}

/**
 * The "same row, another text" pairs among what the embedding could not place:
 * a stored row and a transcript row with the same role and the same instant,
 * and a different content.
 *
 * The pair is accepted only when the SAME two matched neighbours bracket it on
 * both sides (the stored row's neighbours and the transcript row's neighbours
 * are the same rows) — then the place of the pair is proven, not guessed.
 *
 * The candidates are counted on BOTH sides, as the coordinator asked (#5616,
 * 23/12 22:40Z): the rows of one role and one instant are the rows of parallel
 * tools, and they exist on both sides. When the instant is unique on both
 * sides the pair is proven by that uniqueness; when it is not, the text length
 * decides — the candidate whose text is the closest in length is the one, and
 * a tie pairs nothing. `byLength` says which of the two happened.
 */
function weakPairs(
  store: Side,
  transcript: Side,
  embedding: Embedding,
  excludedStore: Set<number>,
  excludedTranscript: Set<number>
): WeakPair[] {
  const unplaced: number[] = [];
  for (let i = 0; i < store.key.length; i++) {
    if (!excludedStore.has(i) && embedding.matchOf[i] === -1) unplaced.push(i);
  }
  const skipped: number[] = [];
  for (let j = 0; j < transcript.key.length; j++) {
    if (!excludedTranscript.has(j) && embedding.coverOf[j] === -1) skipped.push(j);
  }
  const groups = new Map<string, { s: number[]; t: number[] }>();
  for (const i of unplaced) {
    const key = store.weak[i];
    if (!groups.has(key)) groups.set(key, { s: [], t: [] });
    groups.get(key)!.s.push(i);
  }
  for (const j of skipped) {
    const key = transcript.weak[j];
    if (!groups.has(key)) groups.set(key, { s: [], t: [] });
    groups.get(key)!.t.push(j);
  }

  const pairs: WeakPair[] = [];
  for (const group of groups.values()) {
    if (group.s.length === 0 || group.t.length === 0) continue;
    const unique = group.s.length === 1 && group.t.length === 1;
    const free = new Set(group.t);
    for (const si of group.s) {
      if (free.size === 0) break;
      const storeLen = (store.content[si] ?? '').length;
      let best = -1;
      let bestDelta = Infinity;
      let tie = false;
      for (const ti of free) {
        const delta = Math.abs((transcript.content[ti] ?? '').length - storeLen);
        if (delta < bestDelta) {
          bestDelta = delta;
          best = ti;
          tie = false;
        } else if (delta === bestDelta) {
          tie = true;
        }
      }
      if (best < 0 || tie) continue; // several equally close candidates: pair nothing
      free.delete(best);
      pairs.push({
        store: si,
        transcript: best,
        byLength: !unique,
        candidatesStore: group.s.length,
        candidatesTranscript: group.t.length,
        storeLength: storeLen,
        transcriptLength: (transcript.content[best] ?? '').length,
      });
    }
  }

  // The proof of the place: the same matched neighbours on both sides. The
  // nearest matched stored row below and above the pair must be the ones the
  // transcript row sits between.
  const proved = pairs.filter(pair => {
    const prev = nearestMatchBefore(embedding, pair.store);
    const next = nearestMatchAfter(embedding, pair.store);
    if (prev >= 0 && embedding.matchOf[prev] >= pair.transcript) return false;
    if (next >= 0 && embedding.matchOf[next] <= pair.transcript) return false;
    return true;
  });

  // The pairs must keep the same order on both sides.
  const ordered: WeakPair[] = [];
  let lastTranscript = -1;
  for (const pair of proved.sort((a, b) => a.store - b.store)) {
    if (pair.transcript <= lastTranscript) continue;
    ordered.push(pair);
    lastTranscript = pair.transcript;
  }
  return ordered;
}

function nearestMatchBefore(embedding: Embedding, index: number): number {
  for (let i = index - 1; i >= 0; i--) if (embedding.matchOf[i] >= 0) return i;
  return -1;
}

function nearestMatchAfter(embedding: Embedding, index: number): number {
  for (let i = index + 1; i < embedding.matchOf.length; i++) if (embedding.matchOf[i] >= 0) return i;
  return -1;
}

// ─── the plan ────────────────────────────────────────────────────────

async function readStoredRows(
  store: BlockBackfillStore,
  taskId: string,
  expected: number,
  pageSize: number
): Promise<MessageRow[]> {
  const rows: MessageRow[] = [];
  while (rows.length < expected) {
    const page = await store.getMessages(taskId, { limit: pageSize, offset: rows.length });
    if (!page || page.length === 0) break;
    rows.push(...page);
  }
  return rows;
}

/**
 * Plan the missing blocks of one session. Never throws: the outcome is the
 * report. Nothing is written, whatever the report says.
 */
export async function planBlockBackfill(
  taskId: string,
  options: BlockBackfillOptions
): Promise<BlockBackfillReport> {
  const chunkRows = Math.max(1, options.chunkRows ?? 2000);
  const pageSize = Math.max(1, options.pageSize ?? 5000);
  const report: BlockBackfillReport = {
    taskId,
    status: 'error',
    storeRows: 0,
    transcriptRows: 0,
    missingRows: 0,
    storeOnlyRows: 0,
    contentDiffers: 0,
    contentDiffersByLength: 0,
    weakPairs: [],
    differsShorter: 0,
    differsLonger: 0,
    differsSameLength: 0,
    orderDiffers: 0,
    storeOnlyUnplaced: 0,
    blocks: [],
    plannedBlocks: 0,
    refusedBlocks: 0,
    refusedByRefusal: {
      'row-held-elsewhere': 0,
      'edges-apart': 0,
      'edges-inverted': 0,
      'head-not-at-zero': 0,
      'ambiguous-head': 0,
      unproven: 0,
    },
    rowsToInsert: 0,
    kinds: emptyKinds(),
    plannedKinds: emptyKinds(),
    refusedRows: 0,
    tailRows: 0,
    renumberRows: 0,
    renumberTotal: 0,
    accountingGap: 0,
  };

  try {
    if (!options.transcriptPath) {
      return { ...report, status: 'no-transcript', error: 'this seat holds no transcript for the task' };
    }
    if (options.gaps.length > 0) {
      return {
        ...report,
        status: 'store-not-contiguous',
        error:
          `the store holds ${options.gaps.length} inner hole(s) (seqs ${options.gaps[0].from}..${options.gaps[0].to}…) — ` +
          'the rows are not contiguous: --fill-gaps is the tool for that form, not this one',
      };
    }
    if (options.range.min_seq > 0) {
      return {
        ...report,
        status: 'store-not-contiguous',
        error:
          `the store's lowest seq is ${options.range.min_seq}: the head is missing (#5355) — ` +
          '--fill-gaps is the tool for that form, not this one',
      };
    }
    if (options.range.rows === 0) {
      return { ...report, status: 'not-in-store', error: 'the store holds no row for this task' };
    }

    // The store's rows: read them all, and check that they are the contiguous
    // 0..rows-1 the range says. A page that comes back short means the store
    // changed under the read — never "nothing missing".
    const storedRows = await readStoredRows(options.store, taskId, options.range.rows, pageSize);
    if (storedRows.length !== options.range.rows) {
      return {
        ...report,
        storeRows: storedRows.length,
        status: 'error',
        error:
          `the store says it holds ${options.range.rows} rows and the read returned ${storedRows.length}: ` +
          'the rows could not be read whole, nothing was planned',
      };
    }
    for (let k = 0; k < storedRows.length; k++) {
      if (storedRows[k].seq !== k) {
        return {
          ...report,
          storeRows: storedRows.length,
          status: 'error',
          error:
            `the row at index ${k} carries seq ${storedRows[k].seq}: the store's rows are not the contiguous ` +
            '0..n-1 the range says, nothing was planned',
        };
      }
    }

    // The transcript: read to its end. A partial read proves nothing about
    // the part it never saw.
    const transcriptRows: MessageRow[] = [];
    const stream = await ClaudeStorageDetector.streamSessionChunks(
      options.transcriptPath,
      { chunkEntries: chunkRows },
      (sequence) => {
        for (const row of mapConversationSliceToRows(taskId, sequence, 0)) transcriptRows.push(row);
        return true;
      }
    );
    report.skippedLines = stream.invalid;
    if (!stream.complete) {
      return {
        ...report,
        storeRows: storedRows.length,
        transcriptRows: transcriptRows.length,
        status: 'error',
        error:
          'the transcript could not be read to its end — the counts are not proven, nothing was planned',
      };
    }

    const store = buildSide(storedRows);
    const transcript = buildSide(transcriptRows);
    report.storeRows = storedRows.length;
    report.transcriptRows = transcriptRows.length;

    // The multiset: what the transcript holds more than the store, and the
    // reverse. It needs no alignment, so it stands whatever the places are.
    const storeCounts = countKeys(store.key);
    const transcriptCounts = countKeys(transcript.key);
    for (const [key, count] of transcriptCounts) {
      const held = storeCounts.get(key) ?? 0;
      if (count > held) report.missingRows += count - held;
    }
    for (const [key, count] of storeCounts) {
      const held = transcriptCounts.get(key) ?? 0;
      if (count > held) report.storeOnlyRows += count - held;
    }

    // The embedding, and the "same row, another text" pairs it could not place.
    const excludedStore = new Set<number>();
    const excludedTranscript = new Set<number>();
    let embedding = embed(store, transcript, excludedStore, excludedTranscript);
    let weak: WeakPair[] = [];
    for (let round = 0; round < WEAK_ROUNDS; round++) {
      const pairs = weakPairs(store, transcript, embedding, excludedStore, excludedTranscript);
      if (pairs.length === 0) break;
      for (const pair of pairs) {
        excludedStore.add(pair.store);
        excludedTranscript.add(pair.transcript);
      }
      weak = weak.concat(pairs);
      embedding = embed(store, transcript, excludedStore, excludedTranscript);
    }
    report.contentDiffers = weak.length;
    report.weakPairs = weak;
    report.orderDiffers = embedding.permuted;
    for (const pair of weak) {
      if (pair.byLength) report.contentDiffersByLength++;
      if (pair.transcriptLength < pair.storeLength) report.differsShorter++;
      else if (pair.transcriptLength > pair.storeLength) report.differsLonger++;
      else report.differsSameLength++;
    }

    // ── the anchors ───────────────────────────────────────────────────
    // A transcript row is an ANCHOR when the store holds it — an exact twin, or
    // the same row under another text — and the stored row's index is its seq.
    // Everything between two anchors, in the TRANSCRIPT's order, is a block
    // the store does not hold.
    //
    // The walk follows the transcript, never the stored rows: the store was
    // written in timestamp order and the transcript is in file order, so a row
    // matched across a transposition sits BEFORE the stored row that precedes
    // it. A walk along the store emits that row as missing and plans it twice
    // (measured on `73aaa423…`, 24/12: 18 phantom one-row blocks, one per
    // transposed row — the accounting below is what caught it).
    interface Anchor {
      store: number;
      transcript: number;
      weak: boolean;
    }
    const anchorOf = new Map<number, Anchor>();
    for (let si = 0; si < store.key.length; si++) {
      if (excludedStore.has(si)) continue;
      const match = embedding.matchOf[si];
      if (match >= 0) anchorOf.set(match, { store: si, transcript: match, weak: false });
    }
    for (const pair of weak) {
      anchorOf.set(pair.transcript, { store: pair.store, transcript: pair.transcript, weak: true });
    }

    // The stored rows with no twin at all, and their identities: the store
    // holds them, the transcript does not carry them — or carries them out of
    // order, which is the same thing to an insertion.
    const unplacedKeys = new Set<string>();
    const unplacedSeqs: number[] = [];
    for (let si = 0; si < store.key.length; si++) {
      if (excludedStore.has(si) || embedding.matchOf[si] >= 0) continue;
      report.storeOnlyUnplaced++;
      unplacedKeys.add(store.key[si]);
      unplacedSeqs.push(si);
    }

    // The runs of transcript rows the store does not hold, each with the
    // anchors that bracket it in the transcript's order.
    const runs: Array<{ from: number; to: number; left: Anchor | null; right: Anchor | null }> = [];
    let lastAnchor: Anchor | null = null;
    let cursor = 0;
    while (cursor < transcript.key.length) {
      const anchor = anchorOf.get(cursor);
      if (anchor) {
        lastAnchor = anchor;
        cursor++;
        continue;
      }
      const from = cursor;
      while (cursor < transcript.key.length && !anchorOf.has(cursor)) cursor++;
      runs.push({ from, to: cursor - 1, left: lastAnchor, right: anchorOf.get(cursor) ?? null });
    }

    // The head's edge: the row stored at seq 0, and how many times the
    // transcript carries it.
    const edgeTwins = countKeys(transcript.key).get(store.key[0]) ?? 0;
    const topSeq = storedRows.length - 1;

    let lowestPlannedAfterSeq: number | null = null;
    let rowsHeldElsewhere = 0;
    for (const run of runs) {
      const rows = run.to - run.from + 1;
      const kinds = emptyKinds();
      let heldElsewhere = 0;
      for (let position = run.from; position <= run.to; position++) {
        if (unplacedKeys.has(transcript.key[position])) heldElsewhere++;
        addKind(
          kinds,
          classifyMissingRow({
            content: transcript.content[position],
            tool_calls: transcript.hasTool[position] ? [{}] : null,
          })
        );
      }
      rowsHeldElsewhere += heldElsewhere;
      for (const kind of KINDS) report.kinds[kind] += kinds[kind];

      const afterSeq = run.left ? run.left.store : -1;
      const beforeSeq = run.right ? run.right.store : -1;
      const entry: BlockPlanEntry = {
        afterSeq,
        beforeSeq,
        status: 'planned',
        rows,
        transcriptFrom: run.from,
        transcriptTo: run.to,
        renumberRows: 0,
        kinds,
        beforeTs: run.left ? store.ts[run.left.store] : null,
        firstTs: transcript.ts[run.from],
        lastTs: transcript.ts[run.to],
        afterTs: run.right ? store.ts[run.right.store] : null,
        weakAnchor: Boolean(run.left?.weak || run.right?.weak),
      };

      const refuse = (refusal: BlockRefusal, reason: string) => {
        entry.status = 'refused';
        entry.refusal = refusal;
        entry.reason = reason;
        report.refusedBlocks++;
        report.refusedRows += rows;
        report.refusedByRefusal[refusal]++;
      };
      // Same rule for the head and for a median block: inserting a row the
      // store already holds elsewhere would write it twice.
      const refuseHeldElsewhere = () =>
        refuse(
          'row-held-elsewhere',
          `the store holds ${heldElsewhere} of the block's ${rows} rows elsewhere, out of order — an insertion cannot put the session back in order, nothing was planned`
        );

      if (run.right === null) {
        // The rows past the last anchor: the missing END (#5266). Not a block,
        // whatever the store holds above it — the end heal has its own proof.
        const above = run.left ? topSeq - run.left.store : topSeq + 1;
        entry.status = 'tail';
        entry.reason =
          run.left === null
            ? 'the transcript shares no row with the store — nothing is placed; the end heal (#5266) has its own proof'
            : above === 0
              ? 'the rows past the stored top — the missing end (#5266), not a median block'
              : `the rows past the last stored row the transcript holds (seq ${afterSeq} of ${topSeq}) — the missing end (#5266); ${above} stored rows above it are not placed by the transcript`;
        report.tailRows += rows;
        report.blocks.push(entry);
        continue;
      }

      if (run.left === null) {
        // The head: the rows BEFORE the first row the store and the transcript
        // share.
        if (beforeSeq !== 0) {
          refuse(
            'head-not-at-zero',
            `the first row the store and the transcript share is stored at seq ${beforeSeq}, not 0: the store's ${beforeSeq} rows under it are not the transcript's first rows — the head's place is not proven, nothing was planned`
          );
        } else if (edgeTwins > 1) {
          refuse(
            'ambiguous-head',
            `the row stored at seq 0 occurs ${edgeTwins} times in the transcript — the head's length is not proven, nothing was planned`
          );
        } else if (heldElsewhere > 0) {
          refuseHeldElsewhere();
        }
      } else if (beforeSeq <= afterSeq) {
        refuse(
          'edges-inverted',
          `the store holds the block's two edges in the other order (seq ${beforeSeq} after the block, seq ${afterSeq} before it) — an insertion cannot put the session back in order, nothing was planned`
        );
      } else if (beforeSeq > afterSeq + 1) {
        const between = beforeSeq - afterSeq - 1;
        const orphans = unplacedSeqs.filter(seq => seq > afterSeq && seq < beforeSeq).length;
        refuse(
          'edges-apart',
          `the store holds ${between} row(s) between the block's two edges (seq ${afterSeq} and ${beforeSeq}) that the transcript places elsewhere` +
            (orphans > 0 ? `, ${orphans} of them with no transcript twin at all` : '') +
            ' — the block\'s place among them is not proven, nothing was planned'
        );
      } else if (heldElsewhere > 0) {
        refuseHeldElsewhere();
      }

      if (entry.status === 'planned') {
        entry.renumberRows = topSeq - afterSeq;
        report.plannedBlocks++;
        report.rowsToInsert += rows;
        report.renumberTotal += entry.renumberRows;
        for (const kind of KINDS) report.plannedKinds[kind] += kinds[kind];
        if (lowestPlannedAfterSeq === null || afterSeq < lowestPlannedAfterSeq) {
          lowestPlannedAfterSeq = afterSeq;
        }
      }
      report.blocks.push(entry);
    }

    // The renumbering cost: every stored row above the lowest planned block
    // changes its seq when the blocks are inserted.
    report.renumberRows = lowestPlannedAfterSeq === null ? 0 : topSeq - lowestPlannedAfterSeq;

    // The accounting: the multiset says how many rows the transcript holds and
    // the store does not; the blocks say how many rows they place. The two
    // differ only by the "same row, another text" pairs and by the rows the
    // store holds elsewhere — nothing else. Anything else is a defect of the
    // plan, not a property of the session, and the plan is withdrawn whole.
    const skippedRows = report.rowsToInsert + report.refusedRows + report.tailRows;
    report.accountingGap = report.missingRows - (skippedRows + report.contentDiffers);
    if (report.accountingGap !== -rowsHeldElsewhere) {
      for (const block of report.blocks) {
        if (block.status !== 'planned') continue;
        block.status = 'refused';
        block.refusal = 'unproven';
        block.reason = 'the plan does not add up (see the error line) — withdrawn whole';
        report.refusedBlocks++;
        report.refusedRows += block.rows;
        report.refusedByRefusal.unproven++;
      }
      report.plannedBlocks = 0;
      report.rowsToInsert = 0;
      report.plannedKinds = emptyKinds();
      report.renumberRows = 0;
      report.renumberTotal = 0;
      return {
        ...report,
        status: 'error',
        error:
          `the plan does not add up: the transcript holds ${report.missingRows} rows the store does not, ` +
          `the blocks place ${skippedRows} and ${report.contentDiffers} are held under another text ` +
          `(gap ${report.accountingGap}, ${rowsHeldElsewhere} rows held elsewhere) — nothing was planned`,
      };
    }

    report.status =
      report.plannedBlocks > 0
        ? 'planned'
        : report.refusedBlocks > 0
          ? 'refused'
          : report.tailRows > 0
            ? 'tail'
            : report.rowsToInsert + report.tailRows + report.refusedRows === 0
              ? // Nothing is missing, or every difference is a "same row, another
                // text" pair the store already holds: there is NO block to plan,
                // and nothing was refused either.
                'no-blocks'
              : 'refused';
    return report;
  } catch (err) {
    return {
      ...report,
      status: 'error',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
