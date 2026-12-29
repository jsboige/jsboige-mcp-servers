/**
 * Periodic GDrive→PG reconcile of the RooSync dashboards (#3151 Phase C
 * residual, symmetric to the channel reconcile #3292).
 *
 * @module services/unified-store/roosync-dashboard-reconcile
 *
 * WHY — the awaited dual-write (roosync-dashboard-store.dualWriteDashboardSync)
 * mirrors dashboards to PG as they are saved, but the same three measured
 * loss classes as #3292 leave the GDrive file with journal rows PG lacks:
 *   1. hard kill between the GDrive write and the PG write;
 *   2. PG outages (dual-write never throws, the breaker gives up);
 *   3. state regression on a machine (env lost, wedged pool) — dual-write
 *      silently stops while GDrive keeps receiving.
 * Unlike the channel, dashboards had NO reconcile, so the debt accumulates
 * unbounded: 31 disk-only messages on 9 keys measured 13/09, 63 on 19 keys
 * measured 17/09. This standing hole is the one thing blocking
 * UNIFIED_STORE_DASHBOARD_READ_PG (#3151-D/#3230): a PG-reading host that
 * condenses rewrites the file from its PG view and erases disk-only rows
 * (dashboard.ts merge guard, ai-01 13/09).
 *
 * HOW — persisted-id diff per dashboard file, insert + guarded archival:
 *   - only messages carrying a `[msg: <id>]` line are reconcilable — the id
 *     IS the fingerprint. Pre-v3 id-less messages are skipped and counted
 *     (importing them would insert a fresh synthesized id on every pass —
 *     the same phantom rule as the channel reconcile, and the backfill
 *     script got the same guard with this module);
 *   - per keyed .md file: parse, diff persisted ids against the ACTIVE PG
 *     journal (archived_at IS NULL) for that key, and for gap keys call the
 *     writer's backfill transaction (INSERT ... DO NOTHING on both the
 *     dashboard row and the journal) — a pass racing a live dual-write or a
 *     reconcile on another machine converges instead of duplicating;
 *   - insert pass: never overwrites fresher PG content (backfill:true
 *     semantics at the writer).
 *   - ARCHIVE-SCAN heal (incident po-2025 07/10, « adjoint » message on
 *     workspace-CoursIA-2): the insert pass's only source is the CURRENT
 *     file, so a message condensed before its dual-write landed is gone
 *     from every source it reads — the hole turns permanent. This pass
 *     scans the key's recent condensation archives (which now emit [msg:]
 *     ids), inserts ids the whole journal (active ∪ archived) lacks, and
 *     stamps them archived. Pre-fix archives are id-less and skipped by
 *     design. **OPT-IN** (ms#1405 review): ROOSYNC_DASHBOARD_RECONCILE_ARCHIVE_SCAN=1
 *     enables it — the pass reads thousands of GDrive archive files and one
 *     holder per cluster is enough (fleet pass lock); lookback:
 *     ROOSYNC_DASHBOARD_ARCHIVE_SCAN_DAYS (default 30).
 *   - ARCHIVAL pass (#3151-D gate, 21/09): alive PG rows whose message the
 *     fresh file no longer shows (condensed on a machine whose dual-write
 *     never landed — the 404-line/8-key "family A" debt measured by ai-01
 *     21/09) get archived_at stamped. Guards, ALL must pass per key:
 *       1. not a GDrive conflict copy ("name (N).md" = fork by construction
 *          — family B, remedy is roosync_dashboard merge, never archive);
 *       2. the file is not BEHIND PG: no alive row newer than the file's
 *          newest message — a dead mirror (2-4 days stale, also family B)
 *          must never drive archival;
 *     and per row: persisted id absent from the file's fingerprintable ids,
 *     non-null message_id, created_at older than a min age (default 24 h —
 *     an append racing THIS pass is young, ai-01 measured a 39 s-old
 *     arbitrage message nearly archived by the manual catch-up).
 *     Stale/fork keys are REPORTED (staleFileKeys/forkFiles), never touched.
 *     Kill-switch: ROOSYNC_DASHBOARD_RECONCILE_ARCHIVE=0 restores the
 *     insert-only behavior; ROOSYNC_DASHBOARD_ARCHIVE_MIN_AGE_H overrides
 *     the min age.
 *
 * Cost — the whole fleet is ~66 keyed files (not the 50 K-file channel
 * pool), so a pass is one readdir + one parse per file + one PG read per
 * divergent key. No lookback window needed.
 *
 * MIRROR repair (PG → file, #4131 demande 2 — the direction that was missing).
 * Every pass above reads the FILE and heals PG: that is the pre-cutover
 * direction. Once `isDashboardPgPrimary()` holds, PG is the truth and the file
 * is only a bounded best-effort export — whose GDrive half is ALLOWED to expire
 * (`GDRIVE-BOUNDED`, measured twice on ai-01 28/10). Nothing ever repaired it:
 * the message lived in PG, the file never showed it again, and `G:` stopped
 * being a usable backup. This pass rewrites the file from the PG view, under
 * the append lock, ONLY when the file is behind (a file AHEAD of PG carries
 * content no other surface holds yet — that direction is the insert pass's).
 * Guarded by a fleet lock (one repairer per cluster), a per-pass write budget
 * (`ROOSYNC_DASHBOARD_MIRROR_REPAIR_MAX`, default 10) and a kill-switch
 * (`ROOSYNC_DASHBOARD_MIRROR_REPAIR=0`). Scoped to keys that still have a file:
 * a key present in PG with NO file at all is not materialised here.
 *
 * ONE WRITER (#4596). The fleet lock above serialises the repair in TIME; it
 * does not designate a publisher, so every seat still wrote the same Drive
 * item in turn — the condition that produced the ` (N)` conflict copies
 * (07/11 23:50Z, whole-file batch rewrites by two accounts). The mirror is an
 * EXPORT, so it takes ONE publisher: `ROOSYNC_DASHBOARD_MIRROR_WRITER`
 * (`dashboard-mirror-writer.ts`, default `myia-ai-01`, `*` hands it back to
 * every seat). Both PG→file writers honour it — the repair and the
 * materialization — and a non-designated seat returns
 * `mirrorRepairSkipped: 'not-designated-writer'` BEFORE asking for the fleet
 * lock (a seat that will not write has no business holding it either). The
 * pg-flags / writer seams keep their own reasons first: an explicit kill-switch
 * or a non-PG-primary seat is reported as such. The two paths where the file is
 * the only surface stay unguarded, on purpose: the PG-failure fallback and the
 * file→PG import pass.
 *
 * MAIN-pass lock (#4850). The pass itself — one `dashboards` readdir then a
 * read+parse per keyed file — ran unlocked in every dual-write RSM process on
 * a host: 32 identical passes on ai-01, all started in the same reboot hour
 * and re-fired on the same 6 h clock (measured 21/11). One process per MACHINE
 * now holds the pass row (`dashboard-reconcile-main-pass:<machine>`, PG lock
 * row with TTL, same contract as MIRROR_REPAIR_LOCK_KEY); the others return
 * `mainPassSkipped: 'lock-held'` without reading a single file.
 * `ROOSYNC_DASHBOARD_RECONCILE_MAIN_PASS_LOCK=0` restores the old behaviour.
 *
 * The lock serialises; the cadence STAMP paces. Each host keeps its own clock
 * (first pass 90 s after start, then every interval), so with the lock alone
 * every new host still ran a full pass of its own (13 per 24 h on po-204,
 * 5 inside one 6 h window). A pass that runs to its end with NOTHING left to
 * redo — no counted error, no failed mirror write (ms#1926 review) — stamps a
 * second per-machine row (`dashboard-reconcile-main-pass-cadence:<machine>`) and
 * a tick that finds it returns `mainPassSkipped: 'cadence'`.
 * `ROOSYNC_DASHBOARD_RECONCILE_MAIN_PASS_CADENCE=0` restores the lock alone.
 *
 * Env-gate: same flags as the dual-write (UNIFIED_STORE_DUAL_WRITE=1 +
 * UNIFIED_STORE_PG_URL) — reconciling into a Null writer is pure GDrive IO.
 */

import { readdir, readFile } from 'fs/promises';
import { join } from 'path';
import {
  parseDashboardMarkdown,
  extractPersistedMessageIds,
} from '../../tools/roosync/dashboard-markdown.js';
import {
  mapDashboardToRows,
  mapRowsToDashboard,
  fetchArchivedDashboardMessageIds,
  isDashboardPgPrimary,
  listRetiredDashboardKeys,
  isValidDashboardKeyShape,
} from './roosync-dashboard-store.js';
import type { Dashboard, IntercomMessage } from '../../tools/roosync/dashboard-schemas.js';
import type { IUnifiedStoreWriter, RooSyncLockAcquireStatus } from './UnifiedStoreWriter.js';
import type { IUnifiedStoreReader } from './UnifiedStoreReader.js';
import { getUnifiedStoreWriter } from './writer-factory.js';
import { getUnifiedStoreReader } from './reader-factory.js';
import { isPgFlagOn } from '@vibesync/core/services/unified-store/pg-flags';
import {
  dashboardMirrorWriter,
  isDesignatedMirrorWriter,
  mirrorWriterMachineId,
  reconcileLockMachineId,
} from './dashboard-mirror-writer.js';
import { createLogger } from '@vibesync/core/utils/logger';
import { isGdriveConflictCopyFile } from '../roosync/DashboardMirrorService.js';

const logger = createLogger('roosync-dashboard-reconcile');

/**
 * Last source-unreadable reason this process logged. A dead G: mount is
 * retried every pass by design; the WARN is emitted once per distinct reason
 * so 13-15 RSM hosts do not each re-print the same line every 6 h (#4131).
 */
let lastSourceErrorLogged: string | null = null;

