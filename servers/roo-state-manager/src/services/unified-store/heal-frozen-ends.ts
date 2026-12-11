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
 * The anchor must be UNIQUE in the transcript, and that is proven over the WHOLE
 * stream before anything is written: the transcript is walked twice — once to
 * count the rows that carry the stored top's identity, once to write what
 * follows it. An ambiguous anchor writes nothing (`ambiguous-anchor`): a wrong
 * anchor would number the rows that follow an EARLIER copy of the stored top,
 * and the rows the store already holds (past its 256-row tail) would be written
 * a second time, at new seqs, forever.
 *
 * Bounded on purpose: `limit` sessions per run, `maxRowsPerSession` rows per
 * session. Re-running continues from the new stored top.
 */

import { createHash } from 'crypto';
import type { MessageRow } from './types.js';
import type { IUnifiedStoreWriter, UnifiedStoreMessageRange } from './UnifiedStoreWriter.js';
import { mapConversationSliceToRows } from './dual-write.js';
import { ClaudeStorageDetector } from '../../utils/claude-storage-detector.js';

export type HealStatus =
  | 'healed'
  | 'partial'
  /**
   * The store's lag for this task is under the floor (`minLagHours`), or is an
   * epoch artefact (more than 3 650 days — a timestamp read in the wrong unit).
   * Reported only for the tasks a run was asked for by name (`explainSkipped`).
   */
  | 'not-frozen'
  /** This seat holds no transcript for the task. */
  | 'no-transcript'
  /** #5266: the store holds no header for the task — nothing to anchor on. */
  | 'not-in-store'
  | 'no-anchor'
  | 'already-complete'
  /**
   * #5266: the stored top is carried by more than one row of the transcript —
   * the anchor is not unique, so the boundary is unknown. Nothing was written.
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
  /** Position of the first exact match in the transcript's row order (-1: none). */
  exactIndex: number;
  /** Position of the first weak match in the transcript's row order (-1: none). */
  weakIndex: number;
  /** Rows the transcript yielded. */
  rows: number;
  /** The transcript was read to its end. */
  complete: boolean;
}

/**
 * #5266 — the anchor must be UNIQUE in the transcript.
 *
 * The store has no UPDATE and no DELETE on `messages`: a row written at the
 * wrong position stays there forever. The transcript, on the other hand, can
 * carry the stored top's identity MORE THAN ONCE (a compaction replays an
 * entry, an empty content makes many rows look alike). Anchoring on the first
 * copy would number the rows that follow it from the stored top — writing the
 * rows the store already holds (past its 256-row tail) a second time, at new
 * seqs. Anchoring on the last copy would skip the rows in between.
 *
 * The same discipline as the writer's `appendAnchoredRows`: the exact identity
 * must be unique; when it is absent, the weaker one (ts and role alone — a row
 * written before the content was cut the way it is today keeps its ts and role)
 * must be unique too. An ambiguous match is NOT resolved by falling through to
 * the weaker identity: that weaker identity would pick a different boundary.
 */
