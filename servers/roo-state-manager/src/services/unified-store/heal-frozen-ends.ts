/**
 * #5266 — heal of the sessions whose end stopped being written to the unified store.
 *
 * @module services/unified-store/heal-frozen-ends
 *
 * Past the windowing threshold a Claude Code skeleton is head + tail, and its rows
 * were numbered from 0: every one collided with a seq the store already held
 * (`ON CONFLICT (task_id, seq) DO NOTHING`), so the store kept the moment the
 * session crossed the threshold while the header went on. The writer no longer
 * drops those rows, but the sessions frozen BEFORE the fix stay frozen until
 * their missing end is written once.
 *
 * The heal reads the transcript as a stream (a whole long session does not fit a
 * skeleton), finds the LAST row the store holds in that stream, and writes what
 * follows it in FILE order, numbered from the stored top. It never rewrites a
 * stored row: the store has no update or delete path, so the middle a window
 * omitted stays omitted (`displacedRows` reports it).
 *
 * The anchor must be PROVEN over the whole stream before anything is written:
 * the transcript is walked twice — once to count the rows that carry the stored
 * top's identity, once to write what follows it. #5645: the anchor need not be
 * unique — the store can hold the same top TWICE (a compaction replays an
 * entry), and the writer's rule (ms#2249) then applies: with n stored copies,
 * the anchor is the n-th transcript match — taken only when that boundary is
 * PROVEN against the store (#5266): the transcript rows from the first copy to
 * the n-th are the last rows the store holds. With ONE stored copy and several
 * matches (#5645, coordinator 23/12), that rule compares the first match with
 * itself and proves nothing: the anchor is the match the rows the store holds
 * UNDER its top precede in the transcript, and none or several fitting is
 * `ambiguous-anchor` too. An anchor that is neither absent nor that proven
 * match writes nothing (`ambiguous-anchor`): a wrong
 * anchor would number the rows that follow an EARLIER copy of the stored top,
 * or skip the rows a replay left between two copies, and the store has no
 * update or delete path to undo either.
 *
 * Bounded on purpose: `limit` sessions per run, `maxRowsPerSession` rows per
 * session. Re-running continues from the new stored top.
 *
 * #5320 — the measure says it is alive: every statement-timeout cut writes one
 * line (depth, slice size, first task) on stderr, and `maxDurationMs` bounds
 * the run for unattended launches — read before every measure round trip and
 * before every healed session (`notReached` and `notHealed` say what it left,
 * `stoppedByDeadline` that it was crossed). A row the store already holds
 * elsewhere is counted, never rewritten: `spareCopyRows` names how many
 * transcript rows the spare-copy matching consumed, so a run that left a skip
 * that way is told apart from a clean one.
 *
 * #5303 — a third outcome the end heal cannot repair: the writer once rejected
 * a batch for a lone UTF-16 surrogate (#5303/ms#2148), later batches landed,
 * and the task now holds INNER holes — exactly the batch's 500 seqs missing
 * between two stored rows. Re-running the end heal cannot reach them: its
 * anchor is the stored top, past the holes. `fillSeqGaps` reads the holes
 * (`readMessageSeqGaps`) and fills one only when the transcript PROVES the span:
 * the stored rows just below and just above the hole must sit exactly `N+1`
 * rows apart, uniquely, in the whole transcript. Zero or several such spans
 * write nothing — the store has no delete and no update, so a wrong row would
 * stay at a wrong seq forever.
 */

import { createHash } from 'crypto';
import type { MessageRow } from './types.js';
import type { IUnifiedStoreWriter, MessageSeqGap, UnifiedStoreMessageRange } from './UnifiedStoreWriter.js';
import { mapConversationSliceToRows } from './dual-write.js';
import { ClaudeStorageDetector } from '../../utils/claude-storage-detector.js';

export type HealStatus =
  | 'healed'
  | 'partial'
  /**
   * The store's lag for this task is under the floor (`minLagHours`), or is an
   * epoch artefact (more than 3 650 days — a timestamp read in the wrong unit).
   * Reported only for the tasks a run was asked for by name (`explainSkipped`).
   * A task asked for by name skips the floor (`explicitTasks`): #5266 — a
   * session whose header is late too is compared with the store, not skipped.
   */
  | 'not-frozen'
  /** This seat holds no transcript for the task. */
  | 'no-transcript'
  /** #5266: the store holds no header for the task — nothing to anchor on. */
  | 'not-in-store'
  | 'no-anchor'
  | 'already-complete'
  /**
   * #5266: the boundary is unknown, so nothing was written. #5645: the anchor is
   * the n-th copy of the stored top, by the number of copies the STORE holds
   * (ms#2249). It is refused when the transcript carries FEWER copies than the
   * store holds; when no row carries the top's content while several share its
   * ts and role; and when the transcript rows from the first copy to the n-th
   * are not proven to be the rows the store holds under its top (#5266).
   */
  | 'ambiguous-anchor'
  /** #5266: apply mode ran but the store did not gain the planned rows. */
  | 'write-failed'
  | 'error';

export interface HealSessionReport {
  taskId: string;
  status: HealStatus;
  /** Lag between the header's last activity and the last stored message, in hours. */
  lagHours: number;
  rowsBefore: number;
  /** 0 when nothing was planned; in dry-run, the number of rows the run would write. */
  rowsPlanned: number;
  /**
   * The rows the store holds after the run. In apply mode it is measured after
   * the writes and is the witness the status is decided from; a dry-run that
   * planned rows leaves it undefined.
   */
  rowsAfter?: number;
  /**
   * How many of the PLANNED rows the store holds after the run, measured in the
   * seq range the plan occupies. The row count of the whole task cannot answer
   * that: a concurrent writer appending rows of its own would hide a write that
   * landed nothing.
   */
  rowsLanded?: number;
  /**
   * Stored rows that sit past the anchor's position in the transcript — a window
   * block written out of place before the fix. The middle it displaced is not
   * backfilled.
   */
  displacedRows: number;
  /**
   * #5320 — transcript rows the spare-copy matching consumed: rows the store
   * already holds an identical copy of, somewhere in the task. Such a row is not
   * written, so a run that leaves a skip for this reason says it here — the
   * written range can hold an inner hole while `displacedRows` reads 0. A run
   * that left no skip reports 0.
   */
  spareCopyRows: number;
  /**
   * Lines of the transcript the reader set aside (`streamSessionChunks().invalid`):
   * lines that do not parse AND entries without a timestamp. Reported, but they
   * do not make the run `partial`: the second kind are session metadata
   * (`last-prompt`, `atis-latch`, `mode`, `session-owner`…), never a message —
   * measured on ai-01 (11/12): 1 425 764 such lines in 1 227 of 1 611
   * transcripts, against 27 lines that do not parse, in 6. A line that does not
   * parse is not a row the store could hold either. Undefined when pass 2 did
   * not run.
   */
  skippedLines?: number;
  error?: string;
}

export interface HealOptions {
  writer: IUnifiedStoreWriter;
  taskIds: string[];
  /** taskId → transcript path on this seat; null when the seat holds none. */
  resolveTranscript: (taskId: string) => string | null;
  /** false (default): plan and report, write nothing. */
  apply?: boolean;
  /** Only sessions frozen at least this long. Default 24. */
  minLagHours?: number;
  /**
   * #5266 — the tasks in `taskIds` were asked for BY NAME (the CLI's `--task`):
   * the lag floor is skipped and the transcript is compared with the store, so
   * a session whose header is late too (its `header_last_ts` at or behind the
   * last stored row) is still healed when the transcript runs past it. The
   * floor stays on the whole-seat scan, where it is what saves reading
   * thousands of files. Measured on ai-01 (22/12): three sessions whose header
   * and rows were refused together answered `not-frozen` under `--task` even
   * with `--min-lag-hours 0`.
   */
  explicitTasks?: boolean;
  /** Max sessions processed per run. */
  limit?: number;
  /** Max rows written per session. Default 100 000. */
  maxRowsPerSession?: number;
  /** Rows per INSERT. Default 500. */
  chunkRows?: number;
  /**
   * Report the requested tasks the run leaves out, with the reason —
   * `not-in-store` (the store holds no header for it) or `not-frozen` (lag
   * under the floor, or an epoch artefact). Off by default: on a whole seat it
   * would list every live session. The CLI turns it on for `--task`, so a run
   * asked for ONE session never ends in silence.
   */
  explainSkipped?: boolean;
  /**
   * #5320 — where the per-cut measure line goes (depth, slice size, first task
   * id), written on EVERY cut, no threshold. Default: `process.stderr` — an
   * operator must be able to tell a run that is cutting a slice from one that
   * is stuck. A sink that throws is left for stderr: the measure goes on.
   */
  onMeasureCut?: (line: string) => void;
  /**
   * #5320 — a bound on the run (measure + heal), in ms. Unattended launches
   * get one. It is read before each measure round trip — a slice, and either
   * half of a cut — and before each healed session, never inside one session's
   * heal (its anchor is proven over the whole transcript or nothing is
   * written). A bound crossed during the last unit still reports
   * `stoppedByDeadline`; `notReached` and `notHealed` count what it left.
   * Undefined: no bound.
   */
  maxDurationMs?: number;
  onReport?: (report: HealSessionReport) => void;
}