/**
 * Last `failures` detail this process logged — same dedupe intent as
 * `lastSourceErrorLogged`, for the per-file error list (#4131).
 */
let lastFailureDetailLogged: string | null = null;

/**
 * Consecutive passes skipped for an unreadable source, and when the streak
 * started. Reset by the first readable pass. Reported in the result so a
 * monitor can distinguish a transient DriveFS hiccup from a seat that has had
 * no `G:` for days (ms#1550 review, reserve 2).
 */
let consecutiveSourceSkips = 0;
let sourceUnavailableSince: string | null = null;

/**
 * Should this pass emit the unreadable-source WARN? One line per distinct
 * reason per process (13-15 RSM hosts per machine would otherwise each
 * re-print it every pass). Pure, so the dedupe itself is assertable instead
 * of only described in a comment (ms#1550 review, reserve 1).
 */
export function shouldLogSourceError(reason: string, previous: string | null): boolean {
  return reason !== previous;
}

export interface DashboardReconcileResult {
  /**
   * 'skipped-not-armed' = dual-write off on this process — nothing was done.
   * 'skipped-source-unreadable' = the dashboards dir could not be listed (no
   * G: mount, DriveFS outage) — this pass had no source to diff FROM, and
   * nothing was written. See `sourceError` for the measured reason.
   */
  status: 'ok' | 'skipped-not-armed' | 'skipped-source-unreadable';
  /**
   * Why the pass was skipped for an unreadable source: `<dir> — <errno text>`.
   * Present only with `status: 'skipped-source-unreadable'` (#4131: the G:
   * file is an export/backup source now; a PG-primary seat can legitimately
   * have none, and a DriveFS outage is transient — neither is a config error).
   */
  sourceError?: string;
  /**
   * How long this process has been unable to read the source: the streak length
   * and its start. Present only with `status: 'skipped-source-unreadable'`, reset
   * by the first readable pass. Lets a monitor tell a hiccup from a mount that
   * has been gone for days (ms#1550 review).
   */
  sourceUnavailable?: { consecutivePasses: number; since: string };
  /** Keyed .md files seen in the dashboards dir. */
  filesScanned: number;
  /** Keys whose parse succeeded. */
  parsedKeys: number;
  /** Persisted-id messages across all parsed files. */
  persistedIds: number;
  /** Pre-v3 id-less messages — skipped by design (unfingerprintable). */
  idlessSkipped: number;
  /** Keys with at least one persisted id missing from the PG journal. */
  keysWithGap: number;
  /** Gap messages across those keys (before insert). */
  gapMessages: number;
  /** Persisted ids PG already held in divergent keys (not re-sent). */
  alreadyPresent: number;
  /** Gap ids verified present in PG after the insert pass (honest count). */
  reconciled: number;
  /** Rows whose archived_at propagated to PG this pass (idempotent, honest count). */
  archivedRows: number;
  /** Alive-but-absent rows NOT archived — younger than the min age (next pass heals). */
  archiveTooYoung: number;
  /** Files whose alive PG journal is AHEAD of the file — fork/dead mirror, merge remedy, untouched. */
  staleFileKeys: string[];
  /** GDrive conflict-copy files ("name (N).md") — fork by construction, merge remedy, untouched. */
  forkFiles: string[];
  /** Files that failed (read/parse/PG). Counted, never thrown per file. */
  errors: number;
  /** file: reason — the operator's re-run list. */
  failures: string[];
  /** Archive files scanned by the archive-scan heal (lookback-bounded). */
  archiveFilesScanned: number;
  /** Archive files skipped — name matches no `{key}-{ISO}.md` shape. */
  archiveFilesUnmatched: number;
  /** Id-bearing messages seen across scanned archives. */
  archiveIdsSeen: number;
  /** Archive messages skipped — no `[msg: id]` line (pre-fix format), by design. */
  archiveIdlessSkipped: number;
  /** Rows inserted AND archived-stamped by the archive-scan heal this pass. */
  archiveHealed: number;
  /**
   * Why the archive-scan did not run this pass. `'disabled'` = opt-in flag
   * absent (the default); `'lock-held'` = another process in the fleet holds
   * the pass lock (ms#1405 review: one pass per cluster, not per RSM process).
   * Absent = the scan ran (or had nothing to do).
   */
  archiveScanSkipped?: 'disabled' | 'lock-held';
  /**
   * Why the MAIN pass did not run this pass (#4850). `'lock-held'` = another
   * RSM process of THIS machine holds the main-pass lock (a pass is in
   * flight); `'cadence'` = this machine already ran a pass to its end inside
   * the window (`mainPassCadenceMs`) — one complete pass per machine and per
   * window, not one per process (32 measured on ai-01) nor one per process
   * start; `'disabled'` = ROOSYNC_DASHBOARD_RECONCILE_MAIN_PASS_LOCK=0.
   * Absent = the pass ran, or the lock backend was unavailable and the pass
   * ran unlocked (old behaviour — reported by its own WARN, never silent).
   */
  mainPassSkipped?: 'disabled' | 'lock-held' | 'cadence';
  // ─── Mirror repair (PG → file, #4131 demande 2) ────────────────────────
  /**
   * Why the mirror repair did not run this pass. `'not-pg-primary'` = the file
   * is still the truth on this seat (repairing it from PG would be backwards);
   * `'not-designated-writer'` = this seat is not the one
   * ROOSYNC_DASHBOARD_MIRROR_WRITER names (#4596) — decided BEFORE the fleet
   * lock, so a non-designated seat never asks for it; `'no-writer'` = no
   * `writeMirror` seam was injected; `'disabled'` = the
   * ROOSYNC_DASHBOARD_MIRROR_REPAIR=0 kill-switch; `'lock-held'` = another
   * process of the fleet holds the repair lock; `'lock-degraded'` = the lock
   * acquire THREW and the repair (a write) refuses to run unlocked. Absent =
   * it ran.
   */
  mirrorRepairSkipped?:
    | 'not-pg-primary'
    | 'not-designated-writer'
    | 'no-writer'
    | 'disabled'
    | 'lock-held'
    | 'lock-degraded';
  /** Keys whose mirror was compared against PG this pass. */
  mirrorChecked: number;
  /** Keys whose file was rewritten from PG (file was behind). */
  mirrorRepaired: number;
  /** Keys skipped because the WRITE budget for this pass was spent. */
  mirrorRepairDeferred: number;
  /** Rewrites that threw (counted, never thrown). */
  mirrorRepairFailed: number;
  /**
   * Keys whose repair was HELD: the file holds id-less messages (watchdog
   * blocks) that exist on no other surface — rewriting from PG would erase
   * them (#4131 review).
   */
  mirrorIdlessHeldKeys: number;
  /**
   * #4131 G-DASH — unreadable files (0 bytes, corrupt frontmatter) REBUILT
   * from PG. Distinct from `mirrorRepaired` on purpose: a rebuild means the
   * file half was CORRUPT, and a corrupt half that keeps coming back is a
   * writer bug to surface, not one more lag repair.
   */
  mirrorRebuiltFromCorrupt: number;
  /** Files AHEAD of PG — file-only content, owned by the insert pass, never rewritten. */
  mirrorAheadKeys: string[];
  /**
   * #4131 G-DASH (suite ms#1664) — PG-only keys MATERIALIZED to G: this pass:
   * keys born after the cutover whose file never existed (the repair above
   * only rewrites files that exist). Same arming and shared write budget as
   * the repair.
   */
  mirrorMaterialized: number;
  /** Materializations that threw (counted, never thrown). */
  mirrorMaterializeFailed: number;
  /** PG-only keys skipped because the shared per-pass write budget was spent. */
  mirrorMaterializeDeferred: number;
  durationMs: number;
}

export interface DashboardReconcileOptions {
  /** `{sharedStatePath}/dashboards` — the dir holding global/machine-/workspace-*.md. */
  dashboardsDir: string;
  /**
   * Reader seam for tests. Default getUnifiedStoreReader(). The key listing
   * joined with #4131 G-DASH materialization (PG-only keys → new G: exports).
   */
  reader?: Pick<IUnifiedStoreReader, 'getRooSyncDashboard' | 'listRooSyncDashboardKeys'>;
  /**
   * Writer seam for tests. Default getUnifiedStoreWriter(). The lock methods
   * are optional on the seam: a fake without them is treated as
   * `'unavailable'` (no PG half) and the scan proceeds — the same contract the
   * real Null writer gets when dual-write is off.
   */
  writer?: Pick<
    IUnifiedStoreWriter,
    'syncRooSyncDashboard' | 'archiveRooSyncDashboardMessages'
  > &
    Partial<Pick<IUnifiedStoreWriter, 'tryAcquireRooSyncDashboardLock' | 'releaseRooSyncDashboardLock'>>;
  /**
   * Archived-id fetcher seam for tests. Default fetchArchivedDashboardMessageIds
   * (fail-open null → treated as "unknown", inserts stay DO NOTHING-safe).
   */
  fetchArchivedIds?: (key: string) => Promise<Set<string> | null>;
  /**
   * Mirror-repair seam (#4131 demande 2), backed by DashboardMirrorService.
   * Absent = repair skipped
   * with `mirrorRepairSkipped: 'no-writer'`.
   */
  writeMirror?: (key: string, dashboard: Dashboard) => Promise<void>;
  /**
   * #4850 — the per-machine window, in ms (the daemon passes its interval).
   * A tick is refused while a pass of this machine completed less than 90 %
   * of it ago. Absent or ≤ 0 = no cadence stamp, the lock alone serialises.
   */
  mainPassCadenceMs?: number;
}

/** Same gate as the channel reconcile — mirrors writer-factory's arming. */
export function isDashboardReconcileArmed(): boolean {
  return isPgFlagOn('UNIFIED_STORE_DUAL_WRITE') && !!process.env.UNIFIED_STORE_PG_URL;
}

