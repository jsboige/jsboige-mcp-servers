/**
 * PgUnifiedStoreWriter — Concrete Postgres writer for the unified store
 *
 * @module services/unified-store/PgUnifiedStoreWriter
 * @issue #2426 Phase B (Epic #2191 unified store)
 *
 * Features:
 *   - pg.Pool connection management (connect once, reuse across calls)
 *   - Parameterized queries (SQL injection safe)
 *   - Retry with exponential backoff (transient network/GDrive-lag errors)
 *   - Circuit breaker (3 consecutive failures → OPEN for 60s, half-open probe)
 *   - Metrics emitted via log lines (prom-compatible pattern)
 *
 * Env-gate: UNIFIED_STORE_DUAL_WRITE=1 activates this writer via the
 * SkeletonCacheService hook. When unset/false, NullUnifiedStoreWriter is used.
 *
 * Connection string: UNIFIED_STORE_PG_URL (required when dual-write is ON)
 *   e.g. postgres://user:pass@pg.myia.io:5432/unified_store?sslmode=require
 */

import pg from 'pg';
import type {
  ConversationBundle,
  ConversationRow,
  MessageRow,
  RooSyncAttachmentRow,
  RooSyncMessageRow,
  RooSyncMessageUpdate,
  RooSyncDashboardRow,
  RooSyncDashboardMessageRow,
  RooSyncPinnedBlockInput,
  RooSyncPinnedHeadRow,
  RooSyncPinnedWriteOutcome,
  HarmonizationCampaignRow,
  HarmonizationConfirmationRow,
} from './types.js';
import type { IUnifiedStoreWriter, MessageSeqGap, RooSyncLockAcquireStatus, RooSyncLockHolderLiveness, UnifiedStoreMessageRange, UnifiedStoreSeqRange, UnifiedStoreWriterConfig, UnifiedStoreWriteOutcome, UpsertMessagesOptions } from './UnifiedStoreWriter.js';
import { createLogger } from '@vibesync/core/utils/logger';
import { pgApplicationName, resolveSeatId, resolveServedVintage } from './pg-application-name.js';
import { guardCheckedOutClients } from './pg-loan-error-guard.js';

/** Terminal failure states the shared retry engine produces (#5148 generic). */
type RetryFailureReason = 'breaker-skip' | 'deterministic' | 'exhausted';

/**
 * Lazy logger — same reason as store-meta.ts: `createLogger` touches the
 * filesystem in its constructor, and this module is imported transitively by
 * tests and tools that mock `fs` with a partial double.
 *
 * #5330: the source is the console prefix, so a grep for `[PgUnifiedStoreWriter]`
 * finds the durable journal line exactly where it already looked on stderr.
 */
let cachedLogger: ReturnType<typeof createLogger> | null = null;
function getLogger(): ReturnType<typeof createLogger> {
  if (!cachedLogger) cachedLogger = createLogger('PgUnifiedStoreWriter');
  return cachedLogger;
}

// ─── #5359 — lock liveness beacon (session-level advisory lock) ──────────────

/**
 * #5359 — classid of the liveness beacon in PG's TWO-int4 advisory-lock key
 * space (classid, objid). The two-int4 space does NOT overlap the
 * single-bigint one the pinned-block writer uses
 * (`pg_advisory_xact_lock(hashtext(...))`), so a beacon can never collide
 * with a pinned-block lock.
 */
export const ROOSYNC_LOCK_BEACON_CLASSID = 0x52534c42; // 'RSLB'

/**
 * #5359 — the advisory key of ONE ACQUISITION: the lock key mixed with the
 * holder's own `acquiredAt`. Two successive acquisitions of the same
 * dashboard therefore never share a beacon — a holder that lingers past its
 * TTL cannot block its successor's beacon.
 */
const ROOSYNC_LOCK_BEACON_TRY_SQL =
  `SELECT pg_try_advisory_lock($1::int, hashtext($2 || '|' || $3)::int) AS ok`;
const ROOSYNC_LOCK_BEACON_UNLOCK_SQL =
  `SELECT pg_advisory_unlock($1::int, hashtext($2 || '|' || $3)::int) AS unlocked`;
/**
 * #5359 — TCP keepalives of a beacon session (idle 15 s, probe every 5 s,
 * 3 probes). Best-effort: a server that refuses the setting keeps its default.
 */
const ROOSYNC_LOCK_BEACON_KEEPALIVE_SQL =
  `SET tcp_keepalives_idle = 15; SET tcp_keepalives_interval = 5; SET tcp_keepalives_count = 3`;

/** #5359 — the `acquiredAt` of a holder payload (the beacon key's second half). */
function holderAcquiredAt(holderJson: string): string {
  try {
    const parsed = JSON.parse(holderJson) as { acquiredAt?: unknown };
    return typeof parsed?.acquiredAt === 'string' ? parsed.acquiredAt : '';
  } catch {
    return '';
  }
}

/** #5359 — process-side key of one acquisition's beacon. */
function beaconKeyOf(lockKey: string, holderJson: string): string {
  return `${lockKey}|${holderAcquiredAt(holderJson)}`;
}

// ─── Circuit Breaker ───────────────────────────────────────────────

type BreakerState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

class CircuitBreaker {
  private state: BreakerState = 'CLOSED';
  private failureCount = 0;
  private lastFailureTime = 0;
  private readonly threshold: number;
  private readonly resetMs: number;

  constructor(threshold = 3, resetMs = 60_000) {
    this.threshold = threshold;
    this.resetMs = resetMs;
  }

  /** Returns true if the call should be allowed through. */
  allow(): boolean {
    if (this.state === 'CLOSED') return true;
    if (this.state === 'OPEN') {
      if (Date.now() - this.lastFailureTime >= this.resetMs) {
        this.state = 'HALF_OPEN';
        return true; // probe
      }
      return false; // still open
    }
    // HALF_OPEN — allow one probe
    return true;
  }

  recordSuccess(): void {
    this.failureCount = 0;
    this.state = 'CLOSED';
  }

  recordFailure(): void {
    this.failureCount++;
    this.lastFailureTime = Date.now();
    if (this.failureCount >= this.threshold) {
      this.state = 'OPEN';
    }
  }

  getState(): BreakerState { return this.state; }
  getFailureCount(): number { return this.failureCount; }
}

// ─── Metrics ───────────────────────────────────────────────────────

interface WriterMetrics {
  upsertsTotal: number;
  upsertsSuccess: number;
  upsertsFailed: number;
  upsertsRetried: number;
  breakerOpens: number;
  /** #3342: count of string values that had NUL bytes replaced with U+FFFD. */
  nulSanitized: number;
  /** #5266: batches a windowed/misaligned skeleton continued past the stored top by identity. */
  messageAppendsAnchored: number;
  /** #5266: batches held back — newer rows, but the batch continues nothing the store holds. */
  messageAppendsHeld: number;
  /**
   * #5266: batches held back because the stored top could not be located
   * UNIQUELY in the batch — a subset of `messageAppendsHeld`. The anchor was
   * ambiguous, and a wrong anchor is permanent (the store has no UPDATE/DELETE
   * on `messages`). Two causes: the top matched more than one row (#5266), or
   * the batch carries rows the store holds without the top (#5278).
   */
  messageAppendsAmbiguous: number;
  /**
   * #5278: rows the batch places BEFORE the anchor that the store does not
   * hold — an anchored append writes what follows the anchor and never what
   * precedes it. Counted on appends that write (a session that does not grow is
   * not re-counted at every refresh), and only over the rows near the anchor
   * the lookback can decide: a full transcript is not a finding.
   *
   * The unit is a SIGHTING, not a distinct row (review 6304240697, remark 1):
   * every later append that sends the same hole counts it again, until newer
   * rows push it out of the reach. Not a population of missing rows.
   */
  messageAppendsPreAnchorSkipped: number;
  /**
   * #5278: of the skipped rows, those no stored row of the task carries the
   * role of at the same instant. A LOWER bound on the absent rows (review
   * 6304240697, remark 2): the others are either a drift of a stored row or a
   * missing twin of a stored sibling, and this count does not tell them apart.
   */
  messageAppendsPreAnchorAbsent: number;
  /**
   * #5322: rows a batch places where the store cannot vouch for them, that
   * are NOT written. THREE reasons are counted under this one counter:
   * inside an INNER hole of the stored range, BELOW the lowest seq the store
   * holds, and ABOVE the stored top without the run from it. No batch carries
   * the proof of where those rows sit, and the store has no UPDATE or DELETE
   * to undo a wrong one. A SIGHTING, like `messageAppendsPreAnchorSkipped`: a
   * hole resent by later batches is counted again, so this is not a number of
   * distinct rows — and the counter does not say which of the three reasons it
   * carries (the warning does).
   */
  messageAppendsHoleHeld: number;
  /**
   * #5312: lone UTF-16 surrogates written as U+FFFD in a `jsonb` bind — the
   * substitutions of `jsonbSafe` (`messages.tool_calls`,
   * `conversations.metadata`), which were silent. Counted per surrogate, when
   * the statement the server took carries the row. For nothing: a bind the
   * server refused, and a row the store already holds that a later batch
   * sends again (`ON CONFLICT DO NOTHING` writes nothing new — the refresh
   * worker re-sends those rows every 2 min). Not in this count either: a lone
   * surrogate in a `text` bind — the driver replaces it when it encodes the
   * bind, the writer makes no substitution there.
   */
  loneSurrogateSanitized: number;
  /**
   * #5312: message rows PostgreSQL refused ON THEIR OWN — a batched INSERT
   * failed, the batch was sent again in halves, and this row failed alone. The
   * row is not in the store; the journal names it (`[PG-ROW-REFUSED]`). A
   * SIGHTING: a row a later batch sends again and the server refuses again
   * counts again.
   */
  messageRowsRefused: number;
  /**
   * #5312: rows the fallback did not reach. It stops after
   * `SPLIT_MAX_STATEMENTS`; the rows still unsent are left to the next batch,
   * and nothing was refused about them.
   */
  messageRowsSplitHeld: number;
  /**
   * #5461: journal rows a dashboard sync did not send because their
   * `(dashboard_key, message_id)` — the conflict key — was already in the
   * batch. The last occurrence of a key is kept; before this, PostgreSQL
   * refused the whole statement for one such row, the dashboard row with it.
   * Counted per committed sync — a duplicate the next sync sends again counts
   * again. The counter says how many, the line names the dashboard
   * (`[PG-DASHBOARD-DEDUP]`).
   */
  dashboardDuplicatesDropped: number;
  lastError?: string;
  lastErrorTs?: string;
}

// ─── Per-row fallback (#5312) ──────────────────────────────────────

/** One message row PostgreSQL refused on its own, with the error it refused it with. */
interface RefusedMessageRow {
  row: MessageRow;
  error: Error;
}

/** #5312: per task, the lone surrogates of the rows a statement the server took carried, in ONE write. */
type WrittenSubstituted = Map<string, number>;

/**
 * #5312: what became of a batched INSERT the server refused, sent again in
 * halves. `systematic`: the refusal was the batch's, not a row's — nothing was
 * written, and the batch error goes back to the retry engine.
 */
type SplitOutcome =
  | { systematic: true }
  | { systematic: false; accepted: number; held: number; statements: number; refused: RefusedMessageRow[] };

/**
 * #5616 — a batch the #5312 split wrote in part: `refused` rows the server
 * refused for good were NOT written (their accepted siblings were), and `held`
 * rows were left to the next batch because the split's statement budget ran
 * out — nothing was refused about those. Only `refused > 0` makes the batch a
 * refusal: it turns into the `deterministic` outcome so the caller names the
 * session instead of reading the batch as fully written. A split that refused
 * nothing and held rows answers `written` with `held` (review, 23/12).
 */
interface MessageRowRefusalSummary {
  refused: number;
  held: number;
  detail: string;
}

/**
 * #5312: how a message write may fall back, and how its journal lines name
 * it. Outside a transaction a refused batch can be sent again in halves; inside
 * one it cannot — the refused statement has aborted the transaction.
 */
interface MessageWriteMode {
  readonly splitRefusedBatch: boolean;
  /** What the caller handed over — the row count of the batch line (#5330); null when there is no row list. */
  readonly handedRows: number | null;
  /** The write path, on the journal lines. */
  readonly label: string;
}

/**
 * #5312: a batch of message rows bound ONCE — the seven columns the UNNEST
 * reads, in row order. The fallback sends slices of the same arrays, so no row
 * is serialized twice.
 */
interface BoundMessageRows {
  rows: MessageRow[];
  taskIds: string[];
  messageIds: (string | null)[];
  seqs: number[];
  roles: string[];
  contents: (string | null)[];
  toolCalls: (string | null)[];
  timestamps: string[];
  /**
   * Per row: the lone surrogates `jsonbSafe` replaced in its `tool_calls`.
   * Zero for a row the store already holds (it is sent again, and writes
   * nothing new) and for a `tool_calls` that could not be serialized.
   */
  substituted: number[];
  /** Per row: a statement the server took carried it — what its bind wrote is in the store. */
  taken: boolean[];
}

// ─── Stored range (#5266) ─────────────────────────────────────────

/**
 * What the store holds of one task: how far it goes, whether that range is
 * contiguous, and the row at its top (the alignment probe).
 */
interface StoredRange {
  maxSeq: number;
  /** #5322: the lowest seq the store holds for the task. */
  minSeq: number;
  contiguous: boolean;
  maxTs: string | null;
  top: { role: string; content: string | null; ts: string } | null;
}

// ─── PgUnifiedStoreWriter ──────────────────────────────────────────

export class PgUnifiedStoreWriter implements IUnifiedStoreWriter {
  private pool: pg.Pool | null = null;
  /**
   * #5359 — dedicated pool for the lock LIVENESS BEACONS. A beacon is a
   * session-level advisory lock, so its session must stay checked out for the
   * whole hold (minutes): it cannot come from the 5-connection writer pool
   * without starving every other query of this host.
   */
  private beaconPool: pg.Pool | null = null;
  /**
   * #5359 — beacons this process holds (or is still arming), keyed by
   * acquisition. A promise, not a client: a release that lands while the arm
   * is still connecting must wait for it, or it would leak the session.
   */
  private readonly lockBeacons = new Map<string, Promise<pg.PoolClient | null>>();
  private readonly config: UnifiedStoreWriterConfig;
  private breaker: CircuitBreaker;
  private metrics: WriterMetrics;
  private initialized = false;
  /** #3342: warn about NUL sanitization once per writer instance (not per cycle). */
  private nulWarned = false;
  /**
   * #5616: whether the current breaker opening has already left its one log
   * line. A skipped write is not an event of its own — the opening is: the
   * first skip of an opening says so (stderr + journal), the rest stay silent
   * until the breaker closes or opens again after a failed probe.
   */
  private breakerSkipLogged = false;
  /** #5266: last time a held batch was warned about, per task — one line per task per hour. */
  private readonly appendHoldWarnedAt = new Map<string, number>();
  /** #5278: last time a pre-anchor skip was warned about, per task — same budget. */
  private readonly preAnchorWarnedAt = new Map<string, number>();
  /**
   * #5322: last time a row was held, per task AND per reason — the three
   * reasons are told apart, so a task that holds rows for more than one of
   * them says so. Same budget. Bounded (`HOLE_HOLD_WARN_MAX_TASKS`): one entry
   * per task and reason the store holds rows on, for the life of the writer.
   */
  private readonly holeHoldWarnedAt = new Map<string, number>();
  private static readonly HOLE_HOLD_WARN_MAX_TASKS = 4096;
  /** #5312: last time a task was named for a lone surrogate in its jsonb bind — one line per task per hour, same bound. */
  private readonly surrogateWarnedAt = new Map<string, number>();
  /** #5461: last time a dashboard was named for the duplicates its sync dropped — one line per dashboard per hour. */
  private readonly dashboardDedupWarnedAt = new Map<string, number>();
  /**
   * #5312: the statement budget of the fallback. One refused row costs about
   * `2 × log2(rows)` statements; beyond the budget the rows still unsent are
   * left to the next batch, so one batch cannot hold the writer for long.
   */
  private static readonly SPLIT_MAX_STATEMENTS = 64;
  /**
   * #5312: the walk stops looking for a row's refusal once this many single
   * rows have been refused and nothing has been taken — a batch the server
   * refuses whole (a conversation whose header the store lacks fails every row
   * on the foreign key) would otherwise spend the whole budget, at every
   * refresh. Nothing has been written at that point.
   */
  private static readonly SPLIT_SYSTEMATIC_REFUSED = 4;
  /** #5312: the message write of `upsertConversation` — inside its transaction, no fallback. */
  private static readonly IN_TRANSACTION: MessageWriteMode = {
    splitRefusedBatch: false,
    handedRows: null,
    label: 'upsertConversation',
  };

  // Retry config
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;

  constructor(config: UnifiedStoreWriterConfig) {
    this.config = config;
    this.breaker = new CircuitBreaker(3, 60_000);
    this.metrics = {
      upsertsTotal: 0,
      upsertsSuccess: 0,
      upsertsFailed: 0,
      upsertsRetried: 0,
      breakerOpens: 0,
      nulSanitized: 0,
      messageAppendsAnchored: 0,
      messageAppendsHeld: 0,
      messageAppendsAmbiguous: 0,
      messageAppendsPreAnchorSkipped: 0,
      messageAppendsPreAnchorAbsent: 0,
      messageAppendsHoleHeld: 0,
      loneSurrogateSanitized: 0,
      messageRowsRefused: 0,
      messageRowsSplitHeld: 0,
      dashboardDuplicatesDropped: 0,
    };
    this.maxRetries = config.maxRetries ?? 2;
    this.baseDelayMs = config.baseDelayMs ?? 500;
  }

  // ─── Lifecycle ─────────────────────────────────────────────────

  async init(): Promise<void> {
    if (this.initialized && this.pool) return;

    this.pool = new pg.Pool({
      connectionString: this.config.connectionString,
      max: this.config.poolMax ?? 5,
      // #4131 B15: default headroom 15 s (statement timeouts at 5 s fired
      // under mailbox load, 22/10); still bounded for the fallback contract.
      statement_timeout: this.config.statementTimeoutMs ?? 15000,
      // #2191 deep-queue: same guard as the reader — an unreachable host must
      // reject fast, not hang the dual-write arming path until the OS TCP timeout.
      connectionTimeoutMillis: this.config.connectionTimeoutMillis ?? 15000,
      // #4731: same recycling as the reader — a stranded idle socket must not
      // surface as a dead-client stall on the first dual-write of a cycle.
      idleTimeoutMillis: this.config.idleTimeoutMillis ?? 30000,
      // #5330: tell the server who opens these connections —
      // `roo-state-manager:writer:<seat>[:<vintage>]` — so its error log can
      // name the seat of a refused batch (the reader's pool does the same).
      // SSL is configured via the connection string (sslmode=require)
      application_name: pgApplicationName('writer'),
    });

    // Idle-client errors (network drop, server restart, PG outage) are emitted
    // on the POOL, not on any awaited query — with no listener, Node treats
    // them as uncaught and kills the whole process (#3292, 2026-09-02: a
    // mid-run PG outage crashed the backfill script through exactly this
    // path, and the same pool lives in every dual-write-armed MCP server).
    // The pool transparently replaces dead clients; in-flight queries reject
    // through withRetry, which is where failures are supposed to surface.
    this.pool.on('error', err => {
      console.warn('[PgUnifiedStoreWriter] Idle pool client error — pool stays usable', err?.message ?? err);
    });
    // #5611 — the checked-out half of the same protection (shared helper with
    // the reader). The beacon pool must not use it: armBeacon already holds a
    // session-lost listener for the whole of its long-lived, checked-out
    // session (#5359).
    guardCheckedOutClients(this.pool, 'PgUnifiedStoreWriter');

    // Verify connectivity
    const client = await this.pool.connect();
    try {
      await client.query('SELECT 1');
    } finally {
      client.release();
    }

    this.initialized = true;
    console.error('[PgUnifiedStoreWriter] Pool initialized and connected');
  }

