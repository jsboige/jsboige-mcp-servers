/**
 * Backfill completeness markers (#4131 — review ms#1540 BLOCKER).
 *
 * @module services/unified-store/pg-backfill-marker
 * @issue #4131 (PostgreSQL cutover)
 *
 * WHY — the cutover gates used to be opt-in env flags (`=== '1'`), so a seat
 * with a PG URL got nothing until someone edited its gitignored `.env` by
 * hand. The fix was made the default path; the review (ms#1540) then blocked
 * it on a real hole: the DEFAULT read was gated on a HUMAN flag, while the
 * precondition of a PG read is DATA — the channel history must have been
 * imported. A seat that reads an empty PG store sees an EMPTY mailbox:
 * no error, no breaker trip, no GDrive fallback (under-show — the one
 * failure this channel cannot tolerate; the backfill script says so in its
 * own header, scripts/backfill-roosync-channel.mjs:9-10).
 *
 * THE CONTRACT — the default read resolves ON only when the backfill wrote
 * its completeness marker in PG (`roosync_store_meta`, migrations/012):
 *
 *   - marker present → the store is complete → PG is the default surface;
 *   - marker absent  → GDrive stays the surface, one log line says why;
 *   - explicit `'1'` → the operator forces PG on (backward compat: a seat
 *     that was already PG-primary keeps working without the marker);
 *   - explicit `'0'` → the emergency kill-switch, honoured at call time.
 *
 * BOUNDS — the marker is looked up at most once per TTL (default 5 min,
 * `UNIFIED_STORE_BACKFILL_MARKER_TTL_MS`), never once per call: the lookup
 * is a single indexed row read, but a per-call read on the inbox hot path
 * would be a per-call query. A refresh in flight suppresses the others
 * (one observer per condition), and a stale value is served until the
 * refresh lands — bounded staleness, never a per-call query.
 *
 * RETRY — a lookup that FAILED on a scope never proven complete is retried
 * after a SHORT delay (default 15 s, `UNIFIED_STORE_BACKFILL_MARKER_RETRY_MS`),
 * not after the full TTL (#5859). Measured on ai-01, 27/12: a host started at
 * 10:04Z, before PostgreSQL answered (~10:08Z), stored `'absent'` with
 * `checkedAt = now` — the same entry a served "no marker" produces — and served
 * the old GDrive file copy until 10:12-10:13Z: one TTL later, to the second,
 * while 15 hosts did so in silence. A SUCCESSFUL lookup that answers "no
 * marker" keeps the full TTL: that answer is a fact, not a failure.
 *
 * FAIL-SAFE — a scope never proven complete resolves every failure (PG
 * unreachable, table missing because migrations/012 was never applied,
 * marker absent) to `'absent'`, i.e. the GDrive path. A scope already proven
 * complete keeps `'complete'` when a refresh FAILS: an unreachable PG says
 * nothing about the data it holds. Only a successful lookup that no longer
 * finds the marker closes it (#4131 — see doRefresh).
 *
 * SILENCE — `formatBackfillFileCopyNotice` says it in one line to the tool
 * answers (`roosync_dashboard read`, `roosync_messages inbox`) while the seat
 * has a PG URL and the scope is unproven after a FAILURE (#5859): the reader
 * no longer has to compare dates to discover it was served the file copy.
 * No line while the READ gate of the scope is open: the read then goes to
 * PostgreSQL, the marker routes nothing (`formatBackfillFileCopyNoticeForRead`,
 * pg-read-gates.ts).
 *
 * SCOPE — the GDrive tree is SHARED (`.shared-state/messages`; `inbox/` has
 * no recipient index, which is why the historical sweep was fleet-wide), so
 * one backfill of that tree covers the fleet: the marker is fleet-wide.
 *
 * CONNECTION — the lookup uses its OWN short-lived client (3 s connect and
 * statement timeouts by default), not the shared reader pool: a marker
 * lookup must not instantiate — nor hold open — the seat's PG pool, and it
 * must not be able to keep the process alive. SSL comes from the connection
 * string (`sslmode=require`), exactly like the reader and the writer. A
 * caller off the request path may pass a longer budget to
 * `ensureBackfillMarkersFresh` (the send CLI does, see there).
 */

import { createLogger } from '@vibesync/core/utils/logger';
import { hasPgUrl } from './pg-flags.js';

const logger = createLogger('pg-backfill-marker');

/** Which store the marker describes. */
export type BackfillScope = 'channel' | 'dashboard' | 'harmonization';