/** Archival pass kill-switch — '0' restores the insert-only reconcile. */
export function isArchivePassEnabled(): boolean {
  return process.env.ROOSYNC_DASHBOARD_RECONCILE_ARCHIVE !== '0';
}

/** Min age (hours) a PG alive row must have before this pass may archive it. */
export function archiveMinAgeHours(): number {
  const v = Number(process.env.ROOSYNC_DASHBOARD_ARCHIVE_MIN_AGE_H);
  return Number.isFinite(v) && v > 0 ? v : 24;
}

// ─── Mirror repair (PG → file) — #4131 demande 2 ──────────────────────────

/**
 * Mirror-repair kill-switch. Default ON (`!== '0'`) — unlike the archive scan,
 * this pass writes ONE small file per lagging key, not thousands of reads: a
 * bounded write that only ever ADDS what PG already holds. Measured need
 * (ai-01, 28/10): two `GDRIVE-BOUNDED` appends left three keys with a message
 * PG holds and the file does not, and an empty mirror on `machine-myia-po-2025`
 * (0 ids on disk, 22 in PG). Nothing repaired them — the file stopped being a
 * backup the day a DriveFS write expired.
 */
export function isMirrorRepairEnabled(): boolean {
  return process.env.ROOSYNC_DASHBOARD_MIRROR_REPAIR !== '0';
}

/** Max files this pass will rewrite. Bounds G: writes during a DriveFS episode. */
export function mirrorRepairMaxPerPass(): number {
  const v = Number(process.env.ROOSYNC_DASHBOARD_MIRROR_REPAIR_MAX);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : 10;
}

/** PG lock row key + TTL — one repairing process per cluster, same as the scan. */
export const MIRROR_REPAIR_LOCK_KEY = 'dashboard-mirror-repair';
export const MIRROR_REPAIR_LOCK_TTL_MS = 30 * 60_000;

// ─── Archive-scan heal (#3151 Phase C residual, incident po-2025 07/10) ───
// A message whose append's PG dual-write failed (PG outage, breaker gave up,
// hard kill mid-handler) leaves the GDrive file but no PG row. If condensation
// archives it before the next reconcile pass, the insert pass above — whose
// only source is the CURRENT file — can never see it again: the hole becomes
// permanent, exactly the measured « adjoint » loss on workspace-CoursIA-2.
// This pass scans recent condensation archives for the key and inserts ids the
// whole journal (active ∪ archived) lacks, then stamps them archived — the row
// lands in PG history where condensation would have put it. Archives written
// before the [msg:] emission fix are unfingerprintable and skipped by design.

/**
 * Archive-scan switch — **opt-in**: only an explicit '1' enables the scan.
 * ms#1405 review (ai-01, head a5a9d8b5): the pass reads up to thousands of
 * GDrive archive files (10 516 files / 221 MB measured fleet-wide, 3 152 in
 * the 30-day window; a bare readdir took >120 s during the 07/10 DriveFS
 * episode). Defaulting it ON put that cost on every dual-write RSM process —
 * 13-15 `claude.exe` per machine, each with its own stdio RSM — i.e. exactly
 * on the GDrive SPOF that roosync#4131 takes out of the critical path. A
 * kill-switch (`!== '0'`) is the wrong contract for a cost this size: it has
 * to be asked for. `''` / `'0'` / `'false'` / `'00'` all leave it off.
 */
export function isArchiveScanEnabled(): boolean {
  return process.env.ROOSYNC_DASHBOARD_RECONCILE_ARCHIVE_SCAN === '1';
}

/**
 * Max age (days) of an archive file this pass will scan.
 *
 * Caveat for a wide window: the FIRST pass after enabling scans the whole
 * window in one go — the heal has no per-pass rate limit, so a 30-day window
 * on a busy share is one large insert burst. Start narrow if the store is
 * large; the window only bounds how much history the pass can recover.
 */
export function archiveScanDays(): number {
  // '' / garbage / <1 would silently window out every archive — default 30.
  const raw = (process.env.ROOSYNC_DASHBOARD_ARCHIVE_SCAN_DAYS ?? '').trim();
  if (raw === '') return 30;
  const v = Number(raw);
  return Number.isFinite(v) && v >= 1 ? Math.floor(v) : 30;
}

/** PG lock row key + TTL for the archive-scan pass (one pass per cluster). */
export const ARCHIVE_SCAN_LOCK_KEY = 'dashboard-reconcile-archive-scan';
/**
 * Bounds a crashed holder: the next pass (6 h cadence) always finds the row
 * older than the TTL and steals it, so a dead process cannot wedge the heal.
 */
export const ARCHIVE_SCAN_LOCK_TTL_MS = 30 * 60_000;

// ─── Main-pass lock — one complete pass per MACHINE (#4850) ────────────────
// Measured ai-01, 21/11: 32 RSM processes (all started in the same reboot
// hour) each ran the FULL pass — one `dashboards` readdir, then a read+parse
// per keyed file — 90 s after start and every 6 h, all on the same clock, with
// NO lock. The two sub-passes already had fleet locks (archive scan, mirror
// repair); the main pass, by far the largest G: reader, had none.
//
// Scope is PER MACHINE, unlike the two fleet-wide pass locks: each machine has
// its OWN DriveFS mount (that local I/O is what the Maintenance tick measured),
// and a single fleet-wide holder would leave every other seat unreconciled
// whenever the holder's mount is the broken one. The row carries the machine
// in its key, so 32 processes on one host contend while two hosts do not.

/** Kill-switch — '0' restores the unlocked per-process pass (old behaviour). */
export function isMainPassLockEnabled(): boolean {
  return process.env.ROOSYNC_DASHBOARD_RECONCILE_MAIN_PASS_LOCK !== '0';
}

/**
 * Machine identity of the LOCK ROWS — the historical hostname spelling,
 * deliberately frozen. The #4596 election may follow the operator's
 * declaration (`ROOSYNC_MACHINE_ID`, the stamps' vocabulary); these keys may
 * not: a host without `.env`, an older-vintage host or a host reading another
 * `.env` would otherwise stop contending on the same `…:<machine>` row and
 * stop sharing the #4850 cadence stamp with its own machine's other hosts.
 * Election ≠ serialisation — the verdict elects a publisher, the key
 * serialises the pass.
 */
function reconcileMachineId(): string {
  return reconcileLockMachineId();
}

/**
 * PG lock key for the main pass — one row per machine. An explicit parameter
 * keeps the scoping assertable; production callers use the machine identity.
 */
export function mainPassLockKey(machine: string = reconcileMachineId()): string {
  return `dashboard-reconcile-main-pass:${machine}`;
}

/**
 * Same TTL bound as the other two pass locks: the 6 h cadence always outlives
 * a crashed holder, so a dead process cannot wedge the next pass.
 */
export const MAIN_PASS_LOCK_TTL_MS = 30 * 60_000;

// ─── Cadence stamp — one COMPLETE pass per machine per window (#4850) ──────
// The stamp is taken when a pass ENDS, never when it starts: a process killed
// mid-pass leaves none, so the lock's 30 min TTL above stays the only
// dead-holder backstop. The tick's check takes the stamp row and drops it at
// once, and the pass re-takes it at its end.

/** Kill-switch — '0' restores the lock alone (one pass per process tick). */
export function isMainPassCadenceEnabled(): boolean {
  return process.env.ROOSYNC_DASHBOARD_RECONCILE_MAIN_PASS_CADENCE !== '0';
}

/**
 * Stamp row, one per machine. Distinct from the lock row: the two never share
 * a timestamp, so the lock keeps its own TTL.
 */
export function mainPassCadenceKey(machine: string = reconcileMachineId()): string {
  return `dashboard-reconcile-main-pass-cadence:${machine}`;
}

/**
 * The stamp lives 90 % of the window. A host's next tick comes one window
 * after its previous TICK — less than one window after the previous STAMP,
 * which the pass takes at its end. A full-window stamp would refuse that
 * tick and double the cadence on a single-host machine.
 */
export const MAIN_PASS_CADENCE_STAMP_RATIO = 0.9;

/** TTL of the stamp for a `windowMs` window. */
export function mainPassCadenceTtlMs(windowMs: number): number {
  return Math.max(1, Math.round(windowMs * MAIN_PASS_CADENCE_STAMP_RATIO));
}

/**
 * Condensation archive name shapes:
 *   `{key}-{yyyy-MM-ddTHH-mm-ss}.md`          — LLM-summarised archive
 *   `{key}-{yyyy-MM-ddTHH-mm-ss}-fallback.md` — truncation fallback
 * The second shape is what the over-cap path writes (dashboard.ts:3862) and
 * it now stamps `[msg:]` too (dashboard.ts:3883/3923) — without the optional
 * group those archives stay unhealable, i.e. the very incident window the
 * heal exists for (ms#1405 review, point 2).
 */
const ARCHIVE_FILE_RE = /^(.+)-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})(?:-fallback)?\.md$/;

/** `yyyy-MM-ddTHH-mm-ss` (name suffix) → epoch ms, local components. */
function archiveNameDateMs(stamp: string): number {
  return new Date(
    Number(stamp.slice(0, 4)),
    Number(stamp.slice(5, 7)) - 1,
    Number(stamp.slice(8, 10)),
    Number(stamp.slice(11, 13)),
    Number(stamp.slice(14, 16)),
    Number(stamp.slice(17, 19))
  ).getTime();
}

/**
 * One readdir of `{dashboardsDir}/archive`, grouped by owning key. Only
 * `{key}-{ISO}.md` and `{key}-{ISO}-fallback.md` names within the lookback are
 * indexed — the date suffix is what separates `workspace-A-{date}` from a
 * distinct key that merely starts with `workspace-A-`. Missing dir = empty
 * index (a share with zero archives is healthy), never an error.
 */
