/**
 * Writer factory — instantiates the correct UnifiedStoreWriter based on env config
 *
 * @module services/unified-store/writer-factory
 * @issue #2426 Phase B (Epic #2191 unified store)
 *
 * Env-gate logic:
 *   - a PG URL is set → PgUnifiedStoreWriter (the PG cutover is the DEFAULT
 *     path, #4131 — UNIFIED_STORE_DUAL_WRITE only remains as a kill-switch:
 *     '0'/'false' restores the Null writer)
 *   - Otherwise → NullUnifiedStoreWriter (no-op, zero overhead)
 *
 * The factory is idempotent: repeated calls return the same instance
 * (singleton pattern matching SkeletonCacheService's approach).
 */

import type { IUnifiedStoreWriter } from './UnifiedStoreWriter.js';
import { NullUnifiedStoreWriter } from './UnifiedStoreWriter.js';
import { PgUnifiedStoreWriter } from './PgUnifiedStoreWriter.js';
import { isPgFlagOn } from '@vibesync/core/services/unified-store/pg-flags';

let instance: IUnifiedStoreWriter | null = null;

/**
 * Create or return the singleton writer instance.
 *
 * Called from SkeletonCacheService (or startup) when the dual-write
 * env-gate needs to be evaluated. Once created, the instance is reused
 * for the lifetime of the MCP process.
 */
export function getUnifiedStoreWriter(): IUnifiedStoreWriter {
  if (instance) return instance;

  const pgUrl = process.env.UNIFIED_STORE_PG_URL;

  if (pgUrl && isPgFlagOn('UNIFIED_STORE_DUAL_WRITE')) {
    console.error(
      `[UnifiedStore] Dual-write ENABLED — connecting to ${maskConnectionString(pgUrl)}`
    );
    instance = new PgUnifiedStoreWriter({
      connectionString: pgUrl,
      poolMax: parseInt(process.env.UNIFIED_STORE_POOL_MAX ?? '5', 10),
      // #4131 B15 — default 15 s (was 5 s: statement timeouts fired under
      // mailbox load); env overrides still win.
      statementTimeoutMs: parseInt(process.env.UNIFIED_STORE_TIMEOUT_MS ?? '15000', 10),
      connectionTimeoutMillis: parseInt(process.env.UNIFIED_STORE_CONNECT_TIMEOUT_MS ?? '15000', 10),
      // #4731 — same idle recycling as the reader factory (30 s default).
      idleTimeoutMillis: parseInt(process.env.UNIFIED_STORE_IDLE_TIMEOUT_MS ?? '30000', 10),
      // #5403 — lockBeaconPoolMax was declared on the writer config but never
      // wired here, so the beacon pool stayed at its hard-coded default of 3
      // (3 leaked beacons = no holder could arm one any more).
      lockBeaconPoolMax: parseInt(process.env.UNIFIED_STORE_LOCK_BEACON_POOL_MAX ?? '3', 10),
    });
  } else {
    console.error('[UnifiedStore] Dual-write DISABLED — using NullUnifiedStoreWriter');
    instance = new NullUnifiedStoreWriter();
  }

  return instance;
}

/**
 * Reset the singleton (for testing or config hot-reload).
 * Does NOT close the previous instance — caller must handle lifecycle.
 */
export function resetWriterInstance(): void {
  instance = null;
}

/** #5278 — what `readMessageAppendCounters` reports. */
export interface MessageAppendCounters {
  /** Batches appended past the stored top, on an anchor. */
  anchored: number;
  /** Batches held back: nothing appended, the hole stays healable. */
  held: number;
  /** Held batches whose anchor was ambiguous — a subset of `held`. */
  ambiguous: number;
  /**
   * #5278: rows before an anchor that an append left unwritten, counted per
   * append (a SIGHTING): a hole resent by later appends is counted again, so
   * this is not a number of distinct rows.
   */
  preAnchorSkipped: number;
  /**
   * #5278: of those, the rows no stored row of the task carries the role of at
   * the same instant. A LOWER bound on the absent rows: a missing twin of a
   * stored sibling is counted with the drifted ones.
   */
  preAnchorAbsent: number;
  /**
   * #5322: rows a batch placed where the store cannot vouch for them and that
   * were NOT written — inside an inner hole of a non-contiguous task, BELOW
   * the lowest seq the store holds, or ABOVE the stored top without the run
   * from it: no batch carries the proof of where those rows sit. A SIGHTING
   * (per batch), not a number of distinct rows, and it does not say which of
   * the three reasons it carries. Optional: a leader published before #5322
   * carries no such field, and a reader that does not know it must not fail on
   * it.
   */
  holeHeld?: number;
}

/**
 * #5278 — the message-append counters of the live writer. A batch held for
 * long was visible only through a console.warn limited to one line per task
 * per hour; this is what the diagnostic surface reads.
 *
 * READS the singleton without creating it: a health probe must not bring a
 * writer into existence. null when this process holds no PG writer — none was
 * created yet (the first write creates it), or dual-write is disabled. The
 * writer is a per-process singleton (one MCP server per session), so the
 * counts cover THIS process only, since it started — never a machine total.
 * #5324: the appends are carried by the Worker A leader, which publishes these
 * at each tick (worker-a-status.ts) — that is what `health` reports.
 */
export function readMessageAppendCounters(): MessageAppendCounters | null {
  if (!(instance instanceof PgUnifiedStoreWriter)) return null;
  const metrics = instance.getMetrics();
  return {
    anchored: metrics.messageAppendsAnchored,
    held: metrics.messageAppendsHeld,
    ambiguous: metrics.messageAppendsAmbiguous,
    preAnchorSkipped: metrics.messageAppendsPreAnchorSkipped,
    preAnchorAbsent: metrics.messageAppendsPreAnchorAbsent,
    holeHeld: metrics.messageAppendsHoleHeld,
  };
}

/**
 * #5616 — what `readWriteOutcomeCounters` reports: the writer's durable write
 * failures, apart from the message-append counters above. `upsertsFailed`
 * counts every write the writer answered `ok:false` for (`deterministic`
 * refusal, retries exhausted, breaker skip); `lastErrorTs` is the ISO instant
 * of the last one — null before any failure. The pair is what the status
 * needs: `upsertsFailed` alone cannot tell a failure from this tick from one
 * of yesterday.
 */
export interface WriteOutcomeCounters {
  upsertsFailed: number;
  lastErrorTs: string | null;
}

/**
 * #5616 — the live writer's write-outcome counters. Same reading contract as
 * `readMessageAppendCounters`: READS the singleton without creating it, null
 * when this process holds no PG writer, per-process and since it started.
 */
export function readWriteOutcomeCounters(): WriteOutcomeCounters | null {
  if (!(instance instanceof PgUnifiedStoreWriter)) return null;
  const metrics = instance.getMetrics();
  return {
    upsertsFailed: metrics.upsertsFailed,
    lastErrorTs: metrics.lastErrorTs ?? null,
  };
}

/**
 * Mask credentials in connection string for logging.
 * postgres://user:secret@host/db → postgres://user:***@host/db
 */
function maskConnectionString(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.password) {
      parsed.password = '***';
    }
    return parsed.toString();
  } catch {
    return '<invalid-url>';
  }
}