export interface HealTotals {
  scanned: number;
  processed: number;
  byStatus: Record<HealStatus, number>;
  rowsPlanned: number;
  rowsWritten: number;
  /**
   * Sessions left out because their lag is an epoch artefact (> 3 650 days):
   * sorted by lag, one of them would otherwise come FIRST and take the place of
   * a real frozen session under `--limit 1`.
   */
  epochArtifacts: number;
  /**
   * #5302: measure slices a statement timeout cut in two. 0 when the store
   * answered every slice whole — or did not answer at all.
   */
  slicesSplit: number;
  /**
   * #5320 — sessions the run never asked the store about because the
   * `maxDurationMs` bound was reached first. Their frozen state is unknown, not
   * "not frozen": a re-run measures them.
   */
  notReached: number;
  /**
   * #5320 — sessions measured frozen and selected that the `maxDurationMs`
   * bound kept from being healed. 0 unless the bound stopped the heal: a
   * re-run heals them, from the new stored top.
   */
  notHealed: number;
  /**
   * #5320: the `maxDurationMs` bound was crossed (measure or heal). Decided
   * after the loops too — a bound crossed during the last unit, where no loop
   * stops, is still an overrun, and must not read as a finished run.
   */
  stoppedByDeadline: boolean;
  /**
   * rx#6061 — sessions whose header announces fewer messages than the store
   * holds (the count of a skeleton read through a window was written as
   * `msg_count`, #4352 g9): `announced` → `stored` for each, in BOTH modes.
   * Raised only with `apply`, whatever the frozen state of the session.
   */
  headersUnderAnnounced: Array<{ taskId: string; announced: number | null; stored: number }>;
  /** rx#6061 — of those, the headers `apply` raised (the store answered each). */
  headersRaised: number;
}

/**
 * #5266 — a lag of decades is not a frozen end: it is a timestamp read in the
 * wrong unit. The same bound as the read-only probe
 * (`scripts/pg/probe-frozen-session-ends.mjs`, `EPOCH_ARTIFACT_S`), so the heal
 * and the probe count the same sessions.
 */
const EPOCH_ARTIFACT_HOURS = 3650 * 24;

/**
 * #5302 — PG's own `statement_timeout` (SQLSTATE 57014): the error a measure
 * slice too heavy for the bound raises. Narrow on purpose: the pool's
 * connection timeout is a timeout too, and there the store is not answering —
 * a smaller slice would only wait as long, more times.
 */
function isStatementTimeout(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === '57014'
    || /canceling statement due to statement timeout/i.test(String(err));
}

function sameTsRole(a: MessageRow, b: MessageRow): boolean {
  return a.role === b.role && Date.parse(a.ts) === Date.parse(b.ts);
}

/**
 * #5266 — the store replaces the NUL bytes PostgreSQL rejects with U+FFFD
 * (`sanitizeText`, #3342), so a stored content can differ from the transcript's
 * by exactly that substitution. Every comparison normalizes both sides: a row
 * carrying NUL that is not recognized as stored would be written a second time.
 */
const NUL_RE = /\x00/g;
/** #5303: a UTF-16 surrogate without its partner \u2014 stored as U+FFFD (UTF-8 encoding of the bind). */
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function normalizeStoredText(text: string | null | undefined): string {
  return (text ?? '').replace(NUL_RE, '\uFFFD').replace(LONE_SURROGATE_RE, '\uFFFD');
}

function sameMessage(a: MessageRow, b: MessageRow): boolean {
  return sameTsRole(a, b) && normalizeStoredText(a.content) === normalizeStoredText(b.content);
}

/**
 * #5266 — `sameMessage` as a map key, for COUNTING copies: role, instant and
 * normalized content. Hashed: the heal counts every row up to the anchor of a
 * long session, and keeps the counts, not the contents.
 */
function messageKey(row: MessageRow): string {
  return createHash('sha1')
    .update(`${row.role}\u0000${Date.parse(row.ts)}\u0000`)
    .update(normalizeStoredText(row.content))
    .digest('base64');
}

function countUp(counts: Map<string, number>, key: string): void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

/**
 * What the transcript holds of the anchor — counts and positions, never the
 * rows themselves (a whole long session does not fit in memory).
 */
interface AnchorScan {
  /** Rows carrying the anchor's EXACT identity (ts, role and content). */
  exactMatches: number;
  /** Rows carrying the anchor's ts and role alone, but not its content. */
  weakMatches: number;
  /**
   * Positions of the exact matches, in the transcript's row order. Every one of
   * them: the n-th copy rule (#5645) picks one by the number of STORED copies,
   * which pass 1 does not know — positions only, never the rows themselves.
   */
  exactPositions: number[];
  /**
   * #5266 — the identity keys (`messageKey`) of the transcript rows from the
   * FIRST exact match on, in row order, at most the stored tail's length of
   * them. Keys, never the rows: enough to prove that the rows between the
   * first copy and the n-th are the rows the store holds under its top.
   */
  keysFromFirstMatch: string[];
  /**
   * #5645 (coordinator, 23/12) — exact matches that the rows the store holds
   * UNDER its top precede in the transcript (`precedesLikeStore`), and the
   * position of the last of them (-1: none) — read only when `fitCount` is 1,
   * where first and last are the same match. For the ONE stored copy case:
   * the n-th copy rule would compare the first match with itself.
   */
  fitCount: number;
  fitPosition: number;
  /** Position of the first weak match in the transcript's row order (-1: none). */
  weakIndex: number;
  /** Rows the transcript yielded. */
  rows: number;
  /** The transcript was read to its end. */
  complete: boolean;
}

/**
 * #5266 — the anchor's position is PROVEN, never guessed; #5645 — it need not
 * be unique.
 *
 * The store has no UPDATE and no DELETE on `messages`: a row written at the
 * wrong position stays there forever. The transcript, on the other hand, can
 * carry the stored top's identity MORE THAN ONCE (a compaction replays an
 * entry, an empty content makes many rows look alike) — and so can the STORE,
 * when the same top was ingested from two slices. Anchoring on the first copy
 * would number the rows that follow it from the stored top — writing the rows
 * the store already holds (past its 256-row tail) a second time, at new seqs.
 * Anchoring on the last copy would skip the rows in between.
 *
 * The same discipline as the writer's `appendAnchoredRows` (ms#2249), in the
 * writer's own order. ONE exact match is the anchor, whatever the store holds.
 * SEVERAL: with `storedCopies` copies of the top's identity in the store, the
 * anchor is the `storedCopies`-th exact match in the transcript — the rows
 * between that copy and a later one are the missing end, not duplicates.
 * ONE stored copy with several matches (#5645, coordinator 23/12) is NOT the
 * first match: the n-th copy rule would compare it with itself and prove
 * nothing. The anchor is the match the rows the store holds UNDER its top
 * precede in the transcript (`precedesLikeStore`); none or several fit is
 * `ambiguous-anchor`.
 * Fewer matches than stored copies is NOT resolved by taking the last one: the
 * store holds a copy the transcript does not carry, so the boundary is not
 * proven. When there is no exact match, the weaker identity (ts and role alone
 * — a row written before the content was cut the way it is today keeps its ts
 * and role) must be unique: it has no stored copy count to resolve several
 * matches.
 *
 * #5266 (coordinator, 22/12): the n-th match is TAKEN only when the boundary
 * is proven against the store (`boundaryProven`). The count alone does not
 * place it: a copy replayed elsewhere in the transcript makes the n-th match a
 * row the store never stopped at, and nothing could ever undo that.
 */
