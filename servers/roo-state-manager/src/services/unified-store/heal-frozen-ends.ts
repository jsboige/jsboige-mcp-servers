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
 * Bounded on purpose: `limit` sessions per run, `maxRowsPerSession` rows per
 * session. Re-running continues from the new stored top.
 */

import type { MessageRow } from './types.js';
import type { IUnifiedStoreWriter } from './UnifiedStoreWriter.js';
import { mapConversationSliceToRows } from './dual-write.js';
import { ClaudeStorageDetector } from '../../utils/claude-storage-detector.js';

export type HealStatus =
  | 'healed'
  | 'partial'
  | 'not-frozen'
  | 'no-transcript'
  | 'no-anchor'
  | 'already-complete'
  | 'error';

export interface HealSessionReport {
  taskId: string;
  status: HealStatus;
  /** Lag between the header's last activity and the last stored message, in hours. */
  lagHours: number;
  rowsBefore: number;
  /** 0 when nothing was planned; in dry-run, the number of rows the run would write. */
  rowsPlanned: number;
  rowsAfter?: number;
  /**
   * Stored rows that sit past the anchor's position in the transcript — a window
   * block written out of place before the fix. The middle it displaced is not
   * backfilled.
   */
  displacedRows: number;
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
  onReport?: (report: HealSessionReport) => void;
}

export interface HealTotals {
  scanned: number;
  processed: number;
  byStatus: Record<HealStatus, number>;
  rowsPlanned: number;
  rowsWritten: number;
}

function sameTsRole(a: MessageRow, b: MessageRow): boolean {
  return a.role === b.role && Date.parse(a.ts) === Date.parse(b.ts);
}

function sameMessage(a: MessageRow, b: MessageRow): boolean {
  return sameTsRole(a, b) && (a.content ?? '') === (b.content ?? '');
}

/**
 * The index of the row that IS the anchor in a file-ordered slice: the exact
 * identity when the slice holds it, else the same ts and role alone — a row
 * written before the content was cut or masked the way it is today keeps its
 * ts and role but not its content.
 */
function findAnchor(rows: MessageRow[], anchor: MessageRow | null): number {
  if (!anchor) return -1;
  const exact = rows.findIndex(row => sameMessage(row, anchor));
  if (exact >= 0) return exact;
  return rows.findIndex(row => sameTsRole(row, anchor));
}

async function readRange(writer: IUnifiedStoreWriter, taskId: string) {
  const [range] = await writer.readMessageRanges([taskId]);
  return range;
}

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
    if (!range) return { ...report, status: 'no-transcript' };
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
    const alreadyStored = (row: MessageRow): boolean =>
      tail.some(stored => sameMessage(stored, row));
    const startSeq = range.max_seq + (range.rows > 0 ? 1 : 0);

    let anchored = anchor === null;
    let seenBeforeAnchor = 0;
    let nextSeq = startSeq;
    let planned = 0;
    let buffer: MessageRow[] = [];
    let incomplete = false;

    const flush = async (): Promise<void> => {
      if (buffer.length === 0) return;
      if (apply) await writer.upsertMessages(buffer);
      buffer = [];
    };

    const stream = await ClaudeStorageDetector.streamSessionChunks(transcriptPath, { chunkEntries: chunkRows }, async (sequence) => {
      const rows = mapConversationSliceToRows(taskId, sequence, 0);
      let rest: MessageRow[];
      if (!anchored) {
        const at = findAnchor(rows, anchor);
        if (at < 0) {
          seenBeforeAnchor += rows.length;
          return true;
        }
        anchored = true;
        seenBeforeAnchor += at + 1;
        rest = rows.slice(at + 1);
      } else {
        rest = rows;
      }
      for (const row of rest) {
        if (planned >= maxRows) {
          incomplete = true;
          return false;
        }
        // A row the store already holds is not written again: the store's last
        // rows are the anchor's, and a store written before the fix numbers its
        // rows by timestamp — which is not monotone.
        if (alreadyStored(row)) continue;
        planned++;
        buffer.push({ ...row, seq: nextSeq++ });
        if (buffer.length >= chunkRows) await flush();
      }
      return true;
    });

    await flush();
    if (!anchored) return { ...report, status: 'no-anchor' };
    if (planned === 0) return { ...report, status: 'already-complete', rowsAfter: range.rows };
    report.status = incomplete || !stream.complete ? 'partial' : 'healed';

    // Rows the store holds past the anchor's own position were written out of
    // place (a window block, before the fix).
    report.displacedRows = Math.max(0, range.rows - seenBeforeAnchor);
    report.rowsPlanned = planned;
    if (apply) {
      const after = await readRange(writer, taskId);
      report.rowsAfter = after?.rows ?? range.rows;
    }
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
      healed: 0, partial: 0, 'not-frozen': 0, 'no-transcript': 0,
      'no-anchor': 0, 'already-complete': 0, error: 0,
    },
    rowsPlanned: 0,
    rowsWritten: 0,
  };

  // Measure every candidate in bounded round trips, then keep the frozen ones.
  const measured: Array<{ taskId: string; lagHours: number }> = [];
  const unique = [...new Set(options.taskIds)];
  for (let i = 0; i < unique.length; i += 200) {
    const slice = unique.slice(i, i + 200);
    let ranges;
    try {
      ranges = await options.writer.readMessageRanges(slice);
    } catch (err) {
      totals.scanned += slice.length;
      for (const taskId of slice) {
        const report: HealSessionReport = { taskId, status: 'error', lagHours: 0, rowsBefore: 0, rowsPlanned: 0, displacedRows: 0, error: err instanceof Error ? err.message : String(err) };
        reports.push(report);
        totals.byStatus.error++;
        options.onReport?.(report);
      }
      continue;
    }
    for (const range of ranges) {
      totals.scanned++;
      if (range.header_last_ts && range.last_msg_ts) {
        const lag = (Date.parse(range.header_last_ts) - Date.parse(range.last_msg_ts)) / 3_600_000;
        if (lag >= minLagHours) measured.push({ taskId: range.task_id, lagHours: lag });
      }
    }
    totals.scanned += Math.max(0, slice.length - ranges.length);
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
    totals.rowsWritten += report.status === 'healed' || report.status === 'partial'
      ? (report.rowsAfter ?? report.rowsBefore) - report.rowsBefore
      : 0;
    options.onReport?.(report);
  }
  return { reports, totals };
}
