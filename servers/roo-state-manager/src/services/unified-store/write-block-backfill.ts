/**
 * #5616 — the WRITE of a session's missing blocks: the coordinator's decision
 * of 25/12 (ai-01: "yes, the missing blocks are written back into the store"),
 * carried by myia-po-2024:roo-extensions.
 *
 * ONE SESSION PER RUN, ONE TRANSACTION. The session's rows are read and LOCKED
 * (`FOR UPDATE`) for the whole transaction; the plan of `plan-block-backfill`
 * is RECOMPUTED on those very rows inside the transaction — the dry-run report
 * is never the write's plan — and nothing is written unless:
 *   - the plan status is `planned`, with no refused block and an accounting
 *     gap of 0 (the decision: "Any refused block, or an accounting gap other
 *     than 0 → nothing is written");
 *   - each planned block's two anchors are ADJACENT in the store
 *     (`beforeSeq === afterSeq + 1`, the planner's own rule);
 *   - the session was not TOUCHED in the last 24 h (`minQuietHours`): the last
 *     message of its rows, or the conversation's header `last_ts`;
 *   - the store's rows of the task are the contiguous `0..n-1` — a hole or a
 *     missing head is `--fill-gaps`' business, not this one.
 *
 * THE BACKUP COMES FIRST. Before the first write the store's rows of the
 * session are saved to `backupPath` — one JSON line per row (message_id, seq,
 * role, content, tool_calls, ts — the original seq), restorable row by row.
 * The file is created with `wx`: an existing file is never overwritten.
 *
 * THE INSERTION RENUMBERS. Every stored row above the lowest planned block
 * moves up by the number of rows inserted below it. PostgreSQL checks the
 * unique `(task_id, seq)` row by row, so the renumbering runs in two
 * statements: every row of the task is first shifted by an offset above every
 * final seq (`big = rows + inserted + 1`), then mapped to its final seq in
 * one `UNNEST`. The inserted rows take the seqs each block leaves free
 * (`afterSeq + 1 … afterSeq + rows`, shifted by the rows of the blocks below
 * it). The mapping is checked in memory to cover `0..n-1` exactly before any
 * statement runs.
 *
 * THE VERIFICATION COMES BEFORE COMMIT. After the writes the transaction
 * reads the task back: count, min and max say the seqs run from 0 without a
 * hole; every stored row is compared at its new seq (role, content, instant,
 * message_id — the text of a row that was already there is unchanged); every
 * inserted row is compared at its seq with the transcript row it came from.
 * Any doubt → ROLLBACK, and the result says what did not verify.
 *
 * The identity of a row is the planner's: role, instant and normalized
 * content (`\0` and lone surrogates as U+FFFD). The text written is the
 * transcript's, passed through the same replacement so PostgreSQL takes it
 * (#3342/#5303) and the verification compares like with like.
 *
 * @module services/unified-store/write-block-backfill
 */

import { writeFileSync } from 'fs';
import pg from 'pg';
import type { MessageRow } from './types.js';
import { mapConversationSliceToRows } from './dual-write.js';
import { ClaudeStorageDetector } from '../../utils/claude-storage-detector.js';
import { planBlockBackfill, type BlockBackfillReport } from './plan-block-backfill.js';
import { pgApplicationName } from './pg-application-name.js';

const NUL_RE = /\x00/g;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const INT4_MAX = 2_147_483_647;
const DEFAULT_QUIET_HOURS = 24;
/**
 * The cap on the rows ONE write may insert. A big session is a deliberate
 * choice: the caller raises it explicitly (the CLI's `--max-rows`), it is
 * never a default. A run above the cap is refused BEFORE any write.
 */
const DEFAULT_MAX_ROWS = 1000;
/** The bounds of the connection (the writer's convention, #4131 B15 / #2191 / #5330). */
const STATEMENT_TIMEOUT_MS = 15_000;
const CONNECTION_TIMEOUT_MS = 15_000;
const LOCK_TIMEOUT_MS = 15_000;

type Row = Record<string, unknown>;