function resolveAnchor(
  scan: AnchorScan,
  storedCopies: number | undefined,
  tail: MessageRow[]
): { index: number; ambiguous: boolean; unproven: boolean } {
  if (scan.exactMatches === 1) return { index: scan.exactPositions[0], ambiguous: false, unproven: false };
  if (scan.exactMatches > 1) {
    if (storedCopies === undefined || storedCopies <= 0 || scan.exactMatches < storedCopies) {
      return { index: -1, ambiguous: true, unproven: false };
    }
    if (storedCopies === 1) {
      // #5645 (coordinator, 23/12): ONE stored copy and several matches — the
      // n-th copy rule would compare the first match with itself and prove
      // nothing. The anchor is the match the rows the store holds UNDER its
      // top precede in the transcript; none or several fit is no boundary.
      if (scan.fitCount === 1) return { index: scan.fitPosition, ambiguous: false, unproven: false };
      return { index: -1, ambiguous: true, unproven: scan.fitCount === 0 };
    }
    const nth = scan.exactPositions[storedCopies - 1];
    if (!boundaryProven(scan, nth, tail)) return { index: -1, ambiguous: true, unproven: true };
    return { index: nth, ambiguous: false, unproven: false };
  }
  if (scan.weakMatches > 1) return { index: -1, ambiguous: true, unproven: false };
  if (scan.weakMatches === 1) return { index: scan.weakIndex, ambiguous: false, unproven: false };
  return { index: -1, ambiguous: false, unproven: false };
}

/**
 * #5266 — is the n-th exact match the boundary? Only when the transcript rows
 * from the FIRST copy to the n-th, in order, are the last rows the store holds:
 * adjacent twins (the multi-block answer) are the common case, and a copy
 * replayed further on is proven the same way when the rows between were stored
 * under the top. Anything else — a replay the store never saw, twins the store
 * does not hold side by side, copies too far apart for the tail to reach — is
 * not proven, so not written.
 */
function boundaryProven(scan: AnchorScan, nth: number, tail: MessageRow[]): boolean {
  const span = nth - scan.exactPositions[0] + 1;
  if (span > scan.keysFromFirstMatch.length || span > tail.length) return false;
  const under = tail.length - span;
  for (let k = 0; k < span; k++) {
    if (scan.keysFromFirstMatch[k] !== messageKey(tail[under + k])) return false;
  }
  return true;
}

/**
 * #5645 (coordinator, 23/12) — ONE stored copy and several matches: is this
 * match the one the rows the store holds UNDER its top precede? `window` is a
 * ring of the last `underKeys.length` transcript row keys, oldest at
 * `windowAt`; the keys are never more than the stored tail holds. A match with
 * fewer rows before it than the store holds under its top cannot fit.
 */
function precedesLikeStore(window: string[], windowAt: number, underKeys: string[]): boolean {
  const under = underKeys.length;
  for (let k = 0; k < under; k++) {
    if (window[(windowAt + k) % under] !== underKeys[k]) return false;
  }
  return true;
}

/**
 * #5645 (coordinator, 23/12) — ONE stored copy, several transcript matches:
 * none of them is the anchor, and this says why.
 */
function singleCopyError(copies: string, fitCount: number, underCount: number): string {
  if (underCount === 0) {
    return `${copies}, and the store holds no row under its top — no match can be told apart, nothing was written`;
  }
  if (fitCount === 0) {
    return `${copies}, but no match is preceded by the rows the store holds under its top — the boundary is not proven, nothing was written`;
  }
  return `${copies}, and ${fitCount} matches are preceded by the rows the store holds under its top — the boundary cannot be told apart, nothing was written`;
}

/**
 * #5645 — the heal's equivalent of the writer's `countStoredCopiesOf`
 * (`PgUnifiedStoreWriter`): how many copies of the top's identity the store
 * holds at or below the stored top's seq. The stored rows at the top's
 * instant, filtered on the same identity — a row of another role at that
 * instant is not a copy. One round trip, read for a twinned top ONLY.
 */
async function countStoredCopies(
  writer: IUnifiedStoreWriter,
  taskId: string,
  anchor: MessageRow,
  maxSeq: number
): Promise<number> {
  const stored = await writer.readMessagesAt(taskId, [anchor.ts], maxSeq);
  return stored.filter(row => sameMessage(row, anchor)).length;
}

/**
 * Is the stored row the planned row? Role, instant and content — the identity
 * of a message, the content normalized on both sides (`normalizeStoredText`).
 */
function sameStoredRow(stored: MessageRow, planned: MessageRow): boolean {
  return sameMessage(stored, planned);
}

/**
 * #5266 — pass 1 of the heal: walk the WHOLE transcript and count the rows
 * that could be the anchor. Nothing is written here; what this pass counts is
 * what lets pass 2 write past an anchor whose position is proven (#5645: the
 * n-th exact match, by the stored copy count). It holds counts and positions,
 * never the rows: a whole long session does not fit in memory, and the cost of
 * the second walk is the price of that proof.
 */
async function scanAnchor(
  transcriptPath: string,
  taskId: string,
  anchor: MessageRow,
  chunkRows: number,
  maxSpan: number,
  underKeys: string[]
): Promise<AnchorScan> {
  const scan: AnchorScan = {
    exactMatches: 0, weakMatches: 0, exactPositions: [], keysFromFirstMatch: [], fitCount: 0, fitPosition: -1,
    weakIndex: -1, rows: 0, complete: false,
  };
  // #5645 (coordinator, 23/12): the last keys of the rows the store holds
  // UNDER its top are compared with the transcript rows right before each
  // exact match — a ring of that many keys, never the rows.
  const under = underKeys.length;
  const window: string[] = new Array(under);
  let windowAt = 0;
  const stream = await ClaudeStorageDetector.streamSessionChunks(
    transcriptPath,
    { chunkEntries: chunkRows },
    (sequence) => {
      for (const row of mapConversationSliceToRows(taskId, sequence, 0)) {
        const position = scan.rows++;
        const exact = sameMessage(row, anchor);
        if (exact) {
          scan.exactMatches++;
          scan.exactPositions.push(position);
          if (under > 0 && precedesLikeStore(window, windowAt, underKeys)) {
            scan.fitCount++;
            scan.fitPosition = position;
          }
        } else if (sameTsRole(row, anchor)) {
          scan.weakMatches++;
          if (scan.weakIndex < 0) scan.weakIndex = position;
        }
        // From the first copy on, the rows' keys — the proof the n-th copy
        // needs (`boundaryProven`), and no more of them than the tail can hold.
        if (scan.exactMatches > 0 && scan.keysFromFirstMatch.length < maxSpan) {
          scan.keysFromFirstMatch.push(messageKey(row));
        }
        if (under > 0) {
          window[windowAt] = messageKey(row);
          windowAt = (windowAt + 1) % under;
        }
      }
      return true;
    }
  );
  scan.complete = stream.complete;
  return scan;
}

async function readRange(writer: IUnifiedStoreWriter, taskId: string) {
  const [range] = await writer.readMessageRanges([taskId]);
  return range;
}

/**
 * #5266 — `partial` alone does not say whether the run stopped at the
 * `maxRows` bound (a re-run continues) or because the transcript could not be
 * read to its end (the file is the problem). Only the second one carries this.
 */
const READ_FAILED_AFTER_PLAN =
  'the transcript could not be read to its end — the rows past the failure were not planned';

