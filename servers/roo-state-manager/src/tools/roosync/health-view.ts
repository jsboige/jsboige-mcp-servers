/**
 * Outil MCP : roosync_health_view
 *
 * Vue agrégée de l'état santé du cluster RooSync en un seul appel.
 * Combine inventory, drift config, env vars critiques, et capability checks.
 *
 * #1746-B: Unified config dashboard tool
 *
 * @module tools/roosync/health-view
 */

import { z } from 'zod';
import { getServerCapabilities } from '@vibesync/core/utils/server-capabilities';
import { createLogger } from '@vibesync/core/utils/logger';
import { existsSync, readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { getSharedStatePath } from '../../utils/shared-state-path.js';
import { extractMachineActivity, isRecentlyActive, isStaleMachine, lookupMachineActivityInArchives, renderDashboardActivityMarkdown } from '../../utils/dashboard-activity.js';
import { listRooSyncDashboardKeysFromPg, readDashboardFromPg } from '../../services/unified-store/roosync-dashboard-store.js';
import { getRooSyncService } from '../../services/lazy-roosync.js';
import { getEmbeddingShadowingStatus, type EmbeddingShadowingStatus } from '../../services/embedding-endpoints.js';
import * as os from 'os';
import { getCallerContext } from '../../transport/caller-context.js';
import { effectiveQdrantUrl } from '../../services/qdrant-url.js';
import { knownFleetMachines } from '../../utils/fleet-machines.js';

const logger = createLogger('HealthView');

const CRITICAL_ENV_VARS = [
  { name: 'EMBEDDING_MODEL', severity: 'warning' as const },
  { name: 'EMBEDDING_DIMENSIONS', severity: 'warning' as const },
  { name: 'EMBEDDING_API_BASE_URL', severity: 'warning' as const },
  { name: 'EMBEDDING_API_KEY', severity: 'warning' as const },
  { name: 'QDRANT_URL', severity: 'critical' as const },
  { name: 'QDRANT_API_KEY', severity: 'critical' as const },
];

export const HealthViewArgsSchema = z.object({
  machineId: z.string().optional()
    .describe('Machine locale (défaut) ou distante pour le drift check'),
  driftTarget: z.string().optional()
    .describe('Cible explicite du drift (machine comparée). Défaut (#1161): première machine du registre ≠ source — un diff pair-à-pair, PAS une baseline flotte'),
  includeEnvCheck: z.boolean().optional()
    .describe('Inclure la vérification des env vars critiques (défaut: true)'),
  format: z.enum(['json', 'markdown']).optional()
    .describe('Format de sortie (défaut: json)'),
});

export type HealthViewArgs = z.infer<typeof HealthViewArgsSchema>;

interface DriftItem {
  category: string;
  severity: string;
  path: string;
  description: string;
  action?: string;
}

export interface HealthViewResult {
  status: 'HEALTHY' | 'WARNING' | 'CRITICAL';
  score: number;
  timestamp: string;
  localMachine: string;
  systemHealth: {
    machinesOnline: number;
    machinesUnknown: number;
    /** #4344 residual: concluded absent >7d (STALE_MACHINE_MS) — parked. */
    machinesStale: number;
    staleMachines: string[];
    /**
     * jsboige-mcp-servers#2478: author names seen on the dashboards that are
     * neither in the registry nor in the fleet — old session stamps, not
     * machines. Set aside (no count, no STALE: flag) and named here; the same
     * list get-status answers, so both tools tell the same story (#2546).
     * Absent when empty.
     */
    offFleetMachines?: Array<{ id: string; lastSeen: string }>;
    machinesTotal: number;
    flags: string[];
    /**
     * #3160: last dashboard append seen per machine, from this observer's GDrive
     * mirror. `null` = in registry but never seen here — distinguishes a stale
     * observer mirror (SUPPOSÉ) from a real outage when reading UNKNOWN/STALE flags.
     */
    lastSeenByMachine: Record<string, string | null>;
  };
  capabilities: {
    sharedPath: boolean;
    qdrant: boolean;
    embeddings: boolean;
    /**
     * #2547: Distinguish "configured" (env vars present) from "reachable" (live probe).
     * `embeddings` above checks env-var presence only; this field reflects actual backend health.
     */
    embeddingsReachable?: boolean;
    /**
     * #1518: Cause-resolving embedding probe result, mirroring `qdrantProbe` (#2977).
     * `embeddingsProbe.kind` names why the probe failed — a TIMEOUT (hung socket,
     * bounded since #1518) is not an HTTP failure. `embeddingsReachable` above is
     * retained for consumers that only read the bool.
     */
    embeddingsProbe?: EmbeddingProbeResult;
    /**
     * #4352 (deadep): the configured embedding endpoint differs from the `.env`
     * canonical (host-set value shadowing the file). Present only when shadowed —
     * the failover layer arms the `.env` canonical as last resort; this field is
     * what makes the gap visible from the health check.
     */
    embeddingsShadowed?: EmbeddingShadowingStatus;
    /**
     * #2628: Same distinction for Qdrant. `qdrant` above checks env-var presence only;
     * this field reflects an actual bounded authenticated GET /collections round-trip.
     * Without it, a live 503/timeout was masked as "Qdrant: OK" (regression of #2547).
     */
    qdrantReachable?: boolean;
    /**
     * #2977: Cause-resolving Qdrant probe result. Preferred over `qdrantReachable`
     * (which only carries the bool) — `qdrantProbe.kind` names why a probe failed so the
     * rendering distinguishes a 401 (key problem) from a real outage. `qdrantReachable`
     * above is retained for backward compatibility with consumers that only read the bool.
     */
    qdrantProbe?: QdrantProbeResult;
  };
  drift: {
    checked: boolean;
    /**
     * #1161: the machine whose config the diff measures (the diff SUBJECT).
     * Exposed so the reader can tell WHICH machine the verdict describes.
     */
    driftSource: string;
    /**
     * #1161: renamed from `baselineSource` — the comparison was never against
     * a fleet baseline, it is a peer-to-peer diff with one other machine.
     * `driftTargetSelection` tells whether the target was given or guessed.
     */
    driftTarget: string;
    driftTargetSelection: 'explicit' | 'registry-default';
    critical: number;
    important: number;
    warning: number;
    info: number;
    items: DriftItem[];
  };
  envCheck: {
    checked: boolean;
    missing: Array<{ name: string; severity: string }>;
    present: string[];
  };
  recommendations: string[];
}

function isKnownMachine(machineId: string): boolean {
  return machineId.toLowerCase().startsWith('myia-');
}

/**
 * #4149 F2 : sur le transport HTTP (daemon), l'identité machine vient de la
 * REQUÊTE courante (en-tête `x-roosync-as`). Le repli local reste celui de ce
 * fichier (hostname simple) — le helper partagé message-helpers lit
 * `ROOSYNC_MACHINE_ID` en priorité, ce qui changeait le comportement
 * historique de cette vue.
 */
function getLocalMachineId(): string {
  const caller = getCallerContext();
  if (caller?.machineId) {
    return caller.machineId.toLowerCase();
  }
  return os.hostname().toLowerCase();
}

/**
 * #4131 G-B lot 2 (B4) — dashboard contents from PG for the presence view:
 * one markdown per key (activity headers reconstituted from the journal
 * rows), or null when PG has no story — the caller then reads the GDrive
 * mirror. Dashboards whose read fails are skipped (same tolerance as an
 * unreadable file); an empty array is a valid answer (store reachable, no
 * rows).
 */
async function collectDashboardContentsFromPg(): Promise<string[] | null> {
  const keys = await listRooSyncDashboardKeysFromPg();
  if (keys === null) return null;
  const contents: string[] = [];
  for (const key of keys) {
    try {
      const dashboard = await readDashboardFromPg(key);
      if (dashboard) contents.push(renderDashboardActivityMarkdown(dashboard));
    } catch { /* skip unreadable rows */ }
  }
  return contents;
}

async function collectSystemHealth(): Promise<{
  onlineCount: number;
  unknownCount: number;
  // #4344 residual: concluded absent >7d — parked, zero archive reads.
  staleCount: number;
  totalCount: number;
  flags: string[];
  // #3160: last dashboard append seen per machine, from THIS observer's GDrive mirror.
  // `null` = machine in registry but never seen on any dashboard here — the
  // strongest tell that the verdict may reflect mirror staleness, not an outage.
  lastSeenByMachine: Record<string, string | null>;
  // #3160: registry machines NOT counted online — the ones behind UNKNOWN flags.
  unknownMachines: string[];
  // #4344 residual: the machines behind STALE flags.
  staleMachines: string[];
  // jsboige-mcp-servers#2478: author names neither in the registry nor in the fleet.
  offFleetMachines: Array<{ id: string; lastSeen: string }>;
}> {
  // #2546: Unified machine presence — uses the same dashboard-activity utilities
  // and thresholds as get-status.ts to eliminate contradictory readings.
  // Previously used a hardcoded 2h threshold + hardcoded KNOWN_MACHINES list,
  // causing status=CRITICAL vs health=HEALTHY contradictions.
  const sharedPath = getSharedStatePath();
  let onlineCount = 0;
  let unknownCount = 0;
  let staleCount = 0;
  // #4344 review (ms#1569): the subset of `staleCount` that the REGISTRY knows —
  // the only part that may enter `totalCount` (see the assignment below).
  let registryStaleCount = 0;
  const flags: string[] = [];
  const unknownMachines: string[] = [];
  const staleMachines: string[] = [];
  // jsboige-mcp-servers#2478: author names the fleet does not know (see the
  // set-aside loop below).
  const offFleetMachines: Array<{ id: string; lastSeen: string }> = [];
  // #4344 review: one canonical stale set, keyed on the lowercase id so a machine
  // written in two cases (activity key vs registry id) is counted once. The list,
  // the count and the STALE: flags all derive from it below — get-status and
  // health-view must not disagree on which machines are stale (#2546 contract).
  const staleIds = new Map<string, string>();
  // #3160: raw per-machine lastSeen, populated in the try block below.
  const lastSeenByMachine: Record<string, string | null> = {};
  const ONE_DAY = 24 * 60 * 60 * 1000;

  try {
    const dashboardsDir = join(sharedPath, 'dashboards');
    // #4131 G-B lot 2 (B4): when the dashboard read gate is on, presence reads
    // the PG journals — activity headers reconstituted in the exact format
    // extractMachineActivity parses (renderDashboardActivityMarkdown). Null =
    // no PG story (gate off / failure / 3s hang) → the GDrive mirror read
    // below stands (fail-open). The dir check lives INSIDE the fallback: a
    // host reading PG must not report DASHBOARDS_DIR_MISSING for a mirror it
    // no longer reads.
    const pgContents = await collectDashboardContentsFromPg();
    let contents: string[];
    if (pgContents !== null) {
      contents = pgContents;
    } else {
      if (!existsSync(dashboardsDir)) {
        return {
          onlineCount: 0, unknownCount: 0, staleCount: 0, totalCount: 0,
          flags: ['DASHBOARDS_DIR_MISSING'], lastSeenByMachine: {}, unknownMachines: [], staleMachines: [],
          offFleetMachines: [],
        };
      }

      const dashboardFiles = readdirSync(dashboardsDir).filter(f => f.endsWith('.md'));
      contents = [];
      for (const file of dashboardFiles) {
        try {
          contents.push(readFileSync(join(dashboardsDir, file), 'utf-8'));
        } catch { /* skip unreadable */ }
      }
    }

    // #2546: Use shared extractMachineActivity + isRecentlyActive (8h threshold)
    // same as get-status.ts — single source of truth for presence classification
    const activity = extractMachineActivity(contents);

    // #2546: Use dynamic registry (service.getKnownMachineIds()) instead of
    // hardcoded KNOWN_MACHINES list — stays in sync with fleet changes.
    // Machines in registry but absent from ALL dashboard activity = unknown.
    let registryMachineIds: string[] = [];
    try {
      const service = await getRooSyncService();
      registryMachineIds = service.getKnownMachineIds().filter(isKnownMachine);
    } catch {
      // Fallback to hardcoded list if service unavailable
      registryMachineIds = ['myia-ai-01', 'myia-po-2023', 'myia-po-2024', 'myia-po-2025', 'myia-po-2026', 'myia-web1'];
    }

    // #4344: a single stale live line used to freeze lastSeen while the
    // machine kept posting — newer messages were already condensed into
    // archive/ and never consulted. Archives are now consulted for EVERY
    // registry machine, floored by its live timestamp (an archive file only
    // carries older messages, so nothing older than the best value is read);
    // the #3695 recovery still covers machines absent from the live files.
    const archiveFloors = new Map<string, string>();
    for (const mid of registryMachineIds) {
      const live = activity.get(mid.toLowerCase());
      if (live) archiveFloors.set(mid.toLowerCase(), live);
    }
    if (registryMachineIds.length > 0) {
      for (const [mid, ts] of lookupMachineActivityInArchives(
        dashboardsDir,
        registryMachineIds,
        archiveFloors
      )) {
        const existing = activity.get(mid);
        if (!existing || ts > existing) activity.set(mid, ts);
      }
    }

    // jsboige-mcp-servers#2478: an author seen on a dashboard that is neither
    // in the registry nor in the fleet (canonical list + ROO_FLEET_ROSTER) is
    // an old session's author stamp, not a machine (measured 26/12: four such
    // names in the journal, none written since 08/10). Set aside once, named
    // in the answer, classified nowhere — same treatment as get-status.
    const fleet = knownFleetMachines(registryMachineIds);
    for (const [machineId, lastSeenStr] of activity) {
      const id = machineId.toLowerCase();
      if (isKnownMachine(id) && !fleet.has(id)) {
        offFleetMachines.push({ id: machineId, lastSeen: lastSeenStr });
      }
    }
    const offFleetIds = new Set(offFleetMachines.map(entry => entry.id.toLowerCase()));

    const onlineMachines: string[] = [];
    for (const [machineId, lastSeenStr] of activity) {
      const id = machineId.toLowerCase();
      if (!isKnownMachine(id) || offFleetIds.has(id)) continue;

      if (isRecentlyActive(lastSeenStr)) {
        onlineCount++;
        onlineMachines.push(id);
      } else if (isStaleMachine(lastSeenStr)) {
        // #4344 residual: concluded absent >7d — parked, zero archive reads.
        if (!staleIds.has(id)) staleIds.set(id, id);
      }
      // Machines with stale dashboard activity (>8h, <7d) are not counted as
      // online but are also NOT double-counted as unknown — they'll be caught
      // by the registry check below if they haven't posted at all.
    }

    const seenSet = new Set(onlineMachines.map(m => m.toLowerCase()));

    for (const mid of registryMachineIds) {
      const lastSeen = activity.get(mid.toLowerCase());
      lastSeenByMachine[mid] = lastSeen ?? null;
      if (!seenSet.has(mid.toLowerCase())) {
        if (isStaleMachine(lastSeen)) {
          // #4344 residual: 7-day absence is a STRONGER statement than the
          // 1-day SYNC_STALE blip — parked, not an incident signal. The flag and
          // the count are emitted once, from the canonical set, after this loop.
          // ms#1569: the REGISTRY spelling always wins the display slot — the
          // activity loop below may have stored the lowercase activity key
          // first, and get-status pushes registry ids, so both tools must name
          // the machine the same way.
          staleIds.set(mid.toLowerCase(), mid);
          continue;
        }
        // Check if this machine has ANY dashboard activity at all (even stale)
        if (lastSeen) {
          const lastSeenMs = new Date(lastSeen).getTime();
          if (Date.now() - lastSeenMs > ONE_DAY) {
            flags.push(`SYNC_STALE:${mid}`);
          }
        } else {
          // Never seen on any dashboard — flag as SYNC_STALE
          flags.push(`SYNC_STALE:${mid}`);
        }
        unknownCount++;
        unknownMachines.push(mid);
      }
    }

    // #4344 review: the structured observability fields derive from the single
    // canonical set, so `machinesStale === staleMachines.length` always holds and
    // every stale machine carries exactly one STALE: flag.
    // jsboige-mcp-servers#2478: the set is registry membership plus FLEET
    // machines outside the registry; an author name the fleet does not know is
    // no longer classified here (it is named in `offFleetMachines`).
    for (const displayId of staleIds.values()) {
      staleMachines.push(displayId);
      flags.push(`STALE:${displayId}`);
    }
    staleCount = staleIds.size;

    // #4344 review (ms#1569): the ghost is OBSERVABILITY, not a fleet member.
    // It keeps its entry in `staleMachines` and its `STALE:` flag — that is the
    // tell #4344 asks for — but it must not enter the TOTAL: `machinesTotal` is
    // registry-based, the same basis as get-status' `total` (known registry
    // machines, #2318). Counting an activity-only id here made the fleet
    // denominator grow by a machine the registry does not have.
    const registrySet = new Set(registryMachineIds.map(m => m.toLowerCase()));
    for (const key of staleIds.keys()) {
      if (registrySet.has(key)) registryStaleCount++;
    }

    // Machines with dashboard activity but outside the registry (fleet members
    // the registry does not carry yet) don't get a verdict — still surfaced for
    // observability. jsboige-mcp-servers#2478: off-fleet author names were set
    // aside above and stay out of this record too.
    for (const [machineId, lastSeen] of activity.entries()) {
      if (!(machineId in lastSeenByMachine) && isKnownMachine(machineId) && !offFleetIds.has(machineId.toLowerCase())) {
        lastSeenByMachine[machineId] = lastSeen;
      }
    }
  } catch (error) {
    flags.push('HEALTH_CHECK_FAILED:dashboard_read_error');
    logger.warn('Failed to derive presence from dashboards', { error: (error as Error).message });
  }

  return {
    onlineCount,
    unknownCount,
    staleCount,
    totalCount: onlineCount + unknownCount + registryStaleCount,
    flags,
    lastSeenByMachine,
    unknownMachines,
    staleMachines,
    offFleetMachines,
  };
}

function collectCapabilities(): {
  sharedPath: boolean;
  qdrant: boolean;
  embeddings: boolean;
  embeddingsReachable?: boolean;
  qdrantReachable?: boolean;
  embeddingsShadowed?: EmbeddingShadowingStatus;
} {
  const caps = getServerCapabilities();
  const embeddingsConfigured = caps.isAvailable('embeddings');

  // #2547/#2628: *Reachable fields are intentionally omitted here (undefined).
  // They are populated asynchronously in roosyncHealthView() via probeEmbeddingBackend()
  // and probeQdrantBackend() to avoid blocking the synchronous capability check.
  return {
    sharedPath: caps.isAvailable('sharedPath'),
    qdrant: caps.isAvailable('qdrant'),
    embeddings: embeddingsConfigured,
    // #4352 (deadep): synchronous — the shadowing check reads recorded state, no probe.
    embeddingsShadowed: getEmbeddingShadowingStatus() ?? undefined,
  };
}

/**
 * #1518: Cause-resolving embedding probe result, mirroring `QdrantProbeResult` (#2977).
 *
 * - `ok`          : embeddings.create answered with a non-empty vector.
 * - `timeout`     : our bound fired (EMBEDDINGS_HEALTH_PROBE_TIMEOUT_MS, default 8000)
 *                   — the hung-socket case that used to stall the whole health call.
 * - `error`       : the backend answered with a failure (4xx/5xx) or threw before the bound.
 * - `unconfigured`: the OpenAI client could not even be constructed (env missing).
 */
export type EmbeddingProbeResult = {
  reachable: boolean;
  kind: 'ok' | 'timeout' | 'error' | 'unconfigured';
};

/**
 * #2547: Async live probe of the embedding backend.
 * Distinguishes "configured" (env vars present) from "reachable" (backend responds).
 * Uses the same connectivity cache as diagnose-index.tool.ts to avoid redundant API calls.
 *
 * #1518: the probe is now BOUNDED (AbortController + EMBEDDINGS_HEALTH_PROBE_TIMEOUT_MS,
 * default 8000 ms), mirroring probeQdrantBackend(). Before, `openai.embeddings.create`
 * was awaited with no timeout — a backend that accepted the TCP connection but never
 * answered (measured 2026-10-25: embeddings.myia.io socket held open, health mute
 * 60 s+) stalled the whole `roosync_inventory(type: "health")` call until the MCP
 * layer gave up. `kind` names the cause so a hang is not read as an HTTP failure.
 */
export async function probeEmbeddingBackend(): Promise<EmbeddingProbeResult> {
  try {
    const { getEmbeddingModel, getEmbeddingQueryClient } = await import('../../services/openai.js');
    const openai = getEmbeddingQueryClient();
    const timeoutMs = parseInt(process.env.EMBEDDINGS_HEALTH_PROBE_TIMEOUT_MS || '8000', 10);
    const controller = new AbortController();
    // Deterministic cause classification: the SDK's abort error shape varies across
    // versions (AbortError / APIUserAbortError), but our own flag never lies.
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    try {
      const result = await openai.embeddings.create(
        { model: getEmbeddingModel(), input: 'health-check' },
        { signal: controller.signal }
      );
      return result?.data?.[0]?.embedding?.length > 0
        ? { reachable: true, kind: 'ok' }
        : { reachable: false, kind: 'error' };
    } catch (err) {
      return { reachable: false, kind: timedOut ? 'timeout' : 'error' };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    // Client construction failed (env not configured enough to even try) — mirrors
    // probeQdrantBackend's unconfigured branch.
    return { reachable: false, kind: 'unconfigured' };
  }
}

/**
 * #2977: Cause-resolving Qdrant probe result.
 *
 * `reachable` collapses to a bool for scoring, but `kind` (+ `status`) carries the
 * *cause* so the rendering can tell a 401 (key problem, server is up) from a real
 * outage — instead of inventing "container down" for an auth failure.
 *
 * - `ok`        : 2xx — backend up and serving.
 * - `auth`      : 401/403 — server reachable, key refused (key rotation drift, etc.).
 * - `http`      : other non-2xx (503/500/404) — server up, request failed.
 * - `timeout`   : AbortController fired — no response within the probe window.
 * - `network`   : thrown fetch error (ECONNRESET / ENOTFOUND / CERT_HAS_EXPIRED / "fetch failed").
 * - `unconfigured`: QDRANT_URL unset (defensive; the caller gates on `capabilities.qdrant`).
 */
export type QdrantProbeResult = {
  reachable: boolean;
  status?: number;
  kind: 'ok' | 'auth' | 'http' | 'timeout' | 'network' | 'unconfigured';
};

/**
 * #2628 / #2977: Async live probe of the Qdrant backend.
 * Distinguishes "configured" (env vars present) from "reachable" (backend responds 2xx),
 * and — per #2977 — reports the *cause* of a non-reachable verdict instead of collapsing
 * six distinct outcomes (auth / http / timeout / network) into one indistinguishable bool.
 *
 * Performs a bounded, authenticated `GET /collections`. The result's `reachable` flag is
 * what flips the score/verdict (regression guard for #2547/#2628: a live outage is no longer
 * masked as `Qdrant: OK` just because the env vars are present); the `kind`/`status` let the
 * rendering name the right cause so an operator is not sent to restart infrastructure that a
 * 401 proves is alive.
 *
 * Exported for unit testing (the regression suite asserts 503/401/timeout → not reachable,
 * and now asserts the rendered *cause*).
 */
export async function probeQdrantBackend(): Promise<QdrantProbeResult> {
  // #4880: dial what the client dials — a `localhost` probe resolved on a
  // saturated libuv threadpool would report a healthy Qdrant unreachable.
  const qdrantUrl = effectiveQdrantUrl(process.env.QDRANT_URL);
  if (!qdrantUrl) return { reachable: false, kind: 'unconfigured' };
  const apiKey = process.env.QDRANT_API_KEY;
  const timeoutMs = parseInt(process.env.QDRANT_HEALTH_PROBE_TIMEOUT_MS || '8000', 10);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (apiKey) headers['api-key'] = apiKey;
    const resp = await fetch(`${qdrantUrl.replace(/\/+$/, '')}/collections`, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    // #2977: surface the cause instead of collapsing six outcomes into one bool.
    // `resp.ok` (2xx) → reachable. A non-2xx still proves the server is up; the status
    // distinguishes an auth gap (401/403, key problem) from a real HTTP failure (503/500/404).
    if (resp.ok) return { reachable: true, status: resp.status, kind: 'ok' };
    const authStatus = resp.status === 401 || resp.status === 403;
    return {
      reachable: false,
      status: resp.status,
      kind: authStatus ? 'auth' : 'http',
    };
  } catch (err) {
    // AbortError = our timeout; everything else (ECONNRESET/ENOTFOUND/CERT_HAS_EXPIRED/"fetch failed")
    // is a transport-level failure. A timeout is a reachable-but-slow signal; a network error means
    // we could not reach the server at all. Both are non-2xx → not reachable, but the kind lets the
    // rendering name the right cause instead of inventing "container down" for a 401 (#2977).
    const isTimeout = err instanceof Error && err.name === 'AbortError';
    return {
      reachable: false,
      kind: isTimeout ? 'timeout' : 'network',
    };
  } finally {
    clearTimeout(timer);
  }
}

async function collectDrift(
  localMachineId: string,
  explicitTarget?: string
): Promise<{
  checked: boolean;
  driftSource: string;
  driftTarget: string;
  driftTargetSelection: 'explicit' | 'registry-default';
  critical: number;
  important: number;
  warning: number;
  info: number;
  items: DriftItem[];
}> {
  const selection = explicitTarget ? ('explicit' as const) : ('registry-default' as const);
  const empty = {
    checked: false as const,
    driftSource: localMachineId,
    driftTarget: '',
    driftTargetSelection: selection,
    critical: 0, important: 0, warning: 0, info: 0,
    items: [] as DriftItem[],
  };

  try {
    const { roosyncCompareConfig } = await import('./compare-config.js');
    // #1161: pass the target through when given. The implicit default (first
    // registry machine ≠ source) is seat-relative: two observers on the same
    // fleet published 97 and 90 within one hour because each diffed against
    // a different machine. Fleet-stable verdicts require an explicit target.
    const compareArgs: { source: string; granularity: 'full'; target?: string } = {
      source: localMachineId,
      granularity: 'full',
    };
    if (explicitTarget) compareArgs.target = explicitTarget;
    const result = await roosyncCompareConfig(compareArgs);

    return {
      checked: true,
      driftSource: localMachineId,
      driftTarget: result.target,
      driftTargetSelection: selection,
      critical: result.summary.critical,
      important: result.summary.important,
      warning: result.summary.warning,
      info: result.summary.info,
      items: result.differences.map(d => ({
        category: d.category,
        severity: d.severity,
        path: d.path,
        description: d.description,
        action: d.action,
      })),
    };
  } catch (error) {
    const msg = (error as Error).message;
    logger.warn('Drift collection failed', { error: msg });
    return { ...empty, driftTarget: `error: ${msg}` };
  }
}

function collectEnvCheck(): {
  checked: boolean;
  missing: Array<{ name: string; severity: string }>;
  present: string[];
} {
  const missing: Array<{ name: string; severity: string }> = [];
  const present: string[] = [];

  for (const { name, severity } of CRITICAL_ENV_VARS) {
    if (process.env[name]) {
      present.push(name);
    } else {
      missing.push({ name, severity });
    }
  }

  return { checked: true, missing, present };
}

function computeScore(
  onlineCount: number,
  totalCount: number,
  capabilities: { sharedPath: boolean; qdrant: boolean; embeddings: boolean; qdrantReachable?: boolean },
  drift: { critical: number; important: number; warning: number },
  criticalEnvMissing: number
): number {
  let score = 100;

  // Machine availability (0-20 points)
  if (totalCount > 0) {
    const onlinePct = onlineCount / totalCount;
    score -= (1 - onlinePct) * 20;
  }

  // Capabilities (0-30 points)
  if (!capabilities.sharedPath) score -= 15;
  // #2628: a configured-but-unreachable Qdrant is as bad as a missing one for scoring.
  // Otherwise a live 503/timeout stays masked as HEALTHY (env vars present → qdrant=true,
  // no deduction) — the exact false positive this fix removes.
  if (!capabilities.qdrant || capabilities.qdrantReachable === false) score -= 10;
  if (!capabilities.embeddings) score -= 5;

  // Drift (0-30 points)
  score -= Math.min(drift.critical * 10, 20);
  score -= Math.min(drift.important * 3, 10);

  // Env vars (0-20 points)
  score -= criticalEnvMissing * 10;

  return Math.max(0, Math.round(score));
}

function determineStatus(score: number): 'HEALTHY' | 'WARNING' | 'CRITICAL' {
  if (score >= 80) return 'HEALTHY';
  if (score >= 50) return 'WARNING';
  return 'CRITICAL';
}

/**
 * #2977: Cause-specific recommendation for a configured-but-not-reachable Qdrant.
 * Replaces the previous single message ("a real outage, not a config gap") that routed
 * every failure shape — including a 401 key problem on a live server — to "restart the
 * container". Each branch names the right thing to check.
 */
function qdrantUnreachableRecommendation(probe?: QdrantProbeResult): string {
  const prefix = 'Qdrant configured but NOT REACHABLE';
  const suffix = ' — semantic search degraded to text mode';
  // #2977 follow-up (web1 review): QDRANT_URL is env-configurable, so derive the host for
  // the human-prose hint instead of hardcoding qdrant.myia.io — a different deployment
  // would otherwise get a misleading hint. This string is rendered in the health view, so
  // a malformed URL must never throw here: fall back to the raw value, or a generic label.
  const rawUrl = process.env.QDRANT_URL;
  let host = rawUrl || 'the qdrant endpoint';
  if (rawUrl) {
    try { const parsed = new URL(rawUrl).host; if (parsed) host = parsed; } catch { /* keep raw */ }
  }
  switch (probe?.kind) {
    case 'auth':
      // Server is up (it returned 401/403); the key was refused. Rotation drift is the
      // usual cause. NEVER send the operator to restart the container for an auth failure.
      return `${prefix} — AUTH (server reachable at status ${probe.status}, key refused). Check QDRANT_API_KEY (rotation alignment), not the container${suffix}`;
    case 'http':
      // Non-2xx, non-auth (503/500/404): the server answered, the request failed.
      return `${prefix} — HTTP ${probe.status} (server answered, request failed). Check qdrant container / reverse proxy / collection state${suffix}`;
    case 'timeout':
      return `${prefix} — TIMEOUT (no response within probe window). Check network path / load on ${host}${suffix}`;
    case 'network':
      return `${prefix} — NETWORK error (connection refused / DNS / TLS). Check ${host} reachability / reverse proxy${suffix}`;
    case 'ok':
    case 'unconfigured':
    default:
      // Defensive: probe was reachable/absent but the caller treated it as unreachable.
      // Surface the raw kind so the mismatch is visible rather than silently generic.
      return `${prefix} (probe kind: ${probe?.kind ?? 'unknown'})${suffix}`;
  }
}

function generateRecommendations(
  onlineCount: number,
  totalCount: number,
  capabilities: { sharedPath: boolean; qdrant: boolean; embeddings: boolean; qdrantReachable?: boolean; qdrantProbe?: QdrantProbeResult; embeddingsReachable?: boolean; embeddingsProbe?: EmbeddingProbeResult },
  drift: { checked: boolean; critical: number; important: number; items: DriftItem[] },
  envMissing: Array<{ name: string; severity: string }>,
  // #3160: registry machines not online, with the last append this observer saw.
  // Lets a human tell "no activity for 8h" from "never seen on my mirror".
  offlineMachines: Array<{ machineId: string; lastSeen: string | null }>
): string[] {
  const recs: string[] = [];

  if (!capabilities.sharedPath) {
    recs.push('ROOSYNC_SHARED_PATH not configured — RooSync features unavailable');
  }
  if (!capabilities.qdrant) {
    recs.push('Qdrant not configured (QDRANT_URL / QDRANT_API_KEY / QDRANT_COLLECTION_NAME) — semantic search disabled');
  } else if (capabilities.qdrantReachable === false) {
    // #2977: name the cause instead of asserting "a real outage, not a config gap" — that
    // was only true for 2 of the 6 non-reachable branches. A 401/403 is a key problem on a
    // live server; a 503 is the server itself. Route the operator to the right fix.
    recs.push(qdrantUnreachableRecommendation(capabilities.qdrantProbe));
  }
  if (!capabilities.embeddings) {
    recs.push('Embedding service not configured — codebase_search disabled');
  } else if (capabilities.embeddingsReachable === false) {
    // #1518: name the cause — a TIMEOUT (bounded hang) points at the backend host,
    // not the key; an ERROR is an answered failure.
    const cause = capabilities.embeddingsProbe?.kind === 'timeout'
      ? ' — TIMEOUT (bounded probe fired, backend hung)'
      : capabilities.embeddingsProbe?.kind === 'error'
        ? ' — backend answered with a failure'
        : '';
    recs.push(`Embedding backend unreachable${cause} — semantic search degraded. Check EMBEDDING_API_BASE_URL reachability`);
  }

  for (const env of envMissing) {
    recs.push(`Set ${env.name} (severity: ${env.severity})`);
  }

  if (drift.checked && drift.critical > 0) {
    recs.push(`${drift.critical} critical config drift(s) detected — run roosync_compare_config for details`);
  }

  if (totalCount > 0 && onlineCount < totalCount) {
    const offline = totalCount - onlineCount;
    // #3160: name the machines + their last seen append (null = never on this
    // observer's mirror) so a false UNKNOWN from a stale GDrive mirror is
    // recognized without a diagnostic round-trip.
    const detail = offlineMachines.length > 0
      ? ` (${offlineMachines.map(m => `${m.machineId} last-seen ${m.lastSeen ?? 'never'}`).join(', ')})`
      : '';
    // #3160 (c.237 arbitration): UNKNOWN means "unobserved by this observer",
    // NOT "confirmed down" — the old wording ("machine(s) offline — check
    // dashboard intercom for [WAKE] signals") invited HIGH escalations on
    // machines that were simply quiet or off voluntarily. Name the semantics,
    // keep the per-machine last-seen provenance (null = never on this
    // observer's mirror → possible stale GDrive mirror), and gate escalation
    // behind a re-read + listener-heartbeat check instead of suggesting it.
    recs.push(
      `${offline} machine(s) UNKNOWN — no dashboard append within 8h as seen by THIS observer (unobserved, NOT confirmed down)${detail}. ` +
      `Before escalating ([WAKE]/[ASK]): re-read the dashboard and check listener heartbeats; last-seen "never" may be a stale GDrive mirror on the observing side (#3160)`
    );
  }

  if (recs.length === 0) {
    recs.push('All systems nominal');
  }

  return recs;
}

export function formatMarkdown(result: HealthViewResult): string {
  const lines: string[] = [];
  const statusIcon = result.status === 'HEALTHY' ? 'OK' : result.status === 'WARNING' ? 'WARN' : 'CRIT';

  lines.push(`# [${statusIcon}] Cluster Health View — ${result.localMachine}`);
  lines.push(`**Status:** ${result.status} | **Score:** ${result.score}/100 | **Timestamp:** ${result.timestamp}`);
  lines.push('');

  lines.push('## System Health');
  lines.push(`- **Machines:** ${result.systemHealth.machinesOnline}/${result.systemHealth.machinesTotal} online`);
  if (result.systemHealth.flags.length > 0) {
    lines.push(`- **Flags:** ${result.systemHealth.flags.join(', ')}`);
  }
  lines.push('');

  lines.push('## Capabilities');
  lines.push(`- SharedPath: ${result.capabilities.sharedPath ? 'OK' : 'MISSING'}`);
  // #2628: report FAIL (not OK) when configured but the live probe failed.
  // #2977: name the cause in the FAIL label so a 401 (key) is not read as "container down".
  const qdrantProbe = result.capabilities.qdrantProbe;
  const qdrantFailCause = qdrantProbe
    ? { auth: `AUTH (status ${qdrantProbe.status}, key refused)`, http: `HTTP ${qdrantProbe.status}`, timeout: 'TIMEOUT', network: 'NETWORK', unconfigured: 'UNCONFIGURED', ok: '' }[qdrantProbe.kind]
    : '';
  const qdrantStatus = !result.capabilities.qdrant ? 'MISSING (not configured)'
    : result.capabilities.qdrantReachable === true ? 'OK (configured + reachable)'
    : result.capabilities.qdrantReachable === false ? `FAIL (configured but unreachable${qdrantFailCause ? ` — ${qdrantFailCause}` : ''})`
    : 'OK (configured)';
  lines.push(`- Qdrant: ${qdrantStatus}`);
  // #1518: name the embeddings cause too — a TIMEOUT (bounded hang) is not an HTTP
  // failure; the operator checks the backend host, not the API key.
  const embeddingsProbe = result.capabilities.embeddingsProbe;
  const embFailCause = embeddingsProbe
    ? { timeout: 'TIMEOUT', error: 'ERROR', unconfigured: 'UNCONFIGURED', ok: '' }[embeddingsProbe.kind]
    : '';
  const embStatus = !result.capabilities.embeddings ? 'MISSING (not configured)'
    : result.capabilities.embeddingsReachable === true ? 'OK (configured + reachable)'
    : result.capabilities.embeddingsReachable === false ? `DEGRADED (configured but unreachable${embFailCause ? ` — ${embFailCause}` : ''})`
    : 'OK (configured)';
  lines.push(`- Embeddings: ${embStatus}`);
  // #4352 (deadep): surface the endpoint gap — a host-set value shadowing the
  // `.env` canonical. The failover layer arms the canonical as last resort; this
  // line names both hosts and the layer so the operator can fix the host env.
  const embShadow = result.capabilities.embeddingsShadowed;
  if (embShadow) {
    lines.push(`- Embeddings endpoint shadowed: configured ${embShadow.configuredHost} != .env canonical ${embShadow.fileCanonicalHost} (shadowed by ${embShadow.layer}); .env canonical armed as failover`);
  }
  lines.push('');

  lines.push('## Config Drift');
  if (result.drift.checked) {
    // #1161: name the pair — this is a peer-to-peer diff, never a fleet baseline.
    // `registry-default` warns the reader that the target was guessed (seat-relative).
    const sel = result.drift.driftTargetSelection === 'explicit'
      ? ''
      : ' — cible par défaut (diff pair-à-pair, PAS une baseline flotte)';
    lines.push(`- **Drift:** ${result.drift.driftSource} vs ${result.drift.driftTarget} (inventaires GDrive)${sel}`);
    lines.push(`- Critical: ${result.drift.critical} | Important: ${result.drift.important} | Warning: ${result.drift.warning} | Info: ${result.drift.info}`);
    if (result.drift.items.length > 0) {
      lines.push('');
      for (const item of result.drift.items.slice(0, 10)) {
        lines.push(`  - [${item.severity}] ${item.path}: ${item.description}`);
      }
      if (result.drift.items.length > 10) {
        lines.push(`  - ... and ${result.drift.items.length - 10} more`);
      }
    }
  } else {
    lines.push(`- Not checked (${result.drift.driftTarget})`);
  }
  lines.push('');

  if (result.envCheck.checked) {
    lines.push('## Environment Variables');
    if (result.envCheck.missing.length > 0) {
      for (const m of result.envCheck.missing) {
        lines.push(`- MISSING: ${m.name} (${m.severity})`);
      }
    } else {
      lines.push('- All critical env vars present');
    }
    lines.push('');
  }

  lines.push('## Recommendations');
  for (const rec of result.recommendations) {
    lines.push(`- ${rec}`);
  }

  return lines.join('\n');
}

export async function roosyncHealthView(args: HealthViewArgs): Promise<HealthViewResult> {
  const localMachineId = getLocalMachineId();
  const targetMachine = args.machineId || localMachineId;

  // #2547: Collect sync capabilities first to decide whether to probe embeddings
  const capabilities = collectCapabilities();

  // Collect all data sources in parallel (including optional backend probes)
  const [systemHealth, drift, envCheck, embeddingsProbe, qdrantProbe] = await Promise.all([
    collectSystemHealth(),
    collectDrift(targetMachine, args.driftTarget),
    args.includeEnvCheck !== false ? Promise.resolve(collectEnvCheck()) : Promise.resolve({
      checked: false, missing: [], present: [],
    }),
    // #2547/#1518: Async live probe of embedding backend (only if configured) — bounded
    // since #1518, returns the cause, not just a bool
    capabilities.embeddings
      ? probeEmbeddingBackend()
      : Promise.resolve({ reachable: false, kind: 'unconfigured' } as EmbeddingProbeResult),
    // #2628/#2977: Async live Qdrant probe (only if configured) — returns the cause, not just a bool
    capabilities.qdrant
      ? probeQdrantBackend()
      : Promise.resolve({ reachable: false, kind: 'unconfigured' } as QdrantProbeResult),
  ]);

  // #2547/#2628/#2977/#1518: Merge the async probe results into capabilities BEFORE scoring,
  // so a configured-but-unreachable backend actually moves the score/verdict. `qdrantProbe`
  // and `embeddingsProbe` carry the cause (#2977/#1518); the `*Reachable` bools are the
  // derivatives for the score and backward compatibility with consumers that only read the bool.
  const enrichedCapabilities = {
    ...capabilities,
    embeddingsReachable: capabilities.embeddings ? embeddingsProbe.reachable : false,
    embeddingsProbe: capabilities.embeddings ? embeddingsProbe : ({ reachable: false, kind: 'unconfigured' } as EmbeddingProbeResult),
    qdrantProbe: capabilities.qdrant ? qdrantProbe : ({ reachable: false, kind: 'unconfigured' } as QdrantProbeResult),
    qdrantReachable: capabilities.qdrant ? qdrantProbe.reachable : false,
  };

  const criticalEnvMissing = envCheck.missing.filter(e => e.severity === 'critical').length;
  const score = computeScore(
    systemHealth.onlineCount,
    systemHealth.totalCount,
    enrichedCapabilities,
    drift,
    criticalEnvMissing
  );
  const status = determineStatus(score);
  const recommendations = generateRecommendations(
    systemHealth.onlineCount,
    systemHealth.totalCount,
    enrichedCapabilities,
    drift,
    envCheck.missing,
    systemHealth.unknownMachines.map(mid => ({
      machineId: mid,
      lastSeen: systemHealth.lastSeenByMachine[mid] ?? null,
    }))
  );

  const result: HealthViewResult = {
    status,
    score,
    timestamp: new Date().toISOString(),
    localMachine: localMachineId,
    systemHealth: {
      machinesOnline: systemHealth.onlineCount,
      machinesUnknown: systemHealth.unknownCount,
      // #4344 residual: concluded absent >7d — parked (zero archive reads),
      // distinct from unknown (no signal in the 8h window).
      machinesStale: systemHealth.staleCount,
      staleMachines: systemHealth.staleMachines,
      ...(systemHealth.offFleetMachines.length > 0 ? { offFleetMachines: systemHealth.offFleetMachines } : {}),
      machinesTotal: systemHealth.totalCount,
      flags: systemHealth.flags,
      lastSeenByMachine: systemHealth.lastSeenByMachine,
    },
    capabilities: enrichedCapabilities,
    drift,
    envCheck,
    recommendations,
  };

  logger.info(`Health view computed: ${status} (${score}/100)`);
  return result;
}