export async function indexArchiveFiles(
  dashboardsDir: string,
  lookbackDays: number,
  onUnmatched: () => void
): Promise<Map<string, string[]>> {
  const index = new Map<string, string[]>();
  let files: string[];
  try {
    files = await readdir(join(dashboardsDir, 'archive'));
  } catch {
    return index;
  }
  const cutoff = Date.now() - lookbackDays * 86_400_000;
  for (const name of files) {
    const m = name.match(ARCHIVE_FILE_RE);
    if (!m) {
      onUnmatched();
      continue;
    }
    if (isGdriveConflictCopyFile(name)) continue;
    // The name's date suffix — not mtime, which DriveFS hydration/sync can
    // drift — is the authoritative creation time (archives are write-once).
    if (archiveNameDateMs(m[2]) < cutoff) continue;
    const list = index.get(m[1]) ?? [];
    list.push(name);
    index.set(m[1], list);
  }
  return index;
}

/** An id-bearing message parsed from a condensation archive. */
export interface ParsedArchiveMessage {
  id: string;
  timestamp: string;
  machineId: string;
  workspace: string;
  content: string;
  /** #4643 — `[tags: …]` meta line carried into the field (canonical
   * `tags` form) instead of leaking into `content`. Empty for archives
   * written before the writer fix (ms#1737) — the message then had no
   * serialized tags to lose. */
  tags: string[];
}

/**
 * Parse `[msg:]`-bearing messages out of one archive's content. Same header
 * shape as the live parser and read_archive; blocks without a `[msg: id]`
 * line (archives written before the emission fix) are counted and skipped —
 * the id IS the fingerprint, without it a row cannot be healed.
 *
 * Deliberately narrower than `read_archive`: that tool is the canonical reader
 * and must render every archive entry, while this one exists solely to bind
 * ids for the heal — a block it cannot bind is useless here, not lossy. The
 * divergence is the counting rule below, and `archiveIdlessSkipped` is what
 * makes it visible: anything header-shaped this parser fails to bind is
 * counted rather than dropped (ms#1405 review — a silent `continue` reported a
 * clean number while parser drift, e.g. the `-fallback.md` shape, hid in it).
 * Converging on `read_archive` for real would remove the second parser; kept
 * apart for now because that tool is a handler with its own dependencies.
 */
export function parseArchiveIdBearingMessages(content: string): {
  messages: ParsedArchiveMessage[];
  idless: number;
} {
  const messages: ParsedArchiveMessage[] = [];
  let idless = 0;
  const normalized = content.replace(/\r\n/g, '\n');
  const blocks = normalized.split(/(?=^### \[)/m).filter((b) => b.trim());
  for (const raw of blocks) {
    const block = raw.replace(/\n---\s*$/, '').trim();
    // The split keeps any preamble before the first header as its own block —
    // that is not a message. Anything header-SHAPED we then fail to bind is.
    if (!block.startsWith('### [')) continue;
    const header = block.match(
      /^### \[([^\]]+)\]\s+([^|\n]+)\|([^\s|]+)\n([\s\S]*)$/
    );
    if (!header) {
      idless++;
      continue;
    }
    const [, timestamp, machineId, workspace, afterHeader] = header;
    const msg = afterHeader.match(/^\[msg: ([^\]]+)\]\n?([\s\S]*)$/);
    if (!msg) {
      idless++;
      continue;
    }
    // #4643 — meta-line traversal mirrors the canonical reader
    // (handleReadArchive): [msg:]→[reply-to:]→[ack:]→[tags:]. The `[tags:]`
    // line is carried into the field (canonical `tags` form for the healed
    // PG row) instead of leaking into `content`; reply-to/ack are skipped,
    // not content.
    let remaining = msg[2];
    const replyMatch = remaining.match(/^\[reply-to: ([^\]]+)\]\n([\s\S]*)/);
    if (replyMatch) remaining = replyMatch[2];
    const ackMatch = remaining.match(/^\[ack: ([^\]]+)\]\n([\s\S]*)/);
    if (ackMatch) remaining = ackMatch[2];
    let tags: string[] = [];
    const tagsMatch = remaining.match(/^\[tags: ([^\]]*)\]\n?([\s\S]*)$/);
    if (tagsMatch) {
      tags = tagsMatch[1].split(',').map((t) => t.trim()).filter((t) => t !== '');
      remaining = tagsMatch[2];
    }
    messages.push({
      id: msg[1],
      timestamp,
      machineId: machineId.trim(),
      workspace,
      content: remaining.replace(/^\n/, '').trim(),
      tags,
    });
  }
  return { messages, idless };
}

/** Max parseable timestamp in ms, or null when nothing parses. */
function maxTimestampMs(values: (string | undefined | null)[]): number | null {
  let max: number | null = null;
  for (const v of values) {
    if (!v) continue;
    const ts = Date.parse(v);
    if (Number.isFinite(ts) && (max === null || ts > max)) max = ts;
  }
  return max;
}

function isKeyedDashboardFile(name: string): boolean {
  return (
    name.endsWith('.md') &&
    (name === 'global.md' || name.startsWith('machine-') || name.startsWith('workspace-'))
  );
}

/**
 * One reconcile pass: per keyed .md file, diff persisted message ids against
 * the active PG journal and backfill-insert the missing rows.
 *
 * Nothing is thrown: an unreadable dashboards dir (no G: mount on a
 * PG-primary seat, or a DriveFS outage) returns
 * `status: 'skipped-source-unreadable'` with the measured reason in
 * `sourceError`. Everything per-file/per-key is counted, never thrown either.
 */