/** Heal one session. Never throws: the outcome is the report. */
export async function healFrozenSession(
  taskId: string,
  transcriptPath: string | null,
  writer: IUnifiedStoreWriter,
  options: Omit<HealOptions, 'writer' | 'taskIds' | 'resolveTranscript'> = {}
): Promise<HealSessionReport> {
  const apply = options.apply === true;
  const maxRows = options.maxRowsPerSession ?? 100_000;
  const chunkRows = Math.max(1, options.chunkRows ?? 500);

  const report: HealSessionReport = {
    taskId,
    status: 'error',
    lagHours: 0,
    rowsBefore: 0,
    rowsPlanned: 0,
    displacedRows: 0,
    spareCopyRows: 0,
  };
  try {
    const range = await readRange(writer, taskId);
    if (!range) return { ...report, status: 'not-in-store', error: 'the store holds no header for this task' };
    report.rowsBefore = range.rows;
    const headerMs = range.header_last_ts ? Date.parse(range.header_last_ts) : NaN;
    const lastMs = range.last_msg_ts ? Date.parse(range.last_msg_ts) : NaN;
    report.lagHours = Number.isFinite(headerMs) && Number.isFinite(lastMs)
      ? Math.max(0, (headerMs - lastMs) / 3_600_000)
      : 0;
    if (!transcriptPath) return { ...report, status: 'no-transcript' };

    // The anchor is the last row the store holds. With no stored row the whole
    // transcript is the missing end.
    const tail = range.rows > 0 ? await writer.readMessageTail(taskId, 256) : [];
    const anchor: MessageRow | null = tail.length > 0 ? tail[tail.length - 1] : null;
    const startSeq = range.max_seq + (range.rows > 0 ? 1 : 0);

    // Pass 1: the anchor's position, proven over the whole transcript before a
    // single row is written (`resolveAnchor`).
    let anchorIndex = -1;
    if (anchor !== null) {
      const underKeys = tail.slice(0, -1).map(messageKey);
      const scan = await scanAnchor(transcriptPath, taskId, anchor, chunkRows, tail.length, underKeys);
      // A file that was not read to its end places no anchor — one rule for
      // every count. Before #5645 two exact copies were the exception: they
      // proved the anchor ambiguous whatever the unread part held. The n-th
      // copy rule took that proof away: the anchor is now a matter of COUNTS
      // (the stored copies against the transcript's matches), and an unread
      // part can always add a match. Nothing is written on a guess. A read that
      // fails before its first row is no exception: zero rows make the anchor
      // look ABSENT, and `no-anchor` exits 0.
      if (!scan.complete) {
        throw new Error('the transcript could not be read to its end — the anchor cannot be proven absent or placed on its n-th copy, nothing was written');
      }
      // #5645 / ms#2249: the transcript carries the top more than once — the
      // STORE says which copy is the anchor. Read here and only here: a unique
      // match costs no round trip, as before.
      const storedCopies = scan.exactMatches > 1
        ? await countStoredCopies(writer, taskId, anchor, range.max_seq)
        : undefined;
      const resolved = resolveAnchor(scan, storedCopies, tail);
      if (resolved.ambiguous) {
        const copies = `the stored top is carried by ${scan.exactMatches} rows of the transcript and the store holds ${storedCopies} cop${storedCopies === 1 ? 'y' : 'ies'} of it`;
        report.error = scan.exactMatches > 1
          ? (storedCopies === 1
            ? singleCopyError(copies, scan.fitCount, underKeys.length)
            : resolved.unproven
              ? `${copies}, but the transcript rows from the first copy to the ${storedCopies}-th cannot be proven to be the rows the store holds under its top — the boundary is not proven, nothing was written`
              : `${copies} — the anchor is not the n-th copy, nothing was written`)
          : `${scan.weakMatches} rows of the transcript share the stored top's ts and role and none its content — the anchor is not unique, nothing was written`;
        return { ...report, status: 'ambiguous-anchor' };
      }
      if (resolved.index < 0) return { ...report, status: 'no-anchor' };
      anchorIndex = resolved.index;
    }

    // Pass 2: write what follows the anchor, in file order, numbered from the
    // stored top.
    const seenBeforeAnchor = anchorIndex + 1;
    let position = 0;
    let nextSeq = startSeq;
    let planned = 0;
    // #5320: transcript rows consumed by the spare-copy matching — a run that
    // leaves a skip for that reason must be told apart from a clean one.
    let spareCopies = 0;
    let buffer: MessageRow[] = [];
    let incomplete = false;
    // The plan's boundaries, for the read-back. Declared wide on purpose: they
    // are assigned inside the stream callback, which the checker does not follow.
    let firstPlanned = null as MessageRow | null;
    let lastPlanned = null as MessageRow | null;
    // Copies are COUNTED, not looked up (review of e75ac25a): a message has no
    // stable identity here, and identical rows are legitimate — one assistant
    // turn yields several rows with the same role, instant and (often empty)
    // content. A stored copy therefore stands for ONE transcript row. The rows
    // up to the anchor are the ones the store holds by construction; only the
    // stored copies beyond their count can stand for a row past the anchor.
    // Testing existence instead skipped every copy as soon as one was stored.
    const copiesUpToAnchor = new Map<string, number>();
    const copiesMatched = new Map<string, number>();

    const flush = async (): Promise<void> => {
      if (buffer.length === 0) return;
      if (apply) await writer.upsertMessages(buffer);
      buffer = [];
    };

    const stream = await ClaudeStorageDetector.streamSessionChunks(transcriptPath, { chunkEntries: chunkRows }, async (sequence) => {
      const rows = mapConversationSliceToRows(taskId, sequence, 0);
      // The rows up to and including the anchor are not candidates.
      const from = Math.max(0, anchorIndex + 1 - position);
      position += rows.length;
      for (let at = 0; at < Math.min(from, rows.length); at++) countUp(copiesUpToAnchor, messageKey(rows[at]));
      // A row the store already holds is not written again. A store written
      // before the fix numbers its rows by timestamp — which is not monotone —
      // so such a row can sit ANY distance below the stored top, past the reach
      // of the tail: the stored copies are counted in the whole task by their
      // instant, among the rows stored BEFORE this run (`range.max_seq`), never
      // among the ones the run itself wrote.
      const candidates = rows.slice(from);
      const storedCopies = new Map<string, number>();
      if (candidates.length > 0 && range.rows > 0) {
        const stored = await writer.readMessagesAt(taskId, candidates.map(row => row.ts), range.max_seq);
        for (const row of stored) countUp(storedCopies, messageKey(row));
      }
      for (let at = from; at < rows.length; at++) {
        const row = rows[at];
        if (planned >= maxRows) {
          incomplete = true;
          return false;
        }
        const key = messageKey(row);
        const spare = (storedCopies.get(key) ?? 0) - (copiesUpToAnchor.get(key) ?? 0) - (copiesMatched.get(key) ?? 0);
        if (spare > 0) {
          countUp(copiesMatched, key);
          spareCopies++;
          continue;
        }
        planned++;
        const plannedRow = { ...row, seq: nextSeq++ };
        if (firstPlanned === null) firstPlanned = plannedRow;
        lastPlanned = plannedRow;
        buffer.push(plannedRow);
        if (buffer.length >= chunkRows) await flush();
      }
      return true;
    });

    await flush();
    report.skippedLines = stream.invalid;
    report.spareCopyRows = spareCopies;
    // A run stopped by `maxRows` is a bound, not a failed read.
    const readFailed = !stream.complete && !incomplete;
    // On a file that was not read to its end, "already complete" is a guess —
    // the missing end may sit in the part that was never read.
    if (planned === 0 && readFailed) {
      throw new Error('the transcript could not be read to its end — no row to write was found in the part that was read, whether the end is missing is unknown, nothing was written');
    }
    if (planned === 0 || firstPlanned === null || lastPlanned === null) {
      return { ...report, status: 'already-complete', rowsAfter: range.rows };
    }

    // Rows the store holds past the anchor's own position were written out of
    // place (a window block, before the fix).
    report.displacedRows = Math.max(0, range.rows - seenBeforeAnchor);
    report.rowsPlanned = planned;
    if (readFailed) report.error = READ_FAILED_AFTER_PLAN;

    if (!apply) {
      // Dry-run: the status describes the PLAN. Nothing was written, so there is
      // nothing to measure.
      report.status = incomplete || !stream.complete ? 'partial' : 'healed';
      return report;
    }

    // Apply: `upsertMessages` is best-effort — it resolves with an outcome
    // (`ok:false` on failure, #5616) instead of throwing, and the heal ignores
    // the outcome. The status is therefore decided from the store itself —
    // from the PLANNED rows: what the store holds in the seq range the plan
    // occupies.
    //
    // The task's row count cannot answer that. Another writer appending its
    // own rows between the two reads grows the count by as much as the plan,
    // and a write that landed nothing passes for a heal. The range the plan
    // occupies answers it exactly: the heal writes at absolute positions, so
    // the planned rows are there or they are not. The two boundaries are
    // compared to the plan's own — rows that merely SIT at the planned seqs (a
    // writer that took them first) are not the plan's rows.
    const firstSeq = firstPlanned.seq;
    const lastSeq = lastPlanned.seq;
    const landed = await writer.readMessageSeqRange(taskId, firstSeq, lastSeq);
    const after = await readRange(writer, taskId);
    const rowsAfter = after?.rows ?? range.rows;
    report.rowsAfter = rowsAfter;
    const headIsPlanned = landed.first !== null && sameStoredRow(landed.first, firstPlanned);
    const tailIsPlanned = landed.rows === planned && landed.last !== null && sameStoredRow(landed.last, lastPlanned);
    // A range that opens on another writer's row is not the plan's, however
    // many rows sit in it.
    report.rowsLanded = headIsPlanned ? landed.rows : 0;
    if (landed.rows < planned || !headIsPlanned || !tailIsPlanned) {
      // The store did not take the plan: the write failed (whole or in part).
      // The end of the session is still frozen — or frozen a bit further.
      report.status = 'write-failed';
      report.error = landed.rows === 0
        ? `the store holds ${rowsAfter} rows${rowsAfter === range.rows ? `, unchanged from the ${range.rows} it held` : ` (it held ${range.rows})`} — none of the ${planned} planned rows reached it`
        : !headIsPlanned
          ? `${landed.rows} rows sit at the planned seqs ${firstSeq}..${lastSeq} but they are not the planned rows — the plan did not reach the store`
          : landed.rows < planned
            ? `the store holds ${rowsAfter} rows — only ${landed.rows} of the ${planned} planned rows reached it`
            : `the planned seqs ${firstSeq}..${lastSeq} are full but their last row is not the planned one — the plan did not reach the store whole`;
      return report;
    }
    report.status = incomplete || !stream.complete ? 'partial' : 'healed';
    // rx#6061 — the rows landed; the header must announce them. Unconditional:
    // the range read before the write predates the rows just added.
    await writer.raiseHeaderMessageCount(taskId);
    return report;
  } catch (err) {
    report.error = err instanceof Error ? err.message : String(err);
    return report;
  }
}