/**
 * State of the completeness marker for one scope.
 *
 * - `'unknown'` — never looked up (or the lookup is in flight): the default
 *   read stays on GDrive.
 * - `'complete'`— the marker is in PG: the store is complete.
 * - `'absent'`  — no marker (or the lookup failed before any proof): GDrive
 *   stays.
 */
export type BackfillMarkerState = 'unknown' | 'complete' | 'absent';

/** Meta key written by `scripts/backfill-roosync-channel.mjs`. */
export const CHANNEL_BACKFILL_META_KEY = 'channel_backfill_complete_at';

/** Meta key written by `scripts/backfill-roosync-dashboards.mjs`. */
export const DASHBOARD_BACKFILL_META_KEY = 'dashboard_backfill_complete_at';

/**
 * Meta key written by `scripts/backfill-harmonization.mjs` (#3544).
 *
 * The campaign store lives in `<shared-state>/harmonization/campaigns/` and is
 * shared, like the dashboards — one backfill of that tree covers the fleet, so
 * the marker is fleet-wide.
 */
export const HARMONIZATION_BACKFILL_META_KEY = 'harmonization_backfill_complete_at';

/** Default TTL of the marker lookup, in ms. */
const DEFAULT_TTL_MS = 300_000;

/** Default retry delay after a FAILED lookup on a scope never proven, in ms. */
const DEFAULT_FAILURE_RETRY_MS = 15_000;

/** Default connect / statement timeout of the marker lookup, in ms. */
export const BACKFILL_MARKER_LOOKUP_TIMEOUT_MS = 3_000;

const META_KEYS: Record<BackfillScope, string> = {
  channel: CHANNEL_BACKFILL_META_KEY,
  dashboard: DASHBOARD_BACKFILL_META_KEY,
  harmonization: HARMONIZATION_BACKFILL_META_KEY,
};

/** Every scope, in one place — the refresh loops iterate this. */
const ALL_SCOPES: readonly BackfillScope[] = ['channel', 'dashboard', 'harmonization'];

interface CacheEntry {
  state: BackfillMarkerState;
  checkedAt: number;
  /**
   * true when the last lookup FAILED while this scope was still unproven —
   * the state is `'absent'` (file copy), but the answer must be retried after
   * the short delay and the tool answers must say so (#5859).
   */
  failed: boolean;
}

const cache: Record<BackfillScope, CacheEntry> = {
  channel: { state: 'unknown', checkedAt: 0, failed: false },
  dashboard: { state: 'unknown', checkedAt: 0, failed: false },
  harmonization: { state: 'unknown', checkedAt: 0, failed: false },
};

/** In-flight refresh — one observer per condition, never a stampede. */
let inFlight: Promise<void> | null = null;

/** Budget of the in-flight refresh, in ms. */
let inFlightTimeoutMs = 0;