export async function reconcileDashboardsFromGDrive(
  options: DashboardReconcileOptions
): Promise<DashboardReconcileResult> {
  const startedAt = Date.now();
  const result: DashboardReconcileResult = {
    status: 'ok',
    filesScanned: 0,
    parsedKeys: 0,
    persistedIds: 0,
    idlessSkipped: 0,
    keysWithGap: 0,
    gapMessages: 0,
    alreadyPresent: 0,
    reconciled: 0,
    archivedRows: 0,
    archiveTooYoung: 0,
    staleFileKeys: [],
    forkFiles: [],
    errors: 0,
    failures: [],
    archiveFilesScanned: 0,
    archiveFilesUnmatched: 0,
    archiveIdsSeen: 0,
    archiveIdlessSkipped: 0,
    archiveHealed: 0,
    mirrorChecked: 0,
    mirrorRepaired: 0,
    mirrorRepairDeferred: 0,
    mirrorRepairFailed: 0,
    mirrorIdlessHeldKeys: 0,
    mirrorRebuiltFromCorrupt: 0,
    mirrorAheadKeys: [],
    mirrorMaterialized: 0,
    mirrorMaterializeFailed: 0,
    mirrorMaterializeDeferred: 0,
    durationMs: 0,
  };

  if (!isDashboardReconcileArmed()) {
    result.status = 'skipped-not-armed';
    result.durationMs = Date.now() - startedAt;
    return result;
  }

  let files: string[];
  try {
    files = await readdir(options.dashboardsDir);
  } catch (error) {
    // #4131: G: is an export/backup source now, not the truth. A seat without
    // it (PG-primary), or a DriveFS outage (measured 28/10: "UNKNOWN: unknown
    // error, scandir"), has nothing to diff FROM — but that is a skip, not a
    // broken pass. Throwing here failed the whole run every 6 h on every RSM
    // host of the machine, with no way to tell "no source" from a real bug.
    const reason = `${options.dashboardsDir} — ${String(error)}`;
    result.status = 'skipped-source-unreadable';
    result.sourceError = reason;
    result.durationMs = Date.now() - startedAt;
    consecutiveSourceSkips += 1;
    if (sourceUnavailableSince === null) sourceUnavailableSince = new Date().toISOString();
    // `since` + `consecutivePasses` are what a monitor needs to tell a DriveFS
    // hiccup from "no G: for a week" — the ambiguity this PR removes from the
    // log must not reappear at the observability layer (ms#1550 review).
    result.sourceUnavailable = {
      consecutivePasses: consecutiveSourceSkips,
      since: sourceUnavailableSince,
    };
    // One WARN per distinct reason per process: a dead mount would otherwise
    // emit one line per host per pass (13-15 hosts measured per machine).
    if (shouldLogSourceError(reason, lastSourceErrorLogged)) {
      lastSourceErrorLogged = reason;
      logger.warn(`[dashboard-reconcile] source unreadable, pass skipped: ${reason}`);
    }
    return result;
  }
  lastSourceErrorLogged = null;
  consecutiveSourceSkips = 0;
  sourceUnavailableSince = null;

  // Resolved only once the source is readable: a seat with no dashboards dir
  // must not pay a store connection for a pass that cannot do any work
  // (ms#1550 review, reserve 3).
  const reader = options.reader ?? getUnifiedStoreReader();
  const writer = options.writer ?? getUnifiedStoreWriter();
  const fetchArchivedIds = options.fetchArchivedIds ?? fetchArchivedDashboardMessageIds;

  const keyed = files.filter(isKeyedDashboardFile);
  result.filesScanned = keyed.length;

  // ─── Main-pass lock — one complete pass per machine (#4850) ─────────────
  // Acquired AFTER the readdir (a seat with no source must not pay a store
  // connection for a pass that cannot work — ms#1550 reserve 3) and BEFORE
  // the per-file reads, the expensive half: one read+parse per keyed file.
  // A refused acquirer skips the whole pass — the winner is reading those
  // same files. 'unavailable' (Null writer, test fake without the method)
  // keeps the single-process behaviour: nothing to contend with.
  let mainPassLockHolder: string | null = null;
  if (!isMainPassLockEnabled()) {
    result.mainPassSkipped = 'disabled';
  } else {
    const holderJson = JSON.stringify({
      machine: reconcileMachineId(),
      pid: process.pid,
      at: new Date().toISOString(),
    });
    let lockStatus: RooSyncLockAcquireStatus = 'unavailable';
    if (typeof writer.tryAcquireRooSyncDashboardLock === 'function') {
      try {
        lockStatus = await writer.tryAcquireRooSyncDashboardLock(
          mainPassLockKey(),
          holderJson,
          MAIN_PASS_LOCK_TTL_MS
        );
      } catch (error) {
        // This pass only READS: a broken lock backend degrades to the old
        // unlocked behaviour (same contract as the archive scan) instead of
        // losing the heal — and it says so, never silently.
        logger.warn(
          `[dashboard-reconcile] Main-pass lock acquire failed (${String(error)}) — pass runs unlocked`
        );
      }
    }
    if (lockStatus === 'held') {
      result.mainPassSkipped = 'lock-held';
      result.durationMs = Date.now() - startedAt;
      logger.info(
        '[dashboard-reconcile] pass skipped: another RSM process on this machine holds the main-pass lock (#4850)'
      );
      return result;
    }
    if (lockStatus === 'acquired') mainPassLockHolder = holderJson;
  }

  const releaseMainPassLock = async (): Promise<void> => {
    if (mainPassLockHolder === null) return;
    try {
      await writer.releaseRooSyncDashboardLock?.(mainPassLockKey(), mainPassLockHolder);
    } catch (error) {
      // Same TTL backstop as the other pass locks: the next window steals an
      // unreleased row, so a failed release only delays the next holder.
      logger.warn(
        `[dashboard-reconcile] Main-pass lock release failed (${String(error)}) — the TTL will reap it`
      );
    }
  };

  // ─── Cadence stamp — a pass already completed on this machine (#4850) ───
  // The lock above serialises only: it is released at the end of a pass and
  // every host keeps its own clock, so a tick that finds the stamp row skips.
  // The check takes the row and drops it at once — the stamp itself is taken
  // by the pass's END (see the close of this function), so an interrupted
  // pass leaves no stamp behind.
  const cadenceWindowMs = options.mainPassCadenceMs ?? 0;
  const tryAcquireStamp = writer.tryAcquireRooSyncDashboardLock?.bind(writer);
  let cadenceStampTtlMs = 0;
  if (
    mainPassLockHolder !== null &&
    cadenceWindowMs > 0 &&
    isMainPassCadenceEnabled() &&
    tryAcquireStamp
  ) {
    cadenceStampTtlMs = mainPassCadenceTtlMs(cadenceWindowMs);
    let cadenceStatus: RooSyncLockAcquireStatus = 'unavailable';
    try {
      cadenceStatus = await tryAcquireStamp(
        mainPassCadenceKey(),
        mainPassLockHolder,
        cadenceStampTtlMs
      );
    } catch (error) {
      cadenceStampTtlMs = 0;
      logger.warn(
        `[dashboard-reconcile] Main-pass cadence check failed (${String(error)}) — pass runs on the lock alone`
      );
    }
    if (cadenceStatus === 'acquired') {
      try {
        await writer.releaseRooSyncDashboardLock?.(mainPassCadenceKey(), mainPassLockHolder);
      } catch (error) {
        // ms#1926 review — NOT a check failure: the row taken above stays for
        // its TTL, i.e. it IS the window's stamp from now on. Disarming the end
        // stamp here would leave a machine silenced by a row no complete pass
        // put there; the pass must still stamp (it will find the row 'held').
        logger.warn(
          `[dashboard-reconcile] Main-pass cadence check row release failed (${String(error)}) — the TTL will reap it`
        );
      }
    }
    if (cadenceStatus === 'held') {
      result.mainPassSkipped = 'cadence';
      result.durationMs = Date.now() - startedAt;
      logger.info(
        '[dashboard-reconcile] pass skipped: a main pass already completed on this machine inside the window (#4850)'
      );
      await releaseMainPassLock();
      return result;
    }
  }

  // ─── Mirror-repair arming (PG → file, #4131 demande 2) ──────────────────
  // Only on a PG-primary seat: elsewhere the FILE is the truth and rewriting it
  // from PG would invert the direction this whole module protects.
  let mirrorArmed = false;
  let mirrorLockHolder: string | null = null;
  if (!isMirrorRepairEnabled()) {
    result.mirrorRepairSkipped = 'disabled';
  } else if (!isDashboardPgPrimary()) {
    result.mirrorRepairSkipped = 'not-pg-primary';
  } else if (!isDesignatedMirrorWriter()) {
    // #4596 — ONE publisher for the mirror. Decided here, ahead of the lock
    // take and ahead of the `no-writer` wiring reason: every non-designated
    // seat of the fleet must report the same word, or the 24 h measurement
    // (criterion 2 of the issue) cannot tell a guarded seat from a miswired
    // one. `mirrorArmed` stays false, so the repair above AND the
    // materialization pass below are both held by this single branch.
    result.mirrorRepairSkipped = 'not-designated-writer';
    // #4596 — the refusal was SILENT until now: a non-designated seat wrote
    // nothing to the journal, so the 24 h criterion of the issue could not
    // tell a guarded seat from a miswired one. The line carries the IDENTITY
    // of this seat and nothing else — no key, no dashboard name, no path, no
    // content: a log line is a broadcast, and the mirror's payloads are not.
    logger.info(
      '[dashboard-reconcile] mirror repair skipped: this seat is not the designated mirror writer (#4596)',
      {
        seat: mirrorWriterMachineId(),
        host: reconcileLockMachineId(),
        writer: dashboardMirrorWriter(),
      }
    );
  } else if (typeof options.writeMirror !== 'function') {
    result.mirrorRepairSkipped = 'no-writer';
  } else {
    // #4596 — the holder names the HOST through the one identity the lock
    // keys and the refusal line already use: a COMPUTERNAME that is defined
    // but EMPTY is an absent one. `??` alone kept the blank and published
    // `machine: ""` on such a seat.
    const holderJson = JSON.stringify({
      machine: reconcileLockMachineId(),
      pid: process.pid,
      at: new Date().toISOString(),
    });
    let lockStatus: RooSyncLockAcquireStatus = 'unavailable';
    let lockAcquireThrew = false;
    if (typeof writer.tryAcquireRooSyncDashboardLock === 'function') {
      try {
        lockStatus = await writer.tryAcquireRooSyncDashboardLock(
          MIRROR_REPAIR_LOCK_KEY,
          holderJson,
          MIRROR_REPAIR_LOCK_TTL_MS
        );
      } catch (error) {
        // #4131 review (minor 2): the repair is a WRITE — running it without
        // the fleet lock (fail-open) let two seats rewrite the same file at
        // once. The PASS survives a degraded lock; the repair alone is held.
        lockAcquireThrew = true;
        logger.warn(
          `[dashboard-reconcile] Mirror-repair lock acquire failed (${String(error)}) — repair held this pass`
        );
      }
    }
    if (lockAcquireThrew) {
      result.mirrorRepairSkipped = 'lock-degraded';
    } else if (lockStatus === 'held') {
      result.mirrorRepairSkipped = 'lock-held';
      logger.info(
        '[dashboard-reconcile] Mirror repair skipped this pass: another process holds the fleet lock'
      );
    } else {
      if (lockStatus === 'acquired') mirrorLockHolder = holderJson;
      mirrorArmed = true;
    }
  }

  // Archive-scan heal: one readdir of the archive dir for the whole pass,
  // grouped by owning key (lookback-bounded, forks skipped at indexing).
  // Gated on the store's consultative lock row (#3782, ms#1405 review): the
  // readdir is the expensive step — thousands of GDrive files, >120 s in the
  // 07/10 episode — and 13-15 dual-write RSM processes per machine would
  // otherwise run it in parallel and double-count `archiveHealed` (a per-host
  // counter of matched rows). One holder scans; the rest skip this pass.
  // 'unavailable' (no PG half — Null writer or a test fake without the method)
  // keeps the single-host behaviour: there is nothing to contend with.
  let archiveIndex = new Map<string, string[]>();
  let archiveScanLockHolder: string | null = null;
  if (!isArchiveScanEnabled()) {
    result.archiveScanSkipped = 'disabled';
  } else {
    // #4596 — same identity as the mirror-repair holder above.
    const holderJson = JSON.stringify({
      machine: reconcileLockMachineId(),
      pid: process.pid,
      at: new Date().toISOString(),
    });
    let lockStatus: RooSyncLockAcquireStatus = 'unavailable';
    if (typeof writer.tryAcquireRooSyncDashboardLock === 'function') {
      try {
        lockStatus = await writer.tryAcquireRooSyncDashboardLock(
          ARCHIVE_SCAN_LOCK_KEY,
          holderJson,
          ARCHIVE_SCAN_LOCK_TTL_MS
        );
      } catch (error) {
        // A lock failure must not lose the heal: degrade to the unlocked
        // behaviour and say so, rather than skip silently.
        logger.warn(
          `[dashboard-reconcile] Archive-scan lock acquire failed (${String(error)}) — scanning without the fleet lock`
        );
      }
    }
    if (lockStatus === 'held') {
      result.archiveScanSkipped = 'lock-held';
      logger.info(
        '[dashboard-reconcile] Archive-scan skipped this pass: another process holds the fleet lock'
      );
    } else {
      if (lockStatus === 'acquired') archiveScanLockHolder = holderJson;
      archiveIndex = await indexArchiveFiles(options.dashboardsDir, archiveScanDays(), () => {
        result.archiveFilesUnmatched++;
      });
    }
  }

  // #4131 G-DASH — keys whose file exists but did NOT parse this pass (0
  // bytes, corrupt frontmatter). The materialization pass below must treat
  // them as fileless: an unreadable file is dead weight on disk, not a live
  // export, and by blocking its key's name it used to block its own repair
  // forever (measured: `machine-myia-web1.md`, 0 bytes, 06/11).
  const corruptFileKeys = new Set<string>();

  for (const file of keyed) {
    // #4596 — a DriveFS conflict copy is a stale COPY of an export, never a
    // source. Parsing it used to backfill-insert its rows under the fork key,
    // which is exactly what kept twin keys alive in PG (measured:
    // `workspace-vllm (1)` — a live PG key whose fork file was long gone).
    // Skip ALL per-file PG work for forks — insert, mirror repair, archive
    // heal, archival — and report the file instead. The mirror-repair and
    // archival fork guards below stay as defense in depth; the materialization
    // pass still counts fork files as present BY NAME (its `fileKeys` derives
    // from `keyed`, untouched here), so this skip never becomes a rewrite of
    // a fork file from PG. No PG row is deleted: existing twin keys remain
    // the merge remedy's domain (#3782).
    if (isGdriveConflictCopyFile(file)) {
      result.forkFiles.push(file);
      continue;
    }
    const key = file.replace(/\.md$/, '');
    try {
      let content = await readFile(join(options.dashboardsDir, file), 'utf-8');
      content = content.replace(/\r\n/g, '\n'); // same normalization as the tool read path
      if (content.charCodeAt(0) === 0xfeff) content = content.slice(1); // strip UTF-8 BOM
      const persisted = extractPersistedMessageIds(content);
      const dashboard = parseDashboardMarkdown(content, key);
      result.parsedKeys++;
      result.persistedIds += persisted.size;
      // max(0, …): an orphan [msg:] line (id with no matching parsed message)
      // must not drive the count negative.
      result.idlessSkipped += Math.max(0, dashboard.intercom.messages.length - persisted.size);

      // Fingerprintable messages only — id-less ones are skipped by design.
      const messages = dashboard.intercom.messages.filter((m) => persisted.has(m.id));

      // Active PG journal for the key. Also fetched when the mirror repair is
      // armed and the file has NO fingerprinted message at all: an EMPTY mirror
      // is the worst lag, not a reason to skip (measured 28/10 on
      // `machine-myia-po-2025` — 0 ids on disk, 22 rows in PG).
      let existing: Awaited<ReturnType<IUnifiedStoreReader['getRooSyncDashboard']>> = null;
      if (messages.length > 0 || mirrorArmed) {
        try {
          existing = await reader.getRooSyncDashboard(key);
        } catch (error) {
          // Cannot list this key → do not blind-import it. Next pass retries.
          result.errors++;
          result.failures.push(`${file}: PG read failed — ${String(error)}`);
          continue;
        }
      }

      // ─── Mirror repair (PG → file, #4131 demande 2) ──────────────────────
      // PG is the truth on this seat, so a file behind it is a stale BACKUP.
      // The comparison is on message timestamps, and only the "file is behind"
      // direction is written: a file AHEAD of PG holds content no other surface
      // has yet, and that direction belongs to the insert pass below.
      //
      // Disjoint from the archival pass by construction: repair needs
      // `pgMax > fileMax` (or a file with no timestamp at all), and those are
      // exactly the keys the archival pass classifies `staleFileKeys` and never
      // archives — so a repaired key can never lose a row in the same pass.
      if (mirrorArmed && existing) {
        result.mirrorChecked++;
        const pgMaxMs = maxTimestampMs(existing.messages.map((m) => m.created_at));
        const fileMaxMs = maxTimestampMs(dashboard.intercom.messages.map((m) => m.timestamp));
        const fileAhead = pgMaxMs !== null && fileMaxMs !== null && fileMaxMs > pgMaxMs;
        const behind = pgMaxMs !== null && (fileMaxMs === null || pgMaxMs > fileMaxMs);
        if (fileAhead) {
          result.mirrorAheadKeys.push(file);
        } else if (behind && !isGdriveConflictCopyFile(file)) {
          // #4131 review (blocker): id-less blocks (watchdog `### [ts]
          // machine|workspace` lines) never enter PG — the `persisted.has(m.id)`
          // filter below skips them BY DESIGN, so the PG view does not contain
          // them. A wholesale rewrite from PG would erase them from their only
          // surface. HOLD the key; the next append with an id (or a merge by
          // fingerprint, not attempted here) is what can carry them forward.
          const idlessInFile = dashboard.intercom.messages.length - persisted.size;
          if (idlessInFile > 0) {
            result.mirrorIdlessHeldKeys++;
            logger.warn(
              `[dashboard-reconcile] Mirror repair held for ${file}: ${idlessInFile} id-less ` +
                `message(s) exist only in the file — rewriting from PG would erase them`
            );
          } else if (
            result.mirrorRepaired + result.mirrorRepairFailed +
            result.mirrorRebuiltFromCorrupt >= mirrorRepairMaxPerPass()
          ) {
            result.mirrorRepairDeferred++;
          } else {
            try {
              await options.writeMirror!(
                key,
                mapRowsToDashboard(existing.dashboard, existing.messages)
              );
              result.mirrorRepaired++;
            } catch (error) {
              result.mirrorRepairFailed++;
              result.failures.push(`${file}: mirror repair failed — ${String(error)}`);
            }
          }
        }
      }

      if (messages.length === 0) continue;

      const pgIds = new Set(
        (existing?.messages ?? []).map((m) => m.message_id).filter((id): id is string => !!id)
      );

      const gap = messages.filter((m) => !pgIds.has(m.id));
      if (gap.length > 0) {
        result.keysWithGap++;
        result.gapMessages += gap.length;
        result.alreadyPresent += messages.length - gap.length;

        // Full dashboard row (correct content/status_json) + journal rows for
        // the gap only. backfill:true = INSERT DO NOTHING everywhere — never
        // overwrites fresher PG content, never archives, converges on races.
        const full = mapDashboardToRows(dashboard);
        const filtered = mapDashboardToRows({
          ...dashboard,
          intercom: { ...dashboard.intercom, messages: gap },
        });
        try {
          await writer.syncRooSyncDashboard(full.row, filtered.messages, { backfill: true });
        } catch (error) {
          result.errors++;
          result.failures.push(`${file}: PG insert failed — ${String(error)}`);
          // PG write path just failed — its state is uncertain, archival
          // would compound the error. Next pass retries both.
          continue;
        }

        // Honest count: withRetry swallows insert failures, so attempts are
        // not persists. One re-read per healed key makes `reconciled` verifiable
        // (same contract as the channel reconcile's post-insert listing).
        try {
          const after = await reader.getRooSyncDashboard(key);
          const afterIds = new Set(
            (after?.messages ?? []).map((m) => m.message_id).filter((id): id is string => !!id)
          );
          result.reconciled += gap.filter((m) => afterIds.has(m.id)).length;
        } catch {
          result.reconciled += gap.length; // post-read failed — report attempted count
        }
      }

      // ─── Archive-scan heal (condensed-before-mirrored, #3151 Phase C
      // residual — see the helpers' block doc). Source = this key's recent
      // condensation archives; target = ids the WHOLE journal (active ∪
      // archived) lacks. Insert is backfill (DO NOTHING converges on races
      // with a live dual-write), then the rows are stamped archived — where
      // condensation would have put them. A stamp failure self-heals: the
      // next pass's archival pass sees the row alive-but-absent and archives
      // it under its own 24 h min-age guard.
      const keyArchives = archiveIndex.get(key);
      if (keyArchives !== undefined && keyArchives.length > 0) {
        let archivedIds: Set<string> | null = null;
        try {
          archivedIds = await fetchArchivedIds(key);
        } catch {
          archivedIds = null;
        }
        // null = fetch failed/timed out (logged upstream) → the journal is
        // incomplete → fail-closed: no heal for this key this pass. Unlike the
        // merge-tombstone union (fail-open there, where a missing set only
        // risks keeping a row alive), an unfiltered stamp here would re-archive
        // previously-healed rows and inflate archiveHealed every pass.
        if (archivedIds !== null) {
          // Canon wins: an id present in the live file (e.g. restored by a
          // fork merge after condensation) is never archived by this pass —
          // the file-pass above just re-activated it in PG.
          const knownIds = new Set<string>([...persisted, ...pgIds, ...archivedIds]);
          const unmirrored = new Map<string, IntercomMessage>();
          for (const arch of keyArchives) {
            try {
              const raw = await readFile(
                join(options.dashboardsDir, 'archive', arch),
                'utf-8'
              );
              result.archiveFilesScanned++;
              const parsed = parseArchiveIdBearingMessages(raw);
              result.archiveIdsSeen += parsed.messages.length;
              result.archiveIdlessSkipped += parsed.idless;
              for (const m of parsed.messages) {
                if (knownIds.has(m.id) || unmirrored.has(m.id)) continue;
                unmirrored.set(m.id, {
                  id: m.id,
                  timestamp: m.timestamp,
                  author: { machineId: m.machineId, workspace: m.workspace },
                  content: m.content,
                  // #4643 — les tags parsés de la ligne [tags:] survivent à
                  // la guérison : une déclaration archivée puis guérie
                  // garde son tag dans la ligne PG.
                  ...(m.tags.length > 0 ? { tags: m.tags } : {}),
                });
              }
            } catch (error) {
              result.errors++;
              result.failures.push(`${arch}: archive-scan read failed — ${String(error)}`);
            }
          }
          if (unmirrored.size > 0) {
            const rows = mapDashboardToRows({
              ...dashboard,
              intercom: { ...dashboard.intercom, messages: [...unmirrored.values()] },
            });
            try {
              await writer.syncRooSyncDashboard(
                mapDashboardToRows(dashboard).row,
                rows.messages,
                { backfill: true }
              );
              const stamped = await writer.archiveRooSyncDashboardMessages(
                key,
                [...unmirrored.keys()]
              );
              result.archiveHealed += stamped;
            } catch (error) {
              result.errors++;
              result.failures.push(`${key}: archive-scan heal failed — ${String(error)}`);
            }
          }
        }
      }

      // ─── Archival pass (#3151-D gate — guards documented in the module
      // header). Runs on the PRE-insert snapshot: only rows PG already
      // held, whose message a fresh file read no longer shows, under the
      // per-key freshness/fork gates. Stale and fork keys are reported,
      // never touched — their remedy is roosync_dashboard merge.
      if (isArchivePassEnabled() && existing) {
        if (isGdriveConflictCopyFile(file)) {
          result.forkFiles.push(file);
        } else {
          const fileMaxMs = maxTimestampMs(dashboard.intercom.messages.map((m) => m.timestamp));
          const pgMaxMs = maxTimestampMs(existing.messages.map((m) => m.created_at));
          const candidates = existing.messages.filter(
            (m) => m.message_id !== null && !persisted.has(m.message_id)
          );
          if (candidates.length === 0) {
            // nothing alive-but-absent — healthy key, no classification
          } else if (fileMaxMs === null || pgMaxMs === null || pgMaxMs > fileMaxMs) {
            result.staleFileKeys.push(file);
          } else {
            const cutoff = Date.now() - archiveMinAgeHours() * 3600_000;
            const toArchive = candidates.filter((m) => {
              const ts = Date.parse(m.created_at);
              return Number.isFinite(ts) && ts < cutoff;
            });
            result.archiveTooYoung += candidates.length - toArchive.length;
            if (toArchive.length > 0) {
              try {
                const n = await writer.archiveRooSyncDashboardMessages(
                  key,
                  toArchive.map((m) => m.message_id as string)
                );
                result.archivedRows += n;
              } catch (error) {
                result.errors++;
                result.failures.push(`${file}: PG archive failed — ${String(error)}`);
              }
            }
          }
        }
      }
    } catch (error) {
      // #4131 G-DASH — an existing-but-unreadable file (0 bytes, corrupt
      // frontmatter, transient DriveFS miss on the read) used to be a
      // permanent blind spot: this pass only counted an error, and the
      // materialization pass below excludes keys BY NAME (`fileKeys` is built
      // from the directory listing alone), so the corrupt file blocked its own
      // export forever. Treated as ABSENT now: with the mirror armed, PG
      // holding a readable journal rebuilds the file under the shared write
      // budget; PG holding nothing readable leaves the file INTACT — never an
      // overwrite with empty. Without the mirror (file is the truth on this
      // seat), the legacy fail-closed error stands.
      // Review ms#1682 — retry once before declaring the file corrupt: a
      // HEALTHY file whose single read failed (transient DriveFS miss) can be
      // ahead of PG, and rebuilding it from PG would silently drop that ahead
      // content. If the second read parses, the failure was transient: leave
      // the file alone — not in corruptFileKeys, skipped this pass, processed
      // normally by the next reconcile pass.
      try {
        let retryContent = await readFile(
          join(options.dashboardsDir, file),
          'utf-8'
        );
        // Same normalization as the main read path (CRLF→LF + BOM strip,
        // l.759-760): a healthy CRLF/BOM file recovered on retry must not
        // fail the raw parse and be misclassified as corrupt (#4131
        // follow-up — that misclassification would rebuild it from PG and
        // silently drop its ahead-of-PG content).
        retryContent = retryContent.replace(/\r\n/g, '\n');
        if (retryContent.charCodeAt(0) === 0xfeff) {
          retryContent = retryContent.slice(1);
        }
        parseDashboardMarkdown(retryContent, key);
        logger.warn(
          `[dashboard-reconcile] Transient read failure on ${file}, recovered on retry — left for the next pass`
        );
        continue;
      } catch {
        // Two consecutive failures: genuinely unreadable, corrupt-file path.
      }
      corruptFileKeys.add(key);
      if (mirrorArmed) {
        if (
          result.mirrorRepaired + result.mirrorRepairFailed +
          result.mirrorRebuiltFromCorrupt >= mirrorRepairMaxPerPass()
        ) {
          result.mirrorRepairDeferred++;
          result.failures.push(
            `${file}: unreadable, rebuild deferred by the write budget — ${String(error)}`
          );
        } else {
          try {
            const existing = await reader.getRooSyncDashboard(key);
            if (!existing) {
              // No readable journal to rebuild from: an empty PG half must not
              // produce an empty file half. The 0-byte file stays as-is.
              result.mirrorRepairFailed++;
              result.failures.push(
                `${file}: unreadable with no PG journal to rebuild from — ${String(error)}`
              );
            } else {
              await options.writeMirror!(
                key,
                mapRowsToDashboard(existing.dashboard, existing.messages)
              );
              result.mirrorRebuiltFromCorrupt++;
              // The file half is valid again: the materialization pass must
              // see this key as present, not re-write it (double write, one
              // budget slot wasted).
              corruptFileKeys.delete(key);
              logger.info(
                `[dashboard-reconcile] Rebuilt unreadable ${file} from PG ` +
                  `(${existing.messages.length} message(s))`
              );
            }
          } catch (rebuildError) {
            result.mirrorRepairFailed++;
            result.failures.push(
              `${file}: unreadable, rebuild from PG failed — ${String(rebuildError)} ` +
                `(original parse error: ${String(error)})`
            );
          }
        }
      } else {
        result.errors++;
        result.failures.push(`${file}: ${String(error)}`);
      }
    }
  }

  // ─── Materialization pass (PG → file for keys with NO file, #4131 G-DASH
  // suite de ms#1664) ───────────────────────────────────────────────────────
  // The repair above only rewrites files that EXIST: a key born after the
  // cutover (mirror off per append — the file was never created) has nothing
  // to compare and would NEVER get a G: export. Same arming as the repair
  // (PG-primary seat + fleet lock + writer, all in `mirrorArmed`), and the
  // SAME write budget: materializing IS a mirror write, it competes with the
  // repairs for the per-pass cap.
  if (mirrorArmed) {
    let pgKeys: string[] | null = null;
    try {
      pgKeys = (await reader.listRooSyncDashboardKeys()).filter(isValidDashboardKeyShape);
    } catch (error) {
      // Unreachable list → pass skipped with the reason in the operator list:
      // no export is better than a blind one.
      result.failures.push(`pg-key-list: materialization skipped — ${String(error)}`);
      pgKeys = null;
    }
    if (pgKeys !== null) {
      let retired: Set<string> | null;
      try {
        retired = await listRetiredDashboardKeys();
      } catch {
        // Retirement is a VISIBILITY mark: unreadable locally → write nothing
        // rather than exhume a merged-away key as a raw file.
        retired = null;
      }
      if (retired !== null) {
        // Fork-derived keys count as present: `keyed` includes conflict
        // copies, so a canonical key that only exists as forks on disk IS
        // materialized (its forks stay the merge remedy's domain, but the
        // canonical export itself is this pass's job).
        const fileKeys = new Set(keyed.map((f) => f.replace(/\.md$/, '')));
        for (const key of pgKeys) {
          // #4131 G-DASH — a key whose file exists but did not parse is NOT a
          // present export (`corruptFileKeys`, filled by the file pass; keys
          // rebuilt above left it, their file is valid again). Excluding by
          // name alone is what made a 0-byte file block its own repair.
          if (fileKeys.has(key) && !corruptFileKeys.has(key)) continue;
          if (retired.has(key)) continue;
          if (
            result.mirrorRepaired + result.mirrorRepairFailed +
            result.mirrorRebuiltFromCorrupt +
            result.mirrorMaterialized + result.mirrorMaterializeFailed >=
            mirrorRepairMaxPerPass()
          ) {
            result.mirrorMaterializeDeferred++;
            continue;
          }
          try {
            const existing = await reader.getRooSyncDashboard(key);
            // Listed but unreadable journal → nothing to export yet; the next
            // pass retries (same tolerance as the repair's read).
            if (!existing) continue;
            await options.writeMirror!(key, mapRowsToDashboard(existing.dashboard, existing.messages));
            result.mirrorMaterialized++;
          } catch (error) {
            result.mirrorMaterializeFailed++;
            result.failures.push(`${key}: mirror materialize failed — ${String(error)}`);
          }
        }
      }
    }
  }

  result.durationMs = Date.now() - startedAt;

  // #4131 demande 2 — report the mirror's health, not just when it was healed.
  // A key whose file is AHEAD of PG is the transition state the insert pass
  // owns; a key DEFERRED by the per-pass write budget is work the next pass
  // picks up. Both were silent before, which is how a mirror can rot for days
  // while every pass still reports "ok".
  if (
    result.mirrorRepaired > 0 ||
    result.mirrorRepairFailed > 0 ||
    result.mirrorRepairDeferred > 0 ||
    result.mirrorRebuiltFromCorrupt > 0 ||
    result.mirrorIdlessHeldKeys > 0
  ) {
    logger.info(
      `[dashboard-reconcile] Mirror repaired from PG on ${result.mirrorRepaired}/${result.mirrorChecked} key(s) ` +
        `(${result.mirrorRepairDeferred} deferred by the per-pass budget, ${result.mirrorRepairFailed} failed, ` +
        `${result.mirrorRebuiltFromCorrupt} rebuilt from unreadable files, ` +
        `${result.mirrorIdlessHeldKeys} held for id-less file-only messages)`
    );
  }
  if (
    result.mirrorMaterialized > 0 ||
    result.mirrorMaterializeDeferred > 0 ||
    result.mirrorMaterializeFailed > 0
  ) {
    logger.info(
      `[dashboard-reconcile] Materialized ${result.mirrorMaterialized} PG-only key(s) to G: ` +
        `(${result.mirrorMaterializeDeferred} deferred by the shared write budget, ` +
        `${result.mirrorMaterializeFailed} failed)`
    );
  }
  if (result.mirrorAheadKeys.length > 0) {
    logger.warn(
      `[dashboard-reconcile] ${result.mirrorAheadKeys.length} file(s) AHEAD of PG — left untouched, ` +
        `the insert pass owns that direction: ${result.mirrorAheadKeys.slice(0, 5).join(', ')}`
    );
  }

  // #4131 — the failure REASONS, not just their count. `2 error(s)` on a live
  // pass is undiagnosable: the operator got a number for a day while 11
  // messages sat unreconciled (measured ai-01 28/10). Bounded and deduped per
  // process for the same reason as the source-unreadable WARN — 13-15 RSM hosts
  // per machine would otherwise print the same list every 6 h.
  if (result.failures.length > 0) {
    const SHOWN = 10;
    const detail =
      result.failures.slice(0, SHOWN).join(' | ') +
      (result.failures.length > SHOWN ? ` | (+${result.failures.length - SHOWN} more)` : '');
    if (lastFailureDetailLogged !== detail) {
      lastFailureDetailLogged = detail;
      logger.warn(`[dashboard-reconcile] ${result.failures.length} error(s) this pass: ${detail}`);
    }
  } else {
    lastFailureDetailLogged = null;
  }

  if (result.keysWithGap > 0) {
    logger.info(
      `[dashboard-reconcile] Reconciled ${result.reconciled}/${result.gapMessages} message(s) ` +
        `across ${result.keysWithGap} key(s) (${result.idlessSkipped} id-less skipped, ` +
        `${result.errors} error(s))`
    );
  }
  if (result.archivedRows > 0 || result.archiveTooYoung > 0) {
    logger.info(
      `[dashboard-reconcile] Archived ${result.archivedRows} condensed row(s) in PG ` +
        `(${result.archiveTooYoung} too young deferred, ` +
        `${result.staleFileKeys.length} stale-file key(s) + ${result.forkFiles.length} fork file(s) untouched)`
    );
  }
  if (result.archiveHealed > 0) {
    logger.warn(
      `[dashboard-reconcile] Archive-scan healed ${result.archiveHealed} condensed-before-mirrored ` +
        `row(s) into PG history (${result.archiveIdsSeen} id(s) seen across ` +
        `${result.archiveFilesScanned} archive file(s), ${result.archiveIdlessSkipped} id-less skipped — ` +
        `pre-fix archives)`
    );
  }
  // The unmatched counter is what surfaced the `-fallback.md` gap (ms#1405
  // review): report it whenever the scan ran, not only when it healed — a
  // name this pass cannot parse is history it cannot recover.
  if (result.archiveFilesUnmatched > 0 && result.archiveScanSkipped === undefined) {
    logger.warn(
      `[dashboard-reconcile] Archive-scan: ${result.archiveFilesUnmatched} archive file(s) matched no known ` +
        `name shape — their ids are not recoverable (ARCHIVE_FILE_RE, ms#1405 review)`
    );
  }
  // #3482-follow — the fork count above is only emitted when this pass happened
  // to archive a row, so a quiet pass stayed silent about the forks it saw.
  // Fork reporting is a standing fact about the store, not a side note of the
  // archival pass: report it on every pass that found one.
  if (result.forkFiles.length > 0) {
    logger.warn(
      `[dashboard-reconcile] ${result.forkFiles.length} fork file(s) seen, left untouched (#3482) — ` +
        `merge remedy; the enumeration-side signal is on action:"list"`
    );
  }
  if (archiveScanLockHolder !== null) {
    try {
      await writer.releaseRooSyncDashboardLock?.(ARCHIVE_SCAN_LOCK_KEY, archiveScanLockHolder);
    } catch (error) {
      // TTL backstop: a row left behind is stolen by the next pass once it
      // ages past ARCHIVE_SCAN_LOCK_TTL_MS, so a failed release cannot wedge
      // the heal — it only delays the next holder.
      logger.warn(
        `[dashboard-reconcile] Archive-scan lock release failed (${String(error)}) — the TTL will reap it`
      );
    }
  }
  if (mirrorLockHolder !== null) {
    try {
      await writer.releaseRooSyncDashboardLock?.(MIRROR_REPAIR_LOCK_KEY, mirrorLockHolder);
    } catch (error) {
      // Same TTL backstop as the archive-scan lock.
      logger.warn(
        `[dashboard-reconcile] Mirror-repair lock release failed (${String(error)}) — the TTL will reap it`
      );
    }
  }
  // #4850 — stamp the window BEFORE the lock goes: a tick landing in between
  // must find one of the two rows, never a free machine.
  //
  // ms#1926 review — only a pass that left NOTHING to redo may stamp. Per-file
  // errors and failed mirror writes are counted, never thrown, and the reader's
  // own words on the PG-read branch are "Next pass retries": with a stamp that
  // retry lands one window later, on work already known to be undone. The two
  // `Deferred` counters are deliberately NOT part of the test: they are the
  // per-pass budget doing its job, and a seat whose backlog outlives one pass
  // would otherwise never pace — the cadence would switch itself off exactly
  // where passes are heaviest.
  const leftNothingToRedo =
    result.errors === 0 &&
    result.failures.length === 0 &&
    result.mirrorRepairFailed === 0 &&
    result.mirrorMaterializeFailed === 0;
  if (cadenceStampTtlMs > 0 && tryAcquireStamp) {
    if (!leftNothingToRedo) {
      logger.info(
        `[dashboard-reconcile] Main pass left work to redo (${result.errors} error(s), ` +
          `${result.failures.length} file failure(s), ${result.mirrorRepairFailed} mirror repair(s) and ` +
          `${result.mirrorMaterializeFailed} materialization(s) failed) — no cadence stamp, the next tick ` +
          `re-runs (#4850, ms#1926 review)`
      );
    } else {
      try {
        // 'held' = another pass of this machine stamped while this one ran (the
        // lock's 30 min TTL was stolen under a long pass): the window is marked
        // either way, nothing to redo.
        await tryAcquireStamp(
          mainPassCadenceKey(),
          JSON.stringify({
            machine: reconcileMachineId(),
            pid: process.pid,
            at: new Date().toISOString(),
          }),
          cadenceStampTtlMs
        );
      } catch (error) {
        logger.warn(
          `[dashboard-reconcile] Main-pass cadence stamp failed (${String(error)}) — the next tick will run again`
        );
      }
    }
  }
  await releaseMainPassLock();
  return result;
}