  async close(): Promise<void> {
    // #5359 — the beacons die with the writer: ending a beacon session is
    // exactly what makes PG drop its advisory lock.
    for (const beaconKey of [...this.lockBeacons.keys()]) {
      const arming = this.lockBeacons.get(beaconKey);
      this.lockBeacons.delete(beaconKey);
      (await arming?.catch(() => null))?.release(true);
    }
    if (this.beaconPool) {
      await this.beaconPool.end().catch(() => {});
      this.beaconPool = null;
    }
    if (this.pool) {
      await this.pool.end();
      this.pool = null;
      this.initialized = false;
      console.error('[PgUnifiedStoreWriter] Pool drained');
    }
  }

  async ping(): Promise<boolean> {
    if (!this.pool) return false;
    try {
      const client = await this.pool.connect();
      try {
        await client.query('SELECT 1');
      } finally {
        client.release();
      }
      return true;
    } catch {
      return false;
    }
  }

  /**
   * #4131 (migrations/012) — UPSERT one key of `roosync_store_meta`.
   *
   * Idempotent: re-running a backfill refreshes the marker's timestamp, it
   * never duplicates the row. Throws on failure — a marker that was not
   * written is a marker that does not exist.
   */
  async setStoreMeta(key: string, value: string): Promise<void> {
    if (!this.pool) await this.init();
    if (!this.pool) throw new Error('Pool not initialized');
    await this.pool.query(
      `INSERT INTO roosync_store_meta (key, value, updated_at)
       VALUES ($1, $2, now())
       ON CONFLICT (key) DO UPDATE
         SET value = EXCLUDED.value, updated_at = now()`,
      [key, value]
    );
  }

  // ─── RooSync harmonization campaigns (#3544, migrations/013) ────

  async syncHarmonizationCampaign(
    row: HarmonizationCampaignRow,
    opts?: { backfill?: boolean }
  ): Promise<UnifiedStoreWriteOutcome> {
    return this.withRetryResult('syncHarmonizationCampaign', async () => {
      if (!this.pool) await this.init();
      if (!this.pool) throw new Error('Pool not initialized');

      const backfill = opts?.backfill === true;
      await this.pool.query(
        `INSERT INTO harmonization_campaigns
           (campaign_id, target_file, canon_version, canon_hash, canon_mode,
            status, rev, created_by, created_at, updated_at, closed_at,
            close_reason, fleet, exceptions, payload)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now(), $10, $11,
                 $12::jsonb, $13::jsonb, $14::jsonb)
         ${backfill
           ? 'ON CONFLICT (campaign_id) DO NOTHING'
           : `ON CONFLICT (campaign_id) DO UPDATE SET
             target_file   = EXCLUDED.target_file,
             canon_version = EXCLUDED.canon_version,
             canon_hash    = EXCLUDED.canon_hash,
             canon_mode    = EXCLUDED.canon_mode,
             status        = EXCLUDED.status,
             rev           = EXCLUDED.rev,
             created_by    = EXCLUDED.created_by,
             closed_at     = EXCLUDED.closed_at,
             close_reason  = EXCLUDED.close_reason,
             fleet         = EXCLUDED.fleet,
             exceptions    = EXCLUDED.exceptions,
             payload       = EXCLUDED.payload,
             updated_at    = now()`}`,
        [
          row.campaign_id,
          row.target_file,
          row.canon_version,
          row.canon_hash,
          row.canon_mode,
          row.status,
          row.rev,
          row.created_by,
          row.created_at,
          row.closed_at,
          row.close_reason,
          JSON.stringify(row.fleet ?? []),
          JSON.stringify(row.exceptions ?? {}),
          JSON.stringify(row.payload ?? {}),
        ]
      );
    });
  }

  async appendHarmonizationConfirmation(
    row: HarmonizationConfirmationRow
  ): Promise<UnifiedStoreWriteOutcome> {
    return this.withRetryResult('appendHarmonizationConfirmation', async () => {
      if (!this.pool) await this.init();
      if (!this.pool) throw new Error('Pool not initialized');
      // Idempotent on (campaign_id, event_id): a backfill replay of the same
      // journal files must insert nothing the second time.
      await this.pool.query(
        `INSERT INTO harmonization_confirmations
           (campaign_id, machine_id, workspace, confirmed_at, canon_hash,
            observed_hash, source, event_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (campaign_id, event_id) DO NOTHING`,
        [
          row.campaign_id,
          row.machine_id,
          row.workspace,
          row.confirmed_at,
          row.canon_hash,
          row.observed_hash,
          row.source,
          row.event_id,
        ]
      );
    });
  }

  /**
   * #5266: how many stored rows below the top of a task are read to find the
   * anchor. A windowed skeleton holds the last 32 MiB of the transcript, so the
   * anchor is a few rows below the top — 64 rows is a wide margin for the
   * boundary (the head of the window meets the stored top).
   */
  private static readonly ANCHOR_LOOKBACK_ROWS = 64;

  // ─── Upsert Operations ────────────────────────────────────────

