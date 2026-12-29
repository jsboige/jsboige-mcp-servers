/**
 * #5884 — one failed PostgreSQL dashboard READ, carried per CALL.
 *
 * `readDashboardFromPg()` returns `null` in three different situations: the
 * read gate is off, PostgreSQL answered "no row", or the READ FAILED. Its
 * caller (`readDashboardFile`) falls back to the GDrive file in all three,
 * and the answer must say which one happened when the read failed (measured
 * on ai-01, 27/12: `roosync_dashboard read` answered `success: true`, newest
 * item 20:14Z while PG was down).
 *
 * The first delivery (ms#2507) kept a per-KEY map: two concurrent reads of the
 * same dashboard could lend each other their failure, or erase it (ai-01
 * review of #2507, point 2). The outcome now travels back through the CALL
 * (`readDashboardFromPg(key, onOutcome)`) and nothing is shared between two
 * calls. This module keeps only what both sides need: the shape and its
 * builder.
 *
 * Deliberately a separate module: dashboard.ts must not add a new import from
 * roosync-dashboard-store.ts (existing suites mock that module with a fixed
 * export list).
 */
import { maskSecretTextForPublication } from '@vibesync/core/utils/secret-redaction';

/** One recorded read failure. `seq` orders failures within a process. */
export interface PgReadFailure {
  /** Instant the read failed (ISO 8601). */
  at: string;
  /** Short error text (bounded, masked, never null). */
  reason: string;
  /** Monotonic sequence (diagnostic order only). */
  seq: number;
}

let seq = 0;

const REASON_MAX = 200;

/**
 * Masked, bounded error text — the one form that may leave the process
 * (answer notice and journal alike; #5884 follow-up, ai-01 review of ms#2515).
 *
 * Mask FIRST, cut AFTER. Cutting at 200 characters before the mask sliced a
 * credential that straddled the cut: the fragment no longer matched any
 * pattern (a DSN whose `@host` fell past the cut, a `PASSWORD=` value left
 * with fewer than 8 characters, an `sk-` key under 20…) and its beginning
 * stayed readable. The mask sees the WHOLE text; the cut only shortens an
 * already-masked string, so it cannot re-expose anything.
 */
export function pgReadFailureReason(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const masked = maskSecretTextForPublication(text);
  return masked.length > REASON_MAX ? `${masked.slice(0, REASON_MAX)}…` : masked;
}

/**
 * Build the failure carried by one read call.
 *
 * `reason` is bounded and goes through the publication mask (#5884 pt3): a raw
 * PostgreSQL error can quote a credential (a DSN with a password, a bearer
 * token echoed by a proxy) and this text is rendered in the answer.
 */
export function makePgReadFailure(error: unknown): PgReadFailure {
  return {
    at: new Date().toISOString(),
    reason: pgReadFailureReason(error),
    seq: ++seq,
  };
}