/** Heal a batch of sessions, most frozen first, bounded by `limit`. */
export async function healFrozenSessions(options: HealOptions): Promise<{ reports: HealSessionReport[]; totals: HealTotals }> {
  const apply = options.apply === true;
  const minLagHours = options.minLagHours ?? 24;
  const reports: HealSessionReport[] = [];
  const totals: HealTotals = {
    scanned: 0,
    processed: 0,
    byStatus: {
      healed: 0, partial: 0, 'not-frozen': 0, 'no-transcript': 0, 'not-in-store': 0,
      'no-anchor': 0, 'already-complete': 0, 'ambiguous-anchor': 0, 'write-failed': 0, error: 0,
    },
    rowsPlanned: 0,
    rowsWritten: 0,
    epochArtifacts: 0,
    slicesSplit: 0,
    notReached: 0,
    notHealed: 0,
    stoppedByDeadline: false,
    headersUnderAnnounced: [],
    headersRaised: 0,
  };

  // #5320 — the outer bound, read when a slice is entered — a top-level one or
  // either half of a cut — and before each healed session. Read only in the
  // loop over the slices, it would let a whole cut tree run past it: the hours
  // of `57014` cuts #5320 names (review of ms#2189).
  const startedAt = Date.now();
  const outOfTime = (): boolean =>
    options.maxDurationMs !== undefined && Date.now() - startedAt >= options.maxDurationMs;
  // The tasks the bound abandoned INSIDE an entered slice — the loop over the
  // slices counts that slice as reached.
  let abandonedInCuts = 0;

  // A progress line must not decide the run's fate (review of ms#2189): a sink
  // that throws is left for stderr, once, and the measure goes on.
  let cutSink = options.onMeasureCut;
  const reportCut = (line: string): void => {
    if (cutSink) {
      try {
        cutSink(line);
        return;
      } catch (err) {
        cutSink = undefined;
        process.stderr.write(`[heal] measure cut: onMeasureCut threw (${err instanceof Error ? err.message : String(err)}) — the cut lines go to stderr from here\n`);
      }
    }
    process.stderr.write(`${line}\n`);
  };

  // A task the run leaves out, reported with its reason (`explainSkipped`).
  const skip = (taskId: string, status: 'not-frozen' | 'not-in-store', lagHours: number, error: string): void => {
    if (!options.explainSkipped) return;
    const report: HealSessionReport = { taskId, status, lagHours, rowsBefore: 0, rowsPlanned: 0, displacedRows: 0, spareCopyRows: 0, error };
    reports.push(report);
    totals.byStatus[status]++;
    options.onReport?.(report);
  };

  // Measure every candidate in bounded round trips, then keep the frozen ones.
  const measured: Array<{ taskId: string; lagHours: number }> = [];
  const unique = [...new Set(options.taskIds)];

  const reportUnmeasured = (slice: string[], err: unknown): void => {
    totals.scanned += slice.length;
    for (const taskId of slice) {
      const report: HealSessionReport = { taskId, status: 'error', lagHours: 0, rowsBefore: 0, rowsPlanned: 0, displacedRows: 0, spareCopyRows: 0, error: err instanceof Error ? err.message : String(err) };
      reports.push(report);
      totals.byStatus.error++;
      options.onReport?.(report);
    }
  };

  /**
   * #5302 — measure one slice.
   *
   * The query behind `readMessageRanges` aggregates every stored row of every
   * session asked for, under the pool's `statement_timeout`. A few long
   * sessions carry a slice of 200 past the bound: measured on ai-01 (11/12)
   * with the seat's 15 s, two slices over the bound, 400 sessions reported
   * `error`, 19 frozen ends among them.
   *
   * So a statement timeout cuts the slice in two, and each half is measured
   * again — down to a single session, which is `error` alone if it still times
   * out. The halves run one after the other, never together: the store is at
   * its bound already. Any other failure is not the slice's doing (the store
   * did not answer): every session of the slice is reported `error`, in that
   * one round trip.
   *
   * `57014` is also what PostgreSQL raises when an OPERATOR cancels the query
   * (`pg_cancel_backend`): the cut then halves a slice that was never too
   * heavy, which costs a few round trips and nothing more — the measure is
   * read-only. The error is therefore read for its code, never for its cause.
   *
   * #5320 — every cut writes one progress line (depth, size, first task) on
   * `onMeasureCut`, default stderr: successive cuts can keep the measure busy
   * for hours, and an operator must be able to tell that run from a stuck one.
   * The bound is read on every entry (review of ms#2189) — so before either
   * half of a cut, since each half is measured by entering here: the tasks it
   * abandons are `notReached`, not `error` — the store was never asked about
   * them.
   */
  const measureSlice = async (slice: string[], depth = 0): Promise<void> => {
    if (outOfTime()) {
      abandonedInCuts += slice.length;
      return;
    }
    let ranges: UnifiedStoreMessageRange[];
    try {
      ranges = await options.writer.readMessageRanges(slice);
    } catch (err) {
      if (slice.length > 1 && isStatementTimeout(err)) {
        totals.slicesSplit++;
        const half = Math.floor(slice.length / 2);
        reportCut(`[heal] measure cut: depth=${depth + 1} slice=${slice.length} first=${slice[0]}`);
        await measureSlice(slice.slice(0, half), depth + 1);
        await measureSlice(slice.slice(half), depth + 1);
        return;
      }
      reportUnmeasured(slice, err);
      return;
    }
    const answered = new Set<string>();
    for (const range of ranges) {
      totals.scanned++;
      answered.add(range.task_id);
      // rx#6061 — the header announces fewer messages than the store holds: a
      // skeleton read through a window wrote its own count (#4352 g9). Whatever
      // the frozen state: the range is in hand, so the measure costs nothing;
      // the raise is a write, it waits for `apply`.
      const storedCount = range.rows > 0 ? range.max_seq + 1 : 0;
      // A header without a count announces nothing; it is under-announced when
      // the store holds rows it could announce.
      const underAnnounced = range.header_msg_count === null
        ? range.rows > 0
        : storedCount > range.header_msg_count;
      if (underAnnounced) {
        totals.headersUnderAnnounced.push({ taskId: range.task_id, announced: range.header_msg_count, stored: storedCount });
        if (apply && (await options.writer.raiseHeaderMessageCount(range.task_id)) !== null) totals.headersRaised++;
      }
      const lag = range.header_last_ts && range.last_msg_ts
        ? (Date.parse(range.header_last_ts) - Date.parse(range.last_msg_ts)) / 3_600_000
        : NaN;
      if (!Number.isFinite(lag)) {
        skip(range.task_id, 'not-frozen', 0, 'the store holds no message or no header timestamp for this task — no lag to measure');
      } else if (lag > EPOCH_ARTIFACT_HOURS) {
        totals.epochArtifacts++;
        skip(range.task_id, 'not-frozen', lag, `a lag of ${Math.round(lag / 24)} days is an epoch artefact (a timestamp read in the wrong unit), not a frozen end`);
      } else if (options.explicitTasks === true || lag >= minLagHours) {
        measured.push({ taskId: range.task_id, lagHours: lag });
      } else {
        skip(range.task_id, 'not-frozen', Math.max(0, lag), `${Math.max(0, lag).toFixed(1)} h behind its header, under the ${minLagHours} h floor`);
      }
    }
    totals.scanned += Math.max(0, slice.length - ranges.length);
    for (const taskId of slice) {
      if (!answered.has(taskId)) skip(taskId, 'not-in-store', 0, 'the store holds no header for this task');
    }
  };
  let reached = 0;
  for (let i = 0; i < unique.length; i += 200) {
    if (outOfTime()) break;
    await measureSlice(unique.slice(i, i + 200));
    reached = Math.min(unique.length, i + 200);
  }
  // #5320: what the bound kept the store from being asked about — unknown, not
  // "not frozen". The top-level slices never entered, plus the tasks the bound
  // abandoned inside an entered one.
  totals.notReached = unique.length - reached + abandonedInCuts;
  measured.sort((a, b) => b.lagHours - a.lagHours);

  const selected = options.limit !== undefined ? measured.slice(0, Math.max(0, options.limit)) : measured;
  for (const { taskId } of selected) {
    if (outOfTime()) break;
    const report = await healFrozenSession(taskId, options.resolveTranscript(taskId), options.writer, {
      apply, minLagHours, maxRowsPerSession: options.maxRowsPerSession, chunkRows: options.chunkRows,
    });
    reports.push(report);
    totals.processed++;
    totals.byStatus[report.status]++;
    totals.rowsPlanned += report.rowsPlanned;
    // What the store actually took — the PLANNED rows it holds after the run,
    // measured in the seq range the plan occupies. Not the task's growth:
    // another writer's rows are not the heal's. A run that landed only part of
    // its plan (`write-failed`) did write something, and saying 0 would hide it.
    totals.rowsWritten += report.rowsLanded ?? 0;
    options.onReport?.(report);
  }
  // #5320: the sessions measured frozen and selected that the bound kept from
  // being healed. 0 unless the loop above stopped.
  totals.notHealed = selected.length - totals.processed;
  // The bound can run out during the LAST slice or the LAST session: no `break`
  // fires then, and a run that crossed its bound must not read as a finished
  // one (review of ms#2189). `notReached` and `notHealed` come from the bound
  // alone — they keep the flag true should the clock step backwards between a
  // break and here.
  if (outOfTime() || totals.notReached > 0 || totals.notHealed > 0) totals.stoppedByDeadline = true;
  return { reports, totals };
}