  async upsertConversation(bundle: ConversationBundle): Promise<void> {
    await this.withRetry('upsertConversation', async () => {
      if (!this.pool) await this.init(); // #2816: no path calls init() explicitly — self-init on first use
      if (!this.pool) throw new Error('Pool not initialized');
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');
        // #5312: what the write substituted — counted and named once the
        // transaction is committed: a write the server refused wrote nothing.
        const taskId = bundle.conversation.task_id;
        const substitutedInHeader = await this.upsertConversationRow(client, bundle.conversation);
        const written: WrittenSubstituted = new Map();
        if (bundle.messages.length > 0) {
          // #5312: no per-row fallback here — the refused statement has
          // aborted this transaction, the caller rolls the whole write back.
          await this.upsertMessagesRows(client, bundle.messages, false, PgUnifiedStoreWriter.IN_TRANSACTION, written);
        }
        await client.query('COMMIT');
        // #5312: counted and named once the transaction is committed — a
        // write the server refused, or rolled back, wrote nothing.
        written.set(taskId, substitutedInHeader + (written.get(taskId) ?? 0));
        this.countWritten(written, 'upsertConversation');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {}); // swallow rollback error
        throw err;
      } finally {
        client.release();
      }
    }, 1 + bundle.messages.length); // #5330: the header row + its messages
  }

  /**
   * #5616: the outcome is RETURNED (withRetryResult, not the void withRetry) so
   * a caller that gates a cursor on "written" — the Worker A Claude cursor —
   * can tell a stored row from a refused batch. Still never rejects.
   */
  async upsertConversationOnly(row: ConversationRow): Promise<UnifiedStoreWriteOutcome> {
    return this.withRetryResult('upsertConversationOnly', async () => {
      if (!this.pool) await this.init(); // #2816: no path calls init() explicitly — self-init on first use
      if (!this.pool) throw new Error('Pool not initialized');
      const client = await this.pool.connect();
      try {
        // #5312: counted and named once the header row is written.
        const substituted = await this.upsertConversationRow(client, row);
        this.countSubstituted('upsertConversationOnly', row.task_id, substituted);
      } finally {
        client.release();
      }
    });
  }

  /**
   * #5616: the outcome is RETURNED (withRetryResult, not the void withRetry) —
   * see upsertConversationOnly. An empty row list writes nothing and answers
   * `written`: there was nothing to lose. Still never rejects.
   */
  async upsertMessages(rows: MessageRow[], options?: UpsertMessagesOptions): Promise<UnifiedStoreWriteOutcome> {
    if (rows.length === 0) return { ok: true, reason: 'written' };

    // #5322: the caller's declaration is the only thing that lets a row land
    // inside an inner hole. Read once, here: a retry below repeats the same
    // decision.
    const provenGapFill = options?.provenGapFill === true;

    return this.withRetryResult('upsertMessages', async () => {
      if (!this.pool) await this.init(); // #2816: no path calls init() explicitly — self-init on first use
      if (!this.pool) throw new Error('Pool not initialized');
      const client = await this.pool.connect();
      // #5312: what this attempt wrote. Also when it is thrown back to the
      // retry engine: the halves a split took before that are written.
      const written: WrittenSubstituted = new Map();
      try {
        const splitRefusal = await this.upsertMessagesRows(client, rows, provenGapFill, {
          splitRefusedBatch: true,
          handedRows: rows.length,
          label: 'upsertMessages',
        }, written);
        // #5616: a row the server refused for good (#5312 split) was NOT written —
        // the batch answers `deterministic`, not `written`, so the caller names the
        // session instead of advancing as if nothing had been lost. The batch's own
        // metrics stay a success: the accepted rows were written and the refused
        // ones are counted in messageRowsRefused (the #5312 contract).
        // #5616 review (23/12): `refused > 0` is what makes it a refusal. Rows the
        // split only HELD (budget spent, refused = 0) are a success carrying their
        // own count — the session is not named refused for good, and the caller
        // does not freeze its cursor on them (it would never move again).
        if (splitRefusal) {
          const held = splitRefusal.held > 0 ? splitRefusal.held : undefined;
          if (splitRefusal.refused > 0) {
            return {
              ok: false,
              reason: 'deterministic',
              detail: splitRefusal.detail,
              ...(held !== undefined ? { held } : {}),
            } satisfies UnifiedStoreWriteOutcome;
          }
          if (held !== undefined) {
            return { ok: true, reason: 'written', held } satisfies UnifiedStoreWriteOutcome;
          }
        }
      } finally {
        client.release();
        // Never throws (`countSubstituted`): it cannot keep the client from being released above.
        this.countWritten(written, 'upsertMessages');
      }
    }, rows.length);
  }

  /**
   * rx#6061 — raise the header's announced count to what the store holds for
   * the conversation, when it announces less. A header written through
   * `upsertConversationOnly` applies the same rule as it is written
   * (`upsertConversationRow`), to the rows stored BEFORE it; this is for the
   * writers that add rows after it (the dual-write of a windowed skeleton) or
   * without it (the heal of a frozen end, #5266), whose sessions would otherwise
   * keep the count of their last skeleton refresh (2 162 for 46 099 rows).
   *
   * Resolves with the count the header announces once raised; null when the
   * header already announced at least the stored rows, or when the store did
   * not answer. Never rejects.
   */
  async raiseHeaderMessageCount(taskId: string): Promise<number | null> {
    return this.withRetryGeneric<number | null>(
      'raiseHeaderMessageCount',
      async () => {
        if (!this.pool) await this.init(); // #2816: no path calls init() explicitly — self-init on first use
        if (!this.pool) throw new Error('Pool not initialized');
        const client = await this.pool.connect();
        try {
          const { rows } = await client.query(
            `${PgUnifiedStoreWriter.HEADER_TOP_CTE}
             UPDATE conversations c
                SET msg_count = top.n,
                    metadata = CASE WHEN c.metadata ? 'messageCount'
                                     THEN jsonb_set(c.metadata, '{messageCount}', to_jsonb(top.n)) - 'partialRead'
                                     ELSE c.metadata END
               FROM top
              WHERE c.task_id = $1 AND top.n > c.msg_count
             RETURNING c.msg_count`,
            [taskId]
          );
          const raised = rows?.[0]?.msg_count;
          return typeof raised === 'number' ? raised : null;
        } finally {
          client.release();
        }
      },
      () => null,
      () => null,
    );
  }

  /**
   * #5266 — the store's message range for these tasks, with the header's
   * last_ts (the frozen-end signature).
   *
   * Reader semantics: throws on failure, like `listRooSyncMessageIds` — the
   * heal must be able to tell "the store says where the range ends" from "the
   * store did not answer".
   */
  async readMessageRanges(taskIds: string[]): Promise<UnifiedStoreMessageRange[]> {
    if (taskIds.length === 0) return [];
    if (!this.pool) await this.init(); // #2816: no path calls init() explicitly — self-init on first use
    if (!this.pool) throw new Error('Pool not initialized');
    const client = await this.pool.connect();
    try {
      const { rows } = await client.query(
        `SELECT c.task_id,
                COUNT(m.seq)::int AS rows,
                COALESCE(MAX(m.seq), 0)::int AS max_seq,
                COALESCE(MIN(m.seq), 0)::int AS min_seq,
                MIN(m.ts) AS first_msg_ts,
                MAX(m.ts) AS last_msg_ts,
                c.last_ts AS header_last_ts,
                c.msg_count AS header_msg_count
           FROM conversations c
           LEFT JOIN messages m ON m.task_id = c.task_id
          WHERE c.task_id = ANY($1::text[])
          GROUP BY c.task_id, c.last_ts, c.msg_count`,
        [taskIds]
      );
      return (rows ?? []).map((r: Record<string, unknown>) => ({
        task_id: String(r.task_id),
        rows: Number(r.rows),
        max_seq: Number(r.max_seq),
        min_seq: Number(r.min_seq),
        first_msg_ts: r.first_msg_ts ? new Date(r.first_msg_ts as string).toISOString() : null,
        last_msg_ts: r.last_msg_ts ? new Date(r.last_msg_ts as string).toISOString() : null,
        header_last_ts: r.header_last_ts ? new Date(r.header_last_ts as string).toISOString() : null,
        header_msg_count: r.header_msg_count === null || r.header_msg_count === undefined
          ? null
          : Number(r.header_msg_count),
      }));
    } finally {
      client.release();
    }
  }

  /** #5266 — the last `limit` rows of a task by seq, ascending: the heal's anchor. */
  async readMessageTail(taskId: string, limit: number): Promise<MessageRow[]> {
    if (limit <= 0) return [];
    if (!this.pool) await this.init(); // #2816: self-init on first use
    if (!this.pool) throw new Error('Pool not initialized');
    const client = await this.pool.connect();
    try {
      const { rows } = await client.query(
        `SELECT task_id, message_id, seq, role, content, tool_calls, ts
           FROM messages
          WHERE task_id = $1
          ORDER BY seq DESC
          LIMIT $2`,
        [taskId, limit]
      );
      return (rows ?? []).map((r: Record<string, unknown>) => PgUnifiedStoreWriter.toMessageRow(r)).reverse();
    } finally {
      client.release();
    }
  }

  /**
   * #5266 — the stored rows of a task at these instants, at or below `maxSeq`,
   * whatever their distance from the top: what tells the heal that a transcript
   * row past the anchor is already stored deeper than its tail reaches.
   */
  async readMessagesAt(taskId: string, stamps: string[], maxSeq: number): Promise<MessageRow[]> {
    if (stamps.length === 0) return [];
    if (!this.pool) await this.init(); // #2816: self-init on first use
    if (!this.pool) throw new Error('Pool not initialized');
    const client = await this.pool.connect();
    try {
      return await this.readStoredAt(client, taskId, stamps, maxSeq);
    } finally {
      client.release();
    }
  }

  /**
   * #5266 — the rows of a task inside a closed seq range, as a bounded
   * summary: the count and the two boundary rows.
   *
   * The heal writes at absolute positions and reads back what it planned to
   * write: the row count of the whole task cannot tell the heal's rows from
   * another writer's, and the two boundaries are enough to tell the heal's
   * rows from rows that merely occupy the same seqs.
   */
  async readMessageSeqRange(taskId: string, fromSeq: number, toSeq: number): Promise<UnifiedStoreSeqRange> {
    if (toSeq < fromSeq) return { rows: 0, first: null, last: null };
    if (!this.pool) await this.init(); // #2816: self-init on first use
    if (!this.pool) throw new Error('Pool not initialized');
    const client = await this.pool.connect();
    try {
      const { rows } = await client.query(
        `SELECT COUNT(*)::int AS rows,
                MIN(seq) AS first_seq,
                MAX(seq) AS last_seq
           FROM messages
          WHERE task_id = $1 AND seq >= $2 AND seq <= $3`,
        [taskId, fromSeq, toSeq]
      );
      const summary = (rows ?? [])[0] as Record<string, unknown> | undefined;
      if (!summary) return { rows: 0, first: null, last: null };
      const count = Number(summary.rows);
      if (!Number.isFinite(count) || count === 0) return { rows: 0, first: null, last: null };
      const [first, last] = await Promise.all([
        this.readMessageSeqRow(client, taskId, Number(summary.first_seq)),
        this.readMessageSeqRow(client, taskId, Number(summary.last_seq)),
      ]);
      return { rows: count, first, last };
    } finally {
      client.release();
    }
  }

  /**
   * #5303 — the INNER holes of a task's message rows, ordered by seq: closed
   * ranges no row holds, strictly between two stored rows.
   *
   * A hole is `seq + 1 .. next_seq - 1` wherever the next stored seq is more
   * than one away; the top's missing end is not a hole (there is no next stored
   * row after it), it belongs to the heal of #5266. `LEAD` resolves both
   * neighbours in one indexed pass over the task's PK prefix.
   *
   * Reader semantics: throws on failure, like `readMessageSeqRange` — the
   * filler must be able to tell "the store says this hole exists" from "the
   * store did not answer".
   */
  async readMessageSeqGaps(taskId: string): Promise<MessageSeqGap[]> {
    if (!this.pool) await this.init(); // #2816: self-init on first use
    if (!this.pool) throw new Error('Pool not initialized');
    const client = await this.pool.connect();
    try {
      return await this.readInnerHoles(client, taskId);
    } finally {
      client.release();
    }
  }

  /**
   * #5322: the inner holes of a task, read on a GIVEN client — the connection
   * the rows are filtered on. `readMessageSeqGaps` opens its own client; the
   * writer needs the holes of the rows it is deciding about, read just before
   * the insert. Note that `upsertMessages` runs in autocommit: this read and
   * the insert are two statements, not one transaction. A row the store takes
   * in between only SHRINKS a hole — it takes a free seq inside one — so a
   * seq read as "in a hole" stays wrong to write. The other way round does
   * NOT hold: a row written above the stored top without every seq from the
   * top up to it opens a NEW hole around whatever another batch wrote there
   * in between. That is why the rows above the top are held too: the dense run from the
   * stored top (see `selectNewMessageRows`).
   */
  private async readInnerHoles(client: pg.PoolClient, taskId: string): Promise<MessageSeqGap[]> {
    const { rows } = await client.query(
      `SELECT seq + 1 AS gap_from, next_seq - 1 AS gap_to
         FROM (SELECT seq, LEAD(seq) OVER (ORDER BY seq) AS next_seq
                 FROM messages
                WHERE task_id = $1) s
        WHERE next_seq > seq + 1
        ORDER BY seq`,
      [taskId]
    );
    return (rows ?? []).map((r: Record<string, unknown>) => ({
      from: Number(r.gap_from),
      to: Number(r.gap_to),
    }));
  }

  /** #5266 — one row of a task by seq (null when it is absent). */
  private async readMessageSeqRow(
    client: pg.PoolClient,
    taskId: string,
    seq: number
  ): Promise<MessageRow | null> {
    const { rows } = await client.query(
      `SELECT task_id, message_id, seq, role, content, tool_calls, ts
         FROM messages
        WHERE task_id = $1 AND seq = $2
        LIMIT 1`,
      [taskId, seq]
    );
    const row = (rows ?? [])[0] as Record<string, unknown> | undefined;
    return row ? PgUnifiedStoreWriter.toMessageRow(row) : null;
  }

  // ─── RooSync Channel Operations (#3151 Phase A) ────────────────

  async insertRooSyncMessage(row: RooSyncMessageRow): Promise<void> {
    await this.withRetry('insertRooSyncMessage', () => this.insertRooSyncMessageTx(row));
  }

  /**
   * Checked variant (#4596 option a): same INSERT, outcome RETURNED instead
   * of swallowed — the PG-primary send gates its GDrive skip on it. Same
   * pattern as syncRooSyncDashboardChecked (rework #1134): one transaction
   * body, two retry wrappers, so the two can never drift apart.
   *
   * Why: withRetry resolves (never throws) on retry exhaustion and on an open
   * breaker. Measured 01/12 with PG really unreachable: the void insert
   * returned normally after 3 refused attempts, the send read that as "row
   * written" and skipped the GDrive files — the message existed nowhere.
   */
  async insertRooSyncMessageChecked(row: RooSyncMessageRow): Promise<UnifiedStoreWriteOutcome> {
    return this.withRetryResult('insertRooSyncMessage', () => this.insertRooSyncMessageTx(row));
  }

  private async insertRooSyncMessageTx(row: RooSyncMessageRow): Promise<void> {
    if (!this.pool) await this.init();
    if (!this.pool) throw new Error('Pool not initialized');
    const client = await this.pool.connect();
    try {
      const sql = `
        INSERT INTO roosync_messages
          (id, thread_id, from_machine, from_workspace, to_machine, to_workspace,
           subject, body, priority, status, tags, attachment_refs, created_at,
           reply_to, read_by, options)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
        ON CONFLICT (id) DO NOTHING
      `;
      const params = [
        row.id,
        row.thread_id ?? null,
        row.from_machine,
        row.from_workspace,
        row.to_machine,
        row.to_workspace,
        row.subject,
        row.body,
        row.priority,
        row.status,
        // jsonb params must be stringified (pg does not auto-cast objects)
        JSON.stringify(row.tags ?? []),
        JSON.stringify(row.attachment_refs ?? []),
        row.created_at,
        row.reply_to ?? null,
        JSON.stringify(row.read_by ?? []),
        JSON.stringify(row.options ?? {}),
      ];
      await client.query(sql, params);
    } finally {
      client.release();
    }
  }

  /**
   * Ids present at or after `sinceId` (#3292 reconcile). Deliberately NOT
   * wrapped in withRetry: that contract swallows failures (best-effort
   * writes), but the reconcile needs a failed listing to FAIL its run —
   * "PG unreachable" must not be mistaken for "0 ids present". Reader
   * semantics: throws on failure.
   */
  async listRooSyncMessageIds(sinceId: string): Promise<string[]> {
    if (!this.pool) await this.init(); // #2816: no path calls init() explicitly — self-init on first use
    if (!this.pool) throw new Error('Pool not initialized');
    const client = await this.pool.connect();
    try {
      const { rows } = await client.query(
        'SELECT id FROM roosync_messages WHERE id >= $1',
        [sinceId]
      );
      return rows.map((r: { id: string }) => r.id);
    } finally {
      client.release();
    }
  }

  /**
   * Column mapping for {@link RooSyncMessageUpdate}. Driving the SET clause from
   * this table rather than from a chain of `if` blocks is deliberate: the previous
   * shape hard-coded `body` and `attachment_refs` in BOTH the early-return guard and
   * the builder, so adding a field meant editing two places and silently writing
   * nothing if you forgot one. Adding a column here is now the whole change.
   *
   * `jsonb` values are stringified before binding (node-postgres would otherwise
   * send a JS array as a Postgres array literal).
   */
  private static readonly ROOSYNC_MESSAGE_UPDATE_COLUMNS: ReadonlyArray<
    readonly [keyof RooSyncMessageUpdate, string, boolean]
  > = [
    ['body', 'body', false],
    ['attachment_refs', 'attachment_refs', true],
    ['status', 'status', false],
    ['read_at', 'read_at', false],
    ['archived_at', 'archived_at', false],
    ['destroyed_at', 'destroyed_at', false],
    ['destroyed_reason', 'destroyed_reason', false],
    ['reminder_sent_at', 'reminder_sent_at', false],
    // Phase B (#3151) — per-machine broadcast read tracking (migrations/005).
    ['read_by', 'read_by', true],
    // Phase B (#3151, migrations/010) — per-workspace read tracking of
    // machine-wide targets (#3960).
    ['read_by_workspace', 'read_by_workspace', true],
    // Phase D (#3151) — whole-object options replace (acknowledged_at,
    // metadata, TTL fields) from the PG-primary mutation paths.
    ['options', 'options', true],
  ];

  async updateRooSyncMessage(
    id: string,
    fields: RooSyncMessageUpdate
  ): Promise<number> {
    const updates = PgUnifiedStoreWriter.ROOSYNC_MESSAGE_UPDATE_COLUMNS.filter(
      ([key]) => fields[key] !== undefined
    );
    // Nothing to update — skip before self-init (a no-op must not open a connection)
    if (updates.length === 0) return 0;
    let updated = 0;
    await this.withRetry('updateRooSyncMessage', async () => {
      if (!this.pool) await this.init();
      if (!this.pool) throw new Error('Pool not initialized');
      const client = await this.pool.connect();
      try {
        const sets: string[] = [];
        const params: unknown[] = [];
        for (const [key, column, isJson] of updates) {
          const value = fields[key];
          params.push(isJson ? JSON.stringify(value) : value);
          sets.push(`${column} = $${params.length}`);
        }
        params.push(id);
        const result = await client.query(
          `UPDATE roosync_messages SET ${sets.join(', ')} WHERE id = $${params.length}`,
          params as never[]
        );
        updated = result.rowCount ?? 0;
      } finally {
        client.release();
      }
    });
    return updated;
  }

  /**
   * Delete an attachment payload (#3151 Phase A.2, reworked §7.5.2).
   *
   * The counterpart of `insertRooSyncAttachment`, called when `destroyMessage`
   * purges the blob on GDrive. Without it the bytea copy — which is the whole
   * point of D2 — would survive its own destruction, and `destroy_after` would
   * bound nothing again, one storage layer lower.
   *
   * Unlike the other best-effort methods this one THROWS on PG failure and
   * returns the deleted row count: the PG-primary delete path must distinguish
   * "purged" / "already absent" (0) from "PG unreachable" — a breaker-skip
   * silently reported as success would claim a destroyed payload that still
   * exists. Dual-write callers keep their best-effort contract through
   * `runTrackedMirrorOp`, which swallows with a warn.
   */
  async deleteRooSyncAttachment(uuid: string): Promise<number> {
    let deleted = 0;
    const outcome = await this.withRetryResult('deleteRooSyncAttachment', async () => {
      if (!this.pool) await this.init();
      if (!this.pool) throw new Error('Pool not initialized');
      const client = await this.pool.connect();
      try {
        const result = await client.query('DELETE FROM roosync_attachments WHERE id = $1', [uuid]);
        deleted = result.rowCount ?? 0;
      } finally {
        client.release();
      }
    });
    if (!outcome.ok) {
      const detail = 'detail' in outcome ? outcome.detail : 'no detail';
      throw new Error(`deleteRooSyncAttachment ${outcome.reason}: ${detail}`);
    }
    return deleted;
  }

  /**
   * Retention sweep (#3151 Phase D): delete archived rows older than the
   * cutoff, together with their attachment payloads — the bytea copy would
   * otherwise outlive its message forever (destroy purges blobs, archiving
   * does not, and Phase D makes PG the system of record for the channel).
   *
   * Single transaction: a purge that lost its attachment deletes halfway
   * would leave orphan bytea with no row pointing at them, undetectable by
   * any later sweep (the refs live on the deleted row).
   */
  async purgeArchivedRooSyncMessages(retentionDays: number): Promise<number> {
    if (retentionDays <= 0) return 0;
    let purged = 0;
    await this.withRetry('purgeArchivedRooSyncMessages', async () => {
      if (!this.pool) await this.init();
      if (!this.pool) throw new Error('Pool not initialized');
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');
        const { rows } = await client.query(
          `SELECT id, attachment_refs FROM roosync_messages
           WHERE status = 'archived'
             AND archived_at IS NOT NULL
             AND archived_at < now() - ($1 || ' days')::interval`,
          [String(retentionDays)]
        );
        if (rows.length > 0) {
          const uuids = rows.flatMap((r: { attachment_refs: Array<{ uuid: string }> }) =>
            (r.attachment_refs ?? []).map((ref) => ref.uuid)
          );
          for (const uuid of uuids) {
            await client.query('DELETE FROM roosync_attachments WHERE id = $1', [uuid]);
          }
          await client.query(
            'DELETE FROM roosync_messages WHERE id = ANY($1::text[])',
            [rows.map((r: { id: string }) => r.id)]
          );
        }
        await client.query('COMMIT');
        // Count only after COMMIT — withRetry swallows the throw (best-effort
        // contract), so a rolled-back purge must surface as 0, not as the
        // candidate row count.
        purged = rows.length;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    });
    return purged;
  }

  async insertRooSyncAttachment(row: RooSyncAttachmentRow): Promise<void> {
    await this.withRetry('insertRooSyncAttachment', async () => {
      if (!this.pool) await this.init();
      if (!this.pool) throw new Error('Pool not initialized');
      const client = await this.pool.connect();
      try {
        // #3151 §7.5.2 (migration 007): metadata columns ride along when the
        // caller has them; payload-only legacy rows leave them NULL. ON
        // CONFLICT DO NOTHING preserves both shapes — the backfill upsert is
        // the only writer that upgrades metadata of an existing row.
        const sql = `
          INSERT INTO roosync_attachments
            (id, filename, mime, size, sha256, payload,
             uploader_machine, uploader_workspace, message_id, uploaded_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
          ON CONFLICT (id) DO NOTHING
        `;
        await client.query(sql, [
          row.id,
          row.filename,
          row.mime,
          row.size,
          row.sha256,
          row.payload, // pg serializes Buffer to bytea
          row.uploaderMachine ?? null,
          row.uploaderWorkspace ?? null,
          row.messageId ?? null,
          // NOT NULL column: rows without an original timestamp (legacy
          // dual-write callers) fall back to now().
          row.uploadedAt ?? new Date().toISOString(),
        ]);
      } finally {
        client.release();
      }
    });
  }

  // ─── RooSync Dashboard Operations (#3151 Phase C) ──────────────

  /**
   * Transactional sync of one dashboard + its active journal rows.
   *
   * 1. UPSERT `roosync_dashboards` (key) — content/status_json/updated_at,
   *    version optimistic-increment.
   * 2. Batch-upsert journal rows on (dashboard_key, message_id) — INSERT for
   *    new appends, DO UPDATE for content freshness of known ids. Rows with a
   *    NULL message_id cannot be made idempotent (006 D1) and are skipped.
   *    #5461: ONE row per (dashboard_key, message_id) reaches that statement —
   *    the last one of a key the batch carries twice (see the site).
   * 3. Stamp `archived_at` on active journal rows whose message_id is absent
   *    from the sync set — ONLY when `opts.condensed` is set (the write is a
   *    condensation, the PG equivalent of the GDrive path deleting condensed
   *    messages from the markdown, 006 D3). A plain sync or append never
   *    stamps: its snapshot can legitimately lag concurrent appends from the
   *    other machines. COALESCE keeps the original stamp if a later
   *    condensation re-archives.
   *
   * Everything in ONE transaction so a crash between the row upsert and the
   * journal reconciliation cannot leave a dashboard whose content claims a
   * message set the journal disagrees with.
   */
  async syncRooSyncDashboard(
    row: RooSyncDashboardRow,
    messages: RooSyncDashboardMessageRow[],
    opts?: { backfill?: boolean; condensed?: boolean }
  ): Promise<void> {
    // #5330: the dashboard row + its messages, counted like a conversation bundle
    // #5461: the dashboard key travels to the refusal line
    await this.withRetry('syncRooSyncDashboard', () =>
      this.syncRooSyncDashboardTx(row, messages, opts), 1 + messages.length, row.key);
  }

  /**
   * Checked variant (rework #1134, review ask 2): the outcome is returned
   * instead of swallowed, so a caller about to take an irreversible decision
   * on "PG holds this now" can verify it. Same transaction, same idempotency —
   * safe to call after the legacy void path already ran the same payload.
   */
  async syncRooSyncDashboardChecked(
    row: RooSyncDashboardRow,
    messages: RooSyncDashboardMessageRow[],
    opts?: { backfill?: boolean; condensed?: boolean }
  ): Promise<UnifiedStoreWriteOutcome> {
    return this.withRetryResult('syncRooSyncDashboard', () =>
      this.syncRooSyncDashboardTx(row, messages, opts), 1 + messages.length, row.key);
  }

  private async syncRooSyncDashboardTx(
    row: RooSyncDashboardRow,
    messages: RooSyncDashboardMessageRow[],
    opts?: { backfill?: boolean; condensed?: boolean }
  ): Promise<UnifiedStoreWriteOutcome | void> {
    // Backfill mode: pure INSERT DO NOTHING everywhere, no archive stamping —
    // see the interface doc. A file snapshot racing a live sync must never
    // overwrite fresher PG state or archive live messages.
    const backfill = opts?.backfill === true;
    // Condensation write: the only caller allowed to stamp archived_at — see
    // the interface doc and the stamp block below.
    const condensed = opts?.condensed === true;
    {
      if (!this.pool) await this.init();
      if (!this.pool) throw new Error('Pool not initialized');
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');

        // #4596 (ii) retired-skip — an ACTIVE retirement mark (#3782) means
        // this key was merged into another: NO write path (reconcile backfill,
        // archive heal, live sync, condensation) may persist under it anymore.
        // One indexed lookup inside the SAME transaction; a found mark commits
        // the (empty) transaction and returns the named no-op — the checked
        // caller distinguishes it from 'written', the void caller just stops.
        // `roosync_dashboard merge` stays the one writer allowed near retired
        // keys (it re-marks via retireDashboardKeyChecked), and handleMerge
        // refuses a retired TARGET up front so an union never lands on a key
        // whose PG half would silently skip it.
        const retiredMark = await client.query(
          `SELECT 1 FROM roosync_dashboard_retirements
           WHERE source_key = $1 AND lifted_at IS NULL
           LIMIT 1`,
          [row.key]
        );
        if (retiredMark.rows.length > 0) {
          await client.query('COMMIT');
          return { ok: true, reason: 'retired-skip' };
        }

        await client.query(
          `INSERT INTO roosync_dashboards
             (key, type, machine_id, workspace, content, status_json, updated_at, version)
           VALUES ($1, $2, $3, $4, $5, $6, NOW(), 1)
           ${backfill
             ? 'ON CONFLICT (key) DO NOTHING'
             : `ON CONFLICT (key) DO UPDATE SET
             type = EXCLUDED.type,
             machine_id = EXCLUDED.machine_id,
             workspace = EXCLUDED.workspace,
             content = EXCLUDED.content,
             status_json = EXCLUDED.status_json,
             updated_at = NOW(),
             version = roosync_dashboards.version + 1`}`,
          [
            row.key,
            row.type,
            row.machine_id,
            row.workspace,
            row.content,
            JSON.stringify(row.status_json),
          ]
        );

        // Only rows with a message_id participate — see method doc (006 D1).
        const withId = messages.filter(m => m.message_id !== null);
        // #5461 — ONE row per conflict key. The statement below proposes each
        // key to `ON CONFLICT (dashboard_key, message_id) DO UPDATE` at most
        // once, or PostgreSQL refuses it whole: « ON CONFLICT DO UPDATE command
        // cannot affect row a second time » (SQLSTATE 21000) — the dashboard
        // row with it, the whole transaction, at every retry. The LAST
        // occurrence of a key is kept, at the place of its first: the newest
        // state of the message, the order of the batch.
        // The key is the pair AS PRINTED (a template literal): an id that
        // reaches this method as a number (5) and its string form ('5') are
        // ONE key — `$2::text[]` would hand both to the server as '5', and
        // the conflict target holds that once. By contract the id is always
        // a string (`RooSyncDashboardMessageRow.message_id`); a number is a
        // caller that breaks the type, and the row it brought is counted
        // like any dropped duplicate.
        const byKey = new Map<string, RooSyncDashboardMessageRow>();
        for (const m of withId) byKey.set(`${m.dashboard_key}\u0000${m.message_id}`, m);
        const syncable = Array.from(byKey.values());
        if (syncable.length > 0) {
          await client.query(
            `INSERT INTO roosync_dashboard_messages
               (dashboard_key, message_id, author_machine, author_workspace,
                content, tags, team_stage, reply_to, acknowledged_at, created_at)
             SELECT * FROM UNNEST(
               $1::text[], $2::text[], $3::text[], $4::text[],
               $5::text[], $6::jsonb[], $7::text[], $8::text[], $9::jsonb[], $10::timestamptz[]
             )
             ${backfill
               ? 'ON CONFLICT (dashboard_key, message_id) DO NOTHING'
               : `ON CONFLICT (dashboard_key, message_id) DO UPDATE SET
               content = EXCLUDED.content,
               tags = EXCLUDED.tags,
               team_stage = EXCLUDED.team_stage,
               reply_to = EXCLUDED.reply_to,
               acknowledged_at = EXCLUDED.acknowledged_at`}`,
            [
              syncable.map(m => m.dashboard_key),
              syncable.map(m => m.message_id),
              syncable.map(m => m.author_machine),
              syncable.map(m => m.author_workspace),
              syncable.map(m => m.content),
              // #4003/#1280 — tags threaded to the live path (was a constant
              // '[]' bind: every row stored empty regardless of the mapper).
              syncable.map(m => JSON.stringify(m.tags ?? [])),
              syncable.map(m => m.team_stage),
              syncable.map(m => m.reply_to),
              syncable.map(m => (m.acknowledged_at ? JSON.stringify(m.acknowledged_at) : null)),
              syncable.map(m => m.created_at),
            ]
          );
        }

        // Condensation stamp — ONLY on a condensation write (`opts.condensed`,
        // threaded from applyCondensedWithMerge). On GDrive, condensation is
        // the sole operation that removes intercom messages, so a plain sync
        // or append must never archive rows absent from a snapshot that can
        // legitimately lag concurrent appends from the other machines.
        // Skipped in backfill mode — an old file snapshot must not archive
        // messages a live sync just wrote.
        if (condensed && !backfill) {
          const currentIds = syncable.map(m => m.message_id);
          await client.query(
            `UPDATE roosync_dashboard_messages
             SET archived_at = COALESCE(archived_at, NOW())
             WHERE dashboard_key = $1
               AND archived_at IS NULL
               AND message_id IS NOT NULL
               AND NOT (message_id = ANY($2))`,
            [row.key, currentIds.length > 0 ? currentIds : ['__none__']]
          );
        }

        await client.query('COMMIT');
        // #5461: counted and named once committed — a sync the server refused,
        // or rolled back, dropped nothing it kept.
        this.countDashboardDuplicates(row.key, withId.length - syncable.length, syncable.length);
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {}); // swallow rollback error
        throw err;
      } finally {
        client.release();
      }
    }
  }

  // ─── #5148 — pinned dashboard blocks ───────────────────────────

  /**
   * Write (or remove) one lane's pinned block as a BORN-ARCHIVED journal row.
   *
   * Why born archived: the live set is `archived_at IS NULL`. Condensation reads
   * that set, regenerates the status from it and stamps only rows in it — so a
   * pinned row is invisible to every condensation by construction (byte for
   * byte) while the census (archived predicate) keeps the whole trace history.
   *
   * The advisory lock makes the caps true across seats: without it two lanes
   * could both pass "total + mine ≤ cap" and land over it. Everything else is
   * single-statement and idempotent (the trace id is unique).
   */
  async writeRooSyncPinnedBlock(input: RooSyncPinnedBlockInput): Promise<RooSyncPinnedWriteOutcome> {
    return this.withRetryGeneric<RooSyncPinnedWriteOutcome>(
      'writeRooSyncPinnedBlock',
      () => this.writeRooSyncPinnedBlockTx(input),
      (reason, detail) => ({ ok: false, reason: 'error', detail: `${reason}: ${detail}`, heads: null }),
      () => ({ ok: true, reason: 'written', heads: null }),
    );
  }

  private async writeRooSyncPinnedBlockTx(input: RooSyncPinnedBlockInput): Promise<RooSyncPinnedWriteOutcome> {
    if (!this.pool) await this.init();
    if (!this.pool) throw new Error('Pool not initialized');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`roosync-pinned:${input.dashboardKey}`]);

      // Same retired-skip contract as every dashboard write (#4596 (ii)): a
      // merged-away key takes no new rows, and the caller is told so.
      const retiredMark = await client.query(
        `SELECT 1 FROM roosync_dashboard_retirements
         WHERE source_key = $1 AND lifted_at IS NULL
         LIMIT 1`,
        [input.dashboardKey]
      );
      if (retiredMark.rows.length > 0) {
        await client.query('COMMIT');
        return { ok: false, reason: 'retired-skip', detail: `clé retirée (#3782) : ${input.dashboardKey}`, heads: null };
      }

      const exists = await client.query(
        `SELECT 1 FROM roosync_dashboards WHERE key = $1 LIMIT 1`,
        [input.dashboardKey]
      );
      if (exists.rows.length === 0) {
        await client.query('COMMIT');
        return { ok: false, reason: 'dashboard-absent', detail: `aucune ligne PG pour ${input.dashboardKey}`, heads: null };
      }

      const heads = await this.readPinnedHeads(client, input.dashboardKey);
      const laneHead = heads.find(h => h.author_machine === input.machine && h.author_workspace === input.workspace);
      const blockBytes = Buffer.byteLength(input.content, 'utf8');
      const otherBytes = heads
        .filter(h => !(h.author_machine === input.machine && h.author_workspace === input.workspace))
        .reduce((sum, h) => sum + Buffer.byteLength(h.content, 'utf8'), 0);
      const afterBytes = otherBytes + blockBytes;

      if (input.content === '' && !laneHead) {
        // Removing a block that does not exist is a no-op, not a trace row.
        await client.query('COMMIT');
        return { ok: true, reason: 'unchanged', blockBytes: 0, dashboardBytes: otherBytes, heads };
      }

      // ms#2097 review A: an identical re-post on a head already flagged stale writes
      // a fresh head (at most one row per stale period per lane), so confirming a
      // block lifts the flag. Same floor-of-days rule as the reader's ageDays.
      const headStale =
        !!laneHead && input.staleDays !== undefined &&
        Math.floor(Math.max(0, Date.now() - new Date(laneHead.created_at).getTime()) / 86_400_000) >= input.staleDays;
      if (laneHead && laneHead.content === input.content && !headStale) {
        await client.query('COMMIT');
        return { ok: true, reason: 'unchanged', blockBytes, dashboardBytes: otherBytes + Buffer.byteLength(laneHead.content, 'utf8'), heads };
      }

      // Caps: refusal names the numbers, nothing is written.
      // #5057 — the block cap does not force an existing block to shrink: a
      // lane already above it may rewrite up to its current size. It never grows
      // through that clause (cap = max(limit, size of the lane's existing block)).
      const laneHeadBytes = Buffer.byteLength(laneHead?.content ?? '', 'utf8');
      const laneCap = Math.max(input.maxBlockBytes, laneHeadBytes);
      if (blockBytes > laneCap) {
        await client.query('COMMIT');
        return {
          ok: false,
          reason: 'cap-block',
          detail: `bloc ${blockBytes} octets > limite ${laneCap} (ROOSYNC_PINNED_BLOCK_MAX_BYTES${laneCap > input.maxBlockBytes ? ', ou taille du bloc existant de la lane' : ''})`,
          blockBytes,
          dashboardBytes: otherBytes + laneHeadBytes,
          heads,
        };
      }
      // ms#2097 review N1: a removal can only lower the total — never refuse it, even
      // when the other lanes already sit over a cap lowered after they wrote.
      if (input.content !== '' && afterBytes > input.maxDashboardBytes) {
        await client.query('COMMIT');
        return {
          ok: false,
          reason: 'cap-dashboard',
          detail: `total ${afterBytes} octets > limite ${input.maxDashboardBytes} (ROOSYNC_PINNED_DASHBOARD_MAX_BYTES)`,
          blockBytes,
          dashboardBytes: otherBytes + laneHeadBytes,
          heads,
        };
      }

      const tags = input.actorTag ? ['PINNED', input.actorTag] : ['PINNED'];
      const inserted = await client.query(
        `INSERT INTO roosync_dashboard_messages
           (dashboard_key, message_id, author_machine, author_workspace,
            content, tags, team_stage, reply_to, acknowledged_at, created_at, archived_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, NULL, NULL, NULL, NOW(), NOW())
         ON CONFLICT (dashboard_key, message_id) DO NOTHING`,
        [input.dashboardKey, input.messageId, input.machine, input.workspace, input.content, JSON.stringify(tags)]
      );
      // ms#2097 review N2: DO NOTHING keeps the write idempotent, but a trace-id
      // collision would have answered "written" with nothing written. A same-call
      // retry never lands here (its head already matches → `unchanged` above).
      if (inserted.rowCount === 0) {
        await client.query('COMMIT');
        return {
          ok: false,
          reason: 'error',
          detail: `identifiant de trace déjà pris (${input.messageId}) — rien écrit, reposter le bloc`,
          blockBytes,
          dashboardBytes: otherBytes + Buffer.byteLength(laneHead?.content ?? '', 'utf8'),
          heads,
        };
      }
      const after = await this.readPinnedHeads(client, input.dashboardKey);

      await client.query('COMMIT');
      return { ok: true, reason: 'written', blockBytes, dashboardBytes: afterBytes, heads: after };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  private async readPinnedHeads(
    client: pg.PoolClient,
    key: string
  ): Promise<RooSyncPinnedHeadRow[]> {
    const result = await client.query(
      `SELECT DISTINCT ON (author_machine, author_workspace)
              id, message_id, author_machine, author_workspace, content, tags, created_at
       FROM roosync_dashboard_messages
       WHERE dashboard_key = $1
         AND archived_at IS NOT NULL
         AND tags @> '["PINNED"]'::jsonb
         AND message_id LIKE '%:pinned-%'
       ORDER BY author_machine ASC, author_workspace ASC, id DESC`,
      [key]
    );
    return result.rows.map((row: Record<string, unknown>) => ({
      id: Number(row.id),
      message_id: String(row.message_id ?? ''),
      author_machine: String(row.author_machine),
      author_workspace: String(row.author_workspace),
      content: String(row.content ?? ''),
      tags: Array.isArray(row.tags) ? (row.tags as string[]) : [],
      created_at:
        row.created_at instanceof Date
          ? row.created_at.toISOString()
          : String(row.created_at),
    }));
  }

  /**
   * Drop a dashboard row + its journal (FK ON DELETE CASCADE, migrations/002).
   * Called when the GDrive file itself is deleted (handleDelete) — archives on
   * GDrive keep the legacy copy, Phase D keeps GDrive as read-only archive.
   */
  async deleteRooSyncDashboard(key: string): Promise<void> {
    await this.withRetry('deleteRooSyncDashboard', () =>
      this.deleteRooSyncDashboardTx(key));
  }

  /** Checked variant (rework #1134) — outcome returned instead of swallowed. */
  async deleteRooSyncDashboardChecked(key: string): Promise<UnifiedStoreWriteOutcome> {
    return this.withRetryResult('deleteRooSyncDashboard', () =>
      this.deleteRooSyncDashboardTx(key));
  }

  private async deleteRooSyncDashboardTx(key: string): Promise<void> {
    if (!this.pool) await this.init();
    if (!this.pool) throw new Error('Pool not initialized');
    const client = await this.pool.connect();
    try {
      await client.query('DELETE FROM roosync_dashboards WHERE key = $1', [key]);
    } finally {
      client.release();
    }
  }

  // ─── RooSync dashboard retirements (#3782) ───────────────────────

  /**
   * Mark (never DELETE) a source key as retired into `targetKey`. The
   * dashboard + journal rows are left untouched (gel des purges) — only the
   * mark row is written. ON CONFLICT re-marks idempotently and clears any
   * previous lift (a re-merge of the same source refreshes the mark).
   */
  async retireRooSyncDashboardKeyChecked(
    sourceKey: string,
    targetKey: string,
    retiredBy: string
  ): Promise<UnifiedStoreWriteOutcome> {
    return this.withRetryResult('retireRooSyncDashboardKey', async () => {
      if (!this.pool) await this.init();
      if (!this.pool) throw new Error('Pool not initialized');
      await this.pool.query(
        `INSERT INTO roosync_dashboard_retirements (source_key, target_key, retired_by)
         VALUES ($1, $2, $3)
         ON CONFLICT (source_key) DO UPDATE SET
           target_key = EXCLUDED.target_key,
           retired_by = EXCLUDED.retired_by,
           retired_at = NOW(),
           lifted_at = NULL`,
        [sourceKey, targetKey, retiredBy]
      );
    });
  }

  /** Lift an active mark (idempotent — COALESCE keeps the first lift timestamp). */
  async unretireRooSyncDashboardKeyChecked(key: string): Promise<UnifiedStoreWriteOutcome> {
    return this.withRetryResult('unretireRooSyncDashboardKey', async () => {
      if (!this.pool) await this.init();
      if (!this.pool) throw new Error('Pool not initialized');
      await this.pool.query(
        `UPDATE roosync_dashboard_retirements
         SET lifted_at = COALESCE(lifted_at, NOW())
         WHERE source_key = $1 AND lifted_at IS NULL`,
        [key]
      );
    });
  }

  /**
   * #3782 locks-off-Drive — single-shot acquire (no retry loop: latency matters
   * on the append path, and the store wrapper turns any error into
   * 'unavailable' so the caller falls back to its machine-local lock).
   * Steal compares against the single PG clock — no cross-machine skew.
   */
  async tryAcquireRooSyncDashboardLock(
    lockKey: string,
    holderJson: string,
    ttlMs: number
  ): Promise<RooSyncLockAcquireStatus> {
    if (!this.pool) await this.init();
    if (!this.pool) throw new Error('Pool not initialized');
    const insert = await this.pool.query(
      `INSERT INTO roosync_dashboard_locks (lock_key, holder, acquired_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (lock_key) DO NOTHING`,
      [lockKey, holderJson]
    );
    if (insert.rowCount && insert.rowCount > 0) return 'acquired';
    const steal = await this.pool.query(
      `UPDATE roosync_dashboard_locks
       SET holder = $2::jsonb, acquired_at = NOW()
       WHERE lock_key = $1
         AND acquired_at < NOW() - ($3::double precision * interval '1 millisecond')`,
      [lockKey, holderJson, ttlMs]
    );
    return steal.rowCount && steal.rowCount > 0 ? 'acquired' : 'held';
  }

  /** #3782 — release only if still owned by this exact holder payload. */
  async releaseRooSyncDashboardLock(
    lockKey: string,
    holderJson: string,
    opts?: { beaconTwin?: true }
  ): Promise<void> {
    if (!this.pool) await this.init();
    if (!this.pool) throw new Error('Pool not initialized');
    // #5359 — the beacon-declared twin: the same holder plus `beacon` (the
    // form the row carries once its beacon is armed).
    const ownerMatch = opts?.beaconTwin
      ? `(holder = $2::jsonb OR holder = ($2::jsonb || '{"beacon":true}'::jsonb))`
      : 'holder = $2::jsonb';
    await this.pool.query(
      `DELETE FROM roosync_dashboard_locks WHERE lock_key = $1 AND ${ownerMatch}`,
      [lockKey, holderJson]
    );
  }

  /**
   * Stall diagnostics (web2 05/10) — read-only peek at the lock row: holder
   * payload + server-clock acquired_at, for the lock AGE surfaced at
   * condensationStalled='lock-held'. Single-shot, no retry loop (same policy
   * as the acquire): a failed read just omits the age, the stall stays visible.
   *
   * #5359 — `ageMs` is measured ON the PG clock (NOW() - acquired_at): the
   * local clock of the reader may sit minutes away, and a lock age read
   * across clocks is exactly what made the 12/12 stall unreadable.
   */
  async readRooSyncDashboardLock(
    lockKey: string
  ): Promise<{ holder: unknown; acquiredAt: string; ageMs?: number } | null> {
    if (!this.pool) await this.init();
    if (!this.pool) throw new Error('Pool not initialized');
    const res = await this.pool.query(
      `SELECT holder, acquired_at,
              (EXTRACT(EPOCH FROM (NOW() - acquired_at)) * 1000)::double precision AS age_ms
         FROM roosync_dashboard_locks
        WHERE lock_key = $1`,
      [lockKey]
    );
    const row = res.rows?.[0] as
      | { holder?: unknown; acquired_at?: Date | string; age_ms?: number | string }
      | undefined;
    if (!row || row.acquired_at == null) return null;
    const acquiredAt =
      row.acquired_at instanceof Date ? row.acquired_at.toISOString() : String(row.acquired_at);
    const ageMs = Number(row.age_ms);
    return { holder: row.holder, acquiredAt, ...(Number.isFinite(ageMs) ? { ageMs } : {}) };
  }

  // ─── #5359 — liveness beacon of a held lock row ────────────────────────────
  //
  // Measured 12/12 (roo-extensions#5359): a condense lock HELD by a holder
  // that died with its host kept every writer out until the TTL steal, and
  // `workspace-Maintenance` stayed at 112–121 % of the hard cap for ~3 h 30
  // (its `lastCondensedAt` frozen since 17:30:29Z). The row itself cannot
  // say whether its holder is alive: it carries a payload and a timestamp.
  //
  // The beacon closes that gap with the primitive PG already offers: a
  // SESSION-level advisory lock, released by the server the moment its
  // session ends — a process that dies takes its advisory lock with it. The
  // holder keeps one session checked out for the whole hold; a writer that
  // finds the row held probes the advisory lock: taken ⇒ nobody is alive
  // ⇒ the row is reclaimable NOW instead of at the TTL.

  /**
   * #5359 — arm the beacon of one acquisition: a dedicated session takes the
   * session-level advisory lock and STAYS checked out until release.
   */
  async armRooSyncDashboardLockBeacon(lockKey: string, holderJson: string): Promise<boolean> {
    if (!this.pool) await this.init();
    if (!this.pool) return false;
    const beaconKey = beaconKeyOf(lockKey, holderJson);
    const existing = this.lockBeacons.get(beaconKey);
    if (existing) return (await existing) !== null;
    const arming = this.armBeacon(beaconKey, lockKey, holderJson);
    this.lockBeacons.set(beaconKey, arming);
    return (await arming) !== null;
  }

  /** #5359 — open the beacon session and take the advisory lock. */
  private async armBeacon(
    beaconKey: string,
    lockKey: string,
    holderJson: string
  ): Promise<pg.PoolClient | null> {
    let client: pg.PoolClient | null = null;
    try {
      const pool = this.getBeaconPool();
      client = await pool.connect();
      // The session idles, checked out, for minutes. A backend that dies
      // (termination, restart, network) is reported as an 'error' event on the
      // client: unlistened, it is an uncaught exception that takes the whole
      // process down (measured on a real store). Attached FIRST, before the
      // first query, so a backend killed in that window cannot escape as an
      // uncaught exception. Its lock died with it, which is exactly what the
      // next probe must read — nothing to recover here.
      //
      // `warn`, not `debug`: this is the holder's own signal that it will now
      // read as "gone" to every other writer. A "gone" verdict can be WRONG
      // on a live holder — a beacon session dies while its holder lives (PG
      // restart, a network cut longer than the keepalive, a laptop asleep,
      // `pg_terminate_backend`), and then the next writer takes the row while
      // this one still runs: two condense passes, the class of cost a TTL
      // steal already carries.
      client.on('error', (err: Error) => {
        getLogger().warn('lock beacon session lost — this holder now reads as gone (#5359)', {
          lockKey,
          error: err?.message ?? String(err),
        });
      });
      const res = await client.query(ROOSYNC_LOCK_BEACON_TRY_SQL, [
        ROOSYNC_LOCK_BEACON_CLASSID,
        lockKey,
        holderAcquiredAt(holderJson),
      ]);
      if (res.rows?.[0]?.ok !== true) {
        // Someone else already holds this acquisition's advisory lock: this
        // process is NOT the holder — no beacon, no false liveness.
        client.release(true);
        return null;
      }
      // A host that vanishes (power loss, VM crash) leaves its backend — and
      // with it the advisory lock — alive until the kernel's own keepalive,
      // hours by default. Short keepalives on THIS session make PG drop it
      // within ~30 s of the peer going silent: a dead host then reads as gone.
      await client.query(ROOSYNC_LOCK_BEACON_KEEPALIVE_SQL).catch(() => {});
      return client;
    } catch (err) {
      if (client) client.release(true);
      getLogger().debug('lock beacon arm failed — the TTL bound stays the only reclaim (#5359)', {
        lockKey,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  /**
   * #5359 — drop the beacon of the acquisition described by `holderJson`.
   * Waits for an arm still in flight (a release that overtakes its own arm
   * must not leak the session), then unlocks and destroys the session:
   * destroying it guarantees PG drops the advisory lock, even when the unlock
   * could not be sent.
   */
  async releaseRooSyncDashboardLockBeacon(lockKey: string, holderJson: string): Promise<void> {
    const beaconKey = beaconKeyOf(lockKey, holderJson);
    const arming = this.lockBeacons.get(beaconKey);
    if (!arming) return;
    this.lockBeacons.delete(beaconKey);
    const client = await arming.catch(() => null);
    if (!client) return;
    try {
      await client.query(ROOSYNC_LOCK_BEACON_UNLOCK_SQL, [
        ROOSYNC_LOCK_BEACON_CLASSID,
        lockKey,
        holderAcquiredAt(holderJson),
      ]);
    } catch {
      // The session is gone: PG already dropped the lock with it.
    }
    client.release(true);
  }

  /** #5359 — set `beacon` on the row this holder still owns (compare-and-set). */
  async declareRooSyncDashboardLockBeacon(lockKey: string, holderJson: string): Promise<boolean> {
    if (!this.pool) await this.init();
    if (!this.pool) return false;
    const res = await this.pool.query(
      `UPDATE roosync_dashboard_locks
         SET holder = holder || '{"beacon":true}'::jsonb
       WHERE lock_key = $1 AND holder = $2::jsonb`,
      [lockKey, holderJson]
    );
    return (res.rowCount ?? 0) > 0;
  }

  /**
   * #5359 — is a live session holding the beacon of the row's holder?
   * 'gone' = the probe TOOK the advisory lock (nobody held it — the holder's
   * session ended), 'alive' = someone holds it, 'unknown' = no opinion.
   */
  async probeRooSyncDashboardLockHolder(
    lockKey: string,
    holderJson: string
  ): Promise<RooSyncLockHolderLiveness> {
    if (!this.pool) await this.init();
    if (!this.pool) return 'unknown';
    let client: pg.PoolClient | null = null;
    try {
      client = await this.pool.connect();
      const res = await client.query(ROOSYNC_LOCK_BEACON_TRY_SQL, [
        ROOSYNC_LOCK_BEACON_CLASSID,
        lockKey,
        holderAcquiredAt(holderJson),
      ]);
      if (res.rows?.[0]?.ok !== true) {
        client.release();
        return 'alive';
      }
      // The probe took it: the holder is gone. Give the lock straight back —
      // the probe session must not become the new holder.
      try {
        const unlock = await client.query(ROOSYNC_LOCK_BEACON_UNLOCK_SQL, [
          ROOSYNC_LOCK_BEACON_CLASSID,
          lockKey,
          holderAcquiredAt(holderJson),
        ]);
        // Back to the pool only once this session provably holds no advisory
        // lock any more.
        client.release(unlock.rows?.[0]?.unlocked === true ? undefined : true);
      } catch {
        client.release(true);
      }
      return 'gone';
    } catch (err) {
      if (client) client.release(true);
      getLogger().debug('lock beacon probe failed — no opinion (#5359)', {
        lockKey,
        error: err instanceof Error ? err.message : String(err),
      });
      return 'unknown';
    }
  }

  /**
   * #5359 — take the row from a holder proven gone: compare-and-set on the
   * very row that was probed (`expectedHolderJson`).
   */
  async reclaimRooSyncDashboardLock(
    lockKey: string,
    holderJson: string,
    expectedHolderJson: string
  ): Promise<boolean> {
    if (!this.pool) await this.init();
    if (!this.pool) return false;
    const res = await this.pool.query(
      `UPDATE roosync_dashboard_locks
         SET holder = $2::jsonb, acquired_at = NOW()
       WHERE lock_key = $1
         AND holder = $3::jsonb`,
      [lockKey, holderJson, expectedHolderJson]
    );
    return (res.rowCount ?? 0) > 0;
  }

  /** #5359 — the beacon pool: small, dedicated, and never the writer pool's. */
  private getBeaconPool(): pg.Pool {
    if (this.beaconPool) return this.beaconPool;
    this.beaconPool = new pg.Pool({
      connectionString: this.config.connectionString,
      // A beacon session is held for MINUTES: the pool must be able to carry
      // the concurrent holds of one host (one per dashboard in flight).
      max: this.config.lockBeaconPoolMax ?? 3,
      // A beacon is not worth a long wait: past this budget the arm gives up
      // and the TTL bound stays the only reclaim.
      connectionTimeoutMillis: 5000,
      idleTimeoutMillis: this.config.idleTimeoutMillis ?? 30000,
      // #5359 — the beacon sessions are the ones an operator must SEE in
      // pg_stat_activity: a lock row without its session is a dead holder.
      application_name: pgApplicationName('lock-beacon'),
    });
    this.beaconPool.on('error', err => {
      console.warn('[PgUnifiedStoreWriter] Idle beacon pool client error — pool stays usable', err?.message ?? err);
    });
    return this.beaconPool;
  }

  /**
   * Targeted archival of explicit journal rows (#3151-D gate — the reconcile
   * archival pass). Single atomic UPDATE, no transaction needed. The
   * `archived_at IS NULL` predicate both makes it idempotent and makes
   * rowCount the honest "newly archived" count — COALESCE inside SET keeps
   * the first stamp if a live condensation raced us on the same row.
   */
  async archiveRooSyncDashboardMessages(key: string, messageIds: string[]): Promise<number> {
    if (messageIds.length === 0) return 0;
    let archived = 0;
    await this.withRetry('archiveRooSyncDashboardMessages', async () => {
      if (!this.pool) await this.init();
      if (!this.pool) throw new Error('Pool not initialized');
      const result = await this.pool.query(
        `UPDATE roosync_dashboard_messages
         SET archived_at = COALESCE(archived_at, NOW())
         WHERE dashboard_key = $1
           AND message_id = ANY($2)
           AND archived_at IS NULL`,
        [key, messageIds]
      );
      archived = result.rowCount ?? 0;
    }, messageIds.length);
    return archived;
  }

  // ─── Query Helpers ────────────────────────────────────────────

  // ─── NUL sanitization (#3342) ─────────────────────────────────

  /**
   * PostgreSQL `text` rejects the NUL byte (0x00) — "invalid byte sequence
   * for encoding UTF8: 0x00" — while JS strings (claude-code transcripts,
   * tool results) can legitimately carry it. This is the single choke point
   * at the writer boundary: every raw string bound to a text column passes
   * through here and gets NUL replaced with U+FFFD (replacement character).
   *
   * The transformation is lossy and documented: persisted content may differ
   * from source input by NUL → U+FFFD substitutions, and only by that.
   *
   * JSON-bound values are NOT safe by construction (#5294): JSON.stringify
   * writes NUL as the escape \u0000, and PostgreSQL `jsonb` rejects that escape
   * ("unsupported Unicode escape sequence") — one NUL in one row fails the
   * whole batched INSERT (outside a transaction, the per-row fallback of #5312
   * then writes the other rows). Two binds therefore go through `jsonbSafe`,
   * which applies the same substitution to every string value and every object
   * key before serialization: `messages.tool_calls` (transcript tool inputs and
   * results, #5294) and the header `conversations.metadata` (#5303). The other
   * jsonb binds (dashboard status, RooSync tags, payloads) have not been
   * observed carrying NUL.
   */
  private static readonly NUL_RE = /\x00/g;
  private static readonly NUL_REPLACEMENT = '\uFFFD';
  /**
   * #5303: a UTF-16 surrogate without its partner (an emoji cut in half by a
   * truncation). JSON.stringify writes it as the escape `\udXXX`, which
   * JSON.parse reads back without complaint and PostgreSQL `jsonb` rejects
   * ("Unicode low surrogate must follow a high surrogate") \u2014 failing the whole
   * batched INSERT, like NUL. A `text` bind does not have this problem: the
   * driver encodes the string as UTF-8, which already turns it into U+FFFD.
   */
  private static readonly LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

  private sanitizeText<T extends string | null | undefined>(value: T): T {
    if (value === null || value === undefined) return value;
    if (!value.includes('\x00')) return value;
    if (!this.nulWarned) {
      this.nulWarned = true;
      console.warn(
        '[PgUnifiedStoreWriter] NUL byte(s) found in payload — replacing with U+FFFD to satisfy PostgreSQL text (#3342). Subsequent occurrences counted in metrics.nulSanitized.'
      );
    }
    this.metrics.nulSanitized++;
    return value.replace(PgUnifiedStoreWriter.NUL_RE, PgUnifiedStoreWriter.NUL_REPLACEMENT) as T;
  }

  /**
   * #5294: a value serialized for a `jsonb` bind, with NUL replaced in every
   * string value and object key (see the block above). A replacer, not a
   * substitution on the serialized text: the text form of a literal
   * backslash-u-0000 string is `\\u0000`, and rewriting the text would alter it.
   *
   * #5303: the same replacer writes a lone surrogate as U+FFFD. #5312: says
   * how many it replaced — the caller counts them when the row is written.
   */
  private jsonbSafe(value: unknown): { json: string; substituted: number } {
    let substituted = 0;
    const clean = (text: string): string => {
      const sanitized = this.sanitizeText(text);
      // `match` on a global regex answers null when nothing matches: the probe
      // costs no more than the replacement it guards.
      const lone = sanitized.match(PgUnifiedStoreWriter.LONE_SURROGATE_RE);
      if (!lone) return sanitized;
      substituted += lone.length;
      return sanitized.replace(PgUnifiedStoreWriter.LONE_SURROGATE_RE, PgUnifiedStoreWriter.NUL_REPLACEMENT);
    };
    const json = JSON.stringify(value, (_key, item: unknown) => {
      if (typeof item === 'string') return clean(item);
      if (item === null || typeof item !== 'object' || Array.isArray(item)) return item;
      // A replacer cannot rename the key it is called for, but it can hand back
      // the object that holds it with its keys renamed: JSON.stringify then
      // walks that object, and its string values pass here in turn.
      const keys = Object.keys(item);
      const cleaned = keys.map(clean);
      if (cleaned.every((key, i) => key === keys[i])) return item;
      const taken = new Set(keys);
      // No prototype: a `__proto__` key stays a key.
      const renamed: Record<string, unknown> = Object.create(null);
      keys.forEach((key, i) => {
        let name = cleaned[i];
        if (name !== key) {
          // Two keys that differ only by the replaced characters: keep both.
          while (taken.has(name)) name += PgUnifiedStoreWriter.NUL_REPLACEMENT;
          taken.add(name);
        }
        renamed[name] = (item as Record<string, unknown>)[key];
      });
      return renamed;
    });
    return { json, substituted };
  }

  /**
   * #3342: PostgreSQL data_exception class (SQLSTATE 22xxx — e.g. 22021
   * character_not_in_repertoire, raised for NUL bytes in text) is
   * deterministic: the same payload fails the same way forever. Retrying a
   * validation error is wasted I/O. The message sniff is a fallback for
   * callers/drivers that surface the error without a SQLSTATE code.
   */
  private static isDeterministicDataError(err: Error): boolean {
    const code = (err as Error & { code?: unknown }).code;
    if (typeof code === 'string' && code.length >= 2 && code.slice(0, 2) === '22') return true;
    return err.message.includes('invalid byte sequence for encoding');
  }

  /**
   * #5312: a refusal PostgreSQL answers for the ROWS of the message INSERT —
   * deterministic for the row that carries it, and a matter of WHICH row
   * carries it: the same statement without that row passes. SQLSTATE class 22
   * (data exception: a jsonb or encoding case, a timestamp or number out of
   * range), 23 (integrity constraint violation: a NOT NULL, a foreign key, a
   * unique or check constraint) and 54 (program limit exceeded: on this
   * statement, a row the server cannot take for its size). Anything else is
   * the statement's, the connection's or the server's — a statement timeout
   * (57014) first of all: halving the batch says nothing about it, and the
   * retry engine keeps it.
   */
  private static isRowRefusal(err: Error): boolean {
    const code = (err as Error & { code?: unknown }).code;
    if (typeof code === 'string' && code.length >= 2 && /^(22|23|54)$/.test(code.slice(0, 2))) return true;
    return PgUnifiedStoreWriter.isDeterministicDataError(err);
  }

  /**
   * rx#6061 — the header never announces fewer messages than the store holds.
   *
   * A skeleton read through a window (#4352 g9: the head and the last 32 MiB of
   * a long Claude transcript) counts the entries it READ, and that count was
   * written as `msg_count` on every refresh: 2 162 announced for 46 099 stored
   * rows (ai-01, 01/01). The store is the only place that holds the session's
   * size, so the announced count is the greater of the skeleton's and the
   * stored top (`max(seq) + 1`, one index lookup — never a `count(*)`, which
   * timed out on 400 conversations). `EXCLUDED` carries the proposed row, so
   * the DO UPDATE branch needs no second computation. A skeleton count that is
   * not a floor is left as it is: a short conversation keeps its number.
   */
  private static readonly HEADER_TOP_CTE = 'WITH top AS (SELECT COALESCE(MAX(seq), -1) + 1 AS n FROM messages WHERE task_id = $1)';

  private async upsertConversationRow(client: pg.PoolClient, row: ConversationRow): Promise<number> {
    const sql = `
      ${PgUnifiedStoreWriter.HEADER_TOP_CTE}
      INSERT INTO conversations (task_id, machine_id, harness, workspace, parent_task_id, title, first_ts, last_ts, msg_count, metadata)
      SELECT $1, $2, $3, $4, $5, $6, $7, $8,
             GREATEST($9::int, top.n),
             CASE WHEN top.n > $9::int
                  THEN jsonb_set($10::jsonb, '{messageCount}', to_jsonb(top.n)) - 'partialRead'
                  ELSE $10::jsonb END
        FROM top
      ON CONFLICT (task_id) DO UPDATE SET
        machine_id = EXCLUDED.machine_id,
        harness = EXCLUDED.harness,
        workspace = EXCLUDED.workspace,
        parent_task_id = EXCLUDED.parent_task_id,
        title = EXCLUDED.title,
        first_ts = COALESCE(EXCLUDED.first_ts, conversations.first_ts),
        last_ts = EXCLUDED.last_ts,
        msg_count = EXCLUDED.msg_count,
        metadata = COALESCE(EXCLUDED.metadata, conversations.metadata)
    `;
    // #5303: metadata carries the title cut by substring(0, 80) — a lone surrogate
    // there failed the header upsert (jsonb), freezing last_ts/msg_count silently.
    // #5312: returns how many the bind replaced; the caller counts them once the row is written.
    const safe = row.metadata ? this.jsonbSafe(row.metadata) : null;
    const params = [
      this.sanitizeText(row.task_id),
      this.sanitizeText(row.machine_id),
      this.sanitizeText(row.harness),
      this.sanitizeText(row.workspace ?? null),
      this.sanitizeText(row.parent_task_id ?? null),
      this.sanitizeText(row.title ?? null),
      row.first_ts ?? null,
      row.last_ts ?? null,
      row.msg_count,
      safe ? safe.json : null,
    ];
    await client.query(sql, params);
    return safe?.substituted ?? 0;
  }

  /**
   * #2427 client-side: drop rows the store provably already holds, BEFORE they hit the wire.
   *
   * `upsertMessagesRows` ends in `ON CONFLICT (task_id, seq) DO NOTHING`: a row whose
   * (task_id, seq) already exists is discarded server-side, unchanged. The producer
   * (`dualWriteConversationToStore`) re-sends the FULL message sequence on every skeleton
   * refresh -- every 2 min per RSM instance, for every live conversation -- so nearly all
   * of what travels is destined to be thrown away.
   *
   * Measured on ai-01 `postgres_production`, quiet 60 s window (2026-09-06):
   * 296856 index probes on `messages` for 69 rows actually inserted -- 4302:1. Every
   * discarded row still costs a unique-index probe, a parsed parameter, and its content
   * bytes over the link (six of seven machines reach this database through a NAT hairpin,
   * so the waste also shows up as WAN saturation, not just database load).
   *
   * One aggregate query replaces those probes. The fast path applies ONLY when a task's
   * stored range is provably contiguous (`count = max_seq + 1`) -- `seq` is assigned
   * contiguously from 0 by `mapSequenceToMessageRows`. If a range has holes (partial
   * backfill, legacy rows), the assumption does not hold and that task keeps the current
   * send-everything behaviour: the guard degrades to today's semantics rather than
   * skipping a row that is genuinely absent. From #5322 on, the rule is ONE rule
   * for both shapes. A batch writes:
   *
   *   - the rows the store already holds (DO NOTHING discards them);
   *   - ONE dense run above the stored top, from `top + 1`;
   *   - the rows of a fill the caller declares as proven (`provenGapFill`).
   *
   * `storedAgain` (#5312) receives the rows of the first bullet — the ones the
   * store already holds and the batch sends again. They are bound like the
   * others; what their bind substituted is not counted, since nothing new is
   * written.
   *
   * Every other row the store does not hold is HELD. A windowed skeleton
   * (#4352 g9) numbers its rows from 0: on a task whose stored range has
   * holes, those positions fall inside the holes, where the store takes them
   * for the conversation's own rows — and the store has no UPDATE/DELETE on
   * `messages`: the wrong row is written for good, and the hole is closed for
   * the heal too (a seq that holds a row is no longer a hole).
   *
   * The rule applies to the tasks the store ALREADY HOLDS. A task it holds no
   * row of has no range to compare the batch to: its batch is written as it is
   * (today's behaviour), and the dense run does not apply to it. A batch that
   * lands such a task can leave a HEAD missing (the stored range then starts
   * above 0), and if that batch is not dense it leaves INNER holes too — the
   * rule has no range to compare it to. Inner holes are the heal's; nothing
   * fills a head today.
   *
   * The dense run is what makes the rule race-free. A batch that skipped a seq
   * above the top would OPEN a new hole around whatever another batch wrote
   * there between its own read and its own write — the read of the holes and
   * the write of the rows are two statements, in autocommit. With one dense
   * run, no writer opens a hole: the set of holes can only SHRINK (a row
   * written in between takes a free seq inside one), so the decision taken at
   * the read is still true at the write, and a row that lands in a hole in the
   * meantime is discarded by DO NOTHING. That is why the rule is applied to
   * BOTH shapes: a contiguous task gets its first hole from a batch that
   * skips a seq above the top, and until that is closed the hole it opens can
   * swallow the row another batch wrote there a moment earlier.
   *
   * #5312 — the one exception, and it is deliberate: when PostgreSQL refuses
   * a row of the run, the per-row fallback (`splitRefusedMessages`) writes the
   * rows on both sides of it. That opens a one-row hole at a seq the run DID
   * carry. The hole is real — the server refuses that row for good — and the
   * journal names it (`[PG-ROW-REFUSED]`); the heal meets the same refusal.
   *
   * The issue asks for the rows of a hole to be written when the batch is
   * "anchored on the stored rows around it" (the identity rule of #5266). That
   * is NOT a proof, and the rule above does not implement it: a batch can
   * carry the stored row that frames a hole — same role, instant and content —
   * and carry something else between them. The rows that would show the
   * repeat are exactly the ones a windowed skeleton does not carry, so the
   * writer, which sees the batch only, cannot tell a true transcript from a
   * window. The proof lives with the caller that can make it: the heal of an
   * inner hole (ms#2150) aligns each of its rows once and only once against
   * the transcript before it sends them, and declares the fill as proven. The
   * deviation from the wording of the issue is arbitrated by the coordinator,
   * 2026-12-12 (#5322, option a): keep the strict rule, no anchoring exception
   * in the writer. Decision:
   * https://github.com/jsboige/roo-extensions/issues/5322#issuecomment-7662219898
   *
   * Behaviour-preserving by construction: the rows removed here are exactly the
   * rows `DO NOTHING` would have discarded — except the rows #5322 holds
   * inside an inner hole, below the stored minimum or past the dense run,
   * which `DO NOTHING` would have WRITTEN: that is the point.
   *
   * #5266 — the frozen end. A windowed skeleton (#4352 g9) holds the head and the
   * last window of a transcript: its first row is NOT the conversation's first row,
   * so numbering it from 0 re-issued seq values the store already held and every
   * row was discarded server-side. The conversation header kept moving, so the
   * store's end of that session froze at the moment it crossed the threshold
   * (measured 09/12 with scripts/pg/probe-frozen-session-ends.mjs --harness
   * claude --active-hours 168, before the fix: 253 Claude sessions more than an
   * hour behind their header, 161 more than a day; among the sessions active in
   * the week, 136 and 74).
   *
   * The suffix rule below replaces the position filter for that case. When the
   * batch carries rows the store does not hold AND continues one the store DOES
   * hold (same ts, role and content — the identity of a message), the batch is
   * the same conversation further on: everything after that anchor is new and is
   * appended past the stored top. The anchor is what makes it safe: without one,
   * the batch shares nothing with the store and nothing is appended — appending
   * blindly would close the hole the heal has to fill.
   */
  private async selectNewMessageRows(
    client: pg.PoolClient,
    rows: MessageRow[],
    provenGapFill: boolean,
    /** #5312: receives the kept rows the store already holds (see the block above). */
    storedAgain?: Set<MessageRow>
  ): Promise<MessageRow[]> {
    const taskIds = [...new Set(rows.map(r => r.task_id))];
    const result = await client.query(
      `SELECT t.task_id, t.max_seq, t.min_seq, t.n, t.max_ts,
              m.role AS top_role, m.content AS top_content, m.ts AS top_ts
         FROM (
           SELECT task_id, MAX(seq) AS max_seq, MIN(seq) AS min_seq, COUNT(*) AS n, MAX(ts) AS max_ts
             FROM messages
            WHERE task_id = ANY($1::text[])
            GROUP BY task_id
         ) t
         LEFT JOIN LATERAL (
           SELECT role, content, ts FROM messages WHERE task_id = t.task_id AND seq = t.max_seq
         ) m ON true`,
      [taskIds]
    );

    const stored = new Map<string, StoredRange>();
    for (const row of result?.rows ?? []) {
      const maxSeq = Number(row.max_seq);
      const count = Number(row.n);
      // Contiguity check: a stored range 0..maxSeq holds exactly maxSeq+1 rows.
      const contiguous = Number.isFinite(maxSeq) && Number.isFinite(count) && count === maxSeq + 1;
      stored.set(row.task_id, {
        maxSeq,
        // #5322: the lowest seq the store holds. Below it, a row is one the
        // store does not hold — the range does not start at 0. When the
        // aggregate does not answer it, the range is assumed to start at 0: the
        // below-minimum hold is then OFF and those rows are written as they were
        // before #5322. Unreachable today: MIN(seq) is never NULL for a group
        // that exists.
        minSeq: Number.isFinite(Number(row.min_seq)) ? Number(row.min_seq) : 0,
        contiguous,
        maxTs: row.max_ts ? new Date(row.max_ts).toISOString() : null,
        top: row.top_role === undefined || row.top_role === null ? null : {
          role: String(row.top_role),
          content: (row.top_content as string | null) ?? null,
          ts: row.top_ts instanceof Date ? row.top_ts.toISOString() : String(row.top_ts),
        },
      });
    }
    if (stored.size === 0) return rows;

    const byTask = new Map<string, MessageRow[]>();
    for (const r of rows) {
      const list = byTask.get(r.task_id);
      if (list) list.push(r);
      else byTask.set(r.task_id, [r]);
    }

    const kept: MessageRow[] = [];
    for (const [taskId, taskRows] of byTask) {
      const state = stored.get(taskId);
      // A task the store does not hold: today's send-everything behaviour. The
      // dense run does not apply there — there is no range to compare to.
      if (!state) {
        kept.push(...taskRows);
        continue;
      }
      const mark = state.maxSeq;
      taskRows.sort((a, b) => a.seq - b.seq);

      // A declared fill is written as it is: the proof lives with the caller
      // (the heal of an inner hole), which aligned each row against the
      // transcript. The writer cannot redo that proof and must not
      // second-guess it.
      if (provenGapFill) {
        kept.push(...taskRows);
        continue;
      }

      // The rows the batch places ABOVE the stored top.
      let above: MessageRow[] = [];
      // The rows the batch places AT OR BELOW the stored top.
      let atOrBelow: MessageRow[] = [];

      if (state.contiguous) {
        const batchAtMark = taskRows.find(r => r.seq === mark);
        if (!batchAtMark) {
          // The batch does not reach the stored top. Either it starts past it
          // — a slice written at absolute positions (the heal path) — or its
          // positions overlap the stored range without including the top: a
          // window shorter than the stored range, which the anchored rule can
          // still continue.
          if (taskRows[0].seq > mark) {
            above = taskRows;
          } else {
            above = await this.appendAnchoredRows(client, taskId, taskRows, state);
          }
        } else if (!state.top || PgUnifiedStoreWriter.sameMessage(batchAtMark, state.top)) {
          // Is the batch numbered like the stored range? The row AT the stored
          // top must be that top. When it is, the rows it carries above the
          // top are the conversation's own.
          above = taskRows.filter(r => r.seq > mark);
        } else {
          // It is not: the batch is a window (#5266), its positions are the
          // window's, not the conversation's.
          above = await this.appendAnchoredRows(client, taskId, taskRows, state);
        }
      } else {
        // #5322: the stored range has holes (partial backfill, legacy rows).
        // The high-water assumption does not hold there, so the rows at or
        // below the top are held unless the store vouches for them.
        //
        // #5356: the assumption fails for the rows ABOVE the top as well. A
        // non-contiguous task can receive a windowed skeleton too (#5266), and
        // that skeleton's positions are its own: keeping everything above
        // `mark` wrote them as if they were the conversation's — measured on
        // the real case, ~2 000 rows shifted by the window's offset, and the
        // store has no UPDATE/DELETE. The alignment proof of the contiguous
        // branch applies as soon as the batch carries rows above the top: the
        // row AT the top must BE the stored top, otherwise those rows are
        // anchored (or held) instead of written at the window's positions.
        if (taskRows.some(r => r.seq > mark)) {
          const batchAtMark = taskRows.find(r => r.seq === mark);
          if (!batchAtMark) {
            // Either the batch starts past the top — a slice written at
            // absolute positions (the heal path) — or its positions overlap
            // the stored range without including the top: a window shorter
            // than the stored range, which the anchored rule can continue.
            if (taskRows[0].seq > mark) {
              above = taskRows;
            } else {
              above = await this.appendAnchoredRows(client, taskId, taskRows, state);
            }
          } else if (!state.top || PgUnifiedStoreWriter.sameMessage(batchAtMark, state.top)) {
            above = taskRows.filter(r => r.seq > mark);
          } else {
            above = await this.appendAnchoredRows(client, taskId, taskRows, state);
          }
        }
        atOrBelow = taskRows.filter(r => r.seq <= mark);
      }

      const held = new Set<MessageRow>();

      // 1. Above the stored top: ONE dense run from the top, and nothing past
      //    the first seq the batch does not carry. A batch that skips a seq
      //    above the top would OPEN a new hole around a row another batch
      //    wrote there between its own read and its own write.
      const run = PgUnifiedStoreWriter.runFromTop(above, mark);
      if (run.length < above.length) {
        const inRun = new Set(run);
        for (const row of above) if (!inRun.has(row)) held.add(row);
        this.metrics.messageAppendsHoleHeld += above.length - run.length;
        const missing = PgUnifiedStoreWriter.firstMissingAboveTop(above, mark);
        this.warnHoleHold(
          taskId,
          state,
          'above-top',
          `${above.length - run.length} row(s) of the batch sit above the stored top and are NOT ` +
            `written — the batch does not carry every seq from the top up to them (${missing} is the ` +
            `first it lacks), and writing them would open a new inner hole around rows another batch ` +
            `may be writing there. ` +
            (run.length > 0
              ? `The rows up to seq ${missing - 1} are written; the rest wait for the heal of ` +
                `frozen ends (scripts/heal-frozen-claude-sessions.mjs).`
              : `No row of the batch is written: the batch does not carry the seq ${mark + 1} the ` +
                `run starts from. The rows wait for the heal of frozen ends ` +
                `(scripts/heal-frozen-claude-sessions.mjs).`)
        );
      }

      // 2. At or below the stored top of a NON-contiguous task: a row the
      //    store does not hold is held — inside an inner hole, or below the
      //    lowest seq the store holds. The batch itself proves nothing here:
      //    only a fill the caller declares proven is written there.
      if (atOrBelow.length > 0) {
        const holes = await this.readInnerHoles(client, taskId);
        const inHole: MessageRow[] = [];
        const belowMin: MessageRow[] = [];
        for (const row of atOrBelow) {
          const idx = PgUnifiedStoreWriter.holeIndexAt(holes, row.seq);
          if (idx >= 0) inHole.push(row);
          else if (row.seq < state.minSeq) belowMin.push(row);
        }
        if (inHole.length > 0) {
          for (const row of inHole) held.add(row);
          this.metrics.messageAppendsHoleHeld += inHole.length;
          const touched = new Set(inHole.map(row => PgUnifiedStoreWriter.holeIndexAt(holes, row.seq)));
          this.warnHoleHold(
            taskId,
            state,
            'hole',
            `${inHole.length} row(s) of the batch fall inside ${touched.size} inner hole(s) of the ` +
              `stored range and are NOT written — the batch carries no proof of where its rows sit. ` +
              `They wait for the heal of inner holes, which decides from the transcript ` +
              `(scripts/heal-frozen-claude-sessions.mjs --fill-gaps).`
          );
        }
        if (belowMin.length > 0) {
          for (const row of belowMin) held.add(row);
          this.metrics.messageAppendsHoleHeld += belowMin.length;
          this.warnHoleHold(
            taskId,
            state,
            'below-min',
            `${belowMin.length} row(s) of the batch sit below the lowest seq the store holds for ` +
              `this task (${state.minSeq}) and are NOT written — the store cannot tell where the ` +
              `batch's rows sit there, and a row written there could end up inside a hole another ` +
              `batch opens later. --fill-gaps proves and fills a missing head from the transcript ` +
              `once the row stored at this seq is proven to be the transcript's entry at that ` +
              `position (roo-extensions#5355).`
          );
        }
      }

      // The decision is `above` (the anchored result carries its own
      // numbering) plus the rows at or below the top that the store does not
      // hold in a hole. Pushing the batch minus the holds would throw the
      // anchored re-numbering away and write the window's own positions.
      for (const row of above) if (!held.has(row)) kept.push(row);
      for (const row of atOrBelow) {
        if (held.has(row)) continue;
        kept.push(row);
        // Not in a hole, not below the minimum: the store holds it.
        storedAgain?.add(row);
      }
    }
    return kept;
  }

  /**
   * #5322: the rows of a batch that follow the stored top without a gap — from
   * `mark + 1` up to the first seq the batch does not carry. The rows past that
   * seq are not written: they would open a new hole above the top.
   */
  private static runFromTop(rows: MessageRow[], mark: number): MessageRow[] {
    if (rows.length === 0) return rows;
    const next = PgUnifiedStoreWriter.firstMissingAboveTop(rows, mark);
    return rows.filter(row => row.seq < next);
  }

  /** #5322: the first seq above the stored top the batch does not carry. */
  private static firstMissingAboveTop(rows: MessageRow[], mark: number): number {
    const carried = new Set(rows.map(row => row.seq));
    let next = mark + 1;
    while (carried.has(next)) next += 1;
    return next;
  }

  /** #5322: the index of the hole a seq falls into (-1 when it falls into none). */
  private static holeIndexAt(holes: MessageSeqGap[], seq: number): number {
    let low = 0;
    let high = holes.length - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      const hole = holes[mid];
      if (seq < hole.from) high = mid - 1;
      else if (seq > hole.to) low = mid + 1;
      else return mid;
    }
    return -1;
  }

  /**
   * #5322: one warning per task AND per reason per hour — the refresh worker
   * runs every 2 min, and the three reasons are told apart.
   */
  private warnHoleHold(taskId: string, state: StoredRange, reason: string, detail: string): void {
    const now = Date.now();
    const key = `${reason}\u0000${taskId}`;
    const last = this.holeHoldWarnedAt.get(key) ?? 0;
    if (now - last < 3_600_000) return;
    if (this.holeHoldWarnedAt.size >= PgUnifiedStoreWriter.HOLE_HOLD_WARN_MAX_TASKS) {
      this.holeHoldWarnedAt.clear();
    }
    this.holeHoldWarnedAt.set(key, now);
    console.warn(
      `[PgUnifiedStoreWriter] #5322 — ${taskId}: ${detail} ` +
      `(stored max seq ${state.maxSeq}, max ts ${state.maxTs ?? 'null'}).`
    );
  }

  /**
   * #5266: identity of a message row — what a batch and the store are matched on.
   * The ts alone is not enough (a compaction appends entries carrying an older
   * timestamp) and the seq alone is not enough either (a windowed skeleton
   * renumbers from 0).
   */
  private static sameMessage(
    a: { role: string; content: string | null; ts: string },
    b: { role: string; content: string | null; ts: string }
  ): boolean {
    return (
      a.role === b.role &&
      PgUnifiedStoreWriter.storedText(a.content) === PgUnifiedStoreWriter.storedText(b.content) &&
      Date.parse(a.ts) === Date.parse(b.ts)
    );
  }

  /**
   * #5266: a content as the store holds it. `sanitizeText` (#3342) writes NUL as
   * U+FFFD, so a batch row carrying NUL differs from its own stored copy by that
   * substitution alone — compared raw, it would not be recognized, and would be
   * written again. #5303: the UTF-8 encoding of the bind writes a lone
   * surrogate as U+FFFD too.
   */
  private static storedText(content: string | null): string {
    return (content ?? '')
      .replace(/\x00/g, PgUnifiedStoreWriter.NUL_REPLACEMENT)
      .replace(PgUnifiedStoreWriter.LONE_SURROGATE_RE, PgUnifiedStoreWriter.NUL_REPLACEMENT);
  }

  /**
   * #5266: the weaker identity — same role, same instant. A row written before
   * the fix may have been cut or masked differently than the batch carries it
   * now, and the instant is what still ties them together.
   */
  private static sameRoleAt(
    a: { role: string; content: string | null; ts: string },
    b: { role: string; content: string | null; ts: string }
  ): boolean {
    return a.role === b.role && Date.parse(a.ts) === Date.parse(b.ts);
  }

  /**
   * #5266: rows of `batch` that continue a row the store holds.
   *
   * The store's rows near the top are read (bounded lookback), and the batch is
   * searched for the row that IS the stored top — same ts, role and content.
   * That row is the anchor: everything after it in the batch is new and is
   * re-sequenced from the stored top.
   *
   * When the top is not found the batch is HELD: nothing is appended. Appending
   * blindly would close the hole that the heal
   * (scripts/heal-frozen-claude-sessions.mjs) has to fill; holding keeps it
   * fillable, and the hold is counted and warned about.
   *
   * The anchor must also be UNIQUE. 58 % of the transcript rows carry an empty
   * content, so several rows of a batch can match the stored top at once (1 402
   * strong-identity duplicates measured over 1.12 M rows), and the store has no
   * UPDATE/DELETE on `messages`: a wrong anchor is permanent. An ambiguous match
   * is held like no match at all — a held batch stays healable, because the heal
   * writes at absolute positions and does not depend on this anchor.
   *
   * #5278: the stored TOP is the only admissible anchor — a row the store holds
   * BELOW it is not one. The identity of a message is not unique (same
   * measurement), so a batch row that matches a lower stored row may be a
   * different message carrying the same role, content and ts. In
   * `[dup, NEW, dup, after]`, anchoring on the last `dup` skipped `NEW` for
   * good — before the anchor, never after it — and counted the append as a
   * success. A uniqueness rule does not repair that: with a single `dup` the
   * rows before it are the ones skipped. A batch that carries stored rows
   * without the top cannot place the boundary: it is held, and counted as
   * ambiguous so it can be told from a batch that shares nothing.
   *
   * #5278 (reliquat): the rows the batch places BEFORE the anchor are not
   * written either — they sit behind the stored top. A row of that prefix the
   * store does not hold is counted and warned about (`recordPreAnchorSkips`),
   * so the hole an anchored append makes permanent is at least visible. Only
   * the rows near the anchor are counted: the further back ones are the head
   * of a conversation, and a full transcript is not a finding.
   */
  private async appendAnchoredRows(
    client: pg.PoolClient,
    taskId: string,
    batch: MessageRow[],
    state: StoredRange
  ): Promise<MessageRow[]> {
    const lookback = await this.readStoredTail(client, taskId, state.maxSeq);
    const alreadyStored = (row: MessageRow): boolean =>
      lookback.some(stored => PgUnifiedStoreWriter.sameMessage(stored, row));

    // The anchor is the boundary between what the store holds and what it does
    // not. The stored TOP is that boundary, so it is looked for — the last row
    // of the store, on its exact identity first.
    //
    // A single match is the anchor. Several rows of the batch can carry the
    // identity of the stored top (58 % of the transcript rows have an empty
    // content): taking the last one of them would skip the rows between, and
    // taking the first would write rows the store already holds. The store has
    // no UPDATE/DELETE on `messages`, so a wrong anchor is permanent — unless
    // the store itself holds that many copies of the identity (#5266 follow-up,
    // twinned stored top: the n-th strong match is the anchor, see below); a
    // match that cannot be placed is HELD, like no match at all.
    let anchor = -1;
    let ambiguous = false;
    if (state.top) {
      const strong = PgUnifiedStoreWriter.indexesWhere(batch, row =>
        PgUnifiedStoreWriter.sameMessage(row, state.top!));
      if (strong.length === 1) {
        anchor = strong[0];
      } else if (strong.length > 1) {
        // #5266 follow-up (twinned stored top): a multi-block assistant response
        // yields twin rows — same role, same millisecond, empty content — so the
        // stored top can be one of SEVERAL stored copies of the same identity.
        // The boundary is then the n-th strong match of the batch, n = the rows
        // the store holds with that identity at or below `maxSeq`: the earlier
        // matches stand for the stored copies, the n-th for the stored top.
        // Fewer matches than stored copies and the batch omits one of them: the
        // anchor stays unknowable and the batch is HELD as ambiguous.
        const storedCopiesOfTop = await this.countStoredCopiesOf(client, taskId, state.top, state.maxSeq);
        if (storedCopiesOfTop > 0 && strong.length >= storedCopiesOfTop) {
          anchor = strong[storedCopiesOfTop - 1];
        } else {
          ambiguous = true;
        }
      } else {
        // The stored top is absent from the batch: the weaker identity (role and
        // ts alone) is tried — but it must be unique too.
        const weak = PgUnifiedStoreWriter.indexesWhere(batch, row =>
          PgUnifiedStoreWriter.sameRoleAt(row, state.top!));
        if (weak.length === 1) {
          anchor = weak[0];
        } else if (weak.length > 1) {
          ambiguous = true;
        }
      }
    }
    if (ambiguous || anchor < 0) {
      // Nothing appended, and the hole stays healable. Each cause carries its
      // own reason: a batch that shares nothing with the store (the window moved
      // past the stored end) is not the same finding as a batch whose boundary
      // cannot be placed — and both are counted, so a long hold is visible.
      this.metrics.messageAppendsHeld++;
      if (ambiguous) {
        this.metrics.messageAppendsAmbiguous++;
        this.warnAppendHold(taskId, state, 'the batch matches the stored top more than once — the anchor is ambiguous');
      } else if (batch.some(alreadyStored)) {
        this.metrics.messageAppendsAmbiguous++;
        this.warnAppendHold(taskId, state, 'the batch carries rows the store holds, but the stored top cannot be located in it — the boundary cannot be placed');
      } else {
        this.warnAppendHold(taskId, state);
      }
      return [];
    }

    // A row the store already holds is not written again — a store written
    // before the fix numbers its rows by timestamp, and a timestamp that is not
    // monotone puts one of them after the anchor. Such a row can sit ANY
    // distance below the stored top (a compaction entry carries an old
    // timestamp), not only inside the lookback: the stored copies are counted
    // in the whole task, by their instant. The store has no UPDATE/DELETE on
    // `messages`, so a row written twice stays twice.
    //
    // Copies are COUNTED, not looked up (review of e75ac25a): identical rows are
    // legitimate (one assistant turn yields several rows with the same role,
    // instant and often empty content), so a stored copy stands for ONE row.
    // The batch rows up to the anchor are held by the store; only the stored
    // copies beyond their count can stand for a row past the anchor. A copy the
    // store holds for a transcript row OUTSIDE `batch[0..anchor]` — before the
    // batch's first row, or in the gap a window leaves between its head and its
    // tail (independent review of 1869b868, po-2026) — cannot be told apart
    // from a displaced one and still counts as one: the behaviour of the
    // existence test this replaces, for those cases only. The heal reads the
    // whole transcript and has no such blind spot.
    const after = batch.slice(anchor + 1);
    const stored = after.length === 0
      ? []
      : await this.readStoredAt(client, taskId, after.map(row => row.ts), state.maxSeq);
    const storedCopies = PgUnifiedStoreWriter.countCopies(stored);
    const copiesUpToAnchor = PgUnifiedStoreWriter.countCopies(batch.slice(0, anchor + 1));
    const copiesMatched = new Map<string, number>();
    const fresh = after.filter(row => {
      const key = PgUnifiedStoreWriter.messageKey(row);
      const spare = (storedCopies.get(key) ?? 0) - (copiesUpToAnchor.get(key) ?? 0) - (copiesMatched.get(key) ?? 0);
      if (spare <= 0) return true;
      copiesMatched.set(key, (copiesMatched.get(key) ?? 0) + 1);
      return false;
    });
    if (fresh.length === 0) return [];
    await this.recordPreAnchorSkips(client, taskId, batch, anchor, state);
    this.metrics.messageAppendsAnchored++;
    return fresh.map((row, i) => ({ ...row, seq: state.maxSeq + 1 + i }));
  }

  /**
   * #5266 follow-up: how many copies of the stored top's identity the store
   * holds at or below `maxSeq` — counted in the whole task by instant, like the
   * post-anchor filter (a copy can sit far below the lookback). The stored top
   * is the last of them.
   */
  private async countStoredCopiesOf(
    client: pg.PoolClient,
    taskId: string,
    top: { role: string; content: string | null; ts: string },
    maxSeq: number
  ): Promise<number> {
    const stored = await this.readStoredAt(client, taskId, [top.ts], maxSeq);
    return stored.filter(row => PgUnifiedStoreWriter.sameMessage(row, top)).length;
  }

  /** #5266: `sameMessage` as a map key, for counting copies of a message. */
  private static messageKey(row: { role: string; content: string | null; ts: string }): string {
    return `${row.role}\u0000${Date.parse(row.ts)}\u0000${PgUnifiedStoreWriter.storedText(row.content)}`;
  }

  /** #5266: how many copies of each message `rows` holds. */
  private static countCopies(rows: MessageRow[]): Map<string, number> {
    const counts = new Map<string, number>();
    for (const row of rows) {
      const key = PgUnifiedStoreWriter.messageKey(row);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }

  /** #5278: the weaker identity as a map key — same role, same instant. */
  private static roleAtKey(row: { role: string; ts: string }): string {
    return `${row.role}\u0000${Date.parse(row.ts)}`;
  }

  /**
   * #5266: the indexes of EVERY row matching `predicate` — the count is what
   * tells a unique anchor from an ambiguous one.
   */
  private static indexesWhere(rows: MessageRow[], predicate: (row: MessageRow) => boolean): number[] {
    const found: number[] = [];
    for (let i = 0; i < rows.length; i++) {
      if (predicate(rows[i])) found.push(i);
    }
    return found;
  }

  /** #5266: the stored rows just below the top of a task — the anchor candidates. */
  private async readStoredTail(
    client: pg.PoolClient,
    taskId: string,
    maxSeq: number
  ): Promise<MessageRow[]> {
    const from = Math.max(0, maxSeq - PgUnifiedStoreWriter.ANCHOR_LOOKBACK_ROWS + 1);
    const { rows } = await client.query(
      `SELECT task_id, message_id, seq, role, content, tool_calls, ts
         FROM messages
        WHERE task_id = $1 AND seq >= $2 AND seq <= $3
        ORDER BY seq ASC`,
      [taskId, from, maxSeq]
    );
    return (rows ?? []).map((r: Record<string, unknown>) => PgUnifiedStoreWriter.toMessageRow(r));
  }

  /**
   * #5266: the stored rows of a task at these instants, at or below `maxSeq` —
   * whatever their distance from the top. Only the rows the store held BEFORE
   * the caller's writes count (`maxSeq`): a row a heal wrote a moment ago is
   * the heal's own, not a proof that the transcript row was already stored.
   * Unparseable instants are left out: such a row matches no stored row.
   */
  private async readStoredAt(
    client: pg.PoolClient,
    taskId: string,
    stamps: string[],
    maxSeq: number
  ): Promise<MessageRow[]> {
    const instants = [...new Set(stamps
      .map(stamp => Date.parse(stamp))
      .filter(ms => Number.isFinite(ms))
      .map(ms => new Date(ms).toISOString()))];
    if (instants.length === 0) return [];
    const { rows } = await client.query(
      `SELECT task_id, message_id, seq, role, content, tool_calls, ts
         FROM messages
        WHERE task_id = $1 AND ts = ANY($2::timestamptz[]) AND seq <= $3
        ORDER BY seq ASC`,
      [taskId, instants, maxSeq]
    );
    return (rows ?? []).map((r: Record<string, unknown>) => PgUnifiedStoreWriter.toMessageRow(r));
  }

  /** #5266: a stored row as a MessageRow (the driver returns timestamptz as Date). */
  private static toMessageRow(r: Record<string, unknown>): MessageRow {
    return {
      task_id: String(r.task_id),
      message_id: (r.message_id as string | null) ?? null,
      seq: Number(r.seq),
      role: String(r.role) as MessageRow['role'],
      content: (r.content as string | null) ?? null,
      tool_calls: (r.tool_calls as MessageRow['tool_calls']) ?? null,
      ts: r.ts instanceof Date ? r.ts.toISOString() : String(r.ts),
    };
  }

  /** #5266: one warning per task per hour — the refresh worker runs every 2 min. */
  private warnAppendHold(taskId: string, state: StoredRange, reason?: string): void {
    const now = Date.now();
    const last = this.appendHoldWarnedAt.get(taskId) ?? 0;
    if (now - last < 3_600_000) return;
    this.appendHoldWarnedAt.set(taskId, now);
    const why = reason
      ? reason
      : 'the batch is newer than the stored rows but shares no message with them';
    console.warn(
      `[PgUnifiedStoreWriter] #5266 — ${taskId}: ${why} ` +
      `(stored max seq ${state.maxSeq}, max ts ${state.maxTs ?? 'null'}) — ` +
      `nothing appended; the gap needs a heal (scripts/heal-frozen-claude-sessions.mjs).`
    );
  }

  /**
   * #5278 (reliquat): the rows the batch places before the anchor are never
   * written — the anchor is where writing starts. A row of that prefix the
   * store does not hold is a hole an anchored append makes permanent: the
   * header catches up, so the heal no longer selects the session, and the heal
   * itself writes only past the stored top. The rows are counted and warned
   * about, in two buckets: a row whose role and instant no stored row carries
   * is really absent; the others are counted "drifted" — a drift of a stored
   * row, or a missing twin of a stored sibling (review 6304240697, remark 2:
   * the bucket is wider than its label, and the absent count a lower bound).
   *
   * The store is asked about the WHOLE task, and the CONTENT comes with the
   * answer: a row the tail does not reach can still be stored — a window
   * omits the rows in between — and a stored twin read on its role and its
   * instant alone cannot be told from a row stored under another
   * serialization (#5278 review). A row the store holds as it stands is not a
   * hole at all, and is not counted as one.
   *
   * Only the rows near the anchor are looked at: they are the ones an
   * anchored append leaves behind, and the head of a full transcript must not
   * be reported as a skipped prefix.
   */
  private async recordPreAnchorSkips(
    client: pg.PoolClient,
    taskId: string,
    batch: MessageRow[],
    anchor: number,
    state: StoredRange
  ): Promise<void> {
    const reach = PgUnifiedStoreWriter.ANCHOR_LOOKBACK_ROWS - 1;
    const decidable = batch.slice(Math.max(0, anchor - reach), anchor);
    if (decidable.length === 0) return;
    const stored = await this.readStoredAt(
      client,
      taskId,
      decidable.map(row => row.ts),
      state.maxSeq
    );
    // Copies are counted, not looked up (#5266): one stored copy stands for
    // one row, and the batch may carry the same row several times.
    const storedCopies = PgUnifiedStoreWriter.countCopies(stored);
    const heldInstants = new Set<string>();
    for (const row of stored) {
      heldInstants.add(PgUnifiedStoreWriter.roleAtKey(row));
    }
    // The rows before the window hold the copies of their own: what is left
    // for the rows near the anchor is what the store holds beyond them.
    const prefixCopies = PgUnifiedStoreWriter.countCopies(batch.slice(0, anchor + 1));
    const windowCopies = PgUnifiedStoreWriter.countCopies(decidable);
    const available = new Map<string, number>();
    for (const [key, count] of windowCopies) {
      const earlier = (prefixCopies.get(key) ?? 0) - count;
      available.set(key, (storedCopies.get(key) ?? 0) - earlier);
    }
    const matched = new Map<string, number>();
    const skipped = decidable.filter(row => {
      const key = PgUnifiedStoreWriter.messageKey(row);
      const spare = (available.get(key) ?? 0) - (matched.get(key) ?? 0);
      if (spare <= 0) return true;
      matched.set(key, (matched.get(key) ?? 0) + 1);
      return false;
    });
    if (skipped.length === 0) return;
    // A row the store holds under no serialization is really absent: no stored
    // row of the task carries its role at the same instant.
    const absent = skipped.filter(
      row => !heldInstants.has(PgUnifiedStoreWriter.roleAtKey(row))
    ).length;
    this.metrics.messageAppendsPreAnchorSkipped += skipped.length;
    this.metrics.messageAppendsPreAnchorAbsent += absent;
    this.warnPreAnchorSkipped(taskId, skipped.length, absent);
  }

  /** #5278: one warning per task per hour, like the hold warning. */
  private warnPreAnchorSkipped(taskId: string, skipped: number, absent: number): void {
    const now = Date.now();
    const last = this.preAnchorWarnedAt.get(taskId) ?? 0;
    if (now - last < 3_600_000) return;
    this.preAnchorWarnedAt.set(taskId, now);
    console.warn(
      `[PgUnifiedStoreWriter] #5278 — ${taskId}: the anchored append left ${skipped} row(s) ` +
      `placed before the anchor unwritten — ${absent} absent from the store, ` +
      `${skipped - absent} drifted (a stored row carries the same role and instant); ` +
      `the transcript keeps them, the store will not write them again.`
    );
  }

  private async upsertMessagesRows(
    client: pg.PoolClient,
    allRows: MessageRow[],
    provenGapFill = false,
    mode: MessageWriteMode = PgUnifiedStoreWriter.IN_TRANSACTION,
    /** #5312: receives, per task, the lone surrogates of the rows a statement the server took carried. */
    written: WrittenSubstituted = new Map(),
  ): Promise<MessageRowRefusalSummary | null> {
    // #2427 client-side: skip what the store already holds. An empty result means the whole
    // batch was redundant -- the common case for a conversation re-scanned by the 2-min
    // refresh worker, and the reason nothing is sent at all in that case.
    // #5312: the rows the store already holds and the batch sends again.
    const storedAgain = new Set<MessageRow>();
    const rows = await this.selectNewMessageRows(client, allRows, provenGapFill, storedAgain);
    if (rows.length === 0) return null;

    // Batch insert using UNNEST for efficiency (up to 100x faster than individual INSERTs)
    const bound = this.bindMessageRows(rows, storedAgain);
    // #5616: rows the server refused individually in the #5312 split — NOT written.
    let splitRefused: MessageRowRefusalSummary | null = null;
    try {
      await this.sendMessages(client, bound, 0, rows.length);
      PgUnifiedStoreWriter.markTaken(bound, 0, rows.length);
    } catch (err) {
      const refusal = err instanceof Error ? err : new Error(String(err));
      if (!mode.splitRefusedBatch || !PgUnifiedStoreWriter.isRowRefusal(refusal)) throw refusal;
      const split = await this.splitRefusedMessages(client, bound, refusal);
      // The batch's own refusal, not a row's: back to the retry engine, as before #5312.
      if (split.systematic) throw refusal;
      this.metrics.messageRowsRefused += split.refused.length;
      this.metrics.messageRowsSplitHeld += split.held;
      this.traceRefusedBatch(
        'deterministic',
        mode.label,
        refusal,
        mode.handedRows,
        `accepted=${split.accepted} refused=${split.refused.length} held=${split.held} statements=${split.statements}`,
      );
      for (const { row, error } of split.refused) this.traceRefusedRow(row, error, mode.label);
      // #5616 review: a split that refused nothing and held nothing lost nothing
      // (every row was taken) — no summary to carry.
      splitRefused = split.refused.length > 0 || split.held > 0
        ? {
            refused: split.refused.length,
            held: split.held,
            detail: split.refused[0]?.error.message ?? refusal.message,
          }
        : null;
    } finally {
      // #5312: also when the write is thrown back to the retry engine above —
      // the halves taken before that are written.
      this.collectWritten(bound, written);
    }
    return splitRefused;
  }

  /**
   * #5312: bind a batch ONCE — every column the UNNEST reads, in row order.
   * The fallback sends slices of these arrays, so no row is serialized twice.
   */
  private bindMessageRows(rows: MessageRow[], storedAgain: ReadonlySet<MessageRow>): BoundMessageRows {
    const taskIds: string[] = [];
    const messageIds: (string | null)[] = [];
    const seqs: number[] = [];
    const roles: string[] = [];
    const contents: (string | null)[] = [];
    const toolCalls: (string | null)[] = [];
    const timestamps: string[] = [];
    const substituted: number[] = [];

    for (const row of rows) {
      // #3342: raw text params pass through sanitizeText (NUL → U+FFFD);
      // #5294: toolCalls below goes through jsonbSafe — jsonb rejects \u0000.
      taskIds.push(this.sanitizeText(row.task_id));
      messageIds.push(this.sanitizeText(row.message_id ?? null));
      seqs.push(row.seq);
      roles.push(this.sanitizeText(row.role));
      contents.push(this.sanitizeText(row.content ?? null));
      // #2426 Phase C+: Guard jsonb[] cast — validate JSON before pushing to pg array
      // pg transforms JS string[] into Postgres array literal {val1,val2,...}
      // which breaks if strings contain commas, braces, quotes. Validate + stringify safely.
      let substitutedInRow = 0;
      if (row.tool_calls) {
        try {
          const safe = this.jsonbSafe(row.tool_calls);
          // Verify round-trip to catch non-serializable values
          JSON.parse(safe.json);
          toolCalls.push(safe.json);
          substitutedInRow = safe.substituted;
        } catch {
          // Non-serializable tool_calls — store null rather than break the entire batch
          toolCalls.push(null);
        }
      } else {
        toolCalls.push(null);
      }
      // The store already holds this row: the bind is sent again, nothing new is written.
      substituted.push(storedAgain.has(row) ? 0 : substitutedInRow);
      timestamps.push(row.ts);
    }

    return {
      rows,
      taskIds,
      messageIds,
      seqs,
      roles,
      contents,
      toolCalls,
      timestamps,
      substituted,
      taken: rows.map(() => false),
    };
  }

  /** #5312: the rows `[from, to)` of a bound batch were carried by a statement the server took. */
  private static markTaken(bound: BoundMessageRows, from: number, to: number): void {
    for (let i = from; i < to; i++) bound.taken[i] = true;
  }

  /**
   * #5312: the lone surrogates the TAKEN rows of a bound batch carried, per
   * task, added to what the write wrote so far. A row no statement took
   * contributes nothing.
   */
  private collectWritten(bound: BoundMessageRows, written: WrittenSubstituted): void {
    for (let i = 0; i < bound.rows.length; i++) {
      if (!bound.taken[i] || bound.substituted[i] === 0) continue;
      const taskId = bound.rows[i].task_id;
      written.set(taskId, (written.get(taskId) ?? 0) + bound.substituted[i]);
    }
  }

  /** #5312: count, per task, what ONE write wrote as U+FFFD, and name each conversation (`countSubstituted`). */
  private countWritten(written: WrittenSubstituted, label: string): void {
    for (const [taskId, substituted] of written) this.countSubstituted(label, taskId, substituted);
  }

  private static readonly INSERT_MESSAGES_SQL = `
      INSERT INTO messages (task_id, message_id, seq, role, content, tool_calls, ts)
      SELECT * FROM UNNEST(
        $1::text[], $2::text[], $3::integer[], $4::text[], $5::text[], $6::jsonb[], $7::timestamptz[]
      )
      ON CONFLICT (task_id, seq) DO NOTHING
    `;

  /** #5312: the batched INSERT for the rows `[from, to)` of a bound batch — one statement, in autocommit. */
  private async sendMessages(client: pg.PoolClient, bound: BoundMessageRows, from: number, to: number): Promise<void> {
    const whole = from === 0 && to === bound.rows.length;
    const column = <T>(values: T[]): T[] => (whole ? values : values.slice(from, to));
    await client.query(PgUnifiedStoreWriter.INSERT_MESSAGES_SQL, [
      column(bound.taskIds),
      column(bound.messageIds),
      column(bound.seqs),
      column(bound.roles),
      column(bound.contents),
      column(bound.toolCalls),
      column(bound.timestamps),
    ]);
  }

  /**
   * #5312 — send the batch the server refused again, in halves, left to right.
   *
   * One statement carries a whole batch (`UNNEST`), so one row the server
   * rejects failed every row of it: measured on ai-01, 11/12, holes of whole
   * batches. The cause of the day is closed (#5303); any other refusal a row
   * can carry would do the same. So, outside a transaction, when the server
   * answers a refusal for the rows (`isRowRefusal`):
   *
   *   - a half it takes is WRITTEN — the rows before the bad one and the rows
   *     after it, which is the point: before, neither was;
   *   - a half it refuses for a row is halved again, down to the single row,
   *     which is refused FOR GOOD: named in the journal with its key
   *     (`[PG-ROW-REFUSED]`), counted, never written;
   *   - the batch line of #5330 is still written, with what became of the
   *     batch: `accepted=… refused=… held=… statements=…`.
   *
   * When the server takes NOTHING, none of this happened: the batch fails as
   * it did before (third bound below).
   *
   * A refused row leaves a one-row hole in the stored range (see
   * `selectNewMessageRows`). The hole is the truth about the store; a frozen
   * end behind a bad row was not.
   *
   * Three bounds, each with its own way out:
   *
   *   - `SPLIT_MAX_STATEMENTS`. Past it, the rows still unsent are NOT sent:
   *     counted as held, left to the next batch. Nothing is refused about
   *     them, so no row is named. They are a suffix of the batch — the walk is
   *     left to right — which opens no hole above them.
   *   - NOTHING TAKEN IS NOT A ROW'S DOING. The walk is left to right: when it
   *     ends without one row taken, every row it reached was refused alone.
   *     The refusal is the batch's (a conversation whose header the store
   *     lacks fails every row on the foreign key; so does a refused prefix
   *     long enough to eat the budget), not a row's. Nothing has been written:
   *     the batch error is thrown again, the batch fails exactly as before —
   *     fail fast for class 22, retries and breaker for the others — and no
   *     row is named, none having been refused apart from the others.
   *     `SPLIT_SYSTEMATIC_REFUSED` ends such a walk early — four single rows
   *     refused before anything is taken — so a batch the server refuses whole
   *     does not spend its budget at every refresh.
   *   - an error that is not a row refusal (a timeout, a lost connection):
   *     thrown at once. Everything left of it is settled — taken, or refused
   *     alone — so the rows taken are written up to that point and nothing
   *     past it; the retry engine does the rest. On the retry the selection
   *     finds them stored, writes the rows past them, and holds the refused
   *     ones like any hole: no row the server never refused is left behind.
   */
  private async splitRefusedMessages(
    client: pg.PoolClient,
    bound: BoundMessageRows,
    refusal: Error,
  ): Promise<SplitOutcome> {
    const split: {
      /** The walk stopped looking: enough single rows refused, nothing taken. */
      stopped: boolean;
      accepted: number;
      held: number;
      statements: number;
      refused: RefusedMessageRow[];
    } = { stopped: false, accepted: 0, held: 0, statements: 0, refused: [] };

    /** `[from, to)` is known refused as a whole; `by` is the error it was refused with. */
    const halve = async (from: number, to: number, by: Error): Promise<void> => {
      if (to - from === 1) {
        // The server refused this row ALONE, with `by`: it is refused for good.
        split.refused.push({ row: bound.rows[from], error: by });
        if (split.accepted === 0 && split.refused.length >= PgUnifiedStoreWriter.SPLIT_SYSTEMATIC_REFUSED) {
          split.stopped = true;
        }
        return;
      }
      const mid = from + ((to - from) >> 1);
      await probe(from, mid);
      await probe(mid, to);
    };

    const probe = async (from: number, to: number): Promise<void> => {
      if (split.stopped || split.statements >= PgUnifiedStoreWriter.SPLIT_MAX_STATEMENTS) {
        split.held += to - from;
        return;
      }
      split.statements++;
      try {
        await this.sendMessages(client, bound, from, to);
        split.accepted += to - from;
        PgUnifiedStoreWriter.markTaken(bound, from, to);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        // Not a row's refusal: the statement's, the connection's, the server's.
        if (!PgUnifiedStoreWriter.isRowRefusal(error)) throw error;
        await halve(from, to, error);
      }
    };

    await halve(0, bound.rows.length, refusal);
    // Nothing taken: not one row was refused apart from the others — the refusal is the batch's.
    if (split.accepted === 0) return { systematic: true };
    return {
      systematic: false,
      accepted: split.accepted,
      held: split.held,
      statements: split.statements,
      refused: split.refused,
    };
  }

  // ─── Retry + Circuit Breaker ──────────────────────────────────

  /**
   * Legacy best-effort wrapper (void contract unchanged for all existing
   * callers): runs the work through withRetryResult and DISCARDS the outcome.
   */
  private async withRetry(
    label: string,
    fn: () => Promise<UnifiedStoreWriteOutcome | void>,
    rows: number | null = null,
    key: string | null = null
  ): Promise<void> {
    await this.withRetryResult(label, fn, rows, key);
  }

  /**
   * Same retry/breaker discipline as the legacy withRetry, but every terminal
   * state is RETURNED instead of silently absorbed (rework #1134, review ask
   * 2): breaker-skip, deterministic #3342 fail-fast, and retry exhaustion are
   * distinguishable from a commit. The legacy void path delegates here, so the
   * two can never drift apart.
   *
   * #4596 (ii): `fn` MAY return its own outcome — a designed no-op that
   * completed successfully (e.g. `retired-skip` from the dashboard sync) is
   * returned as-is, still counting as a success for the breaker/metrics. A
   * void return keeps the historical 'written'.
   *
   * #5330: `rows` is how many rows the caller handed over (null when it hands
   * over no row list) — carried to the durable failure line, nothing else.
   *
   * #5461: `key` is the dashboard a dashboard write was for — carried to the
   * same line, as one `key=` token. Only the dashboard sync passes one; a
   * write that carries none prints no token.
   */
  private async withRetryResult(
    label: string,
    fn: () => Promise<UnifiedStoreWriteOutcome | void>,
    rows: number | null = null,
    key: string | null = null
  ): Promise<UnifiedStoreWriteOutcome> {
    return this.withRetryGeneric<UnifiedStoreWriteOutcome>(
      label,
      fn,
      ((reason, detail) => ({ ok: false, reason, detail })) as (
        reason: RetryFailureReason,
        detail: string
      ) => UnifiedStoreWriteOutcome,
      () => ({ ok: true, reason: 'written' }),
      rows,
      key,
    );
  }

  /**
   * #5148 — the engine above, typed for an outcome family other than
   * `UnifiedStoreWriteOutcome` (the pinned writer answers with caps, sizes and
   * the heads it read). Each family supplies how its terminal states read.
   */
  private async withRetryGeneric<T>(
    label: string,
    fn: () => Promise<T | void>,
    toFailure: (reason: RetryFailureReason, detail: string) => T,
    toWritten: () => T,
    rows: number | null = null,
    key: string | null = null,
  ): Promise<T> {
    this.metrics.upsertsTotal++;

    if (!this.breaker.allow()) {
      this.metrics.upsertsFailed++;
      const state = this.breaker.getState();
      const detail = `circuit breaker ${state}`;
      // #5616: one line per OPENING of the breaker, not one per skipped call.
      // Nothing reached the server, so this is not a refused batch — but a
      // session lost while the breaker is open used to leave no trace at all.
      if (!this.breakerSkipLogged) {
        this.breakerSkipLogged = true;
        console.warn(`[PgUnifiedStoreWriter] Circuit breaker ${state}, skipping ${label}`);
        this.traceRefusedBatch('breaker-skip', label, new Error(detail), rows, undefined, key);
      }
      return toFailure('breaker-skip', detail);
    }

    let lastError: Error | null = null;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        const outcome = await fn();
        this.breaker.recordSuccess();
        this.breakerSkipLogged = false;
        this.metrics.upsertsSuccess++;
        return outcome ?? toWritten();
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));

        // #3342: data-validation errors (PG SQLSTATE class 22, e.g. 22021 on
        // NUL bytes) are deterministic — retrying the same payload cannot
        // succeed. Fail fast: log, count, return. The breaker is NOT tripped:
        // the database is healthy, the payload is not.
        if (PgUnifiedStoreWriter.isDeterministicDataError(lastError)) {
          this.metrics.upsertsFailed++;
          this.metrics.lastError = lastError.message;
          this.metrics.lastErrorTs = new Date().toISOString();
          console.error(
            `[PgUnifiedStoreWriter] ${label} failed (deterministic data error, not retried): ${lastError.message}`
          );
          this.traceRefusedBatch('deterministic', label, lastError, rows, undefined, key);
          return toFailure('deterministic', lastError.message);
        }

        if (attempt < this.maxRetries) {
          this.metrics.upsertsRetried++;
          const delay = this.baseDelayMs * Math.pow(2, attempt);
          console.warn(
            `[PgUnifiedStoreWriter] ${label} attempt ${attempt + 1}/${this.maxRetries + 1} failed: ${lastError.message}. Retrying in ${delay}ms...`
          );
          await new Promise(r => setTimeout(r, delay));
        }
      }
    }

    // All retries exhausted
    this.breaker.recordFailure();
    this.metrics.upsertsFailed++;
    this.metrics.lastError = lastError?.message;
    this.metrics.lastErrorTs = new Date().toISOString();

    if (this.breaker.getState() === 'OPEN') {
      this.metrics.breakerOpens++;
      // #5616: a new opening (or a failed half-open probe) — the next skip
      // leaves its own line.
      this.breakerSkipLogged = false;
    }

    // Best-effort: log error but do NOT throw (writer failure never blocks caller)
    console.error(
      `[PgUnifiedStoreWriter] ${label} failed after ${this.maxRetries + 1} attempts: ${lastError?.message}. Circuit breaker: ${this.breaker.getState()}`
    );
    this.traceRefusedBatch('exhausted', label, lastError ?? new Error('unknown error'), rows, undefined, key);
    return toFailure('exhausted', lastError?.message ?? 'unknown error');
  }

  /**
   * #5330 — the one durable trace of a batch PostgreSQL refused.
   *
   * Before this, a terminal failure printed to stderr only — which no seat
   * keeps — and moved counters that only tests read: no lane could later say
   * « c'est moi » or « ce n'est pas moi ». The line goes to the journal Logger
   * (the journal file the Logger opened when it was built — on the first
   * traced event of the process: a refusal, since #5312 a lone surrogate,
   * since #5461 a dashboard sync that dropped duplicates)
   * and names the seat, the role and the label on the
   * SAME line as the marker, so a one-line grep finds it and it can be matched
   * with the server's own error line — which carries the same
   * `application_name` — at the same minute. The Logger stamps that line to
   * the second (UTC) and writes the context (`sqlstate`, `ts` to the
   * millisecond) on the lines that follow it.
   *
   * Both terminal states PG answered for are traced: `deterministic` (SQLSTATE
   * class 22, sent once) and `exhausted` (sent `maxRetries + 1` times).
   *
   * #5616: a `breaker-skip` is traced too, ONCE PER OPENING of the breaker (the
   * first skipped write of the opening, the moment `breakerSkipLogged` flips):
   * nothing reached the server, so the line carries `reason=breaker-skip` and
   * the breaker state instead of a server message. Before this it left no
   * durable trace at all — a session lost while the breaker was open could not
   * be attributed.
   *
   * `rows` is what the caller handed over — null when it hands over no row
   * list (a single row, a purge whose rows the server selects itself). It is
   * NOT how many rows the server took before refusing: a refused transaction is
   * rolled back whole.
   *
   * How to read the line: the `key=value` tokens sit before the first ` — `,
   * and the FIRST occurrence of a key is the one to trust; everything after
   * that separator is the server's message, kept for a human. The seat is one
   * token (`resolveSeatId`), printed whole — only the pool name is cut to what
   * the server keeps, so a seat longer than 38 characters is not spelled the
   * same there and here. The control, format and line-separator characters of
   * the message are flattened, so neither a literal the message quotes nor a
   * seat with a space can forge a token, a second line or the display order.
   *
   * Never throws — this runs on the failure path, and a trace must not turn a
   * returned outcome into a rejected call. The line is built under a guard, and
   * so is the fallback that says the journal could not be written (it carries
   * the label, the role, the reason and the row count — the seat and the
   * vintage too, when they can be read — never the server's message); only
   * `console.error` itself is not guarded. A journal FILE that cannot be
   * written is another matter: the real Logger swallows that error itself, so
   * no fallback line is printed — it says so on stderr (`[Logger] Failed to
   * write to log file`) unless its log directory contains `test` or
   * `fixtures`; the stderr line printed by the caller still goes out.
   *
   * #5312: `split` is what became of the batch when the per-row fallback ran
   * (`accepted=… refused=… held=… statements=…`) — four more tokens, before
   * the separator. Present only on a line whose batch was split; without them
   * the batch was lost whole, as before.
   *
   * #5461: `key` is the dashboard a dashboard write was for — one `key=` token
   * after `rows`, on the line and on both fallbacks. Only the dashboard sync
   * (both variants) passes one; every other write prints no token. The key is
   * the dashboard's name in the store, never its content: one line refused for
   * `label=syncRooSyncDashboard` names the dashboard to look at — the refusal
   * of a batch that carried a conflict key twice was, on a fleet of seats
   * writing the same dashboards, attributed to no dashboard at all.
   */
  private traceRefusedBatch(
    reason: RetryFailureReason,
    label: string,
    error: Error,
    rows: number | null,
    split?: string,
    key?: string | null,
  ): void {
    const outcome = split ? ` ${split}` : '';
    const keyToken = PgUnifiedStoreWriter.traceKey(key);
    try {
      const sqlstate = (error as Error & { code?: unknown }).code;
      const message = PgUnifiedStoreWriter.traceMessage(error.message);
      const line =
        `[PG-BATCH-REFUSED] label=${label} seat=${resolveSeatId()} role=writer reason=${reason} ` +
        `rows=${rows ?? 'n/a'}${keyToken} vintage=${resolveServedVintage() ?? 'unknown'}${outcome} — ${message}`;
      getLogger().error(line, {
        sqlstate: typeof sqlstate === 'string' ? sqlstate : null,
        ts: new Date().toISOString(),
      });
    } catch {
      // A trace that cannot be written must not replace the outcome — and the
      // line that says so is read under a guard of its own: the seat, or the
      // server's message, may be exactly what could not be read.
      let fallback =
        `[PG-BATCH-REFUSED] label=${label} role=writer reason=${reason} rows=${rows ?? 'n/a'}${keyToken}${outcome} (journal Logger unavailable)`;
      try {
        fallback =
          `[PG-BATCH-REFUSED] label=${label} seat=${resolveSeatId()} role=writer reason=${reason} ` +
          `rows=${rows ?? 'n/a'}${keyToken} vintage=${resolveServedVintage() ?? 'unknown'}${outcome} (journal Logger unavailable)`;
      } catch {
        // no seat can be read: the line goes out without it
      }
      console.error(fallback);
    }
  }

  /** #5312: the server's message as a trace prints it — one line, with no character that can break the read (see `traceRefusedBatch`). */
  private static traceMessage(message: string): string {
    return message.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ');
  }

  /**
   * #5312: a value of the DATA printed as one `key=value` token — a task id, a
   * message id. Control, format and whitespace runs become `-`, and 128
   * characters are kept: the value can forge neither a token nor a line.
   */
  private static traceToken(value: unknown): string {
    return (typeof value === 'string' ? value : String(value ?? ''))
      .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, '-')
      .slice(0, 128);
  }

  /**
   * #5461: a dashboard key as one `key=` token, with its leading space — empty
   * for a write that carries no key (see `traceRefusedBatch`).
   */
  private static traceKey(key: string | null | undefined): string {
    return key ? ` key=${PgUnifiedStoreWriter.traceToken(key)}` : '';
  }

  /**
   * #5312 — one line per message row PostgreSQL refused on its own.
   *
   * `[PG-ROW-REFUSED] label=upsertMessages seat=<seat> role=writer task=<task_id> seq=<seq> message_id=<id | none> — <the server's message>`
   *
   * The key is the row's in the store: `task_id` and `seq` — the conflict
   * target — and `message_id` when the source gave one. Never the content.
   * `task` and `message_id` are values of the data, printed as one token each
   * (`traceToken`). The line reads like the batch line: the tokens sit before
   * the first ` — `, the server's message follows. It follows ITS batch line
   * (`[PG-BATCH-REFUSED] … refused=1 …`), in the order of the rows.
   *
   * Written once per refusal: a row the next batch sends again and the server
   * refuses again is named again — the batch line already reads once per
   * refused batch (#5330). Never throws, like the batch line; the fallback
   * carries the key, never the server's message.
   */
  private traceRefusedRow(row: MessageRow, error: Error, label: string): void {
    let key = '';
    try {
      key =
        `task=${PgUnifiedStoreWriter.traceToken(row.task_id)} seq=${row.seq} ` +
        `message_id=${row.message_id ? PgUnifiedStoreWriter.traceToken(row.message_id) : 'none'}`;
    } catch {
      // a key that cannot be read is not printed: the row is still named as refused
    }
    try {
      const sqlstate = (error as Error & { code?: unknown }).code;
      getLogger().error(
        `[PG-ROW-REFUSED] label=${label} seat=${resolveSeatId()} role=writer ${key} — ` +
          PgUnifiedStoreWriter.traceMessage(error.message),
        {
          sqlstate: typeof sqlstate === 'string' ? sqlstate : null,
          ts: new Date().toISOString(),
        },
      );
    } catch {
      console.error(`[PG-ROW-REFUSED] label=${label} role=writer ${key} (journal Logger unavailable)`);
    }
  }

  /**
   * #5312 — count the lone surrogates a write wrote as U+FFFD, and name
   * their conversation.
   *
   * `[PG-SURROGATE-SUBSTITUTED] label=<label> seat=<seat> role=writer task=<task_id> substitutions=<n> — <what happened>`
   *
   * `jsonbSafe` replaced them without leaving a trace (#5303): the counter
   * (`loneSurrogateSanitized`) says how many, this line says which
   * conversation, and how many THAT write wrote. Called once the write is
   * durable — the statement taken (autocommit), the transaction committed —
   * so `substitutions` is what the write wrote for the task. A write the
   * server refused, or rolled back, counts and names nothing; so does a row
   * the store already held (its bind's count is zero).
   *
   * One line per task per hour: the refresh worker runs every 2 min, and a
   * conversation that grows carries its surrogates in batch after batch. The
   * counter counts every substitution.
   *
   * Never throws. The fallback carries the label, the task and the count.
   */
  private countSubstituted(label: string, taskId: string, substitutions: number): void {
    if (substitutions <= 0) return;
    this.metrics.loneSurrogateSanitized += substitutions;
    const now = Date.now();
    if (now - (this.surrogateWarnedAt.get(taskId) ?? 0) < 3_600_000) return;
    if (this.surrogateWarnedAt.size >= PgUnifiedStoreWriter.HOLE_HOLD_WARN_MAX_TASKS) {
      this.surrogateWarnedAt.clear();
    }
    this.surrogateWarnedAt.set(taskId, now);
    let task = '';
    try {
      task = `task=${PgUnifiedStoreWriter.traceToken(taskId)} `;
    } catch {
      // a task that cannot be read is not printed: the count still goes out
    }
    try {
      getLogger().error(
        `[PG-SURROGATE-SUBSTITUTED] label=${label} seat=${resolveSeatId()} role=writer ` +
          `${task}substitutions=${substitutions} — ${substitutions} lone UTF-16 surrogate(s) in the data ` +
          `of this write were written as U+FFFD in a jsonb bind (#5303).`,
        { ts: new Date(now).toISOString() },
      );
    } catch {
      console.warn(
        `[PG-SURROGATE-SUBSTITUTED] label=${label} role=writer ${task}` +
          `substitutions=${substitutions} (journal Logger unavailable)`
      );
    }
  }

  /**
   * #5461 — count the journal rows a dashboard sync did not send because their
   * conflict key was already in the batch, and name the dashboard.
   *
   * `[PG-DASHBOARD-DEDUP] label=syncRooSyncDashboard seat=<seat> role=writer key=<dashboard key> dropped=<n> kept=<k> — <what happened>`
   *
   * The batch is deduplicated before it reaches `ON CONFLICT`: PostgreSQL
   * refuses a batch that proposes a key twice, whole. The counter
   * (`dashboardDuplicatesDropped`) says how many rows were not sent, this line
   * says which dashboard, and how many THAT sync dropped. Called once the
   * transaction is committed: a sync the server refused, or rolled back,
   * counts and names nothing.
   *
   * The duplicate is made upstream of this write — the same key handed over
   * twice in one batch (where is not established). This line is how it stays
   * visible, now that the refusal that revealed it is gone.
   *
   * One line per dashboard per hour: every RSM process reconciles the
   * dashboards (#4850), and a dashboard whose source carries the duplicate
   * would otherwise be named at every sync. The counter counts every dropped
   * row. Never throws. The fallback carries the label, the key and the counts.
   */
  private countDashboardDuplicates(dashboardKey: string, dropped: number, kept: number): void {
    if (dropped <= 0) return;
    this.metrics.dashboardDuplicatesDropped += dropped;
    const now = Date.now();
    if (now - (this.dashboardDedupWarnedAt.get(dashboardKey) ?? 0) < 3_600_000) return;
    this.dashboardDedupWarnedAt.set(dashboardKey, now);
    let key = '';
    try {
      key = PgUnifiedStoreWriter.traceKey(dashboardKey);
    } catch {
      // a key that cannot be read is not printed: the count still goes out
    }
    try {
      getLogger().error(
        `[PG-DASHBOARD-DEDUP] label=syncRooSyncDashboard seat=${resolveSeatId()} role=writer${key} ` +
          `dropped=${dropped} kept=${kept} — ${dropped} journal row(s) of this dashboard sync carried a ` +
          `(dashboard_key, message_id) already in the batch; the last occurrence of each was written (#5461).`,
        { ts: new Date(now).toISOString() },
      );
    } catch {
      console.warn(
        `[PG-DASHBOARD-DEDUP] label=syncRooSyncDashboard role=writer${key} ` +
          `dropped=${dropped} kept=${kept} (journal Logger unavailable)`
      );
    }
  }

  // ─── Observability ────────────────────────────────────────────

  getMetrics(): Readonly<WriterMetrics> {
    return { ...this.metrics };
  }

  getBreakerState(): BreakerState {
    return this.breaker.getState();
  }
}
