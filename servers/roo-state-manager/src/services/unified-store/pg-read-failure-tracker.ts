/**
 * #5884 — last PostgreSQL READ failure, per dashboard key.
 *
 * `readDashboardFromPg()` returns `null` in three different situations:
 * the read gate is off, PostgreSQL answered "no row", or the READ FAILED.
 * Its caller (`readDashboardFile`) falls back to the GDrive file in all
 * three, and until now the answer said nothing about which one happened:
 * a read served from an old file copy because PG threw was silent (measured
 * on ai-01, 27/12: `roosync_dashboard read` answered `success: true`, newest
 * item 20:14Z while PG was down).
 *
 * The store owns the only place where those three outcomes are told apart,
 * so it records the failure here (key + reason + instant) and clears it on
 * success or "no row". The read path peeks at it right after the call to
 * word one line (markdown) and one field (json).
 *
 * Deliberately a separate module: dashboard.ts must not add a new import
 * from roosync-dashboard-store.ts (existing suites mock that module with a
 * fixed export list), and this tracker is tiny enough to be imported by both
 * sides with no cycle (the store side imports it too).
 */

/** One recorded read failure. `seq` orders failures within a process. */
export interface PgReadFailure {
  /** Instant the read failed (ISO 8601). */
  at: string;
  /** Short error text (bounded, never null). */
  reason: string;
  /** Monotonic sequence, lets a caller tell a fresh failure from a stale one. */
  seq: number;
}

const failures = new Map<string, PgReadFailure>();
let seq = 0;

/** Type guard: the shape the JSON field carries. */
export function isPgReadFailure(value: unknown): value is PgReadFailure {
  return !!value && typeof value === 'object'
    && typeof (value as PgReadFailure).at === 'string'
    && typeof (value as PgReadFailure).reason === 'string'
    && typeof (value as PgReadFailure).seq === 'number';
}

/** Record a failed PG dashboard read (the caller falls back to the file). */
export function recordDashboardPgReadFailure(key: string, error: unknown): PgReadFailure {
  const entry: PgReadFailure = {
    at: new Date().toISOString(),
    reason: errorText(error),
    seq: ++seq,
  };
  failures.set(key, entry);
  return entry;
}

/** The key was served by PG, answered "no row", or the gate was off. */
export function clearDashboardPgReadFailure(key: string): void {
  failures.delete(key);
}

/** Last recorded failure for the key, if any (does not clear). */
export function lastDashboardPgReadFailure(key: string): PgReadFailure | undefined {
  return failures.get(key);
}

/** Test seam: forget every recorded failure. */
export function resetDashboardPgReadFailures(): void {
  failures.clear();
}

function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}