/** TTL of the marker lookup, in ms. */
export function backfillMarkerTtlMs(): number {
  const raw = Number(process.env.UNIFIED_STORE_BACKFILL_MARKER_TTL_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TTL_MS;
}

/** Retry delay after a FAILED lookup on an unproven scope, in ms (#5859). */
export function backfillMarkerFailureRetryMs(): number {
  const raw = Number(process.env.UNIFIED_STORE_BACKFILL_MARKER_RETRY_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_FAILURE_RETRY_MS;
}

/**
 * Is this cache entry fresh? A served answer waits one TTL; a FAILED lookup on
 * an unproven scope waits only the short retry delay (#5859). A scope already
 * proven complete keeps the full TTL when a refresh fails (#4131).
 */
function entryFresh(entry: CacheEntry, now: number): boolean {
  if (entry.state === 'unknown') return false;
  const windowMs =
    entry.failed && entry.state !== 'complete'
      ? backfillMarkerFailureRetryMs()
      : backfillMarkerTtlMs();
  return now - entry.checkedAt <= windowMs;
}

/**
 * Current marker state for a scope.
 *
 * Synchronous by design — the gates that consult it are synchronous. The
 * lookup itself is asynchronous and bounded by the TTL: when the cached
 * value is stale (or absent) a refresh is started in the background and the
 * CACHED value is returned. `'unknown'` therefore means "not known yet" and
 * is treated as `'absent'` by the gates — the GDrive path.
 */
export function getBackfillMarkerState(scope: BackfillScope): BackfillMarkerState {
  const entry = cache[scope];
  if (entry.state === 'unknown') {
    void refreshBackfillMarkers();
    return 'unknown';
  }
  if (!entryFresh(entry, Date.now())) {
    void refreshBackfillMarkers();
  }
  return entry.state;
}

/**
 * Refresh both marker states from PG.
 *
 * @param force - re-read even if a refresh is already in flight (used by the
 *   backfill scripts' own verification path and by tests).
 * @param timeoutMs - connect / statement budget of THIS lookup. A refresh
 *   already in flight is joined only when its budget is at least as large:
 *   a caller asking for more starts its own lookup, since joining a shorter
 *   one would hand it the very timeout it asked to avoid (ms#1625 review).
 *   Overlapping lookups are safe: a failed one never downgrades a proof.
 */
export async function refreshBackfillMarkers(
  force = false,
  timeoutMs = BACKFILL_MARKER_LOOKUP_TIMEOUT_MS
): Promise<void> {
  if (inFlight && !force && timeoutMs <= inFlightTimeoutMs) return inFlight;
  const run: Promise<void> = doRefresh(timeoutMs).finally(() => {
    if (inFlight === run) {
      inFlight = null;
      inFlightTimeoutMs = 0;
    }
  });
  inFlight = run;
  inFlightTimeoutMs = timeoutMs;
  return run;
}

async function doRefresh(timeoutMs: number): Promise<void> {
  const url = process.env.UNIFIED_STORE_PG_URL;
  if (!url) {
    // No store on this host: nothing to mark, the GDrive path is the only one.
    setState('channel', 'absent');
    setState('dashboard', 'absent');
    return;
  }

  let values: Map<string, string>;
  try {
    values = await readMetaValues(url, Object.values(META_KEYS), timeoutMs);
  } catch (error) {
    // Two causes, one safe answer: migrations/012 not applied on this store,
    // or PG unreachable. Both mean "no proof of completeness" → the GDrive
    // path. The message names the likely cause without printing anything
    // from the connection string.
    logger.warn(
      '[backfill-marker] marker lookup failed — a scope already proven complete keeps PG, ' +
      'an unproven one stays on GDrive (migrations/012 not applied on this store, or PG unreachable)',
      { error: String(error) }
    );
    // #4131 — a failed lookup proves nothing about the DATA. Downgrading a
    // proven 'complete' here closed the PG-primary gates for a whole TTL on
    // every PG blip: sends landed on G: only and reads fell back to a G: tree
    // that no longer holds the PG-only history (measured on ai-01, 01/11
    // 16:43-16:57Z: a G:-only send between PG-primary sends of the same
    // process). An unproven scope keeps the fail-safe answer.
    // The warn above already says why: no "marker absent" line on this path.
    for (const scope of ALL_SCOPES) {
      const kept = cache[scope].state === 'complete' ? 'complete' : 'absent';
      // #5859 — only an UNPROVEN scope carries the failure flag: the proven
      // case keeps its state and its full TTL (#4131, untouched). The flag
      // shortens the next lookup to the retry delay and makes the file-copy
      // warning visible in the tool answers.
      setState(scope, kept, false, kept !== 'complete');
    }
    return;
  }

  for (const scope of ALL_SCOPES) {
    const value = values.get(META_KEYS[scope]);
    setState(scope, value && value.trim().length > 0 ? 'complete' : 'absent');
  }
}

/**
 * Read the meta rows of the given keys in ONE query, on a short-lived client.
 *
 * @returns the values found (a key with no row is simply absent from the map).
 */
async function readMetaValues(
  url: string,
  keys: string[],
  timeoutMs: number
): Promise<Map<string, string>> {
  const { default: pg } = await import('pg');
  const client = new pg.Client({
    connectionString: url,
    connectionTimeoutMillis: timeoutMs,
    statement_timeout: timeoutMs,
  });
  const values = new Map<string, string>();
  try {
    await client.connect();
    const result = await client.query(
      'SELECT key, value FROM roosync_store_meta WHERE key = ANY($1)',
      [keys]
    );
    for (const row of result.rows) {
      const value = row?.value;
      if (typeof row?.key === 'string' && value !== null && value !== undefined) {
        values.set(row.key, String(value));
      }
    }
  } finally {
    await client.end().catch(() => {});
  }
  return values;
}

function setState(
  scope: BackfillScope,
  state: BackfillMarkerState,
  logAbsent = true,
  failed = false
): void {
  const previous = cache[scope].state;
  cache[scope] = { state, checkedAt: Date.now(), failed };
  if (logAbsent && state === 'absent' && previous !== 'absent') {
    logger.info(
      `[backfill-marker] no '${META_KEYS[scope]}' marker in PG — the default PG read stays OFF ` +
      'and GDrive keeps serving this surface (run the backfill script to import the history)'
    );
  }
}

/**
 * Make sure the marker states are resolved (and fresh) before a caller that
 * CAN await decides.
 *
 * The synchronous gates serve the cached value; a caller that can await (the
 * MCP startup, the CLI helpers) uses this to close the 'unknown' window — an
 * unresolved marker reads as "no proof of completeness", which on a
 * PG-primary seat would be one empty inbox.
 *
 * @param options.timeoutMs - connect / statement budget of the lookup when
 *   one is needed (default 3 s, the request-path budget). A one-shot process
 *   that sends nothing until it decides may wait longer: the send CLI passes
 *   15 s, because a 3 s lookup that loses a PG busy burst sends the worker
 *   report to G: (#4131 — measured on ai-01, 02/11 07:10:26Z: connect
 *   timeout while ~20 RSM hosts restarting at once took 5-6 s per inbox read).
 */
export async function ensureBackfillMarkersFresh(
  options: { timeoutMs?: number } = {}
): Promise<void> {
  const now = Date.now();
  const fresh = ALL_SCOPES.every((scope) => entryFresh(cache[scope], now));
  if (fresh) return;
  await refreshBackfillMarkers(false, options.timeoutMs ?? BACKFILL_MARKER_LOOKUP_TIMEOUT_MS);
}

/**
 * True while a scope is still UNPROVEN after a FAILED lookup — as opposed to a
 * lookup that answered "no marker" (#5859). The gates serve the file copy in
 * that state; `formatBackfillFileCopyNotice` adds the seat's PG URL condition.
 */
export function isBackfillMarkerUnprovenAfterFailure(scope: BackfillScope): boolean {
  const entry = cache[scope];
  return entry.failed && entry.state !== 'complete';
}

/**
 * One-line warning for an answer served from the file copy while PostgreSQL
 * is configured but its marker is unproven after a failed lookup (#5859).
 *
 * null when the seat has no PG URL, the scope is proven complete, or the last
 * lookup ANSWERED ("no marker" is an answer, not a failure) — so the line
 * disappears as soon as PG serves.
 *
 * GATE-BLIND, by design: this module does not read the gates (they read it).
 * "Served from the file copy" is the caller's fact, and it does not hold while
 * the READ gate of the scope is open — the read then goes to PostgreSQL. A
 * tool that serves a read calls `formatBackfillFileCopyNoticeForRead`
 * (pg-read-gates.ts), which returns null there.
 *
 * @param scope - which marker gates the surface served.
 * @param newestItemAt - timestamp of the newest item served (ISO string or
 *   Date); omitted or null when the answer served no item.
 */
export function formatBackfillFileCopyNotice(
  scope: BackfillScope,
  newestItemAt?: string | Date | null
): string | null {
  if (!hasPgUrl() || !isBackfillMarkerUnprovenAfterFailure(scope)) return null;
  const retryS = Math.max(1, Math.round(backfillMarkerFailureRetryMs() / 1000));
  const newest =
    newestItemAt instanceof Date ? newestItemAt.toISOString() : newestItemAt ?? null;
  let notice =
    `⚠️ Copie fichier (GDrive) servie — la lecture PostgreSQL a échoué ` +
    `(réessai automatique après ${retryS} s). Ces lectures ne viennent pas du magasin PG.`;
  if (newest) notice += ` Élément le plus récent servi : ${newest}.`;
  return notice;
}

/**
 * Force a marker state (hot-reload / test seam).
 *
 * @param scope - which marker.
 * @param state - the state to force.
 */
export function setBackfillMarkerState(scope: BackfillScope, state: BackfillMarkerState): void {
  cache[scope] = { state, checkedAt: Date.now(), failed: false };
}

/**
 * Drop the cached states (test seam).
 *
 * The cache is not keyed by URL and `UNIFIED_STORE_PG_URL` is not reloadable
 * today. Whatever makes it reloadable must call this, or a `'complete'`
 * proven on the old store survives a failed lookup on the new one.
 */
export function resetBackfillMarkerCache(): void {
  cache.channel = { state: 'unknown', checkedAt: 0, failed: false };
  cache.dashboard = { state: 'unknown', checkedAt: 0, failed: false };
  inFlight = null;
  inFlightTimeoutMs = 0;
}
