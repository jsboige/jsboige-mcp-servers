/**
 * PG persistence for the RooSync dashboards (#3151 Phase C).
 *
 * @module services/unified-store/roosync-dashboard-store
 *
 * Splits the GDrive dashboard markdown across the two tables created in
 * migrations/002 and completed by migrations/006:
 *
 *   `roosync_dashboards`        ← frontmatter (status_json) + Status markdown (content)
 *   `roosync_dashboard_messages`← the intercom journal, one row per message
 *
 * Read path — same contract as the Phase B message channel
 * (roosync-channel-read.ts): PG-primary behind a dedicated env gate, GDrive
 * fallback on PG failure OR key miss (under-show protection — a store that
 * was never backfilled must present as "not found", not as an empty
 * dashboard, so the caller falls back to the file).
 *
 *   UNIFIED_STORE_DASHBOARD_READ_PG=1 + UNIFIED_STORE_PG_URL + reader non-Null
 *
 * Write path — dual-write behind the shared channel gate (writer-factory:
 * UNIFIED_STORE_DUAL_WRITE + UNIFIED_STORE_PG_URL). Unlike the message
 * channel's fire-and-forget, callers AWAIT `dualWriteDashboardSync`: the
 * dashboard is a single hot key written by 6 machines and PG becomes the
 * read-primary store, so a lagging mirror would under-show the very next
 * reader. The await is latency-only — this function never throws, so a hard
 * PG failure still degrades to the GDrive-only behavior (breaker caps the
 * retry cost after 3 consecutive failures).
 */

import type { Dashboard, IntercomMessage } from '../../tools/roosync/dashboard-schemas.js';
import type {
  ArchivedDashboardBatchWindow,
  ArchivePgGap,
  RooSyncDashboardRow,
  RooSyncDashboardMessageRow,
  DashboardTagCensusRow,
  DashboardRetirementMark,
  DashboardEntryRead,
} from './types.js';
import type { DashboardListFact, IUnifiedStoreReader } from './UnifiedStoreReader.js';
import type { RooSyncLockAcquireStatus, RooSyncLockHolderLiveness, UnifiedStoreWriteOutcome } from './UnifiedStoreWriter.js';
import { getUnifiedStoreReader } from './reader-factory.js';
import {
  PgUnifiedStoreReader,
  type CensusPredicate,
  type CensusStep,
  type CensusTrace,
} from './PgUnifiedStoreReader.js';
import { isPgConnectionTimeout, withColdPoolResume } from './pg-cold-pool-resume.js';
import { getUnifiedStoreWriter } from './writer-factory.js';
import { makePgReadFailure, pgReadFailureReason, type PgReadFailure } from './pg-read-failure.js';
import { normalizeDashboardMachineId } from '../../utils/dashboard-activity.js';
import { isPgFlagOn } from '@vibesync/core/services/unified-store/pg-flags';
import {
  isDashboardPgPrimaryEnabled,
  isDashboardReadPgEnabled,
} from '@vibesync/core/services/unified-store/pg-read-gates';
import { createLogger } from '@vibesync/core/utils/logger';

const logger = createLogger('roosync-dashboard-store');

/**
 * Returns the dashboard reader when the Phase C read gate is on, else null.
 *
 * Read at call time (not import time) so tests and config reloads can toggle
 * it without a process restart — same as getChannelPgReader.
 *
 * #4131 + review ms#1540 — the gate is resolved by `pg-read-gates.ts`: the
 * DEFAULT is gated on DATA — the dashboard backfill's completeness marker in
 * PG (`roosync_store_meta`, migrations/012). A store that was never
 * imported would otherwise answer a dashboard key with an EMPTY dashboard
 * (a row with no journal) instead of falling back to the GDrive file — the
 * dashboard flavour of under-show. An explicit `'1'` still forces PG on; an
 * explicit `'0'` turns it off at call time.
 */
export function getDashboardPgReader(): IUnifiedStoreReader | null {
  if (!isDashboardReadPgEnabled()) return null;
  if (!process.env.UNIFIED_STORE_PG_URL) return null;
  const reader = getUnifiedStoreReader();
  if (reader.isNull()) return null;
  return reader;
}

/**
 * #4131 G-B lot 2 — true when the dashboard write-primary gate is on: PG is
 * written FIRST and the GDrive file becomes a bounded best-effort mirror.
 *
 * Mirrors isChannelPgPrimary (roosync-channel-write.ts) exactly, including the
 * Null-writer guard: UNIFIED_STORE_DUAL_WRITE is required because
 * writer-factory only builds a real PgUnifiedStoreWriter under that flag —
 * without it the writer is the Null writer whose syncRooSyncDashboard is a
 * silent no-op, a PG_PRIMARY gate on it would report success while nothing
 * landed (review #1030, same trap as the channel).
 *
 * #4131 + review ms#1540 — the DEFAULT is gated on the dashboard backfill's
 * completeness marker: PG may only become the primary surface once the
 * dashboard history is in PG, otherwise the file half (which is then only a
 * bounded mirror) would be the only place the old content lives.
 */
export function isDashboardPgPrimary(): boolean {
  return isDashboardPgPrimaryEnabled()
    && isPgFlagOn('UNIFIED_STORE_DUAL_WRITE')
    && !!process.env.UNIFIED_STORE_PG_URL;
}

/**
 * #4131 G-B lot 2 — same read as readDashboardFromPg, WITHOUT the
 * UNIFIED_STORE_DASHBOARD_READ_PG gate. For internal decision inputs of the
 * write path (condensation delta anchor, post-write store verification) on a
 * host whose READ gate is still off but whose write side is PG-primary: the
 * write path already talks to PG through the dual-write, the READ_PG gate
 * only decides which surface serves FLEET reads (same rationale as the #3782
 * guard-a probe). Returns null when the write-half prerequisites are absent,
 * PG fails, or the key has no row.
 */
export async function readDashboardFromPgUngated(key: string): Promise<Dashboard | null> {
  if (!isDashboardPgPrimary()) return null;
  try {
    const reader = getUnifiedStoreReader();
    if (reader.isNull()) return null;
    const result = await reader.getRooSyncDashboard(key);
    if (!result) return null;
    return mapRowsToDashboard(result.dashboard, result.messages);
  } catch (error) {
    logger.warn('[dashboard-pg] ungated read failed — caller falls back', { key, error: pgReadFailureReason(error) });
    return null;
  }
}

/**
 * Split a dashboard key ('machine-foo' | 'workspace-Bar' | 'global') into the
 * machine_id / workspace columns. Mirrors buildDashboardKey's strip rules —
 * the stored columns are informational (type queries), the key stays the
 * identity.
 */
function keyToMachineWorkspace(dashboard: Dashboard): {
  machine_id: string | null;
  workspace: string | null;
} {
  if (dashboard.type === 'machine') {
    return { machine_id: dashboard.key.replace(/^machine-/, ''), workspace: null };
  }
  if (dashboard.type === 'workspace') {
    return { machine_id: null, workspace: dashboard.key.replace(/^workspace-/, '') };
  }
  return { machine_id: null, workspace: null };
}

/** Map an in-memory Dashboard to the dashboard row + journal rows. */
export function mapDashboardToRows(dashboard: Dashboard): {
  row: RooSyncDashboardRow;
  messages: RooSyncDashboardMessageRow[];
} {
  const { machine_id, workspace } = keyToMachineWorkspace(dashboard);
  const status: RooSyncDashboardRow['status_json'] = {
    lastModified: dashboard.lastModified,
    lastModifiedBy: {
      machineId: dashboard.lastModifiedBy.machineId,
      workspace: dashboard.lastModifiedBy.workspace,
      ...(dashboard.lastModifiedBy.worktree !== undefined
        ? { worktree: dashboard.lastModifiedBy.worktree }
        : {}),
    },
    totalMessages: dashboard.intercom.totalMessages,
  };
  if (dashboard.intercom.lastCondensedAt !== undefined) {
    status.lastCondensedAt = dashboard.intercom.lastCondensedAt;
  }
  if (dashboard.status.lastDiffCommit !== undefined) {
    status.lastDiffCommit = dashboard.status.lastDiffCommit;
  }

  return {
    row: {
      key: dashboard.key,
      type: dashboard.type,
      machine_id,
      workspace,
      content: dashboard.status.markdown ?? '',
      status_json: status,
    },
    messages: dashboard.intercom.messages.map(m => mapIntercomMessageToRow(dashboard.key, m)),
  };
}