/** The narrow seam of the connection: a pg Client fits, a fake fits too. */
export interface BlockBackfillClient {
  query(sql: string, params?: unknown[]): Promise<{ rows: Row[] }>;
}

export type WriteBlockBackfillStatus = 'written' | 'nothing-to-do' | 'refused' | 'error';

export interface WriteBlockBackfillResult {
  taskId: string;
  /** `written`: committed. `nothing-to-do`: no block to insert. `refused`: a precondition said no. `error`: rolled back. */
  status: WriteBlockBackfillStatus;
  /** Why the write did not happen (refused / error), in words. */
  reason?: string;
  /** Rows the store held for the task when read, inside the transaction. */
  storeRows: number;
  transcriptRows: number;
  plannedBlocks: number;
  rowsInserted: number;
  /** Stored rows the plan's renumbering moved (the plan's `renumberRows`). */
  renumberedRows: number;
  /** The backup file written before the first write (null when none was written). */
  backupPath: string | null;
  backupRows: number;
  report?: BlockBackfillReport;
}

export interface WriteBlockBackfillOptions {
  /** PG connection string, used when `client` is absent. */
  connectionString?: string;
  /** A connected client (tests, callers that own one). The module never closes it. */
  client?: BlockBackfillClient;
  /** Opens the connection itself (tests inject a failing one). Default: a bounded `pg.Client`. */
  connect?: (connectionString: string) => Promise<BlockBackfillClient>;
  /** The task's transcript on this seat; null when the seat holds none. */
  transcriptPath: string | null;
  /** Where the session's rows are saved before the first write. Never overwritten. */
  backupPath: string;
  /** A session touched less than this many hours ago is refused. Default 24. */
  minQuietHours?: number;
  /** The cap on the rows one write may insert. Default 1000 — a big session is deliberate. */
  maxRows?: number;
  /** Clock for tests; default Date.now. */
  now?: () => number;
}

/**
 * The configuration of the connection this module opens: the bounds the
 * writer's pool uses (statement timeout #4131 B15, connection timeout #2191,
 * lock timeout for the `FOR UPDATE` of the session's rows) and the
 * `application_name` that names this seat in the server's log (#5330).
 */
export function blockBackfillClientConfig(connectionString: string) {
  return {
    connectionString,
    statement_timeout: STATEMENT_TIMEOUT_MS,
    connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
    lock_timeout: LOCK_TIMEOUT_MS,
    application_name: pgApplicationName('writer'),
  };
}

/** #3342/#5303: NUL and lone surrogates as U+FFFD — what the store can hold. */
function safeText(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value.replace(NUL_RE, '\uFFFD').replace(LONE_SURROGATE_RE, '\uFFFD');
}

/** The transcript's `tool_calls`, every string made storable (jsonb rejects \u0000). */
function safeJson(value: unknown): unknown {
  if (typeof value === 'string') return safeText(value);
  if (Array.isArray(value)) return value.map(safeJson);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[safeText(k) ?? k] = safeJson(v);
    }
    return out;
  }
  return value;
}

/** The instant of a timestamp, whichever shape the driver handed back (Date or string). */
function instantMs(ts: unknown): number {
  if (ts instanceof Date) return ts.getTime();
  const parsed = Date.parse(String(ts ?? ''));
  return Number.isFinite(parsed) ? parsed : NaN;
}

/**
 * A canonical form of a jsonb value (the keys sorted): two values compare by
 * their CONTENT, not by the order their keys came back in. `null` and
 * `undefined` are the same absence, and an object key whose value is
 * `undefined` is ABSENT — the rule `JSON.stringify` applies, so the form
 * compared here is the form that was sent.
 */
function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

function parseRow(r: Row, taskId: string): MessageRow {
  return {
    task_id: taskId,
    message_id: (r.message_id as string | null) ?? null,
    seq: Number(r.seq),
    role: String(r.role) as MessageRow['role'],
    content: (r.content as string | null) ?? null,
    tool_calls: (r.tool_calls as MessageRow['tool_calls']) ?? null,
    ts: r.ts instanceof Date ? r.ts.toISOString() : String(r.ts),
  };
}