// ─── #5303/#5355 — filling an INNER hole or a missing HEAD ─────────

export interface FillGapsOptions {
  writer: IUnifiedStoreWriter;
  /** taskId's transcript on this seat; null when the seat holds none. */
  transcriptPath: string | null;
  /** false (default): plan and report, write nothing. */
  apply?: boolean;
  /** Max rows one hole may span; a larger hole is refused. Default 100 000. */
  maxRows?: number;
  /** Rows per INSERT. Default 500. */
  chunkRows?: number;
}

export type FillGapsStatus =
  /** Every requested hole is fillable (dry-run), or was filled (apply). */
  | 'filled'
  /** The task has no inner hole and no missing head — nothing to do. */
  | 'no-gaps'
  /** The store holds no header for the task. */
  | 'not-in-store'
  /** This seat holds no transcript for the task. */
  | 'no-transcript'
  /** At least one hole was not filled — its entry carries the reason. */
  | 'partial'
  | 'error';

export type FillGapOutcome =
  /** Dry-run: the hole's span is proven and the N rows are the plan. */
  | 'planned'
  /** Apply: the N rows sit at the hole's seqs after the write, read back. */
  | 'filled'
  /** The stored neighbours do not sit N+1 rows apart in the transcript. */
  | 'gap-unaligned'
  /** The stored neighbours sit N+1 rows apart in MORE THAN ONE place. */
  | 'ambiguous-gap'
  /**
   * A neighbour of the hole has no stored row beyond it (store edge, or
   * another hole right there): the place cannot be checked past the pair.
   */
  | 'context-unproven'
  /** The hole spans more rows than `maxRows`; nothing is read into memory. */
  | 'gap-too-large'
  /** Apply: the store does not hold the planned rows at the hole's seqs. */
  | 'write-failed'
  /** The transcript was not read to its end — the span count is not proven. */
  | 'unproven';

export interface FillGapEntry {
  from: number;
  to: number;
  status: FillGapOutcome;
  /** The rows the plan holds — 0 unless the span was proven. */
  rowsPlanned: number;
  /** Apply only: the planned rows the store holds in the hole after the write. */
  rowsLanded?: number;
  error?: string;
}

export interface FillGapsReport {
  taskId: string;
  status: FillGapsStatus;
  /**
   * One entry per hole `readMessageSeqGaps` reported — plus the missing HEAD
   * when the store's lowest seq is above 0 (#5355) — in seq order.
   */
  gaps: FillGapEntry[];
  rowsPlanned: number;
  /** Apply only: the planned rows the store holds in the holes after the run. */
  rowsLanded: number;
  /** Lines of the transcript the reader set aside (`streamSessionChunks().invalid`). */
  skippedLines?: number;
  error?: string;
}

/**
 * #5303 (review of ms#2150) — stored rows checked on each side of a hole beyond
 * its two neighbours. The proof of the place is that each neighbour occurs once
 * in the transcript; this check adds that the surroundings agree.
 */
const CONTEXT_ROWS = 2;

/**
 * One hole under proof: the stored rows on both sides, how many places of the
 * transcript carry them `n+1` rows apart, and the N rows between the first such
 * place — kept only once the stored rows around the pair match the transcript
 * around that place, and dropped if a second place appears.
 */
interface GapCandidate {
  gap: MessageSeqGap;
  n: number;
  left: MessageRow;
  right: MessageRow;
  /** Stored rows before `left`, nearest first (seq from-2, from-3, ...). */
  leftContext: MessageRow[];
  /** Stored rows after `right`, nearest first (seq to+2, to+3, ...). */
  rightContext: MessageRow[];
  entry: FillGapEntry;
  /** Transcript rows identical to `left` / to `right`; the proof needs exactly one each. */
  leftCopies: number;
  rightCopies: number;
  /** Places where `left` and `right` sit n+1 rows apart, context aside. */
  pairs: number;
  /** Position of `right` for the single pair, until its context is read. */
  pendingAt: number | null;
  plan: MessageRow[] | null;
}

/**
 * #5355 — the missing HEAD: every seq under the store's lowest one, `0..n-1`.
 * Unlike an inner hole it has ONE stored edge, above it (the row at seq `n`).
 * The proof is positional: that row must be the transcript's entry at index
 * `n`, with the stored rows above it matching the transcript there too.
 */
interface HeadCandidate {
  /** Rows missing: the seqs `0..n-1`. */
  n: number;
  /** The stored row at seq `n`, the head's only edge. */
  edge: MessageRow;
  /** Stored rows above the edge, nearest first (seq n+1, n+2, ...). */
  edgeContext: MessageRow[];
  entry: FillGapEntry;
  /** Transcript rows identical to `edge`; the proof needs exactly one. */
  edgeCopies: number;
  /** Position of the last row identical to `edge`, when one was seen. */
  at: number | null;
  plan: MessageRow[] | null;
}

/**
 * The stored rows next to `seq`, walking by `step` (-1 before, +1 after), up to
 * `CONTEXT_ROWS` of them; stops at the store's edge or at a missing seq.
 */
async function readContext(
  writer: IUnifiedStoreWriter,
  taskId: string,
  seq: number,
  step: -1 | 1,
  maxSeq: number
): Promise<MessageRow[]> {
  const rows: MessageRow[] = [];
  for (let at = seq + step; rows.length < CONTEXT_ROWS && at >= 0 && at <= maxSeq; at += step) {
    const row = (await writer.readMessageSeqRange(taskId, at, at)).first;
    if (row === null) break;
    rows.push(row);
  }
  return rows;
}

/**
 * #5303 — the last `capacity` rows of the transcript by absolute position. The
 * alignment check looks `n+1` rows back from the current one; a ring keeps that
 * reach at O(1) per row and a fixed size, where `Array.shift` would move the
 * whole buffer once per row (millions of rows in a long session).
 */
class RowRing {
  private readonly slots: (MessageRow | null)[];

  constructor(capacity: number) {
    this.slots = new Array<MessageRow | null>(Math.max(1, capacity)).fill(null);
  }

  push(position: number, row: MessageRow): void {
    this.slots[position % this.slots.length] = row;
  }

  at(position: number): MessageRow | null {
    if (position < 0) return null;
    return this.slots[position % this.slots.length];
  }