function mapIntercomMessageToRow(key: string, m: IntercomMessage): RooSyncDashboardMessageRow {
  return {
    dashboard_key: key,
    message_id: m.id,
    author_machine: m.author.machineId,
    author_workspace: m.author.workspace,
    content: m.content,
    // #4003 — tags persistés à nouveau (colonne déjà là, tenue à [] depuis le
    // retrait du format 2026-04) : normalisés côté append, relu par mapRowsToDashboard.
    tags: m.tags ?? [],
    team_stage: m.teamStage ?? null,
    reply_to: m.reply_to ?? null,
    acknowledged_at: m.acknowledged_at ?? null,
    archived_at: null,
    created_at: m.timestamp,
  };
}

/**
 * Inverse of {@link mapDashboardToRows}: reconstruct the in-memory Dashboard.
 *
 * `message_id`-less journal rows (hand-inserted legacy) get a deterministic
 * id derived from the BIGSERIAL — stable across reads, which the #2328 merge
 * and reply_to references require.
 */
export function mapRowsToDashboard(
  row: RooSyncDashboardRow,
  messages: RooSyncDashboardMessageRow[]
): Dashboard {
  const reconstructed: IntercomMessage[] = messages.map(mapRowToIntercomMessage);

  const dashboard: Dashboard = {
    type: row.type,
    key: row.key,
    lastModified: row.status_json.lastModified,
    lastModifiedBy: row.status_json.lastModifiedBy,
    status: { markdown: row.content },
    intercom: {
      messages: reconstructed,
      totalMessages: row.status_json.totalMessages ?? reconstructed.length,
    },
  };
  if (row.status_json.lastCondensedAt !== undefined) {
    dashboard.intercom.lastCondensedAt = row.status_json.lastCondensedAt;
  }
  if (row.status_json.lastDiffCommit !== undefined) {
    dashboard.status.lastDiffCommit = row.status_json.lastDiffCommit;
  }
  return dashboard;
}

/**
 * One journal row → one intercom message.
 *
 * The single mapping the live dashboard read and the archive batch read share
 * (#4131 residual): a message must read the same from either surface, or the
 * PG fallback of `read_archive` would hand the organ a shape the file path
 * never produces.
 */
export function mapRowToIntercomMessage(m: RooSyncDashboardMessageRow): IntercomMessage {
  const msg: IntercomMessage = {
    id: m.message_id ?? `${m.author_machine}:${m.author_workspace}:pg-${m.id}`,
    timestamp: m.created_at,
    author: { machineId: m.author_machine, workspace: m.author_workspace },
    content: m.content,
  };
  if (m.team_stage !== null) msg.teamStage = m.team_stage as IntercomMessage['teamStage'];
  if (m.reply_to !== null) msg.reply_to = m.reply_to;
  if (m.acknowledged_at && Object.keys(m.acknowledged_at).length > 0) {
    msg.acknowledged_at = m.acknowledged_at;
  }
  if (m.tags && m.tags.length > 0) msg.tags = m.tags;
  return msg;
}

/**
 * #5884 — issue of ONE `readDashboardFromPg` call, handed to that caller only
 * (never a shared table: two concurrent reads of the same key used to lend
 * each other their failure, or erase it — ai-01 review of ms#2507, point 2).
 */
export type PgDashboardReadOutcome =
  | { status: 'gate-off' }
  | { status: 'no-row' }
  | { status: 'pg' }
  | { status: 'failed'; failure: PgReadFailure };

/**
 * Read one dashboard from PG.
 *
 * @param onOutcome Optional observer of THIS call's outcome (gate off / no
 *   row / served by PG / read failed). A throwing observer never changes the
 *   read it observes.
 * @returns The dashboard, or null when the gate is off, PG fails, or the key
 *   has no row — the caller falls back to the GDrive file in all three cases.
 */
export async function readDashboardFromPg(
  key: string,
  onOutcome?: (outcome: PgDashboardReadOutcome) => void
): Promise<Dashboard | null> {
  const notify = (outcome: PgDashboardReadOutcome): void => {
    try { onOutcome?.(outcome); } catch { /* the observer must not break the read */ }
  };
  const reader = getDashboardPgReader();
  // #5884 — gate off: not a failure, nothing to report downstream.
  if (!reader) { notify({ status: 'gate-off' }); return null; }
  // #4304 — instrument: every PG-served read emits a grep-able info line
  // (same family as "[channel-pg] inbox served", MessageManager), so the
  // PG/file ratio can be measured on a seat before the 27/10 switchover.
  const startedAt = Date.now();
  try {
    const result = await withColdPoolResume(
      () => reader.getRooSyncDashboard(key),
      `dashboard-read:${key}`
    );
    // #5884 — PostgreSQL ANSWERED (no row, or a dashboard): not a failure.
    if (!result) { notify({ status: 'no-row' }); return null; }
    const dashboard = mapRowsToDashboard(result.dashboard, result.messages);
    logger.info(
      `[dashboard-pg] dashboard served from PG in ${Date.now() - startedAt}ms (${key}, ${result.messages.length} messages)`
    );
    notify({ status: 'pg' });
    return dashboard;
  } catch (error) {
    // #5884 — the read FAILED (distinct from "no row" and from gate off):
    // the caller falls back to the file and receives the failure for THIS
    // call, so its answer can say so.
    const failure = makePgReadFailure(error);
    logger.warn('[dashboard-pg] read failed — caller should fall back to GDrive', { key, error: failure.reason });
    notify({ status: 'failed', failure });
    return null;
  }
}

/**
 * #3782 guard (a) — ungated journal probe for the append-on-absent-file guard.
 *
 * Unlike readDashboardFromPg, this probe is NOT behind the
 * UNIFIED_STORE_DASHBOARD_READ_PG gate: that gate decides which surface
 * serves READS (the T0 switchover, #3151/#3230), while the guard is an
 * internal decision input on the append path — a path that already talks to
 * PG through the dual-write. Bounded by a short race timeout (GO #3782
 * condition 1: a hung pool must never block the append); on any failure the
 * answer is 'unreachable' and the caller keeps today's behaviour.
 *
 * Recency threshold per the #3782 design: the journal qualifies as
 * "disappeared" (DriveFS conflict in progress) when the status is non-empty
 * OR at least one journal row is less than 6 h old. Anything else with a row
 * is 'stale' (observable, normal creation); no row is 'empty' (genuinely new
 * key, silent normal creation); no PG story on this host is 'pg-off'.
 */
export type GuardAProbe =
  | { kind: 'pg-off' }
  | { kind: 'unreachable' }
  | { kind: 'empty' }
  | { kind: 'stale'; rows: number }
  | { kind: 'disappeared'; dashboard: Dashboard; rows: number };

const GUARD_A_PROBE_TIMEOUT_MS = 3000;
const GUARD_A_RECENCY_MS = 6 * 3600 * 1000;

