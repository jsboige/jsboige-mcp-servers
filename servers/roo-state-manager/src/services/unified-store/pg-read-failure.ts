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
    reason: maskSecretTextForPublication(errorText(error)),
    seq: ++seq,
  };
}

function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}