  /** The rows at positions `from..to` inclusive, in order — a copy. */
  range(from: number, to: number): MessageRow[] {
    const rows: MessageRow[] = [];
    for (let position = from; position <= to; position++) {
      const row = this.at(position);
      if (row !== null) rows.push(row);
    }
    return rows;
  }
}

/**
 * #5303 — fill the INNER holes of one task's message rows, and #5355 the
 * missing HEAD under the store's lowest seq.
 *
 * A hole `from..to` holds `N` seqs between the stored rows `L` (seq `from-1`)
 * and `R` (seq `to+1`). The fill walks the transcript ONCE. The store has no
 * UPDATE and no DELETE, so a wrong row stays at a wrong seq forever, and a run
 * cannot take it back: anything short of a proof writes nothing.
 *
 * The proof is that `L` and `R` each occur EXACTLY ONCE in the transcript and
 * sit `N+1` rows apart. Then the N rows between are the hole's rows: a single
 * `L` and a single `R` admit one pair only, at their true distance, and when the
 * original plan skipped `k >= 1` rows inside the span that distance is N+1+k, so
 * there is no pair at all. A neighbour absent from the transcript is
 * `gap-unaligned`; a neighbour that repeats is `ambiguous-gap` (review of
 * ms#2150: with twins at the same instant, one place — even one whose
 * surroundings match — can be a false one).
 *
 * The rows AROUND the pair are checked as well: up to `CONTEXT_ROWS` stored rows
 * before `L` and after `R` must equal the transcript rows at the same distance
 * from that place, or the hole is `gap-unaligned`. A hole whose neighbour has no
 * stored row beyond it (store edge, or another hole right there) cannot be
 * checked that way: `context-unproven`, nothing written. This refuses a true
 * place whose surroundings the original plan shifted; it is the conservative
 * side.
 *
 * A missing HEAD (`min_seq > 0`, #5355) has only ONE edge, above it: it is
 * filled when the stored row at `min_seq` occurs EXACTLY ONCE in the transcript,
 * at position `min_seq`, and the stored rows above it match the transcript at
 * the same positions. The rows under it are then the transcript's first
 * `min_seq` rows. An edge at another position, repeated, or contradicted by its
 * surroundings writes nothing: a head is proven by position, not by a pair.
 *
 * The transcript must be read to its END before anything is written: the count
 * of places is what the decision rests on, and a partial read proves nothing
 * about the part it never saw. Bounded by `maxRows` per hole; `apply` false by
 * default. Never throws: the outcome is the report.
 */