// ─── Daemon (module-level singleton, same shape as MessageManager's channel
// daemon — dashboards have no manager class to host it, and the timer must
// not extend the MCP tool surface) ─────────────────────────────────────────

let dashboardReconcileTimer: ReturnType<typeof setInterval> | null = null;
let dashboardReconcileFirstRun: ReturnType<typeof setTimeout> | null = null;
let dashboardReconcileLastRun: {
  at: string;
  result?: DashboardReconcileResult;
  error?: string;
} | null = null;

/**
 * Start the periodic reconcile. Idempotent start (duplicate start logs and
 * ignores). Concurrency-safe across machines: inserts are DO NOTHING.
 */
export function startDashboardReconcileDaemon(opts: {
  dashboardsDir: string;
  intervalHours?: number;
  /**
   * #4131 demande 2 — mirror-repair seam, supplied by DashboardMirrorService.
   * Absent = repair reported as `no-writer`.
   */
  writeMirror?: (key: string, dashboard: Dashboard) => Promise<void>;
}): void {
  if (dashboardReconcileTimer !== null) {
    logger.warn('[dashboard-reconcile] daemon already running, ignoring duplicate start');
    return;
  }
  const intervalHours = opts.intervalHours ?? 6;
  const runOnce = async () => {
    const at = new Date().toISOString();
    try {
      const result = await reconcileDashboardsFromGDrive({
        dashboardsDir: opts.dashboardsDir,
        writeMirror: opts.writeMirror,
        // #4850 — the daemon's interval IS the per-machine window: every host
        // ticks on its own phase, the stamp is what paces the machine.
        mainPassCadenceMs: intervalHours * 3600_000,
      });
      dashboardReconcileLastRun = { at, result };
    } catch (error) {
      dashboardReconcileLastRun = {
        at,
        error: error instanceof Error ? error.message : String(error),
      };
      logger.error('[dashboard-reconcile] run failed', error as Record<string, unknown>);
    }
  };
  // Initial run after 90s — staggered vs the channel daemon's 60s first pass.
  dashboardReconcileFirstRun = setTimeout(() => { void runOnce(); }, 90_000);
  dashboardReconcileTimer = setInterval(() => { void runOnce(); }, intervalHours * 3600 * 1000);
  logger.info(
    `[dashboard-reconcile] daemon started (interval=${intervalHours}h, dir=${opts.dashboardsDir})`
  );
}

export function stopDashboardReconcileDaemon(): void {
  if (dashboardReconcileTimer !== null) {
    if (dashboardReconcileFirstRun !== null) clearTimeout(dashboardReconcileFirstRun);
    dashboardReconcileFirstRun = null;
    clearInterval(dashboardReconcileTimer);
    dashboardReconcileTimer = null;
    logger.info('[dashboard-reconcile] daemon stopped');
  }
}

/**
 * Observability — same contract as getChannelReconcileStatus(): lastRun
 * survives a stop so `running: false` + a last run reads as "was started,
 * then stopped", not "never ran".
 */
export function getDashboardReconcileStatus(): {
  running: boolean;
  lastRun: { at: string; result?: DashboardReconcileResult; error?: string } | null;
} {
  return {
    running: dashboardReconcileTimer !== null,
    lastRun: dashboardReconcileLastRun,
  };
}