/** One transcript chunk mapped the way the planner maps it. */
async function readTranscriptRows(taskId: string, transcriptPath: string): Promise<{ rows: MessageRow[]; complete: boolean }> {
  const rows: MessageRow[] = [];
  const stream = await ClaudeStorageDetector.streamSessionChunks(
    transcriptPath,
    { chunkEntries: 2000 },
    (sequence) => {
      for (const row of mapConversationSliceToRows(taskId, sequence, 0)) rows.push(row);
      return true;
    }
  );
  return { rows, complete: stream.complete };
}

/**
 * Write the missing blocks of ONE session into the store — or write nothing.
 * See the module docstring for the contract.
 */
export async function writeBlockBackfill(
  taskId: string,
  options: WriteBlockBackfillOptions
): Promise<WriteBlockBackfillResult> {
  const quietHours = options.minQuietHours ?? DEFAULT_QUIET_HOURS;
  const quietMs = quietHours * 3_600_000;
  const nowMs = (options.now ?? Date.now)();
  const result: WriteBlockBackfillResult = {
    taskId,
    status: 'error',
    storeRows: 0,
    transcriptRows: 0,
    plannedBlocks: 0,
    rowsInserted: 0,
    renumberedRows: 0,
    backupPath: null,
    backupRows: 0,
  };

  let client = options.client;
  let ownClient: pg.Client | null = null;
  if (!client && !options.connectionString) {
    return { ...result, status: 'refused', reason: 'no PG connection was given — nothing was written' };
  }

  let inTransaction = false;
  const rollback = async (): Promise<void> => {
    if (!inTransaction) return;
    inTransaction = false;
    try {
      await client!.query('ROLLBACK');
    } catch {
      /* the connection is already the error's */
    }
  };

  try {
    // The connection is opened INSIDE the try: a refused connection is an
    // error of THIS run (status `error`), never an unhandled rejection of the
    // caller. The client is bounded (#4131 B15, #2191) and names its seat
    // (#5330).
    if (!client) {
      if (options.connect) {
        client = await options.connect(options.connectionString!);
      } else {
        ownClient = new pg.Client(blockBackfillClientConfig(options.connectionString!));
        await ownClient.connect();
        client = ownClient as unknown as BlockBackfillClient;
      }
    }

    await client.query('BEGIN');
    inTransaction = true;

    // 1. The session's rows, locked for the whole transaction.
    const stored = await client.query(
      `SELECT message_id, seq, role, content, tool_calls, ts
         FROM messages
        WHERE task_id = $1
        ORDER BY seq
        FOR UPDATE`,
      [taskId]
    );
    const storeRows = stored.rows.map((r) => parseRow(r, taskId));
    result.storeRows = storeRows.length;
    if (storeRows.length === 0) {
      await rollback();
      return { ...result, status: 'refused', reason: 'the store holds no row for this task — nothing was written' };
    }
    for (let k = 0; k < storeRows.length; k++) {
      if (storeRows[k].seq !== k) {
        await rollback();
        return {
          ...result,
          status: 'refused',
          reason: `the store's rows are not the contiguous 0..n-1 (row ${k} carries seq ${storeRows[k].seq}) — --fill-gaps is the tool for that form, nothing was written`,
        };
      }
    }

    // 2. Touched recently? The last message of its rows, or the header last_ts.
    let touchMs = -Infinity;
    for (const row of storeRows) {
      const t = instantMs(row.ts);
      if (Number.isFinite(t) && t > touchMs) touchMs = t;
    }
    const conversation = await client.query('SELECT last_ts FROM conversations WHERE task_id = $1', [taskId]);
    const headerLast = instantMs((conversation.rows[0] ?? {}).last_ts);
    if (Number.isFinite(headerLast) && headerLast > touchMs) touchMs = headerLast;
    // An UNREADABLE touch is not an old touch: the window cannot be proven,
    // so the write is refused (the review of 28/12: an unknown instant must
    // not pass for a quiet session).
    if (!Number.isFinite(touchMs)) {
      await rollback();
      return {
        ...result,
        status: 'refused',
        reason: 'the session\'s last touch cannot be read (no stored instant, no header instant) — the quiet window cannot be proven, nothing was written',
      };
    }
    if (nowMs - touchMs < quietMs) {
      await rollback();
      const hours = Number.isFinite(touchMs) ? ((nowMs - touchMs) / 3_600_000).toFixed(1) : '?';
      return {
        ...result,
        status: 'refused',
        reason: `the session was touched ${hours} h ago, inside the ${quietHours} h quiet window — nothing was written`,
      };
    }

    // 3. The transcript, read to its end: the rows the insertion will write.
    if (!options.transcriptPath) {
      await rollback();
      return { ...result, status: 'refused', reason: 'this seat holds no transcript for the task — nothing was written' };
    }
    const transcriptRead = await readTranscriptRows(taskId, options.transcriptPath);
    const transcriptRows = transcriptRead.rows;
    result.transcriptRows = transcriptRows.length;
    if (!transcriptRead.complete) {
      await rollback();
      return { ...result, status: 'refused', reason: 'the transcript could not be read to its end — nothing was written' };
    }

    // 4. The plan, recomputed inside the transaction on the rows read above.
    const report = await planBlockBackfill(taskId, {
      store: { getMessages: async (_taskId, { limit, offset }) => storeRows.slice(offset, offset + limit) },
      range: {
        task_id: taskId,
        rows: storeRows.length,
        max_seq: storeRows.length - 1,
        min_seq: 0,
        first_msg_ts: storeRows[0].ts,
        last_msg_ts: storeRows[storeRows.length - 1].ts,
        header_last_ts: null,
        header_msg_count: null,
      },
      gaps: [],
      transcriptPath: options.transcriptPath,
    });
    result.report = report;
    if (report.status !== 'planned') {
      await rollback();
      if (report.status === 'no-blocks') {
        return { ...result, status: 'nothing-to-do', reason: 'the store holds every row of the transcript — nothing to insert' };
      }
      const why = report.refusedBlocks > 0
        ? `${report.refusedBlocks} refused block(s) (${Object.entries(report.refusedByRefusal)
            .filter(([, count]) => count > 0)
            .map(([refusal, count]) => `${refusal}=${count}`)
            .join(' ')}) and an accounting gap of ${report.accountingGap}`
        : report.error ?? 'no reason given';
      return {
        ...result,
        status: 'refused',
        reason: `the plan is \`${report.status}\`: ${why} — only a whole, proven plan is written, nothing was written`,
      };
    }
    if (report.refusedBlocks > 0 || report.accountingGap !== 0) {
      await rollback();
      return {
        ...result,
        status: 'refused',
        reason: `the plan has ${report.refusedBlocks} refused block(s) and an accounting gap of ${report.accountingGap} — only a whole, proven plan is written, nothing was written`,
      };
    }
    const blocks = report.blocks
      .filter((b) => b.status === 'planned')
      .sort((a, b) => a.afterSeq - b.afterSeq);
    let total = 0;
    for (const b of blocks) {
      if (b.beforeSeq !== b.afterSeq + 1) {
        await rollback();
        return { ...result, status: 'refused', reason: `block after seq ${b.afterSeq}: its anchors are not adjacent (before ${b.beforeSeq}) — nothing was written` };
      }
      if (b.rows <= 0 || b.rows !== b.transcriptTo - b.transcriptFrom + 1) {
        await rollback();
        return { ...result, status: 'refused', reason: `block after seq ${b.afterSeq}: its row count does not match its transcript span — nothing was written` };
      }
      if (b.transcriptFrom < 0 || b.transcriptTo >= transcriptRows.length) {
        await rollback();
        return { ...result, status: 'refused', reason: `block after seq ${b.afterSeq}: its transcript span is outside the rows read — nothing was written` };
      }
      total += b.rows;
    }
    if (blocks.length === 0 || total === 0) {
      await rollback();
      return { ...result, status: 'nothing-to-do', reason: 'no block to insert — nothing was written' };
    }
    if (total !== report.rowsToInsert) {
      await rollback();
      return { ...result, status: 'refused', reason: `the blocks carry ${total} rows where the plan says ${report.rowsToInsert} — nothing was written` };
    }
    // The cap on the rows of ONE write: a big session is a deliberate choice
    // (the caller raises it), never a default. Refused BEFORE any write.
    const maxRows = options.maxRows ?? DEFAULT_MAX_ROWS;
    if (total > maxRows) {
      await rollback();
      return {
        ...result,
        status: 'refused',
        reason: `the plan inserts ${total} rows, above the cap of ${maxRows} — a big session is a deliberate choice (raise the cap explicitly: --max-rows), nothing was written`,
      };
    }

    // 5. The final seq of every stored row and of every inserted row.
    const newSeqOf: number[] = new Array(storeRows.length);
    let passed = 0;
    let bi = 0;
    for (let s = 0; s < storeRows.length; s++) {
      while (bi < blocks.length && blocks[bi].afterSeq < s) {
        passed += blocks[bi].rows;
        bi++;
      }
      newSeqOf[s] = s + passed;
    }
    const inserted: Array<{ seq: number; row: MessageRow }> = [];
    let before = 0;
    for (const b of blocks) {
      const base = b.afterSeq + before + 1;
      for (let k = 0; k < b.rows; k++) inserted.push({ seq: base + k, row: transcriptRows[b.transcriptFrom + k] });
      before += b.rows;
    }
    const covered = new Set<number>(newSeqOf);
    for (const ins of inserted) covered.add(ins.seq);
    let contiguous = covered.size === storeRows.length + total;
    for (let k = 0; contiguous && k < storeRows.length + total; k++) {
      if (!covered.has(k)) contiguous = false;
    }
    if (!contiguous) {
      await rollback();
      return { ...result, status: 'error', reason: 'the renumbering computed does not cover 0..n-1 exactly — nothing was written' };
    }
    const big = storeRows.length + total + 1;
    if (storeRows.length - 1 + big > INT4_MAX) {
      await rollback();
      return { ...result, status: 'refused', reason: `the seq offset would exceed the integer range (top seq ${storeRows.length - 1}, offset ${big}) — nothing was written` };
    }

    // 6. The backup file, BEFORE the first write: one JSON line per stored row.
    const backupLines: string[] = [
      JSON.stringify({
        backup: 'messages',
        task_id: taskId,
        exported_at: new Date(nowMs).toISOString(),
        rows: storeRows.length,
        note: 'one row per line, original seq; restore = INSERT INTO messages (task_id, message_id, seq, role, content, tool_calls, ts)',
      }),
    ];
    for (const r of storeRows) {
      backupLines.push(
        JSON.stringify({
          message_id: r.message_id,
          seq: r.seq,
          role: r.role,
          content: r.content,
          tool_calls: r.tool_calls,
          ts: r.ts,
        })
      );
    }
    writeFileSync(options.backupPath, backupLines.join('\n') + '\n', { encoding: 'utf8', flag: 'wx' });
    result.backupPath = options.backupPath;
    result.backupRows = storeRows.length;

    // 7. The write: shift every row of the task by `big`, map to the final
    //    seqs, then insert the missing rows at the seqs the blocks leave free.
    const shiftedSeqs = storeRows.map((r) => r.seq + big);
    await client.query('UPDATE messages SET seq = seq + $2 WHERE task_id = $1', [taskId, big]);
    await client.query(
      `UPDATE messages m
          SET seq = v.new_seq
         FROM UNNEST($2::integer[], $3::integer[]) AS v(shifted_seq, new_seq)
        WHERE m.task_id = $1
          AND m.seq = v.shifted_seq`,
      [taskId, shiftedSeqs, newSeqOf]
    );

    const taskIds: string[] = [];
    const messageIds: (string | null)[] = [];
    const seqs: number[] = [];
    const roles: string[] = [];
    const contents: (string | null)[] = [];
    const toolCalls: (string | null)[] = [];
    const timestamps: string[] = [];
    for (const ins of inserted) {
      taskIds.push(taskId);
      messageIds.push(safeText(ins.row.message_id ?? null));
      seqs.push(ins.seq);
      roles.push(safeText(ins.row.role) ?? ins.row.role);
      contents.push(safeText(ins.row.content ?? null));
      toolCalls.push(ins.row.tool_calls ? JSON.stringify(safeJson(ins.row.tool_calls)) : null);
      timestamps.push(ins.row.ts);
    }
    await client.query(
      `INSERT INTO messages (task_id, message_id, seq, role, content, tool_calls, ts)
       SELECT * FROM UNNEST(
         $1::text[], $2::text[], $3::integer[], $4::text[], $5::text[], $6::jsonb[], $7::timestamptz[]
       )`,
      [taskIds, messageIds, seqs, roles, contents, toolCalls, timestamps]
    );

    // 8. The verification, before COMMIT.
    const countRes = await client.query(
      `SELECT COUNT(*)::int AS c, MIN(seq) AS mn, MAX(seq) AS mx FROM messages WHERE task_id = $1`,
      [taskId]
    );
    const summary = countRes.rows[0] ?? {};
    const count = Number(summary.c);
    const mn = Number(summary.mn);
    const mx = Number(summary.mx);
    const expectedCount = storeRows.length + total;
    if (count !== expectedCount || mn !== 0 || mx !== count - 1) {
      await rollback();
      return {
        ...result,
        status: 'error',
        reason: `after the write the stored rows are not 0..${expectedCount - 1} (count ${count}, min ${mn}, max ${mx}) — rolled back, nothing was written`,
      };
    }
    const afterRes = await client.query(
      `SELECT message_id, seq, role, content, tool_calls, ts
         FROM messages
        WHERE task_id = $1
        ORDER BY seq`,
      [taskId]
    );
    const afterRows = afterRes.rows.map((r) => parseRow(r, taskId));
    let mismatch: string | null = null;
    for (let k = 0; k < afterRows.length && !mismatch; k++) {
      if (afterRows[k].seq !== k) mismatch = `the row at index ${k} carries seq ${afterRows[k].seq}`;
    }
    for (let k = 0; k < storeRows.length && !mismatch; k++) {
      const old = storeRows[k];
      const now = afterRows[newSeqOf[k]];
      if (!now) {
        mismatch = `the stored row of seq ${k} is missing after the write`;
      } else if (
        now.role !== old.role ||
        (now.content ?? null) !== (old.content ?? null) ||
        instantMs(now.ts) !== instantMs(old.ts) ||
        (now.message_id ?? null) !== (old.message_id ?? null) ||
        canonicalJson(now.tool_calls) !== canonicalJson(old.tool_calls)
      ) {
        mismatch = `the stored row of seq ${k} changed at its new seq ${newSeqOf[k]}`;
      }
    }
    for (let k = 0; k < inserted.length && !mismatch; k++) {
      const ins = inserted[k];
      const now = afterRows[ins.seq];
      const expectedContent = safeText(ins.row.content ?? null);
      const expectedMessageId = safeText(ins.row.message_id ?? null);
      const expectedToolCalls = canonicalJson(safeJson(ins.row.tool_calls ?? null));
      if (
        !now ||
        now.role !== ins.row.role ||
        (now.content ?? null) !== expectedContent ||
        instantMs(now.ts) !== instantMs(ins.row.ts) ||
        (now.message_id ?? null) !== expectedMessageId ||
        canonicalJson(now.tool_calls) !== expectedToolCalls
      ) {
        mismatch = `the inserted row at seq ${ins.seq} does not read back as the transcript row`;
      }
    }
    if (mismatch) {
      await rollback();
      return { ...result, status: 'error', reason: `the write did not verify: ${mismatch} — rolled back, nothing was written` };
    }

    await client.query('COMMIT');
    inTransaction = false;
    result.status = 'written';
    result.plannedBlocks = blocks.length;
    result.rowsInserted = total;
    result.renumberedRows = report.renumberRows;
    return result;
  } catch (err) {
    await rollback();
    return { ...result, status: 'error', reason: err instanceof Error ? err.message : String(err) };
  } finally {
    if (ownClient) {
      try {
        await ownClient.end();
      } catch {
        /* already closed */
      }
    }
  }
}