export async function fillSeqGaps(
  taskId: string,
  options: FillGapsOptions
): Promise<FillGapsReport> {
  const apply = options.apply === true;
  const maxRows = options.maxRows ?? 100_000;
  const chunkRows = Math.max(1, options.chunkRows ?? 500);

  const report: FillGapsReport = { taskId, status: 'error', gaps: [], rowsPlanned: 0, rowsLanded: 0 };

  /** #5303/#5355 — write one proven plan at its own seqs, then read it back. */
  const commitPlan = async (entry: FillGapEntry, from: number, plan: MessageRow[], n: number): Promise<void> => {
    for (let at = 0; at < plan.length; at += chunkRows) {
      // #5322: the writer holds any row a batch places inside an inner hole.
      // This one is the exception it waits for: the rows are placed by the
      // proof just made, so the fill is declared.
      await options.writer.upsertMessages(plan.slice(at, at + chunkRows), { provenGapFill: true });
    }
    // `upsertMessages` is best-effort (it resolves with an outcome, #5616, never
    // throws); the store is the witness. The range's own answer is exact: the planned rows are there or
    // they are not, and the boundaries tell them from rows that merely occupy
    // the same seqs.
    const last = from + n - 1;
    const landed = await options.writer.readMessageSeqRange(taskId, from, last);
    const headIsPlanned = landed.first !== null && sameStoredRow(landed.first, plan[0]);
    const tailIsPlanned = landed.last !== null && sameStoredRow(landed.last, plan[n - 1]);
    // A range that opens on another writer's row is not the plan's.
    entry.rowsLanded = headIsPlanned ? landed.rows : 0;
    report.rowsLanded += entry.rowsLanded;
    if (landed.rows !== n || !headIsPlanned || !tailIsPlanned) {
      entry.status = 'write-failed';
      entry.error = landed.rows === 0
        ? `none of the ${n} planned rows reached the store at seqs ${from}..${last}`
        : !headIsPlanned
          ? `${landed.rows} rows sit at seqs ${from}..${last} but they are not the planned rows — the plan did not reach the store`
          : landed.rows < n
            ? `only ${landed.rows} of the ${n} planned rows reached the store at seqs ${from}..${last}`
            : `the planned seqs ${from}..${last} are full but their last row is not the planned one — the plan did not reach the store whole`;
      return;
    }
    entry.status = 'filled';
  };

  try {
    const range = await readRange(options.writer, taskId);
    if (!range) return { ...report, status: 'not-in-store', error: 'the store holds no header for this task' };
    if (!options.transcriptPath) return { ...report, status: 'no-transcript' };

    const gaps = await options.writer.readMessageSeqGaps(taskId);
    // #5355 — the missing HEAD: the store's lowest seq above 0 means every seq
    // under it is unwritten. `readMessageSeqGaps` only sees between two stored
    // rows, so the head is built here, first in seq order.
    const headMissing = range.min_seq > 0;
    if (gaps.length === 0 && !headMissing) return { ...report, status: 'no-gaps' };

    let head: HeadCandidate | null = null;
    if (headMissing) {
      const n = range.min_seq;
      const entry: FillGapEntry = { from: 0, to: n - 1, status: 'gap-unaligned', rowsPlanned: 0 };
      report.gaps.push(entry);
      if (n > maxRows) {
        entry.status = 'gap-too-large';
        entry.error = `the missing head holds ${n} rows, over the ${maxRows} bound — nothing was written`;
      } else {
        const edge = (await options.writer.readMessageSeqRange(taskId, n, n)).first;
        if (edge === null) {
          throw new Error(
            `the store reports its lowest seq at ${n} but holds no row there — the range is not a snapshot of this task, nothing was written`
          );
        }
        // Only the rows ABOVE the edge exist: the head's place is proven by
        // the edge's own position, checked against what the store holds above.
        const edgeContext = await readContext(options.writer, taskId, n, 1, range.max_seq);
        if (edgeContext.length === 0) {
          entry.status = 'context-unproven';
          entry.error = `the store holds no row at seq ${n + 1} above the missing head 0..${n - 1} (store edge or another hole) — the edge cannot be checked beyond itself, nothing was written`;
        } else {
          head = { n, edge, edgeContext, entry, edgeCopies: 0, at: null, plan: null };
        }
      }
    }

    // The two neighbours of a hole are what the alignment is anchored on. One
    // bounded read per side, per hole: the reader answers with the row alone.
    const candidates: GapCandidate[] = [];
    for (const gap of gaps) {
      const n = gap.to - gap.from + 1;
      const entry: FillGapEntry = { from: gap.from, to: gap.to, status: 'gap-unaligned', rowsPlanned: 0 };
      report.gaps.push(entry);
      if (n > maxRows) {
        // The bound is checked before any row is held in memory.
        entry.status = 'gap-too-large';
        entry.error = `the hole holds ${n} rows, over the ${maxRows} bound — nothing was written`;
        continue;
      }
      const left = (await options.writer.readMessageSeqRange(taskId, gap.from - 1, gap.from - 1)).first;
      const right = (await options.writer.readMessageSeqRange(taskId, gap.to + 1, gap.to + 1)).first;
      if (left === null || right === null) {
        throw new Error(
          `the store holds no row at seq ${left === null ? gap.from - 1 : gap.to + 1} beside the hole ${gap.from}..${gap.to} — the hole list is not a snapshot of this task, nothing was written`
        );
      }
      // The stored rows around the pair: what tells the true place from a twin
      // of a neighbour standing where a skipped row shifted the span.
      const leftContext = await readContext(options.writer, taskId, gap.from - 1, -1, range.max_seq);
      const rightContext = await readContext(options.writer, taskId, gap.to + 1, 1, range.max_seq);
      if (leftContext.length === 0 || rightContext.length === 0) {
        const side = leftContext.length === 0 ? gap.from - 2 : gap.to + 2;
        entry.status = 'context-unproven';
        entry.error = `the store holds no row at seq ${side} beside the neighbours of the hole ${gap.from}..${gap.to} (store edge or another hole) — the place cannot be checked beyond the two neighbours, nothing was written`;
        continue;
      }
      candidates.push({
        gap, n, left, right, leftContext, rightContext, entry,
        leftCopies: 0, rightCopies: 0, pairs: 0, pendingAt: null, plan: null,
      });
    }

    if (candidates.length > 0 || head !== null) {
      // ONE walk for all holes: their proofs share the same transcript, and a
      // walk costs the whole session. The ring reaches back from the last right
      // context row to the farthest left one: n + 2 + both contexts. The head
      // starts at position 0: its reach is its n rows plus its edge context.
      const ring = new RowRing(Math.max(
        1,
        ...candidates.map(candidate =>
          candidate.n + 2 + candidate.leftContext.length + candidate.rightContext.length),
        head === null ? 0 : head.n + head.edgeContext.length + 2
      ));
      let position = 0;
      const stream = await ClaudeStorageDetector.streamSessionChunks(
        options.transcriptPath,
        { chunkEntries: chunkRows },
        (sequence) => {
          for (const row of mapConversationSliceToRows(taskId, sequence, 0)) {
            ring.push(position, row);
            for (const candidate of candidates) {
              if (sameMessage(row, candidate.left)) candidate.leftCopies++;
              if (sameMessage(row, candidate.right)) candidate.rightCopies++;
              // A pair is the stored neighbours N+1 rows apart: `L` at
              // p-(N+1), `R` at p, and exactly N rows strictly between.
              const leftAt = position - (candidate.n + 1);
              const leftRow = leftAt >= 0 ? ring.at(leftAt) : null;
              if (leftRow !== null && sameMessage(leftRow, candidate.left) && sameMessage(row, candidate.right)) {
                candidate.pairs++;
                // Only a SINGLE pair can become the plan; a second one drops it.
                candidate.pendingAt = candidate.pairs === 1 ? position : null;
                candidate.plan = null;
              }
              // The single pair's context is complete once its last right
              // context row is read: compare both sides, then take the N rows.
              const at = candidate.pendingAt;
              if (at !== null && position === at + candidate.rightContext.length) {
                const rightMatches = candidate.rightContext.every((stored, i) => {
                  const seen = ring.at(at + 1 + i);
                  return seen !== null && sameMessage(seen, stored);
                });
                const leftMatches = candidate.leftContext.every((stored, i) => {
                  const seen = ring.at(at - (candidate.n + 1) - 1 - i);
                  return seen !== null && sameMessage(seen, stored);
                });
                candidate.plan = rightMatches && leftMatches ? ring.range(at - candidate.n, at - 1) : null;
                candidate.pendingAt = null;
              }
            }
            if (head !== null) {
              if (sameMessage(row, head.edge)) {
                head.edgeCopies++;
                head.at = position;
              }
              // The proof is positional: the stored edge must BE the
              // transcript's entry at its own seq, and the stored rows above it
              // must match the transcript there too. A copy elsewhere is
              // counted and rejects the head as ambiguous. The plan is built
              // wherever the edge's context closes; whether that place is the
              // head's own is the verdict below.
              const at = head.at;
              if (at !== null && position === at + head.edgeContext.length) {
                const aboveMatches = head.edgeContext.every((stored, i) => {
                  const seen = ring.at(at + 1 + i);
                  return seen !== null && sameMessage(seen, stored);
                });
                const rows = ring.range(0, head.n - 1);
                head.plan = aboveMatches && rows.length === head.n ? rows : null;
              }
            }
            position++;
          }
          return true;
        }
      );
      report.skippedLines = stream.invalid;

      if (!stream.complete) {
        // The unread part may hold another copy of the pair: nothing is written
        // on a count the run did not finish.
        for (const candidate of candidates) {
          candidate.entry.status = 'unproven';
          candidate.entry.error = 'the transcript could not be read to its end — the span count is not proven, nothing was written';
        }
        if (head !== null) {
          head.entry.status = 'unproven';
          head.entry.error = 'the transcript could not be read to its end — the head\'s place is not proven, nothing was written';
        }
        report.error = 'the transcript could not be read to its end — the span count is not proven, nothing was written';
        return { ...report, status: 'error' };
      }

      for (const candidate of candidates) {
        const { gap, n, entry } = candidate;
        // Each neighbour must be ONE row of the transcript. With exactly one of
        // each there is at most one pair, so no further uniqueness test exists.
        const counted = [
          { seq: gap.from - 1, copies: candidate.leftCopies },
          { seq: gap.to + 1, copies: candidate.rightCopies },
        ];
        const absent = counted.find(side => side.copies === 0);
        if (absent) {
          entry.status = 'gap-unaligned';
          entry.error = `the row stored at seq ${absent.seq} is not in the transcript — the hole cannot be placed, nothing was written`;
          continue;
        }
        const repeated = counted.find(side => side.copies > 1);
        if (repeated) {
          entry.status = 'ambiguous-gap';
          entry.error = `the row stored at seq ${repeated.seq} occurs ${repeated.copies} times in the transcript — a single place cannot be proven, nothing was written`;
          continue;
        }
        if (candidate.pairs === 0) {
          entry.status = 'gap-unaligned';
          entry.error = `no place of the transcript holds the rows stored at seq ${gap.from - 1} and seq ${gap.to + 1} exactly ${n} rows apart — the hole cannot be placed, nothing was written`;
          continue;
        }
        if (candidate.plan === null) {
          // The one place is contradicted by its surroundings (or the
          // transcript ended before them): the store's numbering next to the
          // neighbours does not follow the transcript there.
          const before = gap.from - 1 - candidate.leftContext.length;
          const after = gap.to + 1 + candidate.rightContext.length;
          entry.status = 'gap-unaligned';
          entry.error = `the rows stored at seq ${gap.from - 1} and seq ${gap.to + 1} sit ${n} rows apart in one place of the transcript, but the stored rows around them (seqs ${before}..${gap.from - 2} and ${gap.to + 2}..${after}) do not match the rows around that place — the place is not proven, nothing was written`;
          continue;
        }

        // Exactly one alignment: the N rows between are the plan, at the hole's
        // own seqs, in file order.
        const plan = candidate.plan.map((row, offset) => ({ ...row, seq: gap.from + offset }));
        entry.rowsPlanned = plan.length;
        report.rowsPlanned += plan.length;
        if (!apply) {
          entry.status = 'planned';
          continue;
        }

        await commitPlan(entry, gap.from, plan, n);
      }

      if (head !== null) {
        const { entry, n } = head;
        if (head.edgeCopies === 0) {
          entry.status = 'gap-unaligned';
          entry.error = `the row stored at seq ${n} is not in the transcript — the missing head cannot be placed, nothing was written`;
        } else if (head.edgeCopies > 1) {
          entry.status = 'ambiguous-gap';
          entry.error = `the row stored at seq ${n} occurs ${head.edgeCopies} times in the transcript — the head's place cannot be proven, nothing was written`;
        } else if (head.at !== n) {
          entry.status = 'gap-unaligned';
          entry.error = `the row stored at seq ${n} is the transcript's entry ${head.at}, not its entry ${n} — the rows above it are not the head the store lacks, nothing was written`;
        } else if (head.plan === null) {
          entry.status = 'gap-unaligned';
          entry.error = `the row stored at seq ${n} sits at the transcript's entry ${n}, but the stored rows above it (seqs ${n + 1}..${n + head.edgeContext.length}) do not match the transcript there — the edge is not proven in place, nothing was written`;
        } else {
          // The transcript rows carry the CHUNK's own numbering: renumber them
          // to the head's seqs, as the inner-hole path does.
          const plan = head.plan.map((row, offset) => ({ ...row, seq: offset }));
          entry.rowsPlanned = plan.length;
          report.rowsPlanned += plan.length;
          if (!apply) {
            entry.status = 'planned';
          } else {
            await commitPlan(entry, 0, plan, head.n);
          }
        }
      }
    }

    // The status describes the run's outcome over EVERY hole; in a dry-run it
    // describes the plan, as `healFrozenSession` does.
    const wanted = apply ? 'filled' : 'planned';
    return { ...report, status: report.gaps.every(entry => entry.status === wanted) ? 'filled' : 'partial' };
  } catch (err) {
    // A throw means nothing was concluded about any hole; the default entry
    // statuses would read as verdicts, so the list is dropped.
    report.gaps = [];
    report.rowsPlanned = 0;
    report.rowsLanded = 0;
    report.status = 'error';
    report.error = err instanceof Error ? err.message : String(err);
    return report;
  }
}