export async function probeDashboardJournalForHydration(key: string): Promise<GuardAProbe> {
  if (!isPgFlagOn('UNIFIED_STORE_DUAL_WRITE') || !process.env.UNIFIED_STORE_PG_URL) {
    return { kind: 'pg-off' };
  }
  const reader = getUnifiedStoreReader();
  if (reader.isNull()) return { kind: 'pg-off' };
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => { timedOut = true; resolve(null); }, GUARD_A_PROBE_TIMEOUT_MS);
  });
  try {
    const result = await Promise.race([reader.getRooSyncDashboard(key), timeout]);
    if (result === null && timedOut) return { kind: 'unreachable' };
    if (!result) return { kind: 'empty' };
    const statusNonEmpty = (result.dashboard.content ?? '').trim().length > 0;
    const recencyCutoff = Date.now() - GUARD_A_RECENCY_MS;
    const hasRecentMessage = result.messages.some(
      (m) => new Date(m.created_at).getTime() > recencyCutoff
    );
    if (statusNonEmpty || hasRecentMessage) {
      return {
        kind: 'disappeared',
        dashboard: mapRowsToDashboard(result.dashboard, result.messages),
        rows: result.messages.length,
      };
    }
    return { kind: 'stale', rows: result.messages.length };
  } catch (error) {
    logger.warn("[guard-a] journal probe failed — append keeps today's behaviour", {
      key,
      error: String(error),
    });
    return { kind: 'unreachable' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * #3782 (résurrection workspace-CoursIA 26/09) — tombstones d'archive pour le
 * merge. Un message archivé sur la CIBLE (row journal `archived_at` posé) n'est
 * pas « perdu » quand il apparaît dans une vue source : il est condensé. Sans
 * ce filtre, l'union du merge ressuscite tout message déjà condensé que porte
 * encore une vue fichier périmée ou le journal jamais condensé d'une clé fork
 * (mesuré : 84 messages réimportés vivants, dashboard à 332 %).
 *
 * WARNING NanoClaw #1242 (dispatch ai-01 26/09 23:00Z, review #1244) : la
 * lecture des ids archivés n'exige PAS le droit d'écrire — le gate est la
 * CAPACITÉ d'interroger PG (URL), pas le flag dual-write. Le singleton de la
 * factory exige UNIFIED_STORE_DUAL_WRITE=1 (correct pour la lecture
 * générale) ; sur un hôte lecture-PG-seule (PG_URL sans dual-write, stade
 * d'entrée du rollout), un reader DÉDIÉ est construit pour ce chemin sans
 * toucher au singleton ni aux autres consommateurs. `null` (aucune URL,
 * échec, timeout 3 s) laisse l'union inchangée et le merge avertit
 * (handleMerge — sens sûr).
 */
const ARCHIVED_IDS_TIMEOUT_MS = 3000;

let dedicatedArchivedIdsReader: PgUnifiedStoreReader | null = null;

function getDedicatedArchivedIdsReader(pgUrl: string): PgUnifiedStoreReader {
  if (!dedicatedArchivedIdsReader) {
    dedicatedArchivedIdsReader = new PgUnifiedStoreReader({
      connectionString: pgUrl,
      // Une requête séquentielle par merge — un seul client suffit au pool.
      poolMax: 1,
      statementTimeoutMs: parseInt(process.env.UNIFIED_STORE_TIMEOUT_MS ?? '5000', 10),
    });
  }
  return dedicatedArchivedIdsReader;
}

export function resetArchivedIdsReaderForTests(): void {
  dedicatedArchivedIdsReader = null;
}

export async function fetchArchivedDashboardMessageIds(key: string, messageId?: string): Promise<Set<string> | null> {
  const pgUrl = process.env.UNIFIED_STORE_PG_URL;
  if (!pgUrl) {
    return null;
  }
  const shared = getUnifiedStoreReader();
  const reader = shared.isNull() ? getDedicatedArchivedIdsReader(pgUrl) : shared;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => { timedOut = true; resolve(null); }, ARCHIVED_IDS_TIMEOUT_MS);
  });
  try {
    const result = await Promise.race([
      reader.getArchivedRooSyncDashboardMessageIds(key, messageId),
      timeout,
    ]);
    if (result === null && timedOut) {
      logger.warn('[merge-tombstones] archived-id fetch timed out — returning null; the CALLER decides (merge union: unfiltered; archive-scan heal: fail-closed, no heal this pass)', { key });
      return null;
    }
    if (!result) return null;
    return new Set(result);
  } catch (error) {
    logger.warn('[merge-tombstones] archived-id fetch failed — returning null; the CALLER decides (merge union: unfiltered; archive-scan heal: fail-closed, no heal this pass)', {
      key,
      error: String(error),
    });
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ─── Archive surface reads (#4131 residual — `read_archive` reads the mirror) ──
//
// `read_archive` lists and reads this seat's G: mirror only. Condensation
// writes its `.md` on the seat that performs it, and the PG-primary gate no
// longer maintains the G: dashboard copy (Phase D) — so the mirror is one
// seat's archive window, not the fleet's. Measured po-2024 26/11:
// `workspace-roo-extensions` had 9 condensation batches in PG over 30 h and 2
// files on disk; the escalation organ reads that window and cannot name what
// the listing does not list (a confident verdict over a blind window).
//
// The gate is the CAPACITY to query PG (the URL), not the dashboard read flag:
// a listing is a decision input, exactly like the #3782 tombstones above, and
// a seat whose content read gate is off still must not answer with its own
// archive window alone. The fallback only ADDS batches that have no local
// file; a present file keeps precedence for reads.
//
// A partial window is REPORTED, never silent: the three causes come back as
// `gap` so the listing and the read can say that PG did not answer. The caller
// keeps the file-only behaviour in every case — never a window smaller than
// today's — but a consumer can no longer mistake the seat's mirror for the
// fleet's archive (review ms#1934 : « garder visible une fenêtre partielle
// lorsque PG ne répond pas »).

const ARCHIVE_BATCH_TIMEOUT_MS = 3000;

/**
 * Server-side bound, strictly BELOW the client race. When the race wins, the
 * caller stops awaiting but the query keeps running to the server's own
 * `statement_timeout` — on a one-connection pool that orphan blocks every
 * later read until then (review ms#1934, finding 3). Bounding the query
 * itself means the server kills it before the client gives up on it.
 */
const ARCHIVE_STATEMENT_TIMEOUT_MS = 2500;

/**
 * CONNECT-phase bound, strictly below the same client race. Without it the
 * pool keeps node-postgres' 15 000 ms default while the caller stops awaiting
 * at 3 000 ms: on a host whose connect hangs (the cold-pool signature of
 * #4731, measured 26/11) the orphan is still CONNECTING when the race is lost,
 * and on a `poolMax: 1` pool that orphan holds the only slot — every later
 * read of the batch listing waits on it. Bounding the connect means the pool
 * gives up on its own before the caller does (review ms#1934, finding 3).
 */
const ARCHIVE_CONNECT_TIMEOUT_MS = 2500;

/**
 * Archive reads ride their OWN one-connection pool, never the shared reader:
 * the bound above only holds on a pool whose config is ours, and an organ
 * cycle's listing must neither starve the write path's pool nor be starved by
 * it. One extra connection per host process — what the #3782 tombstones
 * reader already does on a read-only seat.
 */
let dedicatedArchiveReader: PgUnifiedStoreReader | null = null;

function getArchiveReader(pgUrl: string): PgUnifiedStoreReader {
  if (!dedicatedArchiveReader) {
    dedicatedArchiveReader = new PgUnifiedStoreReader({
      connectionString: pgUrl,
      poolMax: 1,
      statementTimeoutMs: ARCHIVE_STATEMENT_TIMEOUT_MS,
      connectionTimeoutMillis: ARCHIVE_CONNECT_TIMEOUT_MS,
    });
  }
  return dedicatedArchiveReader;
}

export function resetArchiveReaderForTests(): void {
  dedicatedArchiveReader = null;
}

/** The batch window PG holds for a key, and why it may be partial. */
export async function fetchArchivedDashboardBatches(
  key: string,
): Promise<ArchivedDashboardBatchWindow> {
  const pgUrl = process.env.UNIFIED_STORE_PG_URL;
  if (!pgUrl) return { batches: [], gap: 'no-url' };
  const reader = getArchiveReader(pgUrl);
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => { timedOut = true; resolve(null); }, ARCHIVE_BATCH_TIMEOUT_MS);
  });
  try {
    const result = await Promise.race([
      reader.getArchivedRooSyncDashboardBatches(key),
      timeout,
    ]);
    if (result === null && timedOut) {
      logger.warn('[archive-pg] batch listing timed out — file-only listing stands', { key });
      return { batches: [], gap: 'timeout' };
    }
    return { batches: result ?? [], gap: null };
  } catch (error) {
    // A connect-phase timeout is PG not ANSWERING in time, not a failed
    // read. The dedicated pool now gives up on its own (ARCHIVE_CONNECT_TIMEOUT_MS,
    // under the race), so what the race used to report as a timeout arrives
    // here instead — same condition, same gap.
    if (isPgConnectionTimeout(error)) {
      logger.warn('[archive-pg] batch listing timed out (connection) — file-only listing stands', { key });
      return { batches: [], gap: 'timeout' };
    }
    logger.warn('[archive-pg] batch listing failed — file-only listing stands', {
      key,
      error: String(error),
    });
    return { batches: [], gap: 'error' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** One batch's journal rows, and `gap` when PG could not hand them over. */
export interface ArchivedDashboardBatchRead {
  /**
   * The journal rows of one batch as intercom messages (oldest first). `[]`
   * means the batch is known and empty — the caller answers "introuvable" for
   * it, not a PG read. `null` = no PG story (`gap` says which).
   */
  messages: IntercomMessage[] | null;
  gap: ArchivePgGap;
}

export async function fetchArchivedDashboardBatch(
  key: string,
  batchSecondIso: string,
): Promise<ArchivedDashboardBatchRead> {
  const pgUrl = process.env.UNIFIED_STORE_PG_URL;
  if (!pgUrl) return { messages: null, gap: 'no-url' };
  const reader = getArchiveReader(pgUrl);
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => { timedOut = true; resolve(null); }, ARCHIVE_BATCH_TIMEOUT_MS);
  });
  try {
    const result = await Promise.race([
      reader.getArchivedRooSyncDashboardBatch(key, batchSecondIso),
      timeout,
    ]);
    if (result === null && timedOut) {
      logger.warn('[archive-pg] batch read timed out — the file answer stands', {
        key,
        batchSecondIso,
      });
      return { messages: null, gap: 'timeout' };
    }
    return { messages: result ? result.map(mapRowToIntercomMessage) : null, gap: null };
  } catch (error) {
    if (isPgConnectionTimeout(error)) {
      logger.warn('[archive-pg] batch read timed out (connection) — the file answer stands', {
        key,
        batchSecondIso,
      });
      return { messages: null, gap: 'timeout' };
    }
    logger.warn('[archive-pg] batch read failed — the file answer stands', {
      key,
      batchSecondIso,
      error: String(error),
    });
    return { messages: null, gap: 'error' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** One census query's tagged journal rows, and `gap` when PG could not hand them over. */
export interface TaggedDashboardCensus {
  /**
   * The archived rows carrying the asked tags, as intercom messages (oldest
   * first). `[]` = the journal holds no such row; `null` = no PG story (`gap`
   * says which). A census is never served PARTIAL: one query answers for the
   * whole journal or it does not answer.
   */
  messages: IntercomMessage[] | null;
  gap: ArchivePgGap;
  /**
   * #5960 — present only when `gap` is `timeout`: the step the read was in when
   * its window closed (`connection`, `probe` or `statement`) and the predicate
   * the statement was sent on (`index` = the indexes of migration 014, `before`
   * = the predicate of before; `null` = the statement was never reached).
   */
  step?: CensusStep;
  predicate?: CensusPredicate | null;
}

/**
 * #5002 — every archived journal row carrying one of `tags`, case folded,
 * optionally bounded by `sinceIso` / restricted to `key`.
 *
 * Rides the dedicated archive reader like the batch reads: one query, the same
 * connect and statement bounds, the same race, the same gap vocabulary.
 *
 * The rows are matched by tag OR by the leading [TAG] token of the body, so
 * without an index the query scans the body text. Measured 29/11, BEFORE
 * migration 014 (127 061 archived rows, tags degraded+repaired, 1 313 rows
 * served): without `key` 3.6 s on a cold cache, 0.61 s warm — the cold figure
 * is past ARCHIVE_STATEMENT_TIMEOUT_MS and ARCHIVE_BATCH_TIMEOUT_MS, so the
 * all-dashboards form can answer `gap: 'timeout'` (never a partial list). With
 * `key`, ≤ 149 ms warm for the largest dashboard: callers that need a verdict
 * read one key per call.
 *
 * #5382 — with the two indexes of migration 014 on the store, the reader sends
 * the same census on the index expressions and the linear scan is gone.
 * Re-measured 15/12 from this worktree on a synthetic journal of the issue's
 * profile (154 614 rows, workspace-CoursIA = 32 712 archived rows, tags
 * degraded+repaired, the reader's own statements under EXPLAIN (ANALYZE,
 * BUFFERS), PostgreSQL 17.12 in throwaway containers, min-max of 28 and 25
 * warm passes):
 *   without `key` : 503-779 ms warm -> 12.3-26.5 ms ; ~29 800 -> 1 139 pages
 *   with `key`    : 100-185 ms warm -> 1.45-3.52 ms ; 6 780 -> 354 pages,
 *                   148 ms cold -> 4.34 ms cold (first statement after a
 *                   cluster restart: cold shared buffers, OS cache not cold)
 * The all-dashboards form is therefore no longer the timeout risk it was, and
 * reading one key per call remains the cheap shape; a tag carried by a large
 * part of a key gains about 2.5x, not fiftyfold (the cost is then the rows
 * served).
 *
 * Measured 15/12 20:28Z on the live store (pg.myia.io, PostgreSQL 18.7,
 * shared_buffers 1 GB, migration 014 applied at 19:38Z; 169 073 rows, 159 234
 * archived, workspace-CoursIA = 33 183 archived). Both forms were built from
 * tagCensusWhere and run read-only, warm, `read = 0`, indexed passes after
 * legacy passes, same rows before and after (row-by-row md5 equal):
 *   with `key`, full rows : 233.1-273.3 ms (median 255.3) -> 5.6-13.1 ms
 *                           (median 7.5) ; buffers 48 689 -> 1 001-1 007
 *   with `key`, light rows: 274.5-338.1 ms (median 326.6) -> 10.4-19.9 ms
 *                           (median 12.8) ; 48 723 -> 1 035
 *   whole journal         : 1 353.8-1 506.9 ms (median 1 467.0) -> 4.5-8.5 ms
 *                           (median 6.0) ; 206 527 -> 1 976
 * The live store has no cold figure: the indexed form already ran there and
 * the reader role has no way to evict buffers. What carries over to a cold
 * host is the page count (about 1 000 instead of 48 700 for the same key). In
 * production (16/12 05:48:59Z) a host rebuilt from this reader sent the
 * indexed predicate on a workspace-CoursIA census — captured in
 * pg_stat_activity, 10 ms server-side (state_change - query_start).
 *
 * Migration 014 carries the whole measurement and the order of its rollback.
 */
export async function fetchTaggedDashboardMessages(
  tags: string[],
  sinceIso: string | null,
  key: string | null,
): Promise<TaggedDashboardCensus> {
  const { value, gap, step, predicate } = await raceTaggedCensus(
    (reader, trace) => reader.getRooSyncDashboardMessagesByTags(tags, sinceIso, key, trace),
    key,
    tags,
  );
  if (gap !== null) return unservedCensus({ messages: null }, gap, step, predicate);
  return { messages: (value ?? []).map(mapRowToIntercomMessage), gap: null };
}

/**
 * #5960 — an unserved census, carrying where the read stopped when it timed
 * out and that is known. The two fields are absent otherwise: a census PG
 * refused for another reason keeps the shape it always had.
 */
function unservedCensus<T extends object>(
  body: T,
  gap: ArchivePgGap,
  step: CensusStep | undefined,
  predicate: CensusPredicate | null | undefined,
): T & { gap: ArchivePgGap; step?: CensusStep; predicate?: CensusPredicate | null } {
  const where = gap === 'timeout' && step !== undefined ? { step, predicate: predicate ?? null } : {};
  return { ...body, gap, ...where };
}

/**
 * #5295 volet 2 — the `msg:` death probe's entry read on the journal of one
 * key, through the dedicated archive reader (same bounds and gap vocabulary
 * as the census: one connection, 2.5 s statement and connect, 3 s race).
 *
 * Ungated like the #3782 tombstones: a probe verdict is a decision input,
 * and the read is light (the reply is decided in SQL, no body crosses the
 * wire). `null` = no PG story (gap) — the probe then stays INDÉTERMINÉE
 * (`source-unreadable`), never VIVANTE; an entry the journal does not hold
 * answers `{ found: false }`, which the caller reads the same way. Never
 * throws.
 */
export async function fetchDashboardEntryRead(
  key: string,
  entryId: string,
): Promise<DashboardEntryRead | null> {
  const pgUrl = process.env.UNIFIED_STORE_PG_URL;
  if (!pgUrl) return null;
  const reader = getArchiveReader(pgUrl);
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => { timedOut = true; resolve(null); }, ARCHIVE_BATCH_TIMEOUT_MS);
  });
  try {
    const result = await Promise.race([
      reader.getRooSyncDashboardEntryRead(key, entryId),
      timeout,
    ]);
    if (result === null && timedOut) {
      logger.warn('[probe-entry-pg] entry read timed out — probe stays INDÉTERMINÉE', { key, entryId });
      return null;
    }
    return result ?? { found: false };
  } catch (error) {
    if (isPgConnectionTimeout(error) || isPgStatementTimeout(error)) {
      logger.warn('[probe-entry-pg] entry read timed out (connection or statement) — probe stays INDÉTERMINÉE', {
        key,
        entryId,
        error: String(error),
      });
      return null;
    }
    logger.warn('[probe-entry-pg] entry read failed — probe stays INDÉTERMINÉE', {
      key,
      entryId,
      error: String(error),
    });
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * #5042 — PG's own `statement_timeout` (SQLSTATE 57014). The archive pool
 * bounds every query at ARCHIVE_STATEMENT_TIMEOUT_MS, BELOW the client race, so
 * a slow census is killed by the server first and surfaces as this error —
 * measured on myia-po-2024 30/11: `timeout` on the first census call, then
 * `error` on the two that followed. It is a timeout, and says so.
 */
function isPgStatementTimeout(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === '57014'
    || /canceling statement due to statement timeout/i.test(String(error));
}

/**
 * The census race, shared by the full and the aggregate census: the dedicated
 * archive reader, the batch bound, the gap vocabulary. Never throws.
 *
 * #5960 — a census that loses its window says WHERE the read was: the
 * connection, the index probe or the statement, and which predicate the
 * statement was sent on. The three steps used to write the same `timeout`, so
 * the three lost windows of 29/12 could be attributed to nothing.
 */
async function raceTaggedCensus<T>(
  read: (reader: PgUnifiedStoreReader, trace: CensusTrace) => Promise<T>,
  key: string | null,
  tags: string[],
): Promise<{ value: T | null; gap: ArchivePgGap; step?: CensusStep; predicate?: CensusPredicate | null }> {
  const pgUrl = process.env.UNIFIED_STORE_PG_URL;
  if (!pgUrl) return { value: null, gap: 'no-url' };
  const reader = getArchiveReader(pgUrl);
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => { timedOut = true; resolve(null); }, ARCHIVE_BATCH_TIMEOUT_MS);
  });
  // The reader advances it; the values are read at the moment the window closes.
  const trace: CensusTrace = { step: 'connection', predicate: null };
  try {
    const result = await Promise.race([read(reader, trace), timeout]);
    if (result === null && timedOut) {
      logger.warn('[archive-pg] tagged census timed out — not served', {
        key, tags, step: trace.step, predicate: trace.predicate,
      });
      return { value: null, gap: 'timeout', step: trace.step, predicate: trace.predicate };
    }
    return { value: result, gap: null };
  } catch (error) {
    if (isPgConnectionTimeout(error) || isPgStatementTimeout(error)) {
      // A connection timeout is the connection's step, wherever the read had got to.
      const step: CensusStep = isPgConnectionTimeout(error) ? 'connection' : trace.step;
      logger.warn('[archive-pg] tagged census timed out (connection or statement) — not served', {
        key,
        tags,
        error: String(error),
        step,
        predicate: trace.predicate,
      });
      return { value: null, gap: 'timeout', step, predicate: trace.predicate };
    }
    logger.warn('[archive-pg] tagged census failed — not served', {
      key,
      tags,
      error: String(error),
    });
    return { value: null, gap: 'error' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** #5042 — what the aggregate census answers: counts, never bodies. */
export interface DashboardCensusCounts {
  /** Rows matched (each counted once, whatever the number of its tags). */
  total: number;
  firstAt: string | null;
  lastAt: string | null;
  /** Per asked tag: the rows carrying it as a tag OR as the leading token. A row with two asked tags counts under both. */
  byTag: Record<string, number>;
  /** Per UTC day of creation (`YYYY-MM-DD`): rows, each once. */
  byDay: Record<string, number>;
  /** Per UTC day, per asked tag (same rule as byTag). */
  byDayTag: Record<string, Record<string, number>>;
  /** Per author `machine:workspace`: rows, each once. */
  byAuthor: Record<string, number>;
  /** Per dashboard key: rows, each once. Present only when the census was not restricted to one key. */
  byDashboard?: Record<string, number>;
}

function sortedRecord<V>(rec: Record<string, V>): Record<string, V> {
  const out: Record<string, V> = {};
  for (const k of Object.keys(rec).sort()) out[k] = rec[k];
  return out;
}

/**
 * #5042 — fold census rows into counts. The asked tags a row carries are its
 * JSONB tags in the asked set, plus its leading token; `ASK` and `ASK-USER`
 * stay distinct (the token pattern ends on `\]`, the tags compare whole).
 */
export function aggregateCensusRows(
  rows: DashboardTagCensusRow[],
  tags: string[],
  perDashboard: boolean,
): DashboardCensusCounts {
  const asked = new Set(tags.map(t => String(t).trim().toLowerCase()).filter(Boolean));
  const byTag: Record<string, number> = {};
  const byDay: Record<string, number> = {};
  const byDayTag: Record<string, Record<string, number>> = {};
  const byAuthor: Record<string, number> = {};
  const byDashboard: Record<string, number> = {};
  let firstAt: string | null = null;
  let lastAt: string | null = null;
  for (const row of rows) {
    const carried = new Set<string>();
    for (const t of row.tags ?? []) {
      const folded = String(t).trim().toLowerCase();
      if (asked.has(folded)) carried.add(folded);
    }
    const token = row.leading_token ? row.leading_token.trim().toLowerCase() : '';
    if (token && asked.has(token)) carried.add(token);
    const day = String(row.created_at).slice(0, 10);
    byDay[day] = (byDay[day] ?? 0) + 1;
    const dayTags = (byDayTag[day] ??= {});
    for (const t of carried) {
      byTag[t] = (byTag[t] ?? 0) + 1;
      dayTags[t] = (dayTags[t] ?? 0) + 1;
    }
    const author = `${row.author_machine}:${row.author_workspace}`;
    byAuthor[author] = (byAuthor[author] ?? 0) + 1;
    if (perDashboard) byDashboard[row.dashboard_key] = (byDashboard[row.dashboard_key] ?? 0) + 1;
    if (firstAt === null || row.created_at < firstAt) firstAt = row.created_at;
    if (lastAt === null || row.created_at > lastAt) lastAt = row.created_at;
  }
  const counts: DashboardCensusCounts = {
    total: rows.length,
    firstAt,
    lastAt,
    byTag: sortedRecord(byTag),
    byDay: sortedRecord(byDay),
    byDayTag: sortedRecord(Object.fromEntries(
      Object.entries(byDayTag).map(([d, rec]) => [d, sortedRecord(rec)]),
    )),
    byAuthor: sortedRecord(byAuthor),
  };
  if (perDashboard) counts.byDashboard = sortedRecord(byDashboard);
  return counts;
}

/**
 * #5042 — the aggregate census: the same rows as fetchTaggedDashboardMessages,
 * counted, without a single body. One call answers « how many per day, per
 * tag, per author » where the full census was 15 paged calls on `global`.
 * Same race, same gap vocabulary, never partial.
 */
export async function fetchTaggedDashboardCounts(
  tags: string[],
  sinceIso: string | null,
  key: string | null,
): Promise<{ counts: DashboardCensusCounts | null; gap: ArchivePgGap; step?: CensusStep; predicate?: CensusPredicate | null }> {
  const { value, gap, step, predicate } = await raceTaggedCensus(
    (reader, trace) => reader.getRooSyncDashboardTagCensusRows(tags, sinceIso, key, trace),
    key,
    tags,
  );
  if (gap !== null) return unservedCensus({ counts: null }, gap, step, predicate);
  return { counts: aggregateCensusRows(value ?? [], tags, key === null), gap: null };
}


/**
 * Dual-write a dashboard to PG (sync semantics: row upsert + journal upsert —
 * see PgUnifiedStoreWriter.syncRooSyncDashboard).
 *
 * `opts.condensed` marks a condensation write, the only caller allowed to
 * stamp `archived_at` (GDrive parity: condensation is the sole operation
 * that removes intercom messages). Threaded from applyCondensedWithMerge.
 *
 * Never throws: a PG failure must not block the GDrive path. Callers await
 * this so the PG mirror is consistent before the tool call returns.
 */
export async function dualWriteDashboardSync(
  dashboard: Dashboard,
  opts?: { condensed?: boolean }
): Promise<void> {
  try {
    const { row, messages } = mapDashboardToRows(dashboard);
    await getUnifiedStoreWriter().syncRooSyncDashboard(row, messages, opts);
  } catch (error) {
    // Swallow the throw — never block the GDrive write path — but NEVER in
    // silence: with PG read-primary, "file ahead of PG" is the divergence
    // state, and it must be observable (parity with readDashboardFromPg).
    logger.warn('[dashboard-pg] dual-write sync failed — GDrive write stands, PG mirror diverges', {
      key: dashboard.key,
      condensed: opts?.condensed === true,
      error: String(error),
    });
  }
}

/**
 * Dual-write a dashboard deletion (row + journal cascade). Never throws.
 */
export async function dualWriteDashboardDelete(key: string): Promise<void> {
  try {
    await getUnifiedStoreWriter().deleteRooSyncDashboard(key);
  } catch (error) {
    logger.warn('[dashboard-pg] dual-write delete failed — GDrive delete stands, PG row remains', {
      key,
      error: String(error),
    });
  }
}

/**
 * Checked variants (rework #1134, review ask 2): the PG half's outcome is
 * RETURNED, not swallowed. Callers that are about to make an irreversible
 * decision predicated on "PG now holds (or no longer holds) this" — the merge
 * action gating its source removal on the target sync — must use these. The
 * Null writer resolves `{ ok: false, reason: 'disabled' }`: a host with no PG
 * half has nothing at stake there, which callers treat as acceptable.
 *
 * Idempotent by construction (upsert / DELETE by key) — calling a checked
 * variant right after its void sibling re-runs the same payload harmlessly.
 */
export async function dualWriteDashboardSyncChecked(
  dashboard: Dashboard,
  opts?: { condensed?: boolean }
): Promise<UnifiedStoreWriteOutcome> {
  try {
    const { row, messages } = mapDashboardToRows(dashboard);
    return await getUnifiedStoreWriter().syncRooSyncDashboardChecked(row, messages, opts);
  } catch (error) {
    logger.warn('[dashboard-pg] checked dual-write sync failed', {
      key: dashboard.key,
      condensed: opts?.condensed === true,
      error: String(error),
    });
    return { ok: false, reason: 'exhausted', detail: String(error) };
  }
}

export async function dualWriteDashboardDeleteChecked(
  key: string
): Promise<UnifiedStoreWriteOutcome> {
  try {
    return await getUnifiedStoreWriter().deleteRooSyncDashboardChecked(key);
  } catch (error) {
    logger.warn('[dashboard-pg] checked dual-write delete failed', { key, error: String(error) });
    return { ok: false, reason: 'exhausted', detail: String(error) };
  }
}

// ─── Journal-level key retirement (#3782 — arbitration comment 5844675985) ──

const RETIREMENT_LOOKUP_TIMEOUT_MS = 3000;

/**
 * #3782 — the ACTIVE retirement mark of a key, or null (not retired / lifted /
 * no PG half / lookup failure — fail-open everywhere: the worst case is
 * today's behaviour, the fork stays visible).
 *
 * Like the guard-a probe, NOT behind UNIFIED_STORE_DASHBOARD_READ_PG: the
 * marks are decision inputs for every dashboard read/list/write, including on
 * dual-write hosts whose read gate is still off. Bounded by a short race so a
 * hung pool never blocks the read path.
 */
export async function getDashboardRetirement(
  key: string
): Promise<DashboardRetirementMark | null> {
  try {
    const reader = getUnifiedStoreReader();
    if (reader.isNull()) return null;
    let timedOut = false;
    const timeout = new Promise<null>((resolve) => {
      setTimeout(() => { timedOut = true; resolve(null); }, RETIREMENT_LOOKUP_TIMEOUT_MS);
    });
    const mark = await Promise.race([reader.getRooSyncDashboardRetirement(key), timeout]);
    if (mark === null && timedOut) {
      logger.warn('[retirement #3782] lookup timed out — treating key as NOT retired (fail-open)', { key });
    }
    return mark;
  } catch (error) {
    logger.warn('[retirement #3782] lookup failed — treating key as NOT retired (fail-open)', {
      key,
      error: String(error),
    });
    return null;
  }
}

/** #3782 — every key carrying an ACTIVE mark. Fail-open: empty set. */
export async function listRetiredDashboardKeys(): Promise<Set<string>> {
  try {
    const reader = getUnifiedStoreReader();
    if (reader.isNull()) return new Set();
    // Same 3s race as getDashboardRetirement (#3782 suite, review ai-01 26/09):
    // list feeds handleList on EVERY dashboard call — a hung PG read must not
    // hang every read/append on the host.
    let timedOut = false;
    const timeout = new Promise<string[]>((resolve) => {
      setTimeout(() => { timedOut = true; resolve([]); }, RETIREMENT_LOOKUP_TIMEOUT_MS);
    });
    const keys = await Promise.race([reader.listRetiredRooSyncDashboardKeys(), timeout]);
    if (timedOut) {
      logger.warn('[retirement #3782] list timed out — treating as no retired keys (fail-open)');
    }
    return new Set(keys);
  } catch (error) {
    logger.warn('[retirement #3782] list failed — treating as no retired keys (fail-open)', {
      error: String(error),
    });
    return new Set();
  }
}

/**
 * #4131 G-B lot 2 (B4) — shape guard for keys listed from PG. The store
 * inherits pre-pilot data faults (empty 'workspace-' key, broken-case
 * 'machine-MYIA-PO-2027', pre-migration paths — divergence probe 14/10):
 * those rows are a DATA-cleanup concern (targeted archival, dérouleur Phase
 * 0.5), the listing must simply not show them as dashboards.
 */
export function isValidDashboardKeyShape(key: string): boolean {
  return key === 'global' || /^(machine|workspace)-.+/.test(key);
}

/**
 * #4304 — dedicated budget for the key list, decoupled from the 3s retirement
 * race. Measured (#4291): under G: inbox-rebuild contention the PG answer
 * lands past 3s — slow but succeeding — and every such timeout pays a full
 * GDrive listing. Unlike the retirement lookups (which run on EVERY dashboard
 * call and must stay tight), this list feeds handleList and the health view
 * only: a wider one-shot window absorbs the measured contention without
 * re-queuing a second query behind the very pool that is busy.
 */
const DASHBOARD_KEY_LIST_TIMEOUT_MS = 8000;

/**
 * #4131 G-B lot 2 (B4) — every dashboard key present in PG, or null.
 *
 * Feeds handleList and the health presence view when the read gate is on:
 * dashboards whose only home is PG must stay listable. Null (= fall back to
 * the GDrive listing) when the gate is off, PG fails, or the read hangs past
 * the dedicated key-list budget (#4304 — 8s, vs 3s for the retirement
 * lookups that run on every dashboard call). An empty array is a valid
 * answer (store reachable, no rows).
 */
export async function listRooSyncDashboardKeysFromPg(): Promise<string[] | null> {
  const reader = getDashboardPgReader();
  if (!reader) return null;
  try {
    let timedOut = false;
    const timeout = new Promise<string[]>((resolve) => {
      setTimeout(() => { timedOut = true; resolve([]); }, DASHBOARD_KEY_LIST_TIMEOUT_MS);
    });
    const keys = await Promise.race([reader.listRooSyncDashboardKeys(), timeout]);
    if (timedOut) {
      logger.warn('[dashboard-pg] key list timed out — caller should fall back to GDrive');
      return null;
    }
    return keys.filter(isValidDashboardKeyShape);
  } catch (error) {
    logger.warn('[dashboard-pg] key list failed — caller should fall back to GDrive', {
      error: pgReadFailureReason(error),
    });
    return null;
  }
}

/**
 * #5960 — dedicated budget for the batched LIST read. One aggregate query,
 * measured 0.22-0.30 s end-to-end on po-2026 (server execution ~0.14 s); the
 * 10 s window matches the per-key read's pool statement timeout, so a
 * pool that is genuinely slow under load still gets one cold-pool resume,
 * while a hung pool is abandoned well below the list latency target. A
 * timeout (or any failure) returns null and the caller keeps the per-key
 * loop unchanged.
 */
const DASHBOARD_LIST_FACTS_TIMEOUT_MS = 10000;

/**
 * #5960 — every dashboard's LIST vitals in ONE aggregate query: one fact per
 * roosync_dashboards row (status chars, active message count, intercom
 * chars). Feeds handleList's PG branch so a list costs 1 round trip instead
 * of 2 per key (measured po-2026 29/12: 190 sequential round trips = 10-12 s
 * at 4-240 ms each; 97-135 s during the PG slowdown after ai-01's restart).
 *
 * Null = no batched story on this host (gate off, PG failure, or the read
 * outlived the dedicated budget) — handleList then keeps the historical
 * per-key loop unchanged. An empty array is a valid answer (store reachable,
 * no dashboards).
 */
export async function listRooSyncDashboardFactsFromPg(): Promise<DashboardListFact[] | null> {
  const reader = getDashboardPgReader();
  if (!reader) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    let timedOut = false;
    const timeout = new Promise<DashboardListFact[]>((resolve) => {
      timer = setTimeout(() => { timedOut = true; resolve([]); }, DASHBOARD_LIST_FACTS_TIMEOUT_MS);
    });
    const facts = await Promise.race([
      withColdPoolResume(() => reader.listRooSyncDashboardFacts(), 'dashboard-list-facts'),
      timeout,
    ]);
    if (timedOut) {
      logger.warn('[dashboard-pg] list facts timed out — caller falls back to per-key reads');
      return null;
    }
    return facts;
  } catch (error) {
    logger.warn('[dashboard-pg] list facts failed — caller falls back to per-key reads', {
      error: pgReadFailureReason(error),
    });
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * #2431 — dedicated budget for the machine-presence aggregate. Presence is
 * read on every `get-status` / `inventory type="status"` / `type="machines"`
 * call, so the bound is tighter than the key list's (8 s). Past it the caller
 * reads the mirror, and the answer names the mirror as its source — the main
 * reader pool's own 15 s connect and statement timeouts would otherwise hold
 * every status call of an unreachable seat.
 */
const MACHINE_PRESENCE_TIMEOUT_MS = 5000;

/**
 * #2431 (jsboige-mcp-servers) — the latest dashboard append per machine,
 * read from the PG journal in ONE aggregate query (no per-dashboard read).
 *
 * Dashboards are canonical in PG (#4131); a seat whose GDrive mirror is
 * disabled (ROOSYNC_DASHBOARD_MIRROR_REPAIR=0, roo-extensions#4596) appends
 * to PG only, so a presence derived from the observer's mirror classified it
 * UNKNOWN while it was alive and posting. Decision of 25/12 (issue comment
 * 8064488211): presence is read from PG, the mirror becomes the fallback.
 *
 * Gated like the dashboard reads (`getDashboardPgReader`): the read gate is
 * the under-show protection — a store that was never backfilled must not
 * present "no row" as a machine's truth.
 *
 * @returns Map keyed by the NORMALIZED bare machine id (lowercase, `myia-`
 *   only — `normalizeDashboardMachineId`, the mirror parser's own rule, so
 *   both surfaces speak the same keys) → newest journal `created_at` (ISO).
 *   `null` = no PG story on this seat (gate off, no URL, PG unreachable or
 *   slower than MACHINE_PRESENCE_TIMEOUT_MS) — the caller reads the mirror as
 *   before, and names the source. Never throws.
 */
export async function readDashboardMachineLastSeenFromPg(): Promise<Map<string, string> | null> {
  const reader = getDashboardPgReader();
  if (!reader) return null;
  const startedAt = Date.now();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // A dedicated instrument family: the #4304 dashboard PG/file ratio counts
  // `[dashboard-pg] … served from PG` lines, and presence is not a dashboard read.
  try {
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => { timedOut = true; resolve(null); }, MACHINE_PRESENCE_TIMEOUT_MS);
    });
    const rows = await Promise.race([reader.getRooSyncDashboardMachineLastSeen(), timeout]);
    if (timedOut || rows === null) {
      logger.warn(`[presence-pg] aggregate timed out after ${MACHINE_PRESENCE_TIMEOUT_MS}ms — caller falls back to the GDrive mirror`);
      return null;
    }
    const activity = new Map<string, string>();
    for (const row of rows) {
      const machineId = normalizeDashboardMachineId(row.author_machine);
      if (!machineId) continue;
      const existing = activity.get(machineId);
      if (!existing || row.last_seen > existing) activity.set(machineId, row.last_seen);
    }
    logger.info(`[presence-pg] machine presence served from PG in ${Date.now() - startedAt}ms (${rows.length} author rows, ${activity.size} machines)`);
    return activity;
  } catch (error) {
    logger.warn('[presence-pg] aggregate failed — caller falls back to the GDrive mirror', {
      error: String(error),
    });
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * #3782 — retire a merged-away source key: a MARK, never a DELETE. The
 * dashboard + journal rows stay in base (gel des purges); reads, listings and
 * the fork detector stop seeing the key; writes are redirected to the target.
 * Checked variant — the merge gates its source disposition on the outcome
 * (`disabled` on a host with no PG half is acceptable, same as the deletes).
 */
export async function retireDashboardKeyChecked(
  sourceKey: string,
  targetKey: string,
  retiredBy: string
): Promise<UnifiedStoreWriteOutcome> {
  try {
    return await getUnifiedStoreWriter().retireRooSyncDashboardKeyChecked(sourceKey, targetKey, retiredBy);
  } catch (error) {
    logger.warn('[retirement #3782] mark write failed', { sourceKey, targetKey, error: String(error) });
    return { ok: false, reason: 'exhausted', detail: String(error) };
  }
}

/** #3782 — lift an active mark: the key becomes readable again with its original content. */
export async function unretireDashboardKeyChecked(
  key: string
): Promise<UnifiedStoreWriteOutcome> {
  try {
    return await getUnifiedStoreWriter().unretireRooSyncDashboardKeyChecked(key);
  } catch (error) {
    logger.warn('[retirement #3782] mark lift failed', { key, error: String(error) });
    return { ok: false, reason: 'exhausted', detail: String(error) };
  }
}

// ─── #3782 locks-off-Drive — consultative PG lock, wrapper layer ─────────────

/** One lock op must answer within this budget; past it the caller falls back to its machine-local lock. */
const LOCK_OP_TIMEOUT_MS = 3000;

/**
 * #3782 locks-off-Drive — acquire the PG consultative lock row. The lock files
 * used to live in dashboards/ on GDrive, where Drive re-parents them to the
 * drive root under contention (58 orphans measured, po-2027 26/09); this row
 * replaces the cross-machine half of that lock. Errors, timeouts, breaker-open
 * and missing writer methods ALL degrade to 'unavailable' — the caller then
 * uses its machine-local lock and #2328 remains the correctness backstop.
 */
async function acquireLockRow(
  lockKey: string,
  holderJson: string,
  ttlMs: number
): Promise<RooSyncLockAcquireStatus> {
  try {
    const timeout = new Promise<RooSyncLockAcquireStatus>((resolve) => {
      setTimeout(() => resolve('unavailable'), LOCK_OP_TIMEOUT_MS);
    });
    return await Promise.race([
      getUnifiedStoreWriter().tryAcquireRooSyncDashboardLock(lockKey, holderJson, ttlMs),
      timeout,
    ]);
  } catch (error) {
    logger.warn('[locks #3782] PG lock acquire failed — machine-local layer takes over', {
      lockKey,
      error: String(error),
    });
    return 'unavailable';
  }
}

/**
 * #3782 locks-off-Drive — acquire the PG consultative lock, with the #5359
 * liveness beacon when `opts` asks for one:
 *   - acquired → the beacon of this acquisition is armed and the row says so
 *     (best-effort: without one the row keeps the TTL as its only reclaim);
 *   - held → a row whose holder declared a beacon is probed, and a holder
 *     whose PG session is gone is displaced now ('acquired').
 * `opts.holderLiveness` then carries PG's verdict on the holder that kept us
 * out, or that we displaced.
 */
export async function acquireDashboardSharedLock(
  lockKey: string,
  holderJson: string,
  ttlMs: number,
  opts?: RooSyncLockBeaconOptions
): Promise<RooSyncLockAcquireStatus> {
  const status = await acquireLockRow(lockKey, holderJson, ttlMs);
  if (!opts?.beacon) return status;
  if (status === 'held') {
    opts.holderLiveness = await reclaimFromDeadHolder(lockKey, holderJson);
    if (opts.holderLiveness !== 'gone') return status;
    await armBeaconAndDeclare(lockKey, holderJson);
    return 'acquired';
  }
  if (status === 'acquired') await armBeaconAndDeclare(lockKey, holderJson);
  return status;
}

// ─── #5359 — liveness beacon of a lock row; reclaim from a DEAD holder ───────
//
// A lock row says WHO holds it and SINCE WHEN, never whether that holder is
// still alive. Measured 12/12 (roo-extensions#5359): the holder was gone and
// its row kept every writer out until the TTL steal — `workspace-Maintenance`
// sat at 112–121 % of the hard cap for ~3 h 30.
//
// The beacon closes the gap with what PG already guarantees: a SESSION-level
// advisory lock dies with its session. The holder keeps one dedicated session
// for the whole hold, and only then does its row say so (`beacon: true`). A
// writer that finds such a row held probes that advisory lock: free ⇒ nobody
// is alive behind the row ⇒ it is taken back now, not at the TTL. A row whose
// holder never declared a beacon (an older seat, an arm that failed) is never
// probed: the TTL stays its only reclaim, so a rollout cannot turn a live
// pass into a stealable row.

/** #5359 — what a lock acquisition asks of the liveness beacon (the condense lock asks for one). */
export interface RooSyncLockBeaconOptions {
  beacon: true;
  /** Out — PG's verdict on the holder that kept us out, or that we displaced. */
  holderLiveness?: RooSyncLockHolderLiveness;
}

export type { RooSyncLockHolderLiveness };

/** One lock op's budget as a race: answers `fallback` when `op` exceeds it. */
function withLockOpTimeout<T>(op: Promise<T>, fallback: T): Promise<T> {
  return Promise.race([
    op,
    new Promise<T>((resolve) => {
      setTimeout(() => resolve(fallback), LOCK_OP_TIMEOUT_MS);
    }),
  ]);
}

/** #5359 — does the row's holder hold a beacon (and so may be probed)? */
function declaresLockBeacon(holder: unknown): boolean {
  return !!holder && typeof holder === 'object' && (holder as { beacon?: unknown }).beacon === true;
}

/**
 * #5359 — hold the liveness beacon of a lock row this process just took, and
 * make the row say so. Never throws: the row is ours, and a beacon that cannot
 * be armed only means the TTL stays its sole reclaim.
 */
async function armBeaconAndDeclare(lockKey: string, holderJson: string): Promise<void> {
  try {
    const writer = getUnifiedStoreWriter();
    const armed = await withLockOpTimeout(
      writer.armRooSyncDashboardLockBeacon(lockKey, holderJson),
      false
    );
    if (!armed) return;
    await withLockOpTimeout(writer.declareRooSyncDashboardLockBeacon(lockKey, holderJson), false);
  } catch {
    // Ours without a beacon: TTL-bound, exactly as before #5359.
  }
}

/**
 * #5359 — the row is held: when its holder declared a beacon, ask PG whether
 * that holder is alive. 'gone' ⇒ the row is taken back (compare-and-set on the
 * very row that was probed). undefined ⇒ no opinion: the row stays held.
 */
async function reclaimFromDeadHolder(
  lockKey: string,
  holderJson: string
): Promise<RooSyncLockHolderLiveness | undefined> {
  try {
    const writer = getUnifiedStoreWriter();
    const row = await withLockOpTimeout(writer.readRooSyncDashboardLock(lockKey), null);
    if (!row || !declaresLockBeacon(row.holder)) return undefined;
    const expectedHolderJson = JSON.stringify(row.holder);
    const liveness = await withLockOpTimeout(
      writer.probeRooSyncDashboardLockHolder(lockKey, expectedHolderJson),
      'unknown' as RooSyncLockHolderLiveness
    );
    if (liveness !== 'gone') return liveness;
    const reclaimed = await withLockOpTimeout(
      writer.reclaimRooSyncDashboardLock(lockKey, holderJson, expectedHolderJson),
      false
    );
    return reclaimed ? 'gone' : undefined;
  } catch {
    return undefined;
  }
}

/**
 * #3782 — best-effort release of the PG lock row (TTL steal recovers an
 * unreleased row). #5359 — `beacon` also drops this acquisition's liveness
 * beacon and matches the row's beacon-declared form.
 */
export async function releaseDashboardSharedLock(
  lockKey: string,
  holderJson: string,
  opts?: { beacon?: true }
): Promise<void> {
  try {
    const timeout = new Promise<null>((resolve) => {
      setTimeout(() => resolve(null), LOCK_OP_TIMEOUT_MS);
    });
    const writer = getUnifiedStoreWriter();
    await Promise.race([
      opts?.beacon
        ? writer.releaseRooSyncDashboardLock(lockKey, holderJson, { beaconTwin: true })
        : writer.releaseRooSyncDashboardLock(lockKey, holderJson),
      timeout,
    ]);
  } catch {
    // Best-effort: the TTL steal recovers an unreleased row.
  } finally {
    // #5359 — the ROW goes first, the beacon second. While the row still says
    // `beacon: true`, a live beacon behind it is what keeps a successor from
    // taking a pass that has just ended; dropping the beacon first would leave
    // the row advertising a beacon that is already free, and the next writer
    // could reclaim a pass that is merely finishing. `finally`, so the beacon
    // is released even when the row release has thrown.
    if (opts?.beacon) {
      try {
        await withLockOpTimeout(
          getUnifiedStoreWriter().releaseRooSyncDashboardLockBeacon(lockKey, holderJson),
          undefined
        );
      } catch {
        // Best-effort: the session ends with the process, which releases the lock.
      }
    }
  }
}

/**
 * Stall diagnostics (web2 05/10) — read-only peek at the PG lock row: holder
 * payload + server-clock acquired_at, for the lock AGE surfaced at
 * condensationStalled='lock-held'. null on no-PG/error/timeout: the caller
 * falls back to the machine-local lock file, and the stall stays visible
 * without the age qualifier.
 *
 * #5359 — `ageMs` is the age on the PG clock (no cross-machine skew).
 */
export async function readDashboardSharedLock(
  lockKey: string
): Promise<{ holder: unknown; acquiredAt: string; ageMs?: number } | null> {
  try {
    const timeout = new Promise<null>((resolve) => {
      setTimeout(() => resolve(null), LOCK_OP_TIMEOUT_MS);
    });
    return await Promise.race([
      getUnifiedStoreWriter().readRooSyncDashboardLock(lockKey),
      timeout,
    ]);
  } catch {
    return null;
  }
}

/**
 * One-time backfill import of a GDrive-parsed dashboard (#3151 Phase C,
 * scripts/backfill-roosync-dashboards.mjs). INSERT-only semantics
 * (`{ backfill: true }` at the writer) so a file snapshot racing a live
 * sync never overwrites fresher PG state nor archives live messages.
 */
export async function backfillDashboardToStore(dashboard: Dashboard): Promise<void> {
  const { row, messages } = mapDashboardToRows(dashboard);
  await getUnifiedStoreWriter().syncRooSyncDashboard(row, messages, { backfill: true });
}
