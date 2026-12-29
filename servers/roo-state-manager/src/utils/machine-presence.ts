/**
 * Machine presence — the latest dashboard append per machine, PostgreSQL
 * first, the GDrive mirror as the fallback.
 *
 * #2431 (jsboige-mcp-servers). Presence used to be derived from the
 * OBSERVER's GDrive mirror alone (get-status.ts, inventory.ts). Dashboards
 * are canonical in PG (#4131), and a seat whose mirror write is disabled
 * (kill-switch ROOSYNC_DASHBOARD_MIRROR_REPAIR=0, roo-extensions#4596)
 * appends to PG only (`gdriveSkipped: append-mirror-off`): every other seat
 * classified it UNKNOWN while it was alive and posting.
 *
 * Decision of 25/12 (issue comment 8064488211) — "presence is read from
 * PostgreSQL, the mirror becomes the fallback":
 *
 *   - source `'pg'`     : the PG journal answered — ONE aggregate query over
 *                         every dashboard (no per-dashboard read). The mirror
 *                         is consulted only for the registry machines the
 *                         journal holds no row for, and each such machine is
 *                         listed in `fromMirror`: a mirror value never looks
 *                         like a PG value.
 *   - source `'mirror'` : PG has no story on this seat (read gate off, PG
 *                         unreachable or too slow) — the mirror answers for
 *                         the whole registry, as before this module.
 *
 * A machine absent from BOTH surfaces is absent from `activity` — the
 * caller's `null` / UNKNOWN of #3160 (absence of signal, never a confirmed
 * outage) stays exactly what it was.
 *
 * The mirror content is loaded lazily: a call served by PG for the whole
 * registry never opens a dashboard file.
 *
 * @module utils/machine-presence
 */

import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { createLogger } from '@vibesync/core/utils/logger';
import {
  extractMachineActivity,
  lookupMachineActivityInArchives,
  machineBaseId,
} from './dashboard-activity.js';
import { readDashboardMachineLastSeenFromPg } from '../services/unified-store/roosync-dashboard-store.js';

const logger = createLogger('MachinePresence');

export type MachinePresenceSource = 'pg' | 'mirror';

export interface MachinePresence {
  /** lowercase bare machine id → most recent dashboard append (ISO). */
  activity: Map<string, string>;
  /** Which surface answered — named in the tool result, never implied. */
  source: MachinePresenceSource;
  /**
   * Registry machines (registry spelling) whose value came from the mirror
   * although PG answered: the journal holds no row of theirs.
   */
  fromMirror: string[];
}

export interface ResolveMachinePresenceOptions {
  /** Machine ids of the registry (`myia-` only — the caller filters). */
  registryMachineIds: string[];
  /** The `dashboards/` directory of this observer's mirror (`archive/` lives inside). */
  dashboardsDir: string;
  /** Mirror contents to parse; defaults to reading every `*.md` of `dashboardsDir`. */
  loadMirrorContents?: () => string[];
}

/**
 * Every dashboard file of the mirror (`*.md`, not `.tmp`), unreadable ones
 * skipped. Same selection the two call sites read before #2431.
 */
export function readMirrorDashboardContents(dashboardsDir: string): string[] {
  const contents: string[] = [];
  let files: string[];
  try {
    files = readdirSync(dashboardsDir);
  } catch {
    return contents;
  }
  for (const file of files) {
    if (!file.endsWith('.md') || file.endsWith('.tmp')) continue;
    try {
      contents.push(readFileSync(join(dashboardsDir, file), 'utf-8'));
    } catch {
      logger.debug(`Dashboard ${file} unreadable — skipped`);
    }
  }
  return contents;
}

/**
 * The mirror derivation, unchanged by #2431: live headers of the dashboard
 * files, then the bounded archive walk (#3695, #4344) for the wanted
 * machines, floored by their live timestamp.
 */
function mirrorActivity(
  dashboardsDir: string,
  machineIds: string[],
  loadMirrorContents: () => string[],
): Map<string, string> {
  const activity = extractMachineActivity(loadMirrorContents());

  // #4344: a single stale live line used to freeze lastSeen while the
  // machine kept posting. Archives are consulted for EVERY wanted machine,
  // floored by its live timestamp (nothing older is read); the #3695
  // recovery still covers machines absent from the live files.
  const archiveFloors = new Map<string, string>();
  for (const mid of machineIds) {
    const live = activity.get(mid.toLowerCase());
    if (live) archiveFloors.set(mid.toLowerCase(), live);
  }
  if (machineIds.length > 0) {
    for (const [mid, ts] of lookupMachineActivityInArchives(dashboardsDir, machineIds, archiveFloors)) {
      const existing = activity.get(mid);
      if (!existing || ts > existing) activity.set(mid, ts);
    }
  }
  return activity;
}

/**
 * Resolve machine presence: PostgreSQL first, mirror fallback.
 *
 * Never consults the mirror for a machine the journal has a row for; never
 * throws on the PG side (`readDashboardMachineLastSeenFromPg` answers `null`
 * when PG has no story — the mirror then answers, and says so).
 */
export async function resolveMachinePresence(
  opts: ResolveMachinePresenceOptions
): Promise<MachinePresence> {
  const { registryMachineIds, dashboardsDir } = opts;
  const loadMirrorContents = opts.loadMirrorContents
    ?? (() => readMirrorDashboardContents(dashboardsDir));

  const pg = await readDashboardMachineLastSeenFromPg();
  if (pg === null) {
    return {
      activity: mirrorActivity(dashboardsDir, registryMachineIds, loadMirrorContents),
      source: 'mirror',
      fromMirror: [],
    };
  }

  const activity = new Map<string, string>(pg);
  const missing: string[] = [];
  for (const mid of registryMachineIds) {
    const key = mid.toLowerCase();
    const own = pg.get(key);
    // #4344: a platform-suffixed ghost and its host share ONE presence — the
    // mirror walk folds the ghost's floor into its host's and lets the ghost
    // inherit the host's result. Measured 26/12 on the live journal: the
    // ghost `myia-po-2025-win32-x64` holds its own row (07/09) while its host
    // posted today — the ghost takes the newest of the two.
    const host = machineBaseId(key);
    const hostValue = host !== key ? pg.get(host) : undefined;
    const best = own && hostValue ? (own > hostValue ? own : hostValue) : (own ?? hostValue);
    if (best) {
      activity.set(key, best);
      continue;
    }
    missing.push(mid);
  }

  const fromMirror: string[] = [];
  if (missing.length > 0) {
    const mirror = mirrorActivity(dashboardsDir, missing, loadMirrorContents);
    for (const mid of missing) {
      const ts = mirror.get(mid.toLowerCase());
      if (!ts) continue; // absent from both surfaces — stays absent
      activity.set(mid.toLowerCase(), ts);
      fromMirror.push(mid);
    }
  }
  return { activity, source: 'pg', fromMirror };
}