function resolveAnchor(scan: AnchorScan): { index: number; ambiguous: boolean } {
  if (scan.exactMatches > 1) return { index: -1, ambiguous: true };
  if (scan.exactMatches === 1) return { index: scan.exactIndex, ambiguous: false };
  if (scan.weakMatches > 1) return { index: -1, ambiguous: true };
  if (scan.weakMatches === 1) return { index: scan.weakIndex, ambiguous: false };
  return { index: -1, ambiguous: false };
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
 * what lets pass 2 write past an anchor that is provably unique. It holds
 * counts and positions, never the rows: a whole long session does not fit in
 * memory, and the cost of the second walk is the price of that proof.
 */
async function scanAnchor(
  transcriptPath: string,
  taskId: string,
  anchor: MessageRow,
  chunkRows: number
): Promise<AnchorScan> {
  const scan: AnchorScan = {
    exactMatches: 0, weakMatches: 0, exactIndex: -1, weakIndex: -1, rows: 0, complete: false,
  };
  const stream = await ClaudeStorageDetector.streamSessionChunks(
    transcriptPath,
    { chunkEntries: chunkRows },
    (sequence) => {
      for (const row of mapConversationSliceToRows(taskId, sequence, 0)) {
        const position = scan.rows++;
        if (sameMessage(row, anchor)) {
          scan.exactMatches++;
          if (scan.exactIndex < 0) scan.exactIndex = position;
        } else if (sameTsRole(row, anchor)) {
          scan.weakMatches++;
          if (scan.weakIndex < 0) scan.weakIndex = position;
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

    // Pass 1: the anchor's position, proven UNIQUE over the whole transcript
    // before a single row is written (`resolveAnchor`).
    let anchorIndex = -1;
    if (anchor !== null) {
      const scan = await scanAnchor(transcriptPath, taskId, anchor, chunkRows);
      // Two exact copies are ambiguous whatever the rest of the file holds —
      // that much a partial read proves. Nothing else: on less than the WHOLE
      // file the anchor is neither "absent" nor "unique", and nothing is
      // written on a guess. A read that fails before its first row is no
      // exception: zero rows make the anchor look ABSENT, and `no-anchor` exits 0.
      if (!scan.complete && scan.exactMatches <= 1) {
        throw new Error('the transcript could not be read to its end — the anchor cannot be proven absent or unique, nothing was written');
      }
      const resolved = resolveAnchor(scan);
      if (resolved.ambiguous) {
        report.error = scan.exactMatches > 1
          ? `the stored top is carried by ${scan.exactMatches} rows of the transcript — the anchor is not unique, nothing was written`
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

    // Apply: `upsertMessages` is best-effort — `withRetry` swallows the failure
    // and resolves. The status is therefore decided from the store itself —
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
  };

  // A task the run leaves out, reported with its reason (`explainSkipped`).
  const skip = (taskId: string, status: 'not-frozen' | 'not-in-store', lagHours: number, error: string): void => {
    if (!options.explainSkipped) return;
    const report: HealSessionReport = { taskId, status, lagHours, rowsBefore: 0, rowsPlanned: 0, displacedRows: 0, error };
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
      const report: HealSessionReport = { taskId, status: 'error', lagHours: 0, rowsBefore: 0, rowsPlanned: 0, displacedRows: 0, error: err instanceof Error ? err.message : String(err) };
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
   */
  const measureSlice = async (slice: string[]): Promise<void> => {
    let ranges: UnifiedStoreMessageRange[];
    try {
      ranges = await options.writer.readMessageRanges(slice);
    } catch (err) {
      if (slice.length > 1 && isStatementTimeout(err)) {
        totals.slicesSplit++;
        const half = Math.floor(slice.length / 2);
        await measureSlice(slice.slice(0, half));
        await measureSlice(slice.slice(half));
        return;
      }
      reportUnmeasured(slice, err);
      return;
    }
    const answered = new Set<string>();
    for (const range of ranges) {
      totals.scanned++;
      answered.add(range.task_id);
      const lag = range.header_last_ts && range.last_msg_ts
        ? (Date.parse(range.header_last_ts) - Date.parse(range.last_msg_ts)) / 3_600_000
        : NaN;
      if (!Number.isFinite(lag)) {
        skip(range.task_id, 'not-frozen', 0, 'the store holds no message or no header timestamp for this task — no lag to measure');
      } else if (lag > EPOCH_ARTIFACT_HOURS) {
        totals.epochArtifacts++;
        skip(range.task_id, 'not-frozen', lag, `a lag of ${Math.round(lag / 24)} days is an epoch artefact (a timestamp read in the wrong unit), not a frozen end`);
      } else if (lag >= minLagHours) {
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
  for (let i = 0; i < unique.length; i += 200) {
    await measureSlice(unique.slice(i, i + 200));
  }
  measured.sort((a, b) => b.lagHours - a.lagHours);

  const selected = options.limit !== undefined ? measured.slice(0, Math.max(0, options.limit)) : measured;
  for (const { taskId } of selected) {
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
  return { reports, totals };
}
