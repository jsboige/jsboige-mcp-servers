/**
 * Outil MCP : roosync_dashboard
 *
 * Dashboards markdown partagés pour la collaboration cross-machine.
 * Support 3 types : global, machine, workspace.
 *
 * Architecture stockage :
 *   .shared-state/dashboards/
 *     global.md
 *     machine-{machineId}.md
 *     workspace-{workspaceName}.md
 *     archive/
 *       {key}-{date}.md
 *
 * Format fichier Markdown avec frontmatter YAML :
 *   ---
 *   type: workspace
 *   lastModified: 2026-03-19T08:30:00Z
 *   lastModifiedBy:
 *     machineId: myia-po-2023
 *     workspace: roo-extensions
 *   ---
 *
 *   ## Status
 *   ...
 *
 *   ## Intercom
 *   ...
 *
 * @module tools/roosync/dashboard
 * @version 2.1.0
 * @issue #675
 */

import { z } from 'zod';
import * as fs from 'fs/promises';
import * as fsSync from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import * as os from 'os';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import * as yaml from 'js-yaml';
import { getSharedStatePath, assertSharedStoreAccessible, ensureStoreSubdir, isSharedPathAccessible } from '../../utils/shared-state-path.js';
import { createKnownValueMasker, maskSecretTextForPublication, FORM_LAYER_MARKER, redactSecrets } from '@vibesync/core/utils/secret-redaction';
import { getLocalMachineId, getLocalWorkspaceId, assertStampsMachine, canonicalMachineId, resolveWorkspaceIdentity, type WorkspaceIdentitySource } from '../../utils/message-helpers.js';
import { knownFleetMachines } from '../../utils/fleet-machines.js';
import { resolveMainCloneOf, type GitAncestorRelation } from '../../utils/git-ancestry.js';
import { createLogger, Logger } from '@vibesync/core/utils/logger';
import { getChatOpenAIClient, getLLMModelId, getFallbackChatOpenAIClient, getFallbackLLMModelId } from '../../services/openai.js';
import { refreshChatKeyEnvIfChanged } from '../../services/chat-key-refresh.js';
import {
  sendMentionNotificationsAsync,
  sendStructuredMentionNotificationsAsync,
  resolveMentionTarget,
  collectMentionSourceTags
} from '../../utils/dashboard-helpers.js';
import type OpenAI from 'openai';
import { recordRooSyncActivityAsync } from './heartbeat-activity.js';
// #5295 — action `user_questions` : la vue transverse des questions posées au
// user, servie par le collecteur `collect_open_user_questions.py --json`
// (un seul parseur — le collecteur ; cette action ne fait que reformater).
import {
  collectUserQuestions,
  describeUserQuestionsTruncation,
  pageUserQuestionsView,
  summarizeUserQuestionsView,
  type UserQuestionsDegraded,
  type UserQuestionsTruncation,
  type UserQuestionsView,
} from './user-questions.js';
// #3226(a): global read cursor — advances ONLY on an effective read of the
// global dashboard so the [NOTIF] footer can report what the reader has missed.
import { advanceGlobalSeenCursor, advanceMachineSeenCursor, isEffectiveMachineRead } from '../../notifications/GlobalNotifState.js';
// #3151 Phase C: PG persistence for dashboards (read PG-primary, dual-write)
// #4131 G-B lot 2: + write-primary gate (PG first, GDrive bounded mirror)
import {
  readDashboardFromPg,
  readDashboardFromPgUngated,
  type PgDashboardReadOutcome,
  dualWriteDashboardSync,
  dualWriteDashboardDelete,
  getDashboardPgReader,
  dualWriteDashboardSyncChecked,
  probeDashboardJournalForHydration,
  fetchArchivedDashboardMessageIds,
  fetchArchivedDashboardBatches,
  fetchArchivedDashboardBatch,
  fetchTaggedDashboardMessages,
  fetchTaggedDashboardCounts,
  type DashboardCensusCounts,
  getDashboardRetirement,
  listRetiredDashboardKeys,
  listRooSyncDashboardKeysFromPg,
  listRooSyncDashboardFactsFromPg,
  retireDashboardKeyChecked,
  acquireDashboardSharedLock,
  releaseDashboardSharedLock,
  readDashboardSharedLock,
  isDashboardPgPrimary,
  type RooSyncLockBeaconOptions,
  type RooSyncLockHolderLiveness,
} from '../../services/unified-store/roosync-dashboard-store.js';
import type { ArchivePgGap, RooSyncPinnedWriteOutcome } from '../../services/unified-store/types.js';
// #5960 — where a census read was when its window closed (type only: no runtime import).
import type { CensusPredicate, CensusStep } from '../../services/unified-store/PgUnifiedStoreReader.js';
// #5884 — a read served by the file because the PG read FAILED says so; the
// failure travels back through the call itself (separate module: the store
// itself is mocked with a fixed export list by many suites).
import type { PgReadFailure } from '../../services/unified-store/pg-read-failure.js';
// #5148 — pinned per-lane blocks: condensation-blind by construction (journal
// rows born archived), capped in the writer's transaction.
import {
  pinnedCaps,
  fetchPinnedView,
  writePinnedBlock,
  toPinnedView,
  buildPinnedIndex,
  isCallerBlock,
  type PinnedBlock,
  type PinnedIndexEntry,
  type PinnedView,
} from '../../services/unified-store/roosync-dashboard-pinned.js';
import { isPgFlagOn, pgFlagState } from '@vibesync/core/services/unified-store/pg-flags';
import {
  dashboardMirrorWriter,
  isDesignatedMirrorWriter,
  mirrorWriterDivergence,
  mirrorWriterMachineId,
  reconcileLockMachineId,
  MIRROR_WRITER_ALL,
  MIRROR_WRITER_ENV,
  MIRROR_SKIP_REASON_NOT_DESIGNATED,
  MIRROR_SKIP_REASON_APPEND_MIRROR_OFF,
} from '../../services/unified-store/dashboard-mirror-writer.js';
import {
  formatBackfillFileCopyNoticeForRead,
  isDashboardReadPgEnabled,
} from '@vibesync/core/services/unified-store/pg-read-gates';
// #4608 — état de condensation durable par clé (roosync_store_meta) : passe
// morte, issue de passe, horloge de station au-dessus du seuil et contrôle
// d'atterrissage (verdict ok vs moitié fichier qui n'a pas suivi).
import {
  isDeadPass,
  markCondenseAttempt,
  markCondenseLanding,
  markCondenseOutcome,
  markDeadPassRecovered,
  noteOverThreshold,
  noteLandingSighting,
  condenseStallWarnCooldownMs,
  readCondenseHealth,
} from './condense-health.js';
import type { LandingSightingVerdict } from './condense-health.js';
// #3782: journal-level retirement mark (mark, never DELETE — gel des purges)
import type { DashboardRetirementMark } from '../../services/unified-store/types.js';
// #3482-follow: fork detection and mirror repair live in a VibeSync service.
// The reconcile daemon consumes that service without importing this tool.
import {
  isGdriveConflictCopyFile,
  canonicalKeyOfFork,
} from '../../services/roosync/DashboardMirrorService.js';
// #5295 (tranche 3) — champs du mandat user (format du 25/09) sur un append ASK-USER.
import {
  checkAskUserMandate,
  formatAskUserMandateAdvisory,
  type AskUserMandateCheck,
} from '../../services/roosync/user-question-mandate-fields.js';
// #5515 / #5016 (d) — avis non bloquants de l'append : heure future dans le
// titre, [REPAIRED] sans portée lisible.
import {
  checkFutureTitleTime,
  formatFutureTitleTimeAdvisory,
  checkRepairedScope,
  formatRepairedScopeAdvisory,
} from '../../services/roosync/dashboard-append-guards.js';
// #5965 — les parts d'un même message voyagent ensemble : la frontière
// d'archivage recule pour ne pas couper un groupe (une part partie à l'archive
// pendant que sa jumelle reste en surface vive, c'est une question perdue pour
// l'user) — sauf groupe trop gros pour la surface vive (#1589, voir
// `archiveBoundaryOf`).
import {
  archiveBoundaryCandidates,
  mergePartGroups,
} from '../../services/roosync/message-part-groups.js';
// #3151 Phase C: markdown parsing + message-id generation extracted to a
// dependency-light module (backfill script imports it without pulling the LLM
// client wiring of this tool module).
import {
  parseDashboardMarkdown,
  generateMessageId,
  intercomMessageFingerprint,
} from './dashboard-markdown.js';

// #1470: Single source of truth schemas from dedicated module
// No handler logic imported — safe circular-dep-free module
import {
  AuthorSchema,
  IntercomMessageSchema,
  UserIdSchema,
  MentionSchema,
  CrossPostSchema,
  DashboardArgsSchema,
  TeamStageSchema,
  normalizeDashboardTags,
  type Author,
  type IntercomMessage,
  type UserId,
  type Mention,
  type CrossPost,
  type Dashboard,
  type DashboardFrontmatter,
  type DashboardArgs,
  type TeamStage
} from './dashboard-schemas.js';

// Re-export schemas and types for backward compatibility
export {
  AuthorSchema,
  IntercomMessageSchema,
  UserIdSchema,
  MentionSchema,
  CrossPostSchema,
  DashboardArgsSchema,
  TeamStageSchema,
  type Author,
  type IntercomMessage,
  type UserId,
  type Mention,
  type CrossPost,
  type Dashboard,
  type DashboardFrontmatter,
  type DashboardArgs,
  type TeamStage
};

const logger: Logger = createLogger('DashboardTool');

// Auto-condensation: size-based (50KB) + keep 10 most recent messages
// When dashboard file exceeds MAX_DASHBOARD_SIZE_BYTES, condense old messages
// into the status section via LLM, keeping only CONDENSE_KEEP recent messages.
const MAX_DASHBOARD_SIZE_BYTES = 50 * 1024; // 50 KB
const CONDENSE_KEEP = 10;

// #2598: Byte-budget the kept-message window. The old policy kept a FIXED
// CONDENSE_KEEP (10) most-recent messages regardless of their byte size.
// Combined with the 15KB status cap, that pinned the post-condense floor at
// ~15KB (status) + 10×~3KB (kept messages) ≈ 45KB — essentially equal to the
// 46KB preemptive threshold. With zero headroom, every subsequent post
// re-crossed the threshold and re-condensed (observed on workspace-CoursIA:
// condensation on nearly every append, each a multi-second LLM round-trip).
// Retaining the most-recent messages up to a byte budget instead caps the
// intercom contribution to the floor: floor ≈ 15KB status + 16KB intercom
// = 31KB, ~15KB below the threshold = several posts between condensations.
const CONDENSE_KEEP_MIN = 4;                       // always keep >= this many recent messages
const KEEP_INTERCOM_BUDGET_BYTES = 16 * 1024;      // 16 KB target for retained intercom

// #1497: Preemptive condensation threshold (92% of MAX)
// Triggered BEFORE appending a new message when the dashboard is near-full, so
// that the condense (which can take ~30s via LLM) completes on smaller data
// and does not timeout the client call at 96%+ utilization (reported by
// nanoclaw-cluster, 2026-04-17T22:17Z). Rationale: appending to a 96% dashboard
// forces condense of ~50 messages at LLM speed; pre-condensing at 92% keeps
// the working set smaller and shifts the latency into more predictable slots.
const PREEMPTIVE_CONDENSE_THRESHOLD_BYTES = Math.floor(MAX_DASHBOARD_SIZE_BYTES * 0.92); // ~46 KB

// #5965 — en-têtes de tableau de bord (frontmatter + marqueurs) : la MÊME
// mesure que `estimateDashboardSize`, pour que la part de tableau de bord qui
// revient à l'intercom soit comparable au seuil de condensation.
const DASHBOARD_OVERHEAD_BYTES = 200;

// #4527 (volet secondaire) — signal AVANT la passe de 92 %. Le dashboard
// workspace d'ai-01 était monté à 77,8 % sans qu'aucune ligne ne le dise :
// l'opérateur n'apprenait la saturation qu'au moment où une condensation
// échouait. Seuil configurable, exprimé en % de MAX_DASHBOARD_SIZE_BYTES ;
// borné sous 92 % pour que le franchissement ne double pas le déclencheur de
// condensation (un avis qui arrive en même temps que la passe n'informe plus).
// Lu par appel (et non au chargement du module) : les suites de test posent
// l'environnement après l'import, comme pour DASHBOARD_CONDENSE_STATUS_MODE.
function condenseFillWarnBytes(): number {
  const raw = Number(process.env.DASHBOARD_FILL_WARN_PCT);
  const pct = Number.isFinite(raw) && raw > 0 ? Math.min(91, Math.max(50, raw)) : 85;
  return Math.floor(MAX_DASHBOARD_SIZE_BYTES * (pct / 100));
}

// #4527 — l'appelant n'attend plus la passe. `CONDENSE_DETACHED=0` restaure le
// chemin synchrone historique (levier de rollback, pas un mode de croisière).
function isDetachedCondenseEnabled(): boolean {
  return (process.env.CONDENSE_DETACHED ?? '1') !== '0';
}

// #5015 — budget of a whole condensation pass. 165 s was derived from the append
// client timeout (180 s), when the caller paid for the pass. Detached (#4527), the
// caller is gone and that bound only starves the last tier: measured 23/12 on
// `global`, two dead cloud links took 80 s and the local engine inherited 51 s for
// an answer it gives in 41-46 s, 267 s under traffic. The detached default leaves
// it room for the slow case, and never exceeds the condense lock's own TTL (900 s
// by default): a pass must not outlive the lock that keeps a second one away.
const CONDENSE_PASS_BUDGET_SYNC_MS = 165000;
const CONDENSE_PASS_BUDGET_DETACHED_MS = 420000;

/** Whole-pass budget; `CONDENSE_PASS_DEADLINE_MS` wins on both paths. Env read per call. */
export function condensePassBudgetMs(): number {
  const explicit = parseInt(process.env.CONDENSE_PASS_DEADLINE_MS ?? '', 10);
  if (Number.isFinite(explicit)) return explicit;
  return isDetachedCondenseEnabled()
    ? Math.min(CONDENSE_PASS_BUDGET_DETACHED_MS, CONDENSE_LOCK_TTL_MS)
    : CONDENSE_PASS_BUDGET_SYNC_MS;
}

// #1589: Per-message size cap. Messages larger than this are split into multiple
// parts at append time, so each part is subject to the CONDENSE_KEEP slice policy
// independently. Prevents the pathological case where 3 "recent" 15KB dispatches
// protect themselves from archival (all within the CONDENSE_KEEP=10 window) while
// the dashboard sits above the 50KB threshold, producing an infinite condensation
// loop (reported on workspace-CoursIA + po-2025, 2026-04-20, 10+min appends).
const MAX_INDIVIDUAL_MESSAGE_BYTES = 4 * 1024; // 4 KB per part

// Size limits for LLM outputs (bytes). If exceeded, retry with a stricter prompt.
const MAX_STATUS_SIZE_BYTES = 15 * 1024;  // 15 KB

// #4434 (critère « refs/Ko >= 4,0 », GO coordinateur c.6723319640) : un statut
// condensé doit rendre au moins ce nombre d'ancres issues/PR (`#NN`) par Kio.
// Plancher = P25 arrondi de la distribution mesurée après pivot (n=363 :
// P25 4,12 / médiane 7,47) — il ne demande rien que la médiane ne livre déjà.
// WARN-ONLY : mesure et signalement, jamais de rejet ni de rejeu.
export const STATUS_REF_DENSITY_FLOOR = 4.0;
// Sous cette taille le ratio refs/Ko n'a pas de sens (filtre du corpus mesuré).
export const STATUS_REF_DENSITY_MIN_KB = 0.3;
const MAX_SUMMARY_SIZE_BYTES = 5 * 1024;  // 5 KB
const LLM_MAX_RETRIES = 3;
const LLM_INITIAL_BACKOFF_MS = 2000; // 2s, doubles each retry
// Read per call (not at module load), like appendLockRetryMs: a test suite
// shortens the REAL wait without touching the production default.
export function llmInitialBackoffMs(): number {
  return Number(process.env.LLM_INITIAL_BACKOFF_MS) || LLM_INITIAL_BACKOFF_MS;
}
// #2998: Cloud fallback retry — the fallback endpoint (z.ai) intermittently returns
// 429 (service overloaded) which is transient by definition. Retry up to 3 times
// with exponential backoff, matching the primary's retry pattern. Only 429 and 5xx
// are retried — 401/403 (auth) won't heal with a backoff.
const FB_MAX_ATTEMPTS = 3;
const FB_INITIAL_BACKOFF_MS = 2000;

// #2719 borne (ai-01 arbitration 27/09) — timeout dimensionné au prompt + deadline de passe.
// The 14-day fallbackError census (38 archives, c.5852733240) put `Request timed out.`
// first at 34%: the fix targets the right cause. Two bounds, both derived from the
// MEASURED append client timeout of 180s (docs/harness/reference/intercom-append-timeout.md,
// po-2024 c.327; open-webui saw 300s — 180 is the binding floor):
//   1. Per-attempt timeout PROPORTIONAL to the prompt: floor 30s + 0.9s/KB, capped by
//      FALLBACK_TIMEOUT_MS (unchanged 120s default). Small prompts stop waiting on a
//      slow/hung endpoint early; only near-cap dashboards (~50KB) reach the ceiling.
//   2. PASS deadline (synchronous default 165s = 180s client - ~2s write - margin;
//      a detached pass gets more, see condensePassBudgetMs): the condensation
//      two LLM paths run in PARALLEL (#1497) and the model CHAIN advances on any failure
//      (#2719 22/09), so no per-attempt value alone can bound the pass — N models × T
//      would exceed the client. The deadline is what makes "server timeout < client
//      timeout" true for the whole append. Attempts past it are refused without traffic.
const FB_DEADLINE_SKIP_FLOOR_MS = 5000; // don't START an attempt with less than this left

/**
 * #2719 borne: per-attempt cloud-fallback timeout, proportional to the prompt size
 * and clamped to [floor, FALLBACK_TIMEOUT_MS]; further clipped to the remaining pass
 * deadline when one is given. Returns null when the deadline is exhausted — the caller
 * must refuse the attempt (no traffic) rather than send it into a certain expiry.
 * Env is read per call (not at module load) so the .env hot-reload applies without
 * a host restart, mirroring the lazy fallback-client singleton.
 */
export function computeFallbackAttemptTimeoutMs(
  promptBytes: number,
  passDeadlineMs?: number,
): number | null {
  const floorMs = parseInt(process.env.FALLBACK_TIMEOUT_MIN_MS || '30000', 10);
  const perKbMs = parseInt(process.env.FALLBACK_TIMEOUT_MS_PER_KB || '900', 10);
  const ceilingMs = parseInt(process.env.FALLBACK_TIMEOUT_MS || '120000', 10);
  const kb = promptBytes / 1024;
  let timeoutMs = floorMs + perKbMs * kb;
  if (timeoutMs > ceilingMs) timeoutMs = ceilingMs;
  if (passDeadlineMs !== undefined) {
    const remainingMs = passDeadlineMs - Date.now();
    if (remainingMs < FB_DEADLINE_SKIP_FLOOR_MS) return null;
    if (timeoutMs > remainingMs) timeoutMs = remainingMs;
  }
  return Math.max(Math.round(timeoutMs), 1000);
}

// #3962 piste 2 — réserve de budget pour la jambe cloud. The #2719 pass deadline
// was wired into the CLOUD leg only: the primary ran unclamped at 720s × up to 3
// attempts, so a hung vLLM (~86s/engine cut, measured 29-30/09) burned the whole
// 165s shared budget BEFORE the rescue tier got a turn — the cloud leg then
// inherited a shrunken window ("Request timed out" at the leftover) or refused
// outright ('budget-exhausted', zero traffic) → truncation. The rescue was
// structurally starved by the exact failure it exists to cover. This reserve is
// the part of the pass deadline the PRIMARY may never consume: it must fit one
// minimum viable cloud attempt (FALLBACK_TIMEOUT_MIN_MS floor 30s + the 5s
// FB_DEADLINE_SKIP_FLOOR_MS). Env read per call (hot-reloadable, like the other
// bounds); 0 disables the reservation (restores the pre-#3962 allocation).
//
// #3962 piste 4: a fixed 35s reserve was still a starved rescue. When vLLM hung
// (22/10), the primary took its full slice (165 - 35 = 130s) and the frognano
// fallback, which needs 55-70s on a full summary prompt, was cut 20-27s before it
// would have answered (measured by po-2025:vllm). Without an explicit env value,
// the reserve is now sized to the cloud attempt THIS prompt will request
// (computeFallbackAttemptTimeoutMs, same knobs: FALLBACK_TIMEOUT_MIN_MS / _PER_KB /
// FALLBACK_TIMEOUT_MS) plus the skip floor, never below the historical 35s, and
// capped so the primary always keeps at least half of the synchronous 165s pass. An
// explicit CONDENSE_CLOUD_RESERVE_MS still wins as-is.
const CONDENSE_CLOUD_RESERVE_DEFAULT_MS = 35000;
const CONDENSE_CLOUD_RESERVE_MAX_MS = 82000;
const condenseCloudReserveMs = (promptBytes?: number): number => {
  const raw = process.env.CONDENSE_CLOUD_RESERVE_MS;
  if (raw !== undefined && raw !== '') {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  if (promptBytes === undefined) return CONDENSE_CLOUD_RESERVE_DEFAULT_MS;
  const attemptMs = computeFallbackAttemptTimeoutMs(promptBytes) ?? 0;
  return Math.min(
    CONDENSE_CLOUD_RESERVE_MAX_MS,
    Math.max(CONDENSE_CLOUD_RESERVE_DEFAULT_MS, attemptMs + FB_DEADLINE_SKIP_FLOOR_MS),
  );
};

/**
 * #3962 piste 2: per-attempt PRIMARY timeout, clamped to what the pass has left
 * AFTER holding back the cloud reserve — the mirror image of
 * computeFallbackAttemptTimeoutMs. Returns null when the primary must refuse to
 * start (less than FB_DEADLINE_SKIP_FLOOR_MS left before the reserve); the caller
 * falls through to the cloud fallback, which then runs ON the reserved budget.
 * No passDeadlineMs (tests, non-condensation callers) → the base timeout as-is.
 * #3962 piste 4: `promptBytes` (the cloud prompt the fallback would send) sizes the
 * default reserve; omitted → the historical fixed 35s.
 * #4872 (a): `cloudFirst` drops the reserve — in cloud-first order the guard's
 * trailing cloud block is SKIPPED (the chain already ran before the primary), so
 * there is no reserve to hold back. Measured on ai-01 (23/11): with the shared
 * pass deadline mostly consumed by the time the Summary guard runs, subtracting
 * the 35-82s reserve refused the primary every pass even with time left, while
 * the budget it protected was never spent. The summary generating leg keeps the
 * reserve: ITS trailing cloud is real in cloud-first order.
 */
export function computePrimaryAttemptTimeoutMs(
  baseTimeoutMs: number,
  passDeadlineMs?: number,
  promptBytes?: number,
  cloudFirst?: boolean,
): number | null {
  if (passDeadlineMs === undefined) return baseTimeoutMs;
  const reserveMs = cloudFirst ? 0 : condenseCloudReserveMs(promptBytes);
  const availableMs = (passDeadlineMs - reserveMs) - Date.now();
  if (availableMs < FB_DEADLINE_SKIP_FLOOR_MS) return null;
  return Math.min(baseTimeoutMs, availableMs);
}

/**
 * #4872 (b): provenance stamp for the size guard's journal lines — `[pid=… vintage=…]`.
 *
 * Several RSM hosts append to the same journal file, and a rotated segment can
 * carry more than one vintage (measured 25/11 on ai-01: 597-688 segments/day,
 * three vintages inside one segment). Without a per-process stamp a 24 h count
 * cannot say whether the fixed build was among the writers: the post-fix window
 * measured 26/32 truncations and stayed unattributable, so neither the fix nor a
 * regression could be concluded (issue comment c.7147814854).
 *
 * The stamp rides the SAME line as the marker, not the logger's metadata block
 * (printed on following lines): a one-line grep can then count per process where
 * a block would need a parser.
 *
 * The vintage is the `build-<sha16>` directory this process was launched from —
 * hosts run `node …/build-<sha16>/index.js` (verified on po-2024). Parity with
 * `getServedBuildId()` (tools/search) is deliberate, but that helper is not
 * imported: dragging the search tool's module graph into the dashboard path for
 * a basename is a side effect this stamp does not justify.
 *
 * `entryPath` defaults to `process.argv[1]`, as `getServedBuildId` does: the
 * production call site passes no argument, and a parameter with no default made
 * every real stamp read `vintage=unknown`, which defeats the attribution this
 * stamp exists for.
 */
export function condenseGuardProvenance(entryPath: string | null = process.argv[1] ?? '', pid?: number): string {
  let vintage = 'unknown';
  try {
    if (entryPath) vintage = path.basename(path.dirname(path.resolve(entryPath)));
  } catch {
    // Unreadable process state must never break a log line: keep 'unknown'.
  }
  return `[pid=${pid ?? process.pid} vintage=${vintage}]`;
}

// #2267 follow-up: per-request timeout for condensation LLM calls. Runaway
// generation is already bounded UNDER the ~600s IIS→vLLM gateway by
// CONDENSE_LLM_MAX_TOKENS, so the only thing the old 1800s/900s ceilings ever
// caught was a TRUE hang (socket held open, neither a response nor a 502). Sit
// just above the gateway (default 720s) so legitimate slow-but-completing
// condensations (user mandate: "qu'elle prenne longtemps… mais elle doit
// aboutir") and gateway-502 runaways still succeed / retry stochastically, while
// a real hang fast-fails to the #1792 truncation fallback in ~12 min instead of
// blocking the dashboard the full 1800s registry ceiling (#2267 incident).
// Env-overridable (raise to tolerate slower GPUs).
const CONDENSE_LLM_TIMEOUT_MS = Number(process.env.CONDENSE_LLM_TIMEOUT_MS) || 720000;

// #2818: TTL for the cross-process condensation file-lock. A live holder always
// releases in its `finally`; this TTL only recovers a lock left behind by a
// CRASHED holder (process killed mid-condense). Set comfortably above one full
// LLM timeout (720s) so a legitimately slow-but-completing condensation is never
// mistaken for a crash and stolen out from under. A false steal costs only a
// redundant condense (never correctness — applyCondensedWithMerge/#2328 remains
// the merge backstop), so we err on the generous side. Env-overridable.
const CONDENSE_LOCK_TTL_MS = Number(process.env.CONDENSE_LOCK_TTL_MS) || (CONDENSE_LLM_TIMEOUT_MS + 180000); // ~15 min

// #2818: `acquiredAt` is stamped by the HOLDER's clock and compared against
// OURS, so a lagging clock inflates the computed age and a live lock gets
// stolen mid-condense. On the PG layer the TTL steal runs on the single PG
// clock (no skew possible) — this tolerance only matters for the machine-local
// fallback layer, where it is belt-and-suspenders. Err toward respecting a
// lock: a false steal costs a redundant multi-minute LLM pass.
const condenseLockClockSkewMs = (): number => {
  const raw = process.env.CONDENSE_LOCK_CLOCK_SKEW_MS;
  if (raw === undefined || raw === '') return 120000;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 120000;
};

// #5359 — the RECLAIM BOUND of a condense lock, written in the code. It is the
// bound for a holder that LIVES but never releases, and it is not shortened: a
// legitimate degraded pass (the LLM hanging until the truncation fallback) runs
// for ~12 min, and stealing it mid-flight buys a redundant pass, not a shorter
// stall. A holder whose PG session is GONE is not bound by it: its row carries
// a liveness beacon (roosync-dashboard-store), and the next writer takes the
// row back as soon as the beacon is free — the 12/12 incident left a dashboard
// at 112–121 % of the hard cap for ~3 h 30 behind a lock whose holder was gone.
/** #5359 — the ABSOLUTE reclaim bound of a condense lock (TTL + clock skew). */
const condenseLockReclaimBoundMs = (): number => CONDENSE_LOCK_TTL_MS + condenseLockClockSkewMs();

// #3205 write-side: cross-process file-lock for the dashboard append read→rename
// window. Unlike the condense lock (first-wins, others SKIP — safe, the message
// is already persisted), an append lock holder is serializing a write that has
// NOT happened yet: a concurrent appender must WAIT, because skipping is
// exactly the silent last-writer-wins loss observed fleet-wide (po-2026 22/08:
// two agents' appends, both `Tool call OK`, one message gone). Hold time is
// ms-scale locally but DriveFS can stretch it — TTL 30s recovers a crashed
// holder without ever stealing a live one. Env-overridable at CALL time (not
// module load): a long-lived MCP host must pick up fleet tuning without a
// restart, and tests shorten the budget.
const appendLockTtlMs = (): number => Number(process.env.APPEND_LOCK_TTL_MS) || 30000;
const appendLockAcquireBudgetMs = (): number => Number(process.env.APPEND_LOCK_ACQUIRE_BUDGET_MS) || 5000;

/**
 * #4286 §2 — ONE predicate for "PG, not the file, is the AUTHORITATIVE surface
 * of this dashboard": the fleet read gate is on (`READ_PG=1`), or this seat's
 * write side is PG-primary (`isDashboardPgPrimary` — PG_PRIMARY + DUAL_WRITE
 * + PG_URL).
 *
 * What the second case does NOT mean (#4286 review, finding 1 — verified):
 * on a PG-primary seat whose fleet read gate is still OFF, the view of an
 * APPEND still comes from the FILE. `handleAppend` reads through
 * `readDashboardFile`, whose PG half is GATED (readDashboardFromPg →
 * getDashboardPgReader, which returns null without READ_PG —
 * roosync-dashboard-store.ts), so the view falls through to the GDrive file.
 * The internal ungated reads do come from PG (condensation anchor, post-write
 * store verification, hydration probe — readDashboardFromPgUngated, #4131 G-B
 * lot 2), but those are write-path decisions, not the view the append is
 * applied to.
 *
 * Consequence for the #3230 repair guard: on that seat it is ARMED by this
 * predicate yet INERT, because it compares the file to itself — the view's
 * ids ARE the file's ids, so nothing can ever look "missing". It starts
 * repairing only once `READ_PG=1` lands fleet-wide (27/10 milestone), which is
 * exactly when the view becomes PG. This is not a data-loss window: the PG
 * journal loses nothing from a deferred mirror (the dual-write upserts the row
 * and appends the journal; only condensation archives, and it does so on both
 * surfaces), and condensation on a PG-primary seat reads PG UNGATED (the
 * anchor above) then rewrites the file IN FULL — a natural full resync.
 *
 * TWO call sites share it — the file-mirror deferral gate below and the #3230
 * file-repair guard — so the two can never diverge by construction: wherever
 * the file is allowed to fall behind the view, the repair that rewrites it
 * from the view is armed too. Computing it once (rather than re-reading
 * `READ_PG` at each site) is the point: the gate used to read `READ_PG` alone
 * and stayed mute under PG_PRIMARY-without-READ_PG.
 *
 * Fleet-wide property, per-seat variable: `READ_PG=1` does not assert "THIS
 * seat reads PG", it asserts "the FLEET reads PG" — the deferral removes the
 * file from the critical path for every seat. A file reader on another seat
 * (no READ_PG there) does not declare anything and still experiences the
 * deferral; the effect is a delayed mirror, not a lost message. Keep the flag
 * uniform across seats: a seat whose READ_PG drifts from the fleet re-opens
 * that window silently.
 *
 * Read lazily (call-time), so a hot-swapped build or a config reload takes
 * effect without a process restart.
 */
export function isDashboardViewPgDerived(): boolean {
  // #4131 + review ms#1540 — the read side is resolved by pg-read-gates.ts:
  // the DEFAULT is gated on the dashboard backfill's completeness marker, so
  // a store that was never imported does NOT make the view PG-derived (the
  // file would then be dropped from the critical path while it is still the
  // only surface that holds the content).
  return isDashboardReadPgEnabled() || isDashboardPgPrimary();
}

/**
 * #4286 §2 — the file half of an append may leave the critical path only when
 * BOTH hold:
 *  - PG can carry the authoritative write (`UNIFIED_STORE_DUAL_WRITE` + a store
 *    URL, i.e. the append is dual-written and checkable), and
 *  - the view is PG-derived (`isDashboardViewPgDerived()`): no reader depends
 *    on the file as its primary surface.
 *
 * Outside those two, the file IS the read surface and its write must stay
 * synchronous — deferring it would let a reader see a message that the
 * author's own surface does not have yet.
 *
 * Decided ONCE per append, before any write: a config reload in the middle of
 * an append cannot change the decision (deliberate — the file half and the
 * repair guard must agree with the write already done under the lock).
 */
function isDashboardFileMirrorDeferrable(): boolean {
  const pgCanCarryWrite =
    isPgFlagOn('UNIFIED_STORE_DUAL_WRITE') && !!process.env.UNIFIED_STORE_PG_URL;
  if (!pgCanCarryWrite) return false;
  return isDashboardViewPgDerived();
}

/**
 * #4131 G-DASH (spec c.6665408973 §4, échéance 07/11 12:00Z) — le miroir
 * fichier écrit à CHAQUE append cesse d'être le défaut : G: devient un export
 * périodique, produit par la réparation PG→fichier de la réconciliation
 * (#3230, `roosync-dashboard-reconcile.ts`). Modèle : l'inventaire de
 * `UNIFIED_STORE_INVENTORY_PG_PRIMARY` (#4131 Phase D, 03/11).
 *
 *   - unset (défaut)      → pas d'écriture G: à l'append
 *   - `0` / `off` / `false` / `no` / `n` / `disable(d)` → miroir réécrit
 *     (kill-switch : l'ancien comportement revient sans redéploiement)
 *   - `1` / `true`        → miroir réécrit (opt-in explicite)
 *
 * Le modèle inventaire n'honore QUE le kill-switch OFF ; ici les deux états
 * explicites rétablissent le miroir : un opérateur qui écrit `=1` demande le
 * miroir, l'ignorer serait le piège inverse.
 *
 * Lu à l'appel (aucun restart d'hôte MCP), et JAMAIS seul : le saut du miroir
 * reste conditionné à `isDashboardFileMirrorDeferrable()` (PG porte une
 * écriture vérifiée ET aucun lecteur ne dépend du fichier). Sur un siège sans
 * store, le fichier est la seule surface — il continue d'être écrit.
 *
 * Mesure du déclencheur (ai-01, 05/11, §3 de la spec) : 135 fichiers écrits
 * sur G: en 24 h par les deux écrivains légitimes, dont ce miroir par append ;
 * il fabrique encore des copies de conflit DriveFS (`workspace-vllm (1).md`).
 */
export const DASHBOARD_APPEND_MIRROR_ENV = 'UNIFIED_STORE_DASHBOARD_APPEND_MIRROR';

/** True quand le miroir fichier doit encore être écrit à chaque append. */
export function isDashboardAppendMirrorEnabled(): boolean {
  return pgFlagState(DASHBOARD_APPEND_MIRROR_ENV) !== 'default';
}
const appendLockRetryMs = (): number => Number(process.env.APPEND_LOCK_RETRY_MS) || 150;

// #4131 G-B lot 1 — borne temporelle de la moitié GDrive d'une écriture de
// dashboard. Incident 07/10 : DriveFS hangé → 86 s/write mesuré, sondes 300 Ko
// sans retour en 120 s, et l'opération entière partait avec lui alors que la
// moitié PG allait bien. Défaut 30 s (écriture saine ~1,3 s ; la borne ne doit
// couper que le pathologique). Même convention de lecture que les bornes du
// verrou append : au CALL, pas au chargement du module (tests + tuning flotte
// sans restart de l'hôte MCP).
const gdriveWriteTimeoutMs = (): number =>
  Number(process.env.UNIFIED_STORE_DASHBOARD_GDRIVE_WRITE_TIMEOUT_MS) || 30000;

/**
 * #4131 G-B lot 1 — rejette si `p` ne règle pas dans `ms`. La course abandonne
 * l'attente, pas le travail : les appels fs qui l'exposent reçoivent aussi un
 * `AbortSignal.timeout` (l'annulation tue la requête en vol, cf. ms#1414) ;
 * pour ceux qui n'en exposent pas (copyFile), un atterrissage tardif ne
 * dépose que le contenu complet du staging tmp — convergent avec PG, et réparé
 * au prochain append par la garde stale-file #3230 sur hôte READ_PG.
 */
function withWriteDeadline<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${label} : ${ms} ms dépassés (borne GDrive #4131)`)),
      ms
    );
    p.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err) => { clearTimeout(timer); reject(err); }
    );
  });
}

// Max tokens for every condensation LLM call (summary, status, text-condense).
//
// 2026-05-26: thinking mode disabled at every call site (see chat_template_kwargs
// below). Per user mandate "passe la condensation en non thinking, vue la situation
// catastrophique du cluster ce sera un moindre mal" — Qwen3.6 thinking-loop hang
// was bringing the whole dashboard channel down during the orphan-leak crisis.
// With thinking off, generation is direct markdown output (~700-1500 tokens for a
// status/summary; ~4000 only for a very large condense), so 7200 is ample headroom.
//
// 2026-07-04: lowered 12000 → 7200 (#2557) — a conservative 40% first cut. The
// 12000 cap was a runaway-guard, not a normal budget (real non-thinking summaries
// are ~700-1500 tokens; the cap is only reached in the known Qwen3.6 thinking-loop
// repetition failure). Two effects: (1) the runaway guard tightens ~325s → ~195s
// (7200 × ~37 tok/s), still well under the ~600s IIS→vLLM gateway; (2) a lower
// max_tokens reduces per-sequence KV reservation, giving more concurrency headroom
// — plausible help for the prefill-burst-starves-decode wedge (project-engine-wedge
// onset 07:10:03Z: prompt_rate 419.7 tok/s, gen 0.12). Conservative on purpose:
// measure the effect on condensation success rate + wedge frequency before cutting
// further. No truncation risk: thinking is off and real summaries are << 7200.
//
// History (kept for context — apply *with* enable_thinking=false now):
// 2026-05-23: regression fix. Commit 9beb7e93 (2026-04-20) bumped this 10000 →
// 30000 to "give Qwen3.6 thinking room". That was the bug behind "la condensation
// n'aboutit plus d'elle-même quand on poste": qwen3.6 has a known thinking-loop
// repetition failure mode (vLLM+Qwen) where a runaway generation walks all the way
// to max_tokens. 30000 tokens × ~37 tok/s = ~810s, > 600s gateway = HTTP 502.
// Bounding at 12000 capped a runaway at ~325s; 7200 caps it at ~195s (2026-07-04).
const CONDENSE_LLM_MAX_TOKENS = 7200;

// #4872 (c): the size guard's cloud chain gets an output budget sized to the cap it
// must SATISFY, not the shared 7200-token ceiling. Measured on ai-01 (23/11): the
// summary leg's glm-4.7 cloud attempt expired at ~36 s for a ~1500-token summary —
// a thinking-prone backend spends a large token budget reasoning before any text,
// then the attempt times out. tokens ≈ bytes / 3, so a cap/2 BYTES budget gives
// ~1.5× headroom over the largest legitimate sub-cap answer while bounding the
// burn: 5 KB → 2560 tokens, 15 KB → 7200 (the min() keeps the status leg
// unchanged). An overthinking model then fails FAST on its output budget
// (isBudgetTruncatedFinish → next model in the chain) instead of hanging to the
// attempt timeout. Model-list choice stays seat env (FALLBACK_LLM_MODEL_ID etc.).
const guardCloudMaxTokensForCap = (maxSizeBytes: number): number =>
  Math.min(CONDENSE_LLM_MAX_TOKENS, Math.ceil(maxSizeBytes / 2));

// #4872 (30/11, ai-01:vllm — measured on the build that carried decisions 1 & 2):
// the Summary guard's instruction cannot converge, by construction. Measured in
// production (13:29:48Z) and replayed on a real 10.2 KB summary (cap 5 KB, the
// three chain models, 12 + 9 calls): asked to "condense under N Ko" with the
// cap/2 output budget, every model is CUT at 6.7-6.9 KB (finish `max_tokens`,
// 2.66-2.77 bytes/token, not the 3 the budget assumed) — 0/3 under the cap; given
// a free budget, two of them return the text unshortened (10.2 KB). Models cannot
// count bytes. What they do follow is a COUNTABLE contract: keep every heading,
// keep K bullets, each at most M characters — claude-sonnet 4.77 KB and 4.00 KB on
// the first pass; glm 4.33 KB on the first pass; deepseek 7.36 → 5.94 → 4.90 KB
// with the corrective passes below. 3/3 complete, 3/3 under the cap.
//
// Scope: the Summary leg only (`requiredSections` defined) — the leg whose
// truncation was reported. The Status leg keeps its historical instruction.
export interface GuardBulletContract {
  /** Top-level bullets (`- `) in the text the contract is computed on. */
  count: number;
  /** Bullets the model may keep. */
  K: number;
  /** Maximum characters per bullet. */
  M: number;
  systemPrompt: string;
}

const GUARD_CONTRACT_OVERHEAD_BYTES = 300;      // title + section headings
const GUARD_CONTRACT_BYTES_PER_CHAR = 1.05;     // French UTF-8, markdown bold
const GUARD_CONTRACT_COMFORT_CHARS = 110;       // a bullet's natural length
const GUARD_CONTRACT_MIN_CHARS = 40;            // under this a bullet says nothing
const GUARD_CONTRACT_MIN_BULLETS = 3;           // below: prose, historical path
const GUARD_CONTRACT_KEEP_SECTIONS_NOTE =
  ' CONSERVE les titres de sections du texte source — la condensation réduit, elle ne supprime aucune section (#4434).';

const guardContractPrompt = (K: number, M: number, keepAll: boolean, keepSections: boolean): string =>
  `Tu es un expert en synthèse. Raccourcis le texte suivant SANS changer sa structure : tu conserves le titre et TOUS les titres de sections, dans le même ordre. `
  + (keepAll
    ? `Tu conserves TOUTES les ${K} puces, dans le même ordre. `
    : `Tu gardes les ${K} puces les plus importantes (par ordre d'importance : décisions, chiffres, blocages, états encore debout), dans leur ordre d'apparition. `)
  + `Tu raccourcis chaque puce EN PLACE : au plus ${M} caractères par puce (le gras de début compte). Dans chaque puce tu gardes en priorité : qui, quoi, le chiffre exact, la date, l'état. Chaque puce est une phrase complète, jamais coupée en milieu de phrase. Pas d'emojis, pas de prose, rien d'ajouté. LAST-KNOWN-STATE WINS (#1502). N'extrapole rien qui ne soit pas dans le texte source.`
  + (keepSections ? GUARD_CONTRACT_KEEP_SECTIONS_NOTE : '');

const guardBulletCount = (text: string): number =>
  text.split('\n').filter(line => /^- /.test(line)).length;

/**
 * The countable contract for a text under a byte cap, or null when the text is not
 * bullet-structured (fewer than 3 top-level bullets) — the caller then keeps its
 * historical instruction.
 */
export function bulletContractFor(
  text: string,
  maxSizeBytes: number,
  keepSections: boolean,
): GuardBulletContract | null {
  const count = guardBulletCount(text);
  if (count < GUARD_CONTRACT_MIN_BULLETS) return null;
  const available = Math.max(1, maxSizeBytes - GUARD_CONTRACT_OVERHEAD_BYTES);
  const K = Math.min(count, Math.max(1, Math.floor(available / (GUARD_CONTRACT_COMFORT_CHARS * GUARD_CONTRACT_BYTES_PER_CHAR))));
  const M = Math.max(GUARD_CONTRACT_MIN_CHARS, Math.floor(available / (K * GUARD_CONTRACT_BYTES_PER_CHAR)));
  return { count, K, M, systemPrompt: guardContractPrompt(K, M, K === count, keepSections) };
}

/**
 * The contract of the NEXT corrective pass: computed on the model's own answer and
 * on its measured overshoot (M is divided by the overshoot, with a 10 % margin),
 * never above what the answer's own bullet count allows under 90 % of the cap.
 * When the answer carries more bullets than even the minimum length can hold, the
 * pass keeps only the most important ones (the first-pass contract at 90 %).
 * Null when the answer is no longer bullet-structured: the contract has nothing
 * to shorten and this model is a non-converger.
 */
export function guardCorrectiveContract(
  answer: string,
  maxSizeBytes: number,
  previousM: number,
  keepSections: boolean,
): GuardBulletContract | null {
  const size = Buffer.byteLength(answer, 'utf8');
  const count = guardBulletCount(answer);
  if (count < GUARD_CONTRACT_MIN_BULLETS) return null;
  const target = Math.floor(maxSizeBytes * 0.9);
  const available = Math.max(1, target - GUARD_CONTRACT_OVERHEAD_BYTES);
  if (count * GUARD_CONTRACT_MIN_CHARS * GUARD_CONTRACT_BYTES_PER_CHAR > available) {
    return bulletContractFor(answer, target, keepSections); // too many bullets to keep them all
  }
  const byCount = Math.floor(available / (count * GUARD_CONTRACT_BYTES_PER_CHAR));
  const overshoot = Math.max(1, size / maxSizeBytes);
  const M = Math.max(GUARD_CONTRACT_MIN_CHARS, Math.min(Math.floor((previousM / overshoot) * 0.9), byCount));
  return { count, K: count, M, systemPrompt: guardContractPrompt(count, M, true, keepSections) };
}

/** Corrective passes per model (default 2; `0` retires them). Read per call, like the other bounds. */
export function guardCorrectivePasses(): number {
  const raw = process.env.CONDENSE_GUARD_CORRECTIVE_PASSES;
  if (raw === undefined || raw.trim() === '') return 2;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 2;
}

// #2426 Phase C+ follow-up: Detect LLM provider for thinking-mode control.
// vLLM (local) supports chat_template_kwargs; z.ai and other remote APIs reject it (400).
// When NOT vLLM, prepend /no_think to user prompt instead (same effect, compatible).
const isOpenAICompatVLlm = (): boolean => {
  const baseUrl = process.env.OPENAI_BASE_URL || '';
  // vLLM local endpoints typically contain 'text-generation-webui', 'localhost', or private IPs
  return baseUrl.includes('text-generation-webui') ||
         baseUrl.includes('localhost') ||
         baseUrl.includes('127.0.0.1') ||
         baseUrl.includes('192.168.') ||
         baseUrl.includes('10.0.') ||
         baseUrl.includes('172.');
};

/** Build LLM params for thinking-mode control based on provider. */
function buildThinkingControl(isVllm: boolean): {
  chatTemplateKwargs?: Record<string, boolean>;
  promptPrefix: string;
} {
  if (isVllm) {
    return {
      chatTemplateKwargs: { enable_thinking: false },
      promptPrefix: '',
    };
  }
  // z.ai / remote: use /no_think prefix (same as LLMService.ts #954)
  return { chatTemplateKwargs: undefined, promptPrefix: '/no_think\n' };
}

// #2719: Cloud fallback for condensation when the primary (local vLLM) LLM is down.
// When the primary condensation LLM has exhausted its retries and returned null, we
// make ONE attempt against a cloud provider (z.ai / OpenAI-compatible) so the dashboard
// still gets condensed instead of wedging.
//
// Inert-safe: getFallbackChatOpenAIClient() returns null when no fallback key
// (ZAI_API_KEY / FALLBACK_API_KEY) is configured, so cloudCondenseOnce() is a no-op and
// behaviour is identical to pre-#2719 until the fleet secrets are provisioned.

/**
 * One cloud-fallback condensation attempt. Returns the condensed content (+ timing and
 * model) on success, or null when the fallback is unconfigured, returns empty, or throws.
 * Never throws — the caller keeps its existing primary-failure handling.
 *
 * For non-reasoning fallbacks (GLM / Qwen flash) the user prompt is prefixed with
 * `/no_think` and the call uses `max_tokens` + `temperature`. gpt-5 / o-series
 * reasoning models reject both (`max_completion_tokens` only, temperature must be
 * the default 1), so the params are branched on the configured model.
 */
let cloudFallbackDisabledLogged = false;

/**
 * #2998: Classify whether a cloud fallback error is worth retrying.
 * 429 (rate limit) and 5xx (server errors) are transient by definition.
 * 4xx auth/client errors (401, 403) won't heal with backoff.
 *
 * #3011: Connection errors (no HTTP status) are split — a HUNG endpoint
 * (timeout) must NOT be retried, mirroring the primary's #2267 rule. A hung
 * endpoint won't recover in a 2-8s backoff, so retrying just burns another
 * full FALLBACK_TIMEOUT_MS (~120s each at the #3016 default → ~6 min for 3 attempts). A
 * FAILED-FAST connection (ECONNREFUSED / ENOTFOUND) is still retryable: it
 * rejects immediately, so the retry is cheap and can ride out a brief blip.
 * Exported for direct unit testing of the classification (#3011 bite-test).
 *
 * #3011 second tour: detection reads `constructor.name`, NOT `error.name`.
 * The OpenAI SDK never assigns `this.name` on its error subclasses (verified
 * against openai@4.104.0 error.js — `grep "this.name"` → 0 hits), so every
 * subclass instance inherits `Error.prototype.name` = `"Error"`. The real
 * subclass type lives on `constructor.name` (e.g. "APIConnectionTimeoutError").
 * The first attempt read `error.name`: that matched the SYNTHETIC test error
 * (`Object.assign(new Error, { name })` → name set, constructor.name="Error")
 * but was exactly inverted — and dead — on the REAL SDK error
 * (`new APIConnectionTimeoutError` → name="Error", constructor.name set). CI
 * was green, production retried the timeout anyway. Matching `constructor.name`
 * fixes both. See the #3012 sibling fix `isLLMTimeoutError` for the same root
 * cause on the primary path.
 */
export function isRetryableFallbackError(error: unknown): boolean {
  if (error && typeof error === 'object' && 'status' in error) {
    const status = (error as Record<string, unknown>).status;
    if (typeof status === 'number') {
      return status === 429 || status >= 500;
    }
    // `status` is declared on the SDK's APIError base class but `undefined` for a
    // connection/timeout error → fall through to the connection-class check below.
  }
  // Connection-class error (no usable HTTP status). Distinguish hung from failed-fast.
  if (error instanceof Error) {
    // constructor.name is the production-stable type signal (see JSDoc). It also
    // survives a duplicate `openai` package instance in node_modules, which would
    // defeat an `instanceof` check across the two prototypes.
    const ctorName = (error as { constructor?: { name?: string } })?.constructor?.name;
    if (ctorName === 'APIConnectionTimeoutError') return false;
    // A genuine AbortController abort sets error.name = 'AbortError' (native fetch /
    // browser paths). Retained though the fallback client doesn't use a signal today.
    if (error.name === 'AbortError') return false;
  }
  // ECONNREFUSED / ENOTFOUND / etc. → fail fast → retryable.
  return true;
}

/** Result of a single cloud fallback attempt. */
type CloudCondenseOnceResult =
  // #4434 G2: `usage` carries the tokens of the answered response when the
  // provider reports it (some gateways omit it) — on success AND on the
  // answered-but-rejected shapes: an empty 200 body is a billed round-trip
  // (claudish#713 measured the hub answering empty two calls out of three).
  | { ok: true; content: string; elapsedMs: number; model: string; usage?: LLMTokenUsage }
  | {
      ok: false; retryable: boolean; error: string; elapsedMs: number; model: string; usage?: LLMTokenUsage;
      // #4872 (decision 2, ai-01 28/11): a completion CUT by the output budget still
      // answered — the text travels back so the caller can weigh it as a CANDIDATE
      // (same section contract as any other, smaller than the best). It is never an
      // output by itself: `ok` stays false and the chain moves on.
      truncatedContent?: string;
    }
  | null; // unconfigured (no API key)

/**
 * #3962 piste 4: wire format of the cloud tier. `anthropic` posts to
 * `<FALLBACK_BASE_URL>/messages` (claudish role names, e.g. `claude-sonnet-5-5`);
 * anything else keeps the historical OpenAI chat-completions route. Read per call,
 * so the `.env` hot reload applies without a host restart.
 */
export function fallbackApiFormat(): 'openai' | 'anthropic' {
  return (process.env.FALLBACK_API_FORMAT ?? '').trim().toLowerCase() === 'anthropic' ? 'anthropic' : 'openai';
}

/**
 * #4872 (decision 1, ai-01 28/11; switch asked by its review 30/11): the size
 * guard's tighter pass and its non-converged candidates are ON by default and are
 * switched off with `CONDENSE_TIGHTER_PASS=0` (any numeric spelling of zero, like the
 * two leg switches) — a fix is active by default and cut with `=0`. Off, the guard's
 * cloud chain keeps its historical order on BOTH orders
 * (`CONDENSE_STATUS_CLOUD_FIRST` / `CONDENSE_SUMMARY_CLOUD_FIRST` only swap which tier
 * goes first): one call per model, an answer that did not converge is not kept as a
 * candidate. Read per call, so the `.env` hot reload applies without a host restart.
 */
export function tighterPassEnabled(): boolean {
  const raw = process.env.CONDENSE_TIGHTER_PASS;
  return !(raw !== undefined && raw.trim() !== '' && Number(raw) === 0);
}

/** The part of an Anthropic Messages response the condensation reads. */
interface AnthropicMessageResponse {
  content?: Array<{ type?: string; text?: string }>;
  stop_reason?: string | null;
  /** #4434 G2: Anthropic Messages name usage input_tokens/output_tokens. */
  usage?: { input_tokens?: number; output_tokens?: number };
}

/**
 * A completion the provider stopped because the output budget ran out: OpenAI-compat
 * `finish_reason: "length"`, Anthropic `stop_reason: "max_tokens"`. Its text is cut,
 * whatever its size, so the chain must not accept it as a summary or a status.
 */
export function isBudgetTruncatedFinish(reason: string | null | undefined): boolean {
  return reason === 'length' || reason === 'max_tokens';
}

/**
 * The four section headings the intercom-summary prompt imposes (FORMAT block of
 * generateLLMSummary), compared case- and accent-insensitively.
 *
 * #4434 G7a-1: the 4th section is the cross-cutting-states contract. G6a's independent
 * re-read (c.7059518187) measured 12 critical omissions on 3 post-cutover summaries,
 * ALL of the same class — standing, user-facing states (expected UAC windows, the open
 * user-question registry, an instrument's exit 1, a live disk risk, dated pauses,
 * pending handoffs, a DENY-blocked capacity) that the thematic buckets never asked for
 * and so reliably dropped. A summary missing the section is now a per-model failure,
 * exactly like the three format sections below.
 */
const SUMMARY_REQUIRED_SECTIONS = ['themes principaux', 'actions et resultats', 'decisions et metriques', 'etats transverses'];

/**
 * Section names (compared case- and accent-insensitively) a text lacks among
 * `sections`. Shared by the summary-leg guard and the re-condenser's section
 * contract (#4434 G7a-3) so both judge presence with the same normalization.
 */
function missingSectionsOf(content: string, sections: readonly string[]): string[] {
  const normalized = content.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  return sections.filter(section => !normalized.includes(section));
}

/**
 * Cloud-chain guard for the summary leg: names the imposed sections a summary lacks, or
 * returns null when all four are present. Measured on ai-01, 03/11 18:44:25Z: the cloud
 * model returned a 715-char summary of 9 messages in 2.5 s, which stopped mid-word inside
 * its first section. The chain accepted it because it was not empty, and it became the
 * only trace of the 9 archived messages on the global dashboard.
 */
export function validateSummaryCompleteness(content: string): string | null {
  const missing = missingSectionsOf(content, SUMMARY_REQUIRED_SECTIONS);
  return missing.length === 0 ? null : `incomplete-summary (missing: ${missing.join(', ')})`;
}

/**
 * Text of an Anthropic Messages response: the `text` blocks only, in order.
 * `thinking` blocks are the model's scratchpad, never the summary.
 */
export function extractAnthropicText(message: AnthropicMessageResponse | null | undefined): string {
  const blocks = Array.isArray(message?.content) ? message!.content : [];
  return blocks
    .filter(b => b?.type === 'text' && typeof b.text === 'string')
    .map(b => b.text as string)
    .join('');
}

/**
 * #5297: the hub attributes a request by its `X-Claudish-Machine` header; without
 * it, every cloud condensation lands in the hub's unattributed bucket (measured
 * 11/12: the only PAYG requests of the fleet, `ua=OpenAI/JS`, no machine). Built
 * per request, never as a `defaultHeaders` of the singleton: on the HTTP transport
 * the machine comes from the request (#4149 F2), and a header frozen at build time
 * would bill every caller to the first one.
 */
function claudishAttributionHeaders(): Record<string, string> {
  return { 'X-Claudish-Machine': getLocalMachineId() };
}

async function cloudCondenseOnce(
  systemPrompt: string,
  userPrompt: string,
  opts: { maxTokens: number; temperature: number },
  fbModel: string,
  attemptTimeoutMs: number | null,
): Promise<CloudCondenseOnceResult> {
  const fallbackClient = getFallbackChatOpenAIClient();
  if (!fallbackClient) {
    // #2719 visibility: a missing FALLBACK_API_KEY (or ZAI_API_KEY) makes the
    // cloud fallback a SILENT no-op — every primary LLM failure then falls
    // straight to lossy truncation with no log. Emit one WARN per process so
    // "fallback never runs" is diagnosable instead of invisible.
    if (!cloudFallbackDisabledLogged) {
      cloudFallbackDisabledLogged = true;
      logger.warn('Cloud condensation fallback DISABLED — FALLBACK_API_KEY (or ZAI_API_KEY) not set in env; primary LLM failures will truncate instead of falling back to cloud', {
        fbModel: getFallbackLLMModelId(),
      });
    }
    return null;
  }
  if (attemptTimeoutMs === null) {
    // #2719 borne (ai-01 arbitration 27/09): the condensation PASS deadline is
    // exhausted — starting this attempt would push the append that pays for it past
    // the client timeout (180s measured, intercom-append-timeout.md), turning a slow
    // fallback into an expired append the agent retries blindly. Refuse BEFORE any
    // traffic; non-retryable by construction (backoff cannot create budget).
    return { ok: false, retryable: false, error: 'budget-exhausted (condensation pass deadline)', elapsedMs: 0, model: fbModel };
  }
  const fbStart = Date.now();
  try {
    let content: string | null | undefined;
    let finishReason: string | null | undefined;
    // #4434 G2: tokens of the answered response, whatever the tier does with the
    // content afterwards (delivered, guard-rejected or empty — the input is spent
    // either way). Unset when the provider omits `usage`.
    let responseUsage: LLMTokenUsage | undefined;
    if (fallbackApiFormat() === 'anthropic') {
      // #3962 piste 4 (user 22/10: the fleet's rescue is claudish under its Sonnet
      // role, which has its own failover cascade): Anthropic /v1/messages route. The
      // role names are served by a thinking backend (glm-5.3, measured 22-23/10): its
      // reasoning spends the token budget before any text (0 text at 1500 tokens), and
      // `/no_think` is not honoured through the role. `thinking: disabled` is, on this
      // route only: on a real 33 KB archive at 7200 tokens, 10.5 s with thinking
      // disabled vs 37.9 s with it (chat-completions route: 31 s). Only `text` blocks
      // are kept. Same client: same key (claudish accepts the Bearer header), base URL,
      // per-request timeout and SDK error classes — isRetryableFallbackError and the
      // retry/chain loop below apply unchanged.
      const message = await fallbackClient.post<unknown, AnthropicMessageResponse>('/messages', {
        body: {
          model: fbModel,
          system: systemPrompt,
          messages: [{ role: 'user', content: userPrompt }],
          max_tokens: opts.maxTokens,
          temperature: opts.temperature,
          thinking: { type: 'disabled' },
        },
        headers: { 'anthropic-version': '2023-06-01', ...claudishAttributionHeaders() },
        timeout: attemptTimeoutMs,
      });
      content = extractAnthropicText(message);
      finishReason = message?.stop_reason;
      responseUsage = anthropicUsageToTokenUsage(message?.usage);
    } else {
      // gpt-5 / o-series reasoning models reject `max_tokens` (require
      // `max_completion_tokens`) and any `temperature` != 1. Classic OpenAI-compat /
      // GLM / Qwen models use `max_tokens` + `temperature` and honour `/no_think`.
      const isReasoningModel = /^(gpt-5|o[1-9])/i.test(fbModel);
      const response = await fallbackClient.chat.completions.create(
        isReasoningModel
          ? {
              model: fbModel,
              messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userPrompt },
              ],
              max_completion_tokens: opts.maxTokens,
            }
          : {
              model: fbModel,
              messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: '/no_think\n' + userPrompt },
              ],
              max_tokens: opts.maxTokens,
              temperature: opts.temperature,
              // #3962: claudish honours `enable_thinking: false` on this route (GLM
              // today, DeepSeek after claudish#612). A thinking backend spends the
              // output budget before emitting any text, which the empty-content
              // branch below reads as a 0-byte completion and hands to the next
              // model. Measured on the hub, 23/10: deepseek-v4-flash answers 200
              // with and without the field, 92 chars of `reasoning_content` without
              // it, none with it. `/no_think` stays in the prompt — the same route
              // accepts it and it costs nothing.
              ...{ enable_thinking: false },
            },
        // #2719 borne: per-request timeout override — prompt-proportional and
        // deadline-clamped (computeFallbackAttemptTimeoutMs), so the singleton's
        // constructor default never gates this call.
        { timeout: attemptTimeoutMs, headers: claudishAttributionHeaders() },
      );
      content = response.choices[0]?.message?.content;
      finishReason = response.choices[0]?.finish_reason;
      responseUsage = chatUsageToTokenUsage(response.usage);
    }
    const elapsedMs = Date.now() - fbStart;
    if (content && isBudgetTruncatedFinish(finishReason)) {
      // A cut completion is never a summary or a status: hand it to the next model of
      // the chain. Non-retryable, same regime as empty-content: the same model with the
      // same budget would stop at the same place.
      logger.warn('#2719 cloud fallback stopped on its output budget — moving to the next model', {
        fbModel, finishReason, contentLength: content.length, elapsed: `${elapsedMs}ms`,
      });
      // #4872 (decision 2): the cut text is no longer dropped here — it is carried
      // back to the chain, which weighs it as a candidate. Still NOT ok: a cut
      // completion is never the summary.
      return { ok: false, retryable: false, error: `truncated (finish_reason=${finishReason}, ${content.length} chars)`, elapsedMs, model: fbModel, usage: responseUsage, truncatedContent: content };
    }
    if (!content) {
      logger.warn('#2719 cloud fallback returned empty content', { fbModel, elapsed: `${elapsedMs}ms` });
      // #2719 discriminant fix (2026-09-19, po-2024 spec from the po-2027 datapoint):
      // return a stamped NON-RETRYABLE error instead of the null "unconfigured" shape,
      // so the archive frontmatter distinguishes "cloud answered 200 with no content"
      // from "cloud never configured in this process". Retry stays disabled (#3011):
      // an empty body is a SUCCESSFUL HTTP round-trip — the model chose to emit
      // nothing, and a backoff is unlikely to change that (contrast with 429/5xx
      // where the transport itself was rejected and retrying may heal).
      return { ok: false, retryable: false, error: 'empty-content (HTTP 200, 0-byte completion)', elapsedMs, model: fbModel, usage: responseUsage };
    }
    logger.info('#2719 cloud fallback condensation succeeded', {
      fbModel,
      elapsed: `${elapsedMs}ms`,
      sizeKB: `${(Buffer.byteLength(content, 'utf8') / 1024).toFixed(1)}KB`,
      finishReason: finishReason ?? 'unreported',
      // #4434 G2: per-call token volume — the measure the cost accounting reads.
      usage: responseUsage ?? 'unreported',
    });
    return { ok: true, content, elapsedMs, model: fbModel, usage: responseUsage };
  } catch (error: unknown) {
    const errStr = safeErrorString(error);
    const elapsedMs = Date.now() - fbStart;
    const retryable = isRetryableFallbackError(error);
    logger.error('#2719 cloud fallback condensation failed', { fbModel, error: truncateError(errStr), retryable, elapsed: `${elapsedMs}ms` });
    return { ok: false, retryable, error: truncateError(errStr), elapsedMs, model: fbModel };
  }
}

/**
 * #2719 (22/09): the cloud tier's model CHAIN. `FALLBACK_LLM_MODEL_ID` accepts a
 * comma-separated list (e.g. `glm-5.3-flash,deepseek-v4-flash` against the hub): each
 * model is tried in order and the next one takes over on ANY failure of the
 * previous — including an empty 200 body, a timeout or a quota error, which a
 * single-model tier could only turn into truncation. The next model only survives
 * a quota if it sits with ANOTHER provider: on the hub, `claude-sonnet-*` names are
 * served by glm-5.3 (measured 22/09). A single value behaves exactly as before.
 *
 * #5705: the `.env` refresh runs BEFORE the snapshot (same stat-guarded refresh
 * the client getters run, #4095). It used to run only later, when
 * getFallbackChatOpenAIClient() built the client — so a chain snapshotted at the
 * loop head kept the pre-rewrite value for the whole first attempt (po-2026,
 * 23/12 16:28Z: the status leg read glm-5.4 / qwen3.8-flash while `.env` already
 * held deepseek-flash,claude-sonnet-5-5).
 */
function getFallbackModelChain(): string[] {
  refreshChatKeyEnvIfChanged();
  const models = getFallbackLLMModelId().split(',').map(m => m.trim()).filter(Boolean);
  return models.length > 0 ? models : [getFallbackLLMModelId()];
}

/**
 * #2998: Cloud condensation with retry on transient errors (429/5xx).
 * Wraps cloudCondenseOnce with up to FB_MAX_ATTEMPTS attempts and exponential
 * backoff on the first model of the chain; every next model gets ONE attempt
 * (#2719): the chain already is the retry, and three attempts per model would
 * multiply the worst-case wait by the chain length. Returns the first successful
 * result, the errors of every model tried (if all failed), or null when the
 * fallback is unconfigured.
 */
export async function cloudCondenseWithRetry(
  systemPrompt: string,
  userPrompt: string,
  opts: {
    maxTokens: number;
    temperature: number;
    passDeadlineMs?: number;
    // #3962 grain (h) (ai-01 dispatch 25/10): optional content guard, run per model
    // INSIDE the chain. Returns a rejection reason, or null for accepted content.
    // Guard-rejected content is a NON-RETRYABLE per-model failure — the chain moves
    // to the next model instead of the pass ending in truncation while a working
    // rescue model sits untried behind it.
    validate?: (content: string) => string | null;
    // #4872 (decision 1, ai-01 28/11 03:56Z): the byte cap the caller enforces.
    // Only the size guard passes it — the pass condensers do not, and their
    // behaviour is unchanged (no over-cap concept there).
    maxSizeBytes?: number;
    // #4872 (decision 1): the SECOND, tighter pass handed to the model that just
    // answered without converging (over the cap, or cut by its own output budget)
    // — the same model, the same input, a shorter target. Undefined = the chain
    // keeps its historical order (the answer is simply returned to the caller).
    tightenedPass?: { systemPrompt: string; maxTokens: number };
    // #4872 (30/11, ai-01:vllm): corrective passes on the model's OWN complete
    // answer. A complete answer that is still over the cap is re-fed to the same
    // model under a contract computed from its measured overshoot (see
    // guardCorrectiveContract), up to `maxPasses` times. Undefined = no corrective
    // pass (the pass condensers, the Status guard, and `CONDENSE_TIGHTER_PASS=0`).
    corrective?: {
      maxPasses: number;
      maxTokens: number;
      promptFor: (answer: string) => string | null;
    };
    // #4872 (b): the guard's process stamp (pid + served vintage), so the lines
    // this chain writes for the guard carry it like the guard's own lines do.
    provenance?: string;
  },
): Promise<
  | { content: string; elapsedMs: number; model: string; usage?: LLMTokenUsage; viaTightenedPass?: boolean; viaCorrectivePass?: number; viaLightTrim?: boolean }
  | { error: string; attempts: number; usage?: LLMTokenUsage; candidates?: { content: string; model: string; cut: boolean }[] }
  | null
> {
  const modelErrors: string[] = [];
  let attempts = 0;
  // #4872 (decision 2): the answers that did not converge under the cap (over it,
  // or cut by a model's own output budget) and passed the caller's guard, carried
  // back as CANDIDATES. The caller decides whether one of them becomes its best
  // candidate (it must be smaller).
  const candidates: { content: string; model: string; cut: boolean }[] = [];
  // #4434 G2 (review 13/11): ACCUMULATED tokens of every answered cloud response,
  // across models and retries — a chain that fails entirely still reports all it
  // billed (empty 200s included), not just the last round-trip.
  let answeredUsageTotal: LLMTokenUsage | undefined;
  // #2719 borne: computed once — the prompt size is fixed for the whole retry/chain.
  const promptBytes = Buffer.byteLength(systemPrompt + userPrompt, 'utf8');
  // #5705: the chain is re-read after the `.env` refresh at EVERY attempt, never
  // snapshotted for the whole pass (see getFallbackModelChain). The model to call is
  // the first one of the CURRENT chain that has not had its turn: a rewrite mid-pass
  // starts at the head of the new chain, whatever its length.
  const spent = new Set<string>();
  const nextUnspentModel = () => getFallbackModelChain().find(m => !spent.has(m));
  let candidateModel = nextUnspentModel();
  budgetExhausted: while (candidateModel !== undefined) {
    let fbModel: string = candidateModel;
    const maxAttempts = spent.size === 0 ? FB_MAX_ATTEMPTS : 1;
    let lastError: string | undefined;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const current = nextUnspentModel();
      if (current !== undefined && current !== fbModel) {
        // The rewrite landed during the backoff: the old model has had its turn.
        if (lastError) modelErrors.push(`${fbModel}: ${lastError}`);
        lastError = undefined;
        spent.add(fbModel);
        fbModel = current;
      }
      // Per-attempt recompute: the deadline shrinks as time passes (retries, backoffs,
      // previous chain models), so a late attempt gets only what the pass has left.
      const attemptTimeoutMs = computeFallbackAttemptTimeoutMs(promptBytes, opts.passDeadlineMs);
      if (attemptTimeoutMs === null) {
        attempts++;
        lastError = 'budget-exhausted (condensation pass deadline)';
        modelErrors.push(`${fbModel}: ${lastError}`);
        break budgetExhausted; // no model in the chain has budget left — stop, don't traffic
      }
      const result = await cloudCondenseOnce(systemPrompt, userPrompt, opts, fbModel, attemptTimeoutMs);
      if (result === null) return null; // unconfigured (empty content is a stamped non-retryable error since the #2719 discriminant fix)

      // #4872 (decisions 1 + 2, ai-01 28/11 03:56Z) — this regime applies to the
      // SIZE GUARD's chain only (`tightenedPass` defined); the pass condensers keep
      // their historical order. An answer that did NOT converge under the cap is of
      // two kinds: a completion OVER the cap, or a completion CUT by the model's own
      // output budget (it still answered — measured on po-2028, 29/11: 54 % of the
      // windows). Both get the same treatment: it must pass the caller's guard (a
      // section-dropping answer is a per-model failure, G7a-3 — and a tighter pass
      // would only drop more), then it becomes a CANDIDATE for the caller's floor
      // (decision 2) and its model gets ONE tighter pass before the chain moves on
      // (decision 1).
      const answerText = result.ok ? result.content : result.truncatedContent;
      const overCap = result.ok
        && opts.maxSizeBytes !== undefined
        && Buffer.byteLength(result.content, 'utf8') > opts.maxSizeBytes;
      const needsTightening = opts.tightenedPass !== undefined
        && answerText !== undefined
        && (!result.ok || overCap);
      if ((opts.tightenedPass !== undefined || opts.corrective !== undefined) && answerText !== undefined) {
        const answerReason = opts.validate ? opts.validate(answerText) : null;
        if (answerReason !== null) {
          // A guard-rejected answer is a per-model failure (same regime as #3962) —
          // and NO tighter pass: a more aggressive condensation drops more sections.
          attempts++;
          lastError = `guard-rejected (${answerReason})`;
          if (result.usage) answeredUsageTotal = addTokenUsage(answeredUsageTotal, result.usage);
          logger.warn(`#4872 cloud answer rejected by the caller guard — not a candidate, no tighter pass${opts.provenance ? ' ' + opts.provenance : ''}`, {
            model: result.model, reason: answerReason, contentLength: answerText.length, cut: !result.ok,
            ...(opts.provenance ? { prov: opts.provenance } : {}),
          });
          break; // the chain is the retry
        }
        if (needsTightening || (opts.corrective !== undefined && !result.ok)) {
          // Decision 2: the answer is weighed as a candidate — the caller decides
          // (it must be smaller than what the caller already has).
          candidates.push({ content: answerText, model: result.model, cut: !result.ok });
        }
      }

      // #5930 (2): a COMPLETE, guard-valid answer that overshoots the cap by a
      // LIGHT margin (isLightCapOvershoot — measured on 180 real answers) is
      // brought under it here by dropping whole bullets: no corrective pass, no
      // tighter pass, no new model call. When whole bullets cannot get under the
      // cap (prose answer, protected blocks alone over the cap) this does
      // nothing and the historical passes below keep their turn.
      if (result.ok && overCap && opts.maxSizeBytes !== undefined
        && isLightCapOvershoot(Buffer.byteLength(result.content, 'utf8'), opts.maxSizeBytes)) {
        const lightReason = (opts.tightenedPass !== undefined || opts.corrective !== undefined)
          ? null // the guard block above already validated this answer
          : (opts.validate ? opts.validate(result.content) : null);
        if (lightReason === null) {
          const trimmed = trimBulletsToCap(result.content, opts.maxSizeBytes);
          if (trimmed !== null) {
            logger.info(`#5930 light overshoot — whole bullets removed, no new model call${opts.provenance ? ' ' + opts.provenance : ''}`, {
              model: result.model,
              beforeKB: `${(Buffer.byteLength(result.content, 'utf8') / 1024).toFixed(1)}KB`,
              afterKB: `${(Buffer.byteLength(trimmed, 'utf8') / 1024).toFixed(1)}KB`,
              capKB: `${(opts.maxSizeBytes / 1024).toFixed(1)}KB`,
              ...(opts.provenance ? { prov: opts.provenance } : {}),
            });
            const usage = result.usage ? addTokenUsage(answeredUsageTotal, result.usage) : answeredUsageTotal;
            return {
              content: trimmed, elapsedMs: result.elapsedMs, model: result.model,
              ...(usage ? { usage } : {}), viaLightTrim: true,
            };
          }
        }
      }

      // #4872 (30/11, ai-01:vllm — measured, see bulletContractFor): a COMPLETE,
      // guard-valid answer that is still over the cap gets corrective passes on its
      // OWN text — the same model, a contract computed from the measured overshoot
      // — before the chain moves on. A pass that does not shrink the answer by 10 %
      // makes this model a non-converger (measured: deepseek-flash once returned
      // its input verbatim); the smallest complete answer stays a candidate for the
      // caller's floor. The output never ends mid-sentence on a converged pass.
      if (opts.corrective !== undefined && opts.maxSizeBytes !== undefined && result.ok && overCap) {
        const cap = opts.maxSizeBytes;
        const prov = opts.provenance ? ' ' + opts.provenance : '';
        let answer = result;
        let pass = 0;
        attempts++; // the first answer was a round-trip (review ms#2035, po-2025:claudish)
        let usageTotal = result.usage ? addTokenUsage(answeredUsageTotal, result.usage) : answeredUsageTotal;
        while (pass < opts.corrective.maxPasses && Buffer.byteLength(answer.content, 'utf8') > cap) {
          const previousSize = Buffer.byteLength(answer.content, 'utf8');
          const nextPrompt = opts.corrective.promptFor(answer.content);
          if (nextPrompt === null) {
            logger.warn(`#4872 corrective pass skipped — the answer is no longer bullet-structured, moving to the next model${prov}`, {
              model: answer.model, ...(opts.provenance ? { prov: opts.provenance } : {}),
            });
            break;
          }
          const nextTimeoutMs = computeFallbackAttemptTimeoutMs(
            Buffer.byteLength(nextPrompt + answer.content, 'utf8'), opts.passDeadlineMs);
          if (nextTimeoutMs === null) {
            logger.warn(`#4872 corrective pass refused — the pass deadline left no budget${prov}`, {
              model: answer.model, ...(opts.provenance ? { prov: opts.provenance } : {}),
            });
            break;
          }
          const next = await cloudCondenseOnce(
            nextPrompt, answer.content,
            { maxTokens: opts.corrective.maxTokens, temperature: opts.temperature },
            fbModel, nextTimeoutMs);
          attempts++;
          pass++;
          if (next === null) break;
          if (next.usage) usageTotal = addTokenUsage(usageTotal, next.usage);
          if (!next.ok) {
            logger.warn(`#4872 corrective pass did not complete — moving to the next model${prov}`, {
              model: next.model, pass, error: next.error, ...(opts.provenance ? { prov: opts.provenance } : {}),
            });
            break;
          }
          const nextSize = Buffer.byteLength(next.content, 'utf8');
          const nextReason = opts.validate ? opts.validate(next.content) : null;
          if (nextReason !== null) {
            logger.warn(`#4872 corrective pass rejected by the caller guard — the previous answer stays the candidate${prov}`, {
              model: next.model, pass, reason: nextReason, ...(opts.provenance ? { prov: opts.provenance } : {}),
            });
            break;
          }
          if (nextSize <= cap) {
            logger.info(`#4872 corrective pass condensed under cap${prov}`, {
              model: next.model, pass, afterKB: `${(nextSize / 1024).toFixed(1)}KB`, capKB: `${(cap / 1024).toFixed(1)}KB`,
              ...(opts.provenance ? { prov: opts.provenance } : {}),
            });
            return {
              content: next.content, elapsedMs: next.elapsedMs, model: next.model,
              usage: usageTotal, viaCorrectivePass: pass,
            };
          }
          logger.info(`#4872 corrective pass still over the cap${prov}`, {
            model: next.model, pass, beforeKB: `${(previousSize / 1024).toFixed(1)}KB`, afterKB: `${(nextSize / 1024).toFixed(1)}KB`, capKB: `${(cap / 1024).toFixed(1)}KB`,
            ...(opts.provenance ? { prov: opts.provenance } : {}),
          });
          if (nextSize >= previousSize * 0.9) {
            logger.warn(`#4872 corrective pass did not shrink the answer by 10 % — non-converger, moving to the next model${prov}`, {
              model: next.model, pass, ...(opts.provenance ? { prov: opts.provenance } : {}),
            });
            if (nextSize < previousSize) answer = next;
            break;
          }
          answer = next;
        }
        candidates.push({ content: answer.content, model: answer.model, cut: false });
        // #4434 G2: this model billed its first answer and every corrective pass —
        // fold them back on EVERY exit that hands off, or the next model's success
        // (and a chain that fails entirely) under-reports what was spent.
        answeredUsageTotal = usageTotal;
        lastError = `not converged under the cap after ${pass} corrective pass(es)`;
        break; // the chain is the retry: the next model takes over
      }

      // #4872 (decision 1): a model that answered but did NOT converge under the cap
      // (answered over the cap, or was cut by its own budget) gets ONE tighter pass
      // — the same model, the same input, a shorter target — BEFORE the chain moves
      // to the next model. Measured on po-2028 (29/11 12:34Z): 49 % of the windows
      // had a cloud answer above the cap and 54 % a cut answer; both went straight
      // to the slow local primary, which failed in 100 % of the windows.
      if (needsTightening) {
        const answerSize = Buffer.byteLength(answerText!, 'utf8');
        // The missing line of the closure measurement (po-2028, 29/11): a cloud
        // answer that is NOT under the cap used to be invisible in the journals.
        logger.warn(`#4872 cloud answered but not under the cap — one tighter pass to the same model (${result.ok ? 'over the cap' : 'cut by the output budget'})${opts.provenance ? ' ' + opts.provenance : ''}`, {
          model: result.model,
          afterKB: `${(answerSize / 1024).toFixed(1)}KB`,
          capKB: opts.maxSizeBytes !== undefined ? `${(opts.maxSizeBytes / 1024).toFixed(1)}KB` : 'unreported',
          ratio: opts.maxSizeBytes !== undefined ? (answerSize / opts.maxSizeBytes).toFixed(2) : 'unreported',
          cut: !result.ok,
          ...(opts.provenance ? { prov: opts.provenance } : {}),
        });
        // #4434 G2: the first answer is BILLED — account it before the tighter
        // pass, so a chain that fails overall still reports everything it spent.
        if (result.usage) answeredUsageTotal = addTokenUsage(answeredUsageTotal, result.usage);
        // The deadline shrinks as the pass spends time — recompute for the 2nd call,
        // on the TIGHTER prompt's own size (it is not the first prompt's size).
        const tightPromptBytes = Buffer.byteLength(opts.tightenedPass!.systemPrompt + userPrompt, 'utf8');
        const tightTimeoutMs = computeFallbackAttemptTimeoutMs(tightPromptBytes, opts.passDeadlineMs);
        const tight = tightTimeoutMs === null
          ? null
          : await cloudCondenseOnce(
            opts.tightenedPass!.systemPrompt,
            userPrompt,
            { maxTokens: opts.tightenedPass!.maxTokens, temperature: opts.temperature },
            fbModel,
            tightTimeoutMs,
          );
        attempts++; // the first answer was a round-trip
        if (tight !== null) {
          attempts++; // the tighter pass is another round-trip
          if (tight.usage) answeredUsageTotal = addTokenUsage(answeredUsageTotal, tight.usage);
        }
        if (tight === null) {
          logger.warn(`#4872 tighter pass refused — the pass deadline left no budget${opts.provenance ? ' ' + opts.provenance : ''}`, {
            model: fbModel,
            ...(opts.provenance ? { prov: opts.provenance } : {}),
          });
        } else if (tight.ok) {
          const tightSize = Buffer.byteLength(tight.content, 'utf8');
          const tightReason = opts.validate ? opts.validate(tight.content) : null;
          if (tightReason === null && (opts.maxSizeBytes === undefined || tightSize <= opts.maxSizeBytes)) {
            // The tighter pass converged: this model's answer IS the output.
            return {
              content: tight.content, elapsedMs: tight.elapsedMs, model: tight.model,
              usage: answeredUsageTotal, viaTightenedPass: true,
            };
          }
          // Still over the cap but guard-valid: a smaller candidate than the first
          // answer, for the caller's floor.
          if (tightReason === null) candidates.push({ content: tight.content, model: tight.model, cut: false });
          logger.warn(`#4872 tighter pass did not converge under the cap — moving to the next model${opts.provenance ? ' ' + opts.provenance : ''}`, {
            model: tight.model,
            afterKB: `${(tightSize / 1024).toFixed(1)}KB`,
            capKB: opts.maxSizeBytes !== undefined ? `${(opts.maxSizeBytes / 1024).toFixed(1)}KB` : 'unreported',
            reason: tightReason ?? 'over-cap',
            ...(opts.provenance ? { prov: opts.provenance } : {}),
          });
        } else if (tight.truncatedContent !== undefined) {
          const cutReason = opts.validate ? opts.validate(tight.truncatedContent) : null;
          if (cutReason === null) candidates.push({ content: tight.truncatedContent, model: tight.model, cut: true });
        }
        // This model has had its turn: it answered, the tighter pass did not converge.
        lastError = 'not converged under the cap after the tighter pass';
        break; // the chain is the retry: the next model takes over
      }

      if (result.ok) {
        // #3962 grain (h): an HTTP-200 content the caller's guard will reject must be
        // treated as a per-model FAILURE here, while the next model in the chain is
        // still reachable. Incident 25/10 22:03Z: the status guard ran only after the
        // chain returned, rejected deepseek-v4-flash's 347-char status (vs 15,437
        // previous) and the pass truncated — claude-sonnet-5-5, second in
        // FALLBACK_LLM_MODEL_ID, was never tried. Non-retryable, same regime as
        // empty-content: the model chose this content, a backoff won't change it.
        const guardReason = opts.validate ? opts.validate(result.content) : null;
        if (guardReason !== null) {
          attempts++;
          lastError = `guard-rejected (${guardReason})`;
          if (result.usage) answeredUsageTotal = addTokenUsage(answeredUsageTotal, result.usage);
          logger.warn('#3962 cloud fallback content rejected by the caller guard — moving to the next model', {
            model: result.model,
            reason: guardReason,
            contentLength: result.content.length,
            elapsed: `${result.elapsedMs}ms`,
          });
          break; // the chain is the retry
        }
        // #4434 G5 (ai-01, 14/11): the SUCCESS path must also report what the chain
        // already billed. Model A answers with a usage then the guard rejects it (:938
        // folds it into answeredUsageTotal); model B succeeds — returning B's object
        // untouched dropped A's tokens, contradicting the JSDoc ("every response that
        // tier ANSWERED"). Keep the historical shape when nothing was accumulated.
        const successUsage = result.usage
          ? addTokenUsage(answeredUsageTotal, result.usage)
          : answeredUsageTotal;
        return successUsage ? { ...result, usage: successUsage } : result;
      }
      attempts++;
      lastError = result.error;
      if (result.usage) answeredUsageTotal = addTokenUsage(answeredUsageTotal, result.usage);
      if (!result.retryable || attempt >= maxAttempts) break;
      const backoff = FB_INITIAL_BACKOFF_MS * Math.pow(2, attempt - 1);
      logger.info(`#2998 cloud fallback retrying in ${backoff}ms (attempt ${attempt}/${maxAttempts})`, {
        model: result.model, error: result.error,
      });
      await new Promise(resolve => setTimeout(resolve, backoff));
    }
    modelErrors.push(`${fbModel}: ${lastError ?? 'unknown error'}`);
    spent.add(fbModel);
    candidateModel = nextUnspentModel();
  }
  // A single-model chain keeps its historical error shape (no model prefix).
  const error = modelErrors.length === 1
    ? modelErrors[0].slice(modelErrors[0].indexOf(': ') + 2)
    : modelErrors.join(' | ');
  return { error, attempts, usage: answeredUsageTotal, ...(candidates.length > 0 ? { candidates } : {}) };
}

/**
 * Stats-aware wrapper around cloudCondenseWithRetry for the LLMCallResult condensers
 * (generateLLMSummary / generateStatusUpdate). On fallback success, stamps the fallback
 * fields + 'ok-with-fallback' outcome and returns the result; otherwise returns null so
 * the caller returns its original primary-failure result (and its diagnostic stats) unchanged.
 *
 * #2998: On fallback failure, stamps `fallbackAttempted` + `fallbackError` in stats so
 * the diagnostic distinguishes "fallback unconfigured" from "fallback attempted but rejected".
 */
async function tryCloudCondenseFallback(
  systemPrompt: string,
  userPrompt: string,
  opts: { maxTokens: number; temperature: number; passDeadlineMs?: number; validate?: (content: string) => string | null },
  stats: LLMCallStats,
  callStart: number,
): Promise<LLMCallResult | null> {
  const fb = await cloudCondenseWithRetry(systemPrompt, userPrompt, opts);
  if (fb && 'content' in fb) {
    stats.fallbackUsed = true;
    stats.fallbackModel = fb.model;
    stats.fallbackElapsedMs = fb.elapsedMs;
    // #4434 G2: tokens of the cloud tier's answered response, when reported.
    if (fb.usage) stats.fallbackTokens = fb.usage;
    stats.finalOutcome = 'ok-with-fallback';
    stats.elapsedMs = Date.now() - callStart;
    return { content: fb.content, stats };
  }
  // #2998: record fallback failure so diagnostics can distinguish "unconfigured"
  // (fb === null) from "attempted but rejected" (fb has error).
  if (fb && 'error' in fb) {
    stats.fallbackAttempted = true;
    stats.fallbackError = fb.error;
    // #4434 G2: an answered-but-rejected cloud response still spent tokens (empty
    // 200s, guard-rejected content) — stamp them so the 24h cost measure sees the
    // failed round-trips too, not only the salvaged ones.
    if (fb.usage) stats.fallbackTokens = fb.usage;
  }
  return null;
}

/**
 * #2719: result of a call whose primary was skipped (circuit breaker open) and whose
 * cloud tier did not deliver. Says WHY in `lastError` — without it the notice read
 * "circuit-open (0 attempts, 0s)" and named no cause.
 */
function circuitOpenFailure(stats: LLMCallStats, callStart: number): LLMCallResult {
  stats.elapsedMs = Date.now() - callStart;
  stats.lastError = 'primary skipped (circuit breaker open)'
    + (stats.fallbackError ? `; cloud: ${stats.fallbackError}` : '; cloud tier unconfigured');
  return { content: null, stats };
}

// Dedup window for [ERROR] CONDENSATION CANCELLED system messages (prevent loop
// when LLM is down and every append re-triggers a failed condensation).
// 2026-04-20: bumped 5min → 20min. A single append triggers up to 2 condense
// passes (preemptive + reactive). Each pass can burn several minutes in LLM
// retries when Qwen thinking mode eats max_tokens on a 40KB prompt. With a
// 5min window, the 2nd pass fell outside and injected a 2nd error message →
// archivedCount went to -2 (math correct, semantics broken). 20min covers both
// passes even under worst-case LLM latency while still allowing legitimate
// retries after a user-driven restart of the MCP / LLM endpoint.
const CONDENSATION_ERROR_DEDUP_MS = 20 * 60 * 1000; // 20 minutes

// #1792: Circuit breaker for condensation LLM calls. When the LLM endpoint is
// down, repeated LLM retries (3× per condense pass, ~69s each) waste time and
// the dashboard keeps growing (error messages add to bloat). After N consecutive
// failures, switch to truncation-only mode (no LLM), auto-reset after cooldown.
const CONDENSE_CB_OPEN_THRESHOLD = 3;   // Open after 3 consecutive LLM failures
const CONDENSE_CB_RESET_TTL_MS = 30 * 60 * 1000; // 30 min cooldown before retrying LLM

interface CondenseCircuitBreaker {
  consecutiveFailures: number;
  lastFailureTime: number;
  isOpen: boolean;
}

const condenseCB: CondenseCircuitBreaker = {
  consecutiveFailures: 0,
  lastFailureTime: 0,
  isOpen: false,
};

/**
 * #3962 piste 5: the breaker is HOST-shared, not process-local.
 *
 * Measured on ai-01 (22/10, build `cdd65a86`): with the primary hung, a
 * condensation salvaged by the cloud still took 2 min 07 s against a 180 s
 * client timeout, because almost every pass paid the full primary timeout
 * first. The in-memory breaker opens after 3 consecutive failures, but a host
 * runs dozens of RSM processes and each condenses rarely, so nearly none of
 * them ever reaches 3. Sharing one state file per primary endpoint means ONE
 * timeout opens the breaker for every process on the host, for the whole
 * cooldown — a hung primary then costs one timeout per host per window instead
 * of one per condensation.
 *
 * Fail-open by construction: an absent, unreadable or corrupt file is ignored
 * and the in-memory breaker keeps its historical behaviour. Writes are atomic
 * (`.tmp` + rename), so a reader never sees a half-written state.
 *
 * Path: `CONDENSE_CB_STATE_FILE` wins when set; under vitest the file is
 * per-process (parallel workers share `os.tmpdir()`, and a shared breaker
 * would let one test file open it for another); otherwise one file per primary
 * endpoint in `os.tmpdir()`.
 */
/**
 * Resolution order: explicit `CONDENSE_CB_STATE_FILE` (tests, ops pin), then a
 * per-pid file under vitest (parallel workers share `os.tmpdir()`), otherwise
 * one file per primary endpoint so every RSM process of the host shares one
 * breaker. Rationale in the block comment above.
 */
function condenseCBStateFile(): string {
  const explicit = process.env.CONDENSE_CB_STATE_FILE;
  if (explicit && explicit.trim()) return explicit.trim();
  const endpoint = (process.env.OPENAI_BASE_URL || 'default').trim().toLowerCase();
  const key = createHash('sha256').update(endpoint).digest('hex').slice(0, 12);
  // Under vitest the file carries the pid: parallel workers share os.tmpdir(),
  // and one test file opening the breaker for another would be a phantom failure.
  if (process.env.VITEST) return path.join(os.tmpdir(), `rsm-condense-cb-test-${process.pid}-${key}.json`);
  return path.join(os.tmpdir(), `rsm-condense-cb-${key}.json`);
}

/**
 * #4434 — les fichiers du breaker sous vitest sont par-pid à dessein (des
 * workers parallèles ne doivent pas partager un état), mais rien ne les
 * supprimait : 1 441 restes dans `%TEMP%` sur ai-01 et **639 sur po-2028**
 * (mesuré le 02/11). L'état ne vaut plus rien quand le worker est mort, donc
 * celui qui écrit supprime ses propres fichiers, et un balayage prend le relais
 * pour les workers tués avant leur hook de sortie.
 *
 * Le balayage ne reconnaît que l'infixe `-test-` : le fichier du breaker réel
 * (`rsm-condense-cb-<sha12>.json`) n'est jamais candidat, quel que soit son âge.
 */
export const CONDENSE_CB_TEST_FILE_PREFIX = 'rsm-condense-cb-test-';
/** Même seuil que `TMP_SWEEP_MIN_AGE_MS` (#4003) : un test vivant écrit ce fichier pour quelques ms. */
export const CONDENSE_CB_TEST_SWEEP_MIN_AGE_MS = 15 * 60_000;
const CONDENSE_CB_TEST_FILE_RE = /^rsm-condense-cb-test-(\d+)-[0-9a-f]+\.json(?:\.tmp-\d+)?$/;

// Fichiers écrits par CE process, supprimés à sa sortie. Au niveau module (et
// non par appel) pour qu'un seul hook couvre toutes les clés d'endpoint touchées.
const condenseCBOwnTestFiles = new Set<string>();
let condenseCBTestCleanupArmed = false;

/** Supprime les fichiers de test écrits par ce process. Idempotent, best-effort. */
function condenseCBCleanupOwnTestFiles(): string[] {
  const removed: string[] = [];
  for (const own of condenseCBOwnTestFiles) {
    for (const candidate of [own, `${own}.tmp-${process.pid}`]) {
      try {
        fsSync.rmSync(candidate, { force: true });
        removed.push(candidate);
      } catch {
        /* best-effort : un fichier déjà parti n'est pas une erreur */
      }
    }
    condenseCBOwnTestFiles.delete(own);
  }
  return removed;
}

function trackCondenseCBTestFile(file: string): void {
  if (!process.env.VITEST) return;
  condenseCBOwnTestFiles.add(file);
  if (condenseCBTestCleanupArmed) return;
  condenseCBTestCleanupArmed = true;
  // Une fois par process : retirer ce que les workers tués ont laissé, pour que
  // la fuite diminue au run suivant au lieu de ne jamais se résorber.
  sweepCondenseCbTestFiles();
  process.once('exit', () => {
    condenseCBCleanupOwnTestFiles();
  });
}

/**
 * Balayage des `rsm-condense-cb-test-<pid>-<key>.json` laissés par des workers
 * vitest morts avant leur hook. Un fichier n'est retiré que si les DEUX
 * conditions tiennent : plus vieux que `minAgeMs`, et le pid de son nom est
 * mort sur cette machine. Best-effort : ne lève jamais.
 */
export function sweepCondenseCbTestFiles(opts?: { minAgeMs?: number; dir?: string }): {
  swept: string[];
  skipped: string[];
} {
  const minAge = opts?.minAgeMs ?? CONDENSE_CB_TEST_SWEEP_MIN_AGE_MS;
  const dir = opts?.dir ?? os.tmpdir();
  const swept: string[] = [];
  const skipped: string[] = [];
  let entries: string[];
  try {
    entries = fsSync.readdirSync(dir);
  } catch {
    return { swept, skipped };
  }
  const now = Date.now();
  // #4554 — même découpe qu'au sweep des staging : on décide d'abord sur l'âge,
  // puis on lit l'identité des PID survivants en un seul lot.
  const owners: { name: string; full: string; pid: number; mtimeMs: number }[] = [];
  for (const name of entries) {
    const match = CONDENSE_CB_TEST_FILE_RE.exec(name);
    if (!match) continue;
    const full = path.join(dir, name);
    try {
      const mtimeMs = fsSync.statSync(full).mtimeMs;
      if (now - mtimeMs < minAge) {
        skipped.push(name);
        continue;
      }
      if (!isPidAlive(Number(match[1]))) {
        fsSync.rmSync(full, { force: true });
        swept.push(name);
        continue;
      }
      owners.push({ name, full, pid: Number(match[1]), mtimeMs });
    } catch {
      skipped.push(name);
    }
  }
  if (owners.length > 0) {
    const starts = __pidIdentityHooks.processStartTimesMs(owners.map((o) => o.pid));
    for (const o of owners) {
      if (!isPidRecycled(o.pid, o.mtimeMs, starts)) {
        skipped.push(o.name);
        continue;
      }
      try {
        fsSync.rmSync(o.full, { force: true });
        swept.push(o.name);
      } catch {
        skipped.push(o.name);
      }
    }
  }
  return { swept, skipped };
}

function condenseCBReadShared(): CondenseCircuitBreaker | null {
  try {
    const parsed = JSON.parse(fsSync.readFileSync(condenseCBStateFile(), 'utf8')) as Partial<CondenseCircuitBreaker>;
    if (
      typeof parsed?.consecutiveFailures !== 'number' ||
      typeof parsed?.lastFailureTime !== 'number' ||
      typeof parsed?.isOpen !== 'boolean'
    ) {
      return null;
    }
    const state: CondenseCircuitBreaker = {
      consecutiveFailures: parsed.consecutiveFailures,
      lastFailureTime: parsed.lastFailureTime,
      isOpen: parsed.isOpen,
    };
    // #3962 review: a stamp in the future (clock corrected backwards after a
    // write) keeps `Date.now() - lastFailureTime` negative, so the cooldown
    // never elapses and the breaker stays OPEN past any TTL. Clamp once and
    // republish: the cooldown then counts from the first read that saw the
    // skew, instead of from a wall clock the host may never reach again.
    if (state.lastFailureTime > Date.now()) {
      state.lastFailureTime = Date.now();
      condenseCBWriteShared(state);
    }
    return state;
  } catch {
    return null;
  }
}

// One WARN per failure episode, re-armed by the next successful write: total
// silence hides a persistently unwritable state file, a WARN per write would
// spam every condensation of every process on the host (#3962 review note).
let condenseCBWriteWarned = false;

function condenseCBWriteShared(state: CondenseCircuitBreaker): void {
  try {
    const file = condenseCBStateFile();
    trackCondenseCBTestFile(file);
    const tmp = `${file}.tmp-${process.pid}`;
    fsSync.writeFileSync(tmp, JSON.stringify(state), 'utf8');
    fsSync.renameSync(tmp, file);
    condenseCBWriteWarned = false;
  } catch (err) {
    // Breaker bookkeeping must never break a condensation pass.
    if (!condenseCBWriteWarned) {
      condenseCBWriteWarned = true;
      logger.warn('Condensation breaker state file unwritable — breaker stays process-local', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/** Adopt a state as this process's own (keeps the local view honest for logs/reset). */
function condenseCBAdopt(state: CondenseCircuitBreaker): void {
  condenseCB.consecutiveFailures = state.consecutiveFailures;
  condenseCB.lastFailureTime = state.lastFailureTime;
  condenseCB.isOpen = state.isOpen;
}

function condenseCBRecordFailure(): void {
  const shared = condenseCBReadShared();
  const base = shared ?? condenseCB;
  const next: CondenseCircuitBreaker = {
    consecutiveFailures: base.consecutiveFailures + 1,
    lastFailureTime: Date.now(),
    isOpen: false,
  };
  next.isOpen = next.consecutiveFailures >= CONDENSE_CB_OPEN_THRESHOLD;
  condenseCBAdopt(next);
  if (next.isOpen && !base.isOpen) {
    logger.warn('Condensation circuit breaker OPENED', {
      consecutiveFailures: next.consecutiveFailures,
      resetAfterMs: CONDENSE_CB_RESET_TTL_MS,
      shared: shared !== null,
    });
  }
  condenseCBWriteShared(next);
}

function condenseCBRecordSuccess(): void {
  if (condenseCB.consecutiveFailures > 0 || condenseCB.isOpen) {
    logger.info('Condensation circuit breaker RESET (LLM success)', {
      previousFailures: condenseCB.consecutiveFailures,
    });
  }
  const cleared: CondenseCircuitBreaker = { consecutiveFailures: 0, lastFailureTime: 0, isOpen: false };
  condenseCBAdopt(cleared);
  condenseCBWriteShared(cleared);
}

function condenseCBShouldBypass(): boolean {
  const shared = condenseCBReadShared();
  const state = shared ?? condenseCB;
  if (!state.isOpen) {
    // Another process may have reset the breaker while this one still held a
    // stale OPEN — the published state wins.
    if (shared) condenseCBAdopt(shared);
    return false;
  }
  // Auto-half-open after cooldown
  if (Date.now() - state.lastFailureTime > CONDENSE_CB_RESET_TTL_MS) {
    logger.info('Condensation circuit breaker HALF-OPEN (cooldown elapsed), retrying LLM');
    const cleared: CondenseCircuitBreaker = { consecutiveFailures: 0, lastFailureTime: 0, isOpen: false };
    condenseCBAdopt(cleared);
    condenseCBWriteShared(cleared);
    return false;
  }
  condenseCBAdopt(state);
  return true;
}

/**
 * Test-only surface (mirrors `resetCondenseCircuitBreaker`): the #3962 piste 5
 * suite drives two module instances through these to prove the state file is
 * what makes the breaker host-wide.
 */
export const __condenseBreakerHooks = {
  recordFailure: condenseCBRecordFailure,
  recordSuccess: condenseCBRecordSuccess,
  shouldBypass: condenseCBShouldBypass,
  stateFile: condenseCBStateFile,
  // #4434 : même routine que le hook de sortie — la suite l'appelle pour prouver
  // qu'aucun fichier ne survit, sans dépendre du timing de sortie du worker.
  cleanupOwnFiles: condenseCBCleanupOwnTestFiles,
};

/** Reset circuit breaker state (for testing). */
export function resetCondenseCircuitBreaker(): void {
  condenseCB.consecutiveFailures = 0;
  condenseCB.lastFailureTime = 0;
  condenseCB.isOpen = false;
  try {
    fsSync.unlinkSync(condenseCBStateFile());
  } catch {
    // No file to clear — the in-memory reset above is the whole state.
  }
}

// === Per-key mutex ===
//
// Prevents concurrent condensations/writes on the same dashboard key within
// this process. Without this, two concurrent append() calls that both detect
// the 50KB threshold will:
//   1. Both run condenseIntercom in parallel (two 3-min LLM calls)
//   2. Each write its own archive file (same source messages, different
//      timestamp) — producing duplicate archives
//   3. Race on writeDashboardFile, the second overwriting the first
//
// Cross-process / cross-machine races on GDrive are NOT solved here (that
// would require a file-based lock with stale detection, tracked separately).
const perKeyLocks = new Map<string, Promise<unknown>>();

/**
 * Serialize async operations per key.
 * Callers with the same key run one-at-a-time in arrival order.
 * Errors don't poison the chain: the next caller proceeds regardless.
 */
async function withKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = perKeyLocks.get(key) ?? Promise.resolve();
  // Chain: run fn() whether `previous` resolved or rejected
  const current = previous.then(() => fn(), () => fn());
  // Best-effort cleanup: remove from map once settled, if we're still the tail
  const stored = current.then(
    () => undefined,
    () => undefined
  ).finally(() => {
    if (perKeyLocks.get(key) === stored) {
      perKeyLocks.delete(key);
    }
  });
  perKeyLocks.set(key, stored);
  return current;
}

// Track custom messageIds for dashboard messages by key
// This ensures custom IDs are available across function boundaries
const pendingMessageIds = new Map<string, string>();

/**
 * #3537 §6.2 — verrou in-process sur DEUX clés (merge source → cible).
 * Ordre lexicographique FIXE : deux merges concurrents A→B et B→A acquièrent
 * dans le même ordre, sinon ils s'interbloqueraient chacun sur la clé que
 * l'autre tient.
 */
async function withTwoKeyLocks<T>(keyA: string, keyB: string, fn: () => Promise<T>): Promise<T> {
  if (keyA === keyB) return withKeyLock(keyA, fn);
  const [first, second] = [keyA, keyB].sort();
  return withKeyLock(first, () => withKeyLock(second, fn));
}

// #2464: Condensation loop prevention — hash cache.
// Before each condensation, compute SHA-256 of the messages that would be
// condensed (toArchive). If the hash matches the last successful condensation
// for this key, skip the LLM calls — the result would be identical.
// Prevents repeated condensation on unchanged content (3-4x per 30min observed).
const lastCondenseHash = new Map<string, string>();

// === Utilitaires ===

// #3537 §6.3 — normalisation des entrées de dérivation. Chaque règle ci-dessous
// répond à une classe de pollution mesurée dans le recensement des 61 clés
// (issue §4) ; les entrées propres passent inchangées (les règles sont des
// no-ops sur elles). Cas laissé DEHORS, délibérément : la casse (cf. 2026-05-23
// ci-dessous — lowercaser forkerait les clés case-preserved existantes) et le
// rewrite po-XXXX → myia-po-XXXX (convention flotte, pas une propriété du
// serveur ; réconcilier les clés EXISTANTES relève de l'action merge §6.2).

/**
 * Résidu d'encodage URL mesuré dans le recensement : '%3A' (deux-points de
 * l'adressage composé). Décodage VOLONTAIREMENT restreint à ce seul token —
 * un decodeURIComponent complet décoderait aussi des '%XX' littéraux
 * légitimes ('100%20' → espace), une classe de mutisation silencieuse sans
 * pollution mesurée derrière (revue #1134, suggestion mineure).
 */
function decodeUrlResidue(value: string): string {
  return value.replace(/%3A/gi, ':');
}

/**
 * Résidu de nom de fichier promu au rang de clé ('workspace-CoursIA.md.bak',
 * 'workspace-CoursIA-2.md.bak.c360') : retire les segments '.md' / '.bak' /
 * '.bak.<seg>' finaux, itérativement. Un nom légitime 'foo.md' est plié vers
 * 'foo' — normalisation voulue : '.md' n'est pas un nom de workspace, c'est le
 * reflet d'un caller qui a passé un chemin de FICHIER dashboard.
 */
function stripFilenameResidue(value: string): string {
  let out = value;
  for (;;) {
    if (/\.md$/i.test(out)) {
      out = out.slice(0, -3);
      continue;
    }
    const bak = out.match(/\.bak(\.[A-Za-z0-9]+)?$/i);
    if (bak) {
      out = out.slice(0, out.length - bak[0].length);
      continue;
    }
    return out;
  }
}

/** Suffixe plateforme-arch ('myia-po-2025-win32-x64' → 'myia-po-2025'). */
const PLATFORM_ARCH_SUFFIX = /-(?:win32|linux|darwin|freebsd|openbsd)-(?:x64|arm64|ia32|ppc64|s390x)$/;

function normalizeMachineIdInput(machineId: string): string {
  let value = decodeUrlResidue(machineId.trim());
  value = value.replace(PLATFORM_ARCH_SUFFIX, '');
  // Symétrie avec la branche workspace : le résidu '.md'/'.bak' n'a pas de
  // classe mesurée côté machine dans le recensement, mais le même caller qui
  // pollue un workspace polluerait un machineId — la garde est gratuite.
  return stripFilenameResidue(value);
}

function normalizeWorkspaceInput(workspace: string): string {
  const value = decodeUrlResidue(workspace.trim());
  // Formes composées portant un ':' — adressage RooSync 'machine:workspace'
  // ('myia-po-2025%3ACoursIA-2' mesuré dans le recensement) et lettres de
  // lecteur ('C:\...'). La composante utile est APRÈS le dernier ':' dans les
  // deux cas. Bonus Windows : un ':' est illégal dans un nom de fichier NTFS —
  // le garder produirait une clé impossible à matérialiser en fichier.
  const colon = value.lastIndexOf(':');
  if (colon !== -1) {
    return value.slice(colon + 1);
  }
  return value;
}

/**
 * #5139 — clé `machine` alias : refus fail-closed à l'écriture (volet 2 du
 * point 4 du 05/12 17:56Z).
 *
 * `buildDashboardKey('machine', …)` rend `machine-<id>` tel quel : un alias
 * court (`ai-01`), une graphie de casse (`MYIA-PO-2023`) ou une faute de
 * frappe (`myia-po-204`) créait une clé parasite à côté de la clé canonique
 * — 8 alias relevés le 05/12 dans le store, dont un écrit le 03/12 par un
 * processus qui écrivait encore `machineId: "ai-01"`.
 *
 * La garde refuse l'écriture et nomme la clé canonique dans le message :
 * fail-closed — un alias ne doit jamais écrire en silence. Mêmes actions que
 * la garde de workspace #5140 (`append` / `write` / `update`), avant
 * `buildDashboardKey` — donc avant les verrous et la redirection #3782 — et
 * avant le gate du stamp (#4135), pour que le refus nomme la clé canonique
 * quel que soit le stamp fourni.
 * `read` n'est pas concerné (filtre cross-machine légitime) ; `merge` /
 * `scrub` / `delete` restent des gestes opérateur : le volet 1 (inventaire +
 * `merge` des 8 paires existantes) doit rester possible.
 *
 * Admissibilité : la flotte (`FLEET_CANONICAL_MACHINES`, `ROO_FLEET_ROSTER`),
 * la machine locale du process et les entrées machine-entière de
 * `ROOSYNC_TRUSTED_CALLER_IDS` — exactement l'admissibilité du stamp
 * d'auteur (#5177) : un siège hors roster écrit son propre tableau, un
 * identifiant fantôme n'en crée pas.
 */
const MACHINE_KEY_PREFIX = 'machine-';

/** Alias court d'une machine de la flotte (`ai-01`, `po-2024`, `web2`). */
const SHORT_MACHINE_ALIAS = /^(?:ai-[0-9]+|po-[0-9]{4}|web[0-9]+)$/;

/** Id de machine que retient `buildDashboardKey` (le préfixe `machine-` en moins). */
export function foldedMachineId(machineId: string): string {
  const normalized = normalizeMachineIdInput(machineId);
  return normalized.startsWith(MACHINE_KEY_PREFIX)
    ? normalized.slice(MACHINE_KEY_PREFIX.length)
    : normalized;
}

export type MachineKeyRefusal =
  | {
      /** Alias ou graphie : la forme canonique se déduit sans ambiguïté. */
      form: 'alias';
      rawMachineId: string;
      /** Clé qui aurait été écrite. */
      refusedKey: string;
      /** Machine canonique de la flotte. */
      canonicalMachineId: string;
    }
  | {
      /** Aucune forme canonique ne se déduit (faute de frappe, id inconnu). */
      form: 'unknown';
      rawMachineId: string;
      refusedKey: string;
      /** Machines admissibles, pour que l'appelant choisisse. */
      knownMachineIds: string[];
    };

/**
 * Machines qu'une écriture de tableau `machine` peut cibler : la flotte, la
 * machine locale du process, les entrées machine-entière de
 * `ROOSYNC_TRUSTED_CALLER_IDS` (même admissibilité que le stamp d'auteur).
 */
export function machineIdsAdmissibleForKey(): Set<string> {
  return knownFleetMachines([
    getLocalMachineId(),
    ...(process.env.ROOSYNC_TRUSTED_CALLER_IDS ?? '')
      .split(',')
      .map((e) => e.trim())
      .filter((e) => e.length > 0 && !e.includes(':'))
      .map((e) => canonicalMachineId(e).toLowerCase()),
  ]);
}

/**
 * Verdict #5139 sur le `machineId` ciblé, ou `null` quand la clé s'écrit
 * sans refus (forme canonique exacte).
 *
 * - `alias` : la forme canonique se déduit sans ambiguïté (alias court,
 *   graphie de casse) — le message nomme la clé canonique ;
 * - `unknown` : rien ne se déduit (faute de frappe : `myia-po-204`) — le
 *   message nomme les machines admissibles, faute de clé canonique à
 *   proposer.
 */
export function machineKeyRefusal(
  rawMachineId: string,
  admissible: ReadonlySet<string>
): MachineKeyRefusal | null {
  const folded = foldedMachineId(rawMachineId);
  const id = folded.toLowerCase();
  const refusedKey = `${MACHINE_KEY_PREFIX}${folded}`;
  // Un nom vide n'est pas un alias : la garde de clé vide (#3537,
  // `createEmptyDashboard`) le refuse déjà, en lançant — ne pas le préempter.
  if (!folded) return null;
  const canonical = SHORT_MACHINE_ALIAS.test(id)
    ? `myia-${id}`
    : canonicalMachineId(id).toLowerCase();
  if (folded === canonical && admissible.has(canonical)) return null;
  if (admissible.has(canonical)) {
    return { form: 'alias', rawMachineId, refusedKey, canonicalMachineId: canonical };
  }
  return { form: 'unknown', rawMachineId, refusedKey, knownMachineIds: [...admissible].sort() };
}

/** Clé rendue par un refus #5139 : la canonique quand elle existe, la refusée sinon. */
export function machineKeyRefusalResultKey(refusal: MachineKeyRefusal): string {
  return refusal.form === 'alias'
    ? `${MACHINE_KEY_PREFIX}${refusal.canonicalMachineId}`
    : refusal.refusedKey;
}

/** Message de refus #5139 — la clé canonique y est nommée. */
export function machineKeyRefusalMessage(refusal: MachineKeyRefusal): string {
  if (refusal.form === 'alias') {
    const canonicalKey = `${MACHINE_KEY_PREFIX}${refusal.canonicalMachineId}`;
    return `⛔ REFUSÉ (#5139): machine '${refusal.rawMachineId}' est un alias de '${refusal.canonicalMachineId}' — l'écriture aurait créé la clé '${refusal.refusedKey}' ; écrire sur la clé canonique '${canonicalKey}'.`;
  }
  const known = refusal.knownMachineIds.join(', ');
  return `⛔ REFUSÉ (#5139): machine '${refusal.rawMachineId}' n'est pas une machine de la flotte (connues : ${known}) — l'écriture aurait créé la clé '${refusal.refusedKey}' ; écrire sur la clé canonique d'une machine connue.`;
}

export type AuthorMachineCheck =
  | { ok: true; value: string; corrected: boolean }
  | { ok: false; message: string };

/**
 * #5177 — normalise `author.machineId` avant son écriture.
 *
 * L'identité d'auteur était écrite telle quelle (`args.author`) : casse
 * fausse, préfixe doublé ou alias court forkait l'attribution de la lane
 * (`MYIA-PO-2023` vs `myia-po-2023`, `myia-po-2025:myia-po-2025:claudish` vs
 * `myia-po-2025`, `po-2024` vs `myia-po-2024` — 22 lignes, 14 clés, 7 sièges
 * sur 30 jours).
 *
 * Corrigé sans ambiguïté : trim / résidu URL / suffixe plateforme
 * (`normalizeMachineIdInput`, la fonction qui sert déjà à la cible), un
 * suffixe `machine:workspace` (la machine est avant le premier `:`), la casse,
 * les alias courts de la flotte (`po-2024`, `ai-01`, `web2` → `myia-…`). Ce
 * qui ne se ramène pas à une machine de la flotte (vide, chemin, id inconnu)
 * est REFUSÉ avec un message qui nomme le champ. Les lignes déjà stockées ne
 * sont jamais touchées.
 *
 * `extraKnown` : identités que le chemin appelant accepte déjà au-delà de la
 * flotte (la machine locale du process, les entrées machine-entière de
 * ROOSYNC_TRUSTED_CALLER_IDS — même admissibilité que le gate #4135) : un
 * harnais de test ou un siège-passerelle garde ses identités.
 */
export function normalizeAuthorMachineId(raw: string, extraKnown: Iterable<string> = []): AuthorMachineCheck {
  let value = normalizeMachineIdInput(raw);
  const colon = value.indexOf(':');
  if (colon !== -1) value = value.slice(0, colon);
  value = value.toLowerCase();
  if (/^(?:ai-[0-9]+|po-[0-9]{4}|web[0-9]+)$/.test(value)) value = `myia-${value}`;
  value = canonicalMachineId(value).toLowerCase();
  const known = knownFleetMachines(extraKnown);
  if (!known.has(value)) {
    return {
      ok: false,
      message:
        `Paramètre "author.machineId" refusé : « ${raw} » ne se ramène pas à une machine canonique de la flotte ` +
        `(connues : ${[...known].join(', ')}). Corriger l'appelant : une graphie non canonique créait une identité ` +
        `fantôme (#5177, même classe que le stamp d'auteur #4135).`,
    };
  }
  return { ok: true, value, corrected: value !== raw };
}

/** #5232 — un espace d'auteur est un CHEMIN dès qu'il porte un séparateur ou une lettre de lecteur. */
export function authorWorkspaceIsPath(workspace: string): boolean {
  const value = workspace.trim();
  if (!value) return false;
  return /[/\\]/.test(value) || /^[A-Za-z]:/.test(value);
}

/** #5232 — ce que la résolution d'un espace d'auteur chemin a changé, tel que l'ack le rend. */
export interface AuthorWorkspaceResolution {
  /** L'espace tel que le demandeur l'a donné (chemin de poste). */
  from: string;
  /** L'espace écrit : le nom du clone principal. */
  to: string;
  /** Racine absolue du clone principal (forward slashes). */
  root: string;
  /** `worktree` / `submodule` : le checkout remonte à cet ancêtre ; `main-clone` : le checkout en est un. */
  relation: GitAncestorRelation | 'main-clone';
  /** La chaîne du checkout demandé jusqu'à `root` (vide pour un clone principal). */
  via: string[];
}

export type AuthorWorkspaceCheck =
  | { workspace: string; resolved?: undefined }
  | { workspace: string; resolved: AuthorWorkspaceResolution };

/** Au-delà, la résolution d'un chemin d'auteur rend la main : l'append garde le chemin tel quel. */
const AUTHOR_WORKSPACE_RESOLUTION_BUDGET_MS = 5000;

/**
 * #5232 (décision ai-01 27/12, volet lane-path-author) — un espace d'auteur qui
 * est un CHEMIN de poste est résolu vers l'espace de son clone principal, avec
 * l'ascendance git de #5825 (ms#2461) :
 *   - worktree lié → racine du clone principal (`D:/Dev/CoursIA-2/.tmp/33348-review-20261222` → `CoursIA-2`) ;
 *   - sous-module → superprojet (`…/roo-extensions/mcps/internal` → `roo-extensions`) ;
 *   - racine d'un clone principal → son propre nom (`d:/dev/roo-extensions` → `roo-extensions`) ;
 *   - sous-répertoire d'un dépôt → le clone principal qui le contient ;
 *   - chemin hors de tout dépôt → GARDÉ tel quel (rien n'écrit ces anciennes lignes).
 * L'espace écrit est le basename du clone principal ; l'ack porte le geste
 * (`authorWorkspaceResolution`). Fail-open : une résolution impossible laisse le
 * chemin tel quel, jamais un rejet. Seuls les posts NEUFS passent ici : aucun
 * message déjà stocké n'est réécrit.
 */
export async function resolveAuthorWorkspacePath(rawWorkspace: string): Promise<AuthorWorkspaceCheck> {
  if (!authorWorkspaceIsPath(rawWorkspace)) return { workspace: rawWorkspace };
  const from = rawWorkspace.trim();
  const main = await resolveMainCloneOf(from, { deadlineAt: Date.now() + AUTHOR_WORKSPACE_RESOLUTION_BUDGET_MS });
  if (main === null) return { workspace: rawWorkspace };
  const to = path.basename(main.root.replace(/\\/g, '/'));
  if (!to || to === '.' || to === '..' || to === from) return { workspace: rawWorkspace };
  return { workspace: to, resolved: { from, to, root: main.root, relation: main.relation, via: main.via } };
}

/**
 * #5704 — la lane qu'un bloc `[ASK-USER]` nomme sur sa PREMIÈRE ligne, par la
 * convention de la flotte (`[ASK-USER] <machine>:<workspace>` — 11 blocs sur
 * 11 au `global` le 23/12). `undefined` quand la première ligne ne porte pas
 * `[ASK-USER]`, ou pas de `<machine>:<workspace>` de la flotte ensuite : le
 * bloc s'écrit comme avant (la convention est une garde, pas une obligation).
 * La machine est normalisée comme `author.machineId` (#5177) ; le workspace
 * est rendu tel qu'écrit (la clé du bloc garde sa casse) et se compare sans casse.
 * `targetWorkspace` : quand le texte porte ce nom-là, entier, à cette place, c'est
 * lui qui est rendu — un nom à espace n'est jamais coupé au détriment de sa lane.
 */
export function pinnedBlockNamedLane(
  content: string,
  extraKnown: Iterable<string> = [],
  targetWorkspace = ''
): { machineId: string; workspace: string } | undefined {
  const firstLine = content.trimStart().split(/\r?\n/, 1)[0];
  const tag = /\[ask-user\]/i.exec(firstLine);
  if (!tag) return undefined;
  const afterTag = firstLine.slice(tag.index + tag[0].length);
  const named = /(\p{L}[\p{L}\p{N}._-]*):([\p{L}\p{N}](?:[\p{L}\p{N}._-]*[\p{L}\p{N}])?)/u.exec(afterTag);
  if (!named) return undefined;
  const machine = normalizeAuthorMachineId(named[1], extraKnown);
  if (!machine.ok) return undefined;
  const written = afterTag.slice(named.index + named[1].length + 1);
  const target = targetWorkspace.trim();
  const isTarget = target !== ''
    && written.slice(0, target.length).toLowerCase() === target.toLowerCase()
    && !/^[._-]*[\p{L}\p{N}]/u.test(written.slice(target.length));
  return { machineId: machine.value, workspace: isTarget ? target : named[2] };
}

/**
 * Construit la clé dashboard à partir du type et des paramètres
 *
 * Exporté pour les tests de normalisation #3537 §6.3 : la dérivation est une
 * fonction pure, la tester directement évite de passer par des écritures de
 * fichiers juste pour lire la clé résultante.
 */
export function buildDashboardKey(
  type: DashboardArgs['type'],
  machineId: string,
  workspace: string
): string {
  switch (type) {
    case 'global':
      return 'global';
    case 'machine': {
      // #3537 §6.3 — trim + décodage URL + retrait du suffixe plateforme-arch,
      // PUIS guard anti double-préfixe (e.g., machine-machine-foo)
      const normalized = normalizeMachineIdInput(machineId);
      const cleanMachineId = normalized.startsWith('machine-') ? normalized.slice('machine-'.length) : normalized;
      return `machine-${cleanMachineId}`;
    }
    case 'workspace': {
      // #3537 §6.3 — trim + décodage URL + split ':' composé/lecteur, PUIS
      // guard anti double-préfixe, PUIS basename, PUIS retrait du résidu
      // '.md'/'.bak' final.
      const normalized = normalizeWorkspaceInput(workspace);
      // Guard against double-prefix (e.g., workspace-workspace-Argumentum → #1409 item 2)
      const cleanWorkspace = normalized.startsWith('workspace-') ? normalized.slice('workspace-'.length) : normalized;
      // 2026-05-23: collapse to the directory basename only. Callers sometimes pass
      // a full path-style workspace (d:\CoursIA, g:\Mon Drive\...\CoursIA) which used
      // to produce scattered orphan dashboards (workspace-d--CoursIA.md,
      // workspace-g--Mon-Drive-CoursIA.md). User mandate: "on a dit qu'on ne retenait
      // que le nom de répertoire collapsé". basename() (case-preserved) folds every
      // path form for the same project onto one key. NOT normalizeWorkspaceId() — that
      // lowercases, which would mismatch the existing case-preserved files (CoursIA,
      // Argumentum, 2025-Epita-Intelligence-Symbolique). If the value is already a bare
      // name (no separators), basename() returns it unchanged.
      const baseName = stripFilenameResidue(path.basename(cleanWorkspace.replace(/\\/g, '/')));
      return `workspace-${baseName}`;
    }
    default:
      throw new Error(`Type dashboard inconnu: ${type}`);
  }
}

/**
 * #5140 — clés de workspace refusées à l'écriture d'un tableau `workspace`
 * (append / write / update), la clé attendue dans le message.
 *
 * Revue ai-01 du 23/12 (ms#2375) — deux formes refusées :
 *   - `project-folder` : un nom de dossier de projet Claude (`<lettre>--…` :
 *     `d--dev-claudish`, `g--Mon-Drive-CoursIA`). Clé attendue = la plus
 *     longue clé existante dont le nom termine la valeur reçue après un `-`,
 *     comparée sans la casse ; aucune → refus quand même, le message demande
 *     le nom du répertoire.
 *   - `case-twin` : de deux clés existantes qui ne diffèrent que par la
 *     casse, les accents ou un séparateur (`workspaceIdentity`), la plus
 *     récemment écrite est la bonne, l'autre est refusée. Une seule clé
 *     existante : toute autre écriture du même nom est refusée.
 * Les autres valeurs (chemin, `%3A`, `machine:workspace`, `workspace-<x>`)
 * restent repliées par `buildDashboardKey`, sans refus ; la réponse nomme la
 * clé écrite (`workspaceFoldNote`). Pas de fusion des anciennes clés ; une
 * clé réellement neuve reste permise. Garde muette ou en échec = fail-open.
 */
export type NonCanonicalWorkspaceForm = 'project-folder' | 'case-twin';

export interface NonCanonicalWorkspaceVerdict {
  form: NonCanonicalWorkspaceForm;
  /** Valeur reçue, telle quelle (avant trim). */
  rawWorkspace: string;
  /** Clé sur laquelle la valeur se replie — celle qui serait écrite. */
  refusedKey: string;
  /** Clé(s) attendue(s), la plus récemment écrite d'abord ; vide si aucune. */
  expectedKeys: string[];
}

const WORKSPACE_KEY_PREFIX = 'workspace-';

/** Nom de workspace que retient `buildDashboardKey` (la valeur repliée). */
function foldedWorkspaceName(workspace: string): string {
  return buildDashboardKey('workspace', '', workspace.trim()).slice(WORKSPACE_KEY_PREFIX.length);
}

function workspaceNameOf(key: string): string {
  return key.startsWith(WORKSPACE_KEY_PREFIX) ? key.slice(WORKSPACE_KEY_PREFIX.length) : '';
}

/** Nom de dossier de projet Claude : une lettre, deux tirets, puis un suffixe. */
export function isProjectFolderName(name: string): boolean {
  return /^[A-Za-z]--/.test(name);
}

/**
 * Identité d'un nom de workspace pour la comparaison des jumelles : sans
 * casse, sans accents, sans séparateurs (`-`, `_`, blancs). Mesuré sur les
 * 85 clés du 23/12, elle rassemble exactement les cinq paires jumelles du
 * recensement — `maintenance`/`Maintenance`, `livresagites`/`LivresAgités`,
 * `NanoClaw`/`nanoclaw`, `epita`/`Epita`, `iis-management`/`IISManagement` —
 * et aucune autre.
 */
export function workspaceIdentity(name: string): string {
  return name
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[-_\s]+/g, '');
}

/**
 * Règle `project-folder` — noms des clés existantes qui terminent `name`
 * après un `-` (comparaison par `workspaceIdentity`), pour le suffixe le plus
 * long. Un suffixe vide, qui commence par un séparateur (double tiret), ou
 * qui est lui-même un nom de dossier de projet, est écarté : une jumelle
 * n'est jamais la clé attendue d'une autre.
 */
export function expectedKeysForProjectFolderName(
  name: string,
  existingNames: readonly string[]
): string[] {
  const byIdentity = new Map<string, string[]>();
  for (const existing of existingNames) {
    const identity = workspaceIdentity(existing);
    byIdentity.set(identity, [...(byIdentity.get(identity) ?? []), existing]);
  }
  let bestLength = 0;
  let best: string[] = [];
  for (let i = 0; i < name.length; i++) {
    if (name[i] !== '-') continue;
    const suffix = name.slice(i + 1);
    if (suffix.length <= bestLength || suffix.startsWith('-') || isProjectFolderName(suffix)) continue;
    const names = byIdentity.get(workspaceIdentity(suffix));
    if (!names) continue;
    bestLength = suffix.length;
    best = names;
  }
  return best;
}

/**
 * Règle `case-twin` — d'un groupe de clés qui ne diffèrent que par la casse,
 * la plus récemment écrite d'abord (`dates` : ms de la dernière écriture
 * connue par clé ; absente ou `null` = inconnue). `determinate` est faux
 * quand la tête ne se laisse pas établir (date inconnue, ex æquo) : l'ordre
 * rendu n'est alors qu'un ordre d'énumération.
 */
export function orderByLastWrite(
  keys: readonly string[],
  dates: ReadonlyMap<string, number | null>
): { ordered: string[]; determinate: boolean } {
  const known = keys.filter(k => typeof dates.get(k) === 'number');
  const unknown = keys.filter(k => typeof dates.get(k) !== 'number');
  const sorted = [...known].sort((a, b) => (dates.get(b) as number) - (dates.get(a) as number));
  const top = sorted.length > 0 ? (dates.get(sorted[0]) as number) : null;
  const determinate =
    unknown.length === 0 &&
    sorted.length > 0 &&
    (sorted.length === 1 || (top as number) > (dates.get(sorted[1]) as number));
  return { ordered: [...sorted, ...unknown], determinate };
}

/**
 * Clés existantes pour la garde. Disque d'abord (readdir rend la casse
 * réelle, y compris sur un FS Windows insensible à la casse) ; la liste PG
 * (budget 8 s) quand la clé candidate n'est pas déjà exactement sur disque —
 * jamais pour un tableau déjà établi — et toujours pour la règle
 * `project-folder`, dont les clés attendues sont d'autres tableaux.
 * Énumération impossible = fail-open.
 */
async function listExistingDashboardKeysForGuard(candidateKey: string, forcePg: boolean): Promise<string[]> {
  const keys = new Set<string>();
  try {
    const files = await fs.readdir(getDashboardsDir());
    for (const f of files) {
      if (f.endsWith('.md') && !f.endsWith('.tmp')) keys.add(f.slice(0, -3));
    }
  } catch {
    // store absent/illisible : on tente PG, sinon fail-open
  }
  if (!forcePg && keys.has(candidateKey)) return [...keys];
  try {
    const pgKeys = await listRooSyncDashboardKeysFromPg();
    if (pgKeys) for (const k of pgKeys) keys.add(k);
  } catch {
    // PG indisponible : le disque seul décide
  }
  return [...keys];
}

/**
 * Dernière écriture connue d'une clé : `lastModified` de sa rangée PG, sinon
 * le mtime du fichier ; `null` quand aucune des deux ne répond.
 */
async function lastWriteMsOf(key: string): Promise<number | null> {
  try {
    const fromPg = await readDashboardFromPg(key);
    const pgMs = fromPg ? Date.parse(fromPg.lastModified) : NaN;
    if (!Number.isNaN(pgMs)) return pgMs;
  } catch {
    // lecture PG impossible : le disque décide
  }
  try {
    return (await fs.stat(getDashboardPath(key))).mtimeMs;
  } catch {
    return null;
  }
}

async function lastWriteDates(keys: readonly string[]): Promise<Map<string, number | null>> {
  const dates = new Map<string, number | null>();
  await Promise.all(keys.map(async (k) => { dates.set(k, await lastWriteMsOf(k)); }));
  return dates;
}

/**
 * Verdict (#5140) sur le workspace effectif d'une écriture, ou `null` quand
 * la clé s'écrit sans refus : valeur repliée, clé neuve, casse canonique,
 * ou tête de cluster indéterminable (fail-open).
 *
 * `primary` : l'écriture primaire passe aussi quand la clé candidate est
 * retirée (#3782) — sa redirection décide ; un cross-post, qui ne redirige
 * pas, reste refusé. Les clés retirées ne sont jamais la clé attendue.
 */
async function workspaceKeyVerdict(
  resolvedWorkspace: string,
  primary: boolean
): Promise<NonCanonicalWorkspaceVerdict | null> {
  const name = foldedWorkspaceName(resolvedWorkspace);
  const candidateKey = `${WORKSPACE_KEY_PREFIX}${name}`;
  const projectFolder = isProjectFolderName(name);
  const existing = await listExistingDashboardKeysForGuard(candidateKey, projectFolder);
  const identity = workspaceIdentity(name);
  const sameIdentity = (k: string) =>
    k.startsWith(WORKSPACE_KEY_PREFIX) && workspaceIdentity(workspaceNameOf(k)) === identity;
  if (!projectFolder && !existing.some(sameIdentity)) return null;

  const retired = await listRetiredDashboardKeys();
  if (primary && retired.has(candidateKey)) return null;
  const live = existing.filter(k => !retired.has(k));

  if (projectFolder) {
    const liveNames = live
      .filter(k => k.startsWith(WORKSPACE_KEY_PREFIX))
      .map(workspaceNameOf);
    const expected = expectedKeysForProjectFolderName(name, liveNames)
      .map(n => `${WORKSPACE_KEY_PREFIX}${n}`);
    return {
      form: 'project-folder',
      rawWorkspace: resolvedWorkspace,
      refusedKey: candidateKey,
      expectedKeys: expected.length > 1
        ? orderByLastWrite(expected, await lastWriteDates(expected)).ordered
        : expected,
    };
  }

  const cluster = live.filter(sameIdentity);
  const present = cluster.includes(candidateKey);
  if (cluster.length === 0 || (present && cluster.length === 1)) return null;
  const { ordered, determinate } = orderByLastWrite(cluster, await lastWriteDates(cluster));
  if (present && (!determinate || ordered[0] === candidateKey)) return null;
  return {
    form: 'case-twin',
    rawWorkspace: resolvedWorkspace,
    refusedKey: candidateKey,
    expectedKeys: determinate ? ordered : cluster,
  };
}

/**
 * Garde fail-open : une erreur de la garde (énumération, lecture de dates,
 * liste des retirées) ne bloque jamais une écriture.
 */
async function workspaceKeyVerdictFailOpen(
  resolvedWorkspace: string,
  primary: boolean
): Promise<NonCanonicalWorkspaceVerdict | null> {
  try {
    return await workspaceKeyVerdict(resolvedWorkspace, primary);
  } catch (error) {
    logger.warn('[#5140] garde indisponible — écriture laissée passer (fail-open)', {
      error: String(error),
    });
    return null;
  }
}

/** Clé rendue par un refus : l'attendue quand il y en a une, la refusée sinon. */
function refusedResultKey(verdict: NonCanonicalWorkspaceVerdict): string {
  return verdict.expectedKeys[0] ?? verdict.refusedKey;
}

function nonCanonicalWorkspaceMessage(verdict: NonCanonicalWorkspaceVerdict): string {
  const expected = verdict.expectedKeys
    .map(k => `'${k}' (workspace '${workspaceNameOf(k)}')`)
    .join(', ');
  const received = `workspace '${verdict.rawWorkspace}'`;
  if (verdict.form === 'project-folder') {
    return expected
      ? `⛔ REFUSÉ (#5140): ${received} est un nom de dossier de projet Claude (<lettre>--…), pas un nom de workspace — écrire sur la clé existante ${expected}.`
      : `⛔ REFUSÉ (#5140): ${received} est un nom de dossier de projet Claude (<lettre>--…), pas un nom de workspace, et aucune clé existante ne correspond — passer le nom du répertoire du workspace.`;
  }
  return `⛔ REFUSÉ (#5140): ${received} replié sur '${verdict.refusedKey}', qui ne diffère d'une clé existante que par la casse, les accents ou un séparateur — écrire sur la clé existante ${expected}.`;
}

// ---------------------------------------------------------------------------
// #5870 — le défaut « workspace » ne doit jamais être le dossier du serveur.
//
// Le serveur est lancé par `mcp-wrapper.cjs`, qui transmet `WORKSPACE_PATH`
// au process enfant. Quand l'hôte ne pose pas cette variable, le wrapper
// transmet son PROPRE cwd — le dossier du paquet serveur (`roo-state-manager`)
// — et le défaut de `workspace` devient ce dossier : l'écriture part alors sur
// la clé `workspace-roo-state-manager`, qui n'est le dashboard d'aucun
// workspace (mesuré le 27/12 : sept messages écrits là-bas, sans filet).
//
// La garde refuse l'écriture SANS `workspace` explicite, et seulement dans
// ce cas : un `workspace` donné passe toujours. Elle est fail-closed — c'est
// la règle, pas une alerte — et son message nomme la clé attendue, comme le
// refus #5140.
// ---------------------------------------------------------------------------

/** Marqueur du dossier du paquet serveur : son wrapper d'entrée. */
const SERVER_PACKAGE_MARKER = 'mcp-wrapper.cjs';

/**
 * Racine du paquet serveur (le dossier qui porte son wrapper), ou `null`.
 * Remontée depuis le module courant : `src/tools/roosync/dashboard.ts` en
 * développement, `build-out/tools/roosync/dashboard.js` en publication.
 */
function serverPackageRoot(): string | null {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 6; depth++) {
    try {
      if (fsSync.existsSync(path.join(dir, SERVER_PACKAGE_MARKER))) return dir;
    } catch {
      return null;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/** Vrai si `candidate` est le dossier du paquet serveur ou l'un de ses fils. */
function isInsideServerPackage(candidate: string): boolean {
  const root = serverPackageRoot();
  if (!root) return false;
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  if (!rel) return true; // le dossier du paquet lui-même
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

interface ServerDirWorkspaceRefusal {
  /** Provenance du défaut résolu. */
  source: WorkspaceIdentitySource;
  /** Chemin brut qui a produit le nom. */
  sourcePath: string;
  /** Clé qui aurait été écrite. */
  refusedKey: string;
  /** Clé attendue, quand l'appelant nomme son workspace dans `author`. */
  expectedKey?: string;
  /** Message du refus. */
  message: string;
}

/**
 * #5870 — refus quand le défaut résolu est le dossier du serveur lui-même et
 * qu'aucun `workspace` n'a été fourni. `null` sinon : un `workspace`
 * explicite passe toujours, une source d'identité assertionnée
 * (`request-context`, `ROOSYNC_WORKSPACE_ID`) est un choix d'opérateur et
 * passe aussi.
 */
function serverDirWorkspaceRefusal(authorWorkspace?: unknown): ServerDirWorkspaceRefusal | null {
  const identity = resolveWorkspaceIdentity();
  if (identity.source !== 'WORKSPACE_PATH' && identity.source !== 'cwd') return null;
  const sourcePath = identity.sourcePath;
  if (!sourcePath) return null;
  if (!isInsideServerPackage(sourcePath)) return null;

  const refusedKey = `${WORKSPACE_KEY_PREFIX}${foldedWorkspaceName(identity.workspaceId)}`;
  const author = typeof authorWorkspace === 'string' ? authorWorkspace.trim() : '';
  const authorName = author ? foldedWorkspaceName(author) : '';
  const expectedKey =
    authorName && authorName !== foldedWorkspaceName(identity.workspaceId)
      ? `${WORKSPACE_KEY_PREFIX}${authorName}`
      : undefined;

  const target = expectedKey
    ? `Clé attendue : '${expectedKey}' (workspace '${authorName}').`
    : `Passer workspace: '<nom du workspace>' explicitement.`;
  const message =
    `⛔ REFUSÉ (#5870): aucun 'workspace' fourni et le défaut résout sur le dossier du ` +
    `serveur lui-même ('${identity.workspaceId}') — l'écriture irait sur la clé ` +
    `'${refusedKey}', qui n'est le dashboard d'aucun workspace. ${target}`;

  return {
    source: identity.source,
    sourcePath,
    refusedKey,
    expectedKey,
    message,
  };
}


/**
 * #5140 — phrase qui nomme la clé écrite quand la valeur reçue diffère du
 * nom de la clé (chemin, `%3A`, `machine:workspace`, `workspace-<x>`, ou
 * redirection #3782) ; `undefined` quand la valeur est déjà le nom.
 */
function workspaceFoldNote(
  type: DashboardArgs['type'] | undefined,
  received: string,
  key: string
): string | undefined {
  return type === 'workspace' && received.trim() !== workspaceNameOf(key)
    ? `Clé écrite : '${key}' (workspace reçu : '${received.trim()}').`
    : undefined;
}

/** #5140 — ajoute en fin de `message` la phrase qui nomme la clé écrite (succès seulement). */
async function withFoldNote(
  note: string | undefined,
  run: Promise<DashboardResult>
): Promise<DashboardResult> {
  const result = await run;
  if (note && result && result.success && typeof result.message === 'string') {
    result.message = `${result.message} ${note}`;
  }
  return result;
}

/**
 * Convertit la clé en nom de fichier Markdown
 */
function keyToFilename(key: string): string {
  return `${key}.md`;
}

/**
 * Retourne le chemin complet du répertoire dashboards dans .shared-state
 */
function getDashboardsDir(): string {
  const sharedStatePath = getSharedStatePath();
  return path.join(sharedStatePath, 'dashboards');
}

/**
 * Retourne le chemin complet d'un dashboard
 */
export function getDashboardPath(key: string): string {
  return path.join(getDashboardsDir(), keyToFilename(key));
}

/**
 * Retourne le chemin du répertoire d'archive
 */
function getArchiveDir(): string {
  return path.join(getDashboardsDir(), 'archive');
}

/**
 * #4643 — écriture d'archive ATOMIQUE : temp puis rename. Un `writeFile`
 * direct interrompu (crash hôte, DriveFS gelé en profondeur) laisse une
 * COQUE de 0 octet que read_archive rejette en « Format archive invalide:
 * frontmatter manquant » (5 coques relevées le 12/11 sur G:, sans
 * contrepartie PG — condensations avortées). Le temporaire `.md.tmp` ne
 * matche ni le filtre `endsWith('.md')` du listing read_archive ni
 * ARCHIVE_FILE_RE du reconcile : jamais listé, jamais servi. En cas
 * d'échec du rename, le temporaire est retiré — le fichier final
 * n'apparaît qu'entier ou pas du tout.
 */
export async function writeArchiveAtomically(
  archivePath: string,
  content: string
): Promise<void> {
  const tmpPath = `${archivePath}.tmp`;
  await fs.writeFile(tmpPath, content, 'utf8');
  try {
    await fs.rename(tmpPath, archivePath);
  } catch (error) {
    await fs.unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

/** #4982 — the G: archive file of a condensation pass could not be written. */
export interface ArchiveFileFailure {
  /** Truncated write error (e.g. `ENOENT … .md.tmp`). */
  error: string;
  /** Messages of the pass re-read from the PG journal before the trim. */
  pgProvenMessages: number;
}

/**
 * #4982 — proof that every message of a condensation pass has its row in the
 * PG journal of `key`, re-read NOW: active (same id) or already archived. Rows
 * are never deleted (`archived_at` stamp) and every dashboard write upserts
 * the content of each message carrying an id, so a row found here is a copy
 * of the message. A message without an id has no row by construction.
 */
async function proveMessagesInPgJournal(
  key: string,
  messages: IntercomMessage[]
): Promise<{ proven: true } | { proven: false; reason: string }> {
  const ids = messages.map((m) => m.id);
  if (ids.some((id) => typeof id !== 'string' || id.length === 0)) {
    return { proven: false, reason: 'message sans id, absent du journal PG par construction' };
  }
  const live = await readDashboardFromPgUngated(key);
  if (!live) return { proven: false, reason: 'lecture PG impossible ou clé absente' };
  const active = new Set(live.intercom.messages.map((m) => m.id));
  const notActive = ids.filter((id) => !active.has(id));
  if (notActive.length === 0) return { proven: true };
  const archived = await fetchArchivedDashboardMessageIds(key);
  if (!archived) {
    return { proven: false, reason: `${notActive.length} id(s) hors des lignes actives, ids archivés illisibles` };
  }
  const missing = notActive.filter((id) => !archived.has(id));
  if (missing.length > 0) {
    return { proven: false, reason: `${missing.length}/${ids.length} id(s) absents du journal PG (ex. ${missing[0]})` };
  }
  return { proven: true };
}

/**
 * #4982 — the archive write of a condensation pass, with its PG-primary
 * fallback. Measured on ai-01 (28/11): DriveFS refused the `.md.tmp` with
 * ENOENT and the whole pass aborted, so the dashboard kept growing to its cap.
 *
 * Under PG-primary the archive record is the PG journal: the condensed write
 * that follows stamps `archived_at` on the removed rows in the SAME transaction
 * as the trim (PgUnifiedStoreWriter), and read_archive serves that batch under
 * the planned file name. So a failed file write no longer aborts the pass —
 * once every message is proven in the journal BEFORE the live is trimmed.
 * Anything short of that keeps the abort, and says why: not PG-primary
 * (original error rethrown, as before), PG unreadable, one id missing.
 *
 * Returns null when the file was written, the failure when PG holds the batch.
 */
export async function writeArchiveOrProveInPg(
  key: string,
  archivePath: string,
  content: string,
  toArchive: IntercomMessage[]
): Promise<ArchiveFileFailure | null> {
  try {
    await writeArchiveAtomically(archivePath, content);
    return null;
  } catch (error) {
    if (!isDashboardPgPrimary()) throw error;
    const writeError = truncateError(safeErrorString(error));
    const proof = await proveMessagesInPgJournal(key, toArchive);
    if (!proof.proven) {
      logger.error('Archive file write failed and the PG journal does not prove the batch — condensation aborted, no message removed (#4982)', {
        key,
        archivePath,
        writeError,
        reason: proof.reason,
      });
      throw new Error(
        `Condensation abandonnée (#4982) : archive non écrite (${writeError}) et journal PG non prouvé`
        + ` (${proof.reason}). Aucun message retiré du vivant.`
      );
    }
    logger.warn('Archive file write failed — batch proven in the PG journal, condensation proceeds (#4982)', {
      key,
      archivePath,
      writeError,
      pgProvenMessages: toArchive.length,
    });
    return { error: writeError, pgProvenMessages: toArchive.length };
  }
}

/** #4982 — line the condensation notice carries when the archive file failed. */
function archiveFileFailedClause(failure: ArchiveFileFailure): string {
  return `\n[WARN] Fichier d'archive non écrit (${failure.error}) : le lot vit dans le journal PG`
    + ` (${failure.pgProvenMessages} messages relus avant retrait), servi par read_archive.`;
}

/**
 * Blocs markdown d'une archive de condensation — extrait pour être testable.
 *
 * #3151 Phase C residual (incident po-2025 07/10, message « adjoint » sur
 * workspace-CoursIA-2) : la ligne [msg: id] DOIT survivre à l'archivage. Sans
 * elle, un message condensé avant que son dual-write PG n'ait atterri devient
 * unfingerprintable — la passe de reconcile archive-scan ne peut jamais le
 * guérir (même règle que les messages pré-v3). Le parseur read_archive
 * comprend [msg:] depuis #1363 ; seul l'écrivain ne l'émettait pas, et la
 * perte mesurée (id ni dans le canon, ni dans PG, ni identifiable dans aucune
 * des 5 316 archives CoursIA-2) est la conséquence directe de ce trou.
 *
 * #4344 (review ms#1532, bloquant) : le CORPS doit être échappé exactement
 * comme le writer vivant (FIX #1123, `buildDashboardMarkdown`) — un « ### [ »
 * en début de ligne d'un corps cité (fréquent dans les rapports d'incident qui
 * citent le dashboard) serait sinon re-parsé comme un vrai header par la
 * lecture d'archives élargie (`lookupMachineActivityInArchives`), fabriquant
 * une activité fantôme capable de fausser `lastSeen` de n'importe quelle
 * machine du registre.
 *
 * #4643 (grain writer) : la ligne [tags:] DOIT survivre à l'archivage, au même
 * titre que [msg:]. Le lecteur read_archive la parse (#4003) mais seul
 * l'écrivain vivant l'émettait : une déclaration `[DEGRADED]`/`[REPAIRED]`
 * posée par l'API (tags sans jeton dans le corps) devenait invisible une fois
 * archivée — l'organe check-degraded-escalations ne pouvait plus fermer une
 * escalade sur un [REPAIRED] consommé par la condensation. Même position que
 * le writer vivant ([msg:]→[reply-to:]→[ack:]→[tags:]).
 */
export function buildArchiveMessagesMarkdown(messages: IntercomMessage[]): string {
  return messages
    .map(
      (msg) =>
        `### [${msg.timestamp}] ${msg.author.machineId}|${msg.author.workspace}\n[msg: ${msg.id}]${msg.tags && msg.tags.length > 0 ? `\n[tags: ${msg.tags.join(', ')}]` : ''}\n\n${msg.content.replace(/^### \[/gm, '\\#\\#\\# [').replace(/^## /gm, '\\#\\# ')}`
    )
    .join('\n\n---\n\n');
}

/**
 * #5015 — parse le corps d'une archive (après frontmatter) en messages, exact
 * même contrat que `read_archive` (#1363 `[msg:]`, #1956 `[reply-to:]`/`[ack:]`,
 * #4003 `[tags:]`). Extrait de `handleReadArchive` pour que le rejeu des
 * archives `-fallback.md` relise les messages par la MÊME grammaire.
 * Seuls les blocs qui COMMENCENT par `### [` sont des messages : le préambule
 * (titre, statut archivé, sections `##`) est ignoré — un `### [` cité dans le
 * statut n'est pas un message.
 */
export function parseArchiveMessagesFromMarkdown(markdownContent: string): IntercomMessage[] {
  const messages: IntercomMessage[] = [];
  // Split on message headers instead of `---` to avoid content interference
  // Legacy format `### [ts] machine|workspace [TAGS]` is still parsed (tags discarded).
  const messageBlocks = markdownContent.split(/(?=^### \[)/m).filter(b => b.trim());
  for (const rawBlock of messageBlocks) {
    const block = rawBlock.replace(/\n---\s*$/, '').trim();
    if (!block.startsWith('### [')) continue;
    // v3 (#1363) + #1956: parse header then metadata lines.
    // Le groupe optionnel de tags legacy prend une ESPACE LITTÉRALE, comme le
    // parseur principal (dashboard-markdown.ts). Un `\s+` franchit le retour
    // à la ligne et absorbe la ligne `[msg: <id>]` qui suit immédiatement le
    // header (forme émise par buildArchiveMessagesMarkdown) : l'id persisté
    // était régénéré à la lecture, et un `scope: <messageId>` ne résolvait
    // plus une fois l'escalade archivée (signal r1210, 24/11).
    const headerMatch = block.match(/### \[([^\]]+)\]\s+([^|]+)\|([^|\s]+)( \[[^\]]+\])?\n([\s\S]+)/);
    if (headerMatch) {
      const [, timestamp, machineId, workspace, , afterHeader] = headerMatch;
      let persistedId: string | undefined;
      let replyTo: string | undefined;
      let persistedTags: string[] | undefined;
      let remaining = afterHeader;

      const msgMatch = remaining.match(/^\[msg: ([^\]]+)\]\n([\s\S]*)/);
      if (msgMatch) { persistedId = msgMatch[1]; remaining = msgMatch[2]; }
      const replyMatch = remaining.match(/^\[reply-to: ([^\]]+)\]\n([\s\S]*)/);
      if (replyMatch) { replyTo = replyMatch[1]; remaining = replyMatch[2]; }
      // Skip [ack:] for archive reading — not needed, but it MUST be stripped
      // (emit order [msg:]→[reply-to:]→[ack:]→[tags:]): without this, the
      // [tags:] anchor below misses and both meta lines leak into content.
      // Mirrors the main parser (dashboard-markdown.ts #1956).
      const ackMatch = remaining.match(/^\[ack: ([^\]]+)\]\n([\s\S]*)/);
      if (ackMatch) { remaining = ackMatch[2]; }
      // #4003 — [tags:] remonté pour la relecture a posteriori des archives
      const tagsMatch = remaining.match(/^\[tags: ([^\]]+)\]\n([\s\S]*)/);
      if (tagsMatch) {
        const parsedTags = tagsMatch[1].split(',').map((t: string) => t.trim()).filter((t: string) => t !== '');
        if (parsedTags.length > 0) persistedTags = parsedTags;
        remaining = tagsMatch[2];
      }

      const content = remaining.replace(/^\n/, '').trim();
      const msg: IntercomMessage = {
        id: persistedId || generateMessageId(machineId, workspace),
        timestamp,
        author: { machineId, workspace },
        content
      };
      if (replyTo) msg.reply_to = replyTo;
      if (persistedTags) msg.tags = persistedTags;
      messages.push(msg);
    }
  }
  return messages;
}

/**
 * #5015 — résultat d'un rejeu des résumés sur les archives `*-fallback.md`.
 * `deadlineReached` : la passe s'est arrêtée au budget, des archives restent
 * non résumées (elles seront reprises par la passe réussie suivante).
 */
export interface FallbackReplayOutcome {
  replayed: string[];
  failed: Array<{ archive: string; reason: string }>;
  deadlineReached?: true;
}

/**
 * #5015 — noms des archives de TRUNCATION FALLBACK d'une clé, dans l'ordre
 * chronologique (le nom porte l'horodatage ISO tronqué à la seconde, `-fallback.md`
 * le distingue des archives de passe réussie `${key}-${dateStr}.md`).
 */
export function listFallbackArchiveNames(names: string[], key: string): string[] {
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^${escapedKey}-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-fallback\\.md$`);
  return names.filter((n) => re.test(n)).sort();
}

/**
 * #5015 — marque une archive fallback comme résumée : `summaryReplayedAt` /
 * `summaryReplayedBy` dans le frontmatter (le skippage des passes suivantes lit
 * `summaryReplayedAt`), et section `## Résumé rejoué (#5015, <date>)` AVANT la
 * section `## Statut avant condensation` (jamais en fin de fichier : tout ce qui
 * suit un message est avalé par son corps au parsing `^### [`).
 * Le résumé est échappé sur `^### [` comme un corps de message
 * (buildArchiveMessagesMarkdown) pour qu'il ne fabrique pas un message factice.
 * Contenu sans frontmatter → rendu inchangé.
 */
export function markFallbackArchiveSummarised(
  content: string,
  summary: string,
  replayedAt: string,
  replayedBy: string
): string {
  const fmMatch = content.match(/^---\n([\s\S]+?)\n---\n/);
  if (!fmMatch) return content;
  const stamp = yaml.dump({ summaryReplayedAt: replayedAt, summaryReplayedBy: replayedBy }).trim();
  const marked = `---\n${fmMatch[1]}\n${stamp}\n---\n`;
  const body = content.slice(fmMatch[0].length);
  const escapedSummary = summary.trim().replace(/^### \[/gm, '\\#\\#\\# [');
  const section = `\n## Résumé rejoué (#5015, ${replayedAt})\n\n${escapedSummary}\n\n---\n`;
  const anchor = body.indexOf('\n## Statut avant condensation');
  const newBody = anchor >= 0
    ? body.slice(0, anchor) + section + body.slice(anchor)
    : `${section}${body.replace(/^\n/, '')}`;
  return marked + newBody;
}

/**
 * #5015 — budget du rejeu : `FALLBACK_REPLAY_BUDGET_MS` s'il est un nombre positif,
 * 120 000 ms sinon. Un `parseInt('abc')` rendrait `NaN` : `Date.now() >= NaN` est
 * toujours faux et la limite de temps disparaîtrait (revue ai-01, 23/12).
 */
export function resolveFallbackReplayBudgetMs(raw: string | undefined): number {
  const parsed = parseInt(raw ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 120000;
}

/**
 * #5015 — rejoue le résumé des archives `*-fallback.md` NON résumées de `key`.
 *
 * Une passe ratée (LLM indisponible → executeTruncationFallback) conserve les
 * messages en entier dans l'archive `-fallback.md` ; ce qui manque est leur
 * résumé. À la passe RÉUSSIE suivante sur la même clé, l'outil relit chaque
 * archive fallback non marquée, produit son résumé par le MÊME chemin LLM que la
 * condensation (aucun maillon de plus dans la chaîne), et marque l'archive
 * (`summaryReplayedAt`). Borné par `opts.passDeadlineMs` ; une erreur par
 * archive n'arrête pas les autres et ne remonte jamais (jamais bloquant pour la
 * passe de condensation en cours).
 */
export async function replayFallbackArchiveSummaries(
  key: string,
  opts?: { skipPrimary?: boolean; passDeadlineMs?: number }
): Promise<FallbackReplayOutcome> {
  const outcome: FallbackReplayOutcome = { replayed: [], failed: [] };
  let archiveDir: string;
  let names: string[];
  try {
    archiveDir = getArchiveDir();
    names = await fs.readdir(archiveDir);
  } catch {
    return outcome;
  }
  for (const name of listFallbackArchiveNames(names, key)) {
    if (opts?.passDeadlineMs !== undefined && Date.now() >= opts.passDeadlineMs) {
      outcome.deadlineReached = true;
      break;
    }
    try {
      const archivePath = path.join(archiveDir, name);
      const content = (await fs.readFile(archivePath, 'utf8')).replace(/\r\n/g, '\n');
      const fmMatch = content.match(/^---\n([\s\S]+?)\n---\n/);
      if (!fmMatch) { outcome.failed.push({ archive: name, reason: 'no-frontmatter' }); continue; }
      // Déjà résumée par ce rejeu OU par backfill_fallback_summaries.py (`backfilledAt`) :
      // les deux chemins paieraient sinon le même résumé deux fois.
      if (/^(summaryReplayedAt|backfilledAt):/m.test(fmMatch[1])) continue;
      const messages = parseArchiveMessagesFromMarkdown(content.slice(fmMatch[0].length));
      // Lecture partielle (fichier tronqué) : réécrire l'archive avec les seuls messages
      // lus perdrait les autres, et `summaryReplayedAt` empêcherait d'y revenir. Le compte
      // attendu est déclaré dans l'en-tête (`messageCount`) : moins que lui = refus.
      // `<` et non `!==` : une ligne `### [` citée dans le statut archivé peut compter
      // comme un message de trop, ce n'est pas une perte.
      const declared = Number((yaml.load(fmMatch[1]) as { messageCount?: unknown } | undefined)?.messageCount);
      if (Number.isFinite(declared) && messages.length < declared) {
        outcome.failed.push({ archive: name, reason: `partial-read:${messages.length}/${declared}` });
        continue;
      }
      if (messages.length === 0) { outcome.failed.push({ archive: name, reason: 'no-messages' }); continue; }
      const call = await generateLLMSummary(messages, { skipPrimary: opts?.skipPrimary, passDeadlineMs: opts?.passDeadlineMs });
      if (!call.content) { outcome.failed.push({ archive: name, reason: `llm:${call.stats.finalOutcome}` }); continue; }
      const failover = stripFailoverNotice(call.content);
      if (failover.notice) stampServedBy(call.stats, failover.notice);
      const summary = stripLeadingPreamble(failover.content).trim();
      if (!summary) { outcome.failed.push({ archive: name, reason: 'empty-summary' }); continue; }
      const updated = markFallbackArchiveSummarised(content, summary, new Date().toISOString(), getLocalMachineId());
      await writeArchiveAtomically(archivePath, updated);
      outcome.replayed.push(name);
      logger.info('Fallback archive summary replayed (#5015)', { key, archive: name, messages: messages.length });
    } catch (error) {
      outcome.failed.push({ archive: name, reason: truncateError(safeErrorString(error)) });
      logger.warn('Fallback archive summary replay failed (#5015)', { key, archive: name, error: safeErrorString(error) });
    }
  }
  return outcome;
}

// ─── #4003 : sweep des staging .tmp orphelins ───

/**
 * #4286 — chemin de staging d'UN appel d'écriture.
 *
 * Le PID sépare les PROCESSUS ; il ne sépare pas deux writers d'un même
 * processus. Depuis #4286 ce cas existe : le miroir fichier différé et la
 * condensation enchaînée par le MÊME `handleAppend` tournent concurrentment,
 * même PID, même `<fichier>` — ils partageraient un unique `.<pid>.tmp` et
 * leurs `writeFile`/`copyFile` pouvaient s'entrelacer (contenu déchiré, po-2023
 * finding). Une séquence monotone par processus sépare les APPELS : deux
 * writers ne partagent jamais un staging.
 *
 * Changé AVEC la regex du sweep ci-dessous (`.<pid>.<seq>.tmp` la reconnaît,
 * comme l'ancien `.<pid>.tmp`) : changer le suffixe seul orphelinerait les
 * staging futurs du sweep.
 *
 * DEPUIS le fix racine-Drive (#4003/#3782) : le staging vit HORS de l'arbre
 * synchronisé, dans `os.tmpdir()/rsm-dashboard-staging/`. Un staging créé
 * dans `dashboards/` était uploadé par DriveFS puis orpheliné quand le
 * writer l'unlinkait (hypothèse, cohérente avec le manifeste
 * ZZ-debris-racine-2026-10-28 : 44 fichiers `<dashboard>.md.<pid>[.<seq>].tmp`
 * — mostly 0 bytes, bursts seconde-à-seconde — parqués à la RACINE du Drive
 * personnel, émetteur encore vivant au 28/10 22:11). Le copy-in-place
 * (`copyFile`) ne requiert pas le même volume : un staging local ne change
 * rien au contrat d'écriture. Le nommage `<basename>.<pid>.<seq>.tmp` est
 * CONSERVÉ : le sweep ci-dessous le reconnaît tel quel, y compris dans le
 * répertoire de staging.
 */
let dashboardStagingSeq = 0;
export function getDashboardStagingDir(): string {
  // Override par env pour les tests (isolation par test) ; défaut production
  // = tmpdir machine-local.
  return process.env.ROOSYNC_DASHBOARD_STAGING_DIR
    ?? path.join(os.tmpdir(), 'rsm-dashboard-staging');
}
async function nextDashboardStagingPath(filePath: string): Promise<string> {
  const dir = getDashboardStagingDir();
  await fs.mkdir(dir, { recursive: true });
  return path.join(dir, `${path.basename(filePath)}.${process.pid}.${++dashboardStagingSeq}.tmp`);
}

/** #4003 — un tmp plus jeune que ce seuil est présumé in-flight et laissé en place. */
export const TMP_SWEEP_MIN_AGE_MS = 15 * 60_000;

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM : le process existe mais n'est pas signalable par nous — vivant.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * #4554 — marge entre l'heure de démarrage d'un process et le mtime du fichier
 * qu'il écrit. Un écrivain démarre TOUJOURS avant d'écrire ; la tolérance
 * couvre la granularité de mtime (2 s sur certains systèmes de fichiers) et le
 * décalage d'horloge. Le sens de l'erreur est choisi : dans le doute on GARDE
 * (skip), jamais on ne supprime le staging d'un écrivain vivant.
 */
export const PID_IDENTITY_TOLERANCE_MS = 5_000;

/**
 * #4554 — heures de démarrage des process demandés, en epoch ms, quand la
 * plateforme sait les rendre. `process.kill(pid, 0)` ne dit que « un process
 * porte ce PID » : un PID recyclé par un programme sans rapport (précédent
 * mesuré flotte : un verrou PG porté par `msedge.exe`, 03/11) est déclaré
 * vivant, et le sweep saute indéfiniment un orphelin.
 *
 * Best-effort et sans exception : un PID absent de la map = pas de signal
 * d'identité pour lui, et les appelants retombent sur la vivacité legacy.
 * Windows : une seule requête CIM pour tout le lot (pas un spawn par fichier).
 * Linux : `/proc/<pid>/stat` + `btime` de `/proc/stat`, sans spawn.
 */
function processStartTimesMs(pids: number[]): Map<number, number> {
  const out = new Map<number, number>();
  const wanted = [...new Set(pids)].filter((p) => Number.isInteger(p) && p > 0);
  if (wanted.length === 0) return out;

  if (process.platform === 'linux') {
    let btimeSec: number | undefined;
    try {
      const m = fsSync.readFileSync('/proc/stat', 'utf8').match(/^btime\s+(\d+)/m);
      if (m) btimeSec = Number(m[1]);
    } catch {
      return out; // /proc indisponible (conteneur exotique) — pas de signal
    }
    if (btimeSec === undefined || !Number.isFinite(btimeSec)) return out;
    for (const pid of wanted) {
      try {
        const raw = fsSync.readFileSync(`/proc/${pid}/stat`, 'utf8');
        // Le champ 2 (comm) peut contenir espaces et parenthèses : les champs
        // suivants se lisent après le DERNIER ')'. rest[0] = champ 3 (state),
        // starttime = champ 22 ⇒ rest[19]. USER_HZ = 100 sur Linux.
        const rest = raw.slice(raw.lastIndexOf(')') + 2).split(' ');
        const ticks = Number(rest[19]);
        if (Number.isFinite(ticks)) out.set(pid, btimeSec * 1000 + (ticks * 1000) / 100);
      } catch {
        // process disparu entre les deux lectures — pas d'entrée
      }
    }
    return out;
  }

  if (process.platform === 'win32') {
    // Lot borné : garde la ligne de commande loin de sa limite.
    const CHUNK = 40;
    for (let i = 0; i < wanted.length; i += CHUNK) {
      const chunk = wanted.slice(i, i + CHUNK);
      const filter = chunk.map((p) => `ProcessId=${p}`).join(' or ');
      try {
        const res = spawnSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `Get-CimInstance Win32_Process -Filter "${filter}" | ForEach-Object { "$($_.ProcessId) $(([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds())" }`,
          ],
          { encoding: 'utf8', timeout: 15_000, windowsHide: true }
        );
        for (const line of (res.stdout ?? '').split(/\r?\n/)) {
          const m = line.trim().match(/^(\d+)\s+(-?\d+)$/);
          if (!m) continue;
          const ms = Number(m[2]);
          if (Number.isFinite(ms)) out.set(Number(m[1]), ms);
        }
      } catch {
        // PowerShell absent/refusé — pas de signal pour ce lot
      }
    }
    return out;
  }

  return out; // autres plateformes : vivacité legacy, aucun changement
}

/**
 * #4554 — un process dont le démarrage est POSTÉRIEUR au mtime du fichier qu'il
 * est censé avoir écrit ne l'a pas écrit : son PID a été recyclé. Sans signal
 * d'identité (map sans entrée), on ne conclut pas.
 *
 * W2 (review ms#1665) : une heure de démarrage « dans le futur » n'est pas un
 * fait mais un instrument cassé — `/proc` lu avec un `USER_HZ` erroné, ou une
 * dérive d'horloge, pousse le calcul APRÈS `Date.now()`. Conclure « recyclé »
 * sur ce signal déplacerait l'erreur vers DELETE, c'est-à-dire la suppression
 * du staging d'un écrivain vivant. Un signal impossible vaut « pas de
 * signal » : on garde le fichier.
 */
function isPidRecycled(pid: number, fileMtimeMs: number, starts: Map<number, number>): boolean {
  const started = starts.get(pid);
  if (started === undefined) return false;
  if (started > Date.now() + PID_IDENTITY_TOLERANCE_MS) return false; // W2 : instrument cassé, pas un fait
  return started > fileMtimeMs + PID_IDENTITY_TOLERANCE_MS;
}

/**
 * #4554 — point d'injection des tests : remplacer la lecture d'identité par une
 * map déterministe (un vrai PID recyclé ne se fabrique pas à la demande).
 * Restaurer `__pidIdentityHooks.processStartTimesMs` après le test.
 */
export const __pidIdentityHooks = { processStartTimesMs };

/**
 * #4003 — sweep des staging `*.md.<pid>[.<seq>].tmp` orphelins de dashboards/ (legacy) et du répertoire de staging hors-arbre.
 *
 * Les chemins d'écriture (#3782, complétés #4286) staged chaque write dans
 * `<fichier>.<pid>.<seq>.tmp` (anciennement `.<pid>.tmp`) puis copy-in-place +
 * unlink sous try/finally ; un writer tué avant l'unlink laisse son staging
 * derrière, et aucun run ultérieur ne le reconnaît (PID différent) —
 * accumulation DriveFS jusqu'à saturation. Le sweep ne supprime un staging que
 * si les DEUX conditions tiennent :
 *   - plus vieux que `minAgeMs` (défaut 15 min : un write vivant tient son tmp
 *     au pire le budget d'append, ~2 min mesuré le 30/09) ;
 *   - son PID est mort sur CETTE machine. Le store est partagé flotte
 *     (GDrive) : une collision de PID cross-machine ferait prendre le writer
 *     vivant d'une autre machine pour un mort — la porte d'âge rend cette
 *     fenêtre impossible (le tmp d'un writer actif a quelques secondes).
 *
 * Best-effort : jamais d'exception, les échecs individuels sont comptés
 * `skipped`. Appelé une fois au démarrage du serveur (index.ts), testable
 * directement (opts.minAgeMs).
 *
 * W1 (review ms#1665) — l'identité PID (#4554) ne s'applique QUE au répertoire
 * de staging hors-arbre, machine-local : c'est le seul lieu où la table des
 * process de CET hôte décrit l'écrivain. `dashboards/` vit sur le store G:
 * partagé flotte — le PID du nom de fichier a été attribué par la machine qui
 * a écrit, pas par celle qui sweep ; y lire NOTRE table produirait un verdict
 * « recyclé » à propos d'un process qui n'a jamais pu écrire ce fichier. Sur
 * le store partagé, la sémantique reviewée d'avant #4554 tient : porte d'âge +
 * PID mort, jamais d'identité.
 */
export async function sweepOrphanDashboardTmpFiles(
  opts?: { minAgeMs?: number }
): Promise<{ swept: string[]; skipped: string[] }> {
  const minAge = opts?.minAgeMs ?? TMP_SWEEP_MIN_AGE_MS;
  const swept: string[] = [];
  const skipped: string[] = [];
  // Le store (staging déjà sur disque d'avant le fix racine-Drive) ET le
  // répertoire de staging hors-arbre : mêmes règles âge + PID mort dans
  // les deux lieux ; l'identité (#4554) ne complète la décision que dans
  // le staging, où l'écrivain est local (W1).
  const stagingDir = path.resolve(getDashboardStagingDir());
  const now = Date.now();
  for (const dir of [getDashboardsDir(), getDashboardStagingDir()]) {
    let entries: string[];
    try {
      entries = await fs.readdir(dir);
    } catch {
      continue; // store absent/illisible — rien à sweeper ici
    }
    // #4554 — deux passes : l'identité des PID se lit en UN lot par répertoire
    // (un spawn PowerShell par fichier coûterait plus que le sweep entier).
    const owners: { entry: string; full: string; pid: number; mtimeMs: number }[] = [];
    for (const entry of entries) {
      // #4286 — deux formes reconnues, le PID reste le groupe 1 : le staging
      // per-appel `.<pid>.<seq>.tmp` ET l'ancien `.<pid>.tmp` (les fichiers déjà
      // sur disque d'avant la PR). Changer le suffixe sans cette regex
      // orphelinerait les staging futurs du sweep.
      const m = entry.match(/\.md\.(\d+)(?:\.\d+)?\.tmp$/);
      if (!m) continue;
      const pid = parseInt(m[1], 10);
      const full = path.join(dir, entry);
      try {
        const st = await fs.stat(full);
        if (now - st.mtimeMs < minAge || pid === process.pid) {
          skipped.push(entry);
          continue;
        }
        if (!isPidAlive(pid)) {
          await fs.unlink(full);
          swept.push(entry);
          continue;
        }
        // Vivant au sens du PID — reste à savoir si c'est l'ÉCRIVAIN (#4554).
        owners.push({ entry, full, pid, mtimeMs: st.mtimeMs });
      } catch {
        skipped.push(entry);
      }
    }
    if (owners.length === 0) continue;
    // W1 : hors du staging local (ie sur le store G: partagé), la table des
    // process locale ne décrit pas l'écrivain — pas de verdict d'identité, le
    // fichier vivant-au-PID est gardé, exactement comme avant #4554.
    if (path.resolve(dir) !== stagingDir) {
      for (const o of owners) skipped.push(o.entry);
      continue;
    }
    const starts = __pidIdentityHooks.processStartTimesMs(owners.map((o) => o.pid));
    for (const o of owners) {
      if (!isPidRecycled(o.pid, o.mtimeMs, starts)) {
        skipped.push(o.entry);
        continue;
      }
      try {
        await fs.unlink(o.full);
        swept.push(o.entry);
      } catch {
        skipped.push(o.entry);
      }
    }
  }
  if (swept.length > 0) {
    logger.info('[TmpSweep #4003] staging orphelins supprimés', { count: swept.length, swept });
  }
  return { swept, skipped };
}

// === Cross-process condensation file-lock (#2818) ===
//
// The in-process `withKeyLock` above serializes condensations WITHIN one MCP
// process. But each Claude session runs its own roo-state-manager process, and
// the dashboards live on GDrive-shared `.shared-state/` written by 6 machines.
// Without a shared lock, N agents that all hit the 92% threshold each run the
// full multi-minute LLM condense concurrently; N−1 results are then discarded by
// the applyCondensedWithMerge/#2328 `lastCondensedAt` guard — AFTER the tokens
// and wall-clock are already spent.
//
// #3782 locks-off-Drive — the lock used to be a file in dashboards/ on the
// GDrive store, which Drive RE-PARENTS to the drive root under contention
// (58 orphans measured, po-2027 26/09): the lock becomes invisible to peers
// and litters the store. The lock is now layered:
//
//   - Layer 1 (PG half present): consultative row in roosync_dashboard_locks
//     (migration 009) — atomic INSERT, TTL steal on the single PG clock, all
//     fleet machines serialize on it. Errors/timeouts degrade to layer 2.
//   - Layer 2 (fallback): machine-local tmpdir file lock (wx create, TTL
//     steal, garbage steal — same semantics as the old GDrive file lock).
//     Serializes same-machine processes only; cross-machine correctness rests
//     on the #2328 merge guard, exactly as the old best-effort path did.
//
// Contract (unchanged):
//   - First appender to reach condense wins and condenses.
//   - Losers SKIP the condense entirely. Their message is already persisted
//     (append-first), and the winner's condensation re-reads disk and stitches
//     it back in via applyCondensedWithMerge (#2328). A skip is not a loss.
//   - A crashed holder (never released) is recovered after the TTL (PG row
//     steal, or tmpdir file steal on the fallback layer).

// Exported (with tryAcquire/release below) for unit tests — the cross-process
// contract is pure filesystem and is verified directly rather than by driving
// the full append+LLM path.
export interface CondenseLockInfo {
  machineId: string;
  workspace: string;
  pid: number;
  acquiredAt: string; // ISO 8601
}

/**
 * #3782 locks-off-Drive — directory of the machine-local fallback lock files.
 * NEVER on the GDrive store: under contention Drive re-parents lock files to
 * the drive root (58 orphans measured, po-2027 26/09), making them invisible
 * to peers. Env-overridable (`ROOSYNC_LOCK_DIR`) for tests.
 */
export function getLockDir(): string {
  return process.env.ROOSYNC_LOCK_DIR || path.join(os.tmpdir(), 'roosync-locks');
}

/**
 * Fallback lock filename for a dashboard key: sha256(key), NOT the raw key —
 * dashboard keys are attacker-shaped file names on a shared store (#1134
 * traversal family), and the tmpdir is world-writable by definition. The
 * `.condense.lock` / `.append.lock` suffix survives the hash so extension-based
 * scans keep working.
 */
function hashedLockName(key: string, suffix: string): string {
  return `${createHash('sha256').update(key, 'utf8').digest('hex')}${suffix}`;
}

/** PG lock-row key for the condense lock of a dashboard key. */
function condenseLockRowKey(key: string): string {
  return `condense:${key}`;
}

/** PG lock-row key for the append lock of a dashboard key. */
function appendLockRowKey(key: string): string {
  return `append:${key}`;
}

/**
 * Lock file path for a dashboard key. Uses `.condense.lock` (not `.md`) so
 * handleList / archive scans — which match `*.md` — never pick it up.
 */
export function getCondenseLockPath(key: string): string {
  return path.join(getLockDir(), hashedLockName(key, '.condense.lock'));
}

/** Human-readable holder identity for stall diagnostics. */
function summarizeCondenseLockHolder(holder: CondenseLockInfo): string {
  return `${holder.machineId}:${holder.workspace}#${holder.pid}`;
}

/** Compact age for the stall suffix — the TTL (~15 min) bounds the scale, so seconds/minutes suffice. */
function formatCondenseLockAge(ageMs: number): string {
  if (ageMs < 120000) return `${Math.max(1, Math.round(ageMs / 1000))} s`;
  return `${Math.round(ageMs / 60000)} min`;
}

/** #5359 — PG's verdict on the holder of a lock-held stall, for the stall phrase. */
function condenseLockLivenessPhrase(liveness: RooSyncLockHolderLiveness | undefined): string {
  if (liveness === 'alive') return ' — détenteur vivant (balise PG)';
  if (liveness === 'unknown') return ' — détenteur vivant ou mort, indécidable (pas de balise PG ni de réponse)';
  return '';
}

/** Parse a lock payload (file or PG row) — null when it isn't CondenseLockInfo-shaped. */
function asCondenseLockInfo(holder: unknown): CondenseLockInfo | null {
  if (holder && typeof holder === 'object' && typeof (holder as CondenseLockInfo).machineId === 'string') {
    return holder as CondenseLockInfo;
  }
  return null;
}

/**
 * Stall diagnostics (web2 05/10) — WHO holds the condense lock for `key` and
 * SINCE WHEN. Called on the rare condensationStalled='lock-held' path: a fresh
 * age (<2 min) reads as a healthy concurrent condense by another host; an age
 * approaching CONDENSE_LOCK_TTL_MS says the TTL steal is near. PG layer first
 * (same order as acquisition, fleet-wide, server clock), machine-local lock
 * file as fallback. null when neither yields a parseable holder — the stall
 * stays visible, just without the age qualifier.
 */
export async function readCondenseLockHolderInfo(
  key: string
): Promise<{ holder: string; ageMs: number } | null> {
  const pgRow = await readDashboardSharedLock(condenseLockRowKey(key));
  if (pgRow) {
    const info = asCondenseLockInfo(pgRow.holder);
    // #5359 — the PG clock measures the age (the reader's clock may sit
    // minutes away: an age read across clocks is what made the 12/12 stall
    // unreadable — "vol au-delà de 1020 s" on a 728 s lock).
    const ageMs = Number.isFinite(pgRow.ageMs)
      ? (pgRow.ageMs as number)
      : Date.now() - new Date(pgRow.acquiredAt).getTime();
    if (info && Number.isFinite(ageMs)) {
      return { holder: summarizeCondenseLockHolder(info), ageMs };
    }
  }
  try {
    const raw = await fs.readFile(getCondenseLockPath(key), 'utf8');
    const info = asCondenseLockInfo(JSON.parse(raw));
    if (!info) return null;
    const ageMs = Date.now() - new Date(info.acquiredAt).getTime();
    if (!Number.isFinite(ageMs)) return null;
    return { holder: summarizeCondenseLockHolder(info), ageMs };
  } catch {
    return null;
  }
}

/**
 * Identity predicate for a lock holder, shared by the condense and append locks
 * (both stamp a `CondenseLockInfo`). The same triple governs "did my payload
 * survive the DriveFS merge" and "may I delete this lock" — keeping it in one
 * place stops the two from drifting apart.
 */
function sameLockHolder(a: CondenseLockInfo, b: CondenseLockInfo): boolean {
  return a.machineId === b.machineId && a.pid === b.pid && a.acquiredAt === b.acquiredAt;
}

/**
 * Is an existing condense lock old enough to be treated as abandoned by a
 * crashed holder? An unparseable timestamp counts as stale: reclaiming garbage
 * beats letting it wedge condensation for a saturated dashboard.
 */
function isCondenseLockStale(existing: CondenseLockInfo): boolean {
  const ageMs = Date.now() - new Date(existing.acquiredAt).getTime();
  if (!Number.isFinite(ageMs)) return true;
  return ageMs >= CONDENSE_LOCK_TTL_MS + condenseLockClockSkewMs();
}

/**
 * Try to acquire the cross-process condensation lock for `key`.
 * Returns true if this caller now holds the lock (and MUST release it), false if
 * a fresh holder already owns it (caller should skip condensing).
 *
 * Layered (#3782 locks-off-Drive): PG consultative row first (fleet-wide when
 * the PG half is present — atomic INSERT, TTL steal on the single PG clock);
 * 'unavailable' (no PG / error / timeout) degrades to the machine-local tmpdir
 * file lock, which serializes same-machine processes only.
 *
 * Fail-OPEN: on any unexpected filesystem error we return true (proceed to
 * condense). A bug in the locking layer must never be able to wedge condensation
 * for a saturated dashboard — the pre-lock behavior (everyone condenses) is the
 * safe fallback.
 *
 * #5359 — the PG row is taken WITH its liveness beacon: this holder keeps a
 * PG session for the whole hold, so the next writer takes the row back at once
 * if this host dies with the pass; and a row whose holder is already gone is
 * taken back now, not at the TTL (the 12/12 incident paid ~3 h 30 of a
 * saturated dashboard for waiting). On 'acquired' the caller MUST release
 * through releaseCondenseLock, which drops both the row and its beacon.
 *
 * @param out `holderLiveness` = PG's verdict on the holder that kept us out
 *   ('gone' when we took the row from a dead one); undefined when PG said
 *   nothing, including on the machine-local fallback layer, which has no
 *   beacon.
 */
export async function tryAcquireCondenseLock(
  key: string,
  holder: CondenseLockInfo,
  out?: { holderLiveness?: RooSyncLockHolderLiveness }
): Promise<boolean> {
  const payload = JSON.stringify(holder);
  const lockKey = condenseLockRowKey(key);
  const beacon: RooSyncLockBeaconOptions = { beacon: true };
  const pg = await acquireDashboardSharedLock(lockKey, payload, condenseLockReclaimBoundMs(), beacon);
  if (out) out.holderLiveness = beacon.holderLiveness;
  if (pg === 'acquired') {
    if (beacon.holderLiveness === 'gone') {
      logger.warn('Condense lock held by a DEAD holder — reclaimed now instead of at the TTL (#5359)', {
        key,
        by: `${holder.machineId}:${holder.workspace}#${holder.pid}`,
      });
    }
    return true;
  }
  if (pg === 'held') {
    logger.info('Condense lock held by a live holder (PG row) — skipping redundant condense (#3782)', {
      key,
      holderLiveness: beacon.holderLiveness ?? 'unknown',
    });
    return false;
  }
  // 'unavailable' → machine-local fallback layer.
  const lockPath = getCondenseLockPath(key);
  try {
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
    // Atomic exclusive-create: fails with EEXIST if a lock file already exists.
    await fs.writeFile(lockPath, payload, { encoding: 'utf8', flag: 'wx' });
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'EEXIST') {
      // Unexpected FS error (permissions, tmpdir hiccup) — fail open.
      logger.debug('Condense lock acquire errored, failing open (will condense)', {
        key, error: err instanceof Error ? err.message : String(err)
      });
      return true;
    }
    // Lock exists — inspect its age.
    try {
      const raw = await fs.readFile(lockPath, 'utf8');
      const existing = JSON.parse(raw) as CondenseLockInfo;
      const ageMs = Date.now() - new Date(existing.acquiredAt).getTime();
      if (!isCondenseLockStale(existing)) {
        // Fresh holder — respect it, skip condensing.
        logger.info('Condense lock held by fresh holder — skipping redundant condense (#2818)', {
          key,
          heldBy: `${existing.machineId}:${existing.workspace}#${existing.pid}`,
          ageSeconds: Math.round(ageMs / 1000)
        });
        return false;
      }
      // Stale (holder likely crashed) — steal by overwriting, then proceed.
      logger.warn('Condense lock is stale — stealing (previous holder likely crashed) (#2818)', {
        key,
        stolenFrom: `${existing.machineId}:${existing.workspace}#${existing.pid}`,
        ageSeconds: Number.isFinite(ageMs) ? Math.round(ageMs / 1000) : 'unparseable',
        ttlSeconds: Math.round(CONDENSE_LOCK_TTL_MS / 1000)
      });
      await fs.writeFile(lockPath, payload, { encoding: 'utf8', flag: 'w' });
      return true;
    } catch (inner: unknown) {
      // Could not read/parse the existing lock (corrupt or vanished mid-check).
      // Reclaim it so a garbage lock can't wedge condensation forever.
      logger.warn('Condense lock unreadable — reclaiming (#2818)', {
        key, error: inner instanceof Error ? inner.message : String(inner)
      });
      try {
        await fs.writeFile(lockPath, payload, { encoding: 'utf8', flag: 'w' });
      } catch { /* best-effort */ }
      return true;
    }
  }
}

/**
 * Release the condensation lock for `key`, but ONLY if we still own it (same
 * machineId + pid + acquiredAt). This avoids deleting a lock that a stealer legitimately
 * took over after our TTL expired. Best-effort: a failed unlink is harmless
 * (the next holder's TTL check recovers it). Releases BOTH layers — whichever
 * one this acquisition actually used, the other is a no-op.
 */
export async function releaseCondenseLock(key: string, holder: CondenseLockInfo): Promise<void> {
  const payload = JSON.stringify(holder);
  // #5359 — the beacon goes with the row; whichever of the two this
  // acquisition actually holds, the other half is a no-op.
  await releaseDashboardSharedLock(condenseLockRowKey(key), payload, { beacon: true });
  const lockPath = getCondenseLockPath(key);
  try {
    const raw = await fs.readFile(lockPath, 'utf8');
    const existing = JSON.parse(raw) as CondenseLockInfo;
    if (sameLockHolder(existing, holder)) {
      await fs.unlink(lockPath);
    } else {
      logger.debug('Condense lock not released — owned by another holder now (#2818)', {
        key,
        currentHolder: `${existing.machineId}:${existing.workspace}#${existing.pid}`
      });
    }
  } catch {
    // Lock already gone or unreadable — nothing to release.
  }
}

// === #4527 — condensation DÉTACHÉE de la réponse d'append ===
//
// Le message est déjà persisté (WRITE-FIRST) avant toute condensation ; la
// passe ne produit rien dont l'appelant ait besoin pour continuer. La garder
// synchrone faisait payer à chaque appender le timeout primaire complet (90 s
// mesurés sur ai-01 le 03/11, KV 90,1 %) pour un résultat qui n'intéresse que
// la condensation SUIVANTE.
//
// Le verrou est acquis par l'appelant AVANT le détachement, puis relâché par la
// passe elle-même : deux franchissements pendant une passe en vol ne peuvent
// donc pas lancer deux passes (le second voit `lock-held`, #2818/#3782).
//
// Sortie de l'hôte en cours de passe : le message et le statut restent tels
// quels (aucune écriture n'a eu lieu), le verrou expire par son TTL, et le
// prochain appender au-dessus du seuil refait une passe. Rien à drainer ici —
// c'est le choix de conception retenu dans #4527, pas un oubli.
const fillWarnLatched = new Set<string>();
const detachedCondenseInFlight = new Map<string, Promise<void>>();

/**
 * #4536 (#4527 follow-up) — issue de la dernière passe de condensation
 * DÉTACHÉE terminée pour une clé. L'append qui a lancé la passe a répondu
 * avant sa fin (`condensationDeferred`) : sans ce registre, le verdict
 * (ok / fork suspecté / GDrive dégradé / erreur) n'était visible que du
 * journal de l'hôte — la prochaine lecture/append de la clé ne pouvait pas
 * le rendre.
 */
export interface DetachedCondenseOutcome {
  /** Quand la passe a terminé (ISO) — distingue une trace fraîche d'une périmée. */
  finishedAt: string;
  outcome: 'ok' | 'fork-suspected' | 'gdrive-degraded' | 'error';
  /** Diagnostic complet de la passe (outcome LLM, stats par jambe, durée, archivés). */
  diag: CondenseAttemptInfo;
  /** Message de l'erreur (uniquement `outcome: 'error'`). */
  error?: string;
}
const detachedCondenseOutcomes = new Map<string, DetachedCondenseOutcome>();

/**
 * Attend la passe détachée en cours pour `key` (tests, diagnostics). Résout
 * immédiatement quand aucune passe n'est en vol.
 */
export function awaitDetachedCondense(key: string): Promise<void> {
  return detachedCondenseInFlight.get(key) ?? Promise.resolve();
}

/** Réinitialise le registre des issues détachées (isolation entre tests). */
export function resetDetachedCondenseOutcomes(): void {
  detachedCondenseOutcomes.clear();
}

/**
 * #4608 — `machine:workspace` of the seat that owns a pass, recorded in the
 * durable `condense_state` row. Measured 09/11: `condense_state:global` said
 * `ok` at 07:38:10Z while the G: file still carried `lastCondensedAt`
 * 00:52:45Z, and `workspace-CoursIA` followed normally in the same window —
 * telling a writer-side gap from a mount-side lag needs to know WHICH seat
 * ran the pass, and the registry carried no seat at all.
 */
function condenseSeat(holder: CondenseLockInfo): string {
  return holder.workspace ? `${holder.machineId}:${holder.workspace}` : holder.machineId;
}

/**
 * #4131 — contrôle d'atterrissage : la passe enregistrait `ok` dès que
 * l'écriture miroir RENDAIT sans erreur, mais « sans erreur » ≠ « le fichier
 * a suivi » (mesuré 09/11 : `condense_state:global` ok @ 07:38:10Z pendant
 * que le fichier portait `lastCondensedAt` 00:52:45Z — et `workspace-CoursIA`
 * suivait normalement dans la même fenêtre). Relit la MOITIÉ FICHIER seule
 * (jamais PG : le store primaire dirait toujours « atterri ») et compare le
 * tampon de condensation du fichier à celui de la passe.
 *
 *   landed — le fichier porte un tampon ≥ celui de la passe (une collision
 *            gagnée par une passe concurrente compte : quelqu'un a atterri
 *            plus récent) ;
 *   stale  — fichier présent au tampon plus ancien, ou ABSENT alors que
 *            l'écriture a réussi : le fichier n'a pas suivi ;
 *   unknown — la relecture elle-même a échoué (DriveFS dégradé, lecture
 *            bornée en timeout) : pas d'opinion, jamais un verdict d'échec.
 *
 * `passStamp` absent (passe sans tampon) → null : rien à vérifier. Vue du
 * siège écrivain par construction — la propagation inter-sièges DriveFS
 * reste l'affaire du tick d'export.
 *
 * Cas mesuré 10/11 (8 clés, scan condense_state × fichiers G:) : PG porte le
 * tampon de la passe, le fichier reste des HEURES à des JOURS en arrière —
 * `workspace-CoursIA-2` PG 10/11 00:38:38Z vs fichier 08/09 19:55:41Z
 * (~62 jours), `workspace-Maintenance` PG 09/11 23:56:34Z vs fichier
 * 06/10 (~34 jours) — alors que les mtimes bougent toutes les ~4 h (append /
 * export miroir). Une écriture post-passe NE PORTE donc pas forcément
 * l'état condensé : l'hypothèse mtime de noteLandingSighting (#4608) retourne
 * « no opinion » sur ces clés pour toujours. Le read-back du tampon est le
 * seul instrument qui mesure l'atterrissage du CONTENU condensé.
 */
export async function verifyCondenseLanding(
  key: string,
  passStamp: string | undefined
): Promise<'landed' | 'stale' | 'unknown' | null> {
  if (!passStamp) return null;
  try {
    const fileDashboard = await readDashboardFromGdrive(key);
    const fileStamp = fileDashboard?.intercom.lastCondensedAt;
    if (!fileStamp) return 'stale';
    return fileStamp >= passStamp ? 'landed' : 'stale';
  } catch (err) {
    logger.debug('condense landing read-back failed (no opinion)', {
      key,
      error: err instanceof Error ? err.message : String(err),
    });
    return 'unknown';
  }
}

/**
 * #2464/#4608 — empreinte du payload de condensation (messages à archiver +
 * statut courant). Partagée entre le bloc CONDENSE-AFTER de handleAppend et
 * l'armeur du sweep (#4608 option b) : les deux chemins doivent sauter
 * exactement le même contenu, sinon une passe armée par le sweep peut
 * re-condenser ce que l'append vient de sauter (et réciproquement) — la
 * dérive des deux formules serait un skip creux dans un sens, une boucle de
 * passes dans l'autre.
 */
function condensePayloadHashOf(dashboard: Dashboard, effectiveKeep: number): string {
  // #5965 — même frontière que `condenseIntercom` (par groupes) : une empreinte
  // calculée sur un autre ensemble ne prouve plus ce que la passe saute.
  const statusBytes = Buffer.byteLength(dashboard.status?.markdown || '', 'utf8');
  const { boundary } = archiveBoundaryOf(dashboard.intercom.messages, effectiveKeep, statusBytes);
  const condensePayload = dashboard.intercom.messages
    .slice(0, boundary)
    .map(m => `${m.timestamp || ''}|${m.content || ''}`)
    .join('\n')
    + '\n[STATUS]\n'
    + (dashboard.status?.markdown || '');
  return createHash('sha256').update(condensePayload).digest('hex').substring(0, 16);
}

function startDetachedCondense(
  key: string,
  snapshot: Dashboard,
  keepCount: number,
  payloadHash: string,
  lockHolder: CondenseLockInfo
): void {
  const startedAt = Date.now();
  const diag = newDiagnostic('post-append');
  const run = (async () => {
    let condenseWv: WriteVerifyResult | undefined;
    try {
      const beforeCount = snapshot.intercom.messages.length;
      const condensedDashboard = await condenseIntercom(key, snapshot, keepCount, diag);
      const newlyArchived = beforeCount - condensedDashboard.intercom.messages.length;
      diag.elapsedMs = Date.now() - startedAt;
      diag.archivedMessageCount = Math.max(0, newlyArchived);
      logger.info('Detached condensation finished (#4527)', {
        key,
        outcome: diag.outcome,
        elapsedMs: diag.elapsedMs,
        archived: diag.archivedMessageCount,
        ...(diag.statusKept ? { statusKept: true } : {}),
      });
      if (newlyArchived > 0) {
        lastCondenseHash.set(key, payloadHash);
        // #4527 review (ai-01, 04/11) — la relecture-fusion ET l'écriture finale
        // d'applyCondensedWithMerge doivent se trouver sous le MÊME verrou de clé
        // que le dispatcher `append` (case 'append'). Détachée, la passe écrivait
        // hors de ce verrou : un append de la même clé pouvait atterrir entre la
        // relecture de la fusion et son écriture, puis être écrasé (reproduit par
        // Hermes). Le verrou est tenu SEULEMENT autour de l'écriture — la passe LLM
        // ci-dessus reste dehors : elle dure des minutes et rien ne doit s'y
        // sérialiser.
        condenseWv = await withKeyLock(key, () =>
          applyCondensedWithMerge(key, snapshot, condensedDashboard)
        );
        // #3774 critère 3 — cette écriture n'a plus d'appelant pour porter son
        // verdict (le chemin synchrone l'accumule dans writeVerify). Sans ce
        // journal, un fork DriveFS ou une moitié GDrive dégradée apparus pendant
        // la passe détachée restaient invisibles.
        if (condenseWv?.forkSuspected) {
          logger.warn('[FORK SUSPECTÉ #3482] écriture de condensation détachée déviée — relire le canonique avant tout retry', {
            key,
            forkDetail: condenseWv.forkDetail,
            forkPath: condenseWv.forkPath,
            diag,
          });
        }
        if (condenseWv?.gdriveDegraded) {
          logger.warn('[GDRIVE DÉGRADÉ #4131] condensation détachée : le store PG a porté l\'écriture', {
            key,
            error: condenseWv.gdriveDegraded,
            diag,
          });
        }
        // #4131 — contrôle d'atterrissage : le `ok` durable était écrit dès que
        // l'écriture rendait sans erreur ; la preuve que le FICHIER a suivi
        // manquait (mesuré 09/11). Read-back de la moitié fichier seule, le
        // verdict part au registre durable avec le siège qui l'a mesuré.
        const landing = await verifyCondenseLanding(
          key,
          condensedDashboard.intercom.lastCondensedAt
        );
        if (landing) {
          await markCondenseLanding(key, landing, condenseSeat(lockHolder));
          if (landing === 'stale') {
            logger.warn('[#4131] condensation détachée enregistrée mais le fichier n\'a pas suivi — read-back stale', {
              key,
              passStamp: condensedDashboard.intercom.lastCondensedAt,
              seat: condenseSeat(lockHolder),
            });
          }
        }
      }
      // #4536 — verdict retenu par clé : l'append qui a lancé cette passe a déjà
      // répondu, la prochaine lecture/append de la clé rend l'issue ici.
      detachedCondenseOutcomes.set(key, {
        finishedAt: new Date().toISOString(),
        outcome: condenseWv?.forkSuspected
          ? 'fork-suspected'
          : condenseWv?.gdriveDegraded
            ? 'gdrive-degraded'
            : 'ok',
        diag,
      });
      // #4608 — même verdict, côté DURABLE : fork/dégradé = l'écriture n'est pas
      // garantie d'avoir atterri côté canon → `error` (l'horloge continue) ;
      // sinon le rétrécissement a atterri (`truncated` pour le repli #1792).
      await markCondenseOutcome(
        key,
        condenseWv?.forkSuspected || condenseWv?.gdriveDegraded
          ? 'error'
          : diag.outcome === 'fallback-truncated'
            ? 'truncated'
            : (diag.archivedMessageCount ?? 0) > 0 ? 'ok' : 'error',
        condenseSeat(lockHolder)
      );
    } catch (err) {
      diag.outcome = 'llm-failed-injected';
      diag.elapsedMs = Date.now() - startedAt;
      detachedCondenseOutcomes.set(key, {
        finishedAt: new Date().toISOString(),
        outcome: 'error',
        error: err instanceof Error ? err.message : String(err),
        diag,
      });
      // #4608 — l'échec d'une passe détachée mourait avec son hôte ; il est
      // désormais durable pour le prochain append (relance) et l'organe [WARN].
      await markCondenseOutcome(key, 'error', condenseSeat(lockHolder));
      // #4536 — le diag COMPLET voyage dans le warn : {key, elapsedMs, error}
      // seul ne disait rien de la cause (jambe en échec, tentatives, repli).
      logger.warn('Detached condensation failed — message and previous status intact (#4527)', {
        key,
        elapsedMs: diag.elapsedMs,
        error: err instanceof Error ? err.message : String(err),
        diag,
      });
    } finally {
      try {
        // Release only if we still own it (pid+acquiredAt), same as the sync path.
        await releaseCondenseLock(key, lockHolder);
      } catch (releaseErr) {
        logger.debug('Detached condensation lock release failed (TTL will recover)', {
          key,
          error: releaseErr instanceof Error ? releaseErr.message : String(releaseErr),
        });
      }
    }
  })();
  detachedCondenseInFlight.set(key, run);
  void run.finally(() => {
    if (detachedCondenseInFlight.get(key) === run) detachedCondenseInFlight.delete(key);
  }).catch(() => { /* run ne rejette pas — ce catch garde le finally silencieux */ });
}

// === Cross-process append file-lock (#3205 write-side) ===
// Same lock-file family as the #2818 condense lock (wx exclusive-create, TTL
// steal, ownership-checked release) but with WAIT semantics: a concurrent
// appender retries until the holder releases, because skipping an append IS
// the message loss this lock exists to prevent.

/**
 * Lock file path for a dashboard key's append window. `.append.lock` (not
 * `.md`) so handleList / archive scans never pick it up. Same #3782 hashed
 * tmpdir scheme as the condense lock.
 */
export function getAppendLockPath(key: string): string {
  return path.join(getLockDir(), hashedLockName(key, '.append.lock'));
}

/**
 * Try to acquire the cross-process append lock for `key`, retrying while a
 * fresh holder owns it. Layered (#3782 locks-off-Drive): PG consultative row
 * first (fleet-wide), retried within the same acquire budget; 'unavailable'
 * (no PG / error / timeout) degrades to the machine-local tmpdir file lock.
 *
 * @returns true if this caller now holds the lock (and MUST release it in a
 *   `finally`); false if the acquire budget was exhausted — the caller should
 *   then proceed WITHOUT the lock (fail-OPEN) and MUST NOT release it. A rare
 *   unserialized race is strictly better than a blocked append: the pre-lock
 *   behavior is the fallback.
 */
export async function acquireAppendLock(key: string, holder: CondenseLockInfo): Promise<boolean> {
  const payload = JSON.stringify(holder);
  const deadline = Date.now() + appendLockAcquireBudgetMs();
  // Layer 1 — PG row. If PG is ANSWERING but the lock stays held through the
  // whole budget, fail open WITHOUT touching the file layer: a machine-local
  // "acquisition" would give the caller the illusion of serialization while
  // the real (PG) holder is live.
  for (;;) {
    const pg = await acquireDashboardSharedLock(appendLockRowKey(key), payload, appendLockTtlMs());
    if (pg === 'acquired') {
      return true;
    }
    if (pg !== 'held') {
      // 'unavailable' — or ANY value outside the contract (undefined from a
      // stripped mock, a future status): degrade to the machine-local layer.
      // Only an explicit 'held' is a fresh live holder worth waiting for.
      break;
    }
    if (Date.now() >= deadline) {
      logger.warn('Append lock budget exhausted (PG held) — proceeding unserialized (fail-open) (#3205 write)', {
        key, budgetMs: appendLockAcquireBudgetMs()
      });
      return false;
    }
    await new Promise(resolve => setTimeout(resolve, appendLockRetryMs()));
  }
  // Layer 2 — machine-local tmpdir file lock (PG unreachable).
  const lockPath = getAppendLockPath(key);
  try {
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
  } catch { /* best-effort: the wx below fails open on a bad dir */ }
  for (;;) {
    try {
      await fs.writeFile(lockPath, payload, { encoding: 'utf8', flag: 'wx' });
      return true;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') {
        // Unexpected FS error — fail open, proceed unserialized.
        logger.debug('Append lock acquire errored, failing open (#3205 write)', {
          key, error: err instanceof Error ? err.message : String(err)
        });
        return false;
      }
    }
    // Held — fresh or stale?
    try {
      const raw = await fs.readFile(lockPath, 'utf8');
      let existing: CondenseLockInfo;
      try {
        existing = JSON.parse(raw) as CondenseLockInfo;
      } catch {
        // Garbage holder (web1 c.318): a parsed lock is a valid holder that
        // releaseAppendLock can clean up, but an unparsable one never will be —
        // so the TTL comment's promise only holds if we steal it here. Otherwise
        // every append pays the full budget, forever, until a human deletes it.
        logger.warn('Append lock unparsable — stealing (garbage holder) (#3205 write)', { key });
        await fs.writeFile(lockPath, payload, { encoding: 'utf8', flag: 'w' });
        return true;
      }
      const ageMs = Date.now() - new Date(existing.acquiredAt).getTime();
      if (!(Number.isFinite(ageMs) && ageMs < appendLockTtlMs())) {
        logger.warn('Append lock stale — stealing (holder likely crashed) (#3205 write)', {
          key,
          stolenFrom: `${existing.machineId}:${existing.workspace}#${existing.pid}`,
          ageSeconds: Number.isFinite(ageMs) ? Math.round(ageMs / 1000) : 'unparseable',
          ttlSeconds: Math.round(appendLockTtlMs() / 1000)
        });
        await fs.writeFile(lockPath, payload, { encoding: 'utf8', flag: 'w' });
        return true;
      }
    } catch {
      // Vanished mid-check (ENOENT) or a transient read error — loop: the next
      // wx either wins the path or re-enters the held branch. Garbage is stolen
      // at the parse above, never here.
    }
    if (Date.now() >= deadline) {
      logger.warn('Append lock budget exhausted — proceeding unserialized (fail-open) (#3205 write)', {
        key,
        budgetMs: appendLockAcquireBudgetMs()
      });
      return false;
    }
    await new Promise(resolve => setTimeout(resolve, appendLockRetryMs()));
  }
}

/**
 * Release the append lock for `key`, only if still owned (same machineId +
 * pid + acquiredAt). A failed unlink is harmless — the TTL steal recovers.
 * Releases BOTH layers (#3782) — whichever one this acquisition actually used,
 * the other is a no-op.
 */
export async function releaseAppendLock(key: string, holder: CondenseLockInfo): Promise<void> {
  await releaseDashboardSharedLock(appendLockRowKey(key), JSON.stringify(holder));
  const lockPath = getAppendLockPath(key);
  try {
    const raw = await fs.readFile(lockPath, 'utf8');
    const existing = JSON.parse(raw) as CondenseLockInfo;
    if (sameLockHolder(existing, holder)) {
      await fs.unlink(lockPath);
    }
  } catch {
    // Lock already gone or unreadable — nothing to release.
  }
}

/**
 * #3205 résiduel write-side : sérialise une lecture-modification-écriture du
 * dashboard sous le verrou append #1033/#1034. acquireAppendLock échoue
 * ouvert (budget épuisé / erreur FS) — dans ce cas on exécute quand même,
 * exactement comme un append non verrouillé d'avant le fix.
 */
export async function withAppendLock<T>(
  key: string,
  holder: CondenseLockInfo,
  fn: () => Promise<T>
): Promise<T> {
  const lockOwned = await acquireAppendLock(key, holder);
  try {
    return await fn();
  } finally {
    if (lockOwned) {
      await releaseAppendLock(key, holder);
    }
  }
}

/**
 * Thrown by withAppendLockRequired when the cross-process append lock could
 * NOT be acquired (budget exhausted / FS error). Distinct class so the merge
 * dispatcher can convert it into a structured REFUSÉ result instead of a raw
 * tool error (rework #1134, review ask 1).
 */
export class AppendLockUnavailableError extends Error {
  constructor(public readonly lockKey: string) {
    super(`Verrou append non acquis pour '${lockKey}'`);
    this.name = 'AppendLockUnavailableError';
  }
}

/**
 * FAIL-CLOSED sibling of withAppendLock, for DESTRUCTIVE read-modify-writes
 * only (rework #1134, review ask 1). withAppendLock executes its callback even
 * when the lock acquisition failed — the right trade-off for an append (a rare
 * unserialized append beats a dropped message), but the wrong one for the
 * merge: unserialized, it would overwrite concurrent appends AND then remove
 * the source key. Here, no lock ⇒ no callback, ever.
 */
export async function withAppendLockRequired<T>(
  key: string,
  holder: CondenseLockInfo,
  fn: () => Promise<T>
): Promise<T> {
  const lockOwned = await acquireAppendLock(key, holder);
  if (!lockOwned) {
    throw new AppendLockUnavailableError(key);
  }
  try {
    return await fn();
  } finally {
    await releaseAppendLock(key, holder);
  }
}

/**
 * Lit un dashboard : PG d'abord (#3151 Phase C, gate
 * UNIFIED_STORE_DASHBOARD_READ_PG), puis fichier Markdown GDrive en fallback.
 * Retourne null si inexistant partout.
 *
 * #3782 — une clé retirée (marque active en base, posée par un merge) est
 * INVISIBLE ici dans les DEUX moitiés : ses lignes restent en base (gel des
 * purges) mais le choke point rend la clé absente pour read/append/merge.
 * Fail-open : lookup PG injoignable ⇒ clé traitée comme non retirée (comportement d'avant).
 */
export async function readDashboardFile(
  key: string,
  onPgOutcome?: (outcome: PgDashboardReadOutcome) => void
): Promise<Dashboard | null> {
  // #3782 — retired key: ignore it before touching either half. The retained
  // PG rows would otherwise serve the fork (the rows survive the mark by
  // design), and the preserved file (deleteSource:false) would serve it too.
  const retirement = await getDashboardRetirement(key);
  if (retirement) {
    logger.debug('[retirement #3782] clé retirée ignorée à la lecture', {
      key,
      targetKey: retirement.targetKey,
      retiredAt: retirement.retiredAt,
    });
    return null;
  }
  // #3151 Phase C — PG-primary read, GDrive fallback (dégradation gracieuse).
  // readDashboardFromPg returns null when the gate is off, PG fails, or the
  // key has no row — all three mean "not authoritative", fall through to the
  // file. Under-show protection mirrors the Phase B message channel: a store
  // that was never backfilled must NOT present as an empty dashboard.
  // No observer → keep the one-argument call (existing mocks assert the exact
  // argument list of `readDashboardFromPg`).
  const pgDashboard = onPgOutcome
    ? await readDashboardFromPg(key, onPgOutcome)
    : await readDashboardFromPg(key);
  if (pgDashboard !== null) return pgDashboard;
  return readDashboardFromGdrive(key);
}

/**
 * #5884 — résultat de lecture : le dashboard, et la trace d'un échec PG.
 * `pgReadFailure` n'est posé que si la lecture PostgreSQL a LEVÉ pendant cet
 * appel (le fichier a alors servi la réponse) ; absent pour « pas de ligne »
 * et pour la porte fermée — ces deux cas ne sont pas des pannes.
 */
export interface DashboardReadOutcome {
  dashboard: Dashboard | null;
  pgReadFailure?: PgReadFailure;
}

/**
 * #5884 — même lecture que `readDashboardFile`, plus la trace d'un échec de
 * la lecture PostgreSQL. L'issue voyage par L'APPEL (`onPgOutcome` passé à
 * `readDashboardFromPg`) : deux lectures concurrentes de la même clé ne
 * peuvent plus se prêter ni s'effacer leur échec (revue ms#2507, point 2).
 * Un store mocké qui n'appelle jamais l'observateur ne produit simplement
 * aucune notice.
 */
export async function readDashboardFileWithOutcome(key: string): Promise<DashboardReadOutcome> {
  let pgReadFailure: PgReadFailure | undefined;
  const dashboard = await readDashboardFile(key, (outcome) => {
    if (outcome.status === 'failed') pgReadFailure = outcome.failure;
  });
  return pgReadFailure ? { dashboard, pgReadFailure } : { dashboard };
}

/**
 * #5884 — une ligne pour une lecture servie par le fichier GDrive parce que la
 * lecture PostgreSQL a ÉCHOUÉ (≠ « pas de ligne », ≠ porte fermée). Dit la
 * source réelle et la date de l'élément le plus récent servi : une copie
 * ancienne datée est utile, une copie non datée induit en erreur.
 */
export function formatPgReadFailureNotice(failure: PgReadFailure, newestServedAt: string | null): string {
  return (
    `⚠️ Lecture PostgreSQL en échec (${failure.reason}) — réponse servie depuis le fichier GDrive, ` +
    `pas depuis le magasin PG. Élément le plus récent servi : ${newestServedAt ?? 'inconnu'}.`
  );
}

/**
 * #4439 — horodatage le plus récent d'un dashboard (max des messages, pas le
 * dernier élément : skew d'horloge cross-machine, même règle que le curseur
 * global #3226). Sert de clef de fraîcheur au choix de la jumelle.
 */
function freshestTimestamp(dashboard: Dashboard): string {
  return dashboard.intercom.messages.reduce(
    (max, m) => (m.timestamp > max ? m.timestamp : max),
    dashboard.lastModified
  );
}

/** #4439 — borné : DriveFS ne cascade qu'un marqueur en pratique, mais les
 * collisions imbriquées (« (1) (1) », vues po-204 21/09) existent. */
const FORK_TWIN_MAX_SCAN = 5;

/**
 * #4439 (5e récidive, mesure web1 30-31/10 : `workspace-claudish` /
 * `workspace-CoursIA`) — quand la moitié fichier d'un montage ne connaît un
 * dashboard QUE sous une copie de conflit DriveFS « key (N) », la lecture
 * canonique rend « introuvable » alors que le trafic vivant atterrit sur la
 * jumelle. Portage du pattern ms#1585 (registre lu comme union de ses copies
 * DriveFS, #2570) au chemin de LECTURE des dashboards — avec la différence
 * de sémantique qui s'impose : un dashboard n'est PAS add-only, deux jumelles
 * peuvent DIVERGER (alias de montage vs vrai twin). On ne UNIONNE donc
 * jamais : on sert la jumelle la plus récente, SOUS ÉTIQUETTE, et seulement
 * à `read` — jamais aux chemins d'écriture, qui publieraient sinon sur une
 * clé dont la moitié fichier est possiblement un twin (le merge appartient
 * au propriétaire, arbitrage ai-01 comment #4439 : « nothing to merge »).
 *
 * Résolution par NOM (le cadrage d'ai-01 : « per-mount DriveFS name
 * resolution ») : UN readdir de la moitié fichier, puis lecture des SEULES
 * jumelles qui existent. La garde #3205 (« ENOENT → exactement 1 appel de
 * lecture », dashboard.test.ts) doit tenir : un dashboard réellement absent
 * ne paie QUE son readdir — jamais un scan d'appels de lecture aveugle.
 *
 * #3782 — deux garde-marques : une jumelle source d'un merge est retirée
 * (ressusciter-la rouvrirait le fork refermé), et une clé canonique retirée
 * (merge A→B) ne se « rabat » JAMAIS sur sa famille — la retraite doit
 * rester la dernière parole SUR L'ÉTAT QU'ELLE DÉCRIT.
 *
 * #4439 6e facette (mesure web1 31/10 21:1xZ) : une marque de retraite
 * PÉRIMÉE ne veto pas la jumelle. Les merges des 26/09 et 19/10 avaient
 * retiré `workspace-CoursIA (1)` et `workspace-claudish (1)`, mais le trafic
 * vivant a RESSUSCITÉ les forks (messages du 31/10, le motif « le merge ne
 * tient pas » des 5 récidives) : refuser la jumelle rendait « introuvable »
 * sur le seul exemplaire vivant du dashboard — exactement le mensonge que
 * ce repli devait fermer. Discriminateur : si la jumelle porte des messages
 * PLUS RÉCENTS que `retiredAt`, la marque décrit un état mort et la jumelle
 * est servie sous étiquette renforcée (`staleRetirement` = la date de la
 * marque). Une jumelle morte (aucun message postérieur à la marque, ou date
 * illisible) reste refusée — la garde #3782 d'origine garde son sens. Le
 * canonique retiré (garde haute ci-dessous) reste hors de ce discriminateur :
 * ressusciter une FAMILLE entière est une décision merge, pas une lecture.
 */
async function resolveDashboardForkTwin(
  key: string
): Promise<{ dashboard: Dashboard; forkKey: string; staleRetirement?: string } | null> {
  // Canonique retiré : la famille entière est morte par décision, pas par accident.
  const canonicalRetirement = await getDashboardRetirement(key);
  if (canonicalRetirement) return null;
  const dir = path.dirname(getDashboardPath(key));
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return null; // moitié fichier illisible : le repli n'a pas de matière
  }
  const twinKeys = names
    .filter((name) => isGdriveConflictCopyFile(name) && canonicalKeyOfFork(name.replace(/\.md$/, '')) === key)
    .map((name) => name.replace(/\.md$/, ''))
    .slice(0, FORK_TWIN_MAX_SCAN);
  let best: { dashboard: Dashboard; forkKey: string; staleRetirement?: string } | null = null;
  for (const forkKey of twinKeys) {
    const retirement = await getDashboardRetirement(forkKey);
    let candidate: Dashboard | null;
    try {
      candidate = await readDashboardFromGdrive(forkKey);
    } catch {
      continue; // ce candidat illisible ≠ échec du repli entier
    }
    if (!candidate) continue;
    // #4439 6e facette : la marque ne veto que l'état qu'elle décrit. La
    // lecture du candidat précède la décision — la fraîcheur se mesure sur le
    // CONTENU (freshestTimestamp, max des messages, même instrument que le
    // choix de jumelle — pas le mtime fichier, skew DriveFS).
    if (retirement) {
      const retiredAtMs = Date.parse(retirement.retiredAt);
      const twinNewestMs = Date.parse(freshestTimestamp(candidate));
      const markIsStale = !Number.isNaN(retiredAtMs) && !Number.isNaN(twinNewestMs) && twinNewestMs > retiredAtMs;
      if (!markIsStale) continue; // jumelle morte (ou dates illisibles) : la retraite prime
    }
    if (!best || freshestTimestamp(candidate) > freshestTimestamp(best.dashboard)) {
      best = { dashboard: candidate, forkKey, staleRetirement: retirement?.retiredAt };
    }
  }
  return best;
}

/**
 * #4439 — 7e facette (mesure web1 01/11) : une clé retirée que le trafic a
 * RESSUSCITÉE redevient listable. Même discriminateur que le repli de lecture
 * (`resolveDashboardForkTwin`) : le CONTENU plus récent que `retiredAt` dément
 * la marque, et `freshestTimestamp` (max des messages, pas le mtime fichier —
 * skew DriveFS) est le seul instrument de fraîcheur commun aux deux chemins.
 *
 * Pourquoi `list` en a besoin : sur un siège dont la moitié fichier ne connaît
 * la famille QUE sous « key (N) », une `list` muette sur les deux clés empêche
 * de constater la famille — et pousse un agent à recréer un canonique vide
 * (`createIfNotExists`) à côté du trafic vivant (dommage décrit par #4439).
 *
 * Lecture GDrive DIRECTE, à dessein : `readDashboardFile` rend null pour toute
 * clé retirée (choke point #3782) — c'est exactement le veto mesuré ici. Le
 * chemin d'ÉCRITURE reste inchangé : lister n'écrit jamais, et un fork ne doit
 * pas devenir une cible d'écriture en apparaissant dans une liste.
 *
 * Fail-closed : `retiredAt` illisible ou absent ⇒ la marque tient (invisible).
 */
async function readResurrectedRetiredTwin(key: string): Promise<Dashboard | null> {
  const retirement = await getDashboardRetirement(key);
  const retiredAtMs = Date.parse(retirement?.retiredAt ?? '');
  if (!retirement || Number.isNaN(retiredAtMs)) return null;
  let candidate: Dashboard | null;
  try {
    candidate = await readDashboardFromGdrive(key);
  } catch {
    return null; // un candidat illisible n'est pas une résurrection prouvée
  }
  if (!candidate) return null;
  const freshest = freshestTimestamp(candidate);
  const freshestMs = Date.parse(freshest);
  if (Number.isNaN(freshestMs) || freshestMs <= retiredAtMs) return null;
  logger.warn('[retirement #3782] clé retirée RESSUSCITÉE — listée (#4439)', {
    key,
    retiredAt: retirement.retiredAt,
    freshest,
  });
  return candidate;
}

/**
 * #3782 — suit la chaîne des marques de retraite (A→B, B→C) et rend la marque
 * DERNIÈRE résolue : `targetKey` est la cible finale, non une clé elle-même
 * retirée. Borné (5 sauts) + garde de cycle — une base marquée en boucle ne
 * doit jamais boucler l'écriture.
 */
async function resolveRetirementRedirect(
  key: string
): Promise<DashboardRetirementMark | null> {
  const visited = new Set<string>([key]);
  let currentKey = key;
  let activeMark: DashboardRetirementMark | null = null;
  for (let hop = 0; hop < 5; hop++) {
    const mark = await getDashboardRetirement(currentKey);
    if (!mark) break;
    activeMark = mark;
    if (visited.has(mark.targetKey)) {
      logger.warn('[retirement #3782] cycle de marques — redirection arrêtée sur la dernière cible résolue', {
        requestedKey: key,
        resolvedTarget: mark.targetKey,
      });
      break;
    }
    visited.add(mark.targetKey);
    currentKey = mark.targetKey;
  }
  return activeMark;
}

/** #3782 — préfixe la note de redirection au message de la réponse écrite. */
async function withRedirectNote(
  note: string | undefined,
  run: Promise<DashboardResult>
): Promise<DashboardResult> {
  const result = await run;
  if (note && result && typeof result.message === 'string') {
    result.message = `${note} ${result.message}`;
  }
  return result;
}

/**
 * #3226(a): snapshot of the global dashboard intercom for the background
 * notification check (ToolUsageInterceptor tick). Same read path as an agent
 * read (PG-primary, GDrive fallback). Returns null when global does not exist
 * yet — nothing to notify about.
 */
export async function readGlobalIntercomMessages(): Promise<IntercomMessage[] | null> {
  const dashboard = await readDashboardFile('global');
  return dashboard ? dashboard.intercom.messages : null;
}

/**
 * #5139: snapshot of the reader's OWN machine dashboard intercom for the
 * background notification check (same tick as the global one). The key is built
 * by `buildDashboardKey` — the store's own normalisation — and only the
 * CANONICAL key is read: `readDashboardFile` never falls back to a DriveFS
 * alias twin (`machine-<id> (1)`, #4439), so an alias dashboard never notifies.
 * Returns null when the dashboard does not exist yet — nothing to notify about.
 */
export async function readMachineIntercomMessages(machineId: string): Promise<IntercomMessage[] | null> {
  const dashboard = await readDashboardFile(buildDashboardKey('machine', machineId, getLocalWorkspaceId()));
  return dashboard ? dashboard.intercom.messages : null;
}

// #3205 résiduel : lectures transitoires du fichier partagé (course write→rename
// entre machines + hydratation DriveFS) — mesuré 15→22/08 : échec puis succès au
// 2e/3e appel à 1-3 s d'intervalle. Backoff calé sur cette fenêtre observée.
const DASHBOARD_READ_MAX_ATTEMPTS = 3;
const DASHBOARD_READ_BACKOFF_MS: readonly number[] = [500, 1500];
// #5894 — Read per call (not at module load), like llmInitialBackoffMs (#5886):
// a test suite shortens the REAL wait without touching the production default.
// The variable holds one delay per retry pause, comma separated (`5,5`);
// anything else (absent, wrong count, zero, negative, garbage) keeps the default.
export function dashboardReadBackoffMs(): readonly number[] {
  const raw = process.env.DASHBOARD_READ_BACKOFF_MS;
  if (!raw) return DASHBOARD_READ_BACKOFF_MS;
  const parts = raw.split(',').map(part => Number(part.trim()));
  if (parts.length !== DASHBOARD_READ_MAX_ATTEMPTS - 1) return DASHBOARD_READ_BACKOFF_MS;
  if (!parts.every(ms => Number.isFinite(ms) && ms > 0)) return DASHBOARD_READ_BACKOFF_MS;
  return parts;
}

/**
 * Lit un dashboard depuis le stockage Markdown GDrive. Retourne null si inexistant.
 */
async function readDashboardFromGdrive(key: string): Promise<Dashboard | null> {
  const filePath = getDashboardPath(key);
  let lastError: unknown;
  // #3404 : l'échelle de retry (#1032/#3205) couvre les erreurs fs de LECTURE
  // uniquement (EBUSY, course write→rename, hydratation DriveFS). Le parse est
  // sorti du try : une erreur de parse signifie que le contenu a été LU — un
  // fichier durablement malformant re-lu 3× avec 2 s de backoff ne peut jamais
  // réussir. Mesuré sur ai-01 : 2 fichiers malformés (rapports compare_config
  // vidés dans dashboards/) × (500+1500) ms de sleep = 4 s DÉTERMINISTES sur
  // CHAQUE roosync_dashboard(list) — la marche E2E 277 ms → ~4 340 ms du
  // 24/08 (bump #1032) au 04/09. Semblable à ENOENT : échec certain → pas de retry.
  // #4131 G-B lot 2 (drapeau review NanoClaw) : les 3 tentatives couraient SANS
  // signal — un readFile hangé sur DriveFS pendait la lecture initiale (et donc
  // l'append) indéfiniment. Chaque tentative porte maintenant l'AbortSignal
  // (requête tuée en vol, cf. ms#1414) et l'ENSEMBLE de la boucle est borné par
  // la même course que les moitiés d'écriture (gdriveWriteTimeoutMs : la borne
  // devient la durée max acceptée d'une opération GDrive, lecture incluse).
  const writeTimeoutMs = gdriveWriteTimeoutMs();
  // Sentinelle : 'absent' (ENOENT — null légitime, la clé n'a pas de fichier)
  // doit rester distinguable de l'épuisement des retries (throw lastError).
  const ABSENT = Symbol('dashboard-file-absent');
  const attemptRead = async (): Promise<string | null | typeof ABSENT> => {
    for (let attempt = 1; attempt <= DASHBOARD_READ_MAX_ATTEMPTS; attempt++) {
      try {
        return (await fs.readFile(filePath, {
          encoding: 'utf8',
          signal: AbortSignal.timeout(writeTimeoutMs)
        })).replace(/\r\n/g, '\n');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return ABSENT;
        }
        lastError = error;
        logger.warn(`Lecture dashboard échouée (tentative ${attempt}/${DASHBOARD_READ_MAX_ATTEMPTS})`, {
          key,
          error: error instanceof Error ? error.message : String(error)
        });
        if (attempt < DASHBOARD_READ_MAX_ATTEMPTS) {
          await new Promise(resolve => setTimeout(resolve, dashboardReadBackoffMs()[attempt - 1]));
        }
      }
    }
    return null;
  };
  let content: string | null | typeof ABSENT;
  try {
    content = await withWriteDeadline(
      attemptRead(),
      writeTimeoutMs,
      `lecture GDrive du dashboard '${key}'`
    );
  } catch (err) {
    // Borne dépassée (DriveFS hangé) : la course abandonne l'attente. Pour les
    // appelants de LECTURE, un hang n'est pas « introuvable » — on propage :
    // readDashboardFile tombera sur son autre moitié, et l'append refusera
    // plutôt de publier depuis une vue possiblement périmée.
    logger.error('Lecture dashboard : borne GDrive dépassée', err, { key });
    throw err;
  }
  if (content === ABSENT) {
    return null;
  }
  if (content === null) {
    logger.error('Erreur lecture dashboard', lastError, { key });
    throw lastError;
  }
  return parseDashboardMarkdown(content, key);
}

/**
 * #3482 — Résultat de la vérification post-écriture (garde anti-fork DriveFS).
 *
 * #3774 — étendu : le verdict porte désormais sur **deux surfaces** (le fichier
 * `.md` et le store PG qui fait autorité pour la flotte), et il nomme le
 * **lieu d'atterrissage** réel des messages neufs — c'est lui le discriminant
 * (`chemin écrit == chemin demandé`), pas un compteur écrit par le writer.
 */
export interface WriteVerifyResult {
  forkSuspected: boolean;
  forkDetail?: string;
  forkPath?: string;
  /**
   * #3774 — chemin où les messages neufs ont réellement été retrouvés.
   * Égal au chemin demandé ⇒ atterrissage nominal (aucune alerte).
   */
  landedPath?: string;
  /** #3774 — surface ayant armé le verdict (diagnostic, jamais bloquant). */
  signal?: 'file' | 'store' | 'file+store';
  /**
   * #3774 critère 2 — `false` quand la relecture du store autoritaire n'a PAS
   * pu être faite (porte PG off, store indisponible). Limite **assumée et
   * visible** : un `pgChecked:false` n'est jamais un succès implicite.
   */
  pgChecked?: boolean;
  /**
   * #4131 G-B lot 1 — la moitié GDrive a échoué ou expiré (borne
   * `UNIFIED_STORE_DASHBOARD_GDRIVE_WRITE_TIMEOUT_MS`) et l'écriture a atterri
   * sur le miroir PG SEUL. Porte le motif ; le succès reste un succès (le
   * message est publié) mais l'appelant doit voir la dégradation.
   */
  gdriveDegraded?: string;
  /**
   * #4286 — la moitié fichier a été **sortie du chemin critique** : PG portait
   * déjà l'écriture autoritaire et vérifiée, aucun lecteur ne dépend du
   * fichier, donc le miroir s'écrit en arrière-plan. L'append est complet ; le
   * fichier suit (et #3230 le répare depuis la vue PG s'il n'a jamais suivi).
   */
  gdriveDeferred?: true;
  /**
   * #4131 G-DASH — le miroir fichier n'a PAS été écrit à cet append : G: est
   * désormais un export périodique (réparation PG→fichier de la réconciliation,
   * #3230), et PG a pris l'écriture autoritaire de façon vérifiée. État
   * NOMINAL, pas une dégradation — l'inverse de `gdriveDegraded`. Le
   * kill-switch `UNIFIED_STORE_DASHBOARD_APPEND_MIRROR` rétablit l'écriture.
   */
  gdriveSkipped?: true;
  /**
   * #4596 — pourquoi le miroir a été sauté, en une valeur stable
   * (`not-designated-writer` / `append-mirror-off`). Posé par les mêmes sites
   * que `gdriveSkipped`, et remonté tel quel dans `writeVerification` : un
   * refus ne se déduit pas de l'état ambiant, il se lit dans le résultat.
   */
  gdriveSkippedReason?: string;
  /**
   * #5884 — la porte PG-primaire était armée et PostgreSQL a REFUSÉ
   * l'écriture (`reason` du store : exhausted / breaker-skip / deterministic) :
   * le message n'existe que dans les fichiers GDrive, que les lecteurs PG ne
   * lisent pas. Le succès n'est plus plat — l'appelant doit le voir.
   */
  pgWriteRefused?: string;
}

/**
 * #4286 — résultat de la moitié fichier d'un append. Elle est extraite pour
 * pouvoir tourner soit sur le chemin critique, soit en arrière-plan : le corps
 * est le même dans les deux modes, seule l'attente de l'appelant change.
 */
interface FileHalfOutcome {
  wv: WriteVerifyResult;
  gdriveFailure?: string;
  /**
   * #4286 — la moitié fichier a pris un chemin de réécriture complète (fichier
   * absent, tête NUL #3782, réparation #3230) qui a DÉJÀ persisté les deux
   * surfaces. L'appelant s'arrête là, exactement comme avant l'extraction :
   * rejouer le miroir PG ajouterait des lignes de journal pour une écriture
   * qui a eu lieu.
   */
  terminal?: true;
}

/**
 * #4286 — décomposition de `writeMs` : une entrée par étape chronométrée de
 * la fenêtre d'écriture d'`appendDashboardIncremental`. Un champ n'apparaît
 * que pour une étape réellement exécutée (un hôte sans PG-primaire ne
 * rapporte pas `pgPrimaryWriteMs`). La somme des étapes est ≤ `writeMs` par
 * construction — le résidu non chronométré est le collage incrémental en
 * mémoire, négligeable par design.
 */
export interface WriteStageTimings {
  /** Attente du verrou append 2 couches (row PG + fichier local). */
  lockWaitMs?: number;
  /** Écriture PG sous le verrou append : PG-primaire déclaré, ou « PG d'abord » (#4286). */
  pgPrimaryWriteMs?: number;
  /** Lecture du fichier dashboard sur G: (bornée par la deadline DriveFS). */
  gdriveReadMs?: number;
  /** Fallback writeDashboardFile (fichier absent, tête NUL, réparation stale-file). */
  fallbackFullWriteMs?: number;
  /** Moitié GDrive : writeFile tmp + copyFile + cleanup + vérification d'atterrissage. */
  gdriveWriteMs?: number;
  /** Dual-write miroir PG après le verrou (chemin nominal GDrive-first). */
  pgMirrorWriteMs?: number;
  /** Relecture du store autoritaire (verifyWriteVisibleInStore). */
  storeVerifyMs?: number;
}

/**
 * #3482 — Vérifie qu'une écriture dashboard a bien atterri sur le fichier
 * canonique et n'a pas été déviée par DriveFS/Windows vers un fork
 * `<stem> (N).md` (incident mesuré 06/09 : un [ASK USER] urgent est resté
 * invisible du canonique pendant que le writer croyait réussir).
 *
 * Deux discriminateurs, dans l'ordre :
 * 1. Relire l'en-tête du canonique. `totalMessages` est un compteur monotone
 *    flotte — un found PLUS PETIT que l'attendu signifie que NOTRE écriture
 *    n'y est pas ; un found plus GRAND signifie qu'un writer concurrent a
 *    gagné APRÈS notre rename (nominal, pas un fork). Clock-independent,
 *    contrairement à lastModified (skew inter-machines, cf heartbeats c.303).
 *    Fallback lastModified (compare lexicographique ISO) si totalMessages
 *    absent de l'en-tête.
 * 2. Scanner le répertoire pour un sibling de collision Windows
 *    `<stem> (N).md` dont le mtime tombe dans la fenêtre de CETTE écriture —
 *    un fork archivé ancien ne doit pas armer la garde.
 *
 * Jamais throw : une vérification elle-même défaillante rend
 * { forkSuspected: false } (invérifiable ≠ suspecté) pour ne pas casser le
 * chemin d'écriture.
 */
export async function verifyDashboardWriteLanded(
  filePath: string,
  expected: { lastModified: string; totalMessages: number },
  writeStartedAtMs: number,
  landedIds?: readonly string[]
): Promise<WriteVerifyResult> {
  try {
    // #3774 critère 1 — DISCRIMINANT PRINCIPAL : le lieu d'atterrissage des
    // octets, pas un compteur. `lastModified`/`totalMessages` sont écrits PAR
    // LE WRITER : dans un fork ils valent exactement ce qu'il attendait, donc
    // ils ne peuvent pas détecter sa propre déviation (arbitrage 06/09). On
    // cherche donc les ids des messages neufs — que le writer seul a produits —
    // AU CHEMIN DEMANDÉ. Présents ⇒ l'égalité `chemin écrit == chemin demandé`
    // est établie par les octets. Absents ⇒ on NOMME le chemin réel.
    // Aucune dépendance à un motif de suffixe (` (N)`) : le scan ci-dessous
    // cherche le CONTENU, quel que soit le nom que DriveFS a choisi.
    // Le verdict NOMINAL, lui, ne court-circuite PAS les contrôles historiques :
    // un writer qui réécrit un dashboard déjà sur disque (status, scrub,
    // condensation) y retrouve par construction des messages qui étaient DÉJÀ
    // là — le contrôle d'id y serait vacant, et l'utiliser comme sortie
    // anticipée affaiblirait la garde au lieu de la renforcer.
    let idNominalAt: string | undefined;
    if (landedIds && landedIds.length > 0) {
      const dir = path.dirname(filePath);
      let requestedBody: string | null = null;
      try {
        requestedBody = await fs.readFile(filePath, 'utf8');
      } catch {
        requestedBody = null;
      }
      const carries = (body: string): boolean =>
        landedIds.every(id => body.includes(`[msg: ${id}]`));

      if (requestedBody !== null && carries(requestedBody)) {
        idNominalAt = filePath;
      } else {
        let entries: string[];
        try {
          entries = await fs.readdir(dir);
        } catch {
          // #3774 review ai-01 (m2) — l'écriture vient de RÉUSSIR dans ce
          // répertoire : un readdir qui échoue juste après est anormal, et le
          // défaut de cette garde est silencieux par nature (3 semaines sans
          // alarme). Direction conservatrice des deux côtés : alarme.
          return {
            forkSuspected: true,
            signal: 'file',
            forkDetail: `répertoire '${dir}' illisible au moment de la vérification alors que l'écriture vient d'y réussir — vérification impossible, direction conservatrice`
          };
        }
        for (const entry of entries) {
          if (!entry.endsWith('.md') || entry.endsWith('.tmp')) continue;
          const candidate = path.join(dir, entry);
          if (candidate === filePath) continue;
          try {
            const body = await fs.readFile(candidate, 'utf8');
            if (landedIds.some(id => body.includes(`[msg: ${id}]`))) {
              // #3774 review ai-01 (MAJEUR) — PAS de `forkPath` ici. Ce champ
              // alimente la décision de suppression de source du merge
              // (`suspectedForeignFork = forkSuspected && forkPath !== sourcePath`).
              // Dans un merge, l'union est triée par timestamp : le DERNIER
              // message vient de la clé la plus récente — la SOURCE — qui porte
              // donc l'id cherché PAR CONSTRUCTION, avant même l'écriture. La
              // nommer `forkPath` ferait basculer `suspectedForeignFork` à
              // false et POURSUIVRAIT la suppression : inversion du
              // fail-closed de la base, sur le scénario #3774 lui-même (et
              // dépendant de l'ordre d'énumération de readdir, donc non
              // reproductible à la demande). `forkPath` garde son sens
              // historique — un fork `(N)` ÉTRANGER vu par le contrôle hérité
              // — et `landedPath` porte la localisation.
              return {
                forkSuspected: true,
                signal: 'file',
                landedPath: candidate,
                forkDetail: `ids attendus absents du chemin demandé '${path.basename(filePath)}' mais présents dans '${entry}' — égalité chemin écrit == chemin demandé rompue ('${entry}' peut être un porteur préexistant, ex. source d'un merge, pas nécessairement le lieu d'atterrissage)`
              };
            }
          } catch {
            // sibling illisible : on poursuit le scan, il peut être le porteur
          }
        }

        return {
          forkSuspected: true,
          signal: 'file',
          forkDetail: `messages neufs introuvables — ni au chemin demandé, ni dans un sibling .md (ids: ${landedIds.join(', ')})`
        };
      }
    }

    const fh = await fs.open(filePath, 'r');
    let foundTotal: number | null = null;
    let foundLastModified: string | null = null;
    try {
      const buf = Buffer.alloc(1024);
      const { bytesRead } = await fh.read(buf, 0, 1024, 0);
      const head = buf.toString('utf8', 0, bytesRead);
      const mTotal = head.match(/^totalMessages:\s*(\d+)\s*$/m);
      if (mTotal) foundTotal = parseInt(mTotal[1], 10);
      const mLm = head.match(/^lastModified:\s*(?:'([^']+)'|"([^"]+)"|(\S+))/m);
      foundLastModified = mLm ? (mLm[1] ?? mLm[2] ?? mLm[3] ?? null) : null;
    } finally {
      await fh.close();
    }

    if (foundTotal !== null) {
      if (foundTotal < expected.totalMessages) {
        return {
          forkSuspected: true,
          forkDetail: `totalMessages canonique ${foundTotal} < attendu ${expected.totalMessages} — l'écriture n'a pas atterri sur le canonique`
        };
      }
    } else if (foundLastModified !== null && foundLastModified < expected.lastModified) {
      return {
        forkSuspected: true,
        forkDetail: `lastModified canonique '${foundLastModified}' antérieur à l'écriture '${expected.lastModified}'`
      };
    }

    const dir = path.dirname(filePath);
    const stem = path.basename(filePath).replace(/\.md$/, '');
    const forkRe = new RegExp(
      '^' + stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ' \\(\\d+\\)\\.md$'
    );
    const entries = await fs.readdir(dir);
    for (const entry of entries) {
      if (!forkRe.test(entry)) continue;
      const forkPath = path.join(dir, entry);
      const st = await fs.stat(forkPath);
      if (st.mtimeMs >= writeStartedAtMs - 1000) {
        return {
          forkSuspected: true,
          forkDetail: `fork frais dans la fenêtre d'écriture: ${entry}`,
          forkPath
        };
      }
    }
    return { forkSuspected: false, landedPath: idNominalAt };
  } catch (err) {
    // #3774 review ai-01 (m2) — asymétrie assumée et documentée : le chemin
    // d'id alerte quand le répertoire devient illisible (ci-dessus, l'écriture
    // vient d'y réussir), mais ce catch ultime — erreurs inattendues du chemin
    // HÉRITÉ (open/stat du canonique) — rend « invérifiable », pas « suspecté » :
    // ce chemin est celui de la base #3482, son contrat (ne jamais casser
    // l'écriture, jamais de faux positif sur instrument défaillant) est épinglé
    // par ses tests historiques. Un verdict suspecté ici régresserait le
    // comportement de la base pour tous les appelants sans ids.
    logger.debug('Vérification post-écriture impossible (non bloquant)', {
      filePath,
      error: err instanceof Error ? err.message : String(err)
    });
    return { forkSuspected: false };
  }
}

function logForkSuspicion(key: string, filePath: string, wv: WriteVerifyResult): void {
  logger.error('[DASHBOARD-FORK] écriture possiblement déviée (#3482) — le canonique ne reflète pas cette écriture', {
    key,
    path: filePath,
    detail: wv.forkDetail,
    forkPath: wv.forkPath,
    remediation: 'DriveFS local probablement wedgé — relire le canonique, redémarrer DriveFS/VS Code de la machine, puis re-poster si absent (intercom-protocol §append expiré)'
  });
}

/**
 * #4596 — review round 3 (ai-01, 27/11). Les chemins de REFUS nomment déjà
 * `seat` et `host` ; le chemin qui ÉCRIT ne disait rien quand les deux noms du
 * siège divergent. Un siège désigné dont la déclaration et le hostname ne
 * disent pas la même machine le dit ici, à CHAQUE écriture du miroir — le
 * journal tourne (10 Mo par fichier, 7 jours de rétention), une seule ligne au
 * démarrage de l'hôte repartirait au silence dès la rotation. Rien à dire sur
 * un siège dont les deux noms s'accordent : la ligne n'existe que sur un siège
 * qui a quelque chose à expliquer. `declared` : cas nominal d'un conteneur de
 * la machine désignée, et aussi le cas d'un hôte étranger dont le `.env` a
 * recopié la ligne — le coût écrit dans l'en-tête de `dashboard-mirror-writer`.
 * `hostname` : la machine désignée par son nom, avec une déclaration fausse
 * qui estampille aussi ses messages.
 */
function logMirrorWriterDivergence(key: string): void {
  const divergence = mirrorWriterDivergence();
  if (divergence === undefined) return;
  logger.info('[MIRROR-WRITER #4596] ce siège écrit le miroir sous un nom que son hostname ne confirme pas', {
    key,
    writer: divergence.writer,
    electedBy: divergence.electedBy,
    seat: divergence.seat,
    host: divergence.host,
    note: divergence.electedBy === 'declared'
      ? 'nominal pour un conteneur de la machine désignée ; sinon la ligne ROOSYNC_MACHINE_ID de ce siège a été recopiée — la corriger'
      : 'la déclaration ROOSYNC_MACHINE_ID de ce siège est fausse : le hostname l’a élu, et la déclaration estampille ses messages — la corriger'
  });
}

/**
 * #3774 critère 2 — vérifie l'écriture sur le substrat qui fait **autorité** :
 * le store PG, que la flotte lit en primaire (`UNIFIED_STORE_DASHBOARD_READ_PG`),
 * et non la seule projection `.md` (arbitrage : « toute réparation par
 * manipulation de fichiers est inopérante sur ce que la flotte lit réellement »).
 *
 * Contrat de retour, explicite par construction :
 * - `pgChecked:false` — la relecture n'a PAS eu lieu (porte PG off, store
 *   injoignable, aucun id à vérifier). **Limite assumée**, jamais un succès
 *   implicite : l'appelant peut la rendre visible.
 * - `pgChecked:true` + `storeKey === key` — les messages neufs sont lisibles
 *   sous la clé demandée dans le store — ou déjà aux tombstones : sortis du
 *   journal actif, pas perdus (ms#2095).
 * - `pgChecked:true` + `storeKey === ''` — le store répond mais **sans** nos
 *   messages : la flotte ne les lira pas, quoi que dise le fichier.
 */
export async function verifyWriteVisibleInStore(
  key: string,
  landedIds?: readonly string[]
): Promise<{ pgChecked: boolean; storeKey?: string; detail?: string }> {
  if (!landedIds || landedIds.length === 0) return { pgChecked: false };
  let stored: Dashboard | null = null;
  try {
    // #4131 G-B lot 2 — sous la porte write-primary, le store vient d'être
    // écrit même si le gate de lecture flotte (READ_PG) est encore off sur
    // cet hôte : la vérification est une entrée de décision interne du chemin
    // d'écriture, elle lit la surface primaire sans exiger le gate (cf.
    // guard-a / readDashboardFromPgUngated).
    stored = isDashboardPgPrimary()
      ? await readDashboardFromPgUngated(key)
      : await readDashboardFromPg(key);
  } catch {
    stored = null;
  }
  if (!stored) {
    return {
      pgChecked: false,
      detail: 'store PG illisible ou porte off — substrat autoritaire NON vérifié (limite assumée, #3774 critère 2)'
    };
  }
  const present = new Set(stored.intercom.messages.map(m => m.id));
  if (landedIds.every(id => present.has(id))) return { pgChecked: true, storeKey: key };
  // Course #4527 (ms#2095) : une condensation DÉTACHÉE a pu archiver un de ces
  // messages entre l'écriture et cette relecture — fraîchement tombstoné, il
  // est condensé, pas perdu. Même repli que la garde canonique du merge
  // (#4439) : les tombstones sont relus À L'INSTANT de la garde, et null (pas
  // d'URL PG, échec, timeout) ne pardonne rien.
  // Pas de filtre d'âge, comme au merge : un id archivé AVANT l'écriture est
  // pardonné aussi. L'append à id explicite déjà archivé ne vient pas jusqu'ici
  // (dédoublonné en amont, #3276/#3782) ; pour un writer qui réécrit un
  // dashboard, l'id vérifié est celui du dernier message, déjà là — son
  // archivage n'est pas un fork.
  // Lecture CIBLÉE des tombstones (ms#2095, revue po-2023 remarque 3) : la forme
  // `messageId` fait un `LIMIT 1`, et `stillMissing` fait d'ordinaire un seul id
  // — charger tous les ids archivés de la clé est un coût inutile. Une réponse
  // null (pas d'URL PG, échec, timeout) retire le pardon à TOUS : les archives
  // ne sont pas réputées disponibles tant qu'une lecture ne répond pas.
  let stillMissing = landedIds.filter(id => !present.has(id));
  const pardoned: string[] = [];
  if (stillMissing.length > 0) {
    let archivesAvailable = true;
    for (const id of stillMissing) {
      let archived: Set<string> | null = null;
      try {
        archived = await fetchArchivedDashboardMessageIds(key, id);
      } catch {
        archived = null; // indisponible : la garde ne pardonne rien
      }
      if (!archived) {
        archivesAvailable = false;
        break;
      }
      if (archived.has(id)) pardoned.push(id);
    }
    if (archivesAvailable) {
      stillMissing = stillMissing.filter(id => !pardoned.includes(id));
    }
  }
  if (stillMissing.length === 0) {
    // La ligne dit ce qui est MESURÉ — sorti du journal actif, présent aux
    // tombstones — et porte les ids (ms#2095, revue po-2023 remarques 1 et 2).
    // La cause (condensation concurrente, ou id archivé avant l'écriture) n'est
    // pas mesurée ici : la nommer ferait passer une divergence fichier↔store
    // pour une course observée.
    logger.info('[STORE-GUARD #2095] ids absents du journal actif mais présents aux tombstones — sortis du journal actif, pas perdus ; la garde ne s\'arme pas', {
      key,
      pardonedIds: pardoned,
      pardonedCount: pardoned.length
    });
    return { pgChecked: true, storeKey: key };
  }
  return {
    pgChecked: true,
    storeKey: '',
    detail: `messages neufs absents du journal PG de '${key}' — la flotte (lecture PG-primaire) ne les verra pas`
  };
}

/**
 * #3774 — fusionne le verdict fichier (#3482) et le verdict store (#3774) en un
 * résultat unique. Aucun des deux ne peut effacer l'autre : un atterrissage
 * fichier nominal ne masque pas une absence dans le store (c'est le cas qui a
 * coûté 3 semaines), et une absence fichier n'est pas pardonnée par le store.
 */
export function mergeStoreVerification(
  wv: WriteVerifyResult,
  store: { pgChecked: boolean; storeKey?: string; detail?: string }
): WriteVerifyResult {
  const out: WriteVerifyResult = { ...wv, pgChecked: store.pgChecked };
  if (!store.pgChecked) return out;
  if (store.storeKey !== undefined && store.storeKey !== '') return out;
  return {
    ...out,
    forkSuspected: true,
    signal: wv.forkSuspected ? 'file+store' : 'store',
    forkDetail: `${wv.forkDetail ? `${wv.forkDetail} | ` : ''}${store.detail ?? 'absent du store PG'}`
  };
}

/**
 * #3584 — masquage à la frontière de publication, définition UNIQUE dans
 * `utils/secret-redaction.ts` (deux couches : formes auto-descriptives +
 * valeurs connues du process ; la seconde seule attrape une valeur nue).
 * Les call-sites du dashboard gardent le nom court.
 */
const maskSecretText = maskSecretTextForPublication;

/**
 * Masque une LISTE de messages, et rend la liste d'origine — par identité de
 * référence — quand rien n'a bougé, pour que l'appelant puisse le tester.
 *
 * Extrait de `redactForPublication` parce que l'append n'a à masquer QUE ses messages
 * NEUFS : les anciens ont déjà traversé cette même frontière à leur propre écriture
 * et sont relus du disque déjà masqués. Repasser tout l'intercom à chaque append est
 * quadratique : mesuré le 11/09 sur le test « breaks the vicious circle » de
 * `dashboard.test.ts` — 8243 ms sans, 14121 ms avec (+71 %) — contre un `testTimeout`
 * de 15 000 ms. C'est un rouge CI déterministe, pas un flake : rerun sur le MÊME
 * commit, même jeu d'échecs.
 */
function redactMessagesForPublication(key: string, messages: IntercomMessage[]): IntercomMessage[] {
  // L'index des valeurs secrètes connues est préconstruit UNE fois pour tout
  // l'intercom : le reconstruire par message est du travail perdu (~0,31 ms × N,
  // mesuré sur un `env` de 128 entrées). Voir `createKnownValueMasker`.
  const maskKnownValues = createKnownValueMasker();
  const maskOne = (text: string): string =>
    maskKnownValues(FORM_LAYER_MARKER.test(text) ? redactSecrets(text) : text);

  let messagesMasked = 0;
  const masked = messages.map(msg => {
    const raw = msg.content ?? '';
    const out = maskOne(raw);
    if (out === raw) return msg;
    messagesMasked++;
    return { ...msg, content: out };
  });

  if (messagesMasked === 0) return messages;

  // Jamais la valeur, ni sa longueur, ni son empreinte : le NOM de variable et le
  // compte suffisent à l'opérateur. Ce log est le seul signal qu'un auteur reçoit
  // que son message a été altéré — sans lui, il croirait avoir publié tel quel.
  logger.warn('[DASHBOARD-REDACTION] secret masqué à la publication (#3584)', {
    key,
    statusMasked: false,
    messagesMasked
  });

  return masked;
}

function redactForPublication(key: string, dashboard: Dashboard): Dashboard {
  const statusRaw = dashboard.status.markdown ?? '';
  const statusMasked = maskSecretText(statusRaw);
  const statusChanged = statusMasked !== statusRaw;

  const messages = redactMessagesForPublication(key, dashboard.intercom.messages);
  const messagesChanged = messages !== dashboard.intercom.messages;

  if (statusChanged) {
    logger.warn('[DASHBOARD-REDACTION] secret masqué à la publication (#3584)', {
      key,
      statusMasked: true,
      messagesMasked: 0
    });
  }

  if (!statusChanged && !messagesChanged) return dashboard;

  return {
    ...dashboard,
    status: statusChanged ? { ...dashboard.status, markdown: statusMasked } : dashboard.status,
    intercom: messagesChanged ? { ...dashboard.intercom, messages } : dashboard.intercom
  };
}

/**
 * Sérialise un Dashboard en markdown sur disque (frontmatter + Status +
 * Intercom). Extrait de writeDashboardFile pour #3782 garde (a) : le
 * write-back d'hydratation produit des fichiers byte-identiques via UN seul
 * sérialiseur — deux constructeurs dériveraient.
 *
 * #4131 G-MES — `exportStamp` ajoute la clé `mirrorExportAt` au frontmatter :
 * sans elle, une écriture d'export PG→fichier est indiscernable d'un écrivain
 * résiduel depuis le système de fichiers (les ticks du daemon sont par hôte :
 * 90 s après son démarrage puis toutes les 6 h, jamais prévisibles de
 * l'extérieur). L'instrument Phase D `measure-gdrive-write-freeze.ps1`
 * reconnaît l'écriture d'export à ce marqueur ≈ mtime.
 * Deux producteurs (cf. writeDashboardFile) : la réparation de miroir, et toute
 * écriture pleine sous la porte PG-primaire — dont la condensation détachée
 * #4527, qui écrivait le fichier SANS marqueur sur ai-01 (08/11, c.6727518021).
 * Absent (défaut, hors porte PG-primaire) : rendu byte-identique à avant.
 */
export function buildDashboardMarkdown(
  dashboard: Dashboard,
  exportStamp?: { mirrorExportAt: string }
): string {
  const frontmatter: DashboardFrontmatter = {
    type: dashboard.type,
    lastModified: dashboard.lastModified,
    lastModifiedBy: dashboard.lastModifiedBy,
    totalMessages: dashboard.intercom.totalMessages,
    lastCondensedAt: dashboard.intercom.lastCondensedAt,
    ...(exportStamp ? { mirrorExportAt: exportStamp.mirrorExportAt } : {})
  };

  const yamlFrontmatter = yaml.dump(frontmatter);
  const statusSection = dashboard.status.markdown || '*Aucun contenu.*';

  // FIX #1123: Escape "### [" at line start in content to prevent false message splits
  // #4434: a message body starting a line with "## " opened a FAKE level-2 section —
  // measured on `machine-myia-po-2023` (two "## Résumé des N messages archivés"
  // sections in one file, each one an LLM summary body). Same treatment as "### [",
  // mirrored by parseDashboardMarkdown's unescape (#4434) — the two halves ship together.
  const escapeContent = (text: string): string =>
    text
      .replace(/^### \[/gm, '\\#\\#\\# [')
      .replace(/^## /gm, '\\#\\# ');
  const intercomSection = dashboard.intercom.messages.length > 0
    ? dashboard.intercom.messages.map(msg => {
        // v3 (#1363): persist message id on a dedicated line below header
        // #1956: persist reply_to and acknowledged_at metadata
        let metaLines = `### [${msg.timestamp}] ${msg.author.machineId}|${msg.author.workspace}\n[msg: ${msg.id}]`;
        if (msg.reply_to) metaLines += `\n[reply-to: ${msg.reply_to}]`;
        if (msg.acknowledged_at && Object.keys(msg.acknowledged_at).length > 0) {
          const ackStr = Object.entries(msg.acknowledged_at).map(([m, t]) => `${m}:${t}`).join(', ');
          metaLines += `\n[ack: ${ackStr}]`;
        }
        // #4003 — persister les tags dans le bloc : sans eux, un relecteur ne
        // peut vérifier a posteriori si le cycle a été correctement taggé.
        if (msg.tags && msg.tags.length > 0) {
          metaLines += `\n[tags: ${msg.tags.join(', ')}]`;
        }
        return `${metaLines}\n\n${escapeContent(msg.content)}`;
      }).join('\n\n---\n\n')
    : '*Aucun message.*';

  return `---
${yamlFrontmatter.trim()}
---

## Status

${statusSection}

## Intercom (${dashboard.intercom.messages.length} messages)

${intercomSection}
`;
}

/**
 * #4131 G-B lot 2 — moitié GDrive d'une écriture COMPLÈTE de fichier (staging
 * tmp pid-suffixé + copy-in-place + garde anti-fork #3482). Extraite du corps
 * de writeDashboardFile pour servir aussi le chemin PG-premier de l'append :
 * son miroir a besoin du full-write FICHIER SEUL (sans re-passer par la moitié
 * PG, déjà écrite par l'appelant sous le même verrou). Jette à la borne —
 * l'appelant l'enveloppe dans withWriteDeadline.
 */
async function runGdriveFullWriteHalf(
  key: string,
  dashboard: Dashboard,
  filePath: string,
  tmpPath: string,
  writeTimeoutMs: number,
  landedIds?: readonly string[],
  // #4131 G-MES — tampon d'export PG→fichier (cf. buildDashboardMarkdown).
  exportStamp?: { mirrorExportAt: string }
): Promise<WriteVerifyResult> {
  const writeStartedAtMs = Date.now();
  // #4131 lot 1 — la préparation du répertoire appartient à la moitié GDrive :
  // son échec (racine présente mais non réplicable, ENOTDIR) dégrade, il ne
  // tue pas l'écriture PG. Racine absente → skip fail-closed (#3459), l'erreur
  // viendra du writeFile ci-dessous.
  ensureStoreSubdir(getSharedStatePath(), 'dashboards');
  // #4003 — le staging tmp doit mourir sur TOUT chemin de sortie de l'écriture :
  // un writer tué entre copyFile et unlink laissait un `*.md.<pid>.tmp` qu'aucun
  // run ultérieur ne reconnaissait (PID différent) — accumulation DriveFS.
  // try/finally ; l'unlink reste best-effort (son échec ne doit ni masquer
  // celui de la copie ni faire échouer l'écriture).
  try {
    await fs.writeFile(tmpPath, buildDashboardMarkdown(dashboard, exportStamp), {
      encoding: 'utf8',
      signal: AbortSignal.timeout(writeTimeoutMs)
    });
    // #3782 — copy-in-place, jamais rename : sur DriveFS, le rename-over-existing
    // parque l'ancienne version à la racine du Drive (orphelins machine-*.md,
    // 4/24 h mesurés le 28/09) ou la dévie en fork ` (N)` (#3482). copyFile
    // remplace le contenu du même file-ID — pas de permutation de métadonnées.
    await fs.copyFile(tmpPath, filePath);
  } finally {
    await fs.unlink(tmpPath).catch((err: Error) => {
      logger.debug('Dashboard tmp staging cleanup failed (non-critical)', { tmpPath, error: err.message });
    });
  }
  logger.debug('Dashboard écrit', { key, path: filePath });

  // #3482 — post-write guard: a rename "succeeded" by DriveFS can have landed
  // on a ` (N).md` fork. Loud error + result flag; never throws (the write
  // itself must not be undone by its verification).
  return await verifyDashboardWriteLanded(filePath, {
    lastModified: dashboard.lastModified,
    totalMessages: dashboard.intercom.totalMessages
  }, writeStartedAtMs, landedIds);
}

// #4596 — review round 3 (mineur, ai-01 27/11) : `mirrorRepairExport` était un
// booléen — tout appelant TypeScript pouvait lever la désignation en posant
// `true` « pour réparer ». L'habilitation est un type à marque : `true` ne
// compile plus, et la seule porte est `mirrorRepairExportGrant()`.
const mirrorRepairExportBrand: unique symbol = Symbol('dashboard.mirrorRepairExport');

/** #4596 — « la désignation a été décidée plus haut » : cf. `writeDashboardFile`. */
export interface MirrorRepairExportGrant {
  readonly [mirrorRepairExportBrand]: true;
}

/**
 * #4596 — the capability carried by the reconcile's repair export
 * (`repairDashboardMirrorFromPg`, the only production holder): its seat was
 * decided by the `mirrorArmed` branch BEFORE the fleet lock was asked, and
 * this export's file is its deliverable. Not a flag any caller may raise.
 */
export function mirrorRepairExportGrant(): MirrorRepairExportGrant {
  const grant: MirrorRepairExportGrant = { [mirrorRepairExportBrand]: true };
  return grant;
}

/**
 * Écrit un dashboard dans le stockage au format Markdown avec frontmatter YAML
 */
export async function writeDashboardFile(
  key: string,
  dashboard: Dashboard,
  opts?: { condensed?: boolean },
  // #4131 G-B lot 2 — usage interne : l'appelant (appendDashboardIncremental,
  // sous le verrou append) a DÉJÀ écrit la moitié PG primaire de cette même
  // vue. Ce full-write ne re-passe donc pas par la porte PG (un upsert
  // idempotent, mais surtout : si PG flanche entre les deux, le fallback
  // GDrive-first de CETTE fonction throwrait « aucune surface » alors que le
  // message est déjà publié côté PG — le throw serait mensonger).
  // #4596 — `mirrorRepairExport` : cet appel EST l'export de réparation du
  // reconcile (`repairDashboardMirrorFromPg`), dont le siège a déjà été décidé
  // par la branche `mirrorArmed`/`isDesignatedMirrorWriter()` du module de
  // réconciliation, AVANT l'acquisition du verrou de flotte. Re-tester la
  // désignation ici ne renforcerait rien : cela rendrait injoignable le contrat
  // de cette fonction, dont le FICHIER est le livrable (une moitié GDrive
  // dégradée doit thrower, cf. `dashboard-mirror-repair.test.ts`) — un siège non
  // désigné rendrait « réparé » sans avoir rien écrit. L'habilitation dit que
  // la décision a eu lieu plus haut, elle ne dispense de rien — et le type
  // l'empêche d'être posée par un booléen (review round 3).
  internal?: {
    pgPrimaryPreWritten?: boolean;
    mirrorExportAt?: string;
    mirrorRepairExport?: MirrorRepairExportGrant;
  }
): Promise<WriteVerifyResult> {
  // #3584 — masquer AVANT toute persistance : ce choke point alimente à la fois le
  // fichier partagé et le miroir PostgreSQL (`dualWriteDashboardSync` ci-dessous), et
  // tous les chemins d'écriture (append, write, merge, cross-post, condensation) le
  // traversent. Un masquage posé plus haut ne couvrirait que l'append.
  dashboard = redactForPublication(key, dashboard);

  const dir = getDashboardsDir();
  const filePath = getDashboardPath(key);
  // #3782 — tmp suffixé : deux writers concurrents ne doivent pas se voler
  // leur staging (le `.tmp` nu était une collision supplémentaire sous
  // contention). #4286 — pid + séquence d'appel : deux writers du MÊME
  // processus (miroir différé + condensation) ne partagent plus le staging.
  const tmpPath = await nextDashboardStagingPath(filePath);

  // #3774 — jeton d'atterrissage : l'id du DERNIER message de l'instantané écrit.
  // Pour un APPEND il est neuf par construction (produit par ce process, absent
  // de toute version antérieure) et la comparaison de chemin est concluante. Ce
  // n'est PAS vrai des writers qui réécrivent un dashboard déjà sur disque
  // (status, scrub, condensation) : leurs messages sont déjà là, l'id est
  // retrouvé au chemin demandé quoi qu'il arrive — c'est précisément pourquoi la
  // garde ne sort PAS sur ce verdict nominal et laisse parler les contrôles
  // historiques (cf. verifyDashboardWriteLanded).
  // #4131 lot 1 — calculé AVANT la moitié GDrive : c'est le seul jeton dont la
  // vérification PG reste pertinente quand la moitié fichier échoue.
  const landedIds = dashboard.intercom.messages.length > 0
    ? [dashboard.intercom.messages[dashboard.intercom.messages.length - 1].id]
    : undefined;

  // #4131 G-B lot 1 — la moitié GDrive est BORNÉE en temps et la moitié PG ne
  // dépend plus d'elle (demande 3 de l'arbitrage user 08/10) : un DriveFS qui
  // rampe fait échouer la copie GDrive, plus l'opération entière. writeFile
  // porte l'AbortSignal (la requête en vol est tuée) ; copyFile n'expose pas de
  // signal, c'est la course qui la borne.
  const writeTimeoutMs = gdriveWriteTimeoutMs();
  let gdriveFailure: string | undefined;
  let wv: WriteVerifyResult = { forkSuspected: false };

  // #4131 G-MES — marqueur d'EXPORT du frontmatter. Deux producteurs :
  //  (a) `internal.mirrorExportAt` — la réparation de miroir, qui connaît déjà
  //      son heure d'export et la garde ;
  //  (b) la moitié fichier du chemin PG-premier (posée plus bas, dans la
  //      branche `pgMirrorMode`) : là, PG est la surface primaire (#4131 G-B
  //      lot 2) et le fichier n'est qu'une PROJECTION de PG — l'écriture EST un
  //      export. Mesuré ai-01 08/11 (c.6727518021) : la condensation détachée
  //      #4527 écrivait `global` 19:41:46Z et `workspace-CoursIA(-2)`
  //      20:58:07Z sans marqueur, comptées « écrivains résiduels » par Phase D.
  // Hors de ces deux cas le fichier est la surface PRIMAIRE (GDrive-first, ou
  // repli après échec PG) : pas de marqueur — stampé là, il rendrait
  // l'instrument aveugle, un écrivain résiduel y ressemblant à un export.
  let exportStamp: { mirrorExportAt: string } | undefined =
    internal?.mirrorExportAt !== undefined
      ? { mirrorExportAt: internal.mirrorExportAt }
      : undefined;

  const gdriveHalf = (): Promise<WriteVerifyResult> =>
    runGdriveFullWriteHalf(
      key,
      dashboard,
      filePath,
      tmpPath,
      writeTimeoutMs,
      landedIds,
      exportStamp
    );

  // #4131 G-B lot 2 — PG-PREMIER : quand la porte write-primary est armée
  // (`UNIFIED_STORE_DASHBOARD_PG_PRIMARY=1`), le store PG est la surface
  // primaire et l'ordre s'inverse — PG d'abord (checked), GDrive devient un
  // miroir borné best-effort dont l'échec ne fait que dégrader. Échec PG →
  // repli intégral sur le chemin GDrive-first du lot 1 ci-dessous (dont le
  // dual-write re-tentera le miroir PG) : contrat d'échec inversé du canal
  // (roosync-channel-write.ts) — une panne PG dégrade au comportement
  // d'avant, elle ne perd jamais le message.
  // #5884 — la porte PG-primaire était armée et le checked a REFUSÉ : si la
  // dernière tentative (après la moitié fichier) échoue aussi, le message ne
  // vit que sur le Drive et le verdict doit le porter (plus un succès plat).
  let pgPrimaryRefusalReason: string | undefined;
  if (isDashboardPgPrimary()) {
    // Deux entrées vers le miroir best-effort : (a) la moitié PG vient
    // d'écrire avec succès ; (b) appelant interne sous verrou append
    // (pgPrimaryPreWritten) — l'a déjà écrite. Dans les deux cas la surface
    // primaire tient l'écriture, le fichier n'est plus qu'un miroir.
    let pgMirrorMode = internal?.pgPrimaryPreWritten === true;
    if (!pgMirrorMode) {
      const pgOutcome = await dualWriteDashboardSyncChecked(dashboard, opts);
      if (pgOutcome.ok) {
        pgMirrorMode = true;
      } else {
        pgPrimaryRefusalReason = pgOutcome.reason;
        logger.warn('[PG-PRIMARY #4131] écriture PG primaire échouée — repli sur le chemin GDrive-first', {
          key,
          reason: pgOutcome.reason
        });
      }
    }
    if (pgMirrorMode) {
      // #4596 — 5ᵉ point gardé (review ai-01 du 27/11 05:11Z). Cette branche
      // est la surface NON-append : la passe de condensation détachée, write,
      // merge, archive, retire, cross-post et l'alerte de troncature y écrivent
      // le fichier, depuis n'importe quel siège. Le verrou de flotte sérialise
      // dans le temps, il n'élit personne — c'est le même défaut que les quatre
      // autres points. PG tient déjà l'écriture vérifiée : le fichier n'est
      // qu'un export, il appartient à l'écrivain désigné. Décidé AVANT tout
      // travail Drive. Non gardé : le repli sur échec PG ci-dessus, où le
      // fichier est la seule surface — et l'export de réparation du reconcile
      // (`mirrorRepairExport`), dont la désignation est tenue par sa branche
      // `mirrorArmed` : re-tester ici rendrait son contrat de throw injoignable.
      if (!isDesignatedMirrorWriter() && internal?.mirrorRepairExport === undefined) {
        logger.info('[MIRROR-EXPORT #4596] miroir fichier non écrit — ce siège n’est pas l’écrivain désigné du miroir', {
          key,
          writer: dashboardMirrorWriter(),
          // Review 27/11 — the seat as THIS guard reads it, under both of its
          // names: a seat neither of which is the writer must be able to see
          // why in its own journal, not only in a result field.
          seat: mirrorWriterMachineId(),
          host: reconcileLockMachineId(),
          restoreWith: `${MIRROR_WRITER_ENV}=${MIRROR_WRITER_ALL}`
        });
        wv = {
          forkSuspected: false,
          gdriveSkipped: true,
          gdriveSkippedReason: MIRROR_SKIP_REASON_NOT_DESIGNATED,
        };
        // #3774 critère 2 — même verdict que les autres chemins : la relecture
        // du store (primaire) qualifie l'atterrissage de l'écriture.
        wv = mergeStoreVerification(wv, await verifyWriteVisibleInStore(key, landedIds));
        if (wv.forkSuspected) logForkSuspicion(key, filePath, wv);
        return wv;
      }
      // #4596 — review round 3 : le siège écrit. Si ses deux noms divergent
      // (dont via l'habilitation de réparation, qui passe la garde ci-dessus),
      // c'est dit ici, à chaque écriture du miroir — pas seulement au refus.
      logMirrorWriterDivergence(key);
      // #4131 G-MES — ici seulement, le fichier est le miroir d'une écriture PG
      // déjà tenue : le marqueur est posé à l'instant du write (la fenêtre PG
      // peut avoir duré — l'écart mtime↔stamp doit rester celui de l'export).
      exportStamp ??= { mirrorExportAt: new Date().toISOString() };
      try {
        wv = await withWriteDeadline(gdriveHalf(), writeTimeoutMs, `moitié GDrive (miroir) de l'écriture dashboard '${key}'`);
      } catch (err) {
        const mirrorFailure = err instanceof Error ? err.message : String(err);
        logger.warn('[PG-PRIMARY #4131] miroir GDrive échoué/expiré — le store PG porte seule l\'écriture', {
          key,
          timeoutMs: writeTimeoutMs,
          error: mirrorFailure
        });
        // Best-effort non attendu : le staging peut survivre à une annulation mi-course.
        void fs.unlink(tmpPath).catch(() => { /* déjà parti ou jamais créé */ });
        wv = { forkSuspected: false, gdriveDegraded: mirrorFailure };
      }
      // #3774 critère 2 — même verdict complet que le chemin nominal : la
      // relecture du store (primaire) qualifie l'atterrissage du message.
      wv = mergeStoreVerification(wv, await verifyWriteVisibleInStore(key, landedIds));
      if (wv.forkSuspected) logForkSuspicion(key, filePath, wv);
      return wv;
    }
  }

  try {
    wv = await withWriteDeadline(gdriveHalf(), writeTimeoutMs, `moitié GDrive de l'écriture dashboard '${key}'`);
  } catch (err) {
    gdriveFailure = err instanceof Error ? err.message : String(err);
    logger.warn('[GDRIVE-BOUNDED #4131] moitié GDrive échouée/expirée — le miroir PG porte seule l\'écriture', {
      key,
      timeoutMs: writeTimeoutMs,
      error: gdriveFailure
    });
    // Best-effort non attendu : le staging peut survivre à une annulation mi-course.
    void fs.unlink(tmpPath).catch(() => { /* déjà parti ou jamais créé */ });
    wv = { forkSuspected: false }; // invérifiable ≠ suspecté (cf. verifyDashboardWriteLanded)
  }

  // #3151 Phase C + #4131 lot 1 — dual-write to PG (roosync_dashboards +
  // journal). AWAITED, never-throwing en chemin nominal. INCONDITIONNEL : il
  // court aussi quand la moitié GDrive a échoué — mais l'opération ne réussit
  // « dégradée » QUE si le miroir a réellement pris l'écriture. Sur un siège
  // sans miroir (writer Null, DUAL_WRITE off) ou PG en panne, l'échec GDrive
  // reste un échec total : sinon l'opération « réussirait » sans avoir atterri
  // nulle part.
  // `opts.condensed` (threaded from applyCondensedWithMerge) is the only mode
  // allowed to stamp archived_at — a plain write's snapshot can lag concurrent
  // appends from the other machines (GDrive parity: condensation is the sole
  // operation that removes intercom messages).
  if (gdriveFailure) {
    const pgOutcome = await dualWriteDashboardSyncChecked(dashboard, opts);
    if (!pgOutcome.ok) {
      throw new Error(
        `écriture dashboard '${key}' : moitié GDrive échouée (${gdriveFailure}) ` +
        `et miroir PG n'a pas pris l'écriture (${pgOutcome.reason}) — aucune surface ne porte le message`
      );
    }
    wv = { ...wv, gdriveDegraded: gdriveFailure };
  } else if (pgPrimaryRefusalReason !== undefined) {
    // #5884 — PG-primaire avait refusé ; cette dernière tentative (après la
    // moitié fichier) dit si PG a fini par prendre l'écriture. Sinon le
    // message n'est que sur le Drive : le verdict le nomme (le checked dit
    // pourquoi, le void `dualWriteDashboardSync` l'aurait avalé).
    const pgOutcome = await dualWriteDashboardSyncChecked(dashboard, opts);
    if (!pgOutcome.ok) {
      wv = { ...wv, pgWriteRefused: pgOutcome.reason };
    }
  } else {
    await dualWriteDashboardSync(dashboard, opts);
  }

  // #3774 critère 2 — relecture du substrat autoritaire, fusionnée AVANT la
  // journalisation (cf. appendDashboardIncremental : même contrat).
  wv = mergeStoreVerification(wv, await verifyWriteVisibleInStore(key, landedIds));
  if (wv.forkSuspected) logForkSuspicion(key, filePath, wv);
  return wv;
}

/**
 * #2328: Apply condensed dashboard with smart-merge to avoid overwriting
 * concurrent appends from other machines during the LLM condensation window (~9 min).
 *
 * Before overwriting, re-reads the file from disk and stitches any messages
 * appended by other machines (identified by msg.id) into the condensed result.
 * Also guards against double-condensation (skips if another condensation won).
 */
async function applyCondensedWithMerge(
  key: string,
  snapshotBefore: Dashboard,
  condensedDashboard: Dashboard
): Promise<WriteVerifyResult | undefined> {
  // #3151 Phase C: anchor the delta on the artifact this function is about to
  // OVERWRITE -- the GDrive file. readDashboardFile() became PG-primary once
  // UNIFIED_STORE_DASHBOARD_READ_PG shipped, so on a key where PG and the file
  // diverge it stitches the PG view over the file and drops every message that
  // exists only on disk. Measured on ai-01 (07/09): 15 of 63 dashboards diverge;
  // on workspace-CoursIA the two journals share ZERO messages, so a condensation
  // from a PG-reading host would have erased 23 messages of three other machines.
  // The docstring above always said "re-reads the file from disk" -- the read gate
  // silently changed the source, not the intent.
  //
  // #4131 G-B lot 2 : sous la porte write-primary, l'artefact écrasé d'abord
  // est le STORE — l'ancre du delta devient la relecture PG (sans le gate
  // READ_PG : entrée de décision interne du chemin d'écriture, cf. guard-a),
  // fallback fichier si la clé n'a pas encore de row. La condensation ne
  // dépend plus d'une relecture G: sur son chemin critique (jalon « dashboards
  // PG seul »), et le suffixe concurrent à réintégrer est celui que la
  // surface primaire voit.
  const current = isDashboardPgPrimary()
    ? ((await readDashboardFromPgUngated(key)) ?? (await readDashboardFromGdrive(key)))
    : await readDashboardFromGdrive(key);
  if (!current) {
    return await writeDashboardFile(key, condensedDashboard, { condensed: true });
  }

  // Guard: if another condensation completed while our LLM was running,
  // don't overwrite with our stale result.
  if (
    current.intercom.lastCondensedAt &&
    current.intercom.lastCondensedAt > (snapshotBefore.intercom.lastCondensedAt ?? '')
  ) {
    logger.warn('[COLLISION] concurrent condensation won — skipping stale overwrite', { key });
    return undefined;
  }

  // #4284 — CAS du statut : la fenêtre LLM de la condensation peut chevaucher
  // un `update section:status` concurrent (append/prepend/replace sous le
  // verrou append). Mesuré ai-01 20/10 : l'ajout 11:19Z (statusLength 17258)
  // était effacé par la passe ~11:28Z qui réécrivait le statut depuis son
  // instantané pré-LLM. Le delta INTERCOM est réintégré depuis #2328 ; le
  // statut ne l'était pas — tout update status sans message intercom tombait
  // dans la branche delta vide et était écrasé par la réécriture. Même
  // discipline que l'intercom : suffixe/préfixe ajouté autour du statut
  // condensé → réintégré ; statut disque divergé sans relation extractible
  // (replace) → le disque, écriture la plus récente, gagne (la passe de
  // résumé suivante le reprendra).
  const statusBefore = snapshotBefore.status?.markdown ?? '';
  const statusNow = current.status?.markdown ?? '';
  let statusMarkdown = condensedDashboard.status?.markdown ?? '';
  if (statusNow !== statusBefore) {
    if (statusBefore.length > 0 && statusNow.startsWith(statusBefore)) {
      const suffix = statusNow.slice(statusBefore.length);
      if (!statusMarkdown.endsWith(suffix)) statusMarkdown += suffix;
    } else if (statusBefore.length > 0 && statusNow.endsWith(statusBefore)) {
      const prefix = statusNow.slice(0, statusNow.length - statusBefore.length);
      if (!statusMarkdown.startsWith(prefix)) statusMarkdown = prefix + statusMarkdown;
    } else {
      logger.warn('[COLLISION] statut divergé pendant la condensation — le statut disque (plus récent) gagne', { key });
      statusMarkdown = statusNow;
    }
  }
  const withStatusCas: Dashboard =
    statusMarkdown === (condensedDashboard.status?.markdown ?? '')
      ? condensedDashboard
      : { ...condensedDashboard, status: { ...condensedDashboard.status, markdown: statusMarkdown } };

  // Delta = messages on disk that weren't in our pre-condensation snapshot.
  // append-only => these are concurrent appends => always a suffix.
  // #4090 — the id-only test mistakes id-less messages (external watchdog
  // scripts writing `### [ts] machine|workspace` blocks straight into the
  // file) for concurrent appends: their synthesized id is FRESH on every
  // parse, so the same block re-read after the LLM window never matches the
  // snapshot id and gets stitched in beside itself — every watchdog alert
  // landed twice on the global dashboard (measured 05-06/10/2026, pairs at
  // the same millisecond with distinct ic- ids). The fingerprint
  // (timestamp|author|content) is parse-stable: a current message already in
  // the snapshot under ANY id is not a delta. True concurrent appends still
  // pass: a real append differs on timestamp or content, and an exact retry
  // duplicate is precisely what this dedups.
  const seen = new Set(snapshotBefore.intercom.messages.map(m => m.id));
  const seenFingerprints = new Set(
    snapshotBefore.intercom.messages.map(m => intercomMessageFingerprint(m))
  );
  const delta = current.intercom.messages.filter(
    m => !seen.has(m.id) && !seenFingerprints.has(intercomMessageFingerprint(m))
  );

  if (delta.length === 0) {
    return await writeDashboardFile(key, withStatusCas, { condensed: true });
  }

  logger.warn('[COLLISION] stitching concurrent appends into condensed result', {
    key, deltaCount: delta.length, deltaIds: delta.map(m => m.id)
  });

  const merged: Dashboard = {
    ...withStatusCas,
    lastModified: current.lastModified > condensedDashboard.lastModified
      ? current.lastModified
      : condensedDashboard.lastModified,
    intercom: {
      messages: [...condensedDashboard.intercom.messages, ...delta],
      totalMessages: condensedDashboard.intercom.totalMessages + delta.length,
      lastCondensedAt: condensedDashboard.intercom.lastCondensedAt,
    },
  };
  return await writeDashboardFile(key, merged, { condensed: true });
}

/**
 * Append messages to the dashboard file without rewriting existing content.
 * Only updates frontmatter (in-place regex) and appends new messages at the end.
 * Used by handleAppend when no condensation occurred (the common case).
 * #2121: Reduces GDrive sync traffic by avoiding full content re-serialization.
 */
async function appendDashboardIncremental(
  key: string,
  dashboard: Dashboard,
  newMessageCount: number,
  stages?: WriteStageTimings
): Promise<WriteVerifyResult> {
  const dir = getDashboardsDir();
  const filePath = getDashboardPath(key);
  const tmpPath = await nextDashboardStagingPath(filePath); // #3782/#4286 — cf. writeDashboardFile
  // #4131 G-B lot 1 — même borne que writeDashboardFile : la lecture-modification-
  // écriture ci-dessous tient le verrou append (couche PG + fichier local) pendant
  // qu'elle touche G:. Un DriveFS qui rampe étirait la détention du verrou sur
  // toute sa fenêtre — la borne est aussi la durée maximale de détention.
  const writeTimeoutMs = gdriveWriteTimeoutMs();

  // #3205 write-side — the read→rename window below is the last-writer-wins
  // race: two processes/machines appending inside the same window each succeed
  // locally and the later rename silently drops the earlier message (`Tool
  // call OK`, message gone — po-2026 22/08). The cross-process append lock
  // serializes it; the PG dual-write stays OUTSIDE so the hold time is pure fs.
  const holder: CondenseLockInfo = {
    machineId: dashboard.lastModifiedBy?.machineId ?? 'unknown',
    workspace: dashboard.lastModifiedBy?.workspace ?? 'unknown',
    pid: process.pid,
    acquiredAt: new Date().toISOString()
  };
  const lockT0 = Date.now();
  const lockOwned = await acquireAppendLock(key, holder);
  if (stages) stages.lockWaitMs = Date.now() - lockT0;
  // #4286 §2 — décidé UNE fois, avant toute écriture : la moitié fichier
  // n'entre sur le chemin critique que si un lecteur en dépend.
  const fileMirrorDeferrable = isDashboardFileMirrorDeferrable();
  // #4131 G-DASH — le miroir par append est OFF par défaut. L'ancien mode
  // (écriture en arrière-plan) reste atteignable par le kill-switch ; il ne
  // peut être choisi que là où le miroir était déjà différé, jamais ailleurs.
  const appendMirrorEnabled = isDashboardAppendMirrorEnabled();
  // #4596 — ONE publisher for the mirror. An operator who turned the per-append
  // mirror back on asked for a mirror, not for a second writer on the same
  // Drive item: on a seat that is not the designated one the request is
  // honoured the same way the default is — the file is left to the publisher.
  // Never acts alone: it folds into `skipFileMirror`, which already requires
  // that PG took THIS append and that no reader depends on the file; a PG
  // failure still falls back to the file-first path below, unguarded.
  const mirrorWriterDesignated = isDesignatedMirrorWriter();
  const deferFileMirror = fileMirrorDeferrable && appendMirrorEnabled && mirrorWriterDesignated;
  // #4131 G-B lot 2 — PG-PREMIER SOUS VERROU append : le verrou existe pour
  // sérialiser la course read→write last-writer-wins ; la surface primaire
  // doit donc être sérialisée comme l'était le fichier (le journal PG est
  // additif par message_id, mais la row status reste un upsert
  // last-writer-wins). Échec PG → repli sur le chemin GDrive-first complet
  // ci-dessous (dual-write inclus) — le message n'est jamais perdu.
  let pgPrimaryOk = false;
  // #5884 — motif du refus PG-primaire (undefined = porte non armée ou écriture prise).
  let pgPrimaryRefusalReason: string | undefined;
  if (isDashboardPgPrimary()) {
    const pgT0 = Date.now();
    const pgOutcome = await dualWriteDashboardSyncChecked(dashboard);
    if (stages) stages.pgPrimaryWriteMs = Date.now() - pgT0;
    pgPrimaryOk = pgOutcome.ok;
    if (!pgPrimaryOk) {
      pgPrimaryRefusalReason = pgOutcome.reason;
      logger.warn('[PG-PRIMARY #4131] append PG échoué — repli sur le chemin GDrive-first', {
        key,
        reason: pgOutcome.reason
      });
    }
  }
  // #3774 — ids des messages NEUFS de cet append : le seul jeton que le writer
  // produit lui-même, donc le seul qui puisse établir où ses octets ont atterri.
  // #4131 lot 1 — rempli AVANT l'écriture : la vérification PG reste pertinente
  // quand la moitié fichier échoue.
  const newMessagesAll = dashboard.intercom.messages.slice(-newMessageCount);
  const landedIds: string[] = newMessagesAll.map(m => m.id);

  // #4286 §2 — « PG d'abord ». Différer le fichier n'a de sens que si une
  // surface autoritaire porte déjà le message : ici, c'est PG, écrit et
  // *vérifié* sous ce même verrou. Mesuré sur ai-01 le 22/10 (log SLOW-WRITE) :
  // la moitié GDrive coûte 15,7-24,3 s de lecture + 30,0 s d'écriture (borne
  // mordue) là où l'écriture PG coûte 15-1342 ms. Échec PG → aucun report, le
  // chemin GDrive-first complet ci-dessous reste le filet.
  if (fileMirrorDeferrable && !pgPrimaryOk) {
    const pgT0 = Date.now();
    const pgOutcome = await dualWriteDashboardSyncChecked(dashboard);
    if (stages) stages.pgPrimaryWriteMs = Date.now() - pgT0;
    pgPrimaryOk = pgOutcome.ok;
    if (!pgPrimaryOk) {
      pgPrimaryRefusalReason = pgOutcome.reason;
      logger.warn('[PG-FIRST #4286] écriture PG d\'abord échouée — repli sur le chemin GDrive-first', {
        key,
        reason: pgOutcome.reason
      });
    }
  }

  // #4131 G-DASH — G: n'est plus un miroir d'append : c'est un EXPORT
  // périodique, réécrit par la réparation PG→fichier de la réconciliation
  // (#3230). On ne saute la moitié fichier que si PG a RÉELLEMENT pris
  // l'écriture : la garde `fileMirrorDeferrable` exige déjà DUAL_WRITE + URL
  // de store + une vue PG-dérivée, et `pgPrimaryOk` atteste l'écriture
  // autoritaire de CET append. Si PG n'a pas pris (store en échec, siège sans
  // store), le fichier redevient la surface et il est écrit comme avant —
  // jamais de message perdu au nom d'un défaut.
  const skipFileMirror =
    fileMirrorDeferrable && (!appendMirrorEnabled || !mirrorWriterDesignated) && pgPrimaryOk;
  // #4596 — review round 3 : quand cet append ÉCRIT réellement le miroir (le
  // mode rallumé par un opérateur, sur le siège désigné, PG tenant l'append),
  // la divergence des deux noms du siège est dite — à chaque miroir écrit,
  // comme sur le chemin non-append. Un append dont le fichier est la seule
  // surface (PG en échec) n'écrit pas un miroir et ne dit rien.
  if (fileMirrorDeferrable && appendMirrorEnabled && mirrorWriterDesignated && pgPrimaryOk) {
    logMirrorWriterDivergence(key);
  }
  if (skipFileMirror && appendMirrorEnabled) {
    // #4596 — only the explicit request reaches this line: the default path
    // keeps its own #4131 log below, unchanged on every seat.
    logger.info('[GDRIVE-EXPORT #4596] miroir fichier non écrit à cet append — ce siège n’est pas l’écrivain désigné du miroir', {
      key,
      writer: dashboardMirrorWriter(),
      seat: mirrorWriterMachineId(),
      host: reconcileLockMachineId(),
      restoreWith: `${MIRROR_WRITER_ENV}=${MIRROR_WRITER_ALL}`
    });
  } else if (skipFileMirror) {
    logger.info('[GDRIVE-EXPORT #4131] miroir fichier non écrit à cet append — G: est un export périodique, réparé depuis PG (#3230)', {
      key,
      restoreWith: `${DASHBOARD_APPEND_MIRROR_ENV}=0`
    });
  }

  // #4286 — la moitié fichier devient une VALEUR : son corps est inchangé, seul
  // son déclencheur change (attendue par l'appelant, ou lancée en arrière-plan).
  // Les garanties de l'incrément (suffixe intact #2121, réparation #3230, tête
  // NUL #3782, tags #4003) valent donc à l'identique dans les deux modes.
  const runFileHalf = async (stages?: WriteStageTimings): Promise<FileHalfOutcome> => {
    let wv: WriteVerifyResult = { forkSuspected: false };
    // #4131 lot 1 — motif de l'échec GDrive (borne dépassée ou erreur fs) : la
    // moitié PG ci-dessous en fait l'opération dégradée, pas d'un échec total.
    let gdriveFailure: string | undefined;
    let existing: string;
    try {
      // #4131 lot 1 — signal sur la lecture : une DriveFS hangée ne doit pas
      // tenir le verrou append au-delà de la borne (abort → catch →
      // writeDashboardFile, lui-même borné).
      const readT0 = Date.now();
      existing = await fs.readFile(filePath, {
        encoding: 'utf8',
        signal: AbortSignal.timeout(writeTimeoutMs)
      });
      if (stages) stages.gdriveReadMs = Date.now() - readT0;
    } catch {
      // #3230 (b, dispatch ai-01 29/09) — await OBLIGATOIRE : sans lui le
      // `finally` ci-dessous relâche l'append lock pendant que writeDashboardFile
      // écrit encore, et sa rejection échappe au moment où le caller croit la
      // publication terminée (le lock libéré ouvre en plus la fenêtre de course
      // qu'il existait pour fermer).
      // #4131 lot 2 — pgPrimaryPreWritten : sous PG-premier, la moitié PG de
      // cette vue est déjà écrite sous le verrou ; le full-write ne re-passe
      // pas par la porte PG (et un échec GDrive dégrade au lieu de thrower).
      const fbT0 = Date.now();
      const wvFallback = await writeDashboardFile(key, dashboard, undefined, { pgPrimaryPreWritten: pgPrimaryOk || undefined });
      if (stages) stages.fallbackFullWriteMs = Date.now() - fbT0;
      return { wv: wvFallback, terminal: true };
    }

    // #3782 correctif 1 (spec c.5907835962 ; incident 30/09 06:08Z — le feeder
    // po-2025 a réécrit workspace-CoursIA.md avec 36 557 octets NUL en tête,
    // puis DEUX appends ont empilé dessus sans jamais le guérir) — une tête de
    // fichier qui n'est pas un frontmatter valide (octets NUL d'une réservation
    // DriveFS lue à zéro, ou premier délimiteur `---` absent) rend l'incrément
    // impuissant : le replace frontmatter ci-dessous est ancré `^---\n`, il ne
    // matche jamais, donc l'append préserverait la corruption byte à byte. On
    // traite ce fichier comme le fichier absent ci-dessus — full-write depuis
    // la vue en main. Sur hôte READ_PG la vue est PG-première : c'est la
    // guérison. Hors READ_PG la vue provient du fichier : un parse en échec a
    // déjà fait échouer l'append en amont, la garde reste muette par
    // construction.
    if (!existing.startsWith('---\n') || existing.includes('\0')) {
      logger.warn('[NUL-HEAD #3782] tête de fichier illisible — écriture complète depuis la vue au lieu de l’incrément', {
        key,
        reason: existing.includes('\0') ? 'nul-bytes' : 'no-frontmatter',
        size: existing.length,
      });
      // await obligatoire, même contrat que le fichier absent (#3230 b) : la
      // rejection ne doit pas échapper au finally qui relâche le verrou.
      const fbT0 = Date.now();
      const wvFallback = await writeDashboardFile(key, dashboard, undefined, { pgPrimaryPreWritten: pgPrimaryOk || undefined });
      if (stages) stages.fallbackFullWriteMs = Date.now() - fbT0;
      return { wv: wvFallback, terminal: true };
    }

    // #3230 write-side — un append depuis une copie locale en retard effaçait
    // les messages que la copie n'avait pas encore reçus (mesuré ai-01 28/09 :
    // 2 vagues d'écrasement, 11 des 15 messages vivants omis du fichier en
    // ligne à 23:21Z — l'incrément vaut « copie locale + mon message », et
    // DriveFS pousse ce fichier au cloud). Sur une vue PG-dérivée, la vue en
    // main (`dashboard`) est PG-première : si le fichier local lui manque des
    // ids vivants, c'est une copie en retard — écrire le fichier COMPLET depuis
    // la vue au lieu d'y coller l'incrément (l'append devient une réparation).
    // Garde volontairement UNIDIRECTIONNELLE et GATED :
    //   - un fichier qui porte des ids ABSENTS de la vue (append d'un writer
    //     concurrent, condensation qui a archivé) garde ces ids — via le
    //     suffixe intact de l'incrément quand la vue est à jour, via la
    //     réinjection du cas mixte ci-dessous quand la réparation se déclenche ;
    //   - hors d'une vue PG-dérivée la vue provient du fichier lui-même, la
    //     garde ne peut que rester muette.
    //   ATTENTION (revue #4286, finding 1) : sur un siège PG-primaire dont le
    //   gate de lecture est encore off, la vue de l'APPEND vient AUSSI du
    //   fichier — handleAppend lit via readDashboardFile, dont la moitié PG
    //   est GATÉE (readDashboardFromPg → getDashboardPgReader, null sans
    //   READ_PG), tandis que les lectures internes du chemin d'écriture (ancre
    //   de condensation, vérification store, sonde d'hydratation) viennent de
    //   PG (readDashboardFromPgUngated, #4286). La garde y est donc ARMÉE PAR
    //   LE PRÉDICAT mais INERTE : elle compare le fichier à lui-même, aucun id
    //   ne peut « manquer ». Elle ne répare qu'une fois READ_PG=1 posé flotte
    //   (jalon 27/10). Pas de fenêtre de perte pour autant : le journal PG ne
    //   perd rien d'un miroir différé (le dual-write upserte la row + ajoute
    //   au journal ; seule la condensation archive, et elle le fait sur les
    //   deux surfaces), et la condensation d'un siège PG-primaire lit PG SANS
    //   gate (l'ancre ci-dessus) puis réécrit le fichier EN ENTIER —
    //   resynchronisation naturelle. La garde lit le MÊME prédicat que la
    //   porte de report (isDashboardViewPgDerived) pour que les deux ne
    //   divergent jamais.
    if (isDashboardViewPgDerived()) {
      const priorCount = dashboard.intercom.messages.length - newMessageCount;
      const missingIds: string[] = [];
      for (let i = 0; i < priorCount; i++) {
        const id = dashboard.intercom.messages[i].id;
        if (!existing.includes(`[msg: ${id}]`)) missingIds.push(id);
      }
      if (missingIds.length > 0) {
        logger.warn('[STALE-FILE #3230] copie locale en retard — écriture complète depuis la vue PG', {
          key,
          missingCount: missingIds.length,
          missingIds: missingIds.slice(0, 10),
        });
        // #3230 cas mixte (dispatch ai-01 29/09, suite #1258) — le fichier en
        // retard peut AUSSI porter des ids ABSENTS de la vue (writer concurrent
        // file-only, condensation archivée côté PG, lag PG) : l'écriture
        // complète depuis la vue seule les perdait. Réinjection depuis le
        // fichier lui-même — même patron que le stitch de condensation
        // (#2328, applyCondensedWithMerge) : l'union vue ∪ file-only est
        // écrite, tri stable par timestamp.
        let repair: Dashboard = dashboard;
        try {
          const fileDashboard = parseDashboardMarkdown(existing, key);
          const viewIds = new Set(dashboard.intercom.messages.map(m => m.id));
          const fileOnly = fileDashboard.intercom.messages.filter(m => !viewIds.has(m.id));
          // #3230 tombstones (dispatch ai-01 30/09) — un id file-only peut être un
          // message ARCHIVÉ côté PG (condensation déjà actée, copie locale en
          // retard qui le porte encore) : le réinjecter le ressuscite (pattern
          // fork #3230). Les ids marqués archivés ne remontent pas ; null (pas
          // d'URL PG, échec, timeout) laisse l'union inchangée — fail-open,
          // même sens que handleMerge.
          const archivedIds = await fetchArchivedDashboardMessageIds(key);
          const resurrectable = archivedIds
            ? fileOnly.filter(m => !archivedIds.has(m.id))
            : fileOnly;
          if (archivedIds && resurrectable.length < fileOnly.length) {
            logger.warn('[STALE-FILE #3230] ids archivés exclus de la réinjection (tombstones)', {
              key,
              tombstonedCount: fileOnly.length - resurrectable.length,
              resurrectableCount: resurrectable.length,
            });
          }
          if (resurrectable.length > 0) {
            logger.warn('[STALE-FILE #3230] ids file-only réinjectés dans la réparation', {
              key,
              fileOnlyCount: resurrectable.length,
              fileOnlyIds: resurrectable.slice(0, 10).map(m => m.id),
            });
            const merged = [...dashboard.intercom.messages, ...resurrectable]
              .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
            repair = {
              ...dashboard,
              intercom: {
                ...dashboard.intercom,
                messages: merged,
                totalMessages: dashboard.intercom.totalMessages + resurrectable.length,
              },
            };
          }
        } catch (parseErr) {
          // Fichier local illisible (frontmatter cassé...) — réparation vue
          // seule, comportement d'avant le cas mixte : writeDashboardFile garde
          // ses propres gardes en aval.
          logger.warn('[STALE-FILE #3230] parse du fichier local impossible — réparation vue seule', {
            key,
            error: parseErr instanceof Error ? parseErr.message : String(parseErr),
          });
        }
        const fbT0 = Date.now();
        const wvRepair = await writeDashboardFile(key, repair, undefined, { pgPrimaryPreWritten: pgPrimaryOk || undefined });
        if (stages) stages.fallbackFullWriteMs = Date.now() - fbT0;
        return { wv: wvRepair, terminal: true };
      }
    }

    // #4131 G-MES — l'incrément EST une écriture de miroir quand PG a tenu CET
    // append : sous la porte PG-primaire le fichier n'est qu'une projection de
    // PG (périmètre élargi, ai-01 c.6728973761 — « tous les chemins RSM, sauf
    // la réparation »). Hors de ce cas (GDrive-first, ou PG en échec — repli)
    // le fichier est la surface primaire : pas de marqueur, sinon l'instrument
    // Phase D compterait comme export une écriture qui n'en est pas une.
    // Le tampon est posé à l'instant de la moitié fichier : en mode différé
    // (#4286) elle court après le retour de l'append, parfois ~8 min plus tard.
    const incrementalStamp = isDashboardPgPrimary() && pgPrimaryOk
      ? { mirrorExportAt: new Date().toISOString() }
      : undefined;
    const frontmatter: DashboardFrontmatter = {
      type: dashboard.type,
      lastModified: dashboard.lastModified,
      lastModifiedBy: dashboard.lastModifiedBy,
      totalMessages: dashboard.intercom.totalMessages,
      lastCondensedAt: dashboard.intercom.lastCondensedAt,
      ...(incrementalStamp ?? {})
    };
    const newFm = `---\n${yaml.dump(frontmatter).trim()}\n---`;

    const fmReplaced = existing.replace(/^---\n[\s\S]+?\n---/, newFm);

    // #4434 — même règle que buildDashboardMarkdown : cette copie est le chemin
    // d'écriture de production d'un append, une moitié seule laisserait fuiter
    // une fausse section `## ` sur les seuls messages arrivés par append.
    const escapeContent = (text: string): string =>
      text
        .replace(/^### \[/gm, '\\#\\#\\# [')
        .replace(/^## /gm, '\\#\\# ');

    const newMessages = dashboard.intercom.messages.slice(-newMessageCount);
    const newBlock = newMessages.map(msg => {
      let metaLines = `### [${msg.timestamp}] ${msg.author.machineId}|${msg.author.workspace}\n[msg: ${msg.id}]`;
      if (msg.reply_to) metaLines += `\n[reply-to: ${msg.reply_to}]`;
      if (msg.acknowledged_at && Object.keys(msg.acknowledged_at).length > 0) {
        const ackStr = Object.entries(msg.acknowledged_at).map(([m, t]) => `${m}:${t}`).join(', ');
        metaLines += `\n[ack: ${ackStr}]`;
      }
      // #4003 — même persistance tags que buildDashboardMarkdown (l'incrément
      // est le chemin d'écriture de production pour un append).
      if (msg.tags && msg.tags.length > 0) {
        metaLines += `\n[tags: ${msg.tags.join(', ')}]`;
      }
      return `${metaLines}\n\n${escapeContent(msg.content)}`;
    }).join('\n\n---\n\n');

    let result: string;
    if (fmReplaced.includes('*Aucun message.*')) {
      result = fmReplaced.replace('*Aucun message.*', newBlock);
    } else {
      result = fmReplaced.trimEnd() + '\n\n---\n\n' + newBlock + '\n';
    }

    // #4131 lot 1 — moitié GDrive bornée (cf. writeDashboardFile) : signal sur
    // writeFile, course sur l'ensemble write+copy+verify.
    const gdT0 = Date.now();
    try {
      wv = await withWriteDeadline((async (): Promise<WriteVerifyResult> => {
        const writeStartedAtMs = Date.now();
        // #4131 lot 1 — la préparation du répertoire appartient à la moitié GDrive
        // (son échec dégrade, il ne tue pas l'écriture PG). Racine absente → skip
        // fail-closed (#3459), l'erreur viendra du writeFile ci-dessous.
        ensureStoreSubdir(getSharedStatePath(), 'dashboards');
        // #4003 — même contrat try/finally que writeDashboardFile : le staging tmp
        // est retiré même si writeFile/copyFile échoue en cours de route.
        try {
          await fs.writeFile(tmpPath, result, {
            encoding: 'utf8',
            signal: AbortSignal.timeout(writeTimeoutMs)
          });
          // #3782 — copy-in-place au lieu du rename (cf. writeDashboardFile) : la
          // permutation rename-over-existing est le chemin des orphelins racine Drive.
          await fs.copyFile(tmpPath, filePath);
        } finally {
          await fs.unlink(tmpPath).catch((err: Error) => {
            logger.debug('Dashboard incremental tmp cleanup failed (non-critical)', { tmpPath, error: err.message });
          });
        }
        logger.debug('Dashboard append incrémental', { key, path: filePath, newMessages: newMessageCount });

        // #3482 — post-write guard (même contrat que writeDashboardFile) : un
        // append « réussi » peut avoir été dévié vers un fork ` (N).md`.
        return await verifyDashboardWriteLanded(filePath, {
          lastModified: dashboard.lastModified,
          totalMessages: dashboard.intercom.totalMessages
        }, writeStartedAtMs, landedIds);
      })(), writeTimeoutMs, `moitié GDrive de l'append incrémental '${key}'`);
    } catch (err) {
      gdriveFailure = err instanceof Error ? err.message : String(err);
      logger.warn('[GDRIVE-BOUNDED #4131] moitié GDrive de l\'append échouée/expirée — le miroir PG porte seule l\'écriture', {
        key,
        timeoutMs: writeTimeoutMs,
        error: gdriveFailure
      });
      // Best-effort non attendu : le staging peut survivre à une annulation mi-course.
      void fs.unlink(tmpPath).catch(() => { /* déjà parti ou jamais créé */ });
      wv = { forkSuspected: false }; // invérifiable ≠ suspecté
    }
    if (stages) stages.gdriveWriteMs = Date.now() - gdT0;
    return { wv, gdriveFailure };
  };

  // #4286 — le déclencheur. Différé : l'appelant ne l'attend pas, et le verrou
  // append (acquis plus haut, détenu à travers la moitié fichier) est relâché
  // par la tâche de fond en sortant — la fenêtre read→write garde donc sa
  // protection #3205 pour le miroir aussi.
  //
  // Recul assumé : le miroir peut désormais chevaucher la condensation que
  // l'appelant déclenche juste après. Le fichier peut alors revenir à la vue
  // pré-condensation ; ce n'est pas une perte — PG reste autoritaire et
  // lisible, la réparation #3230 réécrit le fichier depuis la vue au prochain
  // append, et ses tombstones empêchent la réinjection des ids archivés. Sans
  // ce recul, un DriveFS qui rampe coûte 45-60 s à chaque append (mesure §1).
  let outcome: FileHalfOutcome = { wv: { forkSuspected: false } };
  let fileMirrorDeferred = false;
  let fileMirrorSkipped = false;
  if (skipFileMirror) {
    // #4131 G-DASH — aucune moitié fichier à protéger : le verrou append est
    // rendu tout de suite. Il n'existe plus de fenêtre read→rename G: sur ce
    // chemin ; la sérialisation des deux surfaces est déjà faite (PG écrit et
    // vérifié sous ce verrou).
    fileMirrorSkipped = true;
    if (lockOwned) {
      try {
        await releaseAppendLock(key, holder);
      } catch (err) {
        // Le message est publié sur PG : un verrou qui ne se rend pas est un
        // incident de coordination, pas un échec d'écriture.
        logger.warn('[GDRIVE-EXPORT #4131] relâchement du verrou append impossible après un append sans miroir', {
          key,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }
  } else if (deferFileMirror && pgPrimaryOk) {
    fileMirrorDeferred = true;
    const mirrorT0 = Date.now();
    void runFileHalf()
      .then(o => {
        if (o.gdriveFailure) {
          logger.warn('[GDRIVE-MIRROR #4286] miroir fichier en arrière-plan en échec — PG porte seul ; #3230 répare depuis la vue au prochain append', {
            key,
            mirrorMs: Date.now() - mirrorT0,
            error: o.gdriveFailure
          });
        } else {
          // #4286 (revue po-2024, nit) — `terminal` n'est pas un miroir
          // incrémental : c'était une réécriture complète (fichier absent,
          // tête NUL #3782, réparation #3230) qui a déjà persisté les deux
          // surfaces. Le log le dit, il ne revendique pas un miroir.
          logger.info(o.terminal
            ? '[GDRIVE-MIRROR #4286] réécriture complète de la moitié fichier hors du chemin critique'
            : '[GDRIVE-MIRROR #4286] miroir fichier écrit hors du chemin critique', {
            key,
            mirrorMs: Date.now() - mirrorT0
          });
        }
      })
      .catch((err: Error) => {
        logger.warn('[GDRIVE-MIRROR #4286] miroir fichier en arrière-plan rejeté — PG porte seul', {
          key,
          mirrorMs: Date.now() - mirrorT0,
          error: err.message
        });
      })
      .finally(() => {
        if (lockOwned) {
          void releaseAppendLock(key, holder).catch((err: Error) => {
            logger.warn('[GDRIVE-MIRROR #4286] relâchement du verrou append impossible', { key, error: err.message });
          });
        }
      });
  } else {
    try {
      outcome = await runFileHalf(stages);
    } finally {
      if (lockOwned) {
        await releaseAppendLock(key, holder);
      }
    }
  }

  // Une réécriture complète a déjà persisté les deux surfaces : on s'arrête là,
  // comme avant l'extraction de la moitié fichier (#4286) — sinon le miroir PG
  // ci-dessous rejouerait une écriture qui a eu lieu.
  if (outcome.terminal) {
    return outcome.wv;
  }

  let wv = outcome.wv;
  const gdriveFailure = outcome.gdriveFailure;
  if (fileMirrorDeferred) {
    wv = { ...wv, gdriveDeferred: true };
  } else if (fileMirrorSkipped) {
    // #4131 G-DASH — état NOMINAL du nouveau défaut, pas une panne : le
    // fichier suivra au prochain tick d'export. L'appelant le voit pour ne pas
    // conclure « fichier à jour » d'un succès.
    // #4596 — la raison suit le verdict jusque dans le résultat MCP (review
    // ai-01 : le CLI la portait déjà, le résultat MCP non) : un miroir rallumé
    // par l'opérateur mais refusé faute d'élection n'est pas le défaut #4131.
    wv = {
      ...wv,
      gdriveSkipped: true,
      gdriveSkippedReason: appendMirrorEnabled && !mirrorWriterDesignated
        ? MIRROR_SKIP_REASON_NOT_DESIGNATED
        : MIRROR_SKIP_REASON_APPEND_MIRROR_OFF,
    };
  }

  if (pgPrimaryOk) {
    // #4131 G-B lot 2 — la surface primaire (PG) a PRIS l'écriture sous le
    // verrou : la moitié GDrive ci-dessus n'était plus qu'un miroir. Son échec
    // éventuel DÉGRADE, il ne fait pas échouer l'opération — symétrique exact
    // du lot 1, surfaces échangées. Pas de dual-write supplémentaire : le
    // checked du haut a déjà persisté la vue (row + journal).
    if (gdriveFailure) {
      wv = { ...wv, gdriveDegraded: gdriveFailure };
    }
  } else if (gdriveFailure) {
    // #3151 Phase C + #4131 lot 1 — dual-write the appended journal rows to PG.
    // INCONDITIONNEL (même contrat que writeDashboardFile) : l'incrément fichier
    // reste l'écriture primaire en chemin nominal ; quand sa moitié a échoué, le
    // miroir doit avoir PRIS l'écriture pour que l'opération réussisse dégradée
    // (append-first : c'est ce qui rend la condense-after ci-dessous sûre).
    const mirrorT0 = Date.now();
    const pgOutcome = await dualWriteDashboardSyncChecked(dashboard);
    if (stages) stages.pgMirrorWriteMs = Date.now() - mirrorT0;
    if (!pgOutcome.ok) {
      throw new Error(
        `append dashboard '${key}' : moitié GDrive échouée (${gdriveFailure}) ` +
        `et miroir PG n'a pas pris l'écriture (${pgOutcome.reason}) — aucune surface ne porte le message`
      );
    }
    wv = { ...wv, gdriveDegraded: gdriveFailure };
  } else if (pgPrimaryRefusalReason !== undefined) {
    // #5884 — PG-primaire avait refusé l'écriture ; le miroir PG ci-dessous
    // était un void qui avalait l'échec. Le checked dit s'il a fini par
    // prendre : sinon le message n'est que sur le Drive (lecteurs PG aveugles)
    // et le verdict le nomme au lieu d'un succès plat.
    const mirrorT0 = Date.now();
    const pgOutcome = await dualWriteDashboardSyncChecked(dashboard);
    if (stages) stages.pgMirrorWriteMs = Date.now() - mirrorT0;
    if (!pgOutcome.ok) {
      wv = { ...wv, pgWriteRefused: pgOutcome.reason };
    }
  } else {
    const mirrorT0 = Date.now();
    await dualWriteDashboardSync(dashboard);
    if (stages) stages.pgMirrorWriteMs = Date.now() - mirrorT0;
  }

  // #3774 critère 2 — le verdict n'est complet qu'APRÈS la relecture du store
  // autoritaire (le dual-write vient d'avoir lieu : la clé est interrogeable).
  // Fusionné AVANT la journalisation, pour que le log et la réponse de l'outil
  // portent le verdict des DEUX surfaces ; sans ce contrôle, un atterrissage
  // fichier nominal masquait une absence côté store — le cas qui a vécu 3 semaines.
  const verifyT0 = Date.now();
  wv = mergeStoreVerification(wv, await verifyWriteVisibleInStore(key, landedIds));
  if (stages) stages.storeVerifyMs = Date.now() - verifyT0;
  if (wv.forkSuspected) logForkSuspicion(key, filePath, wv);
  return wv;
}

/** Caractères qu'un nom de fichier Windows ne peut pas porter (garde de création ci-dessous). */
const UNMATERIALIZABLE_KEY_CHARS = /[<>:"/\\|?*\u0000-\u001f]/u;

/**
 * Crée un dashboard vide avec les valeurs par défaut.
 *
 * #3537 §6.4 — une clé de dashboard naît **implicitement** de la première
 * écriture qui la nomme : rien n'échoue, un espace de noms inédit apparaît, et
 * aucun lecteur n'apprend jamais qu'il existe. C'est ce silence — pas le fork
 * DriveFS — qui a laissé `workspace-CoursIA (1)`, `workspace-` (nom vide),
 * `workspace-jsboi` (tronqué), `workspace-…%3ACoursIA-2` (URL-encodé) et des
 * résidus `.bak` vivre des mois durant au rang de clés de plein droit.
 *
 * Le WARN vit ici, dans la fabrique, et non aux trois sites d'appel (write,
 * append, cross-post) : une quatrième création future est bruyante sans que
 * personne ait à y penser. La fabrique n'est appelée que dans les branches
 * `if (!dashboard)` — elle ne peut donc pas japper sur une clé existante.
 *
 * #3537 §6.3 (borne vide) — création-seule, par construction : cette fabrique
 * n'est appelée que sur les branches `if (!dashboard)` des trois chemins de
 * création (handleWrite, handleAppend, cross-post). Read, delete, read_archive,
 * read_overview et list ne l'appellent jamais — une garde ici ne peut donc pas
 * rendre une clé historique illisible.
 *
 * Invariant volontairement minimal : refuser de CRÉER un espace de noms dont
 * le segment de nom est vide ou whitespace (`workspace-`, `machine-`,
 * `workspace- `). Le schéma accepte `workspace: ""` (z.string().optional(),
 * sans .min(1)) et le `??` du handler ne remplace pas une chaîne vide — la
 * fabrique est la seule porte qui ferme ce chemin (clé `workspace-` recensée
 * dans le store, #3537 §4). Tout le reste passe inchangé : casse (mandat
 * 2026-05-23), suffixes ` (1)` (deux écrivains vivants, #3482 — fusion =
 * §6.2 explicite), `.md`/`.bak`/`%3A` — ces formes restent lisibles à jamais
 * et ne sont JAMAIS rejetées à la dérivation.
 *
 * Seconde borne (po-2023, 01/11) : refuser de CRÉER une clé qu'aucun fichier
 * Windows ne peut porter (`<>:"/\|?*` ou caractère de contrôle). Un paramètre
 * `workspace` corrompu (`vllm"}PMC_JSON_DOWN`) a créé une clé PG-only que ni
 * `delete` ni `merge` ne savent atteindre depuis Windows (EINVAL à l'archive).
 * Même portée création-seule : une clé existante reste lisible.
 *
 * Ordre délibéré garde → WARN : une clé refusée ne jette AUCUN `[NEW-KEY]` —
 * l'erreur de refus est le signal plus fort ; le WARN ne parle que des clés
 * qui passent la garde.
 */
export function createEmptyDashboard(
  type: NonNullable<DashboardArgs['type']>,
  key: string,
  author: Author
): Dashboard {
  const prefix = type === 'workspace' ? 'workspace-' : type === 'machine' ? 'machine-' : null;
  if (prefix !== null && key.startsWith(prefix) && key.slice(prefix.length).trim() === '') {
    throw new Error(
      `Refus de créer un dashboard ${type} à nom vide : clé dérivée '${key}' ` +
      `(machineId='${author.machineId}', workspace='${author.workspace}'). ` +
      `L'appelant a passé workspace/machineId vide — '??' ne remplace pas une chaîne vide (#3537 §6.3).`
    );
  }
  if (UNMATERIALIZABLE_KEY_CHARS.test(key)) {
    throw new Error(
      `Refus de créer un dashboard ${type} à clé non matérialisable en fichier : '${key}' ` +
      `contient un caractère interdit dans un nom de fichier Windows (<>:"/\\|?* ou contrôle). ` +
      `Paramètre workspace/machineId corrompu par l'appelant ?`
    );
  }
  logger.warn(
    `[NEW-KEY] création d'un espace de noms dashboard inédit : '${key}' — aucun lecteur ne le connaît`,
    { key, type, machineId: author.machineId, workspace: author.workspace }
  );
  const now = new Date().toISOString();
  return {
    type,
    key,
    lastModified: now,
    lastModifiedBy: author,
    status: {
      markdown: `# Dashboard ${key}\n\n*Aucun contenu.*\n`
    },
    intercom: {
      messages: [],
      totalMessages: 0
    }
  };
}

/**
 * Détecte les mentions dans un contenu de message
 * Patterns supportés:
 * - @myia-ai-01 (machine)
 * - @myia-po-2025 (machine)
 * - @myia-web1 (machine)
 * - @roo-myia-ai-01 (agent Roo)
 * - @claude-myia-ai-01 (agent Claude)
 * - @jsboige (utilisateur)
 * - @msg:ic-20260413T0830-a1b2 (référence message)
 */
interface ParsedMention {
  type: 'machine' | 'agent' | 'user' | 'message';
  target: string; // machine ID, agent ID, user ID, ou message ID
  pattern: string; // exact pattern matched
}

function parseMentions(content: string): ParsedMention[] {
  const mentions: ParsedMention[] = [];
  let match;

  // Pattern 1: @roo-<machine-id> or @claude-<machine-id> (check this FIRST)
  // Matches: @roo-myia-ai-01, @claude-test-machine, etc.
  const agentPattern = /@(roo|claude)-([a-zA-Z0-9][a-zA-Z0-9\-]*)/g;
  while ((match = agentPattern.exec(content)) !== null) {
    mentions.push({
      type: 'agent',
      target: `${match[1]}-${match[2]}`,
      pattern: match[0]
    });
  }

  // Pattern 2: @msg:id (message references)
  // Matches: @msg:ic-2026-04-13-101530, @msg:issue-1234
  const messagePattern = /@msg:([a-zA-Z0-9][a-zA-Z0-9\-]*)/g;
  while ((match = messagePattern.exec(content)) !== null) {
    mentions.push({
      type: 'message',
      target: match[1],
      pattern: match[0]
    });
  }

  // Pattern 3: @jsboige (known usernames)
  const userPattern = /@(jsboige)/g;
  while ((match = userPattern.exec(content)) !== null) {
    mentions.push({
      type: 'user',
      target: match[1],
      pattern: match[0]
    });
  }

  // Pattern 4: @machine-id (catch-all for any other @mention)
  // Matches: @myia-ai-01, @test-machine, @myia-po-2025, etc.
  // But skips matches already captured above
  const generalPattern = /@([a-zA-Z0-9][a-zA-Z0-9\-]*)/g;
  const capturedPatterns = new Set(mentions.map(m => m.pattern));
  while ((match = generalPattern.exec(content)) !== null) {
    const target = match[1];
    const pattern = match[0];
    // Skip if already captured by agent or message pattern
    if (!capturedPatterns.has(pattern)) {
      mentions.push({
        type: 'machine',
        target,
        pattern
      });
      capturedPatterns.add(pattern);
    }
  }

  // Deduplicate mentions by pattern
  const uniqueMentions = new Map<string, ParsedMention>();
  for (const mention of mentions) {
    if (!uniqueMentions.has(mention.pattern)) {
      uniqueMentions.set(mention.pattern, mention);
    }
  }

  return Array.from(uniqueMentions.values());
}

/**
 * Détermine si un message mentionne la machine/agent courant
 */
function isMentioned(mentions: ParsedMention[], localMachineId: string, localWorkspaceId: string): boolean {
  for (const mention of mentions) {
    switch (mention.type) {
      case 'machine':
        if (mention.target === localMachineId) return true;
        break;
      case 'agent':
        // Check both roo-<machineId> and claude-<machineId>
        if (mention.target === `roo-${localMachineId}` ||
            mention.target === `claude-${localMachineId}`) {
          return true;
        }
        break;
      case 'user':
        // Users mentioned (@jsboige) are always considered "for them"
        // but for read filtering, we skip user mentions (not machine-specific)
        break;
      case 'message':
        // Message references don't trigger "mentioned" status
        break;
    }
  }
  return false;
}

/**
 * Per-condense-pass telemetry bubbled up to the tool result. Populated by
 * `condenseIntercom` via an optional accumulator argument (non-breaking change
 * to preserve the Dashboard return type consumed by legacy paths).
 *
 * Outcomes:
 *   - `condensed`         : LLM succeeded (primary; since #4434 the status leg is
 *                           answered by the cloud tier on the cloud-first route),
 *                           archive written, status updated
 *   - `fallback-cloud`    : #2719 primary (local vLLM) failed but the cloud fallback
 *                           (z.ai glm-4.7-flash) salvaged the condensation — the
 *                           dashboard still got an LLM summary, just not from the
 *                           primary. Distinguishable from `fallback-truncated` (which
 *                           means even the cloud failed → lossy truncation).
 *   - `no-op`             : messages ≤ keepCount, nothing to do
 *   - `llm-failed-dedup`  : LLM failed but a recent CONDENSATION CANCELLED
 *                           already exists within CONDENSATION_ERROR_DEDUP_MS
 *                           → dashboard returned unchanged, no extra error msg
 *   - `llm-failed-injected`: LLM failed, no recent error → new CONDENSATION
 *                            CANCELLED system message appended
 *   - `fallback-truncated`  : #1792 circuit breaker open or LLM failed → simple
 *                            truncation without LLM (keep last N, template summary)
 *   - `skipped-lock-held`   : #2818 another process holds the condense file-lock
 *                            → skipped the redundant LLM pass; this message is
 *                            already persisted (append-first) and will be merged
 *                            into the holder's condensed result by #2328.
 */
export interface CondenseAttemptInfo {
  phase: 'preemptive' | 'reactive' | 'manual' | 'post-append';
  outcome: 'condensed' | 'no-op' | 'llm-failed-dedup' | 'llm-failed-injected' | 'fallback-truncated' | 'fallback-cloud' | 'skipped-lock-held';
  elapsedMs: number;
  archivedMessageCount: number;
  /** #4434: the status leg died, the previous status was kept and the summary used. */
  statusKept?: true;
  /** #4982: the archive FILE was not written; the PG journal holds the batch. */
  archiveFileFailed?: ArchiveFileFailure;
  /** #4434 (critère refs/Ko) : densité d'ancres du statut condensé FINAL —
   * refs par Kio (`#NN` / taille UTF-8). Présent seulement sur les passes qui
   * régénèrent le statut ; `belowFloor: true` = prose-drift (WARN-only,
   * jamais de rejet). */
  statusRefDensity?: {
    refs: number;
    kb: number;
    density: number;
    belowFloor: boolean;
  };
  llm?: {
    summary?: LLMCallStats;
    status?: LLMCallStats;
  };
  /** #5015: résumés rejoués sur les archives `*-fallback.md` de la clé. */
  fallbackReplay?: FallbackReplayOutcome;
}

function newDiagnostic(phase: CondenseAttemptInfo['phase']): CondenseAttemptInfo {
  return { phase, outcome: 'no-op', elapsedMs: 0, archivedMessageCount: 0 };
}

/**
 * Per-phase LLM call telemetry. Populated by `generateLLMSummary` /
 * `generateStatusUpdate` and bubbled up through `condenseIntercom` → the
 * dashboard tool result so operators can distinguish "LLM down" from "LLM
 * returned null content because thinking ate max_tokens" from "prompt too
 * large" without tailing server logs.
 */
export interface LLMCallStats {
  /** Number of attempts made (1..LLM_MAX_RETRIES). */
  attempts: number;
  /** Total wall-clock elapsed including backoffs (ms). */
  elapsedMs: number;
  /** How many attempts returned a null/empty content (thinking overran max_tokens, etc.). */
  nullCount: number;
  /** How many attempts threw (connection, 4xx/5xx, JSON parse). */
  errorCount: number;
  /** Subset of errorCount: attempts that aborted on timeout. */
  timeoutCount: number;
  /** Truncated last error message (first 240 chars). Set when final outcome is
   * error/timeout, or `guard-rejected` (#3962 — reason + lengths of the rejected status). */
  lastError?: string;
  /** Final outcome. `guard-rejected` (#3962) : le garde « jamais pire que l'entrée » a rejeté
   * un statut-artefact d'échec transporté en 200 (vide / `[Error:` / trop court).
   * `skipped-on-change` (#4205) : l'appel n'a PAS eu lieu — les messages archivés ne
   * portaient aucun signal d'état, le statut précédent est conservé tel quel.
   * `cloud-first-failed` (#4434) : jambe statut envoyée au cloud d'abord, le cloud n'a rien
   * rendu ; le primaire n'a pas été appelé.
   * `ok-guard-rejected` (#4434 G7a-3) : le primaire a RÉPONDU mais sa réponse manque des
   * sections imposées ; retries et autre tier épuisés, le digest partiel est accepté
   * STAMPÉ (lastError porte le motif) plutôt que jeté à la troncature — G6a a mesuré ces
   * digests fidèles sur les chiffres/IDs, seules les sections manquaient. */
  finalOutcome: 'ok' | 'null' | 'error' | 'timeout' | 'client-init-failed' | 'circuit-open' | 'ok-with-fallback' | 'guard-rejected' | 'skipped-on-change' | 'budget-exhausted' | 'cloud-first-failed' | 'ok-guard-rejected';
  /** #4434: the status leg went to the cloud tier FIRST and never called the primary.
   * The breaker tracks the primary: such a leg neither fails nor vouches for it. */
  cloudFirst?: boolean;
  // #2719: Cloud fallback fields
  /** Whether the cloud fallback (z.ai / OpenAI) was used for this call. */
  fallbackUsed?: boolean;
  /** Model name used for the fallback attempt (e.g. "glm-5.3-flash"). */
  fallbackModel?: string;
  /** Wall-clock time for the successful fallback attempt (ms). */
  fallbackElapsedMs?: number;
  // #2998: Cloud fallback diagnostic fields — distinguish "fallback unconfigured"
  // (fallbackAttempted absent) from "fallback attempted but rejected" (fallbackAttempted
  // true, fallbackError set) from "fallback succeeded" (fallbackUsed true).
  /** Whether the cloud fallback was attempted but failed (set only when fallbackUsed is not true). */
  fallbackAttempted?: boolean;
  /** Error message from the last failed fallback attempt (truncated). */
  fallbackError?: string;
  // #4434 G2: per-tier token accounting — the leg's ACCUMULATED volume over every
  // response that tier ANSWERED (delivered content, guard-rejected, or null-content:
  // thinking burns the input before the output budget cuts it). Retries that answer
  // 200 are billed, so they ADD — assignment kept only the last attempt and
  // undercounted exactly in the most expensive passes (review 13/11, #3958).
  // Attempts that threw (timeout/5xx) leave the field untouched: no response, no
  // usage. Input and output only; the cache split stays a hub-side measurement
  // (claudish#713). Caveat for the G5 aggregate: a half-reported usage (one field
  // missing) maps to 0 on the missing side, so a summed 0 means "unreported or
  // zero", never proof of a true zero.
  primaryTokens?: LLMTokenUsage;
  /** Same accounting for the cloud tier's answered responses. */
  fallbackTokens?: LLMTokenUsage;
  // #5106 (b): the model the hub ACTUALLY served this leg, read from its failover
  // banner before the banner was stripped from the content. `fallbackModel` names
  // the role that was requested (`claude-sonnet-5-5`); these say who answered.
  // Absent = no banner: the nominal model served the call.
  /** Served model, e.g. `GPT-6.1 Terra (po-2025)`. */
  servedBy?: string;
  /** Served model's provider/route id, e.g. `cx@gpt-6.1-terra`. */
  servedByProvider?: string;
  /** The nominal role that was requested, e.g. `sonnet`. */
  servedByNominal?: string;
  /** Why the hub substituted — its rank in the cascade and stated equivalence. */
  fallbackReason?: string;
}

/**
 * #4434 G2: token usage of one condensation LLM response — input and output only.
 * What the issue needs published is the per-leg volume (summary/status ×
 * primary/fallback); tokens→cost conversion with dated tariffs is G5's table.
 */
export interface LLMTokenUsage {
  input: number;
  output: number;
}

/** Extract LLMTokenUsage from an OpenAI-compat `chat.completions` response `usage`.
 * Structural typing on purpose — no static SDK import, so the test suite's module
 * mocks stay unaffected (see isLLMTimeoutError for the precedent). */
function chatUsageToTokenUsage(
  usage: { prompt_tokens?: number; completion_tokens?: number } | undefined | null,
): LLMTokenUsage | undefined {
  if (!usage || (usage.prompt_tokens === undefined && usage.completion_tokens === undefined)) return undefined;
  return { input: usage.prompt_tokens ?? 0, output: usage.completion_tokens ?? 0 };
}

/** #4434 G2 (review 13/11): fold one ANSWERED response's usage into the leg's
 * running total. Retries that answer 200 with null content are billed all the
 * same — overwriting kept only the last attempt and understated the pass.
 * A 0 on one side stays "unreported or zero" (chatUsageToTokenUsage maps a
 * half-reported usage to 0) — documented for the G5 aggregate. */
function addTokenUsage(prev: LLMTokenUsage | undefined, next: LLMTokenUsage): LLMTokenUsage {
  return { input: (prev?.input ?? 0) + next.input, output: (prev?.output ?? 0) + next.output };
}

/** Extract LLMTokenUsage from an Anthropic Messages response `usage`. */
function anthropicUsageToTokenUsage(
  usage: { input_tokens?: number; output_tokens?: number } | undefined | null,
): LLMTokenUsage | undefined {
  if (!usage || (usage.input_tokens === undefined && usage.output_tokens === undefined)) return undefined;
  return { input: usage.input_tokens ?? 0, output: usage.output_tokens ?? 0 };
}

/**
 * Result wrapper for an LLM generation call.
 */
interface LLMCallResult {
  content: string | null;
  stats: LLMCallStats;
}

function emptyLLMStats(outcome: LLMCallStats['finalOutcome']): LLMCallStats {
  return { attempts: 0, elapsedMs: 0, nullCount: 0, errorCount: 0, timeoutCount: 0, finalOutcome: outcome };
}

function truncateError(msg: string): string {
  return msg.length > 240 ? `${msg.slice(0, 237)}...` : msg;
}

/**
 * Robust error → string. The OpenAI SDK can throw non-`Error` objects on
 * connection-level failures (fetch/socket), which `String()` renders as the
 * useless "[object Object]" — hiding the real cause of a condensation failure.
 * This surfaces .message / .error.message / .status / .code, falling back to
 * JSON so the operator actually sees what failed. See describeLLMError for the
 * fuller treatment used in stats.lastError.
 */
function safeErrorString(error: unknown): string {
  if (error instanceof Error) return error.message || error.toString();
  if (typeof error === 'string') return error;
  const e = error as { message?: string; error?: { message?: string }; status?: number; code?: string };
  const direct = e?.error?.message || e?.message;
  if (direct) {
    const prefix = [typeof e?.status === 'number' ? `HTTP ${e.status}` : null, e?.code ? `code=${e.code}` : null]
      .filter(Boolean).join(' ');
    return prefix ? `${prefix}: ${direct}` : direct;
  }
  try { return JSON.stringify(error) || String(error); } catch { return String(error); }
}

/** Host[:port] of the condensation LLM endpoint — for explicit error context (host only, no secret). */
export function condenseEndpointHost(): string {
  const raw = process.env.OPENAI_BASE_URL || '';
  try { return new URL(raw).host || '(OPENAI_BASE_URL unset)'; }
  catch { return raw || '(OPENAI_BASE_URL unset)'; }
}

/**
 * Detect whether a caught error is a condensation LLM timeout.
 *
 * #3012: The primary condensation path passes `{ timeout: ms }` to the OpenAI SDK
 * (no AbortController). On a hung endpoint the SDK throws `APIConnectionTimeoutError`,
 * which inherits `Error.prototype.name` — i.e. `error.name === "Error"`, NOT
 * `"AbortError"`. The previous guard (`error.name === 'AbortError'`) never fired on
 * the primary path, so the #2267 "do not retry a timeout" guard was dead code: every
 * real timeout was retried 3× (~3 × CONDENSE_LLM_TIMEOUT_MS = ~36 min) before falling
 * back to truncation, instead of failing fast.
 *
 * Detection strategy:
 *   - `error.constructor?.name === 'APIConnectionTimeoutError'` — identifies the
 *     SDK timeout class by its constructor name. This works even when a double
 *     copy of the SDK in `node_modules` defeats `instanceof` (duplicate package
 *     instances have different prototypes). It also avoids a static value import
 *     from `openai`, which would interact with the test suite's module mocks.
 *   - `error.name === 'AbortError'` — kept for the day an `AbortController`/`signal`
 *     is introduced on this path; today nothing produces it here.
 *
 * Measured on `openai@4.104.0`: `new APIConnectionTimeoutError({}).name === "Error"`
 * but `.constructor.name === "APIConnectionTimeoutError"`. The SDK never sets
 * `this.name`, so `Error.prototype.name` ("Error") is inherited — the old check
 * was structurally unable to match.
 *
 * Shared by `generateLLMSummary` and `generateStatusUpdate` so the two twin call
 * sites cannot silently diverge again.
 */
function isLLMTimeoutError(error: unknown): boolean {
  // Primary signal: constructor.name identifies the SDK class even across
  // duplicate module copies (where instanceof fails due to different prototypes).
  const ctorName = (error as { constructor?: { name?: string } })?.constructor?.name;
  if (ctorName === 'APIConnectionTimeoutError') return true;
  // Legacy AbortController signal path (currently unused on the primary, kept
  // so a future `signal` introduction doesn't silently regress the guard).
  if (error instanceof Error && error.name === 'AbortError') return true;
  return false;
}

/**
 * Build an EXPLICIT, human-readable failure string for a failed condensation LLM call.
 *
 * User mandate 2026-06-01: "le condenser doit exploser avec des erreurs explicites le
 * cas échéant, pas nous mettre des timeout dont on ne sait ce qu'il y a derrière."
 * A bare "timeout" tells the operator nothing — this surfaces WHAT failed (HTTP status,
 * provider body, or a socket hang), against WHICH endpoint/model, and after how long.
 */
export function describeLLMError(
  error: unknown,
  opts: { isTimeout: boolean; timeoutMs: number; elapsedMs: number; model: string }
): string {
  const host = condenseEndpointHost();
  const provider = isOpenAICompatVLlm() ? 'vLLM' : 'remote';
  const ctx = `[${provider} ${host} model=${opts.model}]`;
  if (opts.isTimeout) {
    return `TIMEOUT after ${Math.round(opts.elapsedMs / 1000)}s (limit ${Math.round(opts.timeoutMs / 1000)}s): `
      + `no response — socket held open, neither a completion nor an HTTP error. `
      + `Endpoint likely hung (check vLLM/gateway health). ${ctx}`;
  }
  // OpenAI SDK APIError exposes .status (HTTP code) / .code / .error.message
  const e = error as { status?: number; code?: string; message?: string; error?: { message?: string } };
  const httpStatus = typeof e?.status === 'number' ? `HTTP ${e.status}` : '';
  const code = e?.code ? `code=${e.code}` : '';
  const body = e?.error?.message || e?.message || String(error);
  const prefix = [httpStatus, code].filter(Boolean).join(' ');
  return truncateError(`${prefix ? prefix + ': ' : ''}${body} ${ctx}`);
}

/**
 * Génère un résumé LLM des messages intercom (#858)
 *
 * @param messages - Messages à résumer
 * @returns Résumé markdown + stats. content = null si échec (3 retries failed).
 */
async function generateLLMSummary(messages: IntercomMessage[], opts?: { skipPrimary?: boolean; passDeadlineMs?: number }): Promise<LLMCallResult> {
  // #2267 follow-up: was 1800s (#1497). The 1800s ceiling only ever caught a TRUE
  // hang — CONDENSE_LLM_MAX_TOKENS already bounds a runaway under the ~600s gateway.
  // See CONDENSE_LLM_TIMEOUT_MS definition for the full rationale.
  const timeoutMs = CONDENSE_LLM_TIMEOUT_MS;

  // Construire le prompt avec les messages
  const messagesContent = messages.map(msg => {
    const header = `[${msg.timestamp}] ${msg.author.machineId}|${msg.author.workspace}`;
    return `${header}\n${msg.content}`;
  }).join('\n\n---\n\n');

  const systemPrompt = `Tu es un expert en synthèse de communications inter-agents.

CONTEXTE : Ces messages viennent d'être RETIRÉS d'un dashboard de coordination et archivés.
Ce résumé sera le SEUL enregistrement visible de ces messages dans le dashboard.

EXIGENCES :
- ZÉRO perte d'information actionnable (décisions, résultats, blocages résolus)
- ZÉRO perte d'ÉTATS TRANSVERSES (#4434 G7a-1) : tout état DEBOUT qui survit à la fenêtre
  archivée doit figurer dans la section dédiée ci-dessous, même si l'événement qui l'a posé
  est déjà résumé ailleurs — un état perdu (fenêtre UAC attendue, question user ouverte,
  organe dégradé, risque disque vivant) change l'action d'un lecteur au prochain cycle.
- Regrouper par THÈMES, pas par message individuel
- Préserver les métriques chiffrées exactes (scores, taux, nombres)
- Préserver les dates des événements importants
- Pas d'emojis. Pas de prose, que du factuel.
- Le résumé DOIT faire moins de 5 Ko. Être CONCIS mais COMPLET.
- Ne JAMAIS inventer d'informations absentes des messages

INTERDICTION STRICTE — ÉTATS GITHUB NON-SOURCÉS (#3771) :
Tu n'as PAS accès à l'API GitHub. Tu ne peux donc PAS affirmer qu'une PR ou une issue est
dans un état terminal (MERGÉ, FERMÉ/CLOSED, « Merge validé », « CLEAN », etc.) à moins
qu'un message source ne le dise EXPLICITEMENT (verbatim ou paraphrase traçable).
- Si un message dit « [DONE] PR #1234 mergée », tu peux écrire « PR #1234 mergée ».
- Si AUCUN message ne mentionne l'état de la PR #1234, tu dois écrire « PR #1234 (état non
  vérifié dans ce résumé) » ou omettre l'état.
- N'infère JAMAIS un merge à partir d'indices lexicaux (discussion d'un AUTRE merge,
  mention « doublon », « pas de nouvelle PR »).
- Cette consigne prime sur la concision : un état non vérifié est PRÉFÉRABLE à un état faux.

FORMAT :
## Résumé des ${messages.length} messages archivés

### Thèmes principaux
- [thème] : synthèse factuelle

### Actions et résultats
- [DONE/BLOCKED/EN COURS] description avec dates

### Décisions et métriques
- Décisions prises, valeurs chiffrées, résultats mesurés

### États transverses
- [état debout, avec propriétaire et date] — une ligne par état :
  fenêtre UAC attendue / contrainte user planifiée · question user ouverte (registre) ·
  organe dégradé ou incomplet (exit 1) · risque vivant (disque, budget, échéance) ·
  pause datée ou claim actif · handoff en attente · capacité bloquée (DENY) ·
  changement de config vivant (seuils, timeouts)
- Si aucun état de ces classes n'est présent dans les messages : « - aucun »`;

  const userPrompt = `${messages.length} messages retirés du dashboard à synthétiser :\n\n${messagesContent}\n\nRésume ces messages archivés. Ce résumé sera la seule trace visible dans le dashboard.`;

  logger.info('Calling LLM for intercom summary', { messageCount: messages.length });

  const callStart = Date.now();
  const stats: LLMCallStats = emptyLLMStats('null');

  // The summary leg's cloud chain checks the imposed format, as the status leg checks
  // retention (#3962 grain h): a summary missing a section is a per-model failure, so the
  // next model is tried instead of a cut summary becoming the archive's only trace.
  const summaryFallbackOpts = {
    maxTokens: CONDENSE_LLM_MAX_TOKENS,
    temperature: 0.3,
    passDeadlineMs: opts?.passDeadlineMs,
    validate: validateSummaryCompleteness,
  };

  // #2719 (22/09): the primary's circuit breaker is OPEN — skip the primary, but the
  // cloud tier is an independent provider: try it before resigning to truncation.
  if (opts?.skipPrimary) {
    stats.finalOutcome = 'circuit-open';
    const fb = await tryCloudCondenseFallback(systemPrompt, userPrompt, summaryFallbackOpts, stats, callStart);
    return fb ?? circuitOpenFailure(stats, callStart);
  }

  // #4434 (17/11, verdict c.6940185160 §4): the summary leg goes to the cloud
  // tier FIRST when one is configured — glm-4.7 on the hub measured 5/5
  // format-ok (17-25 s) against the local primary's 5/5 (20-37 s) on the same
  // events, and it answers in its own slice instead of holding a vLLM slot.
  // DIFFERENCE from the status leg: a cloud-first failure here falls through
  // to the primary — the local primary is the fallback (10/38 primary summary
  // successes 02-04/11, 5/5 in the 17/11 replay), so a leg that can be served
  // locally is. With no cloud tier configured, the primary is tried as before.
  // Lever: CONDENSE_SUMMARY_CLOUD_FIRST=0.
  if (summaryCloudFirstEnabled()) {
    const first = await tryCloudCondenseFallback(systemPrompt, userPrompt, summaryFallbackOpts, stats, callStart);
    if (first) {
      first.stats.cloudFirst = true;
      return first;
    }
    if (stats.fallbackAttempted) {
      // The cloud tier exists and did not deliver: hand the leg to the local
      // primary (the verdict's "swift local en repli") instead of taking the
      // floor as the status leg does. stats keeps fallbackAttempted/fallbackError
      // (and any answered-but-rejected tokens) for the diagnostic.
      logger.warn('Cloud-first summary leg failed — falling through to the local primary (#4434)', {
        fallbackError: stats.fallbackError ?? 'no detail',
      });
    }
    // Fall through to the primary (no cloud tier configured, or failed attempt).
  }

  let openai: OpenAI;
  try {
    openai = getChatOpenAIClient();
  } catch (error) {
    const errStr = safeErrorString(error);
    logger.error('LLM client init failed for summary', { error: errStr });
    // #2719: primary chat client can't init (missing/bad OPENAI_API_KEY) — the
    // cloud fallback has its OWN key (FALLBACK_API_KEY), so it may still succeed.
    // Try it before resigning to lossy truncation. Previously this returned null
    // immediately → guaranteed truncation even when the fallback was fully armed.
    stats.finalOutcome = 'client-init-failed';
    stats.lastError = truncateError(errStr);
    stats.elapsedMs = Date.now() - callStart;
    const fb = await tryCloudCondenseFallback(systemPrompt, userPrompt, summaryFallbackOpts, stats, callStart);
    return fb ?? { content: null, stats };
  }
  const modelId = getLLMModelId();

  // Retry with exponential backoff (error/empty only — size handled post-hoc)
  for (let attempt = 1; attempt <= LLM_MAX_RETRIES; attempt++) {
    // #3962 piste 2: deadline-aware per-attempt clamp — the primary may only spend
    // what the pass has left MINUS the cloud reserve. null = refuse to start (the
    // cloud leg then runs on the reserved budget instead of inheriting nothing).
    const attemptTimeoutMs = computePrimaryAttemptTimeoutMs(timeoutMs, opts?.passDeadlineMs, Buffer.byteLength(systemPrompt + userPrompt, 'utf8'));
    if (attemptTimeoutMs === null) {
      stats.finalOutcome = 'budget-exhausted';
      stats.elapsedMs = Date.now() - callStart;
      stats.lastError = 'budget-exhausted (condensation pass deadline; cloud reserve held back)';
      logger.warn('Primary summary attempt refused — pass deadline reached the cloud reserve (#3962)', {
        attempt, remainingMs: opts?.passDeadlineMs !== undefined ? opts.passDeadlineMs - Date.now() : undefined,
      });
      const fbBudget = await tryCloudCondenseFallback(systemPrompt, userPrompt, summaryFallbackOpts, stats, callStart);
      return fbBudget ?? { content: null, stats };
    }
    stats.attempts = attempt;
    const startTime = Date.now();
    try {
      const thinkingCtrl = buildThinkingControl(isOpenAICompatVLlm());
      const response = await openai.chat.completions.create({
        model: modelId,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: thinkingCtrl.promptPrefix + userPrompt }
        ],
        // See CONDENSE_LLM_MAX_TOKENS: bounded so a runaway thinking loop returns
        // before the ~600s reverse-proxy gateway timeout (502) — lets condensation
        // actually complete instead of dying mid-thinking and falling to truncation.
        max_tokens: CONDENSE_LLM_MAX_TOKENS,
        temperature: 0.3,
        // Disable Qwen3.6 thinking mode (user mandate 2026-05-26): thinking-loop
        // runaway repetition causes null content (finish_reason=length) and chains
        // of retries that hang the dashboard append. Non-thinking trades nuance for
        // reliability — "moindre mal" while the cluster is in crisis.
        ...(thinkingCtrl.chatTemplateKwargs ? { chat_template_kwargs: thinkingCtrl.chatTemplateKwargs } : {})
      }, {
        timeout: attemptTimeoutMs
      });

      const summary = response.choices[0]?.message?.content;
      // #4434 G2: stamp the primary's tokens on every ANSWERED response — a
      // null-content attempt (thinking overran max_tokens) still spends the input.
      // ACCUMULATED per leg (review 13/11): billed retries add, not overwrite.
      const usage = chatUsageToTokenUsage(response.usage);
      if (usage) stats.primaryTokens = addTokenUsage(stats.primaryTokens, usage);
      if (!summary) {
        stats.nullCount += 1;
        logger.warn('LLM returned empty summary', { attempt, finishReason: response.choices[0]?.finish_reason, usage: usage ?? 'unreported' });
        if (attempt < LLM_MAX_RETRIES) {
          const backoff = llmInitialBackoffMs() * Math.pow(2, attempt - 1);
          logger.info(`Retrying summary in ${backoff}ms...`, { attempt, backoff });
          await new Promise(resolve => setTimeout(resolve, backoff));
          continue;
        }
        stats.finalOutcome = 'null';
        stats.elapsedMs = Date.now() - callStart;
        stats.lastError = `LLM returned null content ${stats.nullCount}× (finish_reason likely "length" — thinking consumed max_tokens=${CONDENSE_LLM_MAX_TOKENS})`;
        // #2719: primary exhausted with null content (likely thinking-loop) → cloud fallback
        const fbNull = await tryCloudCondenseFallback(systemPrompt, userPrompt, summaryFallbackOpts, stats, callStart);
        if (fbNull) return fbNull;
        return { content: null, stats };
      }

      // #4434 G7a-3 (hole 1, fold c.7066988306): the primary is the LAST LLM tier before
      // truncation, and before this guard it accepted ANY non-empty answer — exactly how
      // a section-less summary becomes the archive's only trace when the cloud-first
      // chain was fully rejected (or on a seat with no cloud tier). Same validator as
      // the cloud chain; different teeth: there is no next model here, so a rejected
      // answer retries the primary, then hands the leg to the cloud tier if it has not
      // run yet, and only then — rather than discarding a working digest to truncation —
      // is the partial answer accepted STAMPED ('ok-guard-rejected'): G6a measured these
      // digests faithful on numbers/ids, missing only the standing states, and truncation
      // loses more. The stamp keeps the incompleteness visible and auditable.
      const guardReason = validateSummaryCompleteness(summary);
      if (guardReason) {
        logger.warn('#4434 primary summary rejected by the completeness guard', { attempt, guardReason });
        if (attempt < LLM_MAX_RETRIES) {
          const backoff = llmInitialBackoffMs() * Math.pow(2, attempt - 1);
          logger.info(`Retrying summary in ${backoff}ms...`, { attempt, backoff, reason: 'guard-rejected' });
          await new Promise(resolve => setTimeout(resolve, backoff));
          continue;
        }
        // Retries exhausted. Primary-first route: the cloud tier has not run yet
        // (fallbackAttempted unset) — hand it the leg, its chain is guarded per-model.
        // Cloud-first route: the chain already ran and was fully rejected — re-running
        // it would re-burn the whole chain budget for a verdict we already have.
        if (!stats.fallbackAttempted) {
          const fbGuard = await tryCloudCondenseFallback(systemPrompt, userPrompt, summaryFallbackOpts, stats, callStart);
          if (fbGuard) return fbGuard;
        }
        stats.finalOutcome = 'ok-guard-rejected';
        stats.elapsedMs = Date.now() - callStart;
        stats.lastError = truncateError(`${guardReason} — primary digest accepted as last resort before truncation (#4434 G7a-3)`);
        return { content: summary, stats };
      }

      const sizeBytes = Buffer.byteLength(summary, 'utf8');
      const elapsed = Date.now() - startTime;
      logger.info('LLM summary generated', { attempt, elapsed: `${elapsed}ms`, summaryLength: summary.length, sizeKB: `${(sizeBytes / 1024).toFixed(1)}KB`, usage: usage ?? 'unreported' });
      stats.finalOutcome = 'ok';
      stats.elapsedMs = Date.now() - callStart;
      return { content: summary, stats };

    } catch (error: unknown) {
      const elapsed = Date.now() - startTime;
      const errStr = safeErrorString(error);
      stats.errorCount += 1;
      // #3012: use class-identity detection — see isLLMTimeoutError. The previous
      // `error.name === 'AbortError'` test never fired here because the SDK throws
      // APIConnectionTimeoutError (whose `.name` inherits "Error").
      const isTimeout = isLLMTimeoutError(error);
      if (isTimeout) {
        stats.timeoutCount += 1;
        logger.warn('LLM summary timeout', { attempt, timeout: attemptTimeoutMs, elapsed: `${elapsed}ms` });
      } else {
        logger.error('LLM summary error', { attempt, elapsed: `${elapsed}ms`, error: errStr });
      }
      // #2267 follow-up: do NOT retry a timeout. A hung endpoint won't recover in a
      // 2-8s backoff — retrying just burns another full CONDENSE_LLM_TIMEOUT_MS. Fail
      // fast to the truncation fallback. (502/empty errors still retry below.)
      // #1130: also fail fast on non-retryable errors (401/403 auth): reuses the
      // fallback's classifier so a dead primary fails over to the cloud fallback on
      // attempt 1 instead of burning LLM_MAX_RETRIES on a call that can't heal.
      if (!isTimeout && isRetryableFallbackError(error) && attempt < LLM_MAX_RETRIES) {
        const backoff = llmInitialBackoffMs() * Math.pow(2, attempt - 1);
        logger.info(`Retrying summary in ${backoff}ms...`, { attempt, backoff });
        await new Promise(resolve => setTimeout(resolve, backoff));
        continue;
      }
      stats.finalOutcome = isTimeout ? 'timeout' : 'error';
      stats.elapsedMs = Date.now() - callStart;
      stats.lastError = describeLLMError(error, { isTimeout, timeoutMs: attemptTimeoutMs, elapsedMs: stats.elapsedMs, model: modelId });
      // #2719: primary endpoint failed (down/timeout) → cloud fallback before giving up
      const fbErr = await tryCloudCondenseFallback(systemPrompt, userPrompt, summaryFallbackOpts, stats, callStart);
      if (fbErr) return fbErr;
      return { content: null, stats };
    }
  }

  stats.finalOutcome = 'null';
  stats.elapsedMs = Date.now() - callStart;
  return { content: null, stats };
}

/**
 * #4434: whether the status leg goes to the cloud tier before the primary.
 * Default on. `CONDENSE_STATUS_CLOUD_FIRST=0` (any numeric spelling of zero)
 * restores primary-first. Read per call, like CONDENSE_BLOCKERS_MAX_SHARE_PCT.
 */
export function statusCloudFirstEnabled(): boolean {
  const raw = process.env.CONDENSE_STATUS_CLOUD_FIRST;
  return !(raw !== undefined && raw.trim() !== '' && Number(raw) === 0);
}

/**
 * #4434 (17/11, verdict c.6940185160 §4): whether the SUMMARY leg goes to the
 * cloud tier before the primary. Default on. `CONDENSE_SUMMARY_CLOUD_FIRST=0`
 * (any numeric spelling of zero) restores primary-first. Unlike the status
 * leg, a cloud-first failure here FALLS THROUGH to the primary — the local
 * primary is the fallback (glm-4.7 hub first, swift local en repli).
 */
export function summaryCloudFirstEnabled(): boolean {
  const raw = process.env.CONDENSE_SUMMARY_CLOUD_FIRST;
  return !(raw !== undefined && raw.trim() !== '' && Number(raw) === 0);
}

/**
 * #4434: the outcome label shown in notices and in the append suffix. A status
 * the cloud answered on the cloud-first route keeps `finalOutcome:
 * 'ok-with-fallback'` in the stats, but it is a route, not a rescue: printing
 * "ok-with-fallback (0 attempts)" would read as "the primary failed".
 */
export function legOutcomeLabel(st: LLMCallStats): string {
  return st.cloudFirst === true && st.finalOutcome === 'ok-with-fallback' ? 'ok-cloud-first' : st.finalOutcome;
}

/**
 * Génère une mise à jour du statut dashboard à partir de la version précédente
 * et des messages condensés (#858 Phase 2)
 *
 * @param previousStatus - Contenu markdown du statut précédent
 * @param archivedMessages - Messages qui vont être archivés
 * @returns Nouveau statut markdown ou null si échec (fallback = statut inchangé)
 */
async function generateStatusUpdate(
  previousStatus: string,
  allMessages: IntercomMessage[],
  archivedCount: number,
  dashboardKey: string,
  opts?: { skipPrimary?: boolean; passDeadlineMs?: number }
): Promise<LLMCallResult> {
  // #2267 follow-up: was 1800s (#1497) — see generateLLMSummary / CONDENSE_LLM_TIMEOUT_MS.
  const timeoutMs = CONDENSE_LLM_TIMEOUT_MS;

  // Format messages with archive/keep annotations
  const messagesContent = allMessages.map((msg, index) => {
    const annotation = index < archivedCount ? '[SERA ARCHIVÉ]' : '[CONSERVÉ]';
    const header = `${annotation} [${msg.timestamp}] ${msg.author.machineId}|${msg.author.workspace}`;
    return `${header}\n${msg.content}`;
  }).join('\n\n---\n\n');

  // Extract lastDate from the last message timestamp
  const lastDate = allMessages.length > 0 ? allMessages[allMessages.length - 1].timestamp : new Date().toISOString();

  const systemPrompt = `Tu es un expert en synthèse de dashboards de coordination multi-agents.

CONTEXTE : Le dashboard contient un STATUT et des MESSAGES INTERCOM, qui jouent des rôles distincts :
- Les **MESSAGES** sont l'activité courte du moment (rapports de cycle, claims, livrables individuels) — ils sont périodiquement archivés.
- Le **STATUT est la MÉMOIRE LONG-TERME du projet** sur plusieurs semaines/mois. Il porte les décisions actées, les blocages structurels qui durent, les configurations en vigueur, les seuils de référence, les patterns/anti-patterns appris, les jalons d'architecture. Ce n'est PAS un résumé des messages récents.

Les messages les plus anciens vont être archivés. Ta mission : faire ÉVOLUER le statut en HÉRITANT de l'ancien et en y intégrant ce qui a valeur durable dans les messages [SERA ARCHIVÉ]. Tu ne réécris PAS depuis zéro.

La taille du statut est bornée par le BUDGET PAR SECTION ci-dessous : condense À L'INTÉRIEUR d'une section plutôt que de la couper — une section complète et dense vaut mieux qu'une section tronquée. Le fine détail des cycles reste dans les messages (eux-mêmes condensés en cascade).

RÈGLE ABSOLUE — LAST-KNOWN-STATE WINS (#1502) :
Pour CHAQUE sujet (machine, service, tâche), SEUL le dernier état connu doit apparaître.
- Si un message récent dit "vLLM UP" et l'ancien statut dit "vLLM DOWN" → écrire "vLLM UP" UNIQUEMENT.
- Si un message récent dit "[DONE] tâche X" → la tâche X est TERMINÉE, pas "en cours".
- SUPPRIMER explicitement tout fait contredit par une source plus récente. Ne PAS garder les deux versions.

PRINCIPE INVERSE — SILENCE ≠ OBSOLESCENCE :
Si un fait de l'ancien statut N'EST PAS contredit par les messages récents (juste pas mentionné), il RESTE DANS LE STATUT. Une décision architecturale, un seuil de configuration, un pattern appris, une métrique de référence ne disparaissent pas parce qu'aucun cycle récent n'en parle. Seule une contradiction explicite ou une expiration documentée (ex: "X retiré au profit de Y") justifie une suppression.

EXIGENCES :
1. HÉRITAGE : partir de l'ancien statut, l'enrichir, NE PAS réécrire depuis zéro
2. ZÉRO perte d'information stratégique multi-cycles (décisions architecturales, blocages structurels, métriques de référence, patterns appris, configurations en vigueur)
3. CONTRADICTIONS : messages récents ont TOUJOURS RAISON — SUPPRIMER les faits obsolètes de l'ancien statut
4. [DONE] dans messages récents → TERMINÉ dans statut (JAMAIS "en cours")
5. Métriques chiffrées EXACTES préservées
6. INTÉGRER les infos durables des messages [SERA ARCHIVÉ] sinon perdues (le détail tactique disparaît, le savoir stratégique reste)
7. DATES : timestamps messages récents > dates ancien statut pour les faits mis à jour ; dates d'origine préservées pour les décisions historiques
8. Pas d'emojis. Factuel et structuré.
9. INTERDICTION D'EXTRAPOLER : ne rien afficher qui ne soit pas EXPLICITEMENT dans les sources (ancien statut + messages)

STRUCTURE :
## [${dashboardKey}] — État au ${lastDate}

### Résumé
[2-3 phrases INTERPRÉTATIVES : état global, tendance — clairement séparé des faits ci-dessous]

### État des systèmes
[FACTUEL uniquement : par entité (machine/service), dernier état connu avec date source]
Format : "- **entité** : état (source: [date])"

### Décisions actées
[Choix d'architecture/process qui restent valides — préserver à travers les cycles tant que non contredits ; inclure la date d'origine et le contexte]

### Blocages structurels
[Problèmes qui durent au-delà d'un cycle — distinguer des frictions ponctuelles]

### Livrables récents
[Réalisations avec dates — synthétiser par thème, pas par PR/commit individuel]

### En cours
[Tâches actives avec responsable — uniquement celles sans [DONE] récent]

### Métriques de référence
[Seuils, chiffres clés, configurations en vigueur — préservés à travers les cycles tant que non révisés]

### Patterns appris
[Anti-patterns identifiés, conventions établies, leçons consolidées — mémoire durable du projet]

BUDGET PAR SECTION (#4434) — LIMITE STRICTE : la sortie doit tenir dans ~600 mots (~4 200 caractères) hors « Blocages structurels », qui porte son propre plafond dans la liste ci-dessous :
${statusBudgetPromptLines().join('\n')}
Règles du budget :
- Avant d'écrire, ESTIME le total prévu ; s'il dépasse le budget, condense davantage AVANT de commencer — un dépassement en cours de rédaction ne se rattrape pas.
- Les 8 sections apparaissent TOUJOURS, dans cet ordre, CHACUNE COMPLÈTE — jamais une section omise, jamais une section coupée en cours de rédaction.
- Pour tenir un budget : condense DANS la section (fusionner les entrées, garder le dernier état, chasser le détail tactique) — jamais supprimer la section ni son titre.
- Blocages structurels : RECOPIE une ligne par blocage actif du statut précédent (même sujet, même date de vérification, format « … [vérifié JJ/MM HH:MMZ] »), détail condensé à ≤ 25 mots par ligne ; une ligne ne se rogne JAMAIS (sujet et date intacts). Au-delà du plafond de mots, garde en tête les blocages les plus récemment vérifiés — la passe déterministe déplace l'excédent (les plus anciennement vérifiés d'abord), verbatim, vers l'archive #4434. Une ligne de blocage ne disparaît jamais silencieusement : elle ne sort que vers cette archive, ou sur réfutation/clôture — et dans ce cas elle RESTE, marquée « REFUTE <date> » (réfutation citée) ou « RÉSOLU <date> »
- En cas de tension : « Patterns appris » et « Métriques de référence » ne sont JAMAIS sacrifiées — rogne « Résumé » et « Livrables récents » d'abord.

INTERDIT :
- Réécrire le statut comme si l'ancien n'existait pas (HÉRITER ET ENRICHIR)
- Garder un fait contredit par un message plus récent (ex: "X DOWN" si un message dit "X UP")
- Retirer une décision architecturale, un seuil de configuration, une métrique de référence ou un pattern appris parce qu'aucun message récent n'en parle (silence ≠ obsolescence)
- Garder des tâches achevées sans valeur de référence (l'achevé non-instructif disparaît, l'architecture décidée reste)
- Lister chaque commit/PR individuellement
- Inventer des informations absentes des sources
- Inférer un état à partir d'informations partielles (extrapolation)

INTERDICTION STRICTE — ÉTATS GITHUB NON-SOURCÉS (#3771) :
Tu n'as PAS accès à l'API GitHub. Tu ne peux donc PAS affirmer qu'une PR ou une issue est
dans un état terminal (MERGÉ, FERMÉ/CLOSED, « Merge validé », « CLEAN », etc.) dans la
section « Livrables récents » ou ailleurs, à moins que :
1. Un message [SERA ARCHIVÉ] / [CONSERVÉ] ne le dise EXPLICITEMENT (verbatim ou paraphrase traçable), OU
2. L'ancien statut ne l'ait déjà acté.
- Datapoints mesurés : la condensation a halluciné « #17167 : MERGÉ » alors que la PR était
  OPEN (merged=false), et a même auto-contredit le statut dans la même régénération.
- N'infère JAMAIS un merge à partir d'indices lexicaux (discussion d'un AUTRE merge,
  mention « doublon », « pas de nouvelle PR », silence sur une PR).
- Si l'état est incertain, écris « #17167 (état non vérifié dans cette condensation) » ou
  omet le qualificatif d'état. Un état non vérifié est PRÉFÉRABLE à un état faux.
- Cette consigne prime sur la concision : ne JAMAIS écrire MERGÉ/CLOSED pour un PR/issue
  sans source verbatim. La section « Livrables récents » est particulièrement sensible :
  une PR listée là sera lue comme « la condensation me confirme qu'elle est mergée » —
  d'où le garde post-synthèse qui strippe toute ligne non sourcée. Tu n'as qu'à NE PAS
  en générer pour éviter le strip.`;

  const userPrompt = `**Statut précédent :**
${previousStatus}

**${allMessages.length} messages intercom (dont ${archivedCount} seront archivés, ${allMessages.length - archivedCount} conservés) :**
${messagesContent}

Mets à jour le statut en intégrant les informations des messages [SERA ARCHIVÉ]. Date de référence : ${lastDate}.`;

  logger.info('Calling LLM for status update', {
    previousStatusLength: previousStatus.length,
    messageCount: allMessages.length,
    archivedCount
  });

  const callStart = Date.now();
  const stats: LLMCallStats = emptyLLMStats('null');

  // #3962 grain (h): the status guard runs INSIDE the cloud chain (cloudCondenseWithRetry)
  // — a guard-rejected cloud content is a per-model failure that moves to the next model,
  // not a pass-level truncation. The summary leg passes no validator: its content has no
  // retention doctrine to protect.
  const statusGuardValidator = (content: string): string | null => {
    const verdict = isModelFailureStatus(content, previousStatus);
    return verdict.failed ? verdict.reason : null;
  };
  const cloudFallbackOpts = {
    maxTokens: CONDENSE_LLM_MAX_TOKENS,
    temperature: 0.3,
    passDeadlineMs: opts?.passDeadlineMs,
    validate: statusGuardValidator,
  };

  // #2719 (22/09): the primary's circuit breaker is OPEN — skip the primary, but the
  // cloud tier is an independent provider: try it before resigning to truncation.
  if (opts?.skipPrimary) {
    stats.finalOutcome = 'circuit-open';
    const fb = await tryCloudCondenseFallback(systemPrompt, userPrompt, cloudFallbackOpts, stats, callStart);
    return fb ?? circuitOpenFailure(stats, callStart);
  }

  // #4434 (04/11): the status leg goes to the cloud tier FIRST when one is configured.
  // Measured on ai-01, 02-04/11: 52 primary status calls, 0 succeeded (38 timed out
  // at the ~90 s slice the pass deadline leaves it). A 4-6 K-token status cannot
  // decode inside that slice, so each attempt paid 90 s and held a vLLM slot the hub
  // sessions need, and then the cloud carried the pass anyway. The summary leg keeps
  // the primary (10 of 38 succeeded there). With no cloud tier configured, the primary
  // is tried as before. Lever: CONDENSE_STATUS_CLOUD_FIRST=0.
  if (statusCloudFirstEnabled()) {
    const first = await tryCloudCondenseFallback(systemPrompt, userPrompt, cloudFallbackOpts, stats, callStart);
    if (first) {
      first.stats.cloudFirst = true;
      return first;
    }
    if (stats.fallbackAttempted) {
      // The cloud tier exists and did not deliver. The primary is not tried: on this
      // leg it has not succeeded once in the measured window, and the pass budget the
      // cloud just spent is gone. The floor takes the pass, as it did before.
      stats.cloudFirst = true;
      stats.finalOutcome = 'cloud-first-failed';
      stats.elapsedMs = Date.now() - callStart;
      stats.lastError = `cloud-first status leg failed; primary not tried (#4434): ${stats.fallbackError ?? 'no detail'}`;
      return { content: null, stats };
    }
    // No cloud tier on this seat: fall through to the primary.
  }

  let openai: OpenAI;
  try {
    openai = getChatOpenAIClient();
  } catch (error) {
    const errStr = safeErrorString(error);
    logger.error('LLM client init failed for status update', { error: errStr });
    // #2719: primary chat client can't init (missing/bad OPENAI_API_KEY) — the
    // cloud fallback has its OWN key (FALLBACK_API_KEY), so it may still succeed.
    // Try it before resigning to lossy truncation.
    stats.finalOutcome = 'client-init-failed';
    stats.lastError = truncateError(errStr);
    stats.elapsedMs = Date.now() - callStart;
    const fb = await tryCloudCondenseFallback(systemPrompt, userPrompt, cloudFallbackOpts, stats, callStart);
    return fb ?? { content: null, stats };
  }
  const modelId = getLLMModelId();

  // Retry with exponential backoff
  for (let attempt = 1; attempt <= LLM_MAX_RETRIES; attempt++) {
    // #3962 piste 2: deadline-aware per-attempt clamp, cloud reserve held back.
    const attemptTimeoutMs = computePrimaryAttemptTimeoutMs(timeoutMs, opts?.passDeadlineMs, Buffer.byteLength(systemPrompt + userPrompt, 'utf8'));
    if (attemptTimeoutMs === null) {
      stats.finalOutcome = 'budget-exhausted';
      stats.elapsedMs = Date.now() - callStart;
      stats.lastError = 'budget-exhausted (condensation pass deadline; cloud reserve held back)';
      logger.warn('Primary status attempt refused — pass deadline reached the cloud reserve (#3962)', {
        attempt, remainingMs: opts?.passDeadlineMs !== undefined ? opts.passDeadlineMs - Date.now() : undefined,
      });
      const fbBudget = await tryCloudCondenseFallback(systemPrompt, userPrompt, cloudFallbackOpts, stats, callStart);
      return fbBudget ?? { content: null, stats };
    }
    stats.attempts = attempt;
    const startTime = Date.now();
    try {
      const thinkingCtrl = buildThinkingControl(isOpenAICompatVLlm());
      const response = await openai.chat.completions.create({
        model: modelId,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: thinkingCtrl.promptPrefix + userPrompt }
        ],
        // Bounded under the ~600s gateway timeout (see CONDENSE_LLM_MAX_TOKENS).
        max_tokens: CONDENSE_LLM_MAX_TOKENS,
        temperature: 0.3,
        // Disable Qwen3.6 thinking mode (user mandate 2026-05-26).
        ...(thinkingCtrl.chatTemplateKwargs ? { chat_template_kwargs: thinkingCtrl.chatTemplateKwargs } : {})
      }, {
        timeout: attemptTimeoutMs
      });

      const newStatus = response.choices[0]?.message?.content;
      // #4434 G2: same accounting as the summary leg — every answered response,
      // ACCUMULATED (review 13/11): billed retries add, not overwrite.
      const usage = chatUsageToTokenUsage(response.usage);
      if (usage) stats.primaryTokens = addTokenUsage(stats.primaryTokens, usage);
      if (!newStatus) {
        stats.nullCount += 1;
        logger.warn('LLM returned empty status update', { attempt, finishReason: response.choices[0]?.finish_reason, usage: usage ?? 'unreported' });
        if (attempt < LLM_MAX_RETRIES) {
          const backoff = llmInitialBackoffMs() * Math.pow(2, attempt - 1);
          logger.info(`Retrying status update in ${backoff}ms...`, { attempt, backoff });
          await new Promise(resolve => setTimeout(resolve, backoff));
          continue;
        }
        stats.finalOutcome = 'null';
        stats.elapsedMs = Date.now() - callStart;
        stats.lastError = `LLM returned null content ${stats.nullCount}× (finish_reason likely "length" — thinking consumed max_tokens=${CONDENSE_LLM_MAX_TOKENS})`;
        // #2719: primary exhausted with null content (likely thinking-loop) → cloud fallback
        const fbNull = await tryCloudCondenseFallback(systemPrompt, userPrompt, cloudFallbackOpts, stats, callStart);
        if (fbNull) return fbNull;
        return { content: null, stats };
      }

      const sizeBytes = Buffer.byteLength(newStatus, 'utf8');
      const elapsed = Date.now() - startTime;
      logger.info('LLM status update generated', { attempt, elapsed: `${elapsed}ms`, newStatusLength: newStatus.length, sizeKB: `${(sizeBytes / 1024).toFixed(1)}KB`, usage: usage ?? 'unreported' });
      stats.finalOutcome = 'ok';
      stats.elapsedMs = Date.now() - callStart;
      return { content: newStatus, stats };

    } catch (error: unknown) {
      const elapsed = Date.now() - startTime;
      const errStr = safeErrorString(error);
      stats.errorCount += 1;
      // #3012: use class-identity detection — see isLLMTimeoutError.
      const isTimeout = isLLMTimeoutError(error);
      if (isTimeout) {
        stats.timeoutCount += 1;
        logger.warn('LLM status update timeout', { attempt, timeout: attemptTimeoutMs, elapsed: `${elapsed}ms` });
      } else {
        logger.error('LLM status update error', { attempt, elapsed: `${elapsed}ms`, error: errStr });
      }
      // #2267 follow-up: do NOT retry a timeout (see generateLLMSummary catch).
      // #1130: also fail fast on non-retryable errors (401/403 auth) — see generateLLMSummary.
      if (!isTimeout && isRetryableFallbackError(error) && attempt < LLM_MAX_RETRIES) {
        const backoff = llmInitialBackoffMs() * Math.pow(2, attempt - 1);
        logger.info(`Retrying status update in ${backoff}ms...`, { attempt, backoff });
        await new Promise(resolve => setTimeout(resolve, backoff));
        continue;
      }
      stats.finalOutcome = isTimeout ? 'timeout' : 'error';
      stats.elapsedMs = Date.now() - callStart;
      stats.lastError = describeLLMError(error, { isTimeout, timeoutMs: attemptTimeoutMs, elapsedMs: stats.elapsedMs, model: modelId });
      // #2719: primary endpoint failed (down/timeout) → cloud fallback before giving up
      const fbErr = await tryCloudCondenseFallback(systemPrompt, userPrompt, cloudFallbackOpts, stats, callStart);
      if (fbErr) return fbErr;
      return { content: null, stats };
    }
  }

  stats.finalOutcome = 'null';
  stats.elapsedMs = Date.now() - callStart;
  return { content: null, stats };
}

/**
 * Auto-condense a text (status or summary) if it exceeds maxSizeBytes.
 * Uses a dedicated LLM call asking to compress the text while preserving all info.
 * Returns the condensed text, or the original if condensation fails.
 *
 * #4434 G7a-3 (hole 1, fold c.7066988306): `requiredSections` (summary leg) gives the
 * shrink pass the section contract the generating legs already enforce. A condensation
 * that returns under the cap but DROPS an imposed section silently undoes the very
 * states-preservation G7a-1 won at generation — the section was in the input, the
 * shrink amputated it, and the truncated-but-compliant-looking result became the
 * dashboard's only trace. Enforcement applies only when the INPUT carries all the
 * required sections (garbage in is not the re-condenser's to fix — the generating
 * leg's guard already stamped that): a section-dropping candidate is rejected like
 * an artifact, never becomes `bestCandidate`, and the deterministic floor keeps its
 * omission marker.
 */
export async function condenseTextIfTooLarge(
  text: string,
  maxSizeBytes: number,
  label: string,
  passDeadlineMs?: number,
  requiredSections?: readonly string[],
  cloudFirst?: boolean
): Promise<string> {
  const sizeBytes = Buffer.byteLength(text, 'utf8');
  if (sizeBytes <= maxSizeBytes) return text;
  // Contract active only when the input itself is section-complete (null otherwise).
  const sectionsContract = requiredSections !== undefined
    && missingSectionsOf(text, requiredSections).length === 0
    ? requiredSections
    : null;
  // #4872 (b): every line of this guard names the emitting process. One stamp per
  // pass — pid and entry path cannot change while the guard runs.
  const prov = condenseGuardProvenance();

  logger.info(`${label} exceeds size limit, auto-condensing ${prov}`, { sizeBytes, limit: maxSizeBytes, sizeKB: `${(sizeBytes / 1024).toFixed(1)}KB` });

  // #2598 follow-up — Mechanism 2 (the dedicated "too big" condenser) is the ONLY
  // size guardian and MUST make the cap a HARD guarantee, not best-effort. Every
  // exit below returns <= maxSizeBytes. The LLM is the intelligent primary; the
  // deterministic truncateToMaxSize floor is the last resort when it can't converge
  // (no client / empty output / exception / still-over-cap after a bounded retry).
  // (Status GROWTH is Mechanism 1's business — see generateStatusUpdate; not touched here.)
  const capKb = Math.round(maxSizeBytes / 1024);
  // Up to 2 LLM attempts. The 2nd targets a tighter budget (~80% of the cap) with a
  // stronger instruction, used only if the 1st came back still over the limit.
  const MAX_ATTEMPTS = 2;
  let bestCandidate = text;
  let bestSize = sizeBytes;
  // #4872 (review 30/11, decision 2): whether the CURRENT best candidate is a
  // completion cut by the model's output budget. It follows the winner, not the last
  // candidate pushed: a cut candidate stays eligible, but the output must say so.
  let bestCandidateCut = false;
  // Keep a non-cut candidate over a cut one of the same size.
  const keepCandidate = (content: string, size: number, cut: boolean): void => {
    if (size < bestSize || (size === bestSize && bestCandidateCut && !cut)) {
      bestCandidate = content;
      bestSize = size;
      bestCandidateCut = cut;
    }
  };

  // #4872: the cloud chain's prompt + content guard, shared by the cloud-first order
  // below and the trailing primary-then-cloud order. Artifact check runs INSIDE the
  // chain (#4434 — a refusing model is a per-model failure, the next model is tried);
  // with the section contract active, a section-dropping answer is one too (G7a-3).
  const cloudGuardValidator = (content: string): string | null => {
    const artifact = detectModelOutputArtifact(content);
    if (artifact) return artifact;
    if (sectionsContract) {
      const dropped = missingSectionsOf(content, sectionsContract);
      if (dropped.length > 0) return `dropped-required-sections (missing: ${dropped.join(', ')})`;
    }
    return null;
  };
  const cloudSystemPrompt = `Tu es un expert en synthèse. Condense le texte sous ${capKb} Ko en préservant TOUTE information critique (décisions, métriques chiffrées, dates, blocages). Fusionne les redondances, supprime le verbeux. Pas d'emojis, pas de prose. LAST-KNOWN-STATE WINS (#1502). N'extrapole rien qui ne soit pas dans le texte source.${sectionsContract ? ' CONSERVE les titres de sections du texte source — la condensation réduit, elle ne supprime aucune section (#4434).' : ''}`;
  // #4872 (decision 1, ai-01 28/11 03:56Z): the model that answered WITHOUT
  // converging gets ONE tighter pass (80 % of the cap) carrying the same aggressive
  // note as the primary leg's 2nd attempt — BEFORE the chain moves to the next
  // model. Its token budget is sized on the tighter target, so the answer is less
  // likely to be cut again.
  const tightTargetBytes = Math.max(1, Math.floor(maxSizeBytes * 0.8));
  const tightTargetKb = Math.max(1, Math.floor(tightTargetBytes / 1024));
  const tightAggressiveNote = `\n\nCRITIQUE : la version précédente dépassait ENCORE la limite. Sois plus agressif — vise ${tightTargetKb} Ko, fusionne/supprime davantage de redondance, SANS perdre aucune décision, métrique chiffrée ni blocage.`;
  const tightenedCloudPrompt = `Tu es un expert en synthèse. Condense le texte sous ${tightTargetKb} Ko en préservant TOUTE information critique (décisions, métriques chiffrées, dates, blocages). Fusionne les redondances, supprime le verbeux. Pas d'emojis, pas de prose. LAST-KNOWN-STATE WINS (#1502). N'extrapole rien qui ne soit pas dans le texte source.${sectionsContract ? ' CONSERVE les titres de sections du texte source — la condensation réduit, elle ne supprime aucune section (#4434).' : ''}${tightAggressiveNote}`;
  // #4872 (30/11, ai-01:vllm): the Summary leg's guard asks a COUNTABLE contract
  // (bulletContractFor — measured 3/3 under the cap where the byte instruction
  // gave 0/3) with an output budget wide enough for the answer to COMPLETE
  // (measured 1.7K-5.1K output tokens; a cut answer is never a summary), and
  // corrects a complete over-cap answer on its own text. The Status leg and a
  // non-bullet text keep the instruction and the cap/2 budget they had.
  // The contract exists only WITH its corrective passes: switching either switch
  // off (`CONDENSE_TIGHTER_PASS=0`, `CONDENSE_GUARD_CORRECTIVE_PASSES=0`) restores
  // the historical instruction and the cap/2 budget, whole.
  const contract = sectionsContract && tighterPassEnabled() && guardCorrectivePasses() > 0
    ? bulletContractFor(text, maxSizeBytes, true)
    : null;
  const corrective = contract
    ? (() => {
      const state = { M: contract.M };
      return {
        maxPasses: guardCorrectivePasses(),
        maxTokens: Math.min(CONDENSE_LLM_MAX_TOKENS, Math.ceil(maxSizeBytes * 1.25)),
        promptFor: (answer: string): string | null => {
          const next = guardCorrectiveContract(answer, maxSizeBytes, state.M, true);
          if (next === null) return null;
          state.M = next.M;
          return next.systemPrompt;
        },
      };
    })()
    : undefined;
  const runCloudChain = () => cloudCondenseWithRetry(
    contract ? contract.systemPrompt : cloudSystemPrompt,
    text,
    {
      // #4872 (c): budget sized to THIS guard's cap — see guardCloudMaxTokensForCap.
      maxTokens: contract && corrective ? corrective.maxTokens : guardCloudMaxTokensForCap(maxSizeBytes), temperature: 0.3, passDeadlineMs,
      validate: cloudGuardValidator,
      // #4872 (decision 1): the cap this guard enforces, and the tighter pass the
      // model that answered gets before the chain moves on. `CONDENSE_TIGHTER_PASS=0`
      // retires the tighter pass — and with it the candidates (tighterPassEnabled).
      maxSizeBytes,
      ...(tighterPassEnabled() && !corrective
        ? { tightenedPass: { systemPrompt: tightenedCloudPrompt, maxTokens: guardCloudMaxTokensForCap(tightTargetBytes) } }
        : {}),
      ...(corrective ? { corrective } : {}),
      // #4872 (b): the guard's process stamp on the lines the chain writes for it.
      provenance: prov,
    },
  );

  // #4872 (option (a), coordinateur 22/11): when the calling LEG is cloud-first
  // (#4434), its size guard goes to the cloud tier FIRST too — the local primary
  // becomes the fallback. Measured on ai-01 (324 logs, 22/11): primary-first
  // produced 10/12 deterministic truncations — Swift debits ~22 tok/s, condensing
  // ~1500 tokens needs ~70 s while the clamped attempt allows ~50 s, and the #3962
  // reserve then refuses the retry ("pass deadline reached the cloud reserve").
  // The guard inherits ITS LEG's switch (Status → CONDENSE_STATUS_CLOUD_FIRST,
  // Summary → CONDENSE_SUMMARY_CLOUD_FIRST): one lever per leg covers the
  // generating call AND the guard — the issue's "same switch, no second one".
  // #5930 (1): in the cloud-first order, a cloud answer — converging or not — ends
  // the guard's LLM work: the local primary only runs when the cloud answered
  // NOTHING at all.
  let cloudAnswered = false;
  if (cloudFirst) {
    const cfCloud = await runCloudChain();
    if (cfCloud && 'content' in cfCloud) {
      const cfSize = Buffer.byteLength(cfCloud.content, 'utf8');
      if (cfSize <= maxSizeBytes) {
        // #4872 (decision 1): the answer may come from the TIGHTER pass — the line
        // says which, the closure measurement reads them.
        logger.info(`#4872 ${cfCloud.viaCorrectivePass ? `corrective pass ${cfCloud.viaCorrectivePass} condensed` : cfCloud.viaTightenedPass ? 'tighter pass condensed' : cfCloud.viaLightTrim ? 'light bullet trim condensed' : 'cloud-first condensed'} ${label} under cap ${prov}`, { afterKB: `${(cfSize / 1024).toFixed(1)}KB`, capKB: `${capKb}KB`, model: cfCloud.model });
        return cfCloud.content;
      }
      keepCandidate(cfCloud.content, cfSize, false);
      cloudAnswered = true;
    }
    // #4872 (decision 2): an answer that did NOT converge under the cap — over it,
    // or cut by the model's own output budget — is a candidate. The chain already ran
    // the section contract on it (G7a-3, same as any other candidate); it becomes the
    // best candidate only if it is smaller. The deterministic floor stays the last
    // resort — and returns an under-cap candidate as is.
    if (cfCloud && 'error' in cfCloud && cfCloud.candidates) {
      for (const cand of cfCloud.candidates) {
        keepCandidate(cand.content, Buffer.byteLength(cand.content, 'utf8'), cand.cut);
      }
      logger.info(`#4872 ${cfCloud.candidates.length} non-converged cloud answer(s) kept as candidate(s) for ${label} ${prov}`, {
        cut: cfCloud.candidates.filter(c => c.cut).length,
        bestKB: `${(bestSize / 1024).toFixed(1)}KB`, capKB: `${capKb}KB`,
      });
      if (cfCloud.candidates.length > 0) cloudAnswered = true;
    }
    // #5930 (1): the cloud answered above the cap (ai-01, 29/12: 143 guards in four
    // days, the local model 126 calls for 0 convergence — 121 s + 109 s per pass
    // AFTER claude-sonnet-5-5 had already answered 5.2 KB for a 5 KB cap). One
    // candidate is kept and the deterministic floor below cuts it. The local primary
    // stays the repli ONLY when the cloud answered nothing (absent, failed, or every
    // answer guard-rejected).
    if (cloudAnswered) {
      logger.info(`#5930 cloud already answered above the cap — local primary skipped ${prov}`, {
        bestKB: `${(bestSize / 1024).toFixed(1)}KB`, capKB: `${capKb}KB`,
      });
    }
    // Cloud absent / failed with no answer → fall through to the primary attempts
    // (the repli). The trailing cloud block below is skipped: the chain already ran.
  }

  let openai: OpenAI;
  try {
    openai = getChatOpenAIClient();
  } catch {
    logger.warn(`Cannot auto-condense ${label}: no LLM client — applying deterministic truncation`);
    // #4434 review (b): through the omission-marker wrapper — the floor alone
    // would return a document that reads as complete.
    // #5930 (1): cut the kept candidate — a cloud answer may already exist.
    return truncateWithOmissionMarker(cloudAnswered ? bestCandidate : text, maxSizeBytes, label);
  }
  const modelId = getLLMModelId();

  // #5930 (1): the local primary keeps its turn only when the cloud answered
  // nothing (absent, failed, or every answer guard-rejected).
  for (let attempt = 1; attempt <= MAX_ATTEMPTS && !cloudAnswered; attempt++) {
    // #3962 piste 2: same deadline clamp as the pass condensers — the primary
    // spends only what's left beyond the cloud reserve; on refusal, fall through
    // to the cloud fallback below (which runs on the reserve).
    // #4872 (a): cloud-first order → no reserve (the trailing cloud block below
    // is skipped — the chain already ran).
    const attemptTimeoutMs = computePrimaryAttemptTimeoutMs(CONDENSE_LLM_TIMEOUT_MS, passDeadlineMs, sizeBytes, cloudFirst);
    if (attemptTimeoutMs === null) {
      logger.warn(`Auto-condense ${label}: primary attempt refused — pass deadline reached the cloud reserve (#3962) ${prov}`, { attempt });
      break;
    }
    const targetKb = attempt === 1 ? capKb : Math.max(1, Math.floor((maxSizeBytes * 0.8) / 1024));
    const aggressiveNote = attempt === 1
      ? ''
      : `\n\nCRITIQUE : la version précédente dépassait ENCORE la limite. Sois plus agressif — vise ${targetKb} Ko, fusionne/supprime davantage de redondance, SANS perdre aucune décision, métrique chiffrée ni blocage.`;

    const systemPrompt = `Tu es un expert en synthèse. Le texte suivant dépasse la limite de ${capKb} Ko.

MISSION : Condenser ce texte en dessous de ${targetKb} Ko tout en préservant TOUTE l'information critique.

RÈGLES :
- Préserver les métriques chiffrées exactes
- Préserver les dates et décisions
- Fusionner les éléments redondants
- Supprimer les formulations verbeuses, garder le factuel
- Supprimer les sections obsolètes (tâches terminées sans valeur de référence)
- Pas d'emojis, pas de prose
- Le résultat DOIT être plus court que l'original
- LAST-KNOWN-STATE WINS : pour chaque sujet, ne garder QUE le dernier état connu (#1502)
- INTERDICTION D'EXTRAPOLER : ne rien afficher qui ne soit pas dans le texte source (#1502)
- SUPPRIMER les faits contredits par des informations plus récentes dans le texte (#1502)${sectionsContract ? '\n- CONSERVER les titres de sections du texte source — la condensation RÉDUIT chaque section, elle ne SUPPRIME AUCUNE section (#4434)' : ''}${aggressiveNote}`;

    const startTime = Date.now();
    try {
      const thinkingCtrl = buildThinkingControl(isOpenAICompatVLlm());
      const response = await openai.chat.completions.create({
        model: modelId,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: thinkingCtrl.promptPrefix + text }
        ],
        // Bounded under the ~600s gateway timeout (see CONDENSE_LLM_MAX_TOKENS).
        max_tokens: CONDENSE_LLM_MAX_TOKENS,
        temperature: 0.3,
        // Disable Qwen3.6 thinking mode (user mandate 2026-05-26).
        ...(thinkingCtrl.chatTemplateKwargs ? { chat_template_kwargs: thinkingCtrl.chatTemplateKwargs } : {})
      }, {
        timeout: attemptTimeoutMs  // #2267 ceiling, #3962 deadline-clamped (cloud reserve held back)
      });

      const condensed = response.choices[0]?.message?.content;
      const elapsed = Date.now() - startTime;
      if (!condensed) {
        logger.warn(`Auto-condense ${label} attempt ${attempt}: LLM returned empty`, { elapsed: `${elapsed}ms` });
        continue;
      }
      // #4434: a refusal or an error artifact is not a candidate, even under the cap.
      const artifact = detectModelOutputArtifact(condensed);
      if (artifact) {
        logger.warn(`Auto-condense ${label} attempt ${attempt}: model output rejected (${artifact})`, {
          elapsed: `${elapsed}ms`, contentLength: condensed.length
        });
        continue;
      }
      // #4434 G7a-3: a candidate that drops an imposed section (all present in the
      // input) is not a candidate either — under the cap or not. It must not be
      // returned NOR become bestCandidate: the floor would then truncate it as if
      // it were the best we had.
      if (sectionsContract) {
        const dropped = missingSectionsOf(condensed, sectionsContract);
        if (dropped.length > 0) {
          logger.warn(`Auto-condense ${label} attempt ${attempt}: candidate rejected — dropped required sections (${dropped.join(', ')}) (#4434 G7a-3)`, {
            elapsed: `${elapsed}ms`, contentLength: condensed.length
          });
          continue;
        }
      }

      const newSize = Buffer.byteLength(condensed, 'utf8');
      logger.info(`Auto-condensed ${label} (attempt ${attempt})`, {
        elapsed: `${elapsed}ms`,
        beforeKB: `${(sizeBytes / 1024).toFixed(1)}KB`,
        afterKB: `${(newSize / 1024).toFixed(1)}KB`,
        reduction: `${Math.round((1 - newSize / sizeBytes) * 100)}%`,
        targetKB: targetKb
      });

      if (newSize <= maxSizeBytes) return condensed;  // converged under cap — done

      // #5930 (2): a primary answer that only slightly overshoots the cap is
      // brought under it by whole bullets — no second, tighter attempt. Same
      // threshold and same helper as the cloud chain.
      if (isLightCapOvershoot(newSize, maxSizeBytes)) {
        const lightTrimmed = trimBulletsToCap(condensed, maxSizeBytes);
        if (lightTrimmed !== null) {
          logger.info(`#5930 light overshoot — whole bullets removed from ${label} (attempt ${attempt}), no retry ${prov}`, {
            beforeKB: `${(newSize / 1024).toFixed(1)}KB`,
            afterKB: `${(Buffer.byteLength(lightTrimmed, 'utf8') / 1024).toFixed(1)}KB`,
            capKB: `${capKb}KB`,
          });
          return lightTrimmed;
        }
      }

      // Still over cap: keep the smallest candidate seen, then retry tighter (or fall through).
      keepCandidate(condensed, newSize, false);
      logger.warn(`Auto-condense ${label} attempt ${attempt} still over cap`, {
        afterKB: `${(newSize / 1024).toFixed(1)}KB`, capKB: `${capKb}KB`
      });
    } catch (error) {
      const elapsed = Date.now() - startTime;
      logger.warn(`Auto-condense ${label} attempt ${attempt} failed ${prov}`, {
        elapsed: `${elapsed}ms`,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }

  // #2719: primary LLM never converged (down / empty / still oversized) → cloud
  // fallback before falling to lossy truncation. The cloud result must still
  // respect the HARD cap (#2598): use it only if under cap, else keep it as the best
  // candidate for the deterministic backstop below.
  // #2998: cloudCondenseWithRetry retries on 429/5xx instead of a single attempt.
  // #4434: the artifact check runs INSIDE the chain (same regime as the status leg's
  // validator): a refusing model is a per-model failure and the next model is tried.
  // #4434 G7a-3: with the section contract active, a section-dropping cloud answer
  // is a per-model failure too — same regime as the primary candidates above.
  // #4872: skipped when the cloud-first order above already ran the chain — the
  // primary attempts were the repli, the deterministic floor follows directly.
  if (!cloudFirst) {
    const fbCloud = await runCloudChain();
    if (fbCloud && 'content' in fbCloud) {
      const fbSize = Buffer.byteLength(fbCloud.content, 'utf8');
      if (fbSize <= maxSizeBytes) {
        logger.info(`#2719 cloud fallback condensed ${label} under cap${fbCloud.viaLightTrim ? ' (light bullet trim)' : ''}`, { afterKB: `${(fbSize / 1024).toFixed(1)}KB`, capKB: `${capKb}KB` });
        return fbCloud.content;
      }
      keepCandidate(fbCloud.content, fbSize, false);
    }
    // #4872 (decision 2): same candidate rule as the cloud-first order — an answer
    // that did not converge under the cap is weighed against the primary candidates.
    if (fbCloud && 'error' in fbCloud && fbCloud.candidates) {
      for (const cand of fbCloud.candidates) {
        keepCandidate(cand.content, Buffer.byteLength(cand.content, 'utf8'), cand.cut);
      }
      logger.info(`#4872 ${fbCloud.candidates.length} non-converged cloud answer(s) kept as candidate(s) for ${label} ${prov}`, {
        cut: fbCloud.candidates.filter(c => c.cut).length,
        bestKB: `${(bestSize / 1024).toFixed(1)}KB`, capKB: `${capKb}KB`,
      });
    }
  }

  // LLM never converged under the cap (down, empty, or still oversized) → deterministic
  // backstop on the smallest candidate so ${label} NEVER exceeds its cap (the #2598 bug).
  // #4434 review (b): omission-marker wrapper — the floor's output must say
  // what was dropped instead of reading as a complete document.
  logger.warn(`Auto-condense ${label}: LLM did not converge under ${capKb}KB, applying deterministic truncation ${prov}`, {
    bestKB: `${(bestSize / 1024).toFixed(1)}KB`
  });
  // #4872 (review 30/11, decision 2): the winner is a completion cut by the model's
  // own output budget — better than a raw truncation of the source, but the output
  // must SAY it is cut (the status branch has no section contract to notice it).
  if (bestCandidateCut) {
    logger.warn(`#4872 the kept candidate was cut by the model's output budget — the output says so ${prov}`, {
      bestKB: `${(bestSize / 1024).toFixed(1)}KB`,
    });
    return truncateWithCutMarker(bestCandidate, maxSizeBytes, label);
  }
  return truncateWithOmissionMarker(bestCandidate, maxSizeBytes, label);
}

/**
 * Détecte les contradictions dans un statut généré (#1502).
 * Vérifie que chaque entité connue n'apparaît qu'avec un seul état (le plus récent).
 * Retourne la liste des contradictions trouvées pour logging et marquage.
 *
 * #4862 : une contradiction n'est rapportée QUE quand le MÊME sujet (même ligne
 * ou même puce) porte deux états opposés, matchés en MOTS ENTIERS. L'ancien
 * pooling par machine mélangeait des sujets différents d'une ligne à l'autre
 * (une machine a plusieurs systèmes) et matchait les états en sous-chaîne :
 * « up » matchait « update », « ok » matchait « token », « open » matchait
 * « open-webui » — d'où les rejets fantômes du 21-22/11. Les lignes fautives
 * sont portées par l'enregistrement (`lines`) pour log et marquage tronqués.
 */
export function detectStatusContradictions(status: string): Array<{ entity: string; conflictingStates: string[]; lines?: string[] }> {
  const contradictions: Array<{ entity: string; conflictingStates: string[]; lines?: string[] }> = [];

  // Paires d'états contradictoires (positif vs négatif) — formes masculines ET
  // féminines (précédent « actif/active », « inactif/inactive » : le corpus de
  // statut est français, « opérationnelle » / « résolue » y sont courants).
  const statePairs: Array<{ positive: string[]; negative: string[] }> = [
    { positive: ['UP', 'running', 'actif', 'active', 'online', 'ok', 'opérationnel', 'opérationnelle'], negative: ['DOWN', 'stopped', 'inactif', 'inactive', 'offline', 'ko', 'hs', 'error', 'panne'] },
    { positive: ['terminé', 'terminée', 'done', 'complété', 'complétée', 'résolu', 'résolue', 'closed', 'merged'], negative: ['en cours', 'in progress', 'open', 'bloqué', 'bloquée', 'blocked', 'todo'] },
  ];

  // Entités connues à surveiller (machines + services) — formes longues avant
  // les courtes, et flotte complète (#4862 : po-2027, po-2028, web2 ajoutés).
  const knownEntities = [
    'vllm', 'ollama', 'qdrant',
    'myia-ai-01', 'myia-po-2023', 'myia-po-2024', 'myia-po-2025', 'myia-po-2026', 'myia-po-2027', 'myia-po-2028', 'myia-web1', 'myia-web2',
    'ai-01', 'po-2023', 'po-2024', 'po-2025', 'po-2026', 'po-2027', 'po-2028', 'web1', 'web2'
  ];

  // #4862 : correspondance en mots entiers. Le `\b` natif ne suffit pas — le
  // tiret est une frontière de mot pour lui, donc « open-webui » matcherait
  // « open ». Ici lettres, chiffres, underscore ET tiret sont des caractères
  // de mot : « up » ne matche plus « update » ni « ramp-up », « ok » ne matche
  // plus « token » ni « ok-guard », « open » ne matche plus « open-webui ».
  // Les états multi-mots (« en cours », « in progress ») passent tels quels.
  // #4862 suivi (c.7078794205) : « s » optionnel en fin d'état — pluriel
  // simple (+s sur les formes listées : résolus, terminées, opérationnels,
  // pannes, errors…). La sous-chaîne couvrait ces pluriels par accident, le
  // mot entier strict les perdait (fail-open). Le « s » n'est toléré qu'en
  // FIN d'état, toujours borné : « updates » ≠ « up », « open-webui » ≠ « open ».
  const wholeWord = (word: string): RegExp => {
    const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?<![\\p{L}\\p{N}_-])${escaped}s?(?![\\p{L}\\p{N}_-])`, 'iu');
  };
  const pairRes = statePairs.map(({ positive, negative }) => ({
    positiveRes: positive.map(wholeWord),
    negativeRes: negative.map(wholeWord),
    positive,
    negative,
  }));

  const lines = status.split('\n');

  for (const entity of knownEntities) {
    const entityRe = wholeWord(entity);
    const entityLines = lines.filter(l => entityRe.test(l));
    if (entityLines.length === 0) continue;

    for (const pair of pairRes) {
      // Même ligne (même sujet) : au moins un état positif ET un état négatif.
      const offending = entityLines.filter(line =>
        pair.positiveRes.some(re => re.test(line)) && pair.negativeRes.some(re => re.test(line))
      );
      if (offending.length === 0) continue;
      const posStates = pair.positive.filter((p, i) => offending.some(l => pair.positiveRes[i]!.test(l)));
      const negStates = pair.negative.filter((n, i) => offending.some(l => pair.negativeRes[i]!.test(l)));
      contradictions.push({
        entity,
        conflictingStates: [...posStates, ...negStates],
        lines: offending.map(l => l.trim()),
      });
    }
  }

  return contradictions;
}

/**
 * #3803 (règle user RX38, 24/09) : réconciliation déterministe des contradictions
 * détectées par detectStatusContradictions. Pour une entité donnée, quand TOUTES
 * les lignes contradictoires portent un horodatage comparable, le DERNIER ÉTAT
 * DATÉ gagne et les lignes plus anciennes sont retirées. Sans horodatage comparable
 * (lignes non datées, précisions hétérogènes, égalité stricte) : RIEN n'est effacé —
 * l'entité reste non réconciliée et le marqueur #1502 continue d'être émis.
 *
 * Sémantique tout-ou-rien par entité : une seule ligne non datée parmi les
 * participantes bloque la réconciliation (on ne fond jamais partiellement).
 * La polarité ne décide jamais seule : un état négatif plus récent gagne contre
 * un état positif plus ancien (c'est la date qui tranche, pas le signe).
 */
export interface LineTimestamp {
  /** Minuit UTC du jour porté par l'horodatage. */
  dayMs: number;
  /** Vrai si l'horodatage porte une heure (précision minute). */
  hasTime: boolean;
  /** Minutes depuis minuit (uniquement si hasTime). */
  timeMin?: number;
}

export interface ReconciledEntity {
  entity: string;
  keptLine: string;
  keptTimestamp: string;
  droppedLines: Array<{ line: string; timestamp: string }>;
}

export interface StatusReconciliation {
  status: string;
  reconciled: ReconciledEntity[];
}

interface TsCandidate {
  start: number;
  end: number;
  priority: number; // 0 = ISO date+heure, 1 = FR date+heure, 2 = ISO date, 3 = FR date, 4 = heure seule
  ts: LineTimestamp;
}

function isValidDateParts(y: number, mo: number, d: number): boolean {
  return mo >= 1 && mo <= 12 && d >= 1 && d <= 31 && y >= 2000 && y <= 2100;
}

function isValidTimeParts(h: number, mi: number): boolean {
  return h >= 0 && h <= 23 && mi >= 0 && mi <= 59;
}

/**
 * Résout le jour d'une date FR « JJ/MM » : année = celle de la date de référence
 * du status (header « État au »), avec retour d'un an si la date résolue tombe
 * plus de ~6 mois dans le futur (31/12 mentionné dans un status de janvier).
 */
function resolveFrDay(day: number, month: number, refDayMs: number | null): number | null {
  const ref = refDayMs ?? Date.now();
  const refYear = new Date(ref).getUTCFullYear();
  for (const year of [refYear, refYear - 1]) {
    const ms = Date.UTC(year, month - 1, day);
    if (ms <= ref + 183 * 86400000) return ms;
  }
  return null;
}

/**
 * Extrait l'horodatage « pertinent » d'une ligne : parmi les candidats valides
 * (dates ISO ou FR, heure seule résolue par la date de référence), on garde
 * celui le plus proche d'un mot-clé d'état — l'heure citée est celle de l'état,
 * pas d'un fait adjacent de la même ligne. Déterministe.
 */
export function extractLineTimestamp(
  line: string,
  keywords: string[],
  refDayMs: number | null
): LineTimestamp | null {
  const candidates: TsCandidate[] = [];
  const push = (matches: IterableIterator<RegExpMatchArray>, priority: number, parse: (g: string[]) => LineTimestamp | null) => {
    for (const m of matches) {
      const ts = parse(m.slice(1));
      if (ts === null) continue; // Champs invalides (ex. « 13/14 ») : le candidat n'existe pas
      candidates.push({ start: m.index ?? 0, end: (m.index ?? 0) + m[0].length, priority, ts });
    }
  };

  push(line.matchAll(/(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/g), 0, g => {
    const [y, mo, d, h, mi] = g.map(Number);
    if (!isValidDateParts(y, mo, d) || !isValidTimeParts(h, mi)) return null;
    return { dayMs: Date.UTC(y, mo - 1, d), hasTime: true, timeMin: h * 60 + mi };
  });
  push(line.matchAll(/(\d{1,2})\/(\d{1,2})\s+(?:à\s+)?(\d{1,2})[h:](\d{2})/g), 1, g => {
    const [d, mo, h, mi] = g.map(Number);
    if (mo > 12 || d < 1 || d > 31 || !isValidTimeParts(h, mi)) return null;
    const dayMs = resolveFrDay(d, mo, refDayMs);
    return dayMs === null ? null : { dayMs, hasTime: true, timeMin: h * 60 + mi };
  });
  push(line.matchAll(/(\d{4})-(\d{2})-(\d{2})/g), 2, g => {
    const [y, mo, d] = g.map(Number);
    if (!isValidDateParts(y, mo, d)) return null;
    return { dayMs: Date.UTC(y, mo - 1, d), hasTime: false };
  });
  push(line.matchAll(/(\d{1,2})\/(\d{1,2})/g), 3, g => {
    const [d, mo] = g.map(Number);
    if (mo > 12 || d < 1 || d > 31) return null;
    const dayMs = resolveFrDay(d, mo, refDayMs);
    return dayMs === null ? null : { dayMs, hasTime: false };
  });
  push(line.matchAll(/(\d{1,2})[h:](\d{2})/g), 4, g => {
    const h = Number(g[0]);
    const mi = Number(g[1]);
    if (!isValidTimeParts(h, mi) || refDayMs === null) return null; // Heure sans jour de référence : non datable
    return { dayMs: refDayMs, hasTime: true, timeMin: h * 60 + mi };
  });

  if (candidates.length === 0) return null;

  // Un candidat chevauchant un candidat de priorité supérieure est un fragment
  // du même horodatage (ex. « 14:16 » dans « 2026-09-24T14:16 ») : on l'écarte.
  const kept: TsCandidate[] = [];
  for (const c of candidates.sort((a, b) => a.priority - b.priority || a.start - b.start)) {
    if (!kept.some(k => c.start < k.end && k.start < c.end)) kept.push(c);
  }

  const lower = line.toLowerCase();
  const kwPositions: number[] = [];
  for (const k of keywords) {
    let from = 0;
    for (;;) {
      const p = lower.indexOf(k.toLowerCase(), from);
      if (p === -1) break;
      kwPositions.push(p);
      from = p + k.length;
    }
  }
  if (kwPositions.length === 0) return kept[0].ts;

  // Dans un status français, l'horodatage de l'état SUIT le mot-clé
  // (« opérationnel depuis 12:11Z », « DOWN (08:00Z) ») : on préfère le
  // candidat situé APRÈS un mot-clé ; à défaut (mot-clé en fin de ligne),
  // on retombe sur le plus proche.
  const after = kept.filter(c => kwPositions.some(p => c.start > p));
  const pool = after.length > 0 ? after : kept;
  let best = pool[0];
  let bestDist = Infinity;
  for (const c of pool) {
    for (const p of kwPositions) {
      const dist = Math.min(Math.abs(c.start - p), Math.abs(c.end - p));
      if (dist < bestDist) {
        bestDist = dist;
        best = c;
      }
    }
  }
  return best.ts;
}

function formatTimestamp(ts: LineTimestamp): string {
  const d = new Date(ts.dayMs);
  const iso = d.toISOString().substring(0, 10);
  if (!ts.hasTime) return iso;
  const h = Math.floor((ts.timeMin ?? 0) / 60).toString().padStart(2, '0');
  const mi = ((ts.timeMin ?? 0) % 60).toString().padStart(2, '0');
  return `${iso} ${h}:${mi}`;
}

/**
 * Réconcilie les contradictions d'un status : pour chaque entité contradictoire,
 * si toutes ses lignes participantes portent un horodatage comparable ET qu'il
 * existe un gagnant strictement unique (le plus récent), les lignes perdantes
 * sont retirées. Retourne le status réécrit et la liste des réconciliations
 * effectuées (piste d'audit pour le marqueur #3803).
 */
export function reconcileStatusContradictions(
  status: string,
  contradictions: Array<{ entity: string; conflictingStates: string[] }>
): StatusReconciliation {
  if (contradictions.length === 0) return { status, reconciled: [] };

  const refDayMatch = status.match(/État au (\d{4})-(\d{2})-(\d{2})/);
  const refDayMs = refDayMatch
    ? Date.UTC(Number(refDayMatch[1]), Number(refDayMatch[2]) - 1, Number(refDayMatch[3]))
    : null;

  // Fusion des mots-clés par entité (une entité peut avoir une entrée par paire d'états)
  const entityKeywords = new Map<string, string[]>();
  for (const c of contradictions) {
    const existing = entityKeywords.get(c.entity) ?? [];
    for (const s of c.conflictingStates) {
      if (!existing.includes(s)) existing.push(s);
    }
    entityKeywords.set(c.entity, existing);
  }

  const lines = status.split('\n');
  const droppedIdx = new Set<number>();
  const reconciled: ReconciledEntity[] = [];

  const strictlyAfter = (a: LineTimestamp, b: LineTimestamp): boolean => {
    if (a.dayMs !== b.dayMs) return a.dayMs > b.dayMs;
    if (!a.hasTime || !b.hasTime) return false; // Précisions incomparables ou égalité
    return (a.timeMin ?? 0) > (b.timeMin ?? 0);
  };

  // knownEntities liste les formes longues avant les courtes (« myia-po-2024 »
  // avant « po-2024 ») : la réconciliation de la forme longue retire les lignes
  // avant que la forme courte ne les revoie — un seul marqueur par incident.
  for (const [entity, keywords] of entityKeywords) {
    const entityLower = entity.toLowerCase();
    const participating: Array<{ idx: number; ts: LineTimestamp }> = [];
    let blocked = false;
    for (let i = 0; i < lines.length; i++) {
      if (droppedIdx.has(i)) continue;
      const lower = lines[i].toLowerCase();
      if (!lower.includes(entityLower)) continue;
      if (!keywords.some(k => lower.includes(k.toLowerCase()))) continue;
      const ts = extractLineTimestamp(lines[i], keywords, refDayMs);
      if (ts === null) {
        blocked = true; // Tout-ou-rien : une ligne non datée bloque l'entité
        break;
      }
      participating.push({ idx: i, ts });
    }
    if (blocked || participating.length < 2) continue;

    const winners = participating.filter(w =>
      participating.every(l => l === w || strictlyAfter(w.ts, l.ts))
    );
    if (winners.length !== 1) continue; // Pas de gagnant unique strict : rien n'est effacé

    const winner = winners[0];
    const droppedLines: ReconciledEntity['droppedLines'] = [];
    for (const p of participating) {
      if (p === winner) continue;
      droppedIdx.add(p.idx);
      droppedLines.push({ line: lines[p.idx].trim(), timestamp: formatTimestamp(p.ts) });
    }
    reconciled.push({
      entity,
      keptLine: lines[winner.idx].trim(),
      keptTimestamp: formatTimestamp(winner.ts),
      droppedLines,
    });
  }

  if (droppedIdx.size === 0) return { status, reconciled: [] };
  return { status: lines.filter((_, i) => !droppedIdx.has(i)).join('\n'), reconciled };
}

/**
 * #4434 — densité d'ancres d'un statut condensé : références issues/PR (`#NN`)
 * par Kio de texte UTF-8. Le corpus mesuré après pivot (n=363 statuts) se
 * tient à P25 4,12 / médiane 7,47 refs/Ko ; la queue sous-plancher est à
 * 98,8 % des statuts >= 2 Kio — de la prose HAUTE sans ancres, pas des
 * petits statuts pénalisés par la division. Helper de mesure pur : aucun
 * effet de bord, `null` sous la taille minimale où le ratio n'a pas de sens.
 */
export function measureStatusRefDensity(
  status: string
): { refs: number; kb: number; density: number } | null {
  const kb = Buffer.byteLength(status, 'utf8') / 1024;
  if (kb < STATUS_REF_DENSITY_MIN_KB) return null;
  const refs = (status.match(/#\d{2,5}\b/g) || []).length;
  return { refs, kb, density: refs / kb };
}

/**
 * #3771: Strip terminal-state assertions on PR/issue numbers that the LLM condensation
 * has NO source for. The LLM has no API access to GitHub, but infers merge/close states
 * from lexical cues (discussion of OTHER merges, mentions of "doublon", "pas de nouvelle
 * PR"), and re-classifies open PRs as merged. 4 datapoints measured 2026-09-21 on
 * workspace-cluster-coordination, including an auto-contradiction in the same regenerated
 * status.
 *
 * The guard is a STRIPPER, not a fact-checker: it can only detect that a line asserts
 * a terminal state on a `#NNNN` token (PR or issue number), and verify whether SOME
 * source string (verbatim or its lowercased form) is present in `sources`. If not, the
 * line is removed and replaced with a `[unsourced state stripped #3771]` marker. The
 * downstream reader still sees the PR was discussed, just not falsely tagged MERGÉ.
 *
 * Pattern coverage:
 *  - `#NNNN : MERGÉ / FERMÉ / CLOSED / « Merge validé » / CLEAN / DONE+merged`
 *  - `Issue #NNNN : close / closed` (the #3 datapoint from Hermes)
 *  - `PR #NNNN : ...` followed by any terminal state keyword
 *
 * Whitelisted (kept): lines whose PR/issue number already appears in a source with a
 * matching terminal-state keyword, OR whose line is verbatim present in a source.
 *
 * @param llmOutput - The text produced by the LLM (status or summary).
 * @param sources   - The texts that WERE fed to the LLM (previousStatus, all messages
 *                    joined, etc.). Terminal-state assertions without a source hit are
 *                    stripped.
 * @returns Object with the scrubbed text + a count of stripped lines for telemetry.
 */
export function scrubFabricatedGitHubStates(
  llmOutput: string,
  sources: readonly string[]
): { scrubbed: string; stripped: number; strippedRefs: string[] } {
  // Build the lowercase source corpus ONCE.
  const sourceBag = sources.map(s => (s || '').toLowerCase()).join('\n');

  // Terminal-state keyword set. Keep case-preserving on the OUTPUT (we don't lowercase
  // the assertion, we only verify the SOURCE has some lowercase keyword near the same PR).
  // The source side is lowercased to do a fuzzy check.
  const TERMINAL_KEYWORDS = [
    'mergé', 'merged', 'merge validé', 'merge valide',
    'fermé', 'closed', 'close',
    'clean',
    'complété',
    'resolved',
  ];

  // Build a regex that matches a line asserting a terminal state on a PR/issue number.
  // Anchor on line start (`-` bullet OR beginning of line) to avoid catching prose like
  // "le merge de #17167" (which is not a state assertion). The PR/issue reference can
  // be PR/Issue #NNNN, or pull/issue #NNNN, optionally prefixed by an owner/repo
  // (e.g. "CoursIA #17167" or "owner/repo#17167" inside the bullet). The owner/repo
  // token is `[A-Za-z0-9_.-]+\s+` so we accept "CoursIA " (no slash) as well as
  // "owner/repo" (with slash).
  // Group 1: the PR/issue number digits (3-6).
  const STATE_REF_RE = /^[ \t]*(?:[-*]|\d+\.)\s+(?:[^*\n]*?)(?:PR|pull request|issue|issues|fix|prs|PRs)\s+(?:(?:[A-Za-z0-9_.-]+\s+)|(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\s*))?#(\d{3,6})([^*\n]*?)$/i;

  // Also catch the "#NNNN : state" inline pattern (no bullet) used in some condensed
  // summaries. This catches the case where the LLM wrote a sub-line "**#17167** : MERGÉ".
  // Note: the trailing capture is `[^(\n]{0,80}` to LIMIT the strip window to the immediate
  // assertion, NOT the comment context. Otherwise a line like "- **#17167** : OPEN /
  // HEAD d2e2035c (n'est pas MERGÉ, état erroné)" would be wrongly stripped because the
  // word "MERGÉ" appears in the parenthetical self-correction note.
  const INLINE_STATE_RE = /(?:^|\s)(?:#\d{3,6}|\b[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d{3,6})\s*[:\-—]\s*[A-Za-zÀ-ÿ][^(\n]{0,80}/g;

  const strippedRefs: string[] = [];
  let strippedCount = 0;

  const lines = llmOutput.split('\n');
  const outLines: string[] = [];
  for (const rawLine of lines) {
    const line = rawLine;
    const lower = line.toLowerCase();

    // #4434 G9 (d): the guard now runs before the summary cap AND after it (the
    // re-condenser is an LLM and can fabricate again). A line it already flagged
    // passes through as is — a second pass must neither stack the prefix nor
    // count the line twice.
    if (/^[ \t]*[-*]\s+\[unsourced state stripped #3771\]/.test(line)) {
      outLines.push(line);
      continue;
    }

    // #3771 review (po-2026, 22/09): markdown bold is the dominant idiom of our real
    // status sections ("Livrables récents", "Décisions actées") and neither regex above
    // can cross a `**` — the raw-line detection missed the majority of the live class.
    // Detection runs on a bold-free copy (detLine); emission keeps the ORIGINAL line.
    // detToOrig maps each detLine index back to its original index so the inline stage
    // can replace the exact original span.
    let detLine = '';
    const detToOrig: number[] = [];
    for (let i = 0; i < line.length; i++) {
      if (line[i] === '*' && line[i + 1] === '*') { i++; continue; }
      detToOrig.push(i);
      detLine += line[i];
    }

    // Step 1: bullet-line assertions (PR #N / Issue #N …)
    const bulletMatch = detLine.match(STATE_REF_RE);
    if (bulletMatch) {
      // Group 1 = the PR/issue number digits (3-6), already validated by the regex.
      const refNum = bulletMatch[1];

      // Does the line mention any terminal keyword?
      const hasTerminal = TERMINAL_KEYWORDS.some(kw => lower.includes(kw.toLowerCase()));

      if (hasTerminal && refNum) {
        // Sourcing: does ANY source contain (a) the same PR ref number and (b) a
        // terminal-state keyword in the same vicinity (≤200 chars)?
        const sourced = isRefSourced(refNum, sourceBag);
        if (!sourced) {
          strippedCount++;
          strippedRefs.push(refNum);
          // Replace the stripped line with a marker so the cycle is auditable, but
          // don't carry the false state forward. The original line is preserved as a
          // comment-like marker, prefixed by `- ` so it stays a valid bullet but
          // visually flagged as audit-only (no longer load-bearing as a state claim).
          outLines.push(`- [unsourced state stripped #3771] ${line.trim().replace(/^[-*]\s+/, '')}`);
          continue;
        }
      }
    }

    // Step 2: inline "#NNNN : STATE" pattern (no bullet prefix) — strip if unsourced.
    // We only act if a terminal keyword is present. Detection runs on detLine; the
    // strip is applied to the ORIGINAL line at the mapped span.
    const inlineMatches = [...detLine.matchAll(INLINE_STATE_RE)];
    if (inlineMatches.length > 0) {
      const spans: Array<[number, number]> = []; // [origStart, origEndExclusive)
      for (const m of inlineMatches) {
        const fullMatch = m[0];
        const lowerMatch = fullMatch.toLowerCase();
        const hasTerminal = TERMINAL_KEYWORDS.some(kw => lowerMatch.includes(kw.toLowerCase()));
        if (!hasTerminal) continue;

        // Pull the #NNN out of the match.
        const numMatch = fullMatch.match(/#(\d{3,6})/);
        if (!numMatch) continue;
        const refNum = numMatch[1];

        const sourced = isRefSourced(refNum, sourceBag);
        if (!sourced) {
          strippedCount++;
          strippedRefs.push(refNum);
          // Map the detLine match back to its original span (right-to-left below).
          const start = detToOrig[m.index];
          const end = detToOrig[m.index + fullMatch.length - 1] + 1;
          spans.push([start, end]);
        }
      }
      if (spans.length > 0) {
        // Replace right-to-left so earlier spans' indices stay valid.
        spans.sort((a, b) => b[0] - a[0]);
        let modifiedLine = line;
        for (const [start, end] of spans) {
          modifiedLine = modifiedLine.slice(0, start) + '[unsourced #3771]' + modifiedLine.slice(end);
        }
        outLines.push(modifiedLine);
        continue;
      }
    }

    outLines.push(line);
  }

  return {
    scrubbed: outLines.join('\n'),
    stripped: strippedCount,
    strippedRefs,
  };
}

/**
 * Helper for #3771 guardrail: given a PR/issue number (digits only) and a pre-lowercased
 * source corpus, does the corpus contain the number AND a terminal-state keyword
 * WITHIN THE SAME PARAGRAPH (line) as the number?
 *
 * "Same paragraph" matters: a ±200 char window around the first occurrence is too
 * generous when sources are short — a terminal keyword from a DIFFERENT PR's line
 * will pollute the context. We split sources into lines/paragraphs and check ONLY
 * within the line(s) that contain the refNum.
 *
 * Substring false positive: looking for "200" must not match "12000" — guarded by
 * negative lookbehind/lookahead for digits.
 */
function isRefSourced(refNum: string, lowerSourceBag: string): boolean {
  if (!lowerSourceBag) return false;

  // Build the search regex with digit boundary anchors.
  const refRegex = new RegExp(`(?<![\\d])${refNum}(?![\\d])`);
  const TERMINAL_KEYWORDS_LOWER = [
    'mergé', 'merged', 'merge validé', 'merge valide',
    'fermé', 'closed', 'close',
    'clean',
    'complété',
    'resolved',
  ];

  // Split sources into lines (paragraphs are joined by \n in sourceBag). We check
  // ONLY the line(s) that contain a non-substring occurrence of refNum — adjacent
  // lines are NOT pulled into the context.
  const lines = lowerSourceBag.split('\n');
  for (const line of lines) {
    if (!refRegex.test(line)) continue;
    if (TERMINAL_KEYWORDS_LOWER.some(kw => line.includes(kw))) {
      return true;
    }
  }
  return false;
}

/**
 * #1792: Truncation fallback when LLM condensation is unavailable (circuit breaker
 * open or LLM call failed). Keeps the last `keepCount` messages, archives the rest
 * with a simple template summary (no LLM). Prevents dashboard from growing unbounded
 * during LLM outages.
 */
/**
 * #4434 — coupe EXACTE à l'octet, alignée sur les points de code.
 *
 * Rend le plus long SUFFIXE de `text` dont la longueur UTF-8 tient dans
 * `maxBytes`, en reculant d'un POINT DE CODE à la fois : une paire de
 * substitution est enjambée d'un bloc, donc aucun demi-surrogat isolé ne peut
 * sortir d'ici.
 *
 * Ce que ça remplace : un diviseur de caractères (`floor(cap / 3)`), borne du
 * PIRE cas (une unité UTF-16 code au plus 3 octets). Il garantissait le
 * plafond, mais il jetait jusqu'à deux tiers du budget sur de l'ASCII et un
 * tiers sur de l'emoji 4 octets : un statut capé à 15 Ko n'en rendait que
 * ~5 Ko dès qu'il était en français ou en anglais.
 */
export function sliceSuffixToMaxBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  let used = 0;
  let i = text.length;
  while (i > 0) {
    let start = i - 1;
    const unit = text.charCodeAt(start);
    // Un low surrogate n'est un point de code QUE collé à son high surrogate :
    // on recule alors de deux unités d'un coup (sinon `codePointAt` rendrait un
    // demi-caractère et la largeur calculée serait fausse).
    if (unit >= 0xdc00 && unit <= 0xdfff && start > 0) {
      const high = text.charCodeAt(start - 1);
      if (high >= 0xd800 && high <= 0xdbff) start -= 1;
    }
    const cp = text.codePointAt(start) as number;
    const width = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (used + width > maxBytes) break;
    used += width;
    i = start;
  }
  return text.slice(i);
}

/**
 * #4434: locate the blockers section of a dashboard status.
 *
 * Returns the inclusive index of its heading and the exclusive end index (the
 * next heading of any level, or EOF) — so the whole block travels together.
 * `null` when the status has no such heading, in which case callers keep their
 * historical behaviour untouched.
 *
 * Label contract (#4434 review (c)): deliberately narrow — only « Blocages »
 * and « Blockers » (case-insensitive, word-bounded) are preserved. A section
 * carrying the same kind of content under a different label (« Verrous »,
 * « Issues ouvertes »…) is ORDINARY content for the floor: widening the label
 * set is a product decision (which sections deserve head-priority), not a
 * drive-by. Differently labelled ⇒ `null` ⇒ historical path, byte for byte.
 */
function findBlocagesSection(lines: string[]): { start: number; end: number } | null {
  const start = lines.findIndex((line) => /^#{1,6}\s*(?:Blocages|Blockers)\b/i.test(line));
  if (start === -1) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^#{1,6}\s/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return { start, end };
}

/**
 * #4434 (04/11) — blockers share. « Kept whole » is bounded. On the 4 archived
 * roo-extensions statuses measured (02-04/11) the blockers section is the
 * largest one, 26-44 % of the status (8.4 KB, 46 lines, 39 % on the 21.7 KB
 * input of 04/11), with 0-1 of its lines marked REFUTE/RÉSOLU: the generator
 * copies every line forward, and a section the floor keeps whole makes the
 * others pay. When the floor runs, blocker lines leave first, but only while
 * the document is over the cap AND the section is over this share of the cap;
 * below the share the other sections pay as before.
 * `CONDENSE_BLOCKERS_MAX_SHARE_PCT=0` restores « Blocages kept whole »
 * (rollback lever, not a cruising mode). Read per call, like
 * DASHBOARD_FILL_WARN_PCT.
 */
function blockersMaxShare(): number | null {
  const raw = process.env.CONDENSE_BLOCKERS_MAX_SHARE_PCT;
  if (raw !== undefined && raw.trim() !== '' && Number(raw) === 0) return null;
  const pct = Number(raw);
  return Number.isFinite(pct) && pct > 0 ? Math.min(90, Math.max(10, pct)) / 100 : 0.4;
}

/**
 * Drop order of a blocker line, lowest first: a line marked REFUTE/RÉSOLU in
 * capitals, plural included (#4082: refuted lines are declassed; « NON
 * RÉSOLU » / « PAS RÉSOLU » say the opposite and are not), then an undated
 * line (#4082: not reliable; a stamp outside day 1-31 / month 1-12 counts as
 * undated), then dated lines by their `[vérifié JJ/MM HH:MMZ]` stamp, oldest
 * first (the time is optional). The stamp has no year: a month later than the
 * current one is read as last year's.
 *
 * No marker line replaces the dropped blockers: the next generation pass would
 * copy it forward, and it would enter the very ratchet this share breaks. The
 * floor's « … N lignes omises » head marker and the pass archive (full status
 * from before condensation) carry the omission.
 */
export function blockerDropRank(line: string, now: Date = new Date()): number {
  // The negator (NON / PAS) is a whole word, followed by any run of blanks
  // and dashes (NBSP, tab, `-`, `–`, `—` included) before the marker.
  // (Semantics shared with the budget pass via REFUTE_RESOLU_MARKER_RE, #4434 09/11.)
  if (REFUTE_RESOLU_MARKER_RE.test(line)) {
    return Number.NEGATIVE_INFINITY;
  }
  const m = /\[v[ée]rifi[ée]e?\s+(\d{1,2})\/(\d{1,2})(?:\s+(\d{1,2}):(\d{2})Z?)?/i.exec(line);
  if (!m) return Number.MIN_SAFE_INTEGER;
  const day = Number(m[1]);
  const month = Number(m[2]);
  if (day < 1 || day > 31 || month < 1 || month > 12) return Number.MIN_SAFE_INTEGER;
  const hh = m[3] !== undefined ? Number(m[3]) : 0;
  const mm = m[4] !== undefined ? Number(m[4]) : 0;
  const yearOffset = month > now.getUTCMonth() + 1 ? -1 : 0;
  return (((yearOffset * 13 + month) * 32 + day) * 24 + hh) * 60 + mm;
}

/**
 * #4434 (04/11) — section-aware floor: trim INSIDE sections, never drop one whole.
 *
 * Measured on ai-01 on 04/11: 7/7 status passes ended on the deterministic floor.
 * The cloud fallback returned 18.8 KB against the 15 KB cap. The block path then
 * kept the lead heading, the « Blocages » section and the tail, so everything in
 * between vanished whole: Résumé, État des systèmes, Décisions actées
 * (`… 24 lignes omises`). The next pass inherits that amputated status, which
 * makes the loss permanent: the floor first threw away the long-term memory the
 * status exists to carry.
 *
 * This path never drops a heading line. The « Blocages » section (same label
 * contract as findBlocagesSection) loses lines first, and only down to its
 * share (see blockersMaxShare above); below the share it is not a candidate.
 * The document's last non-blank line is always kept (the recency contract of
 * the paths below). The bytes come out of the
 * section that is currently largest, one body line at a time, topmost line
 * first, so a bloated section pays before a short one. On a tie the later
 * section pays, which protects the head.
 *
 * Returns null, and the caller falls back to the block/historical paths, in two
 * cases: the text is not sectioned (fewer than 2 headings), or the protected
 * skeleton (headings + blockers + last line) does not fit on its own.
 */
export function truncateBySections(text: string, maxSizeBytes: number, label: string): string | null {
  const lines = text.split('\n');
  const headingIdx: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^#{1,6}\s/.test(lines[i])) headingIdx.push(i);
  }
  if (headingIdx.length < 2) return null;

  const blocages = findBlocagesSection(lines);
  // The recency contract protects the last line that carries text: with a
  // trailing newline the array ends on '' and the real last line would
  // otherwise become a candidate.
  let lastIdx = lines.length - 1;
  while (lastIdx > 0 && lines[lastIdx].trim() === '') lastIdx--;
  const keep = new Array<boolean>(lines.length).fill(true);
  // #5930 (3): a bullet carrying [ASK-USER], [DEGRADED] or [BLOCKED] is never a
  // cut candidate here, in any section — the blockers section was spared, the
  // marked bullet elsewhere was not.
  const markerProtected = markerProtectedLines(lines);
  let size = Buffer.byteLength(text, 'utf8');

  // Blockers share: drop blocker lines in blockerDropRank order while the
  // document is over the cap and the section body is over its share — never
  // more than the cap needs. Equal ranks go topmost first; the document's last
  // non-blank line is never a candidate. A marker-protected line is skipped.
  let blockersTrimmed = 0;
  const share = blockersMaxShare();
  if (blocages && share !== null) {
    const shareBytes = Math.floor(maxSizeBytes * share);
    const body: number[] = [];
    let blockBytes = 0;
    for (let i = blocages.start + 1; i < Math.min(blocages.end, lastIdx); i++) {
      blockBytes += Buffer.byteLength(lines[i], 'utf8') + 1;
      if (lines[i].trim() !== '') body.push(i);
    }
    if (blockBytes > shareBytes) {
      const now = new Date();
      // -Infinity - -Infinity is NaN, which is falsy: the index decides.
      const order = body
        .map((i) => ({ i, rank: blockerDropRank(lines[i], now) }))
        .sort((a, b) => (a.rank - b.rank) || (a.i - b.i));
      for (const { i } of order) {
        if (markerProtected.has(i)) continue;
        if (blockBytes <= shareBytes || size <= maxSizeBytes) break;
        const cost = Buffer.byteLength(lines[i], 'utf8') + 1;
        keep[i] = false;
        blockBytes -= cost;
        size -= cost;
        blockersTrimmed++;
      }
    }
  }
  // Removable ranges [next, to): the body lines of every section except
  // « Blocages », plus any preamble before the first heading. The last line of
  // the document is never removable. A marker-protected line (#5930 (3)) is
  // never removable either and does not count in the segment's reclaimable
  // bytes, so a marked bullet in a section never makes that section "largest".
  const segments: Array<{ next: number; to: number; bytes: number; protected: boolean }> = [];
  const pushSegment = (from: number, to: number, protectedSection = false) => {
    const end = Math.min(to, lastIdx);
    let segBytes = 0;
    let removable = 0;
    for (let i = from; i < end; i++) {
      if (markerProtected.has(i)) continue;
      segBytes += Buffer.byteLength(lines[i], 'utf8') + 1;
      removable++;
    }
    if (removable > 0) segments.push({ next: from, to: end, bytes: segBytes, protected: protectedSection });
  };
  if (headingIdx[0] > 0) pushSegment(0, headingIdx[0]);
  for (let k = 0; k < headingIdx.length; k++) {
    if (blocages && headingIdx[k] === blocages.start) continue;
    const to = k + 1 < headingIdx.length ? headingIdx[k + 1] : lines.length;
    const heading = lines[headingIdx[k]].replace(/^#{1,6}\s*/, '').trim()
      .normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
    const protect = label === 'Summary' && process.env.CONDENSE_SUMMARY_TRANSVERSE_LAST !== '0'
      && heading === 'etats transverses';
    pushSegment(headingIdx[k] + 1, to, protect);
  }
  const advancePastProtected = (seg: { next: number; to: number }) => {
    while (seg.next < seg.to && markerProtected.has(seg.next)) seg.next++;
  };
  for (const seg of segments) advancePastProtected(seg);

  // Dropping one line removes the line and one separator, because at least the
  // two headings always remain: size accounting stays exact at the byte.
  while (size > maxSizeBytes) {
    let pick = -1;
    const ordinaryRemain = segments.some(s => !s.protected && s.next < s.to);
    for (let s = 0; s < segments.length; s++) {
      if (segments[s].next >= segments[s].to || (ordinaryRemain && segments[s].protected)) continue;
      if (pick === -1 || segments[s].bytes >= segments[pick].bytes) pick = s;
    }
    if (pick === -1) return null; // the protected skeleton alone is over the cap
    const seg = segments[pick];
    const cost = Buffer.byteLength(lines[seg.next], 'utf8') + 1;
    keep[seg.next] = false;
    seg.next++;
    advancePastProtected(seg);
    seg.bytes -= cost;
    size -= cost;
  }

  const out = lines.filter((_, i) => keep[i]).join('\n');
  logger.info(`Section-aware truncation kept every section heading for ${label}`, {
    originalBytes: Buffer.byteLength(text, 'utf8'),
    truncatedBytes: Buffer.byteLength(out, 'utf8'),
    limitBytes: maxSizeBytes,
    sections: headingIdx.length,
    blockersSectionPresent: blocages !== null,
    blockersTrimmed,
    linesRemoved: lines.length - out.split('\n').length,
  });
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// #4434 (09/11) — passe de budget de statut déterministe, sans LLM.
//
// Mesuré par ai-01 le 09/11 (commentaire c.6739556626) : le générateur dépasse
// le budget par section du prompt DANS CHAQUE section (×1,4 à ×6,8 — un nombre
// dans le prompt ne lie pas le modèle), et les sections protégées de la perte
// (« JAMAIS sacrifiées », silence ≠ obsolescence) ne peuvent plus que croître
// sous un plafond d'octets fixe : 7 passes sur 8 finissaient au plancher. Cette
// passe court ENTRE generateStatusUpdate et condenseTextIfTooLarge — avant le
// plafond, donc AVANT que la seule issue ne soit la perte :
//   1. Blocages — les lignes marquées RÉSOLU/REFUTE de plus de 24 h partent
//      (règle #4082 : 24 h d'affichage suffisent à les voir). Un blocage actif
//      n'est JAMAIS coupé, et une ligne marquée sans date lisible reste (on ne
//      retire que ce qu'on sait âgé).
//   2. Sections sur budget en mots — les puces ENTIÈRES (jamais coupées au
//      milieu) partent vers l'archive de la passe, verbatim : rien n'est
//      supprimé, « silence ≠ obsolescence » tient parce que l'entrée reste
//      lisible dans l'archive. Les puces portant le marqueur de date le plus
//      ancien partent d'abord (`JJ/MM`, `[vérifié …]`) ; les non datées sortent
//      par la queue de la section. On s'arrête dès que la section est revenue
//      sous budget, et une section n'est jamais vidée (au moins une puce reste).
// Le plancher par sections (04/11, truncateBySections ci-dessus) reste le
// dernier recours en OCTETS : cette passe en réduit le besoin en MOTS.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Shared #4082 marker semantics: REFUTE/RÉSOLU in capitals (plurals and
 * feminines included), unless negated by a whole-word NON/PAS followed by any
 * run of blanks and dashes. One source of truth for the floor's drop ranking
 * and the budget pass's retirement — the two must not drift apart.
 */
const REFUTE_RESOLU_MARKER_RE =
  /(?:^|[^A-Za-zÀ-ÿ])(?<!(?:^|[^A-Za-zÀ-ÿ])(?:[Nn][Oo][Nn]|[Pp][Aa][Ss])[\s\-\u2010-\u2015]+)(?:REFUT[EÉ]E?S?|R[EÉ]SOLUE?S?)(?![A-Za-zÀ-ÿ])/;

/** Une puce markdown est une ligne commençant par `- ` ou `* ` suivi de texte. */
const STATUS_BULLET_RE = /^\s*[-*]\s+\S/;

/**
 * Puce de PREMIER niveau (non indentée) — départ de bloc pour les sections
 * `topLevelBlocks` (#4434 C1, review 11/11) : un blocage parent et ses
 * sous-puces indentées forment UN seul bloc. STATUS_BULLET_RE matche aussi les
 * puces indentées (`\s*` initial) : s'en servir comme départ de bloc sur
 * Blocages séparait le parent daté de ses sous-puces non datées — le parent
 * partait seul (classement « anciennement vérifié d'abord ») et le détail
 * restait orphelin dans le statut vivant (motif réel : statuts Argumentum).
 */
const TOP_LEVEL_BULLET_RE = /^[-*]\s+\S/;

/**
 * #5930 (3, ai-01 30/12) — marqueurs qu'aucune coupe déterministe ne retire :
 * une puce qui porte `[ASK-USER]`, `[DEGRADED]` ou `[BLOCKED]` est le signal
 * opérationnel qu'un lecteur attend (entrée du registre, environnement dégradé,
 * lane bloquée). La coupe protégeait déjà la section « Blocages » ; une puce
 * marquée dans une AUTRE section partait encore avec le retrait de puces
 * (`trimBulletsToCap`) comme avec la coupe mécanique (`truncateBySections`).
 * Même contrat que findBlocagesSection : les marqueurs de la flotte s'écrivent
 * en capitales entre crochets.
 */
export const PROTECTED_MARKER_RE = /\[(?:ASK-USER|DEGRADED|BLOCKED)\]/;

/** Vrai quand la ligne porte un marqueur protégé (#5930 (3)). */
export function isMarkerProtectedLine(line: string): boolean {
  return PROTECTED_MARKER_RE.test(line);
}

/**
 * #5930 (3) — indices des lignes qu'une coupe ne retire pas : une puce
 * marquée est un BLOC (puce de premier niveau + ses lignes de suite jusqu'à la
 * ligne vide, le titre ou la puce suivante) et le bloc est protégé entier —
 * retirer la seule puce marquée orphelinerait sa suite. Une ligne marquée hors
 * de tout bloc (ligne simple du registre) est protégée seule. Les titres ne
 * sont jamais retirés par les coupes : inutile de les compter ici.
 */
export function markerProtectedLines(lines: string[]): Set<number> {
  const out = new Set<number>();
  const isHeading = (line: string): boolean => /^#{1,6}\s/.test(line);
  let i = 0;
  while (i < lines.length) {
    if (TOP_LEVEL_BULLET_RE.test(lines[i])) {
      let end = i;
      while (end + 1 < lines.length) {
        const next = lines[end + 1];
        if (next.trim() === '' || isHeading(next) || TOP_LEVEL_BULLET_RE.test(next)) break;
        end++;
      }
      let marked = false;
      for (let k = i; k <= end; k++) if (isMarkerProtectedLine(lines[k])) { marked = true; break; }
      if (marked) for (let k = i; k <= end; k++) out.add(k);
      i = end + 1;
    } else {
      if (isMarkerProtectedLine(lines[i])) out.add(i);
      i++;
    }
  }
  return out;
}

/** Mots d'une puce : le marqueur de puce ne compte pas (mesure ai-01 09/11 : « les mots des puces »). */
function countBulletWords(line: string): number {
  return line.replace(/^\s*[-*]\s+/, '').split(/\s+/).filter(Boolean).length;
}

/**
 * Budgets par section en mots — SOURCE UNIQUE #4434 (suite ms#1712) : le bloc
 * « BUDGET PAR SECTION » du prompt de generateStatusUpdate est DÉRIVÉ de cette
 * table via statusBudgetPromptLines(), et les tests verrouillent la parité —
 * les trois copies d'origine (prompt littéral, table, attentes de test)
 * dérivaient en silence. La passe déterministe applique ce que le prompt
 * demande et que le modèle dépasse.
 * « Blocages structurels » y figure depuis #4434 résiduel C1 (ai-01, 11/11) :
 * sans plafond, la section mesurait 833 mots / 57 puces actives sur
 * workspace-CoursIA (65 % du statut) et le fallback ne convergait plus sous le
 * plafond d'octets — plancher systématique (4/10 non-convergences C1). Son
 * budget est volontairement le plus large de la table (300 mots ≈ 20 puces) :
 * les blocages les plus récemment vérifiés restent dans le statut, l'excédent
 * part verbatim à l'archive #4434 par la même passe (rien n'est supprimé), et
 * la retraite RÉSOLU/REFUTE > 24 h s'applique toujours avant le budget.
 * Contrat de libellé (même philosophie que findBlocagesSection) : seuls ces
 * libellés canoniques ouvrent le droit au déplacement — une section portant le
 * même contenu sous un autre libellé est un contenu ordinaire, hors passe.
 */
export const STATUS_SECTION_WORD_BUDGETS: ReadonlyArray<{
  name: string;
  test: RegExp;
  budget: number;
  /** Guidage de rédaction porté par la ligne du prompt (aucun rôle dans la passe). */
  hint?: string;
  /**
   * Départ de bloc sur puce de PREMIER niveau uniquement, l'extension avale
   * les sous-puces indentées (parent + enfants = UN bloc déplacé ensemble).
   * #4434 C1 (review 11/11) : sans lui, un parent daté partait seul et ses
   * sous-puces non datées restaient orphelines dans le statut vivant.
   */
  topLevelBlocks?: boolean;
}> = [
  // La frontière est `(?![A-Za-zÀ-ÿ])` et non `\b` : le \b de JS est défini
  // sur [A-Za-z0-9_] — après un caractère accentué (« Résumé »), il n'existe
  // pas (mesuré : la section Résumé n'était jamais appariée avec \b).
  { name: 'Résumé', test: /^#{1,6}\s*R[ée]sum[ée](?![A-Za-zÀ-ÿ])/i, budget: 40 },
  { name: 'État des systèmes', test: /^#{1,6}\s*État des syst[èe]mes(?![A-Za-zÀ-ÿ])/i, budget: 100, hint: 'une ligne par entité, dernier état connu' },
  { name: 'Décisions actées', test: /^#{1,6}\s*D[ée]cisions act[ée]es(?![A-Za-zÀ-ÿ])/i, budget: 90 },
  { name: 'Blocages structurels', test: /^#{1,6}\s*Blocages structur(?:els|es)(?![A-Za-zÀ-ÿ])/i, budget: 300, hint: 'une ligne par blocage actif, ≤ 25 mots par ligne', topLevelBlocks: true },
  { name: 'Livrables récents', test: /^#{1,6}\s*Livrables r[ée]cents(?![A-Za-zÀ-ÿ])/i, budget: 55, hint: 'synthèse par thème' },
  { name: 'En cours', test: /^#{1,6}\s*En cours(?![A-Za-zÀ-ÿ])/i, budget: 60 },
  { name: 'Métriques de référence', test: /^#{1,6}\s*M[ée]triques de r[ée]f[ée]rence(?![A-Za-zÀ-ÿ])/i, budget: 85 },
  { name: 'Patterns appris', test: /^#{1,6}\s*Patterns appris(?![A-Za-zÀ-ÿ])/i, budget: 55 }
];

/**
 * Lignes « - {section} : ≤ N mots » du bloc budget du prompt, dérivées de la
 * table ci-dessus (source unique #4434, suite ms#1712). Appelée à l'intérieur
 * du template de generateStatusUpdate — jamais au niveau module : la table est
 * déclarée plus bas dans le fichier, un accès au chargement lèverait la TDZ.
 */
export function statusBudgetPromptLines(): string[] {
  return STATUS_SECTION_WORD_BUDGETS.map(
    (d) => `- ${d.name} : ≤ ${d.budget} mots${d.hint ? ` (${d.hint})` : ''}`
  );
}

/** RÉSOLU/REFUTE : 24 h d'affichage suffisent (règle #4082, spec #4434 09/11). */
const STALE_MARKER_MS = 24 * 60 * 60 * 1000;

/**
 * Date portée par un marqueur RÉSOLU/REFUTE : premier JJ/MM (heure optionnelle)
 * ou ISO après le marqueur. Null quand la ligne n'en porte pas — l'appelant
 * garde alors la ligne (on ne retire que ce qu'on sait âgé). L'année d'un
 * JJ/MM suit l'heurétique du plancher (mois futur = année passée) ; un tampon
 * futur reste daté du futur et ne franchit donc jamais les 24 h.
 */
function staleMarkerDate(line: string, now: Date): Date | null {
  const marker = REFUTE_RESOLU_MARKER_RE.exec(line);
  if (!marker) return null;
  const rest = line.slice(marker.index + marker[0].length);
  const iso = /(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/.exec(rest);
  if (iso) {
    const [, y, mo, d, hh, mm] = iso;
    const month = Number(mo); const day = Number(d);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    return new Date(Date.UTC(Number(y), month - 1, day, Number(hh ?? 0), Number(mm ?? 0)));
  }
  const dm = /(\d{1,2})\/(\d{1,2})(?:\s+(\d{1,2}):(\d{2})Z?)?/.exec(rest);
  if (!dm) return null;
  const day = Number(dm[1]); const month = Number(dm[2]);
  if (day < 1 || day > 31 || month < 1 || month > 12) return null;
  const year = now.getUTCFullYear() - (month > now.getUTCMonth() + 1 ? 1 : 0);
  return new Date(Date.UTC(year, month - 1, day, Number(dm[3] ?? 0), Number(dm[4] ?? 0)));
}

/**
 * Rang du marqueur de date LE PLUS ANCIEN d'une puce (`[vérifié JJ/MM …]`,
 * tampon `JJ/MM` nu — la spec cite les deux). MIN_SAFE_INTEGER si non datée.
 * Mêmes unités que blockerDropRank : comparables, épinglees par les mêmes tests.
 */
function oldestStampRank(line: string, now: Date): number {
  const re = /(\d{1,2})\/(\d{1,2})(?:\s+(\d{1,2}):(\d{2})Z?)?/g;
  let best = Number.MIN_SAFE_INTEGER;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null) {
    const day = Number(m[1]); const month = Number(m[2]);
    if (day < 1 || day > 31 || month < 1 || month > 12) continue;
    const hh = m[3] !== undefined ? Number(m[3]) : 0;
    const mm = m[4] !== undefined ? Number(m[4]) : 0;
    const yearOffset = month > now.getUTCMonth() + 1 ? -1 : 0;
    const rank = (((yearOffset * 13 + month) * 32 + day) * 24 + hh) * 60 + mm;
    if (best === Number.MIN_SAFE_INTEGER || rank < best) best = rank;
  }
  return best;
}

/** Puce déplacée hors budget d'une section (verbatim, jamais coupée — une puce multi-lignes part en bloc, suite ms#1712). */
export interface StatusBudgetSectionMove {
  section: string;
  moved: number;
  bullets: string[];
}

/** Résultat de la passe de budget #4434 — la télémétrie vit dedans. */
export interface StatusBudgetPassResult {
  status: string;
  bytesBefore: number;
  bytesAfter: number;
  moved: StatusBudgetSectionMove[];
  /** Lignes de blocages RÉSOLU/REFUTE retirées (> 24 h), verbatim pour l'archive. */
  retiredBlockerLines: string[];
}

/**
 * #4434 (09/11) — passe de budget déterministe du statut, sans LLM. Pure et
 * testable : aucun log, aucun I/O ; l'appelant télémètre et archive.
 */
export function enforceStatusBudget(status: string, now: Date = new Date()): StatusBudgetPassResult {
  // #5106 R2 (arbitrage coordinateur 06/12) — the deterministic pass re-emits a
  // status and moves whole bullets into its archive section with NO LLM in
  // between, so a hub failover banner already in the input status survives every
  // reflow between two LLM condensations. Strip it on the pass's own input: both
  // the re-emitted status and the moved bullets derive from `lines` below, so one
  // call here cleans both, at every call site (success path + kept-status
  // fallback). Also drop the two measured model-identity preambles, but only when
  // they precede a level-2 status heading; preserve refusal/omission markers and
  // arbitrary leading content. Banner-free inputs stay byte-identical, so budget
  // accounting is unchanged for ordinary statuses.
  status = stripFailoverNotice(status).content;
  const statusLines = status.split('\n');
  const statusHeading = statusLines.findIndex(line => /^##\s/.test(line));
  if (statusHeading > 0) {
    // #5106 R2 (review ai-01 07/12) — the identity preamble is ONE paragraph, not a
    // prefix. The first cut (slice from the first heading) also removed legitimate
    // leading content — the #2719/#3962 refusal/omission marker a kept status may
    // open with. Remove only the identity paragraph itself (the matching line
    // through the blank line that closes it) and keep every other leading line.
    const preHeading = statusLines.slice(0, statusHeading);
    const kept = stripModelIdentityParagraphs(preHeading);
    if (kept.length !== preHeading.length) {
      status = [...kept, ...statusLines.slice(statusHeading)].join('\n');
    }
  }
  const bytesBefore = Buffer.byteLength(status, 'utf8');
  const lines = status.split('\n');
  const headingIdx: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^#{1,6}\s/.test(lines[i])) headingIdx.push(i);
  }
  const sectionEnd = (start: number): number => {
    for (const h of headingIdx) if (h > start) return h;
    return lines.length;
  };
  const removeIdx = new Set<number>();
  const retiredBlockerLines: string[] = [];
  const moved: StatusBudgetSectionMove[] = [];

  // 1 — Blocages : retraite des lignes RÉSOLU/REFUTE de plus de 24 h. Un
  // marqueur sans date lisible reste (on ne retire que ce qu'on sait âgé) ;
  // « NON/PAS RÉSOLU » est un blocage ACTIF et ne sort jamais d'ici.
  const blocages = findBlocagesSection(lines);
  if (blocages) {
    for (let i = blocages.start + 1; i < blocages.end; i++) {
      const when = staleMarkerDate(lines[i], now);
      if (when !== null && now.getTime() - when.getTime() > STALE_MARKER_MS) {
        removeIdx.add(i);
        retiredBlockerLines.push(lines[i]);
      }
    }
  }

  // 2 — sections sur budget : puces ENTIÈRES déplacées, jamais coupées. Une
  // puce multi-lignes (suite non vide — ni puce ni titre — sous la ligne
  // « - ») est un BLOC : déplacer la seule ligne marquée orphelinerait sa
  // suite dans la section — le bloc part entier, mots et rang daté compris
  // (suite ms#1712). Une puce imbriquée reste une puce à part entière —
  // SAUF pour « Blocages structurels » (topLevelBlocks, review 11/11) : un
  // blocage et ses sous-puces forment un SEUL bloc, déplacer le parent seul
  // orphelinerait le détail qu'il porte (statuts réels à sous-puces, Argumentum
  // 10/11). Une sous-puce sans parent ouvert n'ouvre pas de bloc : jamais
  // comptée, jamais déplacée.
  for (const def of STATUS_SECTION_WORD_BUDGETS) {
    const start = lines.findIndex((l) => def.test.test(l));
    if (start === -1) continue;
    const end = sectionEnd(start);
    const isBlockStart = def.topLevelBlocks
      ? (l: string) => TOP_LEVEL_BULLET_RE.test(l)
      : (l: string) => STATUS_BULLET_RE.test(l);
    const blocks: { first: number; last: number; words: number }[] = [];
    let words = 0;
    for (let i = start + 1; i < end; i++) {
      if (!isBlockStart(lines[i])) continue;
      let last = i;
      while (last + 1 < end && lines[last + 1].trim() !== ''
        && !isBlockStart(lines[last + 1]) && !/^#{1,6}\s/.test(lines[last + 1])) {
        last++;
      }
      // Déjà retirée à l'étape 1 (RÉSOLU/REFUTE > 24 h — possible depuis que
      // « Blocages structurels » porte un budget) : ni comptée, ni re-déplacée
      // — comptée elle gonflerait le déficit, déplacée elle atterrirait en
      // DOUBLON dans l'archive (une fois retirée, une fois déplacée).
      if (removeIdx.has(i)) { i = last; continue; }
      const blockWords = lines.slice(i, last + 1).reduce((a, l) => a + countBulletWords(l), 0);
      blocks.push({ first: i, last, words: blockWords });
      words += blockWords;
      i = last;
    }
    if (words <= def.budget || blocks.length <= 1) continue;
    // Datées d'abord (la plus ancienne en tête ; à égalité, la plus haute),
    // puis non datées par la QUEUE de la section (spec 09/11).
    const ranked = blocks
      .map((b) => ({ b, rank: oldestStampRank(lines.slice(b.first, b.last + 1).join('\n'), now) }))
      .sort((x, y) => (x.rank - y.rank) || (x.b.first - y.b.first));
    const order = [
      ...ranked.filter((r) => r.rank !== Number.MIN_SAFE_INTEGER),
      ...ranked.filter((r) => r.rank === Number.MIN_SAFE_INTEGER).reverse()
    ];
    const sectionMoved: string[] = [];
    for (const { b } of order) {
      if (words <= def.budget) break; // revenu sous budget : stop immédiat
      if (blocks.length - sectionMoved.length <= 1) break; // jamais vider une section
      for (let i = b.first; i <= b.last; i++) removeIdx.add(i);
      sectionMoved.push(lines.slice(b.first, b.last + 1).join('\n'));
      words -= b.words;
    }
    if (sectionMoved.length > 0) {
      moved.push({ section: def.name, moved: sectionMoved.length, bullets: sectionMoved });
    }
  }

  if (removeIdx.size === 0) {
    return { status, bytesBefore, bytesAfter: bytesBefore, moved, retiredBlockerLines };
  }
  const out = lines.filter((_, i) => !removeIdx.has(i)).join('\n');
  return { status: out, bytesBefore, bytesAfter: Buffer.byteLength(out, 'utf8'), moved, retiredBlockerLines };
}

/**
 * #4434 (09/11) — section d'archive de la passe : les puces déplacées et les
 * lignes retirées y atterrissent VERBATIM, lues sous leur section d'origine.
 * C'est la moitié « rien n'est supprimé » du contrat : le statut racine
 * n'hérite que du budget, l'archive porte la mémoire. Null quand la passe
 * n'a rien fait — pas de section fantôme dans l'archive.
 */
export function buildStatusBudgetArchiveSection(result: StatusBudgetPassResult, now: Date = new Date()): string | null {
  if (result.moved.length === 0 && result.retiredBlockerLines.length === 0) return null;
  const parts: string[] = ['## Statut — entrées sorties du budget (#4434)', ''];
  const movedSummary = result.moved.length > 0
    ? `puces déplacées — ${result.moved.map((m) => `${m.section} : ${m.moved}`).join(', ')}`
    : 'aucune puce déplacée';
  const retiredSummary = result.retiredBlockerLines.length > 0
    ? `${result.retiredBlockerLines.length} ligne(s) de blocages RÉSOLU/REFUTE retirée(s) (> 24 h)`
    : null;
  parts.push(`Passe déterministe du ${now.toISOString()} : ${result.bytesBefore} → ${result.bytesAfter} octets ; ${movedSummary}${retiredSummary ? ` ; ${retiredSummary}` : ''}.`);
  for (const m of result.moved) {
    parts.push('', `### ${m.section}`, m.bullets.join('\n'));
  }
  if (result.retiredBlockerLines.length > 0) {
    parts.push('', '### Blocages — lignes RÉSOLU/REFUTE retirées', result.retiredBlockerLines.join('\n'));
  }
  return parts.join('\n');
}

/**
 * Deterministic (non-LLM) truncation: keeps the most recent lines that fit within maxSizeBytes.
 * Used when LLM condensation fails (#2463 — status should never exceed its cap, even in fallback).
 *
 * #4434: the tail-only rule decapitates the head, and the head is exactly where
 * the « Blocages structurels » section lives — the block whose loss costs a
 * reader the most (it is what the readers act on). When such a section exists
 * and fits on its own, it is kept whole together with the document's lead
 * heading, and the remaining budget goes to the tail (recency contract kept).
 * Recency floor (#4434 review (a)): the historical path below NEVER drops the
 * last line — it hard-cuts it at byte level when it must — so the block path
 * owes the same contract. The last line is reserved FIRST; when even it cannot
 * be paid alongside the block, the block is what gets sacrificed (fall to the
 * historical path) rather than the last line.
 * No such heading, or a block that alone exceeds the cap (a truncated blockers
 * list would read as complete): historical tail-only path, unchanged.
 *
 * #4434 (04/11): a sectioned text (2+ headings) goes through truncateBySections
 * first, which trims inside sections instead of dropping the ones between the
 * lead and the blockers. The block and tail paths below now serve only
 * unsectioned text, and a skeleton that does not fit on its own.
 */
export function truncateToMaxSize(text: string, maxSizeBytes: number, label: string): string {
  const sizeBytes = Buffer.byteLength(text, 'utf8');
  if (sizeBytes <= maxSizeBytes) return text;

  const bySections = truncateBySections(text, maxSizeBytes, label);
  if (bySections !== null) return bySections;

  const lines = text.split('\n');

  const blocages = findBlocagesSection(lines);
  if (blocages) {
    const lead = blocages.start > 0 && /^#{1,6}\s/.test(lines[0]) ? [lines[0]] : [];
    const block = lines.slice(blocages.start, blocages.end);
    const kept = lead.concat(block).join('\n');
    const keptBytes = Buffer.byteLength(kept, 'utf8');
    // #4434 review (a) — recency floor. The tail loop starts at the LAST line
    // and breaks on the first line that does not fit: when the remaining
    // budget cannot pay even that line, `tail` stays empty and the last line
    // dies — a contract the historical path below never breaks (it hard-cuts
    // the last line rather than dropping it). Reserve the last line FIRST;
    // when it cannot be paid alongside the block, the guard below fails and
    // the historical path takes over, so the recency contract survives even
    // where the block does not. When the block runs to EOF it already ends
    // with the last line (lastCost = 0, guard degenerates to the size check).
    const lastIdx = lines.length - 1;
    const lastCost = lastIdx >= blocages.end ? Buffer.byteLength('\n' + lines[lastIdx], 'utf8') : 0;
    if (keptBytes + lastCost <= maxSizeBytes) {
      let usedBytes = keptBytes + lastCost;
      const tail: string[] = [];
      if (lastCost > 0) tail.unshift(lines[lastIdx]);
      for (let i = lastIdx - 1; i >= blocages.end; i--) {
        // Separator counted with the line: the cap is a byte cap, not a sum
        // of line lengths.
        const cost = Buffer.byteLength('\n' + lines[i], 'utf8');
        if (usedBytes + cost > maxSizeBytes) break;
        usedBytes += cost;
        tail.unshift(lines[i]);
      }
      const preserved = tail.length ? `${kept}\n${tail.join('\n')}` : kept;
      logger.info(`Deterministic truncation preserved the blockers section for ${label}`, {
        originalBytes: sizeBytes,
        truncatedBytes: Buffer.byteLength(preserved, 'utf8'),
        limitBytes: maxSizeBytes,
        blockerLines: block.length,
        tailLines: tail.length,
        linesRemoved: lines.length - preserved.split('\n').length,
      });
      return preserved;
    }
  }

  // Keep lines from the end (most recent) until we fit
  let result = '';
  for (let i = lines.length - 1; i >= 0; i--) {
    const candidate = lines.slice(i).join('\n');
    if (Buffer.byteLength(candidate, 'utf8') > maxSizeBytes) break;
    result = candidate;
  }

  // #2463: If even the last single line exceeds the cap (e.g. a single long line),
  // hard-truncate it (UTF-8 safe).
  if (!result) {
    const lastLine = lines[lines.length - 1] || '';
    // #4434: coupe EXACTE à l'octet (voir sliceSuffixToMaxBytes). Le diviseur
    // /3 qui précédait était la borne du pire cas : juste, mais il laissait
    // deux tiers du budget sur la table en ASCII. La garantie du plafond ne
    // change pas — elle devient seulement serrée au lieu de prudente.
    result = sliceSuffixToMaxBytes(lastLine, maxSizeBytes);
  }

  const truncated = result;
  logger.info(`Deterministic truncation applied to ${label}`, {
    originalBytes: sizeBytes,
    truncatedBytes: Buffer.byteLength(truncated, 'utf8'),
    limitBytes: maxSizeBytes,
    linesRemoved: lines.length - truncated.split('\n').length,
  });

  return truncated;
}

/**
 * #5930 (2) — light overshoot: how far above its cap a COMPLETE answer may sit
 * and still be brought under it by dropping whole bullets — no corrective or
 * tighter pass, no new model call. Measured on po-2026's RSM logs (180 over-cap
 * answers, 22-29/12, all on the 5 KB summary cap: 70 primary + 110 corrective):
 * ratio quantiles p10 1.04, p20 1.10, p25 1.14, p50 1.32, p75 1.68, max 3.04.
 * 37 answers (21 %) sit at or below 1.10 — the issue's own case (5.2 KB for a
 * 5 KB cap = 1.04) included, with its 5.1-5.5 KB neighbours. Above 1.10 the
 * excess is >= 0.5 KB at that cap and whole-bullet removal starts to cut real
 * content: there the corrective / tighter passes keep their turn.
 */
export const LIGHT_OVERSHOOT_MAX_RATIO = 1.10;

/** True when `sizeBytes` overshoots `maxSizeBytes` by at most the light margin. */
export function isLightCapOvershoot(sizeBytes: number, maxSizeBytes: number): boolean {
  return sizeBytes > maxSizeBytes && sizeBytes <= Math.floor(maxSizeBytes * LIGHT_OVERSHOOT_MAX_RATIO);
}

/**
 * #5930 (2) — bring a slightly over-cap text under its cap by dropping WHOLE
 * bullets, section headings intact, with NO LLM call. Returns the trimmed text
 * (prefixed by the floor's own `... N lignes omises` head marker, its bytes
 * budgeted inside the cap — same contract as truncateWithOmissionMarker), or
 * null when whole bullets cannot bring the text under the cap: the caller then
 * keeps its historical path (corrective/tighter pass, then the floor).
 *
 * Rules, each pinned by a test:
 * - A BLOCK is a top-level bullet (`- `/`* `) plus its continuation lines
 *   (plain text or indented sub-bullets): a block leaves whole, a sub-bullet is
 *   never orphaned.
 * - Headings never leave; a section never loses its LAST block; the document
 *   keeps its last non-blank line (the recency anchor the floor protects).
 * - The blockers section (findBlocagesSection) is not a trim source: it is the
 *   operational core the floor already protects.
 * - A block carrying [ASK-USER], [DEGRADED] or [BLOCKED] is never a trim source
 *   either, even in another section (#5930 (3), ai-01 30/12).
 * - The largest section pays first (ties: the later section); within a section,
 *   dated blocks go before undated ones, oldest stamp first (oldestStampRank),
 *   then undated blocks from the tail — the ordering enforceStatusBudget uses.
 * - Nothing removable (prose, or protected blocks alone over the cap) returns
 *   null rather than a partial or a truncated line.
 */
export function trimBulletsToCap(text: string, maxSizeBytes: number, now: Date = new Date()): string | null {
  if (Buffer.byteLength(text, 'utf8') <= maxSizeBytes) return text;
  const lines = text.split('\n');
  // The marker's own width grows with the digit count: rerun until the count
  // stabilises, like truncateWithOmissionMarker (a wider count only shrinks
  // the body budget).
  let removed = 0;
  let body: string | null = null;
  for (let pass = 0; pass < 4; pass++) {
    const reserve = removed > 0 ? Buffer.byteLength(`… ${removed} lignes omises\n`, 'utf8') : 0;
    body = dropWholeBulletBlocks(lines, Math.max(0, maxSizeBytes - reserve), now);
    if (body === null) return null;
    const nextRemoved = lines.length - body.split('\n').length;
    if (nextRemoved === removed) break;
    removed = nextRemoved;
  }
  if (body === null || removed === 0) return null;
  const out = `… ${removed} lignes omises\n${body}`;
  return Buffer.byteLength(out, 'utf8') <= maxSizeBytes ? out : null;
}

/** One bullet block: a top-level bullet line plus its continuation lines. */
interface BulletBlock {
  first: number;
  last: number;
  /** #5930 (3): one of its lines carries [ASK-USER], [DEGRADED] or [BLOCKED]. */
  protectedMarker: boolean;
}

/**
 * #5930 (2) — the deterministic core of trimBulletsToCap: drop whole blocks (in
 * the documented order) until `lines` fits `budget` bytes. Null when the budget
 * cannot be met by dropping blocks.
 */
function dropWholeBulletBlocks(lines: string[], budget: number, now: Date): string | null {
  let size = Buffer.byteLength(lines.join('\n'), 'utf8');
  if (size <= budget) return lines.join('\n');
  const isHeading = (line: string): boolean => /^#{1,6}\s/.test(line);

  // Sections: a heading opens one (it runs to the next heading); a preamble
  // before the first heading is a section of its own.
  const headingIdx: number[] = [];
  for (let i = 0; i < lines.length; i++) if (isHeading(lines[i])) headingIdx.push(i);
  const sections: Array<{ first: number; last: number }> = [];
  if (headingIdx.length === 0) sections.push({ first: 0, last: lines.length });
  else {
    if (headingIdx[0] > 0) sections.push({ first: 0, last: headingIdx[0] });
    headingIdx.forEach((h, k) => sections.push({ first: h, last: k + 1 < headingIdx.length ? headingIdx[k + 1] : lines.length }));
  }

  // Recency anchor: the last non-blank line of the document stays.
  let lastNonBlank = lines.length - 1;
  while (lastNonBlank > 0 && lines[lastNonBlank].trim() === '') lastNonBlank--;
  const blocages = findBlocagesSection(lines);

  const blocksOf = (s: number): BulletBlock[] => {
    const { first, last } = sections[s];
    if (blocages && first === blocages.start) return [];
    const blocks: BulletBlock[] = [];
    let i = isHeading(lines[first]) ? first + 1 : first;
    for (; i < last; i++) {
      if (!TOP_LEVEL_BULLET_RE.test(lines[i])) continue;
      let end = i;
      while (end + 1 < last) {
        const next = lines[end + 1];
        if (next.trim() === '' || isHeading(next) || TOP_LEVEL_BULLET_RE.test(next)) break;
        end++;
      }
      blocks.push({ first: i, last: end, protectedMarker: lines.slice(i, end + 1).some(isMarkerProtectedLine) });
      i = end;
    }
    return blocks;
  };

  // Largest section first (ties: the later one).
  const sectionBytes = sections.map(s => Buffer.byteLength(lines.slice(s.first, s.last).join('\n'), 'utf8'));
  const order = sections.map((_, s) => s).sort((a, b) => sectionBytes[b] - sectionBytes[a] || b - a);

  const dropped = new Set<number>();
  for (const s of order) {
    if (size <= budget) break;
    const blocks = blocksOf(s);
    if (blocks.length < 2) continue; // a section never loses its last block
    const anchors = blocks.filter(b => b.last >= lastNonBlank).length;
    let maxDrops = blocks.length - Math.max(1, anchors);
    if (maxDrops <= 0) continue;
    const candidates = blocks.filter(b => b.last < lastNonBlank
      && !b.protectedMarker);
    const rankOf = (b: BulletBlock): number => oldestStampRank(lines[b.first], now);
    candidates.sort((a, b) => {
      const ra = rankOf(a); const rb = rankOf(b);
      const aDated = ra !== Number.MIN_SAFE_INTEGER;
      const bDated = rb !== Number.MIN_SAFE_INTEGER;
      if (aDated !== bDated) return aDated ? -1 : 1;
      return aDated ? ra - rb : b.first - a.first;
    });
    for (const b of candidates) {
      if (size <= budget || maxDrops <= 0) break;
      for (let i = b.first; i <= b.last; i++) {
        if (dropped.has(i)) continue;
        dropped.add(i);
        size -= Buffer.byteLength(lines[i], 'utf8') + 1; // its line + the newline after it
      }
      maxDrops--;
    }
  }
  if (size > budget || dropped.size === 0) return null;
  return lines.filter((_, i) => !dropped.has(i)).join('\n');
}

/**
 * #4434 review (b): the deterministic floor returns a document that LOOKS
 * complete — nothing in it says lines were dropped, and a reader cannot tell
 * a truncated status from a whole one. Wrap the floor with an omission marker
 * budgeted exactly like the #2719 status marker (see the `markerBytes`
 * reservation at its call site): the marker's own bytes are reserved from the
 * cap, the floor runs on the reduced budget, the marker is prepended — so
 * marker + truncated body ≤ cap stays a hard invariant.
 *
 * The omitted-line count depends on the budget, and the budget depends on the
 * marker's byte length, which depends on the count: the loop re-runs the floor
 * until the count stabilizes (a wider count only shrinks the floor budget by
 * its own digit growth, so it converges in a couple of passes). No lines
 * dropped (e.g. a single oversized line, hard-cut in place) ⇒ no marker: the
 * output is then literally true.
 */
export function truncateWithOmissionMarker(text: string, maxSizeBytes: number, label: string): string {
  if (Buffer.byteLength(text, 'utf8') <= maxSizeBytes) return text;
  const originalLines = text.split('\n').length;
  let removed = 0;
  let truncated = text;
  for (let pass = 0; pass < 4; pass++) {
    const marker = `… ${removed} lignes omises`;
    const markerBytes = Buffer.byteLength(`${marker}\n`, 'utf8');
    const next = truncateToMaxSize(text, Math.max(0, maxSizeBytes - markerBytes), label);
    const nextRemoved = originalLines - next.split('\n').length;
    truncated = next;
    if (nextRemoved === removed) break;
    removed = nextRemoved;
  }
  if (removed === 0) return truncated;
  return `… ${removed} lignes omises\n${truncated}`;
}

/**
 * #4872 (review ai-01 30/11, decision 2): marker of an output that is a completion
 * CUT by the model's own output budget — the text stops where the budget ran out.
 * Modeled on `… N lignes omises`, and placed first for the same reason: the reader
 * must see it before reading the document as whole.
 */
export const CONDENSE_CUT_MARKER = '… réponse coupée par le budget du modèle';

/**
 * #4872 (review 30/11, decision 2): a cut candidate stays eligible for the floor (it
 * beats a mechanical truncation of the source), but when it WINS the output carries
 * the cut marker. The omission-marker wrapper alone does not say it: it returns an
 * under-cap text as is, and on the status branch (no section contract) a mid-sentence
 * cut then reads as a complete document. The marker's bytes are reserved from the cap
 * — marker + body ≤ cap stays a hard invariant, whatever the body then needs.
 */
export function truncateWithCutMarker(text: string, maxSizeBytes: number, label: string): string {
  const markerLine = `${CONDENSE_CUT_MARKER}\n`;
  const markerBytes = Buffer.byteLength(markerLine, 'utf8');
  if (markerBytes >= maxSizeBytes) return truncateWithOmissionMarker(text, maxSizeBytes, label);
  return markerLine + truncateWithOmissionMarker(text, maxSizeBytes - markerBytes, label);
}

/**
 * #2719 (web1 c.450 §3, mesuré 14/09): sentinel prefix of the persistent Status-block
 * marker. Its job is to be findable where the truncation is *read*, and strippable so a
 * single marker always describes the LATEST pass (never an accumulation).
 */
const STATUS_FALLBACK_MARKER_PREFIX = '> [!WARNING] **lastCondense: fallback-truncated**';

/**
 * #2719 (web1 c.450 §3): the truncation notice lives in the intercom, which is
 * ephemeral BY CONSTRUCTION — the next condensation archives it, and when the LLM
 * stays down it archives it *by truncation*, with no successor. Measured on
 * `workspace-roo-extensions` (14/09): the `## Status` block — the surface the rules
 * designate as the primary read — carried ZERO occurrence of "truncation|fallback"
 * after two fallback archives. A Status-only reader could not tell a hole had been
 * dug. This stamps the outcome into the Status itself.
 *
 * Self-clearing by design: the next SUCCESSFUL pass regenerates the status from the
 * LLM and the marker is gone; an explicit `update` replaces the section too. Only a
 * repeat truncation re-stamps it (after stripping the previous one), so the block
 * never accumulates stale markers.
 *
 * `truncateToMaxSize` keeps lines from the **end**, so the marker must be prepended
 * AFTER truncation — hence the caller reserves `markerBytes` out of the cap rather
 * than truncating to the full budget (#2463's ≤15 KB invariant is preserved for the
 * whole block, marker included).
 */
export function buildStatusFallbackMarker(
  now: string,
  archivedCount: number,
  legs: { primary: string; cloud: string },
  hostCounter?: { count: number; firstAt: string },
): string {
  const breaker = `${condenseCB.consecutiveFailures}/${CONDENSE_CB_OPEN_THRESHOLD}`
    + (condenseCB.isOpen ? ' OPEN' : '');
  // Both legs are named, each bounded independently: appending the cloud discriminant
  // AFTER a bounded primary would let a long primary error (a 502 HTML page) truncate
  // away the very field that separates "cloud unconfigured" from "cloud rejected".
  // #3962 piste 3: the host counter rides the marker so a Status-only reader sees
  // the degradation RATE (N since firstAt), not just the latest pass.
  return `${STATUS_FALLBACK_MARKER_PREFIX} @${now} — ${archivedCount} message`
    + `${archivedCount === 1 ? '' : 's'} archived without LLM summary`
    + ` (breaker ${breaker}; primary: ${truncateError(legs.primary || 'failed')}`
    + `; cloud: ${truncateError(legs.cloud)}`
    + (hostCounter ? `; host: ${hostCounter.count} truncation${hostCounter.count === 1 ? '' : 's'} since ${hostCounter.firstAt}` : '')
    + `)`;
}

/**
 * Remove a previously stamped truncation marker so at most one survives. Line-anchored
 * on the sentinel, so LLM prose quoting the phrase is not mistaken for a marker.
 */
export function stripStatusFallbackMarker(text: string): string {
  return text
    .split('\n')
    .filter(line => !line.startsWith(STATUS_FALLBACK_MARKER_PREFIX))
    .join('\n');
}

// #3962 piste 3 — per-key fallback-truncation counter (host lifetime). The
// [WARN] notice and the status marker describe the LATEST pass only: a slow-burn
// degradation (9 archives / 3 days on `workspace-roo-extensions`, 28-30/09) was
// invisible without listing archive files — each truncation looked like an
// isolated event. The counter accumulates per dashboard key in THIS host and is
// surfaced on every re-stamp (status marker, archive frontmatter, fleet alert). In-memory by
// design: it measures this host's condense passes; the durable cross-host census
// remains the `-fallback.md` archives.
const fallbackTruncationCounters = new Map<string, { count: number; firstAt: string; lastAt: string }>();

/** #3962 piste 3: snapshot of this host's per-key truncation counters. */
export function getFallbackTruncationCounters(): Array<{ key: string; count: number; firstAt: string; lastAt: string }> {
  return [...fallbackTruncationCounters.entries()]
    .map(([key, v]) => ({ key, count: v.count, firstAt: v.firstAt, lastAt: v.lastAt }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

/** Test-only: clear the per-key truncation counters. */
export function resetFallbackTruncationCountersForTest(): void {
  fallbackTruncationCounters.clear();
}

// #3962 piste 3 renforcée (META po-2025 21/10): durable cross-host census.
// The host counter above dies with the process and never sees other hosts'
// condense passes; the `-fallback.md` archive listing is the durable
// cross-host record — but it had to be listed BY HAND, and the LLM status
// was measured hand-typing a wrong count on the very day of the META
// (announced 3, 5 archives measured, 21/10). The census line below is
// machine-counted from the archive listing on every regenerated status:
// the LLM never writes it, it only sees it.
export const FALLBACK_CENSUS_WINDOW_MS = 48 * 60 * 60 * 1000;
export const FALLBACK_CENSUS_MARKER_PREFIX = 'Fallback-truncated (48h):';

/**
 * #3962 piste 3 renforcée: count `${key}-<YYYY-MM-DDTHH-MM-SS>-fallback.md`
 * entries within the sliding window, keyed on the FILE-NAME timestamp (UTC —
 * names are minted from toISOString). Pure: pass the directory listing.
 */
export function countRecentFallbackArchives(
  names: readonly string[],
  key: string,
  nowMs: number = Date.now(),
  windowMs: number = FALLBACK_CENSUS_WINDOW_MS
): number {
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const fallbackNameRe = new RegExp(
    `^${escapedKey}-(\\d{4})-(\\d{2})-(\\d{2})T(\\d{2})-(\\d{2})-(\\d{2})-fallback\\.md$`
  );
  let count = 0;
  for (const name of names) {
    const match = name.match(fallbackNameRe);
    if (!match) continue;
    const tsMs = Date.UTC(+match[1], +match[2] - 1, +match[3], +match[4], +match[5], +match[6]);
    // `Date.UTC` silently rolls out-of-range parts over (month 13 → next year,
    // day 32, hour 25), so a malformed-but-well-shaped name would count. Round
    // the parsed instant back to the exact name shape and drop anything that
    // moved: "malformed names never count" must hold of the VALUE, not just of
    // the regex (review ms#1483, minor 4).
    const roundTrip = new Date(tsMs).toISOString().replace(/[:.]/g, '-').substring(0, 19);
    if (roundTrip !== `${match[1]}-${match[2]}-${match[3]}T${match[4]}-${match[5]}-${match[6]}`) continue;
    // A slightly-future stamp (clock skew on the writing host) still counts —
    // the census must under-count nothing; the archive expires when it falls
    // 48h behind the wall clock, like any other.
    if (nowMs - tsMs < windowMs) count += 1;
  }
  return count;
}

/**
 * #3962 piste 3 renforcée: remove previously stamped census lines so at most
 * one survives per cycle. Line-anchored on the sentinel — LLM prose quoting
 * the phrase mid-line is not a marker (same pattern as
 * stripStatusFallbackMarker). Also swallows the blank line the stamp preceded:
 * appendFallbackCensusLine always emits `\n\n` + line, so without this each
 * cycle without re-emission would leave one more blank line behind.
 */
export function stripFallbackCensusLine(text: string): string {
  const kept: string[] = [];
  for (const line of text.split('\n')) {
    if (line.startsWith(FALLBACK_CENSUS_MARKER_PREFIX)) {
      if (kept.length > 0 && kept[kept.length - 1].trim() === '') kept.pop();
      continue;
    }
    kept.push(line);
  }
  return kept.join('\n');
}

/**
 * #3962 piste 3 renforcée: stamp the machine-counted census line on a freshly
 * condensed status. No history on this key → no line (strip only). The archive
 * dir is read, never created, here — creating it is the archiving path's job.
 */
export async function appendFallbackCensusLine(key: string, status: string): Promise<string> {
  const stripped = stripFallbackCensusLine(status);
  let names: string[];
  try {
    names = await fs.readdir(getArchiveDir());
  } catch {
    return stripped; // archive dir absent → no history → no line
  }
  const recent = countRecentFallbackArchives(names, key);
  if (recent === 0) return stripped;
  const line = `${FALLBACK_CENSUS_MARKER_PREFIX} ${recent} archive${recent === 1 ? '' : 's'} on this key`
    + ` in the last 48h — machine-counted from the archive listing (#3962)`;
  return `${stripped}\n\n${line}`;
}

const OMISSION_MARKER_LINE_RE = /^… (\d+) lignes omises$/;
// The lines the pass appends to the status AFTER its cap ran (#1502, #3803).
// The census line is matched by FALLBACK_CENSUS_MARKER_PREFIX.
const STATUS_TAIL_ADDITION_LINE_RE = /^(?:<!-- #1502 CONTRADICTION:.*-->|<!-- #3803 RECONCILED:.*-->)$/;

export interface StatusRecapResult {
  /** The status to publish — re-capped, or the input as is when `applied` is false. */
  text: string;
  /** false: already within the cap, or nothing cuttable left (head + additions fill the cap). */
  applied: boolean;
  beforeBytes: number;
  afterBytes: number;
  /** Bytes reserved for what follows the body: the additions and their separators. */
  tailBytes: number;
  /** Lines the head marker already announced as omitted before this pass. */
  priorOmitted: number;
  /** Lines this pass cut from the body. */
  removedLines: number;
}

/**
 * #4434 G9 (d) — re-apply the status cap AFTER the pass's last addition (decision
 * c.7280397209, defect #4942).
 *
 * The cap runs on the status right after its LLM leg (`condenseTextIfTooLarge`,
 * MAX_STATUS_SIZE_BYTES), then the pass keeps adding to it: the #3771 audit
 * prefixes, the #1502/#3803 markers, the census line — and nothing re-applied the
 * cap. Production published statuses up to 16 012 bytes for a 15 360 cap (#4942).
 *
 * Reserve, don't drop: the exact bytes of those additions are reserved, the floor
 * (`truncateWithOmissionMarker`) runs on the BODY only, and the omission count stays
 * true — a head marker already there (the cap's own, under a #4872 cut marker if
 * any) is merged with the lines this pass cuts. An addition is never cut: when the
 * head and the additions alone fill the cap, the status is returned unchanged and
 * the caller logs it.
 *
 * Budget: the existing head marker's bytes are reserved on top of the additions;
 * the floor reserves its own. Merging the two markers never needs more than their
 * sum (a count's digit width only shrinks on addition), so head + marker + body +
 * additions ≤ cap on one pass — at the cost of reserving ≤ ~21 bytes more than
 * the merged marker when both markers exist.
 */
export function reapplyStatusCapAfterAdditions(
  status: string,
  maxSizeBytes: number = MAX_STATUS_SIZE_BYTES,
  label: string = 'Status'
): StatusRecapResult {
  const beforeBytes = Buffer.byteLength(status, 'utf8');
  const unchanged = (tailBytes = 0, priorOmitted = 0): StatusRecapResult => ({
    text: status, applied: false, beforeBytes, afterBytes: beforeBytes, tailBytes, priorOmitted, removedLines: 0,
  });
  if (beforeBytes <= maxSizeBytes) return unchanged();

  const lines = status.split('\n');
  // Head: the #4872 cut marker, then the cap's own omission marker.
  let start = 0;
  let head = '';
  if (lines[0] === CONDENSE_CUT_MARKER) { head = `${lines[0]}\n`; start = 1; }
  let priorOmitted = 0;
  const headMatch = (lines[start] ?? '').match(OMISSION_MARKER_LINE_RE);
  if (headMatch) { priorOmitted = parseInt(headMatch[1], 10); start += 1; }

  // Tail: the additions, walked back from the end — marker lines and the blank
  // separators between them. The first ordinary line closes the body.
  let tailStart = lines.length;
  let sawAddition = false;
  for (let i = lines.length - 1; i >= start; i--) {
    const isAddition = STATUS_TAIL_ADDITION_LINE_RE.test(lines[i])
      || lines[i].startsWith(FALLBACK_CENSUS_MARKER_PREFIX);
    if (isAddition) { sawAddition = true; tailStart = i; continue; }
    if (sawAddition && lines[i].trim() === '') { tailStart = i; continue; }
    break;
  }
  if (!sawAddition) tailStart = lines.length;

  const body = lines.slice(start, tailStart).join('\n');
  const tail = tailStart < lines.length ? `\n${lines.slice(tailStart).join('\n')}` : '';
  const tailBytes = Buffer.byteLength(tail, 'utf8');
  const headBytes = Buffer.byteLength(head, 'utf8');
  const reserve = priorOmitted > 0 ? Buffer.byteLength(`… ${priorOmitted} lignes omises\n`, 'utf8') : 0;
  const budget = maxSizeBytes - headBytes - tailBytes - reserve;
  if (budget <= 0 || tailStart <= start) return unchanged(tailBytes, priorOmitted);

  const floored = truncateWithOmissionMarker(body, budget, label);
  // The floor's marker is never sized down to a budget smaller than itself:
  // under 20 bytes of budget it still publishes a 20-byte marker (sweep of
  // dashboard.g9-floor.test.ts: a 120-byte census line under a 125-byte cap
  // gave a 5-byte budget and a 140-byte status). The marker is the price of a
  // true count — no bytes to pay it, nothing is cut, and the caller is told.
  if (Buffer.byteLength(floored, 'utf8') > budget) return unchanged(tailBytes, priorOmitted);
  const floorMatch = floored.match(/^… (\d+) lignes omises\n/);
  // The floor's marker line is dropped: its count is merged into ours below.
  const kept = floorMatch ? floored.slice(floorMatch[0].length) : floored;
  const removedLines = floorMatch ? parseInt(floorMatch[1], 10) : 0;
  const totalOmitted = priorOmitted + removedLines;
  const text = `${head}${totalOmitted > 0 ? `… ${totalOmitted} lignes omises\n` : ''}${kept}${tail}`;
  return {
    text,
    applied: true,
    beforeBytes,
    afterBytes: Buffer.byteLength(text, 'utf8'),
    tailBytes,
    priorOmitted,
    removedLines,
  };
}

async function executeTruncationFallback(
  key: string,
  dashboard: Dashboard,
  toArchive: IntercomMessage[],
  toKeep: IntercomMessage[],
  diagnostic: CondenseAttemptInfo | undefined,
  condensationStart: number,
  failedCalls?: { statusCall?: LLMCallResult; summaryCall?: LLMCallResult }
): Promise<Dashboard> {
  const now = new Date().toISOString();
  // #3962 piste 3: count this truncation per key BEFORE building the surfaces —
  // the marker, notice and fleet alert below all read the incremented value.
  const truncCounter = fallbackTruncationCounters.get(key) ?? { count: 0, firstAt: now, lastAt: now };
  truncCounter.count += 1;
  truncCounter.lastAt = now;
  fallbackTruncationCounters.set(key, truncCounter);
  const fallbackSummary = `[FALLBACK TRUNCATION] ${toArchive.length} messages archived without LLM summary.`
    + ` Circuit breaker failures: ${condenseCB.consecutiveFailures}.`
    + (condenseCB.isOpen ? ` Circuit breaker OPEN (resets after ${Math.round(CONDENSE_CB_RESET_TTL_MS / 60000)}min).` : '')
    + ` Host truncation counter for ${key}: ${truncCounter.count} since ${truncCounter.firstAt}.`;

  // Write archive file with template summary
  const archiveDir = getArchiveDir();
  ensureStoreSubdir(getSharedStatePath(), 'dashboards', 'archive');
  const dateStr = now.replace(/[:.]/g, '-').substring(0, 19);
  const archivePath = path.join(archiveDir, `${key}-${dateStr}-fallback.md`);

  // #2719 (2026-09-03, web1 meta-analysis + po-2024 investigation): the fallback
  // archive frontmatter carried no machine identity and no cloud-fallback outcome,
  // making fleet datapoints unattributable — 5 truncation archives could not be
  // tied to a machine, and "cloud attempted but rejected" was indistinguishable
  // from "cloud never configured in that process". condensedBy + fallbackError
  // close both gaps; the archive alone now answers who truncated and why.
  //
  // #2719 discriminant fix (2026-09-19, po-2024 spec — po-2027 datapoint 2026-09-07):
  // the discriminator below was built exclusively on `fallbackAttempted`, which is
  // stamped ONLY on a failed cloud attempt. Three distinct states therefore collapsed
  // into 'not-attempted-or-unconfigured': (1) cloud genuinely unconfigured,
  // (2) cloud answered 200 with EMPTY content (was a silent null, now stamped as
  // an 'empty-content' error upstream), (3) cloud SUCCEEDED on the other call of
  // the same pass (`fallbackUsed` never entered the disambiguation — the po-2027
  // archive said "not attempted" while gpt-5-mini had just salvaged the summary).
  // The `fallbackUsed` branch closes (3); the upstream empty-content stamping closes (2).
  const fbStats = [failedCalls?.summaryCall?.stats, failedCalls?.statusCall?.stats];
  const fbErrorCaptured = fbStats.find(s => s?.fallbackAttempted && s.fallbackError);
  const fallbackError = fbErrorCaptured?.fallbackError
    ? truncateError(fbErrorCaptured.fallbackError)
    : fbStats.some(s => s?.fallbackAttempted) ? 'attempted-no-error-captured'
    : fbStats.some(s => s?.fallbackUsed) ? 'no-fallback-failure-captured'
    : 'not-attempted-or-unconfigured';

  const archiveFrontmatter = yaml.dump({
    type: 'archive',
    originalKey: key,
    archivedAt: now,
    messageCount: toArchive.length,
    llmGenerated: false,
    fallbackTruncation: true,
    circuitBreakerOpen: condenseCB.isOpen,
    condensedBy: process.env.ROOSYNC_MACHINE_ID || 'unknown',
    fallbackError,
    // #3962 follow-up (ms#1498 parity, named by ai-01 24/10): per-leg outcomes on
    // the TRUNCATION path too. A mixed pass — status salvaged by the cloud tier
    // while the summary died — previously left only the single aggregated
    // fallbackError above, so the archive could not say WHICH leg failed nor that
    // the other had been rescued. Mirrors the main condensation path's frontmatter
    // keys; failedCalls is optional at the signature level, so each key lands only
    // when its leg actually ran.
    ...(failedCalls?.statusCall ? { statusOutcome: failedCalls.statusCall.stats.finalOutcome } : {}),
    ...(failedCalls?.summaryCall ? { summaryOutcome: failedCalls.summaryCall.stats.finalOutcome } : {}),
    ...(failedCalls?.statusCall?.stats.fallbackModel ? { statusFallbackModel: failedCalls.statusCall.stats.fallbackModel } : {}),
    // #4434: same key as the success path — without it, a cloud-first status next to a
    // dead summary reads here as "the primary failed and the cloud rescued the status".
    ...(failedCalls?.statusCall?.stats.cloudFirst === true ? { statusCloudFirst: true } : {}),
    ...(failedCalls?.summaryCall?.stats.fallbackModel ? { summaryFallbackModel: failedCalls.summaryCall.stats.fallbackModel } : {}),
    hostTruncationCount: truncCounter.count, // #3962 piste 3: Nth truncation of this key on this host
  });

  // #3151 Phase C residual (incident po-2025 07/10, message « adjoint ») : la
  // ligne [msg: id] DOIT survivre à l'archivage — cf. buildArchiveMessagesMarkdown.
  const archiveMessages = buildArchiveMessagesMarkdown(toArchive);

  // #4434 (suite ms#1712) : la passe de budget court AUSSI sur le statut gardé
  // du fallback — sans elle, un statut sur budget file droit au plafond
  // d'octets (truncateToMaxSize), qui décapite des sections que la passe
  // aurait réduites en mots. Les puces déplacées partent dans CETTE archive :
  // même contrat « rien n'est supprimé » que le chemin de succès.
  const fallbackBudgetPass = enforceStatusBudget(stripStatusFallbackMarker(dashboard.status.markdown));
  if (fallbackBudgetPass.moved.length > 0 || fallbackBudgetPass.retiredBlockerLines.length > 0) {
    logger.info('Status budget pass on fallback (#4434)', {
      key,
      bytesBefore: fallbackBudgetPass.bytesBefore,
      bytesAfter: fallbackBudgetPass.bytesAfter,
      movedBySection: Object.fromEntries(fallbackBudgetPass.moved.map((m) => [m.section, m.moved])),
      retiredBlockerLines: fallbackBudgetPass.retiredBlockerLines.length,
    });
  }
  const fallbackBudgetArchive = buildStatusBudgetArchiveSection(fallbackBudgetPass);

  const archiveContent = `---
${archiveFrontmatter.trim()}
---

# Archive (fallback): ${key}

Archived: ${now}
Messages: ${toArchive.length}
Method: Truncation fallback (LLM unavailable)

${fallbackSummary}

---

## Statut avant condensation (#3962)

${stripFailoverNotice(maskSecretText(dashboard.status.markdown)).content}

---
${fallbackBudgetArchive ? `\n${fallbackBudgetArchive}\n\n---\n` : '\n'}
${archiveMessages}
`;

  // #4643 : atomique (temp+rename) — jamais de coque de 0 octet.
  // #4982 : fichier refusé en PG-primaire → lot prouvé dans le journal PG.
  const archiveFileFailed = await writeArchiveOrProveInPg(key, archivePath, archiveContent, toArchive);
  if (!archiveFileFailed) {
    logger.info('Fallback truncation archive written', { key, count: toArchive.length, archivePath });
  }

  // #2825 (volet A / G5+G6): write a synthetic "task" mirroring the archive content
  // into the first detected Roo storage location, so the existing background indexer
  // (startSkeletonRefreshWorker, see background-services.ts ~L460) picks it up on its
  // next scan and emits a `chunk_type: 'task_summary'` chunk in Qdrant. The archive
  // .md stays as a human-readable artifact; the synthetic task is what makes the
  // summary searchable. Best-effort: any failure here is logged but does not abort
  // the condensation flow (the archive file is the source of truth for humans).
  try {
    const syntheticTaskId = `_cond-${key.replace(/[^a-zA-Z0-9_-]/g, '_')}-${now.replace(/[:.]/g, '-').substring(0, 19)}`;
    const { RooStorageDetector } = await import('../../utils/roo-storage-detector.js');
    const locations = await RooStorageDetector.detectStorageLocations();
    if (locations.length > 0) {
      const syntheticDir = path.join(locations[0], 'tasks', syntheticTaskId);
      // #2828 nit 3: log the resolved path BEFORE writing so a stale/read-only
      // location is debuggable even if mkdir/writeFile silently fail.
      logger.info('Condensation synthetic task resolving', {
        key,
        syntheticTaskId,
        syntheticDir,
        storageLocation: locations[0],
      });
      await fs.mkdir(syntheticDir, { recursive: true });
      // task_metadata.json — mirrors the contract expected by RooStorageDetector.analyzeConversation
      const metadata = {
        taskId: syntheticTaskId,
        title: `[Condensation summary] ${key}`,
        workspace: 'system',
        parent_task_id: null,
        root_task_id: null,
        source: 'condensation-fallback',
        condensation: {
          originalDashboardKey: key,
          messageCount: toArchive.length,
          fallbackTruncation: true,
          circuitBreakerOpen: condenseCB.isOpen,
          archivePath: archivePath,
        },
        // Synthetic message count = 1 (the summary itself).
        messageCount: 1,
        actionCount: 0,
        createdAt: now,
        lastActivity: now,
      };
      await fs.writeFile(
        path.join(syntheticDir, 'task_metadata.json'),
        JSON.stringify(metadata, null, 2),
        'utf8'
      );
      // api_conversation_history.json — single user/assistant exchange carrying the
      // archive content. The user message is "[ARCHIVED CONTENT]" + summary metadata;
      // the assistant message is the full archived body so ChunkExtractor indexes
      // every archived message verbatim (no truncation, no summary lossy transform).
      const apiHistory = [
        {
          role: 'user',
          content: `[CONDENSATION ARCHIVE] ${toArchive.length} messages from dashboard '${key}' archived via fallback (circuit breaker ${condenseCB.isOpen ? 'OPEN' : 'CLOSED'}). See archive path for full text.`,
          timestamp: now,
        },
        {
          role: 'assistant',
          // #2825 (G5): the assistant message is the FULL fallback summary + the
          // archive body verbatim — the indexer will split this into multiple chunks
          // (splitChunk, MAX_CHUNK_SIZE=800) but never truncate it.
          content: `${fallbackSummary}\n\n---\n\n${archiveMessages}`,
          timestamp: now,
        },
      ];
      await fs.writeFile(
        path.join(syntheticDir, 'api_conversation_history.json'),
        JSON.stringify(apiHistory, null, 2),
        'utf8'
      );
      logger.info('Condensation synthetic task written', {
        key,
        syntheticTaskId,
        syntheticDir,
        archivedMessageCount: toArchive.length,
      });
    } else {
      logger.warn('No Roo storage location detected — condensation synthetic task skipped', { key });
    }
  } catch (syntheticErr) {
    logger.warn('Failed to write condensation synthetic task (non-fatal)', {
      key,
      error: syntheticErr instanceof Error ? syntheticErr.message : String(syntheticErr),
    });
  }

  // Build system notice message
  const totalElapsed = Date.now() - condensationStart;
  let errorDetail = '';
  if (failedCalls) {
    // Surface the EXPLICIT cause (HTTP status / timeout+endpoint), not just the outcome
    // label — user mandate 2026-06-01: no opaque "timeout" without what's behind it.
    const fmtFail = (label: string, c?: LLMCallResult): string => {
      if (!c) return '';
      const st = c.stats;
      if (st.finalOutcome === 'ok') return `${label}: ok.\n`;
      const why = st.lastError ? ` — ${st.lastError}` : '';
      return `${label}: ${legOutcomeLabel(st)} (${st.attempts} attempt${st.attempts === 1 ? '' : 's'}, ${Math.round(st.elapsedMs / 1000)}s)${why}\n`;
    };
    errorDetail = fmtFail('Status', failedCalls.statusCall) + fmtFail('Summary', failedCalls.summaryCall);
  }

  const noticeMessage: IntercomMessage = {
    id: generateMessageId('system', 'system'),
    timestamp: now,
    author: { machineId: 'system', workspace: 'system' },
    content: `**[WARN] FALLBACK TRUNCATION** - ${now}\n\n`
      + `${toArchive.length} messages archived without LLM summary (truncation fallback).\n`
      + `${toKeep.length} messages retained.\n`
      + `${errorDetail}`
      + `Circuit breaker: ${condenseCB.consecutiveFailures}/${CONDENSE_CB_OPEN_THRESHOLD} failures`
      + (condenseCB.isOpen ? ' (OPEN)' : '') + '.\n'
      + `Duration: ${Math.round(totalElapsed / 1000)}s\n`
      + `Archive: \`archive/${path.basename(archivePath)}\``
      + (archiveFileFailed ? archiveFileFailedClause(archiveFileFailed) : '')
  };

  if (diagnostic) {
    diagnostic.outcome = 'fallback-truncated';
    diagnostic.elapsedMs = totalElapsed;
    diagnostic.archivedMessageCount = toArchive.length;
    if (archiveFileFailed) diagnostic.archiveFileFailed = archiveFileFailed;
    // #2998: Surface LLM stats (including fallbackAttempted/fallbackError) in the
    // truncation diagnostic so operators can distinguish "fallback unconfigured"
    // from "fallback attempted but rejected" — not just "LLM failed → truncated".
    if (failedCalls) {
      diagnostic.llm = {
        summary: failedCalls.summaryCall?.stats,
        status: failedCalls.statusCall?.stats,
      };
    }
  }

  // #2463: Deterministic status truncation — never let status exceed its cap,
  // even when LLM is unavailable (the exact scenario where truncation matters most).
  // #2719 (web1 c.450 §3): the budget is reduced by the marker's own size so the
  // ≤15 KB invariant holds for the WHOLE block, marker included. The previous
  // marker is stripped first: at most one must survive, describing the latest pass.
  const statusMarker = buildStatusFallbackMarker(now, toArchive.length, {
    primary: errorDetail.replace(/\s*\n\s*/g, ' ').trim(),
    // The same discriminant the archive frontmatter carries (empty-content /
    // attempted-no-error-captured / no-fallback-failure-captured / unconfigured),
    // so the Status line and the archive cannot disagree about the cloud leg.
    cloud: fallbackError,
  }, { count: truncCounter.count, firstAt: truncCounter.firstAt });
  const markerBytes = Buffer.byteLength(statusMarker + '\n', 'utf8');
  const truncatedStatus = truncateToMaxSize(
    fallbackBudgetPass.status, // passe de budget #4434 déjà appliquée ci-dessus
    Math.max(0, MAX_STATUS_SIZE_BYTES - markerBytes),
    'Status (fallback)'
  );

  // #4095 lever 3: escalate to the fleet level — the notice and the status
  // marker above land ONLY on this dashboard, so an LLM outage that also
  // degrades this machine's coordination stays machine-local news. Fire-and-
  // forget: the alert path is fully guarded (rate limit, skip-global, internal
  // try/catch) and must never slow or fail the fallback it reports on.
  void alertFleetTruncationFallback({
    sourceKey: key,
    machineId: process.env.ROOSYNC_MACHINE_ID || 'unknown',
    archivedCount: toArchive.length,
    fallbackError,
    circuitBreaker: `${condenseCB.consecutiveFailures}/${CONDENSE_CB_OPEN_THRESHOLD}${condenseCB.isOpen ? ' OPEN' : ''}`,
    archiveBasename: path.basename(archivePath),
    hostTruncationCount: truncCounter.count,
  });

  return {
    ...dashboard,
    status: { ...dashboard.status, markdown: `${statusMarker}\n${truncatedStatus}` },
    lastModified: now,
    intercom: {
      messages: [noticeMessage, ...toKeep],
      totalMessages: dashboard.intercom.totalMessages,
      lastCondensedAt: now,
    },
  };
}

// === #4095 lever 3 — fleet escalation of truncation fallbacks ===
//
// The truncation notice and the status marker land only on the degraded
// dashboard itself. When the condensation 401/outage that caused the
// truncation also degrades the machine's coordination, the very lane that dug
// the hole is the only one that knows about it. A fleet-level [ERROR] on the
// global dashboard is the minimum viable escalation channel: the global is
// read by every lane and by the coordinator each cycle, so a truncation can
// no longer stay machine-local.
//
// Guards:
// - source key 'global' is skipped (the [WARN] notice already lands there, and
//   re-entering the dashboard we are CURRENTLY condensing under its own lock
//   would be a same-file race);
// - 1 alert/hour per source key (a wedged condenser truncates repeatedly; the
//   first alert is news, the fortieth is noise that would push the global over
//   its own condensation threshold);
// - fire-and-forget from executeTruncationFallback: never blocks the fallback;
// - lock discipline mirrors cross-post (v3 #1363): read-modify-write of the
//   target under withAppendLock('global', …). The source append lock is a
//   different key, so no nesting cycle is possible, and the 30s lock TTL
//   (#3205) bounds any pathological wait.

const TRUNCATION_ALERT_MIN_INTERVAL_MS = 60 * 60 * 1000;
const truncationAlertLastSentAt = new Map<string, number>();

/** Test hook: the limiter is module state; reset it between cases. */
export function resetTruncationAlertLimiterForTest(): void {
  truncationAlertLastSentAt.clear();
}

/**
 * #4095 lever 3: post a fleet [ERROR] on the global dashboard about a
 * truncation fallback that just happened on `sourceKey`. Rate-limited,
 * global-skipping, best-effort — never throws to its caller.
 */
export async function alertFleetTruncationFallback(params: {
  sourceKey: string;
  machineId: string;
  archivedCount: number;
  fallbackError: string;
  circuitBreaker: string;
  archiveBasename: string;
  hostTruncationCount?: number; // #3962 piste 3: cumulative truncations for this key on this host
}): Promise<void> {
  const { sourceKey, machineId, archivedCount, fallbackError, circuitBreaker, archiveBasename, hostTruncationCount } = params;
  if (sourceKey === 'global') return;
  const now = Date.now();
  const last = truncationAlertLastSentAt.get(sourceKey);
  if (last !== undefined && now - last < TRUNCATION_ALERT_MIN_INTERVAL_MS) return;
  truncationAlertLastSentAt.set(sourceKey, now);

  const alertAuthor: Author = { machineId, workspace: 'rsm' };
  const holder: CondenseLockInfo = {
    machineId,
    workspace: 'rsm',
    pid: process.pid,
    acquiredAt: new Date().toISOString(),
  };
  const isoNow = new Date().toISOString();
  const message: IntercomMessage = {
    id: generateMessageId(machineId, 'rsm'),
    timestamp: isoNow,
    author: alertAuthor,
    tags: ['ERROR'],
    content: `**[ERROR] Condensation truncation fallback — ${sourceKey}**\n\n`
      + `${archivedCount} messages archived WITHOUT LLM summary at ${isoNow} on ${machineId}. `
      + `Cloud fallback: ${fallbackError}. Circuit breaker: ${circuitBreaker}.`
      + (hostTruncationCount !== undefined ? ` Host counter: ${hostTruncationCount} truncation${hostTruncationCount === 1 ? '' : 's'} on this key (host lifetime).` : '') + `\n`
      + `Archive: \`archive/${archiveBasename}\`.\n`
      + `The condensation LLM of this machine is degraded — the dashboard above now has a content hole. `
      + `(escalade automatique #4095; max 1/h par dashboard)`,
  };

  try {
    await withAppendLock('global', holder, async () => {
      let target = await readDashboardFile('global');
      if (!target) {
        target = createEmptyDashboard('global', 'global', alertAuthor);
      }
      const updated: Dashboard = {
        ...target,
        lastModified: isoNow,
        lastModifiedBy: alertAuthor,
        intercom: {
          messages: [...target.intercom.messages, message],
          totalMessages: target.intercom.totalMessages + 1,
          lastCondensedAt: target.intercom.lastCondensedAt,
        },
      };
      const wv = await writeDashboardFile('global', updated);
      if (wv?.forkSuspected) {
        // #3774: an escalation that deviated to a fork is an escalation that
        // did not happen — say so in the logs even if nobody reads the return.
        logger.warn('Fleet truncation alert wrote to a fork-suspected global (#3482)', {
          sourceKey,
          machineId,
          forkDetail: wv.forkDetail,
        });
      }
    });
  } catch (err) {
    logger.warn('Fleet truncation alert failed (non-fatal)', {
      sourceKey,
      machineId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * #2598: Compute how many of the most-recent intercom messages to retain when
 * condensing, based on a byte budget rather than a fixed count. Walks from the
 * newest message backward, accumulating UTF-8 byte size, and keeps messages
 * while under `budgetBytes` — but never fewer than `minKeep` and never more than
 * `maxKeep` (default CONDENSE_KEEP). This is always <= the old fixed keep: for
 * small messages it keeps up to `maxKeep` (unchanged behaviour); for large
 * messages it keeps fewer, capping the intercom contribution to the
 * post-condense size floor and preventing the perpetual re-condensation loop.
 */
export function computeKeepCount(
  messages: Pick<IntercomMessage, 'content'>[],
  maxKeep: number = CONDENSE_KEEP,
  budgetBytes: number = KEEP_INTERCOM_BUDGET_BYTES,
  minKeep: number = CONDENSE_KEEP_MIN
): number {
  const n = messages.length;
  if (n === 0) return 0;
  const minK = Math.min(minKeep, n);
  let bytes = 0;
  let kept = 0;
  for (let i = n - 1; i >= 0 && kept < maxKeep; i--) {
    const msgBytes = Buffer.byteLength(messages[i].content || '', 'utf8');
    // Past the guaranteed minimum, stop before exceeding the byte budget.
    if (kept >= minK && bytes + msgBytes > budgetBytes) break;
    bytes += msgBytes;
    kept++;
  }
  return kept;
}

/**
 * #3962 / Maintenance#33 — garde « jamais pire que l'entrée » du statut de condensation.
 *
 * Incident fondateur (ai-01, 02/10 ~07:4xZ, `machine-myia-ai-01`) : la chaîne LLM a
 * répondu HTTP 200 avec, pour contenu, un artefact d'échec —
 * `[Error: The model returned an empty response (finish_reason: stop)…]` — que la
 * condensation a accepté comme nouveau statut (tout texte non vide passait),
 * remplaçant ~14,9 Ko de doctrine, non archivés (l'archive ne portait que l'intercom).
 *
 * Le prédicat ci-dessous traite trois formes comme un échec DU MODÈLE (pas un
 * statut) : vide après trim, préfixe `[Error:` (artefact provider/proxy transporté
 * en 200), et rétrécissement au-dessous du seuil de rétention mesuré sur les
 * archives — une condensation a le droit de raccourcir, pas de vider.
 */
export type StatusGuardVerdict =
  | { failed: false }
  | { failed: true; reason: ModelOutputArtifact | 'too-short' };

/**
 * #4434 — formes de sortie qui ne sont PAS le texte demandé, quelle que soit leur
 * taille : vide, artefact d'erreur transporté en 200, ou réponse adressée au
 * demandeur (refus / demande de clarification).
 *
 * Incident fondateur du refus (30/10 17:11Z, dashboard `global`) : le condenseur
 * « trop gros » (condenseTextIfTooLarge) a reçu un statut coupé en milieu de mot,
 * le fallback cloud a répondu « I cannot complete this request as specified. […]
 * Would you like me to proceed on that basis…? » — 1,5 Ko, sous le plafond, donc
 * accepté ET écrit comme statut. Le statut réel, non archivé, est perdu.
 *
 * Les deux règles ne lisent que la PREMIÈRE ligne non vide : un statut légitime qui
 * CITE un refus (« le condenseur a écrit « I cannot… » »), ou qui restitue une
 * question ouverte au user en cours de texte (forme mandatée par la flotte), ne
 * déclenche pas. Testée sur tout le document, la question renvoyée rejetait 4/4
 * statuts légitimes de cette forme (mesure po-2024, review ms#1589 30/10 20:16Z) ;
 * la forme « contenu réel puis question renvoyée » n'est donc plus interceptée —
 * elle est indiscernable d'un statut qui restitue une question.
 */
export type ModelOutputArtifact = 'empty' | 'error-artifact' | 'refusal';

// Ouverture de refus, testée sur la première ligne non vide (marqueurs markdown ôtés).
// (Pas de `\b` après « é » : hors mode unicode, « é » n'est pas un caractère de mot.)
const REFUSAL_OPENING = /^(?:i(?:\s+(?:cannot|can['’]t|can\s+not|am\s+unable|am\s+sorry|won['’]t)|['’]m\s+(?:unable|sorry))\b|sorry\b|unfortunately,?\s+i\b|as\s+an\s+ai\b|je\s+ne\s+peux\s+pas\b|je\s+ne\s+suis\s+pas\s+en\s+mesure\b|(?:je\s+suis\s+)?d[ée]sol[ée]|malheureusement,?\s+je\b)/i;
// Question renvoyée au demandeur, testée comme l'ouverture : première ligne seulement.
const ASK_BACK_OPENING = /^(?:would\s+you\s+like\s+me\s+to|do\s+you\s+want\s+me\s+to|shall\s+i\b|should\s+i\s+proceed|voulez-vous\s+que\s+je|souhaitez-vous\s+que\s+je|dois-je\s+(?:continuer|proc[ée]der))/i;

export function detectModelOutputArtifact(candidate: string | null | undefined): ModelOutputArtifact | null {
  const trimmed = (candidate ?? '').trim();
  if (!trimmed) return 'empty';
  // #3962 suivi (dispatch c0355) : normalisation de casse + crochet optionnel —
  // `[error:` minuscule et `Error:`/`error:` sans crochet passaient la porte.
  // L'ancre reste le DÉBUT du texte : une erreur citée en milieu de statut
  // légitime (liste à puces) ne doit pas déclencher (anti-faux-positifs).
  if (/^\[?error:/i.test(trimmed)) return 'error-artifact';
  const firstLine = trimmed.split('\n', 1)[0].replace(/^[#>*_\s]+/, '');
  if (REFUSAL_OPENING.test(firstLine) || ASK_BACK_OPENING.test(firstLine)) return 'refusal';
  return null;
}

/**
 * Rétention minimale du statut : le nouveau statut doit conserver au moins cette
 * fraction de la longueur de l'ancien (l'ancien fait ≥ 200 car. — voir le garde).
 *
 * Seuil EMPIRIQUE (mesure c.575 web1 sur les notices « Statut mis à jour (X KB) »
 * consécutives des 800 archives les plus récentes, fenêtre ~8 j : 1 146 paires
 * consécutives, 441 rétrécissements) : le rétrécissement légitime EXPLIQUÉ ne
 * descend jamais sous 0,27 — mais 3 événements isolés (0,02 · 0,05 · 0,08, clés
 * distinctes, une fois chacune) vivent dans la bande exacte des artefacts
 * d'incident (~0,01-0,03) et sont indiscernables d'eux par la seule taille.
 *
 * En présence de cette zone grise, le seuil est posé à 0,2 — SOUS le plancher
 * légitime expliqué (0,27), DANS la zone grise — parce que les coûts sont
 * asymétriques : un faux positif préserve le statut et poste un bandeau WARN
 * (bénin, arbitral au prochain cycle) ; un faux négatif détruit la doctrine sans
 * récupération (l'incident du 02/10). Le garde erre volontiers vers la
 * préservation.
 */
export const STATUS_MIN_RETENTION_RATIO = 0.2;

export function isModelFailureStatus(
  candidate: string | null | undefined,
  previousStatus: string,
  minRetentionRatio: number = STATUS_MIN_RETENTION_RATIO,
): StatusGuardVerdict {
  const artifact = detectModelOutputArtifact(candidate);
  if (artifact) {
    return { failed: true, reason: artifact };
  }
  const trimmed = (candidate ?? '').trim();
  const prev = previousStatus.trim();
  // Première condensation (statut précédent vide ou trivial) : seul le garde
  // d'artefact (empty/error-artifact/refusal) s'applique — rien à protéger par la longueur.
  if (prev.length >= 200 && trimmed.length < Math.floor(prev.length * minRetentionRatio)) {
    return { failed: true, reason: 'too-short' };
  }
  return { failed: false };
}

/**
 * #5106 — the claudish hub appends a failover banner to the completion text when
 * the model serving a request is not the nominal one (budget-substitution cascade).
 * Persisted verbatim, that banner became STATUS content on every dashboard of the
 * fleet (118 archived files measured 29/10–03/12, live ones at filing): a public
 * status channel carrying the hub's plan names, cascade order and provider
 * exhaustion, and ~5 lines re-inflating the status the deterministic budget pass
 * (#4434) had just trimmed.
 *
 * This strips the banner from an LLM output BEFORE it is written and hands back
 * the facts it carried as structured telemetry (#5106 (b)): which model actually
 * served the call and why the hub substituted — the machine-readable form of the
 * notice, next to `condensedBy` / `fallbackError`.
 *
 * Anchoring, measured over ~150 dashboard files: the banner ALWAYS opens on a
 * line `**[claudish] Failover model active.**` and is the TAIL of the completion
 * (English and French wordings both observed, with or without a served-model
 * bullet). A lane CITING the phrase in prose never opens a line that way, so it
 * is left alone.
 */
export interface HubFailoverNotice {
  /** The nominal role the call asked for, e.g. `sonnet`. */
  nominalRole?: string;
  /** The model the hub actually served, e.g. `GPT-6.1 Terra (po-2025)`. */
  servedBy?: string;
  /** The served model's provider/route id, e.g. `cx@gpt-6.1-terra`. */
  servedByProvider?: string;
  /** Why the hub substituted, e.g. `the 1st fallback, roughly equivalent to the nominal model`. */
  fallbackReason?: string;
}

// #5106 R3 — the hub's "Nominal model restored" notice (measured 33× on the fleet
// 01/12–09/12: 22 summary tails, 11 status tails). Same block shape as the failover
// banner — opening line, blank, optional role bullet, blank, the SAME closing
// sentence — written after a call the hub served with the NOMINAL model. Since R3
// `HUB_NOTICE_START` below is the single anchor for both notices; the EN opening
// wording `Failover model active` (R2) is preserved verbatim in its alternation.
const RESTORED_NOTICE_START = /^\s*\*{0,2}\s*\[claudish\]\s+Nominal model restored\b/i;
const HUB_NOTICE_START = /^\s*\*{0,2}\s*\[claudish\]\s+(?:Failover model active|Nominal model restored)\b/i;
// Served-model bullet, EN `is being served by` / FR `est servi par`, `servi par`,
// `utilise`; the reason may follow the provider id after an em dash, a comma or a
// semicolon (measured FR paraphrases, 01–02/12: « (`cx@gpt-6.1-terra`), premier
// repli, … », « … 1er fallback ; débordement … »).
const FAILOVER_ROLE_BULLET = /`([^`]+)`\s+(?:is being served by|est servi par|servi par|utilise)\s+\*\*(.+?)\*\*\s*\(`([^`]+)`\)\s*(?:[—–,:;]\s*(.+?))?\s*$/i;
// #5106 R3 — restored-notice role bullet: « `sonnet` is **back on the nominal Sonnet
// model** after serving as DeepSeek Flash PAYG (the 4th fallback). … ». It opens the
// block's continuation; it is never parsed as telemetry (the call was nominal).
const RESTORED_ROLE_BULLET = /`([^`]+)`\s+is\s+\*\*back on the nominal\b/i;
// Closing sentence: EN `cascade of budget substitutions` / FR `cascade de substitutions budgétaires`.
const FAILOVER_BANNER_CLOSE = /cascade (?:of budget substitutions|de substitutions budg[ée]taires)/i;
// #5106 R2 (élargi R3) — measured model-identity prose that can precede a valid
// status or summary body. Anchored on the line OPENING, as every emitted wording is
// (98 hits since 01/12): R2's sentence regex (« développé par (Anthropic|DeepSeek) »)
// let 8 wordings of 10 through — « créé par », « développé par Google », « entraîné
// par Google (modèle Gemini) », no provider, « Je suis GPT-6.1 Terra… », the colon
// and em-dash openers. A lane CITING the phrase opens its line otherwise (a bullet,
// a `>` quote) and is left alone; arbitrary preambles (notably #2719 refusal
// markers) are not matched by this opener and must not be removed.
const MODEL_IDENTITY_PREAMBLE_START = /^\s*Je ne suis pas Claude\b/i;

/**
 * #5106 R2 (review ai-01 07/12) — remove only the model-identity paragraph(s) from
 * a status's leading lines. Each paragraph is the matching line — the measured
 * opener, any wording after it (#5106 R3) — through the blank line that closes it (a
 * following heading stops it early). Every other leading line — refusal/omission
 * markers, separators, arbitrary prose — is kept. Idempotent and content-agnostic
 * beyond the measured identity opener.
 */
function stripModelIdentityParagraphs(lines: string[]): string[] {
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!MODEL_IDENTITY_PREAMBLE_START.test(lines[i])) {
      kept.push(lines[i]);
      continue;
    }
    // Consume the matching line and its continuation rows, up to — and including —
    // the blank line that closes the paragraph; a heading closes it early.
    while (i + 1 < lines.length && lines[i + 1].trim() !== '' && !/^#{1,6}\s/.test(lines[i + 1])) i++;
    if (i + 1 < lines.length && lines[i + 1].trim() === '') i++;
  }
  return kept;
}

/**
 * #5106 review — the banner block is BOUNDED. The strip used to take every blank or
 * indented line that followed the opening line, with no cap: a legitimate indented
 * block (a code/quote sample of the status) or a long run of lines after the banner
 * was eaten with it.
 *
 * The cap is derived from the wordings measured in the fixtures
 * (`dashboard.failover-banner.test.ts`): the longest block has 4 continuation lines
 * after its opening line (EN full and the deep-cascade variant: blank, served-model
 * bullet, blank, closing sentence). Six is that plus two rows: the French full
 * wording already wraps its served-model bullet onto an indented row, and the same
 * wording with a blank, its closing sentence and one more wrap row reaches 6. Past
 * that, a run of blank or indented lines is not the hub's banner and is left in place.
 */
const FAILOVER_BANNER_MAX_CONTINUATION_LINES = 6;

/**
 * A line that belongs to the banner block: blank, served-model bullet, closing
 * sentence, or a WRAP of the served-model bullet that precedes it. An indented row
 * is part of the banner only as a continuation of a served-model bullet (the French
 * full wording measured on the fleet); after the opening line or the closing
 * sentence an indented block is real content and STOPS the banner (#5106 review).
 */
function isFailoverBannerContinuation(line: string, previousNonBlankLine: string): boolean {
  const trimmed = line.trim();
  if (trimmed === '') return true;
  if (/^\s+\S/.test(line)) return FAILOVER_ROLE_BULLET.test(previousNonBlankLine.trim());
  return FAILOVER_ROLE_BULLET.test(trimmed) || RESTORED_ROLE_BULLET.test(trimmed) || FAILOVER_BANNER_CLOSE.test(trimmed);
}

function parseFailoverNotice(block: string[]): HubFailoverNotice {
  for (const line of block) {
    const m = line.trim().match(FAILOVER_ROLE_BULLET);
    if (m) {
      return {
        nominalRole: m[1].trim(),
        servedBy: m[2].trim(),
        servedByProvider: m[3].trim(),
        ...(m[4] ? { fallbackReason: m[4].trim().replace(/[.。]\s*$/, '') } : {}),
      };
    }
  }
  // The banner without a served-model bullet: a substitution happened, the hub
  // did not say which model took it.
  return { fallbackReason: 'failover-active (no served-model line)' };
}

// #5106 — the third hub notice has no line of its own: a model glues it to the preceding
// summary or status line. The hub writes it with one of four fixed endings, taken from its
// own recogniser `SERVING_NOTICE_SEGMENT` in claudish `packages/cli/src/fork/failover.ts`
// (`.` before `s` also matches the U+2019 apostrophe a model retypes). A complete ending at
// the end of the text is required: an opener alone may be a quotation or ordinary text.
const SERVING_NOTICE_TAIL = /^\[claudish\] You are serving this session as [^\r\n]*?(?:Capability note: [^\r\n]*?is weaker than the nominal [A-Za-z]+ model; the inherited context may reflect the nominal.s stronger output\.|Capability note: [^\r\n]*?is stronger than the nominal [A-Za-z]+ model\.|Capability is roughly equivalent; continue the work as normal\.|Capability is roughly equivalent to the nominal [A-Za-z]+ model.s\.)\s*$/;

export function stripTrailingSessionNotice(text: string): string {
  const opener = '[claudish] You are serving this session as ';
  const start = text.lastIndexOf(opener);
  if (start < 0) return text;
  const prefix = text.slice(0, start);
  const line = prefix.slice(prefix.lastIndexOf('\n') + 1);
  // Do not mistake a quoted example for a hub notice.
  if ((line.match(/`/g)?.length ?? 0) % 2 !== 0 ||
      (line.match(/"/g)?.length ?? 0) % 2 !== 0 ||
      /['“‘]$/.test(line)) return text;
  if (!SERVING_NOTICE_TAIL.test(text.slice(start))) return text;
  return prefix.trimEnd();
}

/**
 * #5106 — remove the hub's failover banner — and, since R3, its "Nominal model
 * restored" notice — from an LLM output and return the facts a failover banner
 * carried. Idempotent: a text without either notice is returned byte-identical.
 * A restored notice yields no telemetry on purpose: the call was served by the
 * nominal model, so stamping `servedBy`/`fallbackReason` would report a
 * substitution that did not happen (stats, archive frontmatter, CONDENSATION line).
 * A status can carry MORE THAN ONE notice (a banner a previous regeneration kept,
 * plus a restored notice after a later call — measured back-to-back, 09/12): every
 * block is stripped, and the FIRST failover banner's facts are the telemetry.
 * The "You are serving this session as …" notice is stripped here too, so that every
 * path (status and summary) goes through one function; it runs after the banner blocks
 * so that a banner following it cannot keep it in place.
 */
export function stripFailoverNotice(text: string): { content: string; notice: HubFailoverNotice | null } {
  let content = text;
  let notice: HubFailoverNotice | null = null;
  // Each round removes at least the opening line it matched, so the loop ends;
  // the cap is a backstop for pathological inputs.
  for (let round = 0; round < 4; round++) {
    const lines = content.split('\n');
    const start = lines.findIndex(line => HUB_NOTICE_START.test(line));
    if (start === -1) break;
    const restored = RESTORED_NOTICE_START.test(lines[start]);
    // The block runs from its opening line through every row that belongs to it and
    // stops at the first real content row (`## heading`, `---`, an ordinary status
    // bullet) or at the continuation cap (#5106 review). On the measured data the
    // notice is the tail, so this reaches EOF.
    let end = start;
    let previousNonBlank = lines[start];
    for (let i = start + 1; i < lines.length; i++) {
      if (end - start >= FAILOVER_BANNER_MAX_CONTINUATION_LINES) break;
      if (!isFailoverBannerContinuation(lines[i], previousNonBlank)) break;
      end = i;
      if (lines[i].trim() !== '') previousNonBlank = lines[i];
    }
    if (!notice && !restored) notice = parseFailoverNotice(lines.slice(start, end + 1));
    const before = lines.slice(0, start);
    const after = lines.slice(end + 1);
    while (before.length > 0 && before[before.length - 1].trim() === '') before.pop();
    while (after.length > 0 && after[0].trim() === '') after.shift();
    content = [...before, ...after].join('\n');
  }
  return { content: stripTrailingSessionNotice(content), notice };
}

/**
 * #5106 (a), élargie par l'arbitrage coordinateur du 05/12 (fait neuf web1
 * 03:52Z) — la passe ne persiste que le corps qu'elle a demandé. Le format
 * imposé du résumé s'ouvre sur un titre (`## Résumé des N messages archivés`) ;
 * un modèle qui répond à la consigne d'identité de son prompt écrit un PRÉAMBULE
 * avant lui — mesuré deux fois (« Je ne suis pas Claude. Je suis un assistant IA
 * développé par Anthropic… », et une variante DeepSeek) — et
 * `validateSummaryCompleteness` le laisse passer : les quatre sections sont bien
 * présentes en dessous. Tout ce qui précède le premier titre n'est pas le corps
 * demandé et est jeté.
 *
 * Limité au RÉSUMÉ, volontairement. Un statut peut légitimement s'ouvrir sur une
 * ligne qui n'est pas un titre — le marqueur `> [!WARNING]` de repli (#2719), un
 * marqueur d'omission du plafond — et son garde de refus (#3962) lit la PREMIÈRE
 * ligne : lui retirer son préambule masquerait un refus. Lui garde le seul
 * retrait de la bannière (sa queue mesurée).
 */
export function stripLeadingPreamble(text: string): string {
  const lines = text.split('\n');
  const firstHeading = lines.findIndex(line => /^#{1,6}\s/.test(line));
  return firstHeading > 0 ? lines.slice(firstHeading).join('\n') : text;
}

/**
 * #5106 R3 — the summary's preamble strip, marker-aware.
 *
 * The deterministic size floor's OWN markers (`… N lignes omises`, and the #4872
 * cut marker `… réponse coupée par le budget du modèle` above it) are written
 * FIRST on purpose: they are instrumentation that says the cap was reached
 * lossily, not a model preamble, and the reader must see the hole before the
 * document. Measured 01/12–09/12: 34 written summaries carried the model-identity
 * paragraph right AFTER that marker — the guard's own answer opened on the
 * identity prose and never converged under the cap, the floor truncated THAT
 * answer, and the old first-line guard skipped the preamble strip with it. Keep
 * the marker line(s) here, then apply the same rule as `stripLeadingPreamble` on
 * the rest: only the body from the first heading is kept.
 *
 * Still limited to the RÉSUMÉ, for the same reason as `stripLeadingPreamble`: the
 * status's refusal guard (#3962) reads the FIRST line and must keep seeing it.
 * A floored text with no heading after its markers is returned unchanged —
 * nothing to extract, and the omission count stays true.
 */
export function stripSummaryPreamble(text: string): string {
  const lines = text.split('\n');
  let start = 0;
  let head = '';
  if (lines[0] === CONDENSE_CUT_MARKER) { head = `${lines[0]}\n`; start = 1; }
  if (OMISSION_MARKER_LINE_RE.test(lines[start] ?? '')) { head += `${lines[start]}\n`; start += 1; }
  const rest = lines.slice(start).join('\n');
  if (rest === '') return text;
  return head + stripLeadingPreamble(rest);
}

/** #5106 (b): report what the hub said it served, on the leg's own stats. */
function stampServedBy(stats: LLMCallStats, notice: HubFailoverNotice): void {
  if (notice.servedBy) stats.servedBy = notice.servedBy;
  if (notice.servedByProvider) stats.servedByProvider = notice.servedByProvider;
  if (notice.nominalRole) stats.servedByNominal = notice.nominalRole;
  if (notice.fallbackReason) stats.fallbackReason = notice.fallbackReason;
}

/**
 * #5166 : le nom du modèle qui a RÉPONDU, quand il est connu.
 *
 * `servedBy` (#5106 b) dit QUI a servi l'appel (le hub a substitué un modèle) ;
 * `fallbackModel` est le RÔLE demandé au tier cloud. Priorité au premier : le
 * second peut nommer un modèle qui n'a pas répondu. Sans ce nom, la clause
 * « via cloud » attribue au cloud une sortie locale (constat vllm#651, 29/11 :
 * 5 condensations mesurées, signature max_tokens=2560 ua=OpenAI/JS, fin en
 * stop=max_tokens — un 4B local tronqué, publié comme une synthèse cloud).
 *
 * La clause reste lisible sans ce suffixe : il s'ajoute à la fin, la taille
 * et le marqueur de provenance (« cloud-first #4434 », « via fallback cloud »)
 * ne bougent pas.
 */
function servedModelSuffix(stats: { servedBy?: string; fallbackModel?: string }): string {
  const model = stats.servedBy ?? stats.fallbackModel;
  return model ? ` — servi par ${model}` : '';
}

/**
 * Condense les messages intercom : archive les anciens, conserve les récents.
 * Met à jour le statut avec les informations des messages archivés (#858 Phase 2).
 * Si le statut ou le résumé dépasse les limites de taille, auto-condense via LLM.
 * Retourne le dashboard condensé.
 */
// #4205 — Régénérer le bloc status seulement s'il y a lieu. Le statut représente
// ~88 % du texte produit par une condensation (~120 passes/jour flotte) alors
// qu'il change peu d'une passe à l'autre : les passes qui n'archivent que du
// bavardage sans état (INFO/REPLY/ACK, avis système CONDENSATION) peuvent
// conserver `previousStatus` tel quel. Décision CONSERVATRICE : le doute
// régénère — un skip ne survient que si AUCUN message archivé ne porte de
// signal d'état.
const STATUS_BEARING_TAGS = new Set([
  'DONE', 'TASK', 'BLOCKED', 'ERROR', 'WARN', 'ASK', 'PROPOSAL', 'CLAIMED', 'FRICTION',
]);
// Références d'issue/PR (#NNN, ms#N), fusions, mandats et arbitrages user — tout
// ce qu'une synthèse d'état doit replier. /i : MERGÉ matche via son préfixe MERG.
// Marqueurs bracket inline ([DONE]/[ASK]/[BLOCKED]/[CLAIMED]/[RESULT]) : les tags
// normalisés (#4003) portent déjà via STATUS_BEARING_TAGS, mais la flotte les
// écrit aussi DANS le contenu d'un message non taggé (review ms#1439, item 3).
const STATUS_BEARING_CONTENT = /#\d{3,}|ms#\d+|merg|mandat|\[go|\[wake|\[stop|\[split-brain|\[done|\[ask|\[blocked|\[claimed|\[result|décision|arbitrage|rx\d+|escalad/i;

/**
 * #4205 — la passe de condensation doit-elle régénérer le bloc status ?
 * Pure et exportée pour tests unitaires. Les avis `system` (notices
 * CONDENSATION/CONDENSATION-SUMMARY) ne portent jamais d'état par construction.
 */
export function shouldRegenerateStatus(messages: IntercomMessage[]): { regenerate: boolean; reason: string } {
  if (messages.length === 0) {
    return { regenerate: true, reason: 'no-archived-messages' };
  }
  for (const message of messages) {
    const stateTag = (message.tags ?? []).find(t => STATUS_BEARING_TAGS.has(t.toUpperCase()));
    if (stateTag) {
      return { regenerate: true, reason: `tag:${stateTag}` };
    }
    if (message.author?.machineId === 'system') {
      continue; // notices CONDENSATION : aucun état à replier
    }
    if (STATUS_BEARING_CONTENT.test(message.content ?? '')) {
      return { regenerate: true, reason: 'content-signal' };
    }
  }
  return { regenerate: false, reason: 'no-state-signal' };
}

async function condenseIntercom(
  key: string,
  dashboard: Dashboard,
  keepCount: number,
  diagnostic?: CondenseAttemptInfo
): Promise<Dashboard> {
  const condensationStart = Date.now();
  const messages = dashboard.intercom.messages;
  if (messages.length <= keepCount) {
    if (diagnostic) {
      diagnostic.outcome = 'no-op';
      diagnostic.elapsedMs = Date.now() - condensationStart;
      diagnostic.archivedMessageCount = 0;
    }
    return dashboard; // Rien à condenser
  }

  // #3584 (volet rétention) — masquer AVANT toute dérivation. Les messages écrits
  // avant le garde de publication (#1144, posé dans writeDashboardFile) n'ont
  // jamais traversé la frontière ; or TOUS les dérivés de la condensation partent
  // de ces valeurs : prompts LLM (generateStatusUpdate / generateLLMSummary — le
  // secret ne doit pas transiter vers le provider, limite 2 de #1144), archives
  // des chemins succès ET fallback — écrites par fs.writeFile direct, hors
  // writeDashboardFile (limite 3) —, tâche synthétique Qdrant du fallback, et
  // intercom réécrit au retour (auto-nettoyage du dashboard vivant au premier
  // cycle qui suit une fuite).
  const safeMessages = redactMessagesForPublication(key, messages);
  const previousStatus = maskSecretText(dashboard.status.markdown);

  // #5965 — la frontière d'archivage est PAR GROUPE : un message coupé en
  // parts ne se sépare jamais (une part à l'archive pendant que sa jumelle
  // reste en surface vive = la moitié du message perdue pour l'user ; mesuré
  // le 28/12 sur myia-po-2027:Maintenance, 6 questions sur 9 hors surface vive
  // pendant ~40 h). Un groupe qui tient dans la part du tableau de bord qui
  // revient à l'intercom reste ENTIER en surface vive : il sera archivé d'un
  // bloc à la passe suivante, dont la frontière est plus loin. Un message trop
  // gros pour cette part est coupé comme avant (#1589) — sinon il resterait
  // « protégé pour toujours ».
  const statusBytes = Buffer.byteLength(dashboard.status?.markdown || '', 'utf8');
  const { boundary, keptWhole, cutGroup } = archiveBoundaryOf(messages, keepCount, statusBytes);
  const toArchive = safeMessages.slice(0, boundary);
  const toKeep = safeMessages.slice(boundary);
  if (keptWhole) {
    logger.info('Archive boundary kept a split message whole (#5965)', {
      key,
      archived: toArchive.length,
      kept: toKeep.length
    });
  } else if (cutGroup) {
    logger.info('Archive boundary cut an oversized message (#1589 — kept as before)', {
      key,
      archived: toArchive.length,
      kept: toKeep.length
    });
  }

  if (toArchive.length === 0) {
    // Rien à archiver : la fenêtre de rétention tient tout l'intercom. Pas
    // d'appel LLM (il n'y a rien à résumer) — la passe est un no-op.
    if (diagnostic) {
      diagnostic.outcome = 'no-op';
      diagnostic.elapsedMs = Date.now() - condensationStart;
      diagnostic.archivedMessageCount = 0;
    }
    logger.info('Condensation skipped — nothing to archive (#5965 group boundary)', { key });
    return dashboard;
  }

  // #1792: If circuit breaker is open, skip the PRIMARY LLM calls.
  // #2719 (22/09): ...but not the cloud tier. The breaker measures the primary; skipping
  // the fallback with it made every sustained primary outage — exactly when the fallback
  // is needed — end in truncation (archives stamped 'not-attempted-or-unconfigured').
  const primaryCircuitOpen = condenseCBShouldBypass();
  if (primaryCircuitOpen) {
    logger.info('Condensation circuit breaker OPEN — primary skipped, trying cloud tier before truncation', {
      key,
      toArchive: toArchive.length,
      toKeep: toKeep.length,
    });
  }

  // #1497: Run the 2 LLM calls in parallel (status update + summary) — they are
  // independent (both take messages as input, neither depends on the other's
  // output). Halves wall-clock latency from ~2×T to ~T, critical when condense
  // races the client timeout. A single failing call still cancels condensation
  // via the existing null-check below.
  const tParallel = Date.now();
  // #2719 borne: one deadline for the WHOLE pass (both parallel LLM paths + the model
  // chain inside each). WRITE-FIRST already persisted the message before this; the
  // budget depends on whether an append is waiting for the pass (#5015).
  const passDeadlineMs = condensationStart + condensePassBudgetMs();
  // #4205 — statut régénéré seulement s'il y a lieu. Mode `always` = comportement
  // historique (chaque passe réécrit le statut) ; défaut `on-change` : skip si les
  // messages archivés ne portent AUCUN signal d'état → previousStatus conservé tel
  // quel (l'archive et generateLLMSummary restent inchangés — aucune perte).
  const rawStatusMode = (process.env.DASHBOARD_CONDENSE_STATUS_MODE ?? '').trim();
  const statusMode = rawStatusMode === '' ? 'on-change' : rawStatusMode.toLowerCase();
  if (statusMode !== 'on-change' && statusMode !== 'always') {
    // Review ms#1439 item 2 : `ALWAYS` ou `always ` ne doit pas retomber
    // silencieusement en on-change — un knob de rollback se doit d'être lisible.
    logger.warn(`DASHBOARD_CONDENSE_STATUS_MODE « ${rawStatusMode} » inconnu — défaut on-change appliqué (#4205)`, { key });
  }
  const statusDecision = statusMode === 'always'
    ? { regenerate: true, reason: 'mode=always' }
    : (previousStatus.trim().length === 0
        ? { regenerate: true, reason: 'empty-previous-status' }
        : shouldRegenerateStatus(toArchive));
  // Statut synthétique du skip : contenu = previousStatus (non-null, les gardes
  // #3962/#2463 passent par construction — le statut existait sous les plafonds),
  // stats marquées `skipped-on-change` (0 tentative) pour la télémétrie.
  const skippedStatusCall = (): LLMCallResult => ({
    content: previousStatus,
    stats: emptyLLMStats('skipped-on-change'),
  });
  const [statusCall, summaryCall] = await Promise.all([
    statusDecision.regenerate
      ? generateStatusUpdate(previousStatus, safeMessages, toArchive.length, key, { skipPrimary: primaryCircuitOpen, passDeadlineMs })
      : Promise.resolve(skippedStatusCall()),
    generateLLMSummary(toArchive, { skipPrimary: primaryCircuitOpen, passDeadlineMs })
  ]);
  if (!statusDecision.regenerate) {
    logger.info('Status regeneration skipped — archived messages carry no state signal (#4205)', {
      key,
      reason: statusDecision.reason,
      archived: toArchive.length,
      mode: statusMode,
      statusSkipped: true,
    });
  }
  if (diagnostic) {
    diagnostic.llm = { summary: summaryCall.stats, status: statusCall.stats };
  }
  let newStatus = statusCall.content;
  let llmSummary = summaryCall.content;
  // #5106 — strip the hub's failover banner from every LLM output before it is
  // written as STATUS/SUMMARY content, and keep what it said as structured
  // telemetry. Both legs can carry their own banner (they are separate calls).
  const statusFailover = newStatus !== null ? stripFailoverNotice(newStatus) : null;
  const summaryFailover = llmSummary !== null ? stripFailoverNotice(llmSummary) : null;
  if (statusFailover) { newStatus = statusFailover.content; if (statusFailover.notice) stampServedBy(statusCall.stats, statusFailover.notice); }
  // The summary also sheds any preamble before its first heading (arbitration 05/12).
  if (summaryFailover) { llmSummary = stripLeadingPreamble(summaryFailover.content); if (summaryFailover.notice) stampServedBy(summaryCall.stats, summaryFailover.notice); }
  const tParallelElapsed = Date.now() - tParallel;
  logger.info('LLM calls completed (parallel)', {
    elapsed: `${tParallelElapsed}ms`,
    statusOk: newStatus !== null,
    summaryOk: llmSummary !== null,
    statusOutcome: statusCall.stats.finalOutcome,
    summaryOutcome: summaryCall.stats.finalOutcome
  });

  // #4434: a cloud-first status leg never called the primary. On such a pass the
  // breaker is judged on the summary leg alone.
  const statusExercisedPrimary = statusCall.stats.cloudFirst !== true;
  // #4434 (17/11): same for the summary leg's cloud-first route — a fallbackUsed
  // there is the route, not a rescue; it must not feed the breaker as a primary
  // failure (the primary was never called on that leg).
  const summaryExercisedPrimary = summaryCall.stats.cloudFirst !== true;
  const summaryRescued = summaryExercisedPrimary && summaryCall.stats.fallbackUsed === true;

  // #4434 follow-up (incident ai-01 05/11 01:16Z, workspace-CoursIA): when only the
  // STATUS leg died (every tier timed out) while the summary came back, the
  // truncation floor threw the good summary away — the archived messages lost
  // their digest and the fleet [ERROR] announced a content hole the pass had in
  // fact avoided. Keep the previous status verbatim instead (the #4205 skip
  // semantics) and let the summary through. The breaker records exactly what the
  // truncation branch would have recorded for the same pass. Scope: a DEAD status
  // leg only — a status the #3962 guard rejects keeps its floor and banner.
  // Kill-switch: CONDENSE_KEEP_SUMMARY_ON_STATUS_FAIL=0 (any numeric spelling of
  // zero, as CONDENSE_STATUS_CLOUD_FIRST) restores the floor.
  const keepSummaryRaw = process.env.CONDENSE_KEEP_SUMMARY_ON_STATUS_FAIL;
  const keepSummaryOnStatusFail = !(keepSummaryRaw !== undefined && keepSummaryRaw.trim() !== '' && Number(keepSummaryRaw) === 0);
  // Why the status leg died — never an opaque outcome label alone: the leg's own
  // last error, plus the cloud chain's per-model errors when they are not already
  // in it (cloud-first-failed embeds them; primary-then-cloud does not; a seat
  // without a cloud tier stamps no fallbackError at all).
  const statusLastError = statusCall.stats.lastError;
  const statusCloudError = statusCall.stats.fallbackError;
  const statusLegError = statusLastError && statusCloudError && !statusLastError.includes(statusCloudError)
    ? `${statusLastError}; cloud: ${statusCloudError}`
    : (statusLastError ?? statusCloudError ?? 'no detail captured');
  let statusKeptOnLegFailure = false;
  if (!newStatus && !!llmSummary
      && previousStatus.trim().length > 0
      && keepSummaryOnStatusFail) {
    logger.warn('Status leg failed — previous status kept, LLM summary kept (no content hole) (#4434)', {
      key,
      messageCount: toArchive.length,
      statusOutcome: statusCall.stats.finalOutcome,
      summaryOutcome: summaryCall.stats.finalOutcome,
      statusLegError: truncateError(statusLegError),
    });
    if (!primaryCircuitOpen) {
      if (statusExercisedPrimary || summaryRescued) condenseCBRecordFailure();
      else condenseCBRecordSuccess();
    }
    newStatus = previousStatus;
    statusKeptOnLegFailure = true;
  }

  // Both LLM calls are MANDATORY — if either fails, use truncation fallback
  if (!llmSummary || !newStatus) {
    logger.warn('LLM call failed, using truncation fallback (#1792)', {
      key,
      messageCount: toArchive.length,
      summaryOk: !!llmSummary,
      statusOk: !!newStatus,
      summaryOutcome: summaryCall.stats.finalOutcome,
      statusOutcome: statusCall.stats.finalOutcome
    });
    // The breaker tracks the primary: a pass that never called it records nothing.
    if (!primaryCircuitOpen) {
      if (!llmSummary || statusExercisedPrimary || summaryRescued) condenseCBRecordFailure();
      else condenseCBRecordSuccess();
    }
    return executeTruncationFallback(
      key, dashboard, toArchive, toKeep, diagnostic, condensationStart,
      { statusCall, summaryCall }
    );
  }

  // #3962 / Maintenance#33 — garde « jamais pire que l'entrée » : un statut rendu par
  // le modèle peut être un artefact d'échec transporté en HTTP 200 (l'incident ai-01
  // du 02/10 : `[Error: The model returned an empty response…]` a remplacé ~14,9 Ko
  // de doctrine). Vide après trim, préfixe `[Error:`, ou rétrécissement sous le seuil
  // de rétention mesuré → échec DU MODÈLE → executeTruncationFallback, qui garde
  // l'ancien statut (tronqué au plafond + marqueur de repli).
  // A status already kept verbatim above is the previous status, not a model output.
  const statusGuard = isModelFailureStatus(newStatus, previousStatus);
  if (!statusKeptOnLegFailure && statusGuard.failed) {
    logger.warn('Status guard tripped — model returned a failure artifact as status (#3962)', {
      key,
      reason: statusGuard.reason,
      newLength: newStatus!.length,
      previousLength: previousStatus.length,
      statusOutcome: statusCall.stats.finalOutcome,
    });
    // Le stat de l'appel doit dire la vérité au fallback : ce n'était pas un « ok »,
    // c'est le garde qui a rejeté un artefact (le bandeau [WARN] et l'archive
    // frontmatter lisent finalOutcome/lastError).
    statusCall.stats.finalOutcome = 'guard-rejected';
    statusCall.stats.lastError = `status ${statusGuard.reason} (new ${newStatus!.length} chars vs previous ${previousStatus.length})`;
    if (!primaryCircuitOpen) {
      if (statusExercisedPrimary || summaryRescued) condenseCBRecordFailure();
      else condenseCBRecordSuccess();
    }
    return executeTruncationFallback(
      key, dashboard, toArchive, toKeep, diagnostic, condensationStart,
      { statusCall, summaryCall }
    );
  }

  // LLM succeeded — reset circuit breaker (only a pass that exercised the primary
  // can vouch for it; a cloud-only pass leaves the breaker to its half-open timer).
  // #3962 piste 4: a pass the CLOUD rescued is a primary FAILURE. Counting it as a
  // success reset the breaker on every rescued pass, so a hung vLLM never opened
  // it and every append kept paying the primary's full slice before the rescue.
  // Three rescued passes now open the breaker and the next ones go straight to
  // the cloud tier on the whole pass budget.
  const primaryRescued = (statusExercisedPrimary && statusCall.stats.fallbackUsed === true) || summaryRescued;
  // A kept-status pass was already recorded above (once per pass).
  if (!primaryCircuitOpen && !statusKeptOnLegFailure) {
    if (primaryRescued) condenseCBRecordFailure();
    else condenseCBRecordSuccess();
  }

  // #4434 (09/11) — passe de budget déterministe, sans LLM, ENTRE le générateur
  // et le plafond d'octets : le modèle dépasse le budget par section du prompt
  // dans CHAQUE section (mesure ai-01 09/11, ×1,4 à ×6,8) ; cette passe ramène
  // chaque section sous son budget en MOTS en déplaçant des puces ENTIÈRES vers
  // l'archive de la passe (rien n'est supprimé), et retire les lignes de
  // blocages RÉSOLU/REFUTE de plus de 24 h (règle #4082). Court aussi sur un
  // statut gardé verbatim (skip #4205) : déjà sous budget, la passe est no-op ;
  // sinon elle y ramène — le plafond d'octets reste le dernier recours.
  const statusBudgetPass = enforceStatusBudget(newStatus!);
  logger.info('Status budget pass (#4434)', {
    key,
    bytesBefore: statusBudgetPass.bytesBefore,
    bytesAfter: statusBudgetPass.bytesAfter,
    movedBySection: Object.fromEntries(statusBudgetPass.moved.map((m) => [m.section, m.moved])),
    retiredBlockerLines: statusBudgetPass.retiredBlockerLines.length
  });
  newStatus = statusBudgetPass.status;

  // Both operations succeeded — now auto-condense if outputs exceed size limits
  // #4872: each guard inherits ITS leg's cloud-first switch (#4434) — same lever
  // as the generating call above, so a flipped leg condenses cloud-first end to end.
  // #5106: the guard's own LLM call can bring a fresh banner back — strip its output too.
  {
    const guard = stripFailoverNotice(await condenseTextIfTooLarge(newStatus, MAX_STATUS_SIZE_BYTES, 'Status', passDeadlineMs, undefined, statusCloudFirstEnabled()));
    newStatus = guard.content;
    if (guard.notice && !statusCall.stats.servedBy) stampServedBy(statusCall.stats, guard.notice);
  }
  // #4434 G7a-3: the summary leg's shrink pass carries the section contract — a
  // 5 Ko re-condensation must not silently amputate the « États transverses »
  // section the generating leg's guard just secured.
  // #4434 G9 (d) — the #3771 scrub BEFORE the summary cap (decision c.7280397209).
  // It ran after the floor: the bytes it frees were freed too late (lines cut for
  // bytes the published summary no longer carried) and its audit prefixes were
  // published OVER the cap. `CONDENSE_SCRUB_BEFORE_CAP=0` restores the base order.
  const scrubSources = [previousStatus, ...safeMessages.map(m => m.content)];
  let summaryPreScrub: { scrubbed: string; stripped: number; strippedRefs: string[] } =
    { scrubbed: llmSummary, stripped: 0, strippedRefs: [] };
  if (process.env.CONDENSE_SCRUB_BEFORE_CAP !== '0') {
    summaryPreScrub = scrubFabricatedGitHubStates(llmSummary, scrubSources);
    llmSummary = summaryPreScrub.scrubbed;
  }
  {
    const guard = stripFailoverNotice(await condenseTextIfTooLarge(llmSummary, MAX_SUMMARY_SIZE_BYTES, 'Summary', passDeadlineMs, SUMMARY_REQUIRED_SECTIONS, summaryCloudFirstEnabled()));
    llmSummary = guard.content;
    if (guard.notice && !summaryCall.stats.servedBy) stampServedBy(summaryCall.stats, guard.notice);
    // #5106 review — the guard makes its OWN LLM call, and a model answering that
    // prompt can write a fresh identity preamble before the summary's first heading,
    // exactly as the generating leg did (the strip above ran on another text). The
    // same rule applies: the summary keeps only the body that was asked for.
    // #5106 R3 — marker-aware: when the deterministic floor already ran, its
    // omission/cut marker stays FIRST and only the text after it is stripped (34
    // measured summaries carried the identity paragraph right after that marker).
    // Summary leg only — a status starts on its first line by contract (the #3962
    // refusal guard reads it).
    llmSummary = stripSummaryPreamble(llmSummary);
  }

  // #3771: Post-LLM guardrail — the LLM has no GitHub API access and has been measured
  // fabricating terminal states (MERGÉ/CLOSED/« Merge validé ») for PR/issue numbers
  // that were OPEN. Strip any line that asserts a terminal state on a #NNNN token without
  // verbatim sourcing in the messages or previous status.
  // G9 (d): still needed after the cap — the re-condenser is an LLM, its answer can
  // fabricate again. On a floor-only pass it is a no-op (flagged lines pass through).
  {
      const statusScrub = scrubFabricatedGitHubStates(newStatus, scrubSources);
      const summaryScrub = scrubFabricatedGitHubStates(llmSummary, scrubSources);
      const totalStripped = statusScrub.stripped + summaryPreScrub.stripped + summaryScrub.stripped;
      if (totalStripped > 0) {
        logger.warn('Stripped fabricated GitHub terminal-state assertions (#3771)', {
          key,
          strippedStatus: statusScrub.stripped,
          strippedSummary: summaryPreScrub.stripped + summaryScrub.stripped,
          strippedSummaryBeforeCap: summaryPreScrub.stripped,
          strippedRefs: [...summaryPreScrub.strippedRefs, ...statusScrub.strippedRefs, ...summaryScrub.strippedRefs],
        });
      }
      newStatus = statusScrub.scrubbed;
      llmSummary = summaryScrub.scrubbed;
    }

  // #1502: Detect contradictions in generated status before committing.
  // #3329 (RECIDIVE): the previous guard appended HTML comment markers but
  // never stripped them on the next cycle, so they accumulated (7 entities ×
  // 2 cycles = 14 lines in workspace status, 3 in global). This is the
  // minimal dedup + branchement: strip stale markers before re-emitting so
  // each cycle's status carries exactly one fresh marker per conflicting
  // entity, and escalate to logger.error so the existing guard is no
  // longer a silent journal.
  // #3803 (RX38, 24/09): après détection, réconciliation déterministe — quand
  // toutes les lignes contradictoires d'une entité portent un horodatage
  // comparable, le dernier état daté gagne et les lignes plus anciennes sont
  // retirées. Sans horodatage comparable, RIEN n'est effacé et le marqueur
  // #1502 reste émis (règle approuvée par le user, arbitrage RX38).
  newStatus = newStatus!.replace(/^[ \t]*<!-- #1502 CONTRADICTION:.*-->[ \t]*\n?/gm, '').trimEnd();
  newStatus = newStatus!.replace(/^[ \t]*<!-- #3803 RECONCILED:.*-->[ \t]*\n?/gm, '').trimEnd();
  let detectedContradictions = detectStatusContradictions(newStatus!);
  let reconciledMarkers: string[] = [];
  // #4862 : les marqueurs restent des commentaires HTML MONO-LIGNE (le strip
  // les matche ligne à ligne) — le snippet aplatit les espaces, borne à 100
  // caractères et neutralise « -- » et « > » pour ne jamais fermer le marqueur.
  const snippet = (s: string) =>
    s.replace(/\s+/g, ' ').slice(0, 100).replace(/--+/g, '—').replace(/>/g, '');
  if (detectedContradictions.length > 0) {
    const reconciliation = reconcileStatusContradictions(newStatus!, detectedContradictions);
    if (reconciliation.reconciled.length > 0) {
      logger.warn('Status contradictions reconciled — latest dated state wins (#3803)', {
        key,
        reconciled: reconciliation.reconciled.map(r =>
          `${r.entity}: kept ${r.keptTimestamp}, dropped ${r.droppedLines.length} older line(s)`
        ),
      });
      newStatus = reconciliation.status;
      detectedContradictions = detectStatusContradictions(newStatus);
      reconciledMarkers = reconciliation.reconciled.map(r =>
        `<!-- #3803 RECONCILED: ${r.entity} kept «${snippet(r.keptLine)}» (${r.keptTimestamp}) — dropped ${r.droppedLines.length} older contradictory line(s): ${r.droppedLines.slice(0, 2).map(d => `«${snippet(d.line)}» (${d.timestamp})`).join(' ; ')} -->`
      );
    }
  }
  if (detectedContradictions.length > 0) {
    // #4862 : la ligne de log NOMME les lignes fautives (tronquées) — sans
    // elles, un rejet n'est pas investigable depuis le journal.
    logger.error('Status contradictions detected after LLM generation (#1502/#3329)', {
      contradictionCount: detectedContradictions.length,
      contradictions: detectedContradictions.map(c => ({
        entity: c.entity,
        states: c.conflictingStates.join(' vs '),
        lines: (c.lines ?? []).slice(0, 3).map(l => snippet(l)),
      }))
    });
    // Append HTML comment markers for visibility to next readers
    const warningLines = detectedContradictions.map(c =>
      `<!-- #1502 CONTRADICTION: ${c.entity} has conflicting states: ${c.conflictingStates.join(' vs ')}${(c.lines ?? []).length > 0 ? ` — lines: ${(c.lines ?? []).slice(0, 3).map(l => `«${snippet(l)}»`).join(' ; ')}` : ''} -->`
    ).join('\n');
    newStatus = newStatus + '\n\n' + warningLines;
  }
  if (reconciledMarkers.length > 0) {
    newStatus = newStatus + '\n\n' + reconciledMarkers.join('\n');
  }

  // #4205 honesty (review ms#1439) : un skip conserve previousStatus tel quel —
  // le frontmatter de l'archive ne doit pas prétendre le contraire.
  // #4434: a status kept after its leg failed is not an update either.
  const statusUpdated = statusDecision.regenerate && !statusKeptOnLegFailure;

  // #3962 piste 3 renforcée: stamp the durable per-key census (archive listing,
  // cross-host) on every REGENERATED status — the LLM hand-typed a wrong count
  // within a day of the incident; this line is machine-counted, stripped and
  // re-emitted fresh each cycle (same idempotence pattern as the #1502/#3803
  // markers above). Counts PAST passes only: a truncating pass returns through
  // executeTruncationFallback above and never reaches this line.
  // Guarded on `statusUpdated` (review ms#1483): a #4205 skip keeps
  // previousStatus byte-identical, so stamping there would rewrite the very
  // status that the notice and the archive frontmatter report as untouched
  // (`statusUpdated: false`) — the organ-lies defect ms#1439 closed.
  if (statusUpdated) {
    newStatus = await appendFallbackCensusLine(key, newStatus!);
  }

  // #4434 G9 (d) — the census line is the pass's LAST addition: re-apply the
  // status cap here (decision c.7280397209, defect #4942). The cap ran above, then
  // the scrub, the #1502/#3803 markers and the census line were published over it.
  // The body alone is cut; the additions keep their bytes; the omission count stays
  // true. `CONDENSE_STATUS_RECAP=0` restores the base behaviour. Same guard as the
  // census line: a kept status (#4205 skip) stays byte-identical.
  let statusRecap: StatusRecapResult | undefined;
  if (statusUpdated && process.env.CONDENSE_STATUS_RECAP !== '0'
      && Buffer.byteLength(newStatus!, 'utf8') > MAX_STATUS_SIZE_BYTES) {
    statusRecap = reapplyStatusCapAfterAdditions(newStatus!);
    if (statusRecap.applied) {
      newStatus = statusRecap.text;
    }
    logger[statusRecap.applied ? 'info' : 'warn'](
      statusRecap.applied
        ? 'Status over its cap after the pass additions — cap re-applied to the body (#4434 G9)'
        : 'Status over its cap and the body alone cannot give the bytes back (#4434 G9)',
      {
        key,
        beforeBytes: statusRecap.beforeBytes,
        afterBytes: statusRecap.afterBytes,
        limitBytes: MAX_STATUS_SIZE_BYTES,
        tailBytes: statusRecap.tailBytes,
        priorOmitted: statusRecap.priorOmitted,
        removedLines: statusRecap.removedLines,
      });
  }

  // #4434 (critère « refs/Ko >= 4,0 », WARN-only) : mesurer le statut FINAL —
  // après chaque garde qui le mute (scrub #3771, réconciliation #3803, census
  // #3962) — et signaler la prose-drift quand il rend moins de 4 ancres `#NN`
  // par Kio. Seulement les condensations NOUVELLES : un statut conservé
  // (#4205 skip, jambe morte) est l'ancien, pas une production de ce passage.
  // Mesure et signalement uniquement — aucun rejet, aucun rejeu (GO c.6723319640).
  if (diagnostic && statusUpdated) {
    const refDensity = measureStatusRefDensity(newStatus!);
    if (refDensity) {
      diagnostic.statusRefDensity = {
        ...refDensity,
        belowFloor: refDensity.density < STATUS_REF_DENSITY_FLOOR,
      };
      if (refDensity.density < STATUS_REF_DENSITY_FLOOR) {
        logger.warn('Condensed status below ref-density floor — prose drift, not payload (#4434)', {
          key,
          refs: refDensity.refs,
          kb: Number(refDensity.kb.toFixed(1)),
          density: Number(refDensity.density.toFixed(2)),
          floor: STATUS_REF_DENSITY_FLOOR,
        });
      }
    }
  }

  // Archiver les anciens messages (format Markdown)
  const archiveDir = getArchiveDir();
  ensureStoreSubdir(getSharedStatePath(), 'dashboards', 'archive');
  const dateStr = new Date().toISOString().replace(/[:.]/g, '-').substring(0, 19);
  const archivePath = path.join(archiveDir, `${key}-${dateStr}.md`);

  // Construire le contenu markdown de l'archive
  // #3962 instrumentation (proof must survive the pass): the per-leg outcome and
  // the salvage model land in the frontmatter, so an ok-with-fallback pass stays
  // quotable a posteriori from the archive alone. Until now only the TRANSIENT
  // append diagnostic carried them — measure 24/10 po-2028: the E2E proof of the
  // fleet fallback gesture existed in the returned diagnostic and nowhere on disk
  // (frontmatter had `llmGenerated`/`statusUpdated` only).
  const archiveFrontmatter = yaml.dump({
    type: 'archive',
    originalKey: key,
    archivedAt: new Date().toISOString(),
    messageCount: toArchive.length,
    llmGenerated: !!llmSummary,
    statusUpdated,
    statusOutcome: statusCall.stats.finalOutcome,
    summaryOutcome: summaryCall.stats.finalOutcome,
    ...(statusCall.stats.fallbackModel ? { statusFallbackModel: statusCall.stats.fallbackModel } : {}),
    ...(statusCall.stats.cloudFirst === true ? { statusCloudFirst: true } : {}),
    // #4434 G2: per-leg token volume survives the pass on disk (same doctrine as
    // statusFallbackModel above) — the 24h cost measure reads archives, not memory.
    ...(statusCall.stats.primaryTokens ? { statusPrimaryTokens: statusCall.stats.primaryTokens } : {}),
    ...(statusCall.stats.fallbackTokens ? { statusFallbackTokens: statusCall.stats.fallbackTokens } : {}),
    // #4434: a kept status still says why its leg died, as the truncation archive's
    // fallbackError did before this pass stopped truncating.
    ...(statusKeptOnLegFailure ? { statusLegError: truncateError(statusLegError) } : {}),
    ...(summaryCall.stats.fallbackModel ? { summaryFallbackModel: summaryCall.stats.fallbackModel } : {}),
    ...(summaryCall.stats.cloudFirst === true ? { summaryCloudFirst: true } : {}),
    ...(summaryCall.stats.primaryTokens ? { summaryPrimaryTokens: summaryCall.stats.primaryTokens } : {}),
    ...(summaryCall.stats.fallbackTokens ? { summaryFallbackTokens: summaryCall.stats.fallbackTokens } : {}),
    // #5106 (b): the model the hub ACTUALLY served each leg and why it
    // substituted, parsed from its failover banner before the banner was stripped
    // from the content — the machine-readable form of the notice, on disk like
    // the legs' fallbackModel/fallbackError above.
    ...(statusCall.stats.servedBy ? { statusServedBy: statusCall.stats.servedBy } : {}),
    ...(statusCall.stats.servedByProvider ? { statusServedByProvider: statusCall.stats.servedByProvider } : {}),
    ...(statusCall.stats.fallbackReason ? { statusFallbackReason: truncateError(statusCall.stats.fallbackReason) } : {}),
    ...(summaryCall.stats.servedBy ? { summaryServedBy: summaryCall.stats.servedBy } : {}),
    ...(summaryCall.stats.servedByProvider ? { summaryServedByProvider: summaryCall.stats.servedByProvider } : {}),
    ...(summaryCall.stats.fallbackReason ? { summaryFallbackReason: truncateError(summaryCall.stats.fallbackReason) } : {}),
    // #4434 G7a-3: an accepted-but-guard-rejected summary says WHY it is partial —
    // the audit (G7c) reads archives, not logs; without this the stamp is a label
    // with no reason attached.
    ...(summaryCall.stats.finalOutcome === 'ok-guard-rejected' && summaryCall.stats.lastError
      ? { summaryLegError: truncateError(summaryCall.stats.lastError) } : {}),
    // #4434 G9 (d): the status came out of the pass over its cap and the body was
    // cut to give the additions their bytes back — on disk, like the legs above.
    ...(statusRecap?.applied ? {
      statusRecap: {
        beforeBytes: statusRecap.beforeBytes,
        afterBytes: statusRecap.afterBytes,
        removedLines: statusRecap.removedLines,
        tailBytes: statusRecap.tailBytes,
      },
    } : {})
  });

  // #3151 Phase C residual (incident po-2025 07/10, message « adjoint ») : la
  // ligne [msg: id] DOIT survivre à l'archivage — cf. buildArchiveMessagesMarkdown.
  const archiveMessages = buildArchiveMessagesMarkdown(toArchive);

  // #4434 (09/11) — moitié « rien n'est supprimé » : les puces sorties du
  // budget et les lignes RÉSOLU/REFUTE retirées atterrissent ici, verbatim.
  // Null quand la passe n'a rien fait (pas de section fantôme).
  const statusBudgetArchiveSection = buildStatusBudgetArchiveSection(statusBudgetPass);

  const archiveContent = `---
${archiveFrontmatter.trim()}
---

# Archive : ${key}

Archivé le : ${new Date().toISOString()}
Messages : ${toArchive.length}

---

## Statut avant condensation (#3962)

${stripFailoverNotice(previousStatus).content}

---
${statusBudgetArchiveSection ? `\n${statusBudgetArchiveSection}\n\n---\n` : ''}
${archiveMessages}
`;

  // #4643 : atomique (temp+rename) — jamais de coque de 0 octet.
  // #4982 : fichier refusé en PG-primaire → lot prouvé dans le journal PG.
  const archiveFileFailed = await writeArchiveOrProveInPg(key, archivePath, archiveContent, toArchive);
  if (!archiveFileFailed) {
    logger.info('Messages archivés', { key, count: toArchive.length, archivePath });
  }

  // #5015 — rejeu des résumés manquants : une passe RÉUSSIE est l'occasion de
  // résumer ce qu'une passe ratée antérieure a archivé sans LLM (archive
  // `*-fallback.md` non marquée). Budget propre à ce rejeu (la deadline de la
  // passe est déjà consommée par status+summary) — 120 s par défaut : la réserve
  // cloud retenue avant l'appel primaire monte jusqu'à 82 s (condenseCloudReserveMs),
  // un budget de 60 s refusait l'appel primaire (`llm:budget-exhausted`, mesuré en
  // test le 23/12). Jamais bloquant : la passe de condensation est acquise
  // (archive écrite), un échec du rejeu est loggé seul. En production la passe
  // est détachée (#4527) : ce temps n'est pas pris sur la réponse de l'append.
  if (llmSummary) {
    try {
      const replayDeadlineMs = Date.now() + resolveFallbackReplayBudgetMs(process.env.FALLBACK_REPLAY_BUDGET_MS);
      const replay = await replayFallbackArchiveSummaries(key, { skipPrimary: primaryCircuitOpen, passDeadlineMs: replayDeadlineMs });
      if (replay.replayed.length > 0 || replay.failed.length > 0 || replay.deadlineReached) {
        logger.info('Fallback archive summaries replayed (#5015)', {
          key,
          replayed: replay.replayed.length,
          failed: replay.failed.length,
          deadlineReached: replay.deadlineReached === true,
        });
      }
      if (diagnostic && (replay.replayed.length > 0 || replay.failed.length > 0 || replay.deadlineReached)) {
        diagnostic.fallbackReplay = replay;
      }
    } catch (error) {
      logger.warn('Fallback archive replay failed — condensation pass unaffected (#5015)', { key, error: safeErrorString(error) });
    }
  }

  // Créer les messages système de condensation
  const now = new Date().toISOString();
  const systemMessages: IntercomMessage[] = [];

  // Ajouter le résumé LLM si disponible (#858)
  if (llmSummary) {
    const summaryMessage: IntercomMessage = {
      id: generateMessageId('system', 'system'),
      timestamp: now,
      author: {
        machineId: 'system',
        workspace: 'system'
      },
      content: `**CONDENSATION-SUMMARY** - ${now}\n\n${llmSummary}`
    };
    systemMessages.push(summaryMessage);
    logger.info('LLM summary added to dashboard', { summaryLength: llmSummary.length });
  } else {
    logger.info('LLM summary failed, but status updated - proceeding with archive', { archivedCount: toArchive.length });
  }

  const statusSizeBytes = Buffer.byteLength(newStatus!, 'utf8');
  const summarySizeBytes = Buffer.byteLength(llmSummary ?? '', 'utf8');
  // #4205 honesty (review ms#1439) : sur une passe skippée le statut n'est PAS
  // régénéré — le log et la notice ne doivent pas revendiquer une mise à jour.
  if (statusDecision.regenerate && !statusKeptOnLegFailure) {
    logger.info('Status updated from archived messages', {
      previousLength: previousStatus.length,
      newLength: newStatus!.length,
      statusSizeKB: `${(statusSizeBytes / 1024).toFixed(1)}KB`,
      summarySizeKB: `${(summarySizeBytes / 1024).toFixed(1)}KB`
    });
  } else {
    logger.info('Status kept verbatim (skip #4205)', {
      reason: statusKeptOnLegFailure ? 'status-leg-failed (#4434)' : statusDecision.reason,
      statusSizeKB: `${(statusSizeBytes / 1024).toFixed(1)}KB`,
      summarySizeKB: `${(summarySizeBytes / 1024).toFixed(1)}KB`
    });
  }

  // Ajouter le message de condensation standard avec timing et tailles
  // #2719 (ask CoursIA 25/09 20:10Z, dispatch ai-01 26/09) : le notice ne doit
  // plus revendiquer « résumé LLM généré » quel que soit le résultat. Les chemins
  // qui atteignent ce bloc ont toujours un résumé (le garde !llmSummary dévie vers
  // executeTruncationFallback, qui poste son propre [WARN] FALLBACK TRUNCATION) —
  // mais la provenance compte : un résumé sauvé par le fallback cloud est un
  // résultat dégradé, pas un succès primaire. La branche sans résumé reste
  // défensive : elle nomme l'archive au lieu de mentir avec 0.0KB.
  const summaryViaCloud = summaryCall.stats.fallbackUsed === true;
  // #2719 review follow-up (ai-01, #1233 non-blocking): the notice must carry the
  // same algebra as the outcome below — a STATUS leg salvaged by the cloud fallback
  // makes the pass `fallback-cloud` even when the summary came from the primary.
  // Qualify the status line with its own provenance so the two surfaces agree.
  const statusViaCloud = statusCall.stats.fallbackUsed === true;
  const summaryClauseBase = !llmSummary
    ? `RÉSUMÉ ABSENT (échec LLM) — messages archivés SANS résumé : \`archive/${path.basename(archivePath)}\``
    : summaryViaCloud && summaryCall.stats.cloudFirst === true
      ? `résumé généré via cloud (cloud-first #4434, ${(summarySizeBytes / 1024).toFixed(1)}KB)`
      : summaryViaCloud
        ? `résumé généré via fallback cloud (${(summarySizeBytes / 1024).toFixed(1)}KB, modèle primaire en échec)`
        : `résumé LLM généré (${(summarySizeBytes / 1024).toFixed(1)}KB)`;
  // #5166 : un résumé PUBLIÉ nomme le modèle qui l'a produit ; la branche
  // « RÉSUMÉ ABSENT » n'en publie aucun et reste telle quelle.
  const summaryClause = llmSummary ? summaryClauseBase + servedModelSuffix(summaryCall.stats) : summaryClauseBase;
  // #4205 honesty : même algebra que summaryClause — une passe skippée dit
  // « Statut conservé », pas « Statut mis à jour ».
  const statusClauseBase = !statusDecision.regenerate
    ? `Statut conservé (skip #4205, ${statusDecision.reason})`
    : statusKeptOnLegFailure
      ? `Statut conservé (jambe statut en échec : ${statusCall.stats.finalOutcome} — résumé gardé, #4434)`
      : `Statut mis à jour${statusViaCloud ? (statusCall.stats.cloudFirst === true ? ' via cloud (cloud-first #4434)' : ' via fallback cloud') : ''} (${(statusSizeBytes / 1024).toFixed(1)}KB)`;
  // #5166 : même règle — seul un statut ÉCRIT nomme son modèle ; un statut
  // conservé (skip ou jambe en échec) n'a pas de modèle à revendiquer.
  const statusClause = statusDecision.regenerate && !statusKeptOnLegFailure
    ? statusClauseBase + servedModelSuffix(statusCall.stats)
    : statusClauseBase;
  const totalElapsed = Date.now() - condensationStart;
  const condenseNotice: IntercomMessage = {
    id: generateMessageId('system', 'system'),
    timestamp: now,
    author: {
      machineId: 'system',
      workspace: 'system'
    },
    content: `**CONDENSATION** - ${now}\n\n${toArchive.length} messages archivés dans \`archive/${path.basename(archivePath)}\`\n${toKeep.length} messages conservés (plus récents)\n${statusClause}, ${summaryClause}\nDurée: ${Math.round(totalElapsed / 1000)}s (status + summary parallèle: ${Math.round(tParallelElapsed / 1000)}s)`
      + (archiveFileFailed ? archiveFileFailedClause(archiveFileFailed) : '')
  };
  systemMessages.push(condenseNotice);

  logger.info('Condensation completed', { totalElapsed: `${totalElapsed}ms` });

  if (diagnostic) {
    // #2719: distinguish a condensation salvaged by the cloud fallback (primary
    // vLLM down, z.ai glm-4.7-flash succeeded) from a clean primary success, so
    // operators can see "cloud saved it" without drilling into llm.stats.fallbackUsed.
    // #4434: a cloud-first leg (status OR summary) is the route, not a rescue.
    // Counting it would label every pass `fallback-cloud` and make the append
    // result claim "primary LLM down" while the primary served the other leg.
    const usedFallback = (statusCall.stats.fallbackUsed === true && statusCall.stats.cloudFirst !== true)
      || (summaryCall.stats.fallbackUsed === true && summaryCall.stats.cloudFirst !== true);
    diagnostic.outcome = usedFallback ? 'fallback-cloud' : 'condensed';
    if (statusKeptOnLegFailure) diagnostic.statusKept = true;
    if (archiveFileFailed) diagnostic.archiveFileFailed = archiveFileFailed;
    diagnostic.elapsedMs = totalElapsed;
    diagnostic.archivedMessageCount = toArchive.length;
  }

  return {
    ...dashboard,
    lastModified: now,
    status: {
      ...dashboard.status,
      markdown: newStatus!
    },
    intercom: {
      messages: [...systemMessages, ...toKeep],
      totalMessages: dashboard.intercom.totalMessages,
      lastCondensedAt: now
    }
  };
}

// === Handler principal ===

/**
 * Résumé d'un dashboard (pour action=list)
 */
export interface DashboardSummary {
  key: string;
  type: string;
  lastModified: string;
  lastModifiedBy: Author;
  messageCount: number;
  statusLength: number;
  intercomLength?: number;
  totalLength?: number;
  utilizationPct?: number;
  /**
   * #4187 — le fichier GDrive et le miroir PG de cette clé divergent au-delà
   * du seuil : les compteurs de CETTE entrée viennent de la surface servie
   * (PG), l'autre surface est périmée. Un consommateur qui agit (merge,
   * purge, triage) doit relier par `read` avant de se fier aux chiffres.
   */
  mirrorDiverged?: boolean;
  mirrorDivergedDetail?: string;
  /**
   * #4608 — la dernière passe de condensation est enregistrée `ok`/`truncated`
   * dans le registre durable mais la moitié fichier n'a pas été écrite depuis
   * avant la passe (au-delà de la grâce) : le rétrécissement n'est garanti que
   * côté PG. Un [WARN] attribué (lastSeat) a été posté sur la clé.
   */
  condensationLandingMissed?: boolean;
}

/** Echo of effective request parameters (after defaults applied) */
export interface DashboardRequestEcho {
  action: string;
  type?: string;
  machineId?: string;
  workspace?: string;
  section?: string | null;
  intercomLimit?: number | null;
}

/**
 * #5342 — what a read left out of the intercom. Present only when something was
 * left out, and placed BEFORE `data`: a cut output keeps its first keys (#5042).
 */
export interface DashboardReadTruncation {
  servedMessages: number;
  /** Length of the list the page was taken from (after mentionsOnly). */
  totalMessages: number;
  /** Characters served, counted as in `sizes` (content + 110 per message). */
  servedChars: number;
  /** null = no character budget on this read. */
  budgetChars: number | null;
  olderOmitted: number;
  newerOmitted: number;
  /** Same call with this `messageEnd` serves the older page; null = nothing older. */
  resume: { messageEnd: number } | null;
}

/** #5342 — what a cut `census` leaves out. It serves the OLDEST rows, whole. */
export interface DashboardCensusTruncation {
  servedMessages: number;
  totalMessages: number;
  /** Characters of the rows served, as the MCP edge renders them. */
  servedChars: number;
  budgetChars: number;
  newerOmitted: number;
  /** Same call with this `since` serves the next rows: none twice, none lost. */
  resume: { since: string };
}

/** #5342 — what a cut list of archives leaves out. It serves the NEWEST names. */
export interface DashboardArchiveListTruncation {
  servedArchives: number;
  totalArchives: number;
  servedChars: number;
  budgetChars: number;
  olderOmitted: number;
}

/** Size metrics for dashboard content */
export interface DashboardSizes {
  statusLength: number;
  intercomLength: number;
  totalLength: number;
  /**
   * #3174 defect 5 — the threshold that STRIKES FIRST. The preemptive condense
   * (the LLM pass that bills minutes to the in-flight append) fires here, not at
   * the hard cap; the field previously reported the cap, describing no observable
   * event. utilizationPct keeps the hard cap as denominator, so the exact point
   * where condensation starts reads 92.0% — arithmetically consistent with this
   * field (47104/51200).
   */
  condensationThreshold: number;
  /** The hard ceiling behind the preemptive threshold (MAX_DASHBOARD_SIZE_BYTES). */
  hardCapBytes: number;
  utilizationPct: number;
}

/**
 * Résultat de l'outil roosync_dashboard
 */
export interface DashboardResult {
  success: boolean;
  action: string;
  key: string;
  type: string;
  request?: DashboardRequestEcho;
  sizes?: DashboardSizes;
  /**
   * #5342 — what a read left out; absent when nothing was left out. `read`:
   * the intercom page (`DashboardReadTruncation`). `user_questions`: the lanes
   * page (`UserQuestionsTruncation`). `census`: the oldest rows
   * (`DashboardCensusTruncation`). `read_archive` without a file: the newest
   * names (`DashboardArchiveListTruncation`). The action tells them apart.
   */
  truncation?: DashboardReadTruncation | UserQuestionsTruncation
    | DashboardCensusTruncation | DashboardArchiveListTruncation;
  data?: Partial<Dashboard>;
  messageCount?: number;
  condensed?: boolean;
  archivedCount?: number;
  /**
   * #4439 (5e récidive des canoniques absents) — set when `read` was served
   * from a DriveFS conflict-copy twin (`key (N)`) because the canonical file
   * is absent from THIS seat's file half (per-mount name deviation measured
   * on web1 30-31/10). The value is the fork key actually read. Deliberately
   * absent (not empty) on canonical reads to keep the historical payload
   * shape. Read-only signal: write paths never resolve twins (#4439 scope —
   * the merge decision belongs to the store owner). When the twin carries a
   * #3782 retirement mark that its own content contradicts (messages newer
   * than `retiredAt` — fork resurrected by live traffic, 6th facet, web1
   * 31/10), `message` says so explicitly: the mark is STALE, the twin is the
   * only live copy on this seat's file half.
   */
  resolved_from_fork?: string;
  /**
   * #2719 (ask CoursIA 25/09 20:10Z, dispatch ai-01 26/09) — true when a
   * condensation pass archived messages WITHOUT any LLM summary (truncation
   * fallback). `condensed: true` alone reads as success; this field exposes
   * the summary loss at the top level for consumers that don't drill into
   * condenseDiagnostic. Deliberately absent (not false) on clean passes to
   * keep the historical payload shape.
   */
  summaryFailed?: boolean;
  /**
   * #3782 (résurrection CoursIA 26/09) — set when the dashboard was ABOVE the
   * condensation threshold at append time but the condensation did NOT run
   * (condense lock held by another process, or #2464 unchanged-content skip).
   * Before this field, a saturated dashboard could sit at 300 %+ for hours
   * with every append reporting plain success — the stall was only visible in
   * host-local logs. LLM failures are NOT here: they already surface via the
   * message suffix and condenseDiagnostic. Since #5143 a status `update` that
   * carries the total over the threshold reports the same stall here.
   */
  condensationStalled?: 'lock-held' | 'unchanged-hash';
  /**
   * #4527 — la condensation requise a été lancée APRÈS la réponse (passe
   * détachée, verrou condense déjà acquis par cet append). Le message est
   * persisté ; `sizes`/`messageCount` décrivent l'état post-append AVANT la
   * passe. Son issue (archivage, fallback cloud, échec) n'est pas dans cette
   * réponse : elle va au journal de l'hôte et au `lastCondensedAt` de la
   * prochaine lecture. Délibérément absent sur le chemin synchrone
   * (`CONDENSE_DETACHED=0`) pour ne pas changer la forme du payload historique.
   * Since #5143 a status `update` that crosses the threshold arms the same
   * pass and sets this field too.
   */
  condensationDeferred?: true;
  /**
   * Stall diagnostics (web2 05/10, incident stall 04/10) — identity of the
   * current condense-lock holder when condensationStalled='lock-held'
   * (`machine:workspace#pid`). Absent when the stall is 'unchanged-hash',
   * when the append eventually condensed, or when the lock was unreadable.
   */
  condensationStallLockHolder?: string;
  /** Stall diagnostics — age in ms of the condense lock at stall time (PG clock when the PG layer holds it, else holder.acquiredAt). */
  condensationStallLockAgeMs?: number;
  /**
   * #4527 review (ai-01, 04/11) — qualifie `condensationStalled='lock-held'` :
   * true quand le verrou est tenu par la passe détachée de CE process (état
   * nominal — la condensation progresse, son issue va au journal), absent quand
   * il l'est par un détenteur étranger (vrai stall).
   */
  condensationStallLockOwnPass?: true;
  /**
   * #5359 — PG's verdict on the holder of a `lock-held` stall: `alive` = a live
   * PG session holds the lock's beacon (a pass is really in flight, bounded by
   * the TTL); `unknown` = no beacon declared, or no answer (the TTL is then the
   * only bound). Absent when PG gave no verdict at all (machine-local layer).
   */
  condensationStallLockHolderLiveness?: RooSyncLockHolderLiveness;
  /**
   * #5359 — the condense lock is older than the bound (TTL + clock skew) at
   * which it must be reclaimed: an abnormal stall, said instead of left to read
   * as an ordinary one. The next append retries the reclaim.
   */
  condensationStallLockPastBound?: true;
  /**
   * #5359 — the condense pass this append launches took the lock from a holder
   * whose PG session was gone: it did not wait for the TTL.
   */
  condensationLockReclaimed?: true;
  /**
   * #4536 (#4527 follow-up) — issue de la dernière passe de condensation
   * DÉTACHÉE terminée pour cette clé dans CE process (ok / fork-suspected /
   * gdrive-degraded / error), avec son diagnostic complet. L'append qui a
   * lancé la passe a répondu avant sa fin (`condensationDeferred`) : c'est à
   * la prochaine lecture/append que son verdict remonte. Absent tant qu'aucune
   * passe détachée n'a terminé ; la voie synchrone (`CONDENSE_DETACHED=0`)
   * rapporte déjà via `condenseDiagnostic` et ne remplit pas ce champ.
   */
  condensationLastOutcome?: DetachedCondenseOutcome;
  /**
   * ms#1339 — présent quand l'auteur a été résolu depuis le process hôte
   * (`author` absent), ex. `process-default: myia-ai-01|roo-extensions`. Un
   * append passerelle sans `author` était attribué en silence à la lane hôte
   * (occurrences 03/10, classe #3591/#3230) ; la dérivation est visible au
   * moment du geste, l'émetteur corrige avant le watchdog. Délibérément
   * absent (pas de valeur vide) quand `author` est fourni — information,
   * jamais un rejet (les sièges mono-lane légitimes passent toujours).
   */
  authorResolution?: string;
  /**
   * #5232 (décision ai-01 27/12, volet lane-path-author) — présent quand le
   * workspace de l'auteur était un CHEMIN de poste et qu'il a été résolu vers
   * le nom d'espace de son clone principal (ascendance git #5825) AVANT
   * d'être écrit : `from` → `to`, `root`, `relation` et `via`. Absent quand
   * l'espace était déjà un nom, ou quand le chemin n'est dans aucun dépôt
   * (gardé tel quel). Le message écrit porte l'espace résolu ; aucun message
   * déjà écrit n'est réécrit.
   */
  authorWorkspaceResolution?: AuthorWorkspaceResolution;
  /**
   * #4003 — append-only : la forme NORMALISÉE des tags effectivement persistée
   * (variants casse/crochets pliés, tags vides/unsafe écartés). Absent quand
   * l'appel n'a pas passé de tags, pour garder la forme historique du payload.
   */
  tags?: string[];
  /**
   * #3782 (WARNING NanoClaw #1242) — merge-only : aucun historique d'archive
   * lisible sur cet hôte alors que les vues sources amènent des messages
   * absents de la cible. Ces entrées n'ont PAS été vérifiées contre les
   * tombstones : risque de résurrection d'archivés. Posé uniquement dans ce
   * cas ; absent quand les tombstones ont vérifié l'union (Set, même vide).
   */
  tombstonesUnavailable?: boolean;
  message?: string;
  dashboards?: DashboardSummary[];
  /**
   * #3482-follow — DriveFS conflict-copy families found while listing. Present
   * ONLY when at least one fork exists, so a clean store keeps the historical
   * payload shape. A non-empty array means the same logical dashboard is
   * readable under several keys and writers may be diverging between them.
   */
  forks?: DashboardForkGroup[];
  archives?: string[];
  archiveData?: { key: string; archivedAt: string; messageCount: number; messages: IntercomMessage[] };
  /**
   * #5002 — (census) the archived journal rows carrying the requested tags,
   * oldest first. Present only on a SERVED census; absent when `success:false`
   * says PG did not answer, because a census is never served partial.
   */
  messages?: IntercomMessage[];
  /**
   * #5002 — (census) `'complete'` when one query answered for the whole
   * journal; any other value is the reason no list was served at all.
   */
  pgCensusWindow?: 'complete' | Exclude<ArchivePgGap, null>;
  /**
   * #5960 — (census) on `pgCensusWindow: 'timeout'` only: the step that was
   * running when the window closed — `connection`, `probe` (the question « are
   * the indexes of migration 014 VALID? ») or `statement`. Absent on any other
   * reason: the three steps used to write the same `timeout`.
   */
  pgCensusStep?: CensusStep;
  /**
   * #5960 — (census) same case: the predicate the census statement was sent
   * on — `index` (the indexes of migration 014), `before` (the predicate of
   * before), or `null` when the statement was never reached.
   */
  pgCensusPredicate?: CensusPredicate | null;
  /**
   * #5148 — (read) the lanes' pinned blocks, alphabetical by lane. Present on
   * `section:'pinned'` (all blocks, served) and on `section:'all'` whenever
   * blocks exist; absent otherwise, so a store with no pinned blocks keeps the
   * historical payload shape.
   *
   * #5057 — on a plain read of `global` (`section:'all'`) this carries the
   * CALLER's own block only (`[]` when the caller pinned nothing): the other
   * lanes' blocks are described by `pinnedIndex` instead of being sent in full.
   * `section:'pinned'` still returns every block in full. On an `update`, this
   * carries the caller's own block as written (empty after a removal).
   */
  pinned?: PinnedBlock[];
  /**
   * #5148 — number of LIVE pinned blocks on the key, all lanes counted (the
   * total is reported even when only the caller's block is served).
   */
  pinnedCount?: number;
  /**
   * #5057 — (read `global` section:'all') index of every live block: lane,
   * question count, age, size — never its content. Absent on `section:'pinned'`
   * (which serves the blocks themselves) and on other dashboard types.
   */
  pinnedIndex?: PinnedIndexEntry[];
  /**
   * #5148 — (read) why the pinned view may be partial: `null` = PG answered for
   * the whole key; any other value = no block list was served at all (a pinned
   * read is never served partial). Absent when PG was not consulted for a
   * reason the seat cannot fix (`no-url` on `section:'all'` — no PG half, the
   * historical file-only shape stands) — `section:'pinned'` says it in
   * `message` with `success:false`.
   */
  pinnedWindow?: Exclude<ArchivePgGap, null>;
  /**
   * #5148 — (update, section:'pinned') the write's structured outcome: reason,
   * block and total bytes. Absent on the status update path.
   */
  pinnedUpdate?: {
    reason: RooSyncPinnedWriteOutcome['reason'];
    blockBytes?: number;
    dashboardBytes?: number;
    detail?: string;
  };
  /**
   * #5002 — (census) `true` when the rows were matched by tag OR by the
   * leading `[TAG]` token of the body. The escalation organ counts a census
   * only on this announcement: 97 of 215 repairs it reads carry the token
   * alone, and a tags-only census rang declarations their repair had closed.
   */
  leadingTokens?: boolean;
  /**
   * #5042 — (census, aggregate:true) the counts of the rows a full census
   * would serve, without their bodies. Present only on a served aggregate.
   */
  censusCounts?: DashboardCensusCounts;
  /**
   * #5295 — (user_questions) the served view of the questions asked to the
   * user, per lane. Present only on a SERVED view; absent when `success:false`
   * says no view was served — an empty list must never read as « zero
   * question ».
   */
  userQuestions?: UserQuestionsView;
  /**
   * #5295 — (user_questions) why no view was served: the NAMED cause (python
   * absent, collector not found, timeout, exit ≠ 0, unreadable output) and
   * what the action tried to run. Present only on a degraded answer.
   */
  userQuestionsDegraded?: UserQuestionsDegraded;
  /**
   * #4131 residual (review ms#1934) — how complete the PG half of a
   * `read_archive` answer is. `'complete'` = PG answered for the whole key;
   * any other value is the reason the window may be this seat's mirror alone
   * (the same reason `message` spells out). Present only when PG was actually
   * consulted, so a fork-family name that PG cannot serve carries no field.
   */
  pgArchiveWindow?: 'complete' | Exclude<ArchivePgGap, null>;
  /**
   * Listing only (review ms#1934, po-2023 finding 1) — which identity budget
   * stopped the file↔batch comparisons: `'comparisons'` = the 64-pair cap,
   * `'time'` = the 1 500 ms clock, `null` = neither ran out.
   */
  identityBudgetStop?: 'comparisons' | 'time' | null;
  /**
   * #4981 — a `read_archive` that found no content, when this seat DOES list
   * the file: `stat` sees it, the read returns ENOENT (DriveFS serving the name
   * without its payload — ai-01 28/11, 1 215 archives). Absent when the file
   * is not there at all, so « introuvable » alone keeps meaning absent.
   */
  localFile?: 'unreadable';
  overview?: Record<string, {
    key: string;
    status: string;
    intercom: { totalMessages: number; recentMessages: IntercomMessage[] };
    lastModified: string;
    lastModifiedBy: Author;
  } | null>;
  /** Per-target cross-post outcomes (v3 #1363). Present only when args.crossPost was used. */
  crossPost?: Array<{ key: string; ok: boolean; error?: string; writeVerification?: WriteVerifyResult; note?: string }>;
  /**
   * Raw markdown content (#1832). Present only when format='markdown' (default)
   * for read/read_overview. When present, registry returns this directly as text
   * instead of JSON.stringify of the full DashboardResult.
   */
  markdownContent?: string;
  /**
   * Per-pass condensation telemetry (2026-04-20). Present whenever condensation
   * was attempted (append with size over threshold, or explicit condense
   * action). Each entry reports phase + outcome + LLM call stats so operators
   * can tell "LLM down" from "LLM returned null content" without tailing logs.
   *
   * An append can have up to 2 entries (preemptive + reactive). A condense
   * action has 1 (manual). No entry means no condensation was attempted.
   */
  condenseDiagnostic?: CondenseAttemptInfo[];
  /**
   * Count of parts the incoming content was split into (#1589). `1` means no
   * split was performed (content fit under MAX_INDIVIDUAL_MESSAGE_BYTES).
   * Present only on `append` results.
   */
  splitCount?: number;
  /**
   * #3482 — post-write fork verification. Present ONLY when the write is
   * suspected to have been deviated by DriveFS/Windows to a ` (N).md` fork
   * (canonical didn't reflect our write, or a fresh collision-named sibling
   * appeared in the write window). Absent = write verified landed (or the
   * verification itself was unavailable — never blocks the write path).
   */
  writeVerification?: WriteVerifyResult;
  /**
   * #4439 Attendé 2 — merge-only : garde de relecture canonique. Présent
   * UNIQUEMENT quand la garde a ÉCHOUÉ après l'écriture de l'union (canonique
   * absent des deux vues, ou messages de l'union invisibles à la relecture —
   * tombstones refetchés #4527 déjà appliqués). `reason`: 'canonical-absent' |
   * 'union-incomplete' ; `missingIds` : les ids non visibles (pour
   * 'canonical-absent', l'union entière). Absent = canonique relu, existant et
   * porteur de l'union — c'est cette relecture, pas la réponse de l'appel,
   * qui fait foi (5e récidive de la famille fork, web1 30/10).
   */
  canonicalGuard?: { ok: false; reason: 'canonical-absent' | 'union-incomplete'; missingIds: string[] };
  /**
   * Wall-clock breakdown of the append call (#1589). Populated on every
   * `append` result so operators can attribute latency to condensation phases
   * vs disk write vs other work without tailing MCP logs. Times are in ms.
   */
  durationBreakdown?: {
    totalMs: number;
    preemptiveCondenseMs: number;
    reactiveCondenseMs: number;
    writeMs: number;
    /**
     * #4286 — décomposition de `writeMs` par étape (verrou, PG, GDrive,
     * vérification). Présent sur tout append dont le chemin d'écriture a
     * rapporté au moins une étape.
     */
    writeBreakdown?: WriteStageTimings;
  };
  /** Advisory warning (#2306). Non-blocking hint for agents about suboptimal usage patterns. */
  warning?: string;
  /**
   * #5859 — one-line warning present when this seat has a PostgreSQL URL but
   * the backfill-marker lookup FAILED, so the read was served from the file
   * copy: names the newest item served so the reader does not have to compare
   * dates. Absent once PG serves.
   */
  fileCopyNotice?: string;
  /**
   * #5884 — one-line warning present when the PostgreSQL read was TENTÉE and
   * FAILED (the file served the answer): names the newest item served. Absent
   * when PG answered "no row", when the gate is off, and when PG served.
   * Distinct from `fileCopyNotice` (#5859: the marker lookup failed instead).
   */
  pgReadFailureNotice?: string;
  /**
   * #5295 (tranche 3) — contrôle des champs du mandat user (format du 25/09)
   * sur un append ASK-USER. Présent seulement quand l'append est une
   * déclaration ASK-USER (une fermeture, une sonnerie ou un cross-post ne pose
   * rien : absent, pas un objet vide). L'append passe toujours ; les champs
   * manquants sont dans `warning` et `message`.
   */
  askUserMandate?: AskUserMandateCheck;
  /**
   * #3276 idempotent append: true when the append was SKIPPED because an entry
   * with the same caller-provided `messageId` already exists (transcript-fork
   * double-execution guard). Present only on `append` results, and only when
   * the caller passed an explicit messageId.
   */
  deduplicated?: boolean;
}

/**
 * Build request echo from effective args (after defaults applied).
 */
function buildRequestEcho(args: DashboardArgs): DashboardRequestEcho {
  const echo: DashboardRequestEcho = {
    action: args.action,
    type: args.type,
    section: args.section ?? null,
    intercomLimit: args.intercomLimit ?? null,
  };
  if (args.machineId) echo.machineId = args.machineId;
  if (args.workspace) echo.workspace = args.workspace;
  return echo;
}

/**
 * Build size metrics from a dashboard object.
 */
/**
 * #5960 — the sizes arithmetic alone, so the batched LIST path (which never
 * materializes a Dashboard: the PG reader measures the same UTF-16 lengths)
 * and buildSizes cannot drift apart.
 */
function sizesFromLengths(statusLength: number, intercomLength: number): DashboardSizes {
  const totalLength = statusLength + intercomLength + 200;
  return {
    statusLength,
    intercomLength,
    totalLength,
    condensationThreshold: PREEMPTIVE_CONDENSE_THRESHOLD_BYTES,
    hardCapBytes: MAX_DASHBOARD_SIZE_BYTES,
    utilizationPct: Math.round((totalLength / MAX_DASHBOARD_SIZE_BYTES) * 1000) / 10
  };
}

function buildSizes(dashboard: Dashboard): DashboardSizes {
  const statusLength = dashboard.status.markdown.length;
  const intercomLength = dashboard.intercom.messages.reduce(
    (sum, msg) => sum + msg.content.length + 110, 0
  );
  return sizesFromLengths(statusLength, intercomLength);
}

/** #5342 — intercom characters a markdown read serves unless `maxChars` says otherwise. */
export const DEFAULT_READ_INTERCOM_CHARS = 8000;

/**
 * #5342 — characters a `census`, or a list of archives, serves unless `maxChars`
 * says otherwise. Measured on 2 January 2027: one day of the tag DONE was 666 105
 * characters, more than twice the 300 000 at which the server cuts any output (the
 * JSON then no longer parses); 856 archive names were 47 970.
 */
export const DEFAULT_JOURNAL_READ_CHARS = 16_000;

/** Size of one element of a top-level array in the answer, as `registry.ts` renders it (two-space JSON). */
function renderedRowChars(row: unknown): number {
  const json = JSON.stringify(row, null, 2);
  return json.length + 4 * json.split('\n').length + 2;
}

/**
 * #5342 — the rows a `census` serves: the oldest first, whole, until the budget.
 *
 * A page breaks only where the timestamp changes. `since` is inclusive: rows of one
 * instant on both sides of a break would be served twice, and a page made of that
 * instant alone would resume on itself. The first instant is always served whole, so a
 * page is never empty and paging always advances.
 */
function selectCensusPage(
  rows: IntercomMessage[],
  maxChars: number | undefined,
): { messages: IntercomMessage[]; truncation?: DashboardCensusTruncation } {
  const budget = maxChars ?? DEFAULT_JOURNAL_READ_CHARS;
  if (budget === 0) return { messages: rows };
  let end = 0;
  let servedChars = 0;
  while (end < rows.length) {
    let next = end;
    let cost = 0;
    do {
      cost += renderedRowChars(rows[next]);
      next++;
    } while (next < rows.length && rows[next].timestamp === rows[end].timestamp);
    if (end > 0 && servedChars + cost > budget) break;
    servedChars += cost;
    end = next;
  }
  if (end === rows.length) return { messages: rows };
  return {
    messages: rows.slice(0, end),
    truncation: {
      servedMessages: end,
      totalMessages: rows.length,
      servedChars,
      budgetChars: budget,
      newerOmitted: rows.length - end,
      resume: { since: rows[end].timestamp },
    },
  };
}

/** #5342 — the names a list of archives serves: the newest first, until the budget. */
function selectArchiveNames(
  archives: string[],
  maxChars: number | undefined,
): { archives: string[]; truncation?: DashboardArchiveListTruncation } {
  const budget = maxChars ?? DEFAULT_JOURNAL_READ_CHARS;
  if (budget === 0) return { archives };
  let end = 0;
  let servedChars = 0;
  while (end < archives.length) {
    const cost = renderedRowChars(archives[end]);
    if (end > 0 && servedChars + cost > budget) break;
    servedChars += cost;
    end++;
  }
  if (end === archives.length) return { archives };
  return {
    archives: archives.slice(0, end),
    truncation: {
      servedArchives: end,
      totalArchives: archives.length,
      servedChars,
      budgetChars: budget,
      olderOmitted: archives.length - end,
    },
  };
}

/** #5342 — omitted messages listed one per line; beyond, only their number is given. */
const MAX_LISTED_OMITTED = 40;

/**
 * #5342 — the page of messages a read serves: from `messageEnd` back, whole
 * messages, no gap, until `intercomLimit` or the character budget is reached. No
 * gap is what makes `resume` true. The newest message of the page is always served,
 * whatever its size, so a page is never empty and paging always advances.
 *
 * A `json` read keeps no default budget: programs read it (escalations organ,
 * question collector), and a silent cut there would read as "nothing to report".
 */
function selectReadPage(
  candidates: IntercomMessage[],
  args: DashboardArgs
): { messages: IntercomMessage[]; truncation?: DashboardReadTruncation } {
  const total = candidates.length;
  const end = args.messageEnd ?? total;
  if (end > total) {
    throw new Error(
      `messageEnd (${end}) dépasse la liste (${total} message(s)) : le tableau a été condensé ` +
      `depuis la page précédente. Relire sans messageEnd.`
    );
  }
  const floor = args.intercomLimit ? Math.max(0, end - args.intercomLimit) : 0;
  const budget = args.maxChars ?? (args.format === 'json' ? 0 : DEFAULT_READ_INTERCOM_CHARS);

  let first = end;
  let servedChars = 0;
  while (first > floor) {
    const cost = candidates[first - 1].content.length + 110;
    if (budget > 0 && first < end && servedChars + cost > budget) break;
    servedChars += cost;
    first--;
  }

  const messages = candidates.slice(first, end);
  if (messages.length === total) return { messages };
  return {
    messages,
    truncation: {
      servedMessages: messages.length,
      totalMessages: total,
      servedChars,
      budgetChars: budget > 0 ? budget : null,
      olderOmitted: first,
      newerOmitted: total - end,
      resume: first > 0 ? { messageEnd: first } : null
    }
  };
}

/**
 * #5342 — head of the Intercom section when the page is partial: how to get the
 * rest, then one line per older message (position, time, lane, first line), so a
 * lane sees what it did not get and can ask for that message alone.
 */
function buildTruncationNotice(
  candidates: IntercomMessage[],
  t: DashboardReadTruncation,
  machineId: string,
  workspaceId: string
): string {
  const lines = [
    `> **${t.servedMessages} message(s) servi(s) sur ${t.totalMessages}** (${t.servedChars} caractères` +
    `${t.budgetChars !== null ? `, plafond ${t.budgetChars}` : ''}).` +
    `${t.newerOmitted > 0 ? ` ${t.newerOmitted} plus récent(s) : relire sans \`messageEnd\`.` : ''}`
  ];
  if (t.resume) {
    lines.push(
      `> Page plus ancienne : même appel avec \`messageEnd:${t.resume.messageEnd}\`. ` +
      `Un seul message n : \`messageEnd:n, intercomLimit:1\`. Tout : \`maxChars:0\`.`,
      '',
      `Messages plus anciens, non servis ici :`,
      ''
    );
    const oldestListed = Math.max(0, t.olderOmitted - MAX_LISTED_OMITTED);
    for (let i = t.olderOmitted - 1; i >= oldestListed; i--) {
      const msg = candidates[i];
      const firstLine = (msg.content.split('\n').find(l => l.trim() !== '') ?? '').replace(/^[\s#>*-]+/, '');
      const title = firstLine.length > 110 ? `${firstLine.slice(0, 110)}…` : firstLine;
      const mine = isMentioned(parseMentions(msg.content), machineId, workspaceId);
      lines.push(
        `- ${i + 1} · ${msg.timestamp.slice(0, 16)}Z · ${msg.author.machineId}|${msg.author.workspace} · ` +
        `${title} (${msg.content.length} c.)${mine ? ' **← vous mentionne**' : ''}`
      );
    }
    if (oldestListed > 0) lines.push(`- … et ${oldestListed} message(s) plus ancien(s).`);
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * #4135 (revue ai-01/NanoClaw 08/10) — actions du dashboard qui ÉCRIVENT un
 * stamp d'auteur. L'ensemble est **dérivé des sites `lastModifiedBy:` réels**
 * du fichier, pas de l'intention : l'énumération écrite à l'intention est
 * précisément ce qui avait laissé `merge` et `scrub` hors du premier gate.
 *
 *   write  → handleWrite   l.5377  `lastModifiedBy: author`
 *   scrub  → handleScrub   l.5484  `lastModifiedBy: { machineId: resolvedMachineId, … }`
 *   append → handleAppend  l.5785  `lastModifiedBy: author`
 *   append → handleAppend  l.6044  `lastModifiedBy: author`
 *   merge  → handleMerge   l.6853  `lastModifiedBy: author`
 *   update → handleUpdate  l.7534  `lastModifiedBy: author`
 *
 * Plus un 7e site hors handler : `createEmptyDashboard` l.2400 (helper de
 * création) — atteint uniquement depuis write/append/update (l.5412, 5645,
 * 5653, 5663, 5670, 5680, 6078, 7557), jamais depuis read/list/delete/
 * read_archive/read_overview, comme sa propre docstring l'énonce. Il n'ajoute
 * donc aucune action au périmètre ; le test de dérive résout un tel helper par
 * ses appelants et exige que chacune de ces actions soit déclarée ici.
 *
 * Hors ensemble, parce que ce ne sont PAS des écritures d'identité : les
 * recopies `lastModifiedBy: dashboard.lastModifiedBy` (l.1919/2265/5270/6262/
 * 6392) et les déclarations de type (l.4555/4664). Le health flotte lit
 * `lastModifiedBy.machineId` (l.2129) — c'est ce champ, et lui seul, qui fait
 * d'une machine une machine « online ».
 *
 * Un test de dérive (`__tests__/dashboard-author-gate.test.ts`) relit ce
 * fichier, retrouve chaque site d'écriture et son handler, et échoue si un
 * handler porteur d'un site n'est pas couvert par cet ensemble.
 */
const STAMPING_ACTIONS: ReadonlySet<string> = new Set([
  'append',
  'write',
  'update',
  'merge',
  'scrub'
]);

/**
 * Handler pour l'outil roosync_dashboard
 */
export async function roosyncDashboard(rawArgs: unknown): Promise<DashboardResult> {
  // Capture messageId BEFORE Zod parsing to preserve custom IDs
  const customMessageId = typeof rawArgs === 'object' && rawArgs !== null && 'messageId' in rawArgs
    ? (rawArgs as any).messageId
    : undefined;

  if (customMessageId) {
    logger.debug('Custom messageId captured', { customMessageId, rawArgsType: typeof rawArgs });
  }

  // Validate args using Zod schema to ensure type safety
  let args: DashboardArgs;
  try {
    args = DashboardArgsSchema.parse(rawArgs);
  } catch (e) {
    logger.error('Invalid args for roosync_dashboard', { error: String(e) });
    throw new Error(`Invalid arguments: ${String(e)}`);
  }

  // The custom messageId is stored in pendingMessageIds Map after key is computed
  // This happens below when handling the append action

  // Build request echo for all responses
  const requestEcho = buildRequestEcho(args);

  // action=list et read_overview ne nécessitent pas de type
  if (args.action === 'list') {
    return handleList(requestEcho);
  }
  if (args.action === 'read_overview') {
    const resolvedMachineId = args.machineId ?? getLocalMachineId();
    const resolvedWorkspace = args.workspace ?? getLocalWorkspaceId();
    return handleReadOverview(resolvedMachineId, resolvedWorkspace, args, requestEcho);
  }
  // #5002 : le census lit le journal, pas un dashboard — `type` ne fait que le
  // restreindre à une clé.
  if (args.action === 'census') {
    return handleCensus(args, requestEcho);
  }
  // #5295 : `user_questions` lit le registre des questions posées au user
  // (entrées `ASK-USER` du `global`) par le collecteur — pas une clé de
  // dashboard, donc pas de `type` requis.
  if (args.action === 'user_questions') {
    return handleUserQuestions(args, requestEcho);
  }

  // #1935 Cluster B: refresh delegates to the inventory tool (no dashboard key).
  // update (#3549 Option A) rejoint le chemin v3 commun : type requis, même
  // buildDashboardKey que read/write/append, mêmes verrous — routé dans le
  // switch ci-dessous. La délégation legacy vers DASHBOARD.md est supprimée.
  if (args.action === 'refresh') {
    return handleRefresh(args, requestEcho);
  }

  if (!args.type) {
    throw new Error('type est requis pour action=' + args.action);
  }

  const resolvedMachineId = args.machineId ?? getLocalMachineId();
  const resolvedWorkspace = args.workspace ?? getLocalWorkspaceId();

  // #5139 — clé `machine` alias : refus fail-closed AVANT le gate du stamp
  // (#4135) et avant buildDashboardKey, les verrous et la redirection #3782 —
  // une écriture sous un alias court, une graphie de casse ou une faute de
  // frappe ne crée pas de clé parasite ; la clé canonique est nommée dans le
  // message. AVANT le gate : la forme de la CIBLE ne dépend pas du stamp
  // (l'identité assertionnée serait l'id aliasé lui-même, que le gate refuse
  // d'un tout autre motif) ; refuser la cible d'abord rend le refus
  // déterministe et nommable — rien n'est écrit, donc aucun stamp à attester.
  if (
    (args.action === 'append' || args.action === 'write' || args.action === 'update') &&
    args.type === 'machine'
  ) {
    const refusal = machineKeyRefusal(resolvedMachineId, machineIdsAdmissibleForKey());
    if (refusal) {
      logger.warn('[#5139] écriture refusée — clé de machine non canonique', {
        action: args.action,
        form: refusal.form,
        rawMachineId: refusal.rawMachineId,
        refusedKey: refusal.refusedKey,
      });
      return {
        success: false,
        action: args.action,
        key: machineKeyRefusalResultKey(refusal),
        type: 'machine',
        request: requestEcho,
        message: machineKeyRefusalMessage(refusal),
      };
    }
  }

  // #5870 — le défaut « workspace » ne doit pas être le dossier du serveur.
  // Un `append`/`write`/`update` de type `workspace` SANS `workspace`
  // explicite, dont le défaut résout sur le dossier du paquet serveur
  // (`roo-state-manager`), écrirait sur une clé qui n'est le dashboard
  // d'aucun workspace. Refus fail-closed, avant le gate du stamp et avant
  // `buildDashboardKey` : rien n'est écrit, donc aucun stamp à attester.
  // Un `workspace` donné explicitement passe toujours.
  if (
    (args.action === 'append' || args.action === 'write' || args.action === 'update') &&
    args.type === 'workspace' &&
    args.workspace === undefined
  ) {
    const refusal = serverDirWorkspaceRefusal(args.author?.workspace);
    if (refusal) {
      logger.warn('[#5870] écriture refusée — le défaut workspace est le dossier du serveur', {
        action: args.action,
        source: refusal.source,
        sourcePath: refusal.sourcePath,
        refusedKey: refusal.refusedKey,
        expectedKey: refusal.expectedKey,
      });
      return {
        success: false,
        action: args.action,
        key: refusal.expectedKey ?? refusal.refusedKey,
        type: 'workspace',
        request: requestEcho,
        message: refusal.message,
      };
    }
  }

  // #4135 — gate du stamp d'auteur (mirror #3591 sur le chemin dashboard).
  // TOUTE action qui écrit un stamp passe par `assertStampsMachine` : une
  // machine assertée ≠ machine locale du process doit être listée dans
  // ROOSYNC_TRUSTED_CALLER_IDS, sinon elle devient une machine « online »
  // fantôme dans le health flotte (appends `myia-po-204` depuis la lane
  // NanoClaw ai-01, 2e occurrence).
  //
  // `scrub` diffère des autres : il écrit `resolvedMachineId` et **ignore
  // `args.author`** (l.5484). C'est donc l'identité RÉELLEMENT ÉCRITE qui est
  // attestée — un `author` fourni mais non écrit ne doit pas servir de
  // laissez-passer (revue ai-01 08/10).
  // #5935 — `merge` est le troisième cas de la même famille : sur `merge`,
  // `machineId` (+ `workspace`) désignent la CLÉ **CIBLE** du merge
  // (`buildDashboardKey(args.type, resolvedMachineId, resolvedWorkspace)`),
  // PAS une identité. L'identité réellement écrite par `handleMerge` est
  // `args.author ?? { getLocalMachineId(), getLocalWorkspaceId() }` (#5236,
  // l.~14515) — le siège appelant, jamais la cible. Attester la cible
  // refusait à tort tout merge cross-machine sans `author` explicite (web2,
  // 29/12 : « la machine « myia-ai-01 » n'est pas assertable sur ce
  // process » — web2 ne fait confiance qu'à `myia-po-2026`). La garde lit
  // donc, sur `merge`, l'auteur ou l'appelant — jamais la cible.
  // #5177 — normaliser `author.machineId` AVANT le stamp : l'auteur était
  // écrit tel quel (casse fausse, préfixe doublé, alias court → identité
  // fantôme). Ce qui se ramène sans ambiguïté à une identité admise est
  // corrigé dans `args` (les handlers et le gate ne voient que le canonique) ;
  // le reste (vide, chemin, machine inconnue) est REFUSÉ ici par un message
  // qui nomme `author.machineId`, sans écriture — même contrat de refus
  // (exception) que le gate #4135, dont le motif reste cité.
  // Les lignes déjà stockées ne sont jamais touchées.
  if (STAMPING_ACTIONS.has(args.action) && args.action !== 'scrub' && args.author) {
    // Identités admises au-delà de la flotte : la machine locale du process et
    // les entrées machine-entière de ROOSYNC_TRUSTED_CALLER_IDS (une entrée de
    // lane `machine:workspace` reste inerte, comme au gate #4135).
    const extraKnown = [
      resolvedMachineId,
      ...(process.env.ROOSYNC_TRUSTED_CALLER_IDS ?? '')
        .split(',')
        .map((e) => e.trim())
        .filter((e) => e.length > 0 && !e.includes(':'))
        .map((e) => canonicalMachineId(e).toLowerCase()),
    ];
    const authorMachine = normalizeAuthorMachineId(args.author.machineId, extraKnown);
    if (!authorMachine.ok) {
      throw new Error(authorMachine.message);
    }
    if (authorMachine.corrected) {
      args = { ...args, author: { ...args.author, machineId: authorMachine.value } };
    }
  }

  if (STAMPING_ACTIONS.has(args.action)) {
    const scrubWritesResolved = args.action === 'scrub';
    // #5935 — sur `merge`, `machineId`/`workspace` désignent la CLÉ CIBLE du
    // merge (`buildDashboardKey`), PAS une identité : attester la cible
    // refusait à tort tout merge cross-machine sans `author` explicite
    // (mesuré web2 29/12 : « la machine « myia-ai-01 » n'est pas assertable
    // sur ce process »). L'identité RÉELLEMENT ÉCRITE par `handleMerge` est
    // `args.author` ou, à défaut, le siège appelant (`getLocalMachineId()`,
    // #5236) — la garde atteste donc l'une des deux, jamais la cible.
    const mergeIsTargetScoped = args.action === 'merge';
    const asserted = scrubWritesResolved
      ? resolvedMachineId
      : mergeIsTargetScoped
        ? (args.author?.machineId ?? getLocalMachineId())
        : (args.author?.machineId ?? resolvedMachineId);
    // Le paramètre nommé dans le refus est celui QUI porte l'identité
    // refusée : `author` quand un author est fourni (merge compris), sinon
    // `machineId` (le cas scrub / append sans author).
    const rejectedParam = scrubWritesResolved
      ? 'machineId'
      : (args.author || mergeIsTargetScoped)
        ? 'author'
        : 'machineId';
    assertStampsMachine(asserted, rejectedParam);
  }
  // read / list / delete / read_archive / read_overview ne stampent pas :
  // `machineId` y reste un filtre cross-machine légitime, non gated par
  // conception — et non par caractérisation de la famille d'actions.

  // #5140 — garde des clés de workspace, AVANT buildDashboardKey, les verrous
  // et la redirection #3782 : un append / write / update dont le workspace est
  // un nom de dossier de projet Claude ou la casse jumelle d'une clé existante
  // est refusé, la clé attendue dans le message. Une clé retirée n'est pas
  // refusée : la redirection décide. Garde en échec = fail-open. Les autres
  // valeurs (chemin, %3A, machine:workspace, workspace-<x>) se replient comme
  // avant ; la réponse nomme alors la clé écrite (foldNote, plus bas).
  if (
    (args.action === 'append' || args.action === 'write' || args.action === 'update') &&
    args.type === 'workspace'
  ) {
    const verdict = await workspaceKeyVerdictFailOpen(resolvedWorkspace, true);
    if (verdict) {
      logger.warn('[#5140] écriture refusée — clé de workspace non canonique', {
        action: args.action,
        form: verdict.form,
        rawWorkspace: verdict.rawWorkspace,
        refusedKey: verdict.refusedKey,
        expectedKeys: verdict.expectedKeys,
      });
      return {
        success: false,
        action: args.action,
        key: refusedResultKey(verdict),
        type: 'workspace',
        request: requestEcho,
        message: nonCanonicalWorkspaceMessage(verdict),
      };
    }
  }

  let key = buildDashboardKey(args.type, resolvedMachineId, resolvedWorkspace);
  const createIfNotExists = args.createIfNotExists !== false; // défaut: true

  // #3782 — anti-rebirth : une écriture adressée à une clé retirée (marque
  // active posée par un merge) atterrit sur sa cible. AVANT les verrous et le
  // registre pendingMessageIds — tout le downstream (lock, handler, réponse)
  // ne voit que la clé finale. Read/merge/delete ne redirigent PAS : read
  // ignore la clé (readDashboardFile), merge refuse une source retirée,
  // delete reste un geste opérateur explicite sur le fichier.
  let retiredRedirectNote: string | undefined;
  if (
    args.action === 'append' ||
    args.action === 'write' ||
    args.action === 'update' ||
    args.action === 'scrub'
  ) {
    const mark = await resolveRetirementRedirect(key);
    if (mark) {
      retiredRedirectNote =
        `⚠️ [retirement #3782] clé '${mark.sourceKey}' retirée (merge vers '${mark.targetKey}' par ${mark.retiredBy}) — ` +
        `écriture REDIRIGÉE vers la cible (hôte écrivain : ${resolvedMachineId}:${resolvedWorkspace}).`;
      logger.warn(
        "[retirement #3782] écriture adressée à une clé retirée — redirection vers la cible",
        {
          requestedKey: key,
          targetKey: mark.targetKey,
          writingHost: `${resolvedMachineId}:${resolvedWorkspace}`,
          retiredAt: mark.retiredAt,
        }
      );
      key = mark.targetKey;
    }
  }

  // #5140 — la valeur reçue s'est repliée sur un autre nom (chemin, %3A,
  // machine:workspace, workspace-<x>) ou l'écriture a été redirigée : la
  // réponse nomme la clé effectivement écrite.
  const foldNote = workspaceFoldNote(args.type, resolvedWorkspace, key);

  // Store pending custom messageId for append action
  if (customMessageId && args.action === 'append') {
    pendingMessageIds.set(key, customMessageId);
  }

  logger.info('roosync_dashboard appelé', { action: args.action, key });

  try {
    switch (args.action) {
      case 'read':
        return handleRead(key, args, resolvedMachineId, resolvedWorkspace, requestEcho);
      case 'write':
        // Serialized: read-modify-write races can overwrite concurrent updates
        return withKeyLock(key, () =>
          withRedirectNote(retiredRedirectNote,
            withFoldNote(foldNote,
              handleWrite(key, args, createIfNotExists, requestEcho)))
        );
      case 'append':
        // Serialized: prevents concurrent condensations producing duplicate archives
        return withKeyLock(key, () =>
          withRedirectNote(retiredRedirectNote,
            withFoldNote(foldNote,
              handleAppend(key, args, createIfNotExists, resolvedMachineId, resolvedWorkspace, requestEcho)))
        );
      case 'update':
        // #3549: update = read-modify-write v3, même discipline de sérialisation
        // que write/append (per-key + cross-process append lock dans le handler)
        return withKeyLock(key, () =>
          withRedirectNote(retiredRedirectNote,
            withFoldNote(foldNote,
              handleUpdate(key, args, createIfNotExists, requestEcho)))
        );
      case 'scrub':
        // #3584 (retrait) : même discipline read-modify-write sérialisée que write.
        return withKeyLock(key, () =>
          withRedirectNote(retiredRedirectNote,
            handleScrub(key, args, resolvedMachineId, resolvedWorkspace, requestEcho))
        );

    case 'delete':
      return withKeyLock(key, () => handleDelete(key, args, requestEcho));
      case 'merge': {
        // #3537 §6.2 — les gardes PURES d'abord (validation de sourceKey,
        // store joignable, asymétrie PG) : elles doivent trancher AVANT toute
        // acquisition de verrou. (Le verrou append est désormais hashé en
        // tmpdir #3782 — le traversal fichier n'y a plus de prise — mais
        // l'ordre reste : un refus métier ne doit jamais se masquer derrière
        // un refus de verrou, et le fail-closed du merge suppose un store
        // sain vérifié d'abord.)
        const sourceKey = String((args as Record<string, unknown>).sourceKey ?? '').trim();
        const guardRefusal = mergeGuardRefusal(sourceKey, key, args);
        if (guardRefusal) return guardRefusal;

        // #3782 suite (review ai-01 26/09) — mergeGuardRefusal est PURE (aucun
        // I/O) : la marque de retraite se lit ici, toujours AVANT les verrous.
        // Fail-open : marque invisible (PG injoignable) ⇒ merge autorisé — le
        // merge reste le geste de réparation de dernier recours.
        // #4596 (écart 2, ai-01 02/12) — le refus ne conseille plus de « lever
        // la marque » : `unretireDashboardKeyChecked` n'a aucun appelant hors
        // tests, donc le remède nommé était inaccessible à un opérateur. Le
        // refus dit ce qui est vérifiable depuis un outil (la cible) et qui peut
        // agir sur la marque, au lieu d'un geste qui n'existe pas.
        const sourceMark = await getDashboardRetirement(sourceKey);
        if (sourceMark) {
          return {
            action: 'merge',
            key,
            type: args.type ?? '',
            success: false,
            message:
              `⛔ REFUSÉ: la source '${sourceKey}' est retirée (marque #3782 : merge vers '${sourceMark.targetKey}' ` +
              `par ${sourceMark.retiredBy} le ${sourceMark.retiredAt}) — un merge ne pose cette marque qu'une fois ` +
              `l'union confirmée en base, et toute écriture adressée à cette clé est redirigée vers '${sourceMark.targetKey}'. ` +
              `Rien à fusionner ici : vérifier le contenu côté cible (action "read" ou "census"). ` +
              `Si la marque est erronée, sa levée n'est exposée par aucun outil — la signaler au coordinateur ` +
              `(ne pas recréer la clé : anti-rebirth #3782).`,
          };
        }
        const targetMark = await getDashboardRetirement(key);
        if (targetMark) {
          return {
            action: 'merge',
            key,
            type: args.type ?? '',
            success: false,
            message: `⛔ REFUSÉ: la cible '${key}' est elle-même retirée (marque #3782 : merge vers '${targetMark.targetKey}' par ${targetMark.retiredBy}) — merger directement vers '${targetMark.targetKey}'.`,
          };
        }

        // Verrou in-process sur les DEUX clés (ordre trié anti-interblocage),
        // puis verrou append CROSS-PROCESS sur les deux clés, en mode
        // FAIL-CLOSED (rework #1134, review ask 1) : le merge est un
        // read-modify-write destructif — sans exclusion, un append concurrent
        // dans la fenêtre lecture→écriture serait écrasé puis la source
        // retirée. Pas de verrou ⇒ pas de merge (jamais fail-open).
        const lockKeys = [...new Set([key, sourceKey])].sort();
        ensureStoreSubdir(getSharedStatePath(), 'dashboards');
        return withTwoKeyLocks(sourceKey, key, async () => {
          const lockHolder: CondenseLockInfo = {
            machineId: resolvedMachineId,
            workspace: resolvedWorkspace,
            pid: process.pid,
            acquiredAt: new Date().toISOString()
          };
          const acquireAll = async (i: number): Promise<DashboardResult> => {
            if (i >= lockKeys.length) {
              return handleMerge(key, args, requestEcho);
            }
            return withAppendLockRequired(lockKeys[i], lockHolder, () => acquireAll(i + 1));
          };
          try {
            return await acquireAll(0);
          } catch (err) {
            if (err instanceof AppendLockUnavailableError) {
              return {
                success: false,
                action: 'merge',
                key,
                type: args.type ?? '',
                request: requestEcho,
                message:
                  `⛔ REFUSÉ: verrou append non acquis pour '${err.lockKey}' (budget épuisé ou erreur FS) — ` +
                  `le merge est un read-modify-write destructif : sans exclusion cross-process, un append ` +
                  `concurrent serait écrasé puis la source supprimée. Aucune écriture effectuée (fail-closed, ` +
                  `revue #1134). Réessayer dans quelques secondes.`
              } satisfies DashboardResult;
            }
            throw err;
          }
        });
      }
      case 'read_archive':
        return handleReadArchive(key, args, requestEcho);
      default:
        throw new Error(`Action inconnue: ${(args as any).action}`);
    }
  } finally {
    // Clean up pending messageId after append completes
    if (args.action === 'append') {
      pendingMessageIds.delete(key);
    }
  }
}

/**
 * Estimates the serialized file size of a dashboard (in bytes).
 * Used to decide when to trigger size-based condensation.
 */
function estimateDashboardSize(dashboard: Dashboard): number {
  // Approximate: frontmatter (~200B) + status + messages serialized as markdown
  let size = DASHBOARD_OVERHEAD_BYTES;
  size += Buffer.byteLength(dashboard.status.markdown || '', 'utf8');
  size += intercomBytes(dashboard.intercom.messages);
  return size;
}

/**
 * #5965 — taille (octets) d'un ensemble de messages d'intercom, MÊME mesure
 * que `estimateDashboardSize` (en-tête de message ~110 o + contenu).
 *
 * La mesure est partagée pour que la part de tableau de bord qui revient à
 * l'intercom (`threshold - en-têtes - statut`) soit comparable au seuil.
 */
function intercomBytes(messages: Pick<IntercomMessage, 'content'>[]): number {
  let size = 0;
  for (const msg of messages) {
    // Each message: header (~100B) + content + separator (~10B)
    size += 110;
    size += Buffer.byteLength(msg.content || '', 'utf8');
  }
  return size;
}

/**
 * #5965 — la frontière d'archivage, PAR GROUPES.
 *
 * La condensation archivait positionnellement (`slice(0, len - keepCount)`) :
 * la frontière pouvait tomber ENTRE deux parts d'un même message, l'archive
 * emportait la première moitié et sa jumelle restait en surface vive (mesuré le
 * 28/12 sur `myia-po-2027:Maintenance` : 6 questions sur 9 hors surface vive
 * pendant ~40 h — une question archivée n'est pas une question posée).
 *
 * Ici, la frontière RECULE jusqu'à la première part du groupe coupé : le
 * message reste ENTIER en surface vive, et il part d'un bloc à la passe
 * suivante (la frontière, elle, avance avec les nouveaux messages).
 *
 * Une exception, qui garde #1589 : si le groupe entier ne tient pas dans la
 * part de tableau de bord qui revient à l'intercom, il est COUPÉ comme avant.
 * Un message plus gros que la fenêtre de rétention ne doit pas laisser le
 * tableau de bord au-dessus de son seuil (« protégé pour toujours ») : ses
 * parties les plus anciennes partent à l'archive, sa fin reste lisible.
 *
 * La même fonction sert aux deux appelants (la passe et son empreinte de
 * payload) : une empreinte calculée sur un autre ensemble ne prouve plus ce
 * que la passe saute.
 */
export function archiveBoundaryOf(
  messages: IntercomMessage[],
  keepCount: number,
  statusBytes: number
): { boundary: number; keptWhole: boolean; cutGroup: boolean } {
  const candidates = archiveBoundaryCandidates(messages, keepCount, intercomBytes);
  if (!candidates.straddled) {
    // La frontière ne coupe aucun groupe : le découpage positionnel suffit.
    return { boundary: candidates.cut, keptWhole: false, cutGroup: false };
  }
  // Ce qui revient à l'intercom si le groupe entier reste en surface vive.
  const intercomShare = PREEMPTIVE_CONDENSE_THRESHOLD_BYTES - (DASHBOARD_OVERHEAD_BYTES + statusBytes);
  const keptBytes = intercomBytes(messages.slice(candidates.whole));
  if (keptBytes <= intercomShare) {
    return { boundary: candidates.whole, keptWhole: true, cutGroup: false };
  }
  return { boundary: candidates.cut, keptWhole: false, cutGroup: true };
}

/**
 * Split a message body into smaller parts, each <= MAX_INDIVIDUAL_MESSAGE_BYTES.
 *
 * Strategy: prefer line-boundary splits (preserves markdown readability); fall
 * back to hard char-slice for individual lines that exceed the cap.
 *
 * Returns a single-element array when the body already fits. Otherwise each
 * part is prefixed with `**[PART n/N]**` so readers can reassemble the original
 * and so dashboard readers see the message structure without surprise.
 *
 * Trailing whitespace on each part is trimmed. Parts are guaranteed non-empty.
 */
export function splitLargeMessage(
  content: string,
  maxBytes: number = MAX_INDIVIDUAL_MESSAGE_BYTES
): string[] {
  if (Buffer.byteLength(content, 'utf8') <= maxBytes) {
    return [content];
  }

  const rawParts: string[] = [];
  const lines = content.split('\n');
  let buffer = '';
  let bufferBytes = 0;

  const flush = () => {
    const trimmed = buffer.replace(/\n+$/, '');
    if (trimmed.length > 0) {
      rawParts.push(trimmed);
    }
    buffer = '';
    bufferBytes = 0;
  };

  for (const line of lines) {
    const lineWithNl = line + '\n';
    const lineBytes = Buffer.byteLength(lineWithNl, 'utf8');

    if (lineBytes > maxBytes) {
      // Single line too big — flush current buffer, then hard-slice the line.
      flush();
      let remainder = line;
      while (Buffer.byteLength(remainder, 'utf8') > maxBytes) {
        // Binary search a char-boundary cut under the byte cap
        let lo = 1;
        let hi = remainder.length;
        while (lo < hi) {
          const mid = Math.ceil((lo + hi) / 2);
          if (Buffer.byteLength(remainder.slice(0, mid), 'utf8') <= maxBytes) {
            lo = mid;
          } else {
            hi = mid - 1;
          }
        }
        rawParts.push(remainder.slice(0, lo));
        remainder = remainder.slice(lo);
      }
      if (remainder.length > 0) {
        buffer = remainder + '\n';
        bufferBytes = Buffer.byteLength(buffer, 'utf8');
      }
      continue;
    }

    if (bufferBytes + lineBytes > maxBytes) {
      flush();
    }
    buffer += lineWithNl;
    bufferBytes += lineBytes;
  }
  flush();

  if (rawParts.length === 0) {
    // Should not happen given the input-size guard above, but keep contract
    return [content];
  }

  const total = rawParts.length;
  return rawParts.map((part, idx) => `**[PART ${idx + 1}/${total}]**\n\n${part}`);
}

/**
 * Build human-readable markdown from a Dashboard object (#1832).
 * Reconstructs the same layout as the on-disk format for agent consumption.
 */
function buildMarkdownOutput(
  dashboard: Dashboard,
  section: 'status' | 'intercom' | 'all' | 'pinned',
  filteredMessages?: IntercomMessage[],
  pinnedView?: PinnedView | null,
  pinnedRender?: { index: boolean; machine: string; workspace: string },
  intercomNotice?: string,
  fileCopyNotice?: string | null,
  pgReadFailureNotice?: string | null
): string {
  const parts: string[] = [];

  // #5148 — the pinned part comes FIRST (nothing is rewritten above it) and is
  // rendered byte for byte: it is the lanes' declaration, not our summary.
  if (section === 'pinned' || section === 'all') {
    const blocks = pinnedView?.blocks ?? [];
    // ms#2097 review (web2): on 'all' the outage rode only pinnedWindow, a JSON
    // field the markdown response never carries — the blocks vanished in silence.
    const gap = pinnedView?.gap ?? null;
    if (section === 'all' && gap !== null && gap !== 'no-url') {
      parts.push('## Pinned\n');
      parts.push(
        `⚠️ Vue épinglée NON SERVIE — PostgreSQL n'a pas répondu (${gap}). ` +
        `Ce n'est pas « aucun bloc épinglé ».`,
      );
    } else if (section === 'pinned' || blocks.length > 0) {
      parts.push('## Pinned\n');
      if (blocks.length === 0) {
        parts.push('*Aucun bloc épinglé.*');
      } else {
        // #5057 — a plain read of `global` serves the index of every block plus
        // the caller's own block; `section:'pinned'` still serves them all.
        const indexMode = section === 'all' && pinnedRender?.index === true;
        const shown = indexMode
          ? blocks.filter(b => isCallerBlock(b, pinnedRender!.machine, pinnedRender!.workspace))
          : blocks;
        if (indexMode) {
          parts.push(
            `*Index des blocs épinglés — ${blocks.length} bloc(s), ` +
            `${pinnedView!.dashboardBytes}/${pinnedView!.caps.maxDashboardBytes} o. ` +
            `Seul votre bloc est servi en entier ici ; section:"pinned" rend tous les blocs.*\n`
          );
          for (const entry of buildPinnedIndex(blocks)) {
            parts.push(
              `- \`${entry.lane}\` — ${entry.questions} question(s), ${entry.ageDays} j, ${entry.bytes} o` +
              (entry.stale ? ` — ⚠️ périmé (> ${pinnedView!.caps.staleDays} j)` : '')
            );
          }
          parts.push('');
          if (shown.length === 0) parts.push("*Vous n'avez pas de bloc épinglé sur ce tableau.*\n");
        }
        for (const block of shown) {
          const age = block.stale
            ? `⚠️ ${block.ageDays} j — périmé (> ${pinnedView!.caps.staleDays} j), à rafraîchir ou retirer`
            : `${block.ageDays} j`;
          parts.push(`### ${block.lane} — ${block.bytes} o, ${age}\n`);
          // ms#2097 review (po-2027 B): a block line starting with a heading opened
          // a FAKE section in the read output (the #4434 hole, reopened here).
          // Escaped in the markdown response only; pinned[].content stays verbatim.
          // R1 (web2 review): headings indented by up to 3 spaces (or closed by a tab)
          // are headings too, and an unmatched code fence swallows every section
          // rendered after it.
          parts.push(block.content.replace(/^( {0,3})(#{1,6}(?:[ \t]|$)|`{3,}|~{3,})/gm, '$1\\$2'));
          parts.push('');
        }
        parts.push(
          `*Total épinglé : ${pinnedView!.dashboardBytes}/${pinnedView!.caps.maxDashboardBytes} o ` +
          `(bloc max ${pinnedView!.caps.maxBlockBytes} o)*`,
        );
      }
    }
  }

  // #5859 — the read came from the file copy while PG is configured but its
  // marker lookup failed: say it in one line, after the pinned blocks.
  if (fileCopyNotice) {
    parts.push(fileCopyNotice);
    parts.push('');
  }

  // #5884 — the PostgreSQL read FAILED and the file served the answer: one
  // line, same slot, with the date of the newest item served.
  if (pgReadFailureNotice) {
    parts.push(pgReadFailureNotice);
    parts.push('');
  }

  if (section === 'status' || section === 'all') {
    parts.push('## Status\n');
    parts.push(dashboard.status.markdown || '*Aucun contenu.*');
  }

  if (section === 'intercom' || section === 'all') {
    const messages = filteredMessages ?? dashboard.intercom.messages;
    parts.push('\n## Intercom\n');
    if (intercomNotice) parts.push(intercomNotice);
    if (messages.length === 0) {
      parts.push('*Aucun message.*');
    } else {
      for (const msg of messages) {
        parts.push(`### [${msg.timestamp}] ${msg.author.machineId}|${msg.author.workspace}\n`);
        // #1956: show ACK status if present
        if (msg.acknowledged_at && Object.keys(msg.acknowledged_at).length > 0) {
          const ackMachines = Object.keys(msg.acknowledged_at).join(', ');
          parts.push(`*(ACKed by: ${ackMachines})*\n`);
        }
        parts.push(msg.content);
        parts.push('');
      }
    }
  }

  return parts.join('\n');
}

// #1956 + #3205 résiduel : détection/application de l'Auto-ACK isolées pour
// être rejouables sous verrou sur un état fraîchement relu.
function ackHasUnackedReplies(dashboard: Dashboard, resolvedMachineId: string): boolean {
  const myMessageIds = new Set(
    dashboard.intercom.messages
      .filter(m => m.author.machineId === resolvedMachineId)
      .map(m => m.id)
  );
  return dashboard.intercom.messages.some(
    m => m.reply_to && myMessageIds.has(m.reply_to) &&
      (!m.acknowledged_at || !m.acknowledged_at[resolvedMachineId])
  );
}

function ackMark(dashboard: Dashboard, resolvedMachineId: string): boolean {
  const myMessageIds = new Set(
    dashboard.intercom.messages
      .filter(m => m.author.machineId === resolvedMachineId)
      .map(m => m.id)
  );
  let ackDirty = false;
  const now = new Date().toISOString();
  for (const msg of dashboard.intercom.messages) {
    if (msg.reply_to && myMessageIds.has(msg.reply_to)) {
      if (!msg.acknowledged_at || !msg.acknowledged_at[resolvedMachineId]) {
        msg.acknowledged_at = { ...(msg.acknowledged_at || {}), [resolvedMachineId]: now };
        ackDirty = true;
      }
    }
  }
  return ackDirty;
}

async function handleRead(
  key: string,
  args: DashboardArgs,
  resolvedMachineId: string,
  resolvedWorkspace: string,
  requestEcho: DashboardRequestEcho
): Promise<DashboardResult> {
  // #4293 — chemin lisible pour l'erreur « les deux moitiés sont muettes »,
  // sans nouvel export de shared-state-path (surface des mocks existants).
  const storePathLabel = (): string => {
    try { return getSharedStatePath(); } catch { return 'ROOSYNC_SHARED_PATH non défini'; }
  };
  // #3459: fail-closed. When the shared store root is unreachable, an agent must
  // be STOPPED, not reassured with "dashboard not found — use createIfNotExists".
  // #4293: same relaxation as the append path (B2) — when the PG reader can
  // serve the read, an absent G: does not block it. The
  // "key missing everywhere" answer below then names the unreachable half
  // instead of claiming the dashboard does not exist.
  const storeAccessible = isSharedPathAccessible();
  const pgReader = getDashboardPgReader();
  if (storeAccessible || !pgReader) {
    try {
      assertSharedStoreAccessible();
    } catch (err) {
      return {
        success: false,
        action: 'read',
        key,
        type: args.type!,
        request: requestEcho,
        message: (err as Error).message
      };
    }
  } else {
    logger.warn('[#4293] magasin partagé absent — lecture dashboard tentée sur PG', { key });
  }

  // #5884 — la lecture rapporte aussi un échec PostgreSQL (le fichier a alors
  // servi la réponse) : l'answer doit le dire, avec la date du plus récent servi.
  const firstRead = await readDashboardFileWithOutcome(key);
  let dashboard = firstRead.dashboard;
  let pgReadFailure = firstRead.pgReadFailure;
  // #4439 — la moitié fichier de ce montage peut ne connaître le dashboard que
  // sous sa jumelle DriveFS « key (N) » : on sert alors la plus récente sous
  // étiquette au lieu de mentir « introuvable ». Read SEULEMENT — l'auto-ACK
  // ci-dessous relit par readDashboardFile (canonique) et n'écrit donc jamais
  // le contenu de la jumelle sur une autre clé.
  let resolvedFromFork: string | null = null;
  let staleRetirement: string | undefined;
  if (!dashboard) {
    const twin = await resolveDashboardForkTwin(key);
    if (twin) {
      dashboard = twin.dashboard;
      resolvedFromFork = twin.forkKey;
      staleRetirement = twin.staleRetirement;
    }
  }
  if (!dashboard) {
    if (!storeAccessible) {
      return {
        success: false,
        action: 'read',
        key,
        type: args.type!,
        request: requestEcho,
        message:
          `Dashboard '${key}' introuvable : PostgreSQL n'a pas servi cette clé et le magasin partagé ` +
          `(${storePathLabel()}) est injoignable. ` +
          `La moitié fichier n'a pas pu être consultée — ce n'est pas « aucun dashboard » (fail-closed #3459/#4293).`
      };
    }
    return {
      success: false,
      action: 'read',
      key,
      type: args.type!,
      request: requestEcho,
      message: `Dashboard '${key}' introuvable. Utilisez createIfNotExists: true lors d'un write/append pour le créer.`
    };
  }

  const section = args.section ?? 'all';
  // #3994: the schema enum carries update-specific legacy values (#1935) —
  // a read asking for one must fail loudly with guidance, mirroring
  // handleUpdate's rejection. The old silent remap onto 'all' served the
  // FULL dashboard (~x10 context cost) and fired an unrequested auto-ACK,
  // with no signal that the requested section does not exist in the v3 store.
  if (section !== 'status' && section !== 'intercom' && section !== 'all' && section !== 'pinned') {
    return {
      success: false,
      action: 'read',
      key,
      type: args.type!,
      request: requestEcho,
      message:
        `action=read ne sert que les sections v3 (section='status'|'intercom'|'all'|'pinned', défaut 'all'). ` +
        `La section '${section}' n'existe pas dans le store v3 : machine/global/decisions/metrics ` +
        `étaient des titres du DASHBOARD.md monolithique legacy, retiré. ` +
        `Utiliser type=global|machine|workspace pour choisir le dashboard, section pour choisir la partie servie.`
    };
  }
  const readSection = section;

  // #5148 — the pinned part rides its own PG read (journal rows born archived).
  // Requested explicitly, or alongside the full read when blocks exist. A view
  // PG could not serve is never presented as "no blocks": section 'pinned'
  // refuses partial, 'all' keeps the historical shape and names the outage.
  const wantsPinned = readSection === 'pinned' || readSection === 'all';
  const pinnedView = wantsPinned ? await fetchPinnedView(key, pinnedCaps(MAX_DASHBOARD_SIZE_BYTES)) : null;
  if (readSection === 'pinned' && pinnedView && pinnedView.gap !== null) {
    const why = pinnedView.gap === 'no-url'
      ? `les blocs épinglés vivent uniquement dans PostgreSQL (#5148) et cet hôte n'a pas de moitié PG (UNIFIED_STORE_PG_URL absent)`
      : `PostgreSQL n'a pas répondu (${pinnedView.gap})`;
    return {
      success: false,
      action: 'read',
      key,
      type: args.type!,
      request: requestEcho,
      pinnedWindow: pinnedView.gap,
      message:
        `Vue épinglée NON SERVIE : ${why}. Une lecture pinned n'est jamais servie partielle — ` +
        `ce n'est pas « aucun bloc épinglé ».`
    };
  }

  // #1956: Auto-ACK — when reading intercom, mark replies to our messages as
  // acknowledged. #3205 résiduel write-side : la marque s'applique sous le
  // verrou append sur un état RELU — sinon un append concurrent entre le read
  // initial et ce write est écrasé par le snapshot pré-verrou. On sert ensuite
  // l'état post-ack, pas le snapshot périmé.
  if ((readSection === 'intercom' || readSection === 'all') && ackHasUnackedReplies(dashboard, resolvedMachineId)) {
    try {
      const holder: CondenseLockInfo = {
        machineId: resolvedMachineId,
        workspace: resolvedWorkspace,
        pid: process.pid,
        acquiredAt: new Date().toISOString()
      };
      await withAppendLock(key, holder, async () => {
        const freshRead = await readDashboardFileWithOutcome(key);
        const fresh = freshRead.dashboard;
        if (!fresh) return; // disparu entre-temps — rien à ack-er
        if (ackMark(fresh, resolvedMachineId)) {
          await writeDashboardFile(key, fresh);
        }
        dashboard = fresh; // servir l'état post-ack, pas le snapshot pré-verrou
        // #5884 — l'état servi est celui de cette relecture : son échec PG fait foi.
        pgReadFailure = freshRead.pgReadFailure;
      });
    } catch (err) {
      logger.warn('Auto-ACK write failed', { key, error: String(err) });
    }
  }
  let data: Partial<Dashboard> = {};

  if (readSection === 'status' || readSection === 'all') {
    data.status = dashboard.status;
  }
  let truncation: DashboardReadTruncation | undefined;
  let intercomNotice: string | undefined;
  // #5965 — une lecture sert les parts d'un même message COMME UN SEUL
  // message : la page, le budget de caractères et le compteur les comptent
  // une fois. Sans cela, un message coupé en 3 parts se lisait comme 3
  // messages, et le budget pouvait en servir une partie sans dire que les
  // autres existent.
  const intercomCandidates = mergePartGroups(dashboard.intercom.messages);
  if (readSection === 'intercom' || readSection === 'all') {
    let candidates = intercomCandidates;

    // mentionsOnly must filter the full history BEFORE the page is taken, otherwise
    // the page is cut from the raw tail and older mentions vanish silently.
    if (args.mentionsOnly) {
      candidates = candidates.filter(msg => {
        const mentions = parseMentions(msg.content);
        return isMentioned(mentions, resolvedMachineId, resolvedWorkspace);
      });
    }

    const page = selectReadPage(candidates, args);
    truncation = page.truncation;
    if (truncation && args.format !== 'json') {
      intercomNotice = buildTruncationNotice(candidates, truncation, resolvedMachineId, resolvedWorkspace);
    }

    data.intercom = {
      ...dashboard.intercom,
      messages: page.messages
    };
  }
  if (readSection === 'all') {
    data = {
      type: dashboard.type,
      key: dashboard.key,
      lastModified: dashboard.lastModified,
      lastModifiedBy: dashboard.lastModifiedBy,
      ...data
    };
  }

  // #5859 — a seat with a PG URL whose marker lookup FAILED serves the file
  // copy: say so in one line, with the newest item served. null once PG serves
  // (the marker is proven complete, or a lookup answered "no marker"), and
  // while the dashboard read gate is open: the read then goes to PostgreSQL.
  const newestServedAt = (() => {
    if (readSection === 'pinned') return null;
    const servedMessages = data.intercom?.messages ?? [];
    const newest = servedMessages.reduce(
      (max, m) => (m.timestamp > max ? m.timestamp : max),
      ''
    );
    return newest || dashboard.lastModified;
  })();
  const fileCopyNotice = formatBackfillFileCopyNoticeForRead('dashboard', newestServedAt);
  // #5884 — la lecture PostgreSQL a LEVÉ : la réponse vient du fichier, elle
  // le dit en une ligne (markdown) et dans un champ (json), avec la date du
  // plus récent élément servi. Distinct de #5859 (marqueur non prouvé) : ici
  // la lecture a été TENTÉE et a échoué. Muet pour « pas de ligne » et porte
  // fermée (le tracker n'enregistre que le catch).
  const pgReadFailureNotice = pgReadFailure && readSection !== 'pinned'
    ? formatPgReadFailureNotice(pgReadFailure, newestServedAt)
    : null;

  const jsonResult: DashboardResult = {
    success: true,
    action: 'read',
    key,
    type: args.type!,
    request: requestEcho,
    sizes: buildSizes(dashboard),
    ...(truncation ? { truncation } : {}),
    ...(fileCopyNotice ? { fileCopyNotice } : {}),
    ...(pgReadFailureNotice ? { pgReadFailureNotice } : {}),
    data,
    // #5965 — compté par groupe : un message coupé en parts est un message.
    messageCount: intercomCandidates.length
  };

  // #5148 — pinned blocks: always present on an explicit pinned read (possibly
  // empty), present on an 'all' read only when some lane pinned something (a
  // store with no blocks keeps the historical payload shape). A PG half that
  // SHOULD serve but didn't is named on 'all' too — a file-only seat is not an
  // outage (`no-url` stays silent there).
  // #5057 — a plain read of `global` serves the INDEX of every block (lane,
  // question count, age, size) plus the caller's own block; `section:'pinned'`
  // still serves every block in full. Other dashboard types keep the full list.
  const pinnedIndexMode = key === 'global' && readSection === 'all';
  if (pinnedView && (readSection === 'pinned' || (pinnedView.gap === null && pinnedView.blocks.length > 0))) {
    if (pinnedIndexMode) {
      jsonResult.pinned = pinnedView.blocks.filter(b => isCallerBlock(b, resolvedMachineId, resolvedWorkspace));
      jsonResult.pinnedIndex = buildPinnedIndex(pinnedView.blocks);
    } else {
      jsonResult.pinned = pinnedView.blocks;
    }
    jsonResult.pinnedCount = pinnedView.blocks.length;
  }
  if (pinnedView && pinnedView.gap !== null && pinnedView.gap !== 'no-url') {
    jsonResult.pinnedWindow = pinnedView.gap;
  }

  // #2306: Warn when reading only the status section — it may be stale
  if (readSection === 'status') {
    jsonResult.warning = 'Status section may be stale — use section: "all" or "intercom" for latest messages.';
  }

  // #4536 — l'issue de la dernière passe détachée de CE process pour cette clé :
  // l'append qui l'a lancée a répondu avant sa fin, c'est ici qu'elle remonte.
  const lastDetachedOutcome = detachedCondenseOutcomes.get(key);
  if (lastDetachedOutcome) {
    jsonResult.condensationLastOutcome = lastDetachedOutcome;
  }

  // #4439 — la lecture a été servie depuis une jumelle : la moitié fichier de
  // CE siège ne connaît pas le canonique. Jamais silencieux — l'opérateur doit
  // savoir que sa vue fichier dévie (alias DriveFS ou twin réel) avant de
  // décider d'un quelconque merge.
  if (resolvedFromFork) {
    jsonResult.resolved_from_fork = resolvedFromFork;
    jsonResult.message =
      `Lu depuis la jumelle DriveFS '${resolvedFromFork}' — le fichier canonique est absent ` +
      `de la moitié fichier de ce siège (alias de montage ou fork réel, #4439). ` +
      `Le store PG fait référence : ne PAS merger depuis ce seul constat.`;
    // #4439 6e facette : la jumelle porte une marque de retraite que son
    // propre contenu dément (messages plus récents que retiredAt). Le fait
    // doit être visible — l'opérateur tient ici la preuve que la famille
    // « refermée » par merge vit de nouveau sur le fork.
    if (staleRetirement) {
      jsonResult.message +=
        ` ATTENTION : marque de retraite #3782 PÉRIMÉE (posée ${staleRetirement}) — ` +
        `cette jumelle reçoit du trafic PLUS RÉCENT que la marque (fork ressuscité, #4439).`;
    }
  }

  // #1832: markdown format (default) — return human-readable markdown instead of JSON envelope
  if (args.format !== 'json') {
    jsonResult.markdownContent = buildMarkdownOutput(
      dashboard,
      readSection,
      data.intercom?.messages,
      pinnedView,
      pinnedIndexMode ? { index: true, machine: resolvedMachineId, workspace: resolvedWorkspace } : undefined,
      intercomNotice,
      fileCopyNotice,
      pgReadFailureNotice
    );
  }

  // #3226(a): an effective read of the global dashboard advances the reader's
  // lastGlobalSeenAt cursor — the ONLY thing that advances it. Status-only reads
  // do NOT count (the #2306 warning applies: status may be stale, the news is in
  // the intercom). A local sub-ms write; never fails the read it belongs to.
  if (args.type === 'global' && (readSection === 'intercom' || readSection === 'all')) {
    try {
      const messages = dashboard.intercom.messages;
      // Max timestamp, not the last element: cross-machine appends are
      // serialized by the lock but each is stamped by its author's local clock,
      // so the last array element is not necessarily the newest (clock skew).
      // Using lastModified as the seed also covers the empty case.
      const seenUpTo = messages.reduce(
        (max, m) => (m.timestamp > max ? m.timestamp : max),
        dashboard.lastModified
      );
      await advanceGlobalSeenCursor(resolvedMachineId, resolvedWorkspace, seenUpTo);
    } catch (err) {
      logger.warn('Global read cursor advance failed (non-critical)', { key, error: String(err) });
    }
  }

  // #5139: an effective read of the reader's OWN machine dashboard advances the
  // machine cursor — the machine twin of the rule above. Own machine only: the
  // machineId argument is absent or names the local machine, so reading ANOTHER
  // machine's dashboard never marks the reader's own mail as read. Section
  // intercom|all only (status is a glance at the header, not the news).
  // A local sub-ms write; never fails the read it belongs to.
  if (
    args.type === 'machine' &&
    isEffectiveMachineRead(
      { action: args.action, type: args.type, section: readSection, machineId: resolvedMachineId },
      getLocalMachineId()
    )
  ) {
    try {
      const messages = dashboard.intercom.messages;
      // Max timestamp, not the last element — same clock-skew rule as the
      // global cursor; lastModified seeds the empty case.
      const seenUpTo = messages.reduce(
        (max, m) => (m.timestamp > max ? m.timestamp : max),
        dashboard.lastModified
      );
      await advanceMachineSeenCursor(getLocalMachineId(), resolvedWorkspace, seenUpTo);
    } catch (err) {
      logger.warn('Machine read cursor advance failed (non-critical)', { key, error: String(err) });
    }
  }
  return jsonResult;
}

async function handleWrite(
  key: string,
  args: DashboardArgs,
  createIfNotExists: boolean,
  requestEcho: DashboardRequestEcho
): Promise<DashboardResult> {
  if (!args.content) {
    throw new Error('content est requis pour action=write');
  }
  // #5236 — without `author`, the stamp is the seat that CALLS (machine and
  // workspace of this process), never the dashboard being written to: a lane
  // posting on another lane's dashboard must not sign as that lane.
  const author: Author = args.author ?? {
    machineId: getLocalMachineId(),
    workspace: getLocalWorkspaceId()
  };
  const content = args.content;

  // #3459: refuser de créer un dashboard fantôme quand le magasin est absent.
  // createIfNotExists est un piège actif ici : l'appliquer écrit un fichier
  // dans un store injoignable qui masquera le vrai au retour du montage.
  try {
    assertSharedStoreAccessible();
  } catch (err) {
    return {
      success: false,
      action: 'write',
      key,
      type: args.type!,
      request: requestEcho,
      message: (err as Error).message
    };
  }

  // #3205 résiduel write-side : read-modify-write sous le verrou append —
  // sans lui, un append concurrent entre le read et le write est écrasé
  // (last-writer-wins), exactement la classe de perte que #1033 corrigeait
  // pour le seul chemin append.
  let notFound = false;
  let dashboard: Dashboard | null = null;
  const holder: CondenseLockInfo = {
    machineId: author.machineId,
    workspace: author.workspace,
    pid: process.pid,
    acquiredAt: new Date().toISOString()
  };
  await withAppendLock(key, holder, async () => {
    let current = await readDashboardFile(key);
    if (!current) {
      if (!createIfNotExists) {
        notFound = true;
        return;
      }
      current = createEmptyDashboard(args.type!, key, author);
    }
    const updated: Dashboard = {
      ...current,
      lastModified: new Date().toISOString(),
      lastModifiedBy: author,
      status: {
        markdown: content,
        lastDiffCommit: current.status.lastDiffCommit
      }
    };
    await writeDashboardFile(key, updated);
    dashboard = updated;
  });

  if (notFound || !dashboard) {
    return {
      success: false,
      action: 'write',
      key,
      type: args.type!,
      request: requestEcho,
      message: `Dashboard '${key}' introuvable et createIfNotExists=false`
    };
  }

  // #1791: Auto-register heartbeat on dashboard write (fire-and-forget)
  recordRooSyncActivityAsync('dashboard-write', { key, type: args.type });

  return {
    success: true,
    action: 'write',
    key,
    type: args.type!,
    request: requestEcho,
    sizes: buildSizes(dashboard),
    message: `Status mis à jour pour dashboard '${key}'`
  };
}

/**
 * #3584 (volet retrait) — action `scrub` : masque RÉTROACTIVEMENT le dashboard vivant.
 *
 * Le garde #1144 masque à l'écriture ; la condensation masque à la relecture depuis
 * #3584-rétention ; entre les deux, un secret publié AVANT ces gardes reste lisible
 * dans l'intercom vivant — potentiellement des jours, si le seuil de condensation
 * de 92 % n'est pas franchi. `scrub` referme cette fenêtre À LA DEMANDE : relire,
 * masquer, réécrire via writeDashboardFile — donc fichier G: ET miroir PG d'un
 * coup, sous les mêmes verrous que write (read-modify-write).
 *
 * Le masquage par valeur ne connaît que les secrets que CE process détient dans
 * son `process.env` (cf. utils/secret-redaction.ts) : l'exécuter depuis un siège
 * NON-détenteur ne masque rien — et ne prouve donc rien. Ne couvre QUE le
 * dashboard vivant — archives et journal PG historique relèvent de la procédure
 * manuelle (docs/harness/reference/secret-withdrawal-procedure.md, repo parent).
 */
async function handleScrub(
  key: string,
  args: DashboardArgs,
  resolvedMachineId: string,
  resolvedWorkspace: string,
  requestEcho: DashboardRequestEcho
): Promise<DashboardResult> {
  // #3459: même fail-closed que write/append — pas de scrub d'un store injoignable.
  try {
    assertSharedStoreAccessible();
  } catch (err) {
    return {
      success: false,
      action: 'scrub',
      key,
      type: args.type!,
      request: requestEcho,
      message: (err as Error).message
    };
  }

  const holder: CondenseLockInfo = {
    machineId: resolvedMachineId,
    workspace: resolvedWorkspace,
    pid: process.pid,
    acquiredAt: new Date().toISOString()
  };

  let notFound = false;
  let statusMasked = false;
  let messagesMasked = 0;

  await withAppendLock(key, holder, async () => {
    const current = await readDashboardFile(key);
    if (!current) {
      notFound = true;
      return;
    }

    const statusRaw = current.status.markdown ?? '';
    const statusOut = maskSecretText(statusRaw);
    statusMasked = statusOut !== statusRaw;

    let maskedCount = 0;
    const maskedMessages = current.intercom.messages.map(msg => {
      const raw = msg.content ?? '';
      const out = maskSecretText(raw);
      if (out === raw) return msg;
      maskedCount++;
      return { ...msg, content: out };
    });
    messagesMasked = maskedCount;

    const updated: Dashboard = {
      ...current,
      lastModified: new Date().toISOString(),
      lastModifiedBy: { machineId: resolvedMachineId, workspace: resolvedWorkspace },
      status: statusMasked ? { ...current.status, markdown: statusOut } : current.status,
      intercom: { ...current.intercom, messages: maskedMessages }
    };
    await writeDashboardFile(key, updated);
  });

  if (notFound) {
    return {
      success: false,
      action: 'scrub',
      key,
      type: args.type!,
      request: requestEcho,
      message: `Dashboard '${key}' introuvable`
    };
  }

  // #5148 — pinned blocks live in the journal, not in the dashboard file:
  // writeDashboardFile above never sees them, so they get their own pass.
  // Each masked block is written back through the pinned writer (new trace
  // row, caps re-checked); a block that loses bytes keeps its owner lane.
  let pinnedMasked = 0;
  const pinnedGap = await (async () => {
    const caps = pinnedCaps(MAX_DASHBOARD_SIZE_BYTES);
    const view = await fetchPinnedView(key, caps);
    if (view.gap !== null) return view.gap;
    for (const block of view.blocks) {
      const out = maskSecretText(block.content);
      if (out === block.content) continue;
      const written = await writePinnedBlock({
        dashboardKey: key,
        machine: block.machine,
        workspace: block.workspace,
        content: out,
        actorTag: `actor:${resolvedMachineId}:${resolvedWorkspace}`,
        caps
      });
      if (written.ok) pinnedMasked++;
      else logger.warn('[DASHBOARD-SCRUB] pinned block not rewritten', { key, lane: block.lane, reason: written.reason });
    }
    return null;
  })();
  if (pinnedGap && pinnedGap !== 'no-url') {
    logger.warn('[DASHBOARD-SCRUB] pinned blocks not scrubbed: PG did not answer', { key, gap: pinnedGap });
  }

  logger.warn('[DASHBOARD-SCRUB] retrait rétroactif exécuté (#3584)', {
    key,
    statusMasked,
    messagesMasked,
    pinnedMasked
  });

  return {
    success: true,
    action: 'scrub',
    key,
    type: args.type!,
    request: requestEcho,
    message: `Scrub #3584 '${key}' : ${messagesMasked} message(s) masqué(s)`
      + `${statusMasked ? ' + section status' : ''}`
      + `${pinnedMasked > 0 ? ` + ${pinnedMasked} bloc(s) épinglé(s)` : ''} — fichier et miroir PG réécrits. `
      + (pinnedGap && pinnedGap !== 'no-url'
        ? `Blocs épinglés NON parcourus (PostgreSQL n'a pas répondu : ${pinnedGap}). `
        : '')
      + `Archives et journal PG historiques : voir secret-withdrawal-procedure (repo parent).`
  };
}

async function handleAppend(
  key: string,
  args: DashboardArgs,
  createIfNotExists: boolean,
  resolvedMachineId: string,
  resolvedWorkspace: string,
  requestEcho: DashboardRequestEcho
): Promise<DashboardResult> {
  if (!args.content) {
    throw new Error('content est requis pour action=append');
  }
  const appendStart = Date.now();
  let preemptiveCondenseMs = 0;
  let reactiveCondenseMs = 0;
  let writeMs = 0;
  // #5236 — without `author`, the stamp is the seat that CALLS (machine and
  // workspace of this process), never the dashboard being written to: a lane
  // posting on another lane's dashboard must not sign as that lane.
  const rawAuthor: Author = args.author ?? {
    machineId: getLocalMachineId(),
    workspace: getLocalWorkspaceId()
  };
  // #5232 (décision ai-01 27/12, volet lane-path-author) — un espace d'auteur
  // qui est un CHEMIN de poste est résolu vers l'espace du clone principal
  // (ascendance git #5825) avant d'être écrit : un worktree signe le clone
  // principal (`D:/Dev/CoursIA-2/.tmp/33348-review-20261222` → `CoursIA-2`),
  // un sous-module son superprojet, un chemin hors de tout dépôt reste tel
  // quel. Nouveaux posts seulement : aucun message stocké n'est réécrit.
  const authorWorkspace = await resolveAuthorWorkspacePath(rawAuthor.workspace);
  const author: Author = authorWorkspace.resolved
    ? { ...rawAuthor, workspace: authorWorkspace.workspace }
    : rawAuthor;
  // ms#1339 — l'attribution dérivée du process hôte n'est plus silencieuse :
  // l'ack la porte, l'émetteur la voit au moment du geste.
  const authorResolution = args.author
    ? undefined
    : `process-default: ${author.machineId}|${author.workspace}`;

  // #3459: refuser de créer un dashboard fantôme quand le magasin est absent.
  // createIfNotExists est un piège actif ici : l'appliquer écrit un fichier
  // dans un store injoignable qui masquera le vrai au retour du montage.
  // #4131 G-B lot 1 (blocage B2) — le refus reste la règle quand seule la
  // moitié fichier peut porter l'opération. Sur un hôte READ_PG=1, PG sert la
  // lecture ET peut recevoir seule l'écriture (cf. writeDashboardFile) :
  // refuser l'append parce que G: est absent tuerait une opération dont la
  // moitié PG va bien. L'append continue, l'écriture fichier se dégrade en
  // miroir-seul au lieu de tuer le canal.
  let storeMissing = false;
  if (isSharedPathAccessible() || !isDashboardReadPgEnabled()) {
    try {
      assertSharedStoreAccessible();
    } catch (err) {
      return {
        success: false,
        action: 'append',
        key,
        type: args.type!,
        request: requestEcho,
        message: (err as Error).message
      };
    }
  } else {
    storeMissing = true;
    logger.warn('[B2 #4131] store G: absent mais READ_PG=1 — append en mode dégradé PG-seul', { key });
  }

  let dashboard = await readDashboardFile(key);
  let guardAWarning: string | undefined;
  if (!dashboard) {
    if (!createIfNotExists) {
      return {
        success: false,
        action: 'append',
        key,
        type: args.type!,
        request: requestEcho,
        message: `Dashboard '${key}' introuvable et createIfNotExists=false`
      };
    }
    // #3782 garde (a2) — un fichier absent n'est pas forcément une clé neuve.
    // Le createIfNotExists inconditionnel recréait une coquille vide sur une
    // clé en cours de disparition DriveFS alors que le journal PG portait tout
    // le contenu (incident 23/09 00:54Z : workspace-CoursIA recréé coquille,
    // 9 762 msgs vivants en PG). Avant de créer : sonder le journal PG
    // (bornée, SANS la porte READ_PG — c'est une entrée de décision interne du
    // chemin append, qui parle déjà à PG via le dual-write).
    const probe = await probeDashboardJournalForHydration(key);
    if (probe.kind === 'disappeared') {
      try {
        ensureStoreSubdir(getSharedStatePath(), 'dashboards');
        await fs.writeFile(getDashboardPath(key), buildDashboardMarkdown(probe.dashboard), {
          encoding: 'utf8',
          flag: 'wx', // O_EXCL — ne jamais écraser un fichier qui revient
        });
        dashboard = probe.dashboard;
        guardAWarning = `[guard-a #3782] clé '${key}' absente du disque mais vivante en PG (${probe.rows} messages) — réinstallée par hydratation O_EXCL avant l'append (disparition DriveFS probable)`;
        logger.warn('[guard-a] hydratation avant append — clé disparue du disque, journal PG réinstallé', {
          key,
          rehydratedRows: probe.rows,
          case: 'disappeared',
        });
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
          // GO #3782 condition 2 : le fichier est réapparu entre le contrôle
          // d'absence et l'écriture (DriveFS résout son conflit) — l'append
          // va au fichier qui est revenu, jamais à une coquille.
          const back = await readDashboardFile(key);
          if (back) {
            dashboard = back;
            guardAWarning = `[guard-a #3782] course EEXIST sur '${key}' — fichier réapparu pendant l'hydratation, append appliqué au fichier de retour`;
            logger.warn('[guard-a] course EEXIST — fichier réapparu, append sur le fichier de retour', {
              key,
              case: 'eexist-race',
            });
          } else {
            dashboard = createEmptyDashboard(args.type!, key, author);
            guardAWarning = `[guard-a #3782] course EEXIST sur '${key}' mais relecture introuvable — création normale, cas à observer`;
            logger.warn('[guard-a] course EEXIST puis relecture absente — création normale', {
              key,
              case: 'eexist-race-no-reread',
            });
          }
        } else {
          dashboard = createEmptyDashboard(args.type!, key, author);
          guardAWarning = `[guard-a #3782] échec d'écriture d'hydratation sur '${key}' (${(err as Error).message}) — création normale, comportement inchangé`;
          logger.warn("[guard-a] écriture d'hydratation échouée — création normale", {
            key,
            case: 'hydration-write-failed',
            error: String(err),
          });
        }
      }
    } else if (probe.kind === 'unreachable') {
      dashboard = createEmptyDashboard(args.type!, key, author);
      guardAWarning = `[guard-a #3782] PG injoignable pendant la sonde sur '${key}' — comportement actuel conservé (création normale)`;
      logger.warn('[guard-a] sonde PG injoignable — création normale, canal non bloqué', {
        key,
        case: 'pg-unreachable',
      });
    } else if (probe.kind === 'stale') {
      dashboard = createEmptyDashboard(args.type!, key, author);
      guardAWarning = `[guard-a #3782] PG porte ${probe.rows} messages non récents pour '${key}' — création normale (seuil design), à observer`;
      logger.warn('[guard-a] journal PG présent mais non récent — création normale (seuil design)', {
        key,
        rows: probe.rows,
        case: 'pg-stale',
      });
    } else {
      // pg-off / empty : clé réellement neuve — création normale, inchangée,
      // sans bruit (la création légitime est le cas courant).
      dashboard = createEmptyDashboard(args.type!, key, author);
    }
  }

  // Append-first architecture: the message is persisted to disk BEFORE any
  // condensation attempt. Condensation (LLM calls that can take minutes) is
  // best-effort after the write. This guarantees no message is lost even if
  // condensation times out or the LLM is unavailable.
  const condenseDiagnostics: CondenseAttemptInfo[] = [];

  // Use provided messageId or generate a new one
  // Check in order:
  // 1. Pending messageId from the Map (custom ID provided to append)
  // 2. args.messageId property (from schema)
  // 3. Generate new ID as fallback
  const pendingCustomId = pendingMessageIds.get(key);
  const schemaCustomId = (args as any).messageId as string | undefined;
  const messageIdValue = pendingCustomId || schemaCustomId || generateMessageId(author.machineId, author.workspace);

  // #3276: idempotent append on caller-provided messageId. The transcript-fork
  // double-execution bug (roo-extensions#3276) executes the same tool_use twice;
  // both executions run in this process, serialized by withKeyLock (measured
  // handoff +6/+7 ms), so the second one re-reads the dashboard AFTER the first
  // persisted its entry. An explicit messageId is therefore honored as an
  // idempotency key: an id already present in intercom → skip the append
  // entirely (no second GDrive write, no PG dual-write, no repeated
  // mentions/cross-posts). Auto-generated ids are unique per call and can
  // never trip this guard — only opted-in deterministic ids are affected.
  if (pendingCustomId || schemaCustomId) {
    const dedupedResult = (message: string, warning?: string) => ({
      success: true,
      action: 'append' as const,
      key,
      type: args.type!,
      request: requestEcho,
      deduplicated: true,
      // ms#1339 résidu 1 — un append sans `author` qui tombe sur la déduplication
      // restait muet sur l'attribution : l'émetteur ne voyait la dérivation que
      // sur le chemin qui écrit. Le champ suit la même règle que l'append réel
      // (absent quand `author` est fourni).
      authorResolution,
      ...(authorWorkspace.resolved ? { authorWorkspaceResolution: authorWorkspace.resolved } : {}),
      messageCount: dashboard.intercom.messages.length,
      sizes: buildSizes(dashboard),
      warning,
      durationBreakdown: {
        totalMs: Date.now() - appendStart,
        preemptiveCondenseMs: 0,
        reactiveCondenseMs: 0,
        writeMs: 0
      },
      message
    });
    const existing = dashboard.intercom.messages.find(m => m.id === messageIdValue);
    if (existing) {
      const contentMismatch = (existing.content || '') !== (args.content || '');
      logger.info('Append deduplicated — explicit messageId already present (#3276)', {
        key,
        messageId: messageIdValue,
        existingTimestamp: existing.timestamp,
        contentMismatch
      });
      return dedupedResult(
        `Message dédupliqué — id '${messageIdValue}' déjà présent (ajouté ${existing.timestamp}) : append ignoré (#3276 idempotence)`,
        contentMismatch
          ? `messageId '${messageIdValue}' existait déjà avec un CONTENU DIFFÉRENT — entrée existante (${existing.timestamp}) conservée, append ignoré`
          : undefined
      );
    }
    // #3782 tombstone — an id that a condensation already ARCHIVED is not new
    // either. Without this check the re-post landed in the GDrive file while
    // the PG row stayed archived (the journal upsert never clears archived_at):
    // fleet reads (PG-primary) never saw it, the file did, and every re-post
    // raised a [DASHBOARD-FORK] alert (stall-detector daily note, whose own
    // contract is « an append whose messageId already exists is skipped
    // server-side »). null = no PG half, failure or timeout: unknown, so the
    // append goes on as before. Rollback: DASHBOARD_APPEND_ARCHIVED_DEDUPE=0.
    if (process.env.DASHBOARD_APPEND_ARCHIVED_DEDUPE?.trim() !== '0') {
      // One-id lookup (unique index), never the whole archived history:
      // minute-bucketed callers (vibe-feeder, watchdogs) grow that history
      // without bound, and a slow full read would hit the 3 s timeout and
      // fail open into the very fork this check closes.
      const archivedIds = await fetchArchivedDashboardMessageIds(key, messageIdValue);
      if (archivedIds?.has(messageIdValue)) {
        logger.info('Append deduplicated — explicit messageId already archived by a condensation (#3276/#3782)', {
          key,
          messageId: messageIdValue
        });
        return dedupedResult(
          `Message dédupliqué — id '${messageIdValue}' déjà archivé par une condensation : append ignoré (#3276 idempotence, tombe #3782)`
        );
      }
    }
  }

  // #1589: Split messages above MAX_INDIVIDUAL_MESSAGE_BYTES into multiple
  // IntercomMessage entries. Each part is an independent message subject to
  // the CONDENSE_KEEP slice policy, so oversized dispatches no longer
  // indefinitely protect themselves from archival by virtue of being recent.
  const contentParts = splitLargeMessage(args.content);
  const isMultiPart = contentParts.length > 1;
  if (isMultiPart) {
    logger.info('Large message split at append time (#1589)', {
      key,
      originalSizeKB: `${(Buffer.byteLength(args.content, 'utf8') / 1024).toFixed(1)}KB`,
      partCount: contentParts.length,
      perPartCapKB: `${(MAX_INDIVIDUAL_MESSAGE_BYTES / 1024).toFixed(0)}KB`
    });
  }

  const nowDate = new Date();
  // #4003 — normaliser UNE fois : les variantes de casse/crochets des tags
  // canoniques sont pliées (‘[done]’ → ‘DONE’), les tags vides ou
  // impossibles à persister sont écartés. L'ensemble normalisé alimente la
  // persistance ([tags: …]), la détection de cycle scheduler (#1442) et la
  // réponse de l'outil.
  const normalizedTags = args.tags ? normalizeDashboardTags(args.tags) : [];
  // #5295 (tranche 3) — un append ASK-USER auquel il manque un champ du mandat
  // (format du 25/09) passe ; la réponse nomme les champs non détectés. Le
  // contenu est lu entier, avant le découpage en parties (#1589).
  const askUserMandate = checkAskUserMandate(normalizedTags, args.content);
  const askUserMandateAdvisory = askUserMandate ? formatAskUserMandateAdvisory(askUserMandate) : undefined;
  // #5515 — heure HH:MMZ de la première ligne en avance de plus de 2 min sur
  // l'heure du serveur : avis non bloquant, le message est écrit quand même.
  const futureTitleAdvisory = formatFutureTitleTimeAdvisory(checkFutureTitleTime(args.content, nowDate));
  // #5016 (d) — un [REPAIRED] sans ligne `scope:` ou `portée:` lisible : avis
  // non bloquant avec le gabarit à recopier (un [REPAIRED] sans portée garde
  // son sens : il ferme toute la lane).
  const repairedScopeAdvisory = formatRepairedScopeAdvisory(checkRepairedScope(normalizedTags, args.content));
  const newMessages: IntercomMessage[] = contentParts.map((partContent, idx) => ({
    // First part inherits the caller-provided messageId (so consumers that
    // referenced it via `messageId` still resolve). Subsequent parts get fresh
    // generated IDs keyed to the same author.
    id: idx === 0
      ? messageIdValue
      : generateMessageId(author.machineId, author.workspace),
    // Stagger per-part timestamps by 1ms so insertion order survives any
    // later sort that keys on timestamp alone.
    timestamp: new Date(nowDate.getTime() + idx).toISOString(),
    author,
    content: partContent,
    // #1853: Team pipeline stage tracking
    teamStage: (args as any).teamStage,
    // #4003: tags normalisés, portés par chaque partie (le découpage est un
    // artefact de taille, pas un changement de cycle).
    ...(normalizedTags.length > 0 ? { tags: [...normalizedTags] } : {})
  }));

  // Use the FIRST part as the "primary" message for mention/crossPost wiring —
  // it carries the caller-provided messageId and is the natural anchor in the
  // intercom stream.
  const message = newMessages[0];

  // Parse mentions on the FULL original content (not on a single part) so
  // @-mentions that happen to cross a part boundary still fire exactly once.
  const mentions = parseMentions(args.content);
  if (mentions.length > 0) {
    logger.debug('Mentions detected in dashboard message', {
      messageId: message.id,
      mentionCount: mentions.length,
      mentions: mentions.map(m => m.pattern),
      isMultiPart
    });
  }

  const now = nowDate.toISOString();

  // #1956: If mentions reference a messageId, set reply_to on the primary message
  if (args.mentions && args.mentions.length > 0) {
    const msgRef = args.mentions.find(m => m.messageId !== undefined);
    if (msgRef && msgRef.messageId) {
      message.reply_to = msgRef.messageId;
    }
  }

  // #3584 — masquer ICI, sur l'objet, et non seulement dans `writeDashboardFile`.
  // Le chemin d'append primaire (`appendDashboardIncremental`, #3151) ne traverse
  // `writeDashboardFile` qu'en **fallback**, quand le fichier est absent ; dès qu'il
  // existe — le cas de production, et celui de la fuite fondatrice — il rend le bloc
  // neuf et alimente `dualWriteDashboardSync` sans masque. Poser le masque sur
  // l'objet couvre les deux sinks d'un seul geste, et fait en outre que la
  // condensation ci-dessous n'envoie plus la valeur brute au provider LLM.
  //
  // Seuls les messages NEUFS sont masqués : les anciens sont relus du disque, où ils
  // sont déjà passés par cette frontière. Masquer tout l'intercom à chaque append
  // coûtait +71 % sur le plus gros test d'append (cf. `redactMessagesForPublication`).
  const redactedNewMessages = redactMessagesForPublication(key, newMessages);

  const updatedDashboard: Dashboard = {
    ...dashboard,
    lastModified: now,
    lastModifiedBy: author,
    intercom: {
      messages: [...dashboard.intercom.messages, ...redactedNewMessages],
      totalMessages: dashboard.intercom.totalMessages + newMessages.length,
      lastCondensedAt: dashboard.intercom.lastCondensedAt
    }
  };

  // === WRITE-FIRST: persist message to disk immediately ===
  // The message is guaranteed to be on disk before any condensation attempt.
  // If condensation below fails or times out, the message is NOT lost.
  let condensed = false;
  let archivedCount = 0;
  let finalDashboard = updatedDashboard;
  // #3782 — why a REQUIRED condensation didn't run (surface, not just logs).
  let condensationStalled: 'lock-held' | 'unchanged-hash' | undefined;
  // #4527 — la passe a été lancée APRÈS la réponse (chemin détaché).
  let condensationDeferred = false;
  // Stall diagnostics (web2 05/10) — filled only on the lock-held path.
  let condensationStallLock: { holder: string; ageMs: number } | null = null;
  // #4527 review (ai-01, 04/11) — un `lock-held` n'a pas le même sens selon qui
  // tient le verrou : la passe détachée de CE process est un état nominal (la
  // condensation progresse, son issue va au journal), un détenteur étranger est
  // un vrai stall. Discriminant in-process, sans parser l'identité du holder.
  let condensationStallOwnPass = false;
  // #5359 — PG's verdict on the holder that kept this append out ('alive' = a
  // live PG session holds the lock's beacon; 'unknown' = no beacon declared, or
  // no answer). undefined = the PG row layer gave no verdict at all.
  let condensationStallLockHolderLiveness: RooSyncLockHolderLiveness | undefined;
  // #5359 — the lock-held stall outlived the bound at which a condense lock
  // must have been reclaimed: the stall is abnormal and has to be said.
  let condensationStallLockPastBound = false;
  // #5359 — this append took the condense lock from a holder proven GONE: the
  // pass it launches IS the relaunch of the pass that died with its host.
  let condensationLockReclaimed = false;

  const tWrite = Date.now();
  const writeStages: WriteStageTimings = {};
  let writeVerify = await appendDashboardIncremental(key, updatedDashboard, newMessages.length, writeStages);
  writeMs = Date.now() - tWrite;
  // #4286 — la décomposition doit se VOIR : au-delà de 10 s d'écriture, la
  // ligne WARN porte l'étape dominante (seuil du grain : « un retour à plus
  // de 10 s se voit »).
  if (writeMs >= 10_000) {
    logger.warn('[SLOW-WRITE #4286] moitié écritriture ≥ 10 s — décomposition par étape', {
      key,
      writeMs,
      ...writeStages
    });
  } else {
    logger.debug('Append write stages (#4286)', { key, writeMs, ...writeStages });
  }

  // === CONDENSE-AFTER: best-effort condensation ===
  // Now that the message is safely persisted, attempt condensation if the
  // dashboard exceeds the threshold. If condensation succeeds, it overwrites
  // the file with the condensed version. If it fails, the incremental append
  // above is the authoritative state — no message loss.
  const estimatedSize = estimateDashboardSize(updatedDashboard);
  // #2598: the retained-message window is byte-budgeted (computeKeepCount), not a
  // fixed CONDENSE_KEEP. Using the same effectiveKeep for the trigger gate, the
  // #2464 hash payload and the condenseIntercom call keeps all three consistent
  // with the slice that condenseIntercom will actually perform.
  const effectiveKeep = computeKeepCount(updatedDashboard.intercom.messages);
  // #5965 (revue ai-01 du 30/12) — la frontière d'archivage est calculée AVANT
  // la porte : une passe ne démarre JAMAIS avec un `toArchive` vide (le groupe
  // entier reculé ne laisserait rien à archiver et le tableau de bord resterait
  // au-dessus de son plafond). Même frontière que la passe et que l'empreinte.
  const { boundary: archiveBoundary } = archiveBoundaryOf(
    updatedDashboard.intercom.messages,
    effectiveKeep,
    Buffer.byteLength(updatedDashboard.status?.markdown || '', 'utf8')
  );
  const needsCondense = estimatedSize >= PREEMPTIVE_CONDENSE_THRESHOLD_BYTES
    && updatedDashboard.intercom.messages.length > effectiveKeep
    && archiveBoundary > 0;

  // #4527 (volet secondaire) — avis de remplissage AVANT la passe de 92 %.
  // Sur TRANSITION seulement : un append par-dessus le seuil ne re-signale pas à
  // chaque message (le bruit ferait ignorer le signal) ; une condensation qui
  // fait redescendre la taille ré-arme le latch.
  const fillWarnThreshold = condenseFillWarnBytes();
  let fillWarnCrossed = false;
  if (estimatedSize >= fillWarnThreshold) {
    if (!fillWarnLatched.has(key)) {
      fillWarnLatched.add(key);
      fillWarnCrossed = true;
      logger.warn('[WARN #4527] dashboard above fill warning level', {
        key,
        estimatedSize: `${Math.round(estimatedSize / 1024)}KB`,
        fillPct: `${Math.round((estimatedSize / MAX_DASHBOARD_SIZE_BYTES) * 100)}%`,
        warnThresholdPct: `${Math.round((fillWarnThreshold / MAX_DASHBOARD_SIZE_BYTES) * 100)}%`,
        condenseThresholdPct: `${Math.round((PREEMPTIVE_CONDENSE_THRESHOLD_BYTES / MAX_DASHBOARD_SIZE_BYTES) * 100)}%`,
      });
    }
  } else {
    fillWarnLatched.delete(key);
  }

  if (needsCondense) {
    // #2464: Hash-based skip — if the messages to condense + current status haven't
    // changed since the last successful condensation, skip the LLM calls entirely.
    // This prevents the observed loop where condensation fires 3-4× per 30min on
    // unchanged content, burning ~350KB prompts + 12K output tokens each time.
    // #4608 — formule déportée dans condensePayloadHashOf : l'armeur du sweep
    // saute exactement le même payload.
    const payloadHash = condensePayloadHashOf(updatedDashboard, effectiveKeep);
    const lastHash = lastCondenseHash.get(key);

    if (lastHash === payloadHash) {
      logger.info('Condensation skipped — content unchanged since last pass (#2464)', {
        key,
        payloadHash,
        estimatedSize: `${Math.round(estimatedSize / 1024)}KB`,
        messageCount: updatedDashboard.intercom.messages.length
      });
      condensed = false;
      archivedCount = 0;
      condensationStalled = 'unchanged-hash';
    } else {
      logger.info('Post-append condensation triggered (append-first)', {
        key,
        estimatedSize: `${Math.round(estimatedSize / 1024)}KB`,
        threshold: `${Math.round(PREEMPTIVE_CONDENSE_THRESHOLD_BYTES / 1024)}KB`,
        messageCount: updatedDashboard.intercom.messages.length,
        payloadHash,
        lastHash: lastHash || '(none)'
      });
      // #2818: Cross-process lock — only ONE agent condenses this saturated
      // dashboard. Losers skip the redundant multi-minute LLM pass; their message
      // is already persisted (append-first) and the winner stitches it back in
      // via applyCondensedWithMerge (#2328). The in-process withKeyLock guards the
      // same-process case; this guards across sessions/machines on GDrive.
      const lockHolder: CondenseLockInfo = {
        machineId: author.machineId,
        workspace: author.workspace,
        pid: process.pid,
        acquiredAt: new Date().toISOString()
      };
      // #4608 — relance de la passe morte : un marqueur `attempting` plus vieux
      // que l'horizon mort signifie que l'hôte qui portait la passe est mort
      // avec elle (#4527 : la passe détachée vit dans le process hôte). La
      // relecture DURABLE remplace la mémoire du process lanceur — invisible
      // aux autres hôtes ; la passe que cet append s'apprête à lancer EST la
      // relance. Le vol du verrou à TTL existe déjà (tryAcquireCondenseLock).
      const prevHealth = await readCondenseHealth(key);
      if (isDeadPass(prevHealth)) {
        logger.warn('Dead detached condensation pass detected — relaunching at this append (#4608)', {
          key,
          lastAttemptAt: prevHealth?.lastAttemptAt ?? null,
        });
        await markDeadPassRecovered(key);
      }
      const lockProbe: { holderLiveness?: RooSyncLockHolderLiveness } = {};
      const gotCondenseLock = await tryAcquireCondenseLock(key, lockHolder, lockProbe);
      condensationLockReclaimed = gotCondenseLock && lockProbe.holderLiveness === 'gone';
      if (!gotCondenseLock) {
        // Another agent holds the condense lock. Skip — message is already on disk
        // and will be merged into the holder's condensed result (#2328).
        condensed = false;
        archivedCount = 0;
        condensationStalled = 'lock-held';
        // Stall diagnostics: expose the holder identity and lock AGE — fresh =
        // healthy concurrent condense, near-TTL = steal horizon. Best-effort:
        // null keeps the stall visible, just without the qualifier.
        condensationStallLock = await readCondenseLockHolderInfo(key);
        condensationStallLockHolderLiveness = lockProbe.holderLiveness;
        condensationStallOwnPass = detachedCondenseInFlight.has(key);
        // #5359 — a lock older than the reclaim bound should be holding nobody
        // out: said here rather than left to read as an ordinary stall.
        condensationStallLockPastBound =
          !condensationStallOwnPass
          && condensationStallLock !== null
          && condensationStallLock.ageMs >= condenseLockReclaimBoundMs();
        const skippedDiag = newDiagnostic('post-append');
        skippedDiag.outcome = 'skipped-lock-held';
        condenseDiagnostics.push(skippedDiag);
      } else if (isDetachedCondenseEnabled()) {
        // #4527 (levier 1) — la passe part détachée : l'appelant a sa réponse dès
        // que le message est persisté (il l'est déjà, on est après WRITE-FIRST).
        // Le verrou est tenu par la passe et relâché dans son `finally`.
        condensationDeferred = true;
        // #4608 — marqueur durable AVANT le lancement : si cet hôte meurt avec
        // la passe, le prochain append (n'importe quel hôte) verra `attempting`
        // périmé et saura que la relance est à lui. Le siège est enregistré avec
        // l'heure : sans lui, un `ok` dont le fichier ne suit pas ne s'attribue
        // ni à l'écrivain ni à son montage (mesuré 09/11 sur `global`).
        // #5403 — sous garde : un throw ici (écriture du marqueur) s'échappait
        // sans libérer le verrou condense ni sa balise (pas de `finally` sur ce
        // chemin) ; trois throws vidaient le pool de balises (3). On relâche et
        // on abandonne la passe : le message est déjà persisté.
        try {
          await markCondenseAttempt(key, condenseSeat(lockHolder));
          startDetachedCondense(key, updatedDashboard, effectiveKeep, payloadHash, lockHolder);
        } catch (attemptErr) {
          condensationDeferred = false;
          logger.warn('Condense attempt marker failed — releasing condense lock, detached pass not started (#5403)', {
            key,
            error: attemptErr instanceof Error ? attemptErr.message : String(attemptErr),
          });
          await releaseCondenseLock(key, lockHolder);
        }
      } else {
        // #4527 — chemin synchrone historique, conservé sous CONDENSE_DETACHED=0.
        // #4131: the timer must also cover the catch below — hoisted above the try
        // so the FAILURE diagnostic carries the real duration of the pass that
        // threw, not a hardcoded 0 (the one path where the LLM's churn time is
        // the signal the operator needs).
        const tCondense = Date.now();
        try {
          // #4608 — même marqueur durable que le chemin détaché.
          // #5403 — dans le try/finally qui relâche le verrou : un throw du
          // marqueur laissait le verrou (et sa balise) tenu sans libération.
          await markCondenseAttempt(key, condenseSeat(lockHolder));
          const beforeCount = updatedDashboard.intercom.messages.length;
          const condenseDiag = newDiagnostic('post-append');
          finalDashboard = await condenseIntercom(key, updatedDashboard, effectiveKeep, condenseDiag);
          preemptiveCondenseMs = Date.now() - tCondense;
          condenseDiagnostics.push(condenseDiag);
          const newlyArchived = beforeCount - finalDashboard.intercom.messages.length;
          archivedCount = newlyArchived;
          condensed = newlyArchived > 0;
          // #4608 — issue durable : `truncated` a atterri un rétrécissement lui
          // aussi (le repli réécrit le dashboard, #1792) et désarme l'horloge
          // de station ; 0 archivé = la passe n'a rien produit, l'horloge court.
          await markCondenseOutcome(
            key,
            condenseDiag.outcome === 'fallback-truncated'
              ? 'truncated'
              : condensed ? 'ok' : 'error',
            condenseSeat(lockHolder)
          );

          // #2464: Update hash cache after successful condensation
          if (condensed) {
            lastCondenseHash.set(key, payloadHash);
          }

          // If condensation succeeded, merge-write (re-read disk to avoid overwriting concurrent appends #2328)
          if (condensed) {
            const condenseWv = await applyCondensedWithMerge(key, updatedDashboard, finalDashboard);
            // #3774 critère 3 — la condensation RÉÉCRIT tout le fichier APRÈS la
            // vérification de l'append : son verdict était jeté, donc un fork
            // apparu pendant la fenêtre de condensation (~9 min) restait
            // invisible alors que l'append rapportait un succès. Aucun des deux
            // verdicts n'efface l'autre : on accumule les détails.
            if (condenseWv?.forkSuspected) {
              writeVerify = writeVerify.forkSuspected
                ? {
                    ...writeVerify,
                    forkDetail: `${writeVerify.forkDetail} | (post-condensation) ${condenseWv.forkDetail ?? 'détection sans détail'}`
                  }
                : condenseWv;
            }
            // #4131 — même contrôle d'atterrissage que la passe détachée :
            // `markCondenseOutcome` ci-dessus a déjà pu écrire `ok` ; si le
            // fichier n'a pas suivi, le verdict d'atterrissage le dit.
            const landing = await verifyCondenseLanding(
              key,
              finalDashboard.intercom.lastCondensedAt
            );
            if (landing) {
              await markCondenseLanding(key, landing, condenseSeat(lockHolder));
              if (landing === 'stale') {
                logger.warn('[#4131] condensation synchrone enregistrée mais le fichier n\'a pas suivi — read-back stale', {
                  key,
                  passStamp: finalDashboard.intercom.lastCondensedAt,
                  seat: condenseSeat(lockHolder),
                });
              }
            }
          }
        } catch (condenseErr) {
          // Condensation failed — message is already persisted, log and continue
          logger.warn('Post-append condensation failed (message already persisted, no data loss)', {
            key,
            error: condenseErr instanceof Error ? condenseErr.message : String(condenseErr)
          });
          // #4608 — issue durable : l'échec doit être visible du prochain hôte.
          await markCondenseOutcome(key, 'error', condenseSeat(lockHolder));
          const failedDiag = newDiagnostic('post-append');
          failedDiag.outcome = 'llm-failed-injected';
          failedDiag.elapsedMs = Date.now() - tCondense; // #4131: real duration, was hardcoded 0
          condenseDiagnostics.push(failedDiag);
        } finally {
          // Release only if we still own it (releaseCondenseLock verifies pid+acquiredAt).
          await releaseCondenseLock(key, lockHolder);
        }
      }
    } // else (hash mismatch → condensation attempted)
  } // if (needsCondense)

  // #5411 — the mention-notification priority derives from the source message
  // tags: the structured array and the [TAG] markers opening the content.
  const mentionSourceTags = collectMentionSourceTags(message.tags, args.content);

  // Fire-and-forget: Send mention notifications if mentions were detected
  if (mentions.length > 0) {
    sendMentionNotificationsAsync(
      message.id,
      mentions,
      key,
      args.content,
      {
        sourceTags: mentionSourceTags,
        authorMachineId: author.machineId,
        authorWorkspaceId: author.workspace
      }
    ).catch((err: Error) => {
      logger.debug('Mention notification failed (non-critical)', {
        error: String(err),
        messageId: message.id
      });
    });
  }

  // #1442: Record scheduler cycle outcome when a worker posts DONE/IDLE/BLOCKED.
  // #4003 — correspondance EXACTE sur l'ensemble normalisé : l'ancienne sonde
  // par sous-chaîne (`tagStr.includes('DONE')`) se déclenchait sur tout tag
  // contenant le mot (‘UNDONE’, ‘TASK-DONE’…) — après normalizeDashboardTags
  // les tags sont en forme canonique, l'égalité est à la fois suffisante et
  // précise.
  if (message.tags && message.tags.length > 0) {
    const upperTags = new Set(message.tags.map(t => t.toUpperCase()));
    const isSchedulerCycle = upperTags.has('DONE') || upperTags.has('IDLE') || upperTags.has('BLOCKED');
    if (isSchedulerCycle) {
      const success = upperTags.has('DONE');
      const idle = upperTags.has('IDLE');
      import('./heartbeat-activity.js').then(({ recordSchedulerRunAsync }) => {
        recordSchedulerRunAsync(
          author.machineId,
          success,
          {
            error: idle ? 'idle-cycle' : undefined,
          }
        );
      }).catch(() => { /* non-critical */ });
    }
  }

  // v3 (#1363) — Structured mentions: resolve each to UserId and notify via RooSync.
  // Fire-and-forget, same robustness pattern as v1.
  const crossPostResults: Array<{ key: string; ok: boolean; error?: string; writeVerification?: WriteVerifyResult; note?: string }> = [];
  if (args.mentions && args.mentions.length > 0) {
    try {
      const targets = args.mentions.map(m => resolveMentionTarget(m));
      sendStructuredMentionNotificationsAsync(
        { machineId: author.machineId, workspace: author.workspace },
        message.id,
        targets,
        key,
        args.content,
        { sourceTags: mentionSourceTags }
      ).catch((err: Error) => {
        logger.debug('Structured mention notification failed (non-critical)', {
          error: String(err),
          messageId: message.id
        });
      });
    } catch (err) {
      // resolveMentionTarget can throw on malformed messageId — log but do not fail the append.
      logger.debug('Structured mention resolution failed (non-critical)', {
        error: String(err),
        messageId: message.id
      });
    }
  }

  // v3 (#1363) — Cross-post: replicate the same message (same id, timestamp, author, content)
  // into additional dashboards WITHOUT firing notifications. Each target is independent:
  // a failure on one target must not abort the others nor the primary append result.
  if (args.crossPost && args.crossPost.length > 0) {
    for (const target of args.crossPost) {
      let targetKey = '';
      try {
        const targetMachineId = target.machineId ?? resolvedMachineId;
        const targetWorkspace = target.workspace ?? resolvedWorkspace;
        // #5140 — mêmes règles que l'écriture primaire, par cible : un nom de
        // dossier de projet Claude ou la casse jumelle d'une clé existante ne
        // crée pas (ni ne réécrit) de clé jumelle via le cross-post.
        if (target.type === 'workspace') {
          const targetVerdict = await workspaceKeyVerdictFailOpen(targetWorkspace, false);
          if (targetVerdict) {
            const refusalMsg = nonCanonicalWorkspaceMessage(targetVerdict);
            logger.warn('[#5140] cross-post refusé — clé de workspace non canonique', {
              form: targetVerdict.form,
              rawWorkspace: targetVerdict.rawWorkspace,
              refusedKey: targetVerdict.refusedKey,
              expectedKeys: targetVerdict.expectedKeys,
            });
            crossPostResults.push({ key: refusedResultKey(targetVerdict), ok: false, error: refusalMsg });
            continue;
          }
        }
        // #5139 — mêmes règles que l'écriture primaire, par cible : un
        // cross-post sous alias court ne crée pas (ni ne réécrit) de clé
        // machine parasite.
        if (target.type === 'machine') {
          const targetRefusal = machineKeyRefusal(targetMachineId, machineIdsAdmissibleForKey());
          if (targetRefusal) {
            const refusalMsg = machineKeyRefusalMessage(targetRefusal);
            logger.warn('[#5139] cross-post refusé — clé de machine non canonique', {
              form: targetRefusal.form,
              rawMachineId: targetRefusal.rawMachineId,
              refusedKey: targetRefusal.refusedKey,
            });
            crossPostResults.push({ key: machineKeyRefusalResultKey(targetRefusal), ok: false, error: refusalMsg });
            continue;
          }
        }
        targetKey = buildDashboardKey(target.type, targetMachineId, targetWorkspace);
        const targetFoldNote = workspaceFoldNote(target.type, targetWorkspace, targetKey);
        if (targetKey === key) {
          // Skip self-cross-post (the primary write already covered it)
          crossPostResults.push({ key: targetKey, ok: true, note: targetFoldNote });
          continue;
        }

        // #3205 résiduel write-side : read-modify-write de la cible sous le
        // verrou append de CETTE cible (pas de nesting — le verrou source est
        // déjà relâché ici). Sans lui, un append concurrent sur la cible entre
        // le read et le write est écrasé.
        const targetHolder: CondenseLockInfo = {
          machineId: author.machineId,
          workspace: author.workspace,
          pid: process.pid,
          acquiredAt: new Date().toISOString()
        };
        let targetMissing = false;
        // #3774 critère 3 — le verdict de CETTE écriture (message neuf dans une
        // autre dashboard) était jeté : une escalade cross-post pouvait dévier
        // vers un fork sans que l'appelant en sache rien, alors même que la
        // réponse porte déjà un résultat par cible.
        let targetWv: WriteVerifyResult | undefined;
        await withAppendLock(targetKey, targetHolder, async () => {
          let targetDashboard = await readDashboardFile(targetKey);
          if (!targetDashboard) {
            if (!createIfNotExists) {
              targetMissing = true;
              return;
            }
            targetDashboard = createEmptyDashboard(target.type, targetKey, author);
          }

          const crossPosted: Dashboard = {
            ...targetDashboard,
            lastModified: now,
            lastModifiedBy: author,
            intercom: {
              messages: [...targetDashboard.intercom.messages, message],
              totalMessages: targetDashboard.intercom.totalMessages + 1,
              lastCondensedAt: targetDashboard.intercom.lastCondensedAt
            }
          };

          targetWv = await writeDashboardFile(targetKey, crossPosted);
        });
        if (targetMissing) {
          crossPostResults.push({
            key: targetKey,
            ok: false,
            error: `Dashboard introuvable et createIfNotExists=false`
          });
          continue;
        }
        crossPostResults.push({
          key: targetKey,
          ok: true,
          note: targetFoldNote,
          writeVerification: targetWv?.forkSuspected ? targetWv : undefined
        });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        logger.debug('Cross-post target failed (non-fatal)', {
          sourceKey: key,
          targetKey,
          messageId: message.id,
          error: errMsg
        });
        crossPostResults.push({ key: targetKey || 'unknown', ok: false, error: errMsg });
      }
    }
  }

  const crossPostOk = crossPostResults.filter(r => r.ok).length;
  const crossPostFail = crossPostResults.length - crossPostOk;
  // #3774 critère 3 — le drapeau redevient visible côté appelant : une escalade
  // cross-post qui dévie vers un fork est une escalade qui n'a pas eu lieu.
  const crossPostForked = crossPostResults.filter(r => r.writeVerification);
  const crossPostForkSuffix = crossPostForked.length > 0
    ? ` — 🚨 [FORK SUSPECTÉ #3482] cross-post: ${crossPostForked.map(r => r.key).join(', ')} (${crossPostForked[0].writeVerification?.forkDetail ?? 'détection sans détail'}). RELIRE ces canoniques avant tout retry.`
    : '';
  const crossPostSuffix = crossPostResults.length > 0
    ? ` (cross-post: ${crossPostOk}/${crossPostResults.length} OK${crossPostFail > 0 ? `, ${crossPostFail} échecs` : ''})${crossPostForkSuffix}`
    : '';

  // 2026-04-20: Clamp archivedCount to non-negative. When LLM failure injects
  // an [ERROR] CONDENSATION CANCELLED message, `newlyArchived = beforeCount -
  // finalDashboard.intercom.messages.length` goes negative (the +1 system
  // message). That's mathematically consistent but misleads clients that read
  // `archivedCount` as "messages archived". The truth lives in
  // `condenseDiagnostic[].outcome`. Clients needing the signed delta can
  // compute it from sizes.
  const reportedArchivedCount = Math.max(0, archivedCount);

  // Build a diagnostic suffix for the human message whenever condensation was
  // attempted — so the failure mode is visible in the primary tool result
  // (not just in condenseDiagnostic which some consumers won't inspect).
  // Surface condensation failures in the PRIMARY tool result regardless of the
  // `condensed` flag. The truncation fallback archives messages (so condensed=true)
  // yet the LLM failed — without this, the agent sees "auto-condensation OK" and never
  // learns the summary was brute-truncated. User mandate 2026-06-01: explicit, not opaque.
  let diagSuffix = '';
  const failedDiags = condenseDiagnostics.filter(d =>
    d.outcome === 'llm-failed-dedup' || d.outcome === 'llm-failed-injected' || d.outcome === 'fallback-truncated'
  );
  if (failedDiags.length > 0) {
    const first = failedDiags[0];
    const totalS = Math.round(failedDiags.reduce((sum, d) => sum + d.elapsedMs, 0) / 1000);
    const summary = first.llm?.summary;
    const status = first.llm?.status;
    const llmBits: string[] = [];
    if (summary) llmBits.push(`summary=${legOutcomeLabel(summary)}×${summary.attempts}`);
    if (status) llmBits.push(`status=${legOutcomeLabel(status)}×${status.attempts}`);
    // Explicit underlying cause — HTTP status / timeout+endpoint — not just the label.
    const why = summary?.lastError || status?.lastError || '';
    const dedupNote = failedDiags.some(d => d.outcome === 'llm-failed-dedup')
      ? ' [recent error msg within dedup window → not re-injected]' : '';
    const truncNote = failedDiags.some(d => d.outcome === 'fallback-truncated')
      ? ' [truncation fallback: messages archived WITHOUT LLM summary]' : '';
    const head = llmBits.length > 0 ? `LLM échoué (${totalS}s, ${llmBits.join(', ')})` : `condensation dégradée (${totalS}s)`;
    diagSuffix = ` — ⚠️ ${head}${why ? `: ${why}` : ''}${dedupNote}${truncNote}`;
  }

  // #2719 review follow-up (ai-01, #1233 non-blocking): a `fallback-cloud` pass left
  // no trace in the primary tool-result message — the degraded provenance was only
  // visible in condenseDiagnostic[].outcome. Neutral marker (no ⚠️): messages were
  // NOT lost, the salvage succeeded — but the caller should know it ran on the cloud.
  const cloudSalvaged = condenseDiagnostics.filter(d => d.outcome === 'fallback-cloud');
  const cloudSuffix = cloudSalvaged.length > 0
    ? ` — [cloud fallback: primary LLM down, condensation salvaged by cloud (${cloudSalvaged.length} dashboard${cloudSalvaged.length > 1 ? 's' : ''})]`
    : '';

  const totalMs = Date.now() - appendStart;
  const splitSuffix = isMultiPart ? ` [split en ${newMessages.length} parts]` : '';

  // #3782 (résurrection CoursIA 26/09) — un dashboard au-dessus du seuil dont
  // la condensation n'a pas tourné doit le DIRE : le stall 17:06Z→19:02Z du
  // workspace-CoursIA (332 %, appends succès verts) n'était visible que dans
  // les logs locaux des hôtes appendants.
  const stallLockPhrase = condensationStalled === 'lock-held'
    ? (condensationStallOwnPass
        ? 'verrou condense tenu par la passe détachée de CE process (condensation en vol — son issue va au journal et au lastCondensedAt de la prochaine lecture, #4527)'
        : condensationStallLock
        // Both lock layers steal at TTL + clock-skew grace (tryAcquireCondenseLock,
        // isCondenseLockStale): naming the bare TTL made a lock inside the grace
        // read as "expired but never stolen" (po-2028, workspace-claudish 01/11).
        ? `verrou condense détenu depuis ${formatCondenseLockAge(condensationStallLock.ageMs)} par ${condensationStallLock.holder}${condenseLockLivenessPhrase(condensationStallLockHolderLiveness)} (vol au-delà de ${Math.round((CONDENSE_LOCK_TTL_MS + condenseLockClockSkewMs()) / 1000)} s = TTL ${Math.round(CONDENSE_LOCK_TTL_MS / 1000)} s + marge d'horloge ${Math.round(condenseLockClockSkewMs() / 1000)} s)${condensationStallLockPastBound ? ' — ⚠️ au-delà de la borne de reprise : ce verrou aurait déjà dû être repris (#5359)' : ''}`
        : 'verrou condense détenu par un autre process (âge du verrou indéterminable)')
    : 'contenu inchangé depuis la dernière passe (#2464)';
  const stallSuffix = condensationStalled && !condensed
    ? ` — ⚠️ Condensation requise (${Math.round(estimatedSize / 1024)} Ko > seuil ${Math.round(PREEMPTIVE_CONDENSE_THRESHOLD_BYTES / 1024)} Ko) mais NON exécutée (${stallLockPhrase}) — le dashboard reste au-dessus du seuil.`
    : '';

  // #1791: Auto-register heartbeat on dashboard append (fire-and-forget)
  recordRooSyncActivityAsync('dashboard-append', { key, type: args.type });

  // #2719 (dispatch ai-01 26/09): structured top-level exposure of the summary
  // loss — condensed stays true (the archive DID happen, and a false would imply
  // the messages are still visible), but the silent-success shape is gone.
  const summaryFailed = condenseDiagnostics.some(d => d.outcome === 'fallback-truncated');

  // #5884 — PG-primaire armé et PostgreSQL a REFUSÉ l'écriture : le message
  // n'est que sur le Drive (les lecteurs PG ne le lisent pas). Plus un succès
  // plat : avis autonome + suffixe, avec les ids pour renvoyer à l'identique.
  const pgRefusedIds = newMessages.map(m => m.id).join(', ');
  const pgRefusedMessage = writeVerify.pgWriteRefused
    ? ` — ⚠️ [PG-REFUS #5884] PostgreSQL a refusé l'écriture (${writeVerify.pgWriteRefused}) : ce message est gardé sur le Drive seulement — les lecteurs PostgreSQL ne le voient pas, le destinataire ne peut pas le lire. Renvoyer avec le même messageId : ${pgRefusedIds} (renvoi idempotent, aucun doublon).`
    : '';
  const pgRefusedWarning = writeVerify.pgWriteRefused
    ? `⚠️ [PG-REFUS #5884] PostgreSQL a refusé l'écriture (${writeVerify.pgWriteRefused}) — le message est gardé sur le Drive seulement : les lecteurs PostgreSQL ne le voient pas, le destinataire ne peut pas le lire. Renvoyer avec le même messageId : ${pgRefusedIds}.`
    : undefined;

  return {
    success: true,
    action: 'append',
    key,
    type: args.type!,
    request: requestEcho,
    // ms#1339 — dérivation d'auteur visible dans l'ack (undefined si `author` fourni).
    authorResolution,
    // #5232 — le geste de résolution d'un espace d'auteur chemin (absent sinon).
    ...(authorWorkspace.resolved ? { authorWorkspaceResolution: authorWorkspace.resolved } : {}),
    sizes: buildSizes(finalDashboard),
    messageCount: finalDashboard.intercom.messages.length,
    condensed,
    archivedCount: reportedArchivedCount,
    summaryFailed: summaryFailed || undefined,
    condensationStalled: condensationStalled && !condensed ? condensationStalled : undefined,
    // #4527 — la condensation requise a été LANCÉE APRÈS cette réponse : le
    // message est persisté, `sizes`/`messageCount` décrivent l'état post-append
    // (pré-passe). Le résultat de la passe va au journal et au `lastCondensedAt`
    // de la prochaine lecture.
    condensationDeferred: condensationDeferred || undefined,
    condensationStallLockHolder:
      condensationStalled === 'lock-held' && !condensed && condensationStallLock
        ? condensationStallLock.holder
        : undefined,
    condensationStallLockAgeMs:
      condensationStalled === 'lock-held' && !condensed && condensationStallLock
        ? Math.round(condensationStallLock.ageMs)
        : undefined,
    // #4527 review (ai-01, 04/11) — qualifie le `lock-held` : notre propre passe
    // détachée (nominal) vs un détenteur étranger (vrai stall).
    condensationStallLockOwnPass:
      condensationStalled === 'lock-held' && !condensed && condensationStallOwnPass
        ? true
        : undefined,
    // #5359 — PG's verdict on the holder of the stall: 'alive' = a live PG
    // session holds the lock's beacon (a pass is really in flight, bounded by
    // the TTL); 'unknown' = no beacon declared, or no answer (the TTL is then
    // the only bound).
    condensationStallLockHolderLiveness:
      condensationStalled === 'lock-held' && !condensed && condensationStallLockHolderLiveness
        ? condensationStallLockHolderLiveness
        : undefined,
    // #5359 — the lock is older than the bound at which it must be reclaimed:
    // an abnormal stall, said rather than left to read as an ordinary one.
    condensationStallLockPastBound:
      condensationStalled === 'lock-held' && !condensed && condensationStallLockPastBound
        ? true
        : undefined,
    // #5359 — the pass this append launches took the condense lock from a
    // holder whose PG session was gone: it did not wait for the TTL.
    condensationLockReclaimed: condensationLockReclaimed || undefined,
    // #4536 — verdict de la dernière passe détachée TERMINÉE pour cette clé
    // (celle que CET append a lancée répondra condensationDeferred et son
    // verdict paraîtra à la prochaine lecture/append).
    condensationLastOutcome: detachedCondenseOutcomes.get(key),
    crossPost: crossPostResults.length > 0 ? crossPostResults : undefined,
    condenseDiagnostic: condenseDiagnostics.length > 0 ? condenseDiagnostics : undefined,
    splitCount: newMessages.length,
    // #4003 — écho de la forme normalisée effectivement persistée.
    tags: normalizedTags.length > 0 ? normalizedTags : undefined,
    // #4131 lot 1 — la dégradation GDrive (message publié sur le miroir PG
    // seul) est visible dans la réponse : un succès silencieux apprendrait à
    // l'appelant à l'ignorer. storeMissing (B2) n'a pas forcément dégradé
    // l'écriture (le montage peut revenir entre-temps) : warning d'entrée.
    // #4527 review (ai-01, 04/11) — les avis se CONCATÈNENT : un `??` en chaîne
    // masquait B2 #4131 dès que l'avis de remplissage sortait, et l'appelant
    // perdait un signal indépendant. Chaque avis est autonome, aucun ne remplace
    // l'autre.
    warning: [
      guardAWarning,
      // #4608 (volet 3) — la formule suit needsCondense : mesuré au-dessus du
      // plafond (« 124 % … sous le seuil de condensation 46 Ko »), la clause
      // statique mentait dans les deux sens. Trois états réels : passe requise
      // (needsCondense), taille au-dessus mais fenêtre conservée déjà atteinte
      // (pas de passe requise), sous le seuil.
      fillWarnCrossed
        ? `[WARN #4527] dashboard à ${Math.round((estimatedSize / MAX_DASHBOARD_SIZE_BYTES) * 100)} % du plafond (${Math.round(estimatedSize / 1024)} Ko) — au-dessus du seuil d'avis ${Math.round(fillWarnThreshold / 1024)} Ko, ${needsCondense
          ? `au-dessus du seuil de condensation ${Math.round(PREEMPTIVE_CONDENSE_THRESHOLD_BYTES / 1024)} Ko — une passe est requise à cet append (issue dans condensationDeferred/condensationStalled)`
          : estimatedSize >= PREEMPTIVE_CONDENSE_THRESHOLD_BYTES
            ? `taille au-dessus du seuil de condensation ${Math.round(PREEMPTIVE_CONDENSE_THRESHOLD_BYTES / 1024)} Ko mais fenêtre conservée déjà atteinte — pas de passe requise`
            : `sous le seuil de condensation ${Math.round(PREEMPTIVE_CONDENSE_THRESHOLD_BYTES / 1024)} Ko`}.`
        : undefined,
      storeMissing ? "[B2 #4131] store G: absent à l'entrée — écriture tentée en mode PG-seul" : undefined,
      // #5295 (tranche 3) — avis de champs manquants sur un append ASK-USER.
      askUserMandateAdvisory,
      // #5515 — heure future dans le titre (avis non bloquant).
      futureTitleAdvisory,
      // #5016 (d) — [REPAIRED] sans portée lisible (avis non bloquant).
      repairedScopeAdvisory,
      // #5884 — PostgreSQL a refusé l'écriture (PG-primaire armé), le message
      // est gardé sur le Drive seulement : avis autonome, jamais un succès plat.
      pgRefusedWarning,
    ].filter((w): w is string => typeof w === 'string' && w.length > 0).join(' ') || undefined,
    // #5295 (tranche 3) — délibérément ABSENT (clé non présente), pas `undefined`.
    ...(askUserMandate ? { askUserMandate } : {}),
    // #4286 — le miroir différé est un état, pas une panne : l'appelant doit
    // savoir que le fichier suit derrière (il ne peut pas en déduire l'inverse
    // d'un simple succès).
    writeVerification: (writeVerify.forkSuspected || writeVerify.gdriveDegraded || writeVerify.gdriveDeferred || writeVerify.gdriveSkipped || writeVerify.pgWriteRefused) ? writeVerify : undefined,
    durationBreakdown: {
      totalMs,
      preemptiveCondenseMs,
      reactiveCondenseMs,
      writeMs,
      ...(Object.keys(writeStages).length > 0 ? { writeBreakdown: writeStages } : {})
    },
    message: `Message ajouté au dashboard '${key}'${splitSuffix}${condensed ? ` (auto-condensation: ${reportedArchivedCount} messages archivés, taille réduite)` : ''}${condensationDeferred ? ' — condensation différée (#4527): le message est persisté, la passe tourne détachée (son issue va au journal et au lastCondensedAt de la prochaine lecture)' : ''}${diagSuffix}${cloudSuffix}${stallSuffix}${crossPostSuffix}${pgRefusedMessage}${writeVerify.gdriveDegraded ?` — ⚠️ [GDRIVE DÉGRADÉ #4131] la moitié fichier a échoué (${writeVerify.gdriveDegraded}) ; le message est publié sur le miroir PG SEUL. Les sièges READ_PG=1 le lisent déjà ; le fichier suivra à la relecture/réparation.` : ''}${writeVerify.forkSuspected ? ` — 🚨 [FORK SUSPECTÉ #3482] ${writeVerify.forkDetail ?? ''}${writeVerify.forkPath ? ` (${writeVerify.forkPath})` : ''}. L'écriture a peut-être dévié vers un fork DriveFS : RELIRE le canonique avant tout retry — re-poster seulement si le message y est absent (intercom-protocol §append expiré).` : ''}${askUserMandateAdvisory ? ` — ${askUserMandateAdvisory}` : ''}${futureTitleAdvisory ? ` — ${futureTitleAdvisory}` : ''}${repairedScopeAdvisory ? ` — ${repairedScopeAdvisory}` : ''}`
  };
}

/**
 * read_overview: Vue concaténée des 3 niveaux de dashboard en un seul appel.
 * Retourne global + machine + workspace avec troncature.
 * (#808 Proposition 1)
 */
async function handleReadOverview(
  resolvedMachineId: string,
  resolvedWorkspace: string,
  args: DashboardArgs,
  requestEcho: DashboardRequestEcho
): Promise<DashboardResult> {
  // #3459: fail-closed — a missing store must not render as "0/3 dashboards".
  try {
    assertSharedStoreAccessible();
  } catch (err) {
    return {
      success: false,
      action: 'read_overview',
      key: `overview-${resolvedMachineId}-${resolvedWorkspace}`,
      type: 'overview',
      request: requestEcho,
      message: (err as Error).message
    };
  }

  // read_overview still uses a small limit since it combines 3 dashboards
  const intercomLimit = args.intercomLimit ?? 5;
  const STATUS_MAX_LENGTH = 2000;

  const dashboardTypes: Array<{ type: Dashboard['type']; label: string }> = [
    { type: 'global', label: 'Global' },
    { type: 'machine', label: 'Machine' },
    { type: 'workspace', label: 'Workspace' },
  ];

  const overview: Record<string, {
    key: string;
    status: string;
    intercom: { totalMessages: number; recentMessages: IntercomMessage[] };
    lastModified: string;
    lastModifiedBy: Author;
  } | null> = {};

  let foundCount = 0;

  for (const { type } of dashboardTypes) {
    const key = buildDashboardKey(type, resolvedMachineId, resolvedWorkspace);
    const dashboard = await readDashboardFile(key);

    if (dashboard) {
      foundCount++;
      const statusText = dashboard.status.markdown;
      overview[type] = {
        key,
        status: statusText.length > STATUS_MAX_LENGTH
          ? statusText.substring(0, STATUS_MAX_LENGTH) + `\n\n... (tronqué, ${statusText.length} chars total)`
          : statusText,
        intercom: {
          totalMessages: dashboard.intercom.messages.length,
          recentMessages: dashboard.intercom.messages.slice(-intercomLimit)
        },
        lastModified: dashboard.lastModified,
        lastModifiedBy: dashboard.lastModifiedBy
      };
    } else {
      overview[type] = null;
    }
  }

  const jsonResult: DashboardResult = {
    success: true,
    action: 'read_overview',
    key: `overview-${resolvedMachineId}-${resolvedWorkspace}`,
    type: 'overview',
    request: requestEcho,
    overview,
    message: `Vue d'ensemble: ${foundCount}/3 dashboards trouvés (machine: ${resolvedMachineId}, workspace: ${resolvedWorkspace})`
  };

  // #1832: markdown format (default) for read_overview
  if (args.format !== 'json') {
    const parts: string[] = [`# Dashboard Overview (${resolvedMachineId}/${resolvedWorkspace})\n`];
    for (const { type, label } of dashboardTypes) {
      const entry = overview[type];
      parts.push(`## ${label}${entry ? '' : ' — *non trouvé*'}\n`);
      if (entry) {
        parts.push(entry.status);
        if (entry.intercom.totalMessages > 0) {
          parts.push(`\n### Intercom (${entry.intercom.totalMessages} messages, ${entry.intercom.recentMessages.length} récents)\n`);
          for (const msg of entry.intercom.recentMessages) {
            parts.push(`- **[${msg.timestamp}]** ${msg.author.machineId}|${msg.author.workspace}: ${msg.content.split('\n')[0]}`);
          }
        }
      }
      parts.push('');
    }
    jsonResult.markdownContent = parts.join('\n');
  }

  return jsonResult;
}

/**
 * #3482-follow — a canonical dashboard key whose folder also holds DriveFS
 * conflict copies (`<key> (N).md`).
 *
 * WHY this exists: the fork guard of #3482 only fires AFTER a write has been
 * deviated (post-write verification), i.e. once the damage is done and a
 * message may be invisible to the canonical. `action:"list"` is the first call
 * an agent makes, and until now it reported the forks as ordinary dashboards —
 * a reader could not tell `workspace-CoursIA` from `workspace-CoursIA (2)`.
 *
 * Measured on po-2024 (2026-09-21): 5 forked keys on 72 dashboards, two of them
 * STILL receiving writes hours after the collision, and one family nested two
 * levels deep (` (1) (1)`).
 *
 * Detection is filesystem-only and cannot fail the listing: it is a signal for
 * the operator, and the remedy stays `roosync_dashboard merge` (the fork's own
 * content may or may not be entirely contained in the canonical — the merge
 * report is what tells them apart).
 */
export interface DashboardForkGroup {
  /** Canonical key the conflict copies belong to (all ` (N)` markers stripped). */
  canonical: string;
  /** False when only the copies exist — the canonical file itself is missing. */
  canonicalPresent: boolean;
  /** The conflict-copy keys, sorted. */
  forks: string[];
}

/** Group forked keys by the canonical key they shadow. Pure — no I/O. */
export function detectDashboardForks(keys: string[]): DashboardForkGroup[] {
  const present = new Set(keys);
  const byCanonical = new Map<string, string[]>();
  for (const key of keys) {
    if (!isGdriveConflictCopyFile(key)) continue;
    const canonical = canonicalKeyOfFork(key);
    const forks = byCanonical.get(canonical);
    if (forks) forks.push(key);
    else byCanonical.set(canonical, [key]);
  }
  return [...byCanonical.entries()]
    .map(([canonical, forks]) => ({
      canonical,
      canonicalPresent: present.has(canonical),
      forks: forks.sort(),
    }))
    .sort((a, b) => a.canonical.localeCompare(b.canonical));
}

// #4187 — garde de divergence de fraîcheur entre les deux surfaces d'une clé.
// L'incident claudish : un writer qui perd sa moitié PG (env emporté, #2767)
// continue d'écrire le fichier seul — le miroir PG fige les compteurs
// d'avant-panne et `list` (PG-first, ms#1432) sert alors des chiffres périmés
// de façon *cohérente*. Le seuil couvre la latence normale du dual-write
// (sub-seconde ; DriveFS mesuré jusqu'à ~68 s) avec un ordre de marge.
export const MIRROR_DIVERGENCE_THRESHOLD_MS = 10 * 60 * 1000;

export interface MirrorDivergence {
  diverged: boolean;
  direction?: 'file-newer' | 'pg-newer';
  gapMs?: number;
  /**
   * #4131 G-DASH : « miroir coupé volontairement ». Quand l'écriture fichier
   * par append est désactivée (kill-switch absent, défaut post-cutover), le
   * fichier devient un artefact AVAL de PG (export périodique de la
   * réconciliation) : un écart dans UN sens comme dans l'autre est le lag
   * attendu de l'export — append pas encore exporté (pg-newer) ou export
   * écrit après le dernier append (file-newer). #4187 surveille un dual-write
   * dont les deux moitiés écrivent indépendamment ; sa prémisse est fausse
   * miroir coupé, l'écart n'est PAS une divergence, mais l'état reste nommé
   * (pas un silence indistinguable d'un instrument mort).
   */
  expected?: 'mirror-off';
}

/**
 * #4187 — pure core, exportée pour tests : classe deux horodatages de
 * surfaces. Une seule surface présente, ou horodatage illisible → pas de
 * divergence mesurable (fail-open, jamais un faux positif d'alarme).
 */
export function classifyMirrorDivergence(
  pgLastModifiedIso: string | undefined,
  fileMtimeMs: number | undefined,
  thresholdMs: number = MIRROR_DIVERGENCE_THRESHOLD_MS,
  mirrorOff = false
): MirrorDivergence {
  if (!pgLastModifiedIso || fileMtimeMs === undefined) {
    return { diverged: false };
  }
  const pgMs = Date.parse(pgLastModifiedIso);
  if (Number.isNaN(pgMs)) return { diverged: false };
  const gapMs = fileMtimeMs - pgMs;
  if (Math.abs(gapMs) <= thresholdMs) return { diverged: false };
  const direction = gapMs > 0 ? 'file-newer' : 'pg-newer';
  if (mirrorOff) {
    return { diverged: false, direction, gapMs: Math.abs(gapMs), expected: 'mirror-off' };
  }
  return {
    diverged: true,
    direction,
    gapMs: Math.abs(gapMs),
  };
}

// ─── #4608 — organe de détection de station de condensation ───────────────────
//
// Mesuré 08/11 : des dashboards ACTIFS restent >100 % du cap pendant des jours
// sans qu'aucune passe n'atterrisse et sans aucun signal (po-2027 114 %,
// po-2025 108 %, web1 105 % ; zero alerte FALLBACK TRUNCATION sur global →
// les passes meurent avant leur issue, avec leur hôte #4527). L'organe rend
// la station VISIBLE : horloge durable (condense-health.ts, roosync_store_meta),
// un seul [WARN] par clé et par cooldown, posé SUR le dashboard concerné — la
// lane qui le lit voit la panne là où elle travaille.

/**
 * One list-side sighting of a key over the condensation threshold. Returns
 * summary annotations on the warn pass (visible in the list result), `{}` in
 * every other case. Never throws — the list must not fail on the organ.
 *
 * #4608 (fix racine, option b) — le sweep ARME la passe lui-même avant de
 * poster le [WARN] : les écrivains système (organe, listener, preflight,
 * crossPost) écrivent via withAppendLock sans passer par handleAppend, donc
 * le bloc CONDENSE-AFTER n'était jamais atteint sur ces dashboards et la
 * promesse « au prochain append » était structuellement fausse (mesuré
 * po-2024 : passe morte 18:32Z sans relance possible depuis ai-01 #4135).
 * Le [WARN] dit maintenant ce que le sweep a FAIT : passe lancée, ou passe
 * refusée et pourquoi.
 */
export async function condenseStallSighting(
  key: string,
  utilizationPct: number
): Promise<Record<string, unknown>> {
  try {
    const verdict = await noteOverThreshold(key, true);
    if (!verdict.warn) return {};
    const arm = await sweepArmCondensePass(key);
    await postCondensationStallWarn(key, utilizationPct, verdict.hoursOver, arm);
    return {
      condensationStalled: true,
      condensationStalledHours: verdict.hoursOver,
      ...(arm.armed
        ? {
            condensationStallSweepArmed: true,
            condensationStallSweepSeat: arm.seat,
          }
        : { condensationStallSweepRefused: arm.reason }),
    };
  } catch (err) {
    logger.debug('Condensation stall sighting failed (non-fatal)', {
      key,
      error: err instanceof Error ? err.message : String(err),
    });
    return {};
  }
}

/** Verdict de l'armement du sweep (#4608 option b) — jamais un throw. */
type SweepArmResult =
  | { armed: true; seat: string; deadPassRecovered: boolean }
  | { armed: false; reason: string; detail?: string; deadPassRecovered: boolean };

/**
 * #4608 (fix racine, option b) — l'organe de détection arme la passe
 * lui-même. Mêmes primitives que le bloc CONDENSE-AFTER de handleAppend
 * (passe détachée, verrou condense PG, marqueur durable, skip #2464) : la
 * cooldown 1/6 h de noteOverThreshold borne le tout — ce sweep ne peut pas
 * armer plus souvent que l'append ne le pouvait. Refus MOTIVÉ dans le
 * verdict : le [WARN] qui suit rapporte ce refus au lieu de promettre un
 * append qui ne viendra pas. Jamais un throw — une panne de l'armeur ne doit
 * pas faire perdre le [WARN].
 *
 * Second appelant (#5143) : handleUpdate, quand un `update` de statut porte le
 * total au-dessus du seuil. `holderOverride` nomme le siège appelant comme
 * l'append le fait de son `author` ; le sweep, lui, garde son siège `rsm`.
 */
async function sweepArmCondensePass(key: string, holderOverride?: CondenseLockInfo): Promise<SweepArmResult> {
  const machineId = process.env.ROOSYNC_MACHINE_ID || 'unknown';
  const holder: CondenseLockInfo = holderOverride ?? {
    machineId,
    workspace: 'rsm',
    pid: process.pid,
    acquiredAt: new Date().toISOString(),
  };
  let deadPassRecovered = false;
  try {
    // Passe morte d'un hôte précédent : même discipline que la relance du
    // CONDENSE-AFTER — la passe que CE sweep s'apprête à lancer EST la relance.
    const prevHealth = await readCondenseHealth(key);
    deadPassRecovered = isDeadPass(prevHealth);
    if (deadPassRecovered) {
      logger.warn('Dead detached condensation pass detected — sweep arming the relaunch (#4608)', {
        key,
        lastAttemptAt: prevHealth?.lastAttemptAt ?? null,
      });
      await markDeadPassRecovered(key);
    }

    // La condensation réécrit la MOITIÉ FICHIER : pas de fichier, rien à armer
    // (jumelle de casse, vestige PG, clé disparue entre la liste et le sweep).
    const target = await readDashboardFile(key);
    if (!target) return { armed: false, reason: 'no-file', deadPassRecovered };

    // Même gate que le CONDENSE-AFTER : la liste a vu la clé au-dessus du seuil,
    // mais l'état a pu changer depuis (condensation concurrente atterrie).
    const estimatedSize = estimateDashboardSize(target);
    const effectiveKeep = computeKeepCount(target.intercom.messages);
    // Même frontière que le CONDENSE-AFTER : une passe ne démarre jamais avec un
    // `toArchive` vide (#5965, revue ai-01 du 30/12).
    const { boundary: archiveBoundary } = archiveBoundaryOf(
      target.intercom.messages,
      effectiveKeep,
      Buffer.byteLength(target.status?.markdown || '', 'utf8')
    );
    const needsCondense = estimatedSize >= PREEMPTIVE_CONDENSE_THRESHOLD_BYTES
      && target.intercom.messages.length > effectiveKeep
      && archiveBoundary > 0;
    if (!needsCondense) {
      // Miroir de la ternaire fill notice (#4527, review po-204) : « plus rien
      // à condenser » couvre deux états distincts. Une taille au-dessus du seuil
      // avec fenêtre conservée déjà pleine n'est PAS « repassée sous le seuil » —
      // le WARN ne doit pas contredire sa propre ligne « au-dessus du seuil
      // depuis ~N h » ; seule une réduction du statut peut aider cette clé.
      if (estimatedSize >= PREEMPTIVE_CONDENSE_THRESHOLD_BYTES) {
        return { armed: false, reason: 'window-full', deadPassRecovered };
      }
      return { armed: false, reason: 'under-threshold', deadPassRecovered };
    }

    // #2464 — même skip par empreinte que l'append (formule partagée
    // condensePayloadHashOf) : la passe ne re-condense pas un contenu inchangé
    // depuis la dernière passe de CE process.
    const payloadHash = condensePayloadHashOf(target, effectiveKeep);
    if (lastCondenseHash.get(key) === payloadHash) {
      return { armed: false, reason: 'unchanged-hash', deadPassRecovered };
    }

    // #2818 — verrou inter-processus : une seule passe à la fois par clé. Le
    // détenteur est nommé dans le refus (fresh = concurrente saine, près du
    // TTL = horizon de vol).
    const gotLock = await tryAcquireCondenseLock(key, holder);
    if (!gotLock) {
      const lockInfo = await readCondenseLockHolderInfo(key);
      return {
        armed: false,
        reason: 'lock-held',
        detail: lockInfo
          ? `${lockInfo.holder} depuis ${Math.round(lockInfo.ageMs / 60_000)} min`
          : undefined,
        deadPassRecovered,
      };
    }

    // Détaché UNIQUEMENT : le list ne doit pas bloquer ~2 min sur une passe
    // inline (CONDENSE_DETACHED=0 est le siège healthcheck #4639 — l'append
    // reste son chemin d'armement ; le verrou pris ci-dessus est rendu).
    if (!isDetachedCondenseEnabled()) {
      await releaseCondenseLock(key, holder);
      return { armed: false, reason: 'detached-disabled', deadPassRecovered };
    }

    // Marqueur durable AVANT le lancement (#4608) : si cet hôte meurt avec la
    // passe, le prochain balayage verra `attempting` périmé et saura que la
    // relance est à lui. La passe relâche le verrou dans son `finally`.
    // #5403 — un throw du marqueur avant le lancement laissait le verrou pris
    // ici (et sa balise) sans libérateur : on relâche avant de remonter au
    // catch qui rend `reason: 'error'`.
    try {
      await markCondenseAttempt(key, condenseSeat(holder));
      startDetachedCondense(key, target, effectiveKeep, payloadHash, holder);
    } catch (attemptErr) {
      await releaseCondenseLock(key, holder);
      throw attemptErr;
    }
    logger.info('Sweep armed the detached condensation pass (#4608)', {
      key,
      estimatedSize: `${Math.round(estimatedSize / 1024)}KB`,
      messageCount: target.intercom.messages.length,
      seat: condenseSeat(holder),
      deadPassRecovered,
    });
    return { armed: true, seat: condenseSeat(holder), deadPassRecovered };
  } catch (err) {
    return {
      armed: false,
      reason: 'error',
      detail: err instanceof Error ? err.message : String(err),
      deadPassRecovered,
    };
  }
}

/** Phrasé humain du refus d'armement (#4608) — le [WARN] nomme la cause. */
function sweepArmRefusalText(arm: Extract<SweepArmResult, { armed: false }>): string {
  switch (arm.reason) {
    case 'no-file':
      return `clé sans fichier vivant (jumelle de casse ou vestige PG)`;
    case 'under-threshold':
      return `repassée sous le seuil de condensation depuis la liste`;
    case 'window-full':
      return `toujours au-dessus du seuil mais fenêtre conservée déjà pleine — la condensation ne peut pas l'aider, seule une réduction du statut le peut`;
    case 'unchanged-hash':
      return `contenu inchangé depuis la dernière passe de ce process (#2464)`;
    case 'lock-held':
      return `verrou condense détenu${arm.detail ? ` par ${arm.detail}` : ''} — une passe est en vol ou son verrou n'a pas expiré`;
    case 'detached-disabled':
      return `CONDENSE_DETACHED=0 sur ce siège — passe détachée désactivée, l'append reste le chemin d'armement (#4639)`;
    default:
      return `erreur d'armement${arm.detail ? ` (${arm.detail})` : ''}`;
  }
}

/**
 * Post the stall [WARN] ON the stalled dashboard (system-authored, same
 * family as the truncation fleet alert). Best-effort and lock-disciplined:
 * `withAppendLock` on the target key, read-modify-write, never throws.
 * #4608 option b — le message dit ce que le sweep a fait (passe lancée /
 * refusée et pourquoi), jamais « au prochain append » : les écrivains
 * système ne passent pas par handleAppend, la promesse était fausse.
 */
async function postCondensationStallWarn(
  key: string,
  utilizationPct: number,
  hoursOver: number,
  arm: SweepArmResult
): Promise<void> {
  const machineId = process.env.ROOSYNC_MACHINE_ID || 'unknown';
  const alertAuthor: Author = { machineId, workspace: 'rsm' };
  const holder: CondenseLockInfo = {
    machineId,
    workspace: 'rsm',
    pid: process.pid,
    acquiredAt: new Date().toISOString(),
  };
  const isoNow = new Date().toISOString();
  const cooldownH = Math.round(condenseStallWarnCooldownMs() / 3_600_000);
  const armLine = arm.armed
    ? `Ce sweep a lancé la passe lui-même : détachée, siège ${arm.seat}`
      + `${arm.deadPassRecovered ? ` (relance d'une passe morte d'un hôte précédent)` : ''}`
      + ` — plus besoin d'attendre un append.`
    : `Passe NON lancée par ce sweep : ${sweepArmRefusalText(arm)}.`;
  const message: IntercomMessage = {
    id: generateMessageId(machineId, 'rsm'),
    timestamp: isoNow,
    author: alertAuthor,
    tags: ['WARN'],
    content: `**[WARN] CONDENSATION EN STATION** — ${key}\n\n`
      + `${key} est resté au-dessus du seuil de condensation (92 %) pendant ~${hoursOver} h `
      + `(actuellement ${Math.round(utilizationPct)} %) sans qu'aucune passe n'atterrisse (#4608).\n`
      + `${armLine}\n`
      + `(organe de détection #4608 ; max 1/${cooldownH} h par dashboard)`,
  };
  logger.warn('Dashboard stalled over condensation threshold — WARN posted (#4608)', {
    key,
    utilizationPct: Math.round(utilizationPct),
    hoursOver,
    sweepArmed: arm.armed,
    sweepRefusal: arm.armed ? undefined : arm.reason,
  });
  try {
    await withAppendLock(key, holder, async () => {
      // #4608 — withKeyLock en PLUS du verrou append : le RMW et le merge de
      // la passe armée par ce sweep vivent dans le même process ; sans lui,
      // lecture du WARN avant le merge + écriture après resurrecterait les
      // messages archivés (même discipline que appendDashboardIncremental).
      await withKeyLock(key, async () => {
        const target = await readDashboardFile(key);
        if (!target) return; // clé disparue entre la liste et le post : rien à faire
        const updated: Dashboard = {
          ...target,
          lastModified: isoNow,
          lastModifiedBy: alertAuthor,
          intercom: {
            messages: [...target.intercom.messages, message],
            totalMessages: target.intercom.totalMessages + 1,
            lastCondensedAt: target.intercom.lastCondensedAt,
          },
        };
        await writeDashboardFile(key, updated);
      });
    });
  } catch (err) {
    logger.warn('Condensation stall WARN post failed (non-fatal)', {
      key,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// ─── #4608 — contrôle d'atterrissage (landing control, mesuré 09/11) ──────────
//
// `condense_state` disait `ok` pour `global` à 07:38:10Z pendant que le
// fichier G: portait encore un `lastCondensedAt` de 00:52:45Z — et
// `workspace-CoursIA` suivait normalement dans la même fenêtre. Le verdict
// `ok` de la passe ne garantit donc pas que la moitié fichier a reçu
// l'écriture. Ce contrôle compare, au `list`, le verdict durable au mtime
// fichier (déjà sous la main côté PG) et poste UN [WARN] attribué (lastSeat)
// quand l'écart dépasse la grâce.

/**
 * One list-side landing sighting for a key whose file mtime is known.
 * Returns a summary annotation on the miss, `{}` in every other case.
 * Never throws — the list must not fail on the organ.
 */
async function condenseLandingSighting(
  key: string,
  fileMtimeMs: number | undefined,
  mirrorOff: boolean
): Promise<Record<string, unknown>> {
  try {
    const verdict = await noteLandingSighting(key, { fileMtimeMs, mirrorOff });
    if (!verdict.warn) return {};
    await postCondensationLandingWarn(key, verdict);
    return { condensationLandingMissed: true };
  } catch (err) {
    logger.debug('Condensation landing sighting failed (non-fatal)', {
      key,
      error: err instanceof Error ? err.message : String(err),
    });
    return {};
  }
}

/**
 * Post the landing-miss [WARN] ON the affected dashboard (system-authored,
 * same family as the stall WARN). The read-modify-write starts from the PG
 * view, so the WARN write itself re-exports the condensed state to the file
 * half — the alert doubles as the first mirror repair.
 */
async function postCondensationLandingWarn(
  key: string,
  verdict: LandingSightingVerdict
): Promise<void> {
  const machineId = process.env.ROOSYNC_MACHINE_ID || 'unknown';
  const alertAuthor: Author = { machineId, workspace: 'rsm' };
  const holder: CondenseLockInfo = {
    machineId,
    workspace: 'rsm',
    pid: process.pid,
    acquiredAt: new Date().toISOString(),
  };
  const isoNow = new Date().toISOString();
  const cooldownH = Math.round(condenseStallWarnCooldownMs() / 3_600_000);
  const message: IntercomMessage = {
    id: generateMessageId(machineId, 'rsm'),
    timestamp: isoNow,
    author: alertAuthor,
    tags: ['WARN'],
    content: `**[WARN] CONDENSATION SANS ATTERRISSAGE FICHIER** — ${key}\n\n`
      + `Une passe de condensation a été enregistrée \`${verdict.passAt}\` par `
      + `\`${verdict.seat ?? 'siège inconnu (ligne antérieure à lastSeat)'}\`, mais la moitié fichier `
      + `n'a pas été écrite depuis ~${verdict.lagMinutes} min (constaté depuis ${machineId}) : `
      + `le rétrécissement n'est garanti que côté PG (#4608, contrôle d'atterrissage).\n`
      + `Les sièges READ_PG servent déjà l'état frais ; ce message ré-exporte l'état condensé vers le fichier. `
      + `Si l'écart revient au cooldown suivant, suspecter l'absorption DriveFS du siège écrivain nommé ci-dessus.\n`
      + `(organe de détection #4608 ; max 1/${cooldownH} h par dashboard)`,
  };
  logger.warn('Condensation verdict ok but the file half never landed — WARN posted (#4608)', {
    key,
    ...verdict,
  });
  try {
    await withAppendLock(key, holder, async () => {
      const target = await readDashboardFile(key);
      if (!target) return; // clé disparue entre la liste et le post : rien à faire
      const updated: Dashboard = {
        ...target,
        lastModified: isoNow,
        lastModifiedBy: alertAuthor,
        intercom: {
          messages: [...target.intercom.messages, message],
          totalMessages: target.intercom.totalMessages + 1,
          lastCondensedAt: target.intercom.lastCondensedAt,
        },
      };
      await writeDashboardFile(key, updated);
    });
  } catch (err) {
    logger.warn('Condensation landing WARN post failed (non-fatal)', {
      key,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * #5960 — the vitals of one PG dashboard a list summary needs. The batched
 * facts read and the per-key read fallback both reduce to this shape, so the
 * enrichment rules below exist once.
 */
interface PgListVitals {
  key: string;
  type: string;
  lastModified: string;
  lastModifiedBy: Author;
  messageCount: number;
  sizes: DashboardSizes;
}

/**
 * #5960 — per-key enrichment of one PG list entry: GDrive mirror freshness
 * (fs.stat alone, no content re-read), #4187 divergence, the #4608 stall and
 * landing organs, and the summary row itself. The PG dashboard read is NOT
 * here: it is batched once for the whole list (listRooSyncDashboardFactsFromPg).
 */
async function pgListSummary(
  v: PgListVitals,
  mirrorOff: boolean
): Promise<{ summary: DashboardSummary; expectedLag: boolean }> {
  // #4187 — fraîcheur fichier ↔ miroir PG (fs.stat seul, pas de
  // re-lecture de contenu) : une entrée divergente porte des compteurs
  // suspects, l'alarme ne mélange plus les deux surfaces en silence.
  let fileMtimeMs: number | undefined;
  try {
    fileMtimeMs = (await fs.stat(getDashboardPath(v.key))).mtimeMs;
  } catch {
    // clé PG-sans-fichier : légitime (dashboard né dégradé, G-B) —
    // une seule surface, pas une divergence.
  }
  const div = classifyMirrorDivergence(
    v.lastModified,
    fileMtimeMs,
    MIRROR_DIVERGENCE_THRESHOLD_MS,
    mirrorOff
  );
  const summary: DashboardSummary = {
    key: v.key,
    type: v.type,
    lastModified: v.lastModified,
    lastModifiedBy: v.lastModifiedBy,
    messageCount: v.messageCount,
    statusLength: v.sizes.statusLength,
    intercomLength: v.sizes.intercomLength,
    totalLength: v.sizes.totalLength,
    utilizationPct: v.sizes.utilizationPct,
    // #4608 — organe de détection : au-dessus du seuil de condensation
    // (92 % = PREEMPTIVE_CONDENSE_THRESHOLD_BYTES / MAX), l'horloge de
    // station est durable et le [WARN] part une seule fois par clé et
    // par cooldown. Les clés repassées sous le seuil sont désarmées par
    // markCondenseOutcome (le chemin normal qui les fait descendre).
    ...(v.sizes.utilizationPct > 92
      ? await condenseStallSighting(v.key, v.sizes.utilizationPct)
      : {}),
    // #4608 — contrôle d'atterrissage : le verdict `ok`/`truncated` de
    // la dernière passe est comparé au mtime fichier (déjà sous la
    // main) ; un fichier intact depuis avant la passe au-delà de la
    // grâce = l'écriture n'a atterri que côté PG → un seul [WARN]
    // attribué (lastSeat) par cooldown. Zéro lecture PG tant que le
    // fichier est frais ; miroir coupé = pas d'opinion.
    ...(await condenseLandingSighting(v.key, fileMtimeMs, mirrorOff)),
    ...(div.diverged ? {
      mirrorDiverged: true,
      // Review ms#1440 : dans cette branche PG, les compteurs servis
      // viennent TOUJOURS de PG — en file-newer PG est la moitié en
      // retard (compteurs périmés), en pg-newer PG est la moitié
      // fraîche (compteurs bons, c'est le fichier qui traîne — ou un
      // skew d'horloge entre hôtes). L'attribution doit nommer la
      // surface SERVIE, pas celle qui bouge.
      mirrorDivergedDetail:
        div.direction === 'file-newer'
          ? `fichier GDrive plus frais de ${Math.round((div.gapMs ?? 0) / 60000)} min — les compteurs servis viennent de la surface PG, périmée (#4187)`
          : `miroir PG plus frais de ${Math.round((div.gapMs ?? 0) / 60000)} min — les compteurs servis viennent de PG (surface fraîche) ; la moitié fichier est en retard (skew d'horloge entre hôtes possible) (#4187)`,
    } : {}),
  };
  return { summary, expectedLag: div.expected === 'mirror-off' };
}

async function handleList(requestEcho: DashboardRequestEcho): Promise<DashboardResult> {
  // #3459: fail-closed. A missing store must never be reported as "0 dashboards".
  try {
    assertSharedStoreAccessible();
  } catch (err) {
    return {
      success: false,
      action: 'list',
      key: '',
      type: '',
      request: requestEcho,
      dashboards: [],
      message: (err as Error).message
    };
  }

  // #1410 item 4: auto-cleanup stale worktree dashboards before listing
  const cleanedUp = await cleanupStaleWorktreeDashboards();

  // #4131 G-B lot 2 (B4): when the dashboard read gate is on, the LIST itself
  // comes from PG — dashboards whose only home is PG (written while GDrive was
  // degraded, fork keys archived on disk) must stay visible, and the summaries
  // must reflect the PG journal rather than a stale mirror. Null = PG has no
  // story (gate off, failure, 3s hang) → fall through to the GDrive readdir
  // below. Same under-show protection shape as the per-key read (l.1484).
  const pgListKeys = await listRooSyncDashboardKeysFromPg();
  // #1432 review — une vue PG incomplète ne se sert JAMAIS comme liste : la
  // note de repli remonte dans le message du chemin GDrive ci-dessous.
  let pgRepliNote = '';
  if (pgListKeys !== null) {
    const retiredKeys = await listRetiredDashboardKeys();
    // #4131 G-DASH (suite ms#1664) — miroir fichier coupé : la fraîcheur
    // fichier ne peut plus être comparée à PG comme un dual-write (le fichier
    // est un artefact d'export aval) ; classifyMirrorDivergence porte l'état.
    const mirrorOff = !isDashboardAppendMirrorEnabled();
    const summaries: DashboardSummary[] = [];
    let liveKeys = 0;
    let expectedLagKeys = 0;
    // #5960 — ONE aggregate PG query for every dashboard instead of one
    // two-query readDashboardFromPg per key (95 keys = 190 sequential round
    // trips: 10-12 s measured on po-2026 on 29/12, 97-135 s during the
    // post-restart PG slowdown). null = batch unavailable (gate off, failure,
    // timeout) → the historical per-key loop below, unchanged.
    const facts = await listRooSyncDashboardFactsFromPg();
    const factsByKey = facts !== null ? new Map(facts.map(f => [f.key, f])) : null;
    for (const key of pgListKeys) {
      if (retiredKeys.has(key)) continue;
      liveKeys++;
      try {
        let vitals: PgListVitals | null = null;
        if (factsByKey) {
          const fact = factsByKey.get(key);
          if (fact) {
            vitals = {
              key: fact.key,
              type: fact.type,
              lastModified: fact.statusJson.lastModified,
              lastModifiedBy: fact.statusJson.lastModifiedBy,
              messageCount: fact.messageCount,
              sizes: sizesFromLengths(fact.statusChars, fact.intercomChars + fact.messageCount * 110),
            };
          }
        } else {
          const dashboard = await readDashboardFromPg(key);
          if (dashboard) {
            vitals = {
              key: dashboard.key,
              type: dashboard.type,
              lastModified: dashboard.lastModified,
              lastModifiedBy: dashboard.lastModifiedBy,
              messageCount: dashboard.intercom.messages.length,
              sizes: buildSizes(dashboard),
            };
          }
        }
        if (vitals) {
          const { summary, expectedLag } = await pgListSummary(vitals, mirrorOff);
          if (expectedLag) expectedLagKeys++;
          summaries.push(summary);
        }
      } catch {
        // Skip rows that fail to map — same tolerance as malformed files
      }
    }

    // #1432 review (bloquant 1) — under-show silencieux : des clés vivantes
    // listées mais illisibles (lecture null/throw) rendaient « N dashboard(s)
    // trouvé(s) [source: PG] » avec N < réalité, jusqu'à « 0 » en success — la
    // forme #3459 exacte que le commentaire d'en-tête prétendait interdire, et
    // la divergence #4187 renée sur les hôtes gate-ON. La vue PG n'est servie
    // que COMPLÈTE (un résumé par clé vivante) ; incomplète → repli sur le
    // readdir GDrive ci-dessous (remède préféré de la review), manque déclaré
    // dans le message du repli. Cas « toutes retirées » : liveKeys = 0 = vue
    // complète à zéro, réponse vraie, pas un under-show.
    if (summaries.length === liveKeys) {
      summaries.sort((a, b) => b.lastModified.localeCompare(a.lastModified));
      const cleanupNote = cleanedUp > 0 ? ` (${cleanedUp} worktree(s) expiré(s) archivé(s))` : '';

      // #3482-follow — same fork enumeration as the GDrive path below, driven by
      // the PG keys (detectDashboardForks only needs the key list).
      let forks: DashboardForkGroup[] = [];
      try {
        forks = detectDashboardForks(pgListKeys.filter(k => !retiredKeys.has(k)));
        for (const group of forks) {
          logger.warn('[DASHBOARD-FORK] clé(s) forkée(s) détectée(s) (#3482) — writers potentiellement divergents', {
            canonical: group.canonical,
            forks: group.forks,
            canonicalPresent: group.canonicalPresent
          });
        }
      } catch (err) {
        logger.debug('Détection de forks impossible (non bloquant)', {
          error: err instanceof Error ? err.message : String(err)
        });
      }
      const forkNote = forks.length > 0
        ? ` — 🚨 ${forks.length} famille(s) forkée(s) [FORK #3482]: ${forks
            .map(g => `${g.canonical}${g.canonicalPresent ? '' : ' (canonique ABSENT)'} ← ${g.forks.join(', ')}`)
            .join(' | ')}. Le même dashboard est lisible sous plusieurs clés : RELIRE le canonique avant d'agir sur un fork, et remède = roosync_dashboard merge (le rapport de merge dit si le contenu du fork est déjà contenu dans le canonique).`
        : '';

      // #4187 — les entrées divergentes sont nommées dans le message : les
      // compteurs (utilizationPct, intercomLength) de ces clés viennent d'une
      // surface périmée, l'alarme qui s'y appuie ne doit pas crier sans dire
      // qu'elle crie sur du mort (demande 2 de l'issue).
      const divergedEntries = summaries.filter(s => s.mirrorDiverged);
      const divergedNote = divergedEntries.length > 0
        ? ` — ⚠️ ${divergedEntries.length} entrée(s) mirrorDiverged (#4187): ${divergedEntries.map(s => s.key).join(', ')} — fichier GDrive et miroir PG divergent, compteurs de ces clés suspects (relier par read avant d'agir)`
        : '';
      // #4131 G-DASH — le silence doit être lisible : quand #4187 est suspendu
      // par l'état « miroir coupé », les écarts comptés sont nommés, sinon la
      // disparition de l'alarme post-cutover est indistinguable d'un
      // instrument mort (même exigence que la sonde deny-fallback #4340).
      const expectedLagNote = expectedLagKeys > 0
        ? ` — ℹ️ ${expectedLagKeys} clé(s) en écart d'export ATTENDU (miroir fichier coupé, ${DASHBOARD_APPEND_MIRROR_ENV} non défini — contrôle #4187 suspendu)`
        : '';
      // #4608 — les atterrissages manqués sont nommés dans le message : le
      // témoin doit être lisible dans le résumé, pas seulement sur le
      // dashboard concerné (même exigence que #4187 pour les divergences).
      const landingMissEntries = summaries.filter(s => s.condensationLandingMissed);
      const landingMissNote = landingMissEntries.length > 0
        ? ` — ⚠️ ${landingMissEntries.length} clé(s) condensationLandingMissed (#4608): ${landingMissEntries.map(s => s.key).join(', ')} — passe ok enregistrée mais moitié fichier non écrite (WARN attribué posté sur la clé)`
        : '';

      return {
        success: true,
        action: 'list',
        key: '',
        type: '',
        request: requestEcho,
        dashboards: summaries,
        ...(forks.length > 0 ? { forks } : {}),
        message: `${summaries.length} dashboard(s) trouvé(s) [source: PG]${cleanupNote}${forkNote}${divergedNote}${expectedLagNote}${landingMissNote}`
      };
    }

    logger.warn('[DASHBOARD-LIST] vue PG incomplète — repli GDrive (#1432 review)', {
      lues: summaries.length,
      attendues: liveKeys,
    });
    pgRepliNote = ` — ⚠️ vue PG incomplète (${summaries.length}/${liveKeys} lisibles depuis PG), repli GDrive`;
  }

  const dir = getDashboardsDir();
  try {
    ensureStoreSubdir(getSharedStatePath(), 'dashboards');
    const files = await fs.readdir(dir);
    const mdFiles = files.filter(f => f.endsWith('.md') && !f.endsWith('.tmp'));
    // #3782 — les clés retirées (marque active, posée par un merge) n'existent
    // pas pour un lecteur : ni dans les résumés, ni dans les familles de forks.
    // Le FICHIER reste (deleteSource gouverne le fichier, la marque gouverne la
    // visibilité) — un opérateur qui lève la marque rend la clé listable à nouveau.
    const retiredKeys = await listRetiredDashboardKeys();
    const summaries: DashboardSummary[] = [];
    // #4439 — 7e facette (mesure web1 01/11) : `list` et `read` doivent voir la
    // MÊME chose. Une clé retirée dont le fichier porte du trafic postérieur à sa
    // marque est ressuscitée ; la masquer rend la famille indécouvrable sur un
    // siège dont la moitié fichier ne connaît que la jumelle (mesuré : ni le
    // canonique ni la jumelle n'étaient listés, alors que `read` servait la
    // jumelle) — et un agent qui en conclut « absent » fabrique ensuite un
    // canonique VIDE via createIfNotExists, c'est-à-dire le dommage que #4439
    // documente. Une jumelle morte reste invisible : la marque tient.
    const resurrectedKeys = new Set<string>();

    for (const file of mdFiles) {
      const key = file.replace(/\.md$/, '');
      try {
        let dashboard: Dashboard | null;
        if (retiredKeys.has(key)) {
          dashboard = await readResurrectedRetiredTwin(key);
          if (!dashboard) continue;
          resurrectedKeys.add(key);
        } else {
          dashboard = await readDashboardFile(key);
        }
        if (dashboard) {
          const sizes = buildSizes(dashboard);
          summaries.push({
            key: dashboard.key,
            type: dashboard.type,
            lastModified: dashboard.lastModified,
            lastModifiedBy: dashboard.lastModifiedBy,
            messageCount: dashboard.intercom.messages.length,
            statusLength: sizes.statusLength,
            intercomLength: sizes.intercomLength,
            totalLength: sizes.totalLength,
            utilizationPct: sizes.utilizationPct
          });
        }
      } catch {
        // Skip malformed dashboards
      }
    }

    summaries.sort((a, b) => b.lastModified.localeCompare(a.lastModified));
    const cleanupNote = cleanedUp > 0 ? ` (${cleanedUp} worktree(s) expiré(s) archivé(s))` : '';

    // #3482-follow — enumerate conflict copies so a reader can tell a fork from
    // its canonical. Purely informational: never touches the store, never fails
    // the listing (a detector that can break `list` would be a regression).
    let forks: DashboardForkGroup[] = [];
    try {
      forks = detectDashboardForks(
        // #4439 7e facette — les ressuscitées comptent : c'est la famille que
        // l'opérateur doit voir pour la réparer (son canonique reste ABSENT).
        mdFiles.map(f => f.replace(/\.md$/, ''))
          .filter(k => !retiredKeys.has(k) || resurrectedKeys.has(k))
      );
      for (const group of forks) {
        logger.warn('[DASHBOARD-FORK] clé(s) forkée(s) détectée(s) (#3482) — writers potentiellement divergents', {
          canonical: group.canonical,
          forks: group.forks,
          canonicalPresent: group.canonicalPresent
        });
      }
    } catch (err) {
      logger.debug('Détection de forks impossible (non bloquant)', {
        error: err instanceof Error ? err.message : String(err)
      });
    }
    const forkNote = forks.length > 0
      ? ` — 🚨 ${forks.length} famille(s) forkée(s) [FORK #3482]: ${forks
          .map(g => `${g.canonical}${g.canonicalPresent ? '' : ' (canonique ABSENT)'} ← ${g.forks.join(', ')}`)
          .join(' | ')}. Le même dashboard est lisible sous plusieurs clés : RELIRE le canonique avant d'agir sur un fork, et remède = roosync_dashboard merge (le rapport de merge dit si le contenu du fork est déjà contenu dans le canonique).`
      : '';

    return {
      success: true,
      action: 'list',
      key: '',
      type: '',
      request: requestEcho,
      dashboards: summaries,
      ...(forks.length > 0 ? { forks } : {}),
      message: `${summaries.length} dashboard(s) trouvé(s)${cleanupNote}${forkNote}${pgRepliNote}`
    };
  } catch (error) {
    return {
      success: true,
      action: 'list',
      key: '',
      type: '',
      request: requestEcho,
      dashboards: [],
      message: `Répertoire dashboards vide ou inexistant${pgRepliNote}`
    };
  }
}

/**
 * Safety threshold: dashboards modified within this period cannot be deleted.
 * Protection against accidental mass-deletion by agents (incident 2026-04-05 #1128).
 */
const DASHBOARD_PROTECTION_DAYS = 7;

// #1410 item 4: Worktree dashboard cleanup thresholds
const WORKTREE_DASHBOARD_PATTERN = /^workspace-wt-/;
const WORKTREE_CLEANUP_MAX_STATUS_LENGTH = 100;

/**
 * #1410 item 4: Clean up stale worktree dashboards.
 *
 * When agents run in worktrees (.claude/worktrees/wt-*), the worktree detection
 * (#1364) resolves the parent workspace. But before that fix, or if detection fails,
 * orphan dashboard files like `workspace-wt-worker-*` accumulate. This function
 * archives dashboards matching the worktree pattern that are both:
 *   - Older than DASHBOARD_PROTECTION_DAYS (7 days)
 *   - Have a status section shorter than WORKTREE_CLEANUP_MAX_STATUS_LENGTH chars
 *
 * Called during `list` action so stale entries don't pollute the dashboard list.
 * Archives (not deletes) for safety.
 */
async function cleanupStaleWorktreeDashboards(): Promise<number> {
  const dir = getDashboardsDir();
  try {
    const files = await fs.readdir(dir);
    const wtFiles = files.filter(f =>
      f.endsWith('.md') && WORKTREE_DASHBOARD_PATTERN.test(f.replace(/\.md$/, ''))
    );

    if (wtFiles.length === 0) return 0;

    let archived = 0;
    const now = Date.now();

    for (const file of wtFiles) {
      const key = file.replace(/\.md$/, '');
      try {
        const dashboard = await readDashboardFile(key);
        if (!dashboard) continue;

        const ageMs = now - new Date(dashboard.lastModified).getTime();
        const ageDays = ageMs / (1000 * 60 * 60 * 24);
        const sizes = buildSizes(dashboard);

        if (ageDays >= DASHBOARD_PROTECTION_DAYS && sizes.statusLength < WORKTREE_CLEANUP_MAX_STATUS_LENGTH) {
          const archiveDir = getArchiveDir();
          ensureStoreSubdir(getSharedStatePath(), 'dashboards', 'archive');
          const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
          const archivePath = path.join(archiveDir, `${key}-wt-cleanup-${timestamp}.md`);
          const originalPath = path.join(dir, file);
          const content = await fs.readFile(originalPath, 'utf8');
          // #3584 (rétention) — copie hors writeDashboardFile : masquer (cf. pre-delete).
          // #4643 : atomique (temp+rename) — jamais de coque de 0 octet.
          await writeArchiveAtomically(archivePath, maskSecretText(content));
          await fs.unlink(originalPath);
          archived++;
          logger.info('Archived stale worktree dashboard', {
            key, ageDays: ageDays.toFixed(1), statusLength: sizes.statusLength
          });
        }
      } catch (e) {
        logger.warn('Failed to process worktree dashboard for cleanup', {
          key, error: e instanceof Error ? e.message : String(e)
        });
      }
    }
    return archived;
  } catch {
    return 0;
  }
}

/**
 * #3537 §6.2 — gardes PURES du merge (validation d'entrée, store joignable,
 * asymétrie PG). Exécutées par le dispatcher AVANT toute acquisition de verrou
 * append : une clé brute traversante ne doit jamais atteindre un path.join
 * (fichier de verrou écrit hors store), et un refus métier ne doit pas se
 * laisser masquer par un refus de verrou sur un répertoire absent.
 *
 * @returns le résultat REFUSÉ, ou null si les gardes passent.
 */
function mergeGuardRefusal(
  sourceKey: string,
  key: string,
  args: DashboardArgs
): DashboardResult | null {
  const base: Pick<DashboardResult, 'action' | 'key' | 'type'> = {
    action: 'merge',
    key,
    type: args.type ?? ''
  };
  if (!sourceKey) {
    return {
      ...base,
      success: false,
      message: "⛔ REFUSÉ: sourceKey est requis pour action=merge — clé brute telle que listée par action=list (ex. 'machine-myia-po-2025 (1)')."
    };
  }
  if (sourceKey === key) {
    return {
      ...base,
      success: false,
      message: `⛔ REFUSÉ: la source '${sourceKey}' EST la clé cible — rien à fusionner.`
    };
  }
  // Revue #1134 — assainissement : sourceKey est la SEULE entrée de chemin
  // brut de cet outil (toutes les autres actions dérivent leur clé d'entrées
  // contraintes). Refuser séparateurs, '..' et ':' avant TOUT path.join — un
  // traversal ne doit ni verrouiller, ni lire, ni archiver, ni unlink hors du
  // store. (':' est de toute façon illégal dans un nom de fichier de la flotte
  // Windows.)
  if (/[\\/:]/.test(sourceKey) || sourceKey.includes('..')) {
    return {
      ...base,
      success: false,
      message: `⛔ REFUSÉ: sourceKey '${sourceKey}' contient des caractères de chemin (séparateur, '..' ou ':') — une clé est un nom plat tel que listé par action=list, jamais un chemin.`
    };
  }
  // #3459: fail-closed — ne pas réparer des clés dans un store injoignable.
  try {
    assertSharedStoreAccessible();
  } catch (err) {
    return { ...base, success: false, message: (err as Error).message };
  }
  // Revue #1134 — garde anti-écrasement-à-l'aveugle : un hôte qui DUAL-ÉCRIT
  // PG sans le LIRE (porte UNIFIED_STORE_DASHBOARD_READ_PG fermée) ferait une
  // union qui ne voit que les fichiers, puis dualWriteDashboardSync
  // remplacerait le journal PG de la cible — anéantissant tout message vivant
  // uniquement en PG, sans archive. Conditions lues sur l'env (miroir exact du
  // writer-factory, sans l'instantier) : refuser l'asymétrie écrit-sans-lire ;
  // un monde sans PG du tout reste légitime (rien à écraser).
  // #4131 + review ms#1540 — la porte de lecture n'est plus « =1 » mais
  // « =1 OU (unset ET le marqueur de backfill dashboards est présent) » :
  // le refus doit nommer les DEUX raisons possibles, sinon il renvoie vers
  // une porte qui ne s'ouvre plus sur un simple `=1`.
  const pgReadable = getDashboardPgReader() !== null;
  const pgWritable = isPgFlagOn('UNIFIED_STORE_DUAL_WRITE') && !!process.env.UNIFIED_STORE_PG_URL;
  if (pgWritable && !pgReadable) {
    return {
      ...base,
      success: false,
      message:
        "⛔ REFUSÉ: cet hôte dual-écrit PG (UNIFIED_STORE_DUAL_WRITE=1) sans le lire " +
        '(UNIFIED_STORE_DASHBOARD_READ_PG=0, ou unset sans le marqueur de backfill dashboards ' +
        'dans PG) — le merge ferait une union aveugle aux messages présents ' +
        'uniquement en PG, puis écraserait leur journal. Exécuter le merge depuis un hôte qui LIT le ' +
        'store PG (UNIFIED_STORE_DASHBOARD_READ_PG=1), ou désactiver le dual-write ici.'
    };
  }
  return null;
}

/**
 * #4439 — nom d'artefact dérivé d'une clé. La clé est une ENTRÉE arbitraire :
 * celle née d'une erreur de parse JSON peut porter `"` (mesuré 05/11 sur
 * `workspace:"vllm"}PMC_JSON_DOWN`). `mergeGuardRefusal` refuse `\\ / :` et
 * `..` parce que ce sont des CHEMINS, pas parce qu'ils sont illicites dans un
 * NOM — donc `<>"|?*` et les contrôles passent la garde, puis rendent le
 * renommage d'archive impossible (EINVAL sous Windows) : la source ne peut
 * alors JAMAIS être retirée, et `merge` perd son rôle d'outil de réparation.
 *
 * La clé reste BRUTE en PG (c'est son identité, et `list` doit la rendre telle
 * quelle) : seul l'artefact disque est assaini. Les espaces et points FINAUX
 * sont neutralisés aussi — Windows les retire silencieusement, le nom relu ne
 * serait plus celui écrit.
 */
function sanitizeKeyForFileName(sourceKey: string): string {
  const sanitized = sourceKey
    .replace(/[<>:"|?*\u0000-\u001f\u007f]/g, '_')
    .replace(/[. ]+$/, trailing => '_'.repeat(trailing.length));
  return sanitized.length > 0 ? sanitized : '_';
}

/**
 * #4553 suite (review ms#1666) — nom de l'archive brute pré-suppression d'un
 * dashboard illisible. La clé est une ENTRÉE arbitraire du store partagé
 * (mesuré #4439 : `workspace:"vllm"}PMC_JSON_DOWN`) : l'artefact disque dérivé
 * passe par sanitizeKeyForFileName, exactement comme le nom d'archive
 * pre-merge (:buildDashboardKey normalise les arguments, mais le store GDrive
 * est lu-écrit par des sièges hétérogènes — un nom à `:` y devient un flux
 * NTFS alternatif invisible, un `"` un EINVAL, et la copie de sécurité
 * « réussie » n'existe alors pour personne). Helper pur extrait pour être
 * gardé au niveau exact de sa défense : le choix du nom.
 */
export function preDeleteUnreadableArchiveName(key: string, now: string): string {
  return `${sanitizeKeyForFileName(key)}-pre-delete-unreadable-${now}.md`;
}

/**
 * #3537 §6.2 — Fusion d'une clé fork/parasite dans la clé cible.
 *
 * Pourquoi cette action existe : un dashboard vit dans DEUX artefacts co-égaux
 * (fichier GDrive `.shared-state/dashboards/<key>.md` + tables PG
 * `roosync_dashboards`/`roosync_dashboard_messages`, #3151 Phase C). Un geste
 * de système de fichiers (renommer/supprimer un ` (1)`) ne répare que la moitié
 * fichier et laisse la moitié PG — celle que servent les hôtes à porte PG
 * ouverte — intacte, SANS erreur. Seul le canal API écrit les deux
 * (writeDashboardFile → dualWriteDashboardSync ; retrait du journal → MARQUE
 * `roosync_dashboard_retirements` #3782, jamais un DELETE — les lignes
 * restent en base, gel des purges, geste réversible par `lifted_at`).
 *
 * Sémantique :
 *   - journal : union par id de message sur les QUATRE vues distinctes (PG +
 *     fichier de chaque clé) ; sur doublon, la copie au timestamp le plus
 *     récent gagne (égalité → cible). Tri par timestamp.
 *   - statut : celui de la vue au STATUT le plus récent — horodatage de
 *     condensation (lastCondensedAt) en premier critère quand les deux vues
 *     de la paire en portent un, repli lastModified sinon (#3782 §3).
 *   - cible absente : chemin RENAME pur (le contenu de la source devient la
 *     cible sous la clé canonique — cas po-2025 : canonique manquant).
 *   - `deleteSource` ne gouverne QUE LE FICHIER (#3782, arbitrage 5844675985) :
 *     true (défaut) → archivage par RENOMMAGE ATOMIQUE puis retrait du
 *     fichier ; false → fichier préservé tel quel. Dans les DEUX cas le
 *     JOURNAL retire la source par une MARQUE `roosync_dashboard_retirements`
 *     (posée en DERNIER, gated sur la persistance vérifiée de l'union) : les
 *     lignes restent en base, mais read/list/fork-detector ignorent la clé et
 *     les écritures adressées à la clé atterrissent sur la cible (anti-rebirth).
 *
 * Trois gardes d'intégrité (revue #1134 + rework) :
 *   1. ANTI-ÉCRASEMENT À L'AVEUGLE : un hôte qui dual-écrit PG sans le lire
 *      (porte UNIFIED_STORE_DASHBOARD_READ_PG fermée) ferait une union aveugle
 *      aux messages vivant uniquement en PG, puis écraserait leur journal —
 *      refus net ; le merge court sur un hôte qui voit ce qu'il écrase, ou
 *      dans un monde sans PG.
 *   2. PERSISTANCE PG VÉRIFIÉE (rework, ask 2) : la marque de retraite de la
 *      source ne se pose que si le upsert PG de la cible est CONFIRMÉ (outcome
 *      `written` ou `disabled` — pas de moitié PG sur cet hôte). L'ancien chemin
 *      avalait les échecs (dualWriteDashboardSync → withRetry void) : un merge
 *      sous breaker OPEN aurait retiré la source pendant que l'union n'existe
 *      nulle part en PG. Sur échec : union écrite dans le FICHIER cible,
 *      source INTACTE, rapport honnête.
 *   3. ARCHIVE PAR RENOMMAGE ATOMIQUE (rework, ask 1) : l'archive EST le
 *      geste de retrait du fichier — un seul syscall, pas de fenêtre
 *      read→write→unlink. Un append concurrent d'une autre machine DANS la
 *      fenêtre lecture→rename est rattrapé par la re-union post-rename (les
 *      octets archivés sont re-parsés ; tout message absent de l'union y est
 *      réintégré et la cible réécrite) ; un append APRÈS le rename recrée le
 *      fichier source — détecté par re-stat après la marque et rapporté
 *      non-silencieusement (jamais écrasé : c'est une écriture vivante ; la
 *      marque redirige désormais les appends suivants vers la cible).
 *
 * Le verrou append cross-process sur les DEUX clés est acquis en amont par le
 * dispatcher, en mode FAIL-CLOSED (withAppendLockRequired) — pas de merge sans
 * exclusion.
 *
 * Pas de gate d'âge type DASHBOARD_PROTECTION_DAYS : contrairement à delete, le
 * contenu n'est PAS perdu (union dans la cible + archive de sécurité) — fusionner
 * un fork VIVANT est précisément le cas d'usage (la recréation silencieuse reste
 * couverte par le WARN [NEW-KEY] de createEmptyDashboard, #3537 §6.4).
 */
async function handleMerge(
  key: string,
  args: DashboardArgs,
  requestEcho: DashboardRequestEcho
): Promise<DashboardResult> {
  // Gardes pures (mergeGuardRefusal) déjà passées par le dispatcher AVANT les
  // verrous ; sourceKey est ici non vide, plate, ≠ cible, store joignable,
  // asymétrie PG impossible.
  const sourceKey = String(args.sourceKey ?? '').trim();
  const deleteSource = args.deleteSource !== false; // défaut: true
  // #5236 — without `author`, the stamp is the seat that CALLS (machine and
  // workspace of this process), never the dashboard being written to: a lane
  // posting on another lane's dashboard must not sign as that lane.
  const author: Author = args.author ?? {
    machineId: getLocalMachineId(),
    workspace: getLocalWorkspaceId()
  };
  const base: Pick<DashboardResult, 'action' | 'key' | 'type' | 'request'> = {
    action: 'merge',
    key,
    type: args.type ?? '',
    request: requestEcho
  };

  // Relecture des DEUX vues de CHAQUE clé (revue #1134) : vue PG (si la porte
  // du hôte l'expose) ET vue fichier. Sur une clé où fichier et PG divergent
  // (15/63 mesurés, #3537 §2), une union fondée sur une seule vue écraserait
  // les messages vivant uniquement dans l'autre artefact.
  const sourcePg = await readDashboardFromPg(sourceKey);
  const sourceFileView = await readDashboardFromGdrive(sourceKey);
  if (!sourcePg && !sourceFileView) {
    return {
      ...base,
      success: false,
      message: `⛔ REFUSÉ: le dashboard source '${sourceKey}' n'existe ni dans le store PG ni sur GDrive — rien à fusionner (les clés listées par action=list font foi).`
    };
  }
  const targetPg = await readDashboardFromPg(key);
  const targetFileView = await readDashboardFromGdrive(key);

  // Ordre = priorité d'insertion dans l'union (la copie déjà en place gagne
  // les égalités de timestamp → cible avant source) ET déduplication par
  // IDENTITÉ d'objet : porte PG fermée, la vue « autoritaire » EST la vue
  // fichier — la compter deux fois gonflerait les doublons du rapport.
  const distinctViews: Dashboard[] = [];
  for (const v of [targetPg ?? targetFileView, targetFileView, sourcePg ?? sourceFileView, sourceFileView]) {
    if (v && !distinctViews.includes(v)) distinctViews.push(v);
  }

  const source = (sourcePg ?? sourceFileView)!;
  const target = targetPg ?? targetFileView ?? null;
  const sourceViews = new Set<Dashboard>(
    [sourcePg, sourceFileView].filter((v): v is Dashboard => v !== null)
  );

  // Garde de type : fusionner un workspace dans une clé machine est une erreur
  // d'opérateur, pas une réparation.
  const targetType = target?.type ?? args.type!;
  if (source.type !== targetType) {
    return {
      ...base,
      success: false,
      message: `⛔ REFUSÉ: type mismatch — la source '${sourceKey}' est de type '${source.type}', la cible '${key}' de type '${targetType}'.`
    };
  }

  // --- Union des journaux de toutes les vues distinctes, par id, la copie au
  // timestamp le plus récent gagne (égalité → première insérée : cible d'abord) ---
  const byId = new Map<string, IntercomMessage>();
  let totalSeen = 0;
  let newerSourceWins = 0;
  for (const view of distinctViews) {
    totalSeen += view.intercom.messages.length;
    for (const m of view.intercom.messages) {
      const existing = byId.get(m.id);
      if (!existing) {
        byId.set(m.id, m);
      } else if (m.timestamp > existing.timestamp) {
        byId.set(m.id, m);
        if (sourceViews.has(view)) newerSourceWins++;
      } // égalité → la copie déjà en place reste
    }
  }
  let mergedMessages = [...byId.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const deduped = totalSeen - mergedMessages.length;

  // WARNING NanoClaw #1242 — exposition mesurable AVANT tombstones : les ids
  // que les vues SOURCES amènent et qu'aucune vue cible ne portait. C'est le
  // vecteur résurrection exact ; si les tombstones sont indisponibles (null),
  // ces messages entrent dans l'union SANS vérification contre les archives.
  const targetIds = new Set<string>();
  for (const v of [targetPg, targetFileView]) {
    if (v) for (const m of v.intercom.messages) targetIds.add(m.id);
  }
  const sourceOnlyAdds = mergedMessages.filter(m => !targetIds.has(m.id)).length;

  // --- #3782 (résurrection CoursIA 26/09) — tombstones d'archive ---
  // Un message déjà ARCHIVÉ sur la cible (row journal `archived_at` posé) est
  // condensé, pas perdu : le réimporter vivant depuis une vue périmée (fichier
  // canonique DriveFS en retard sur sa condensation, journal jamais condensé
  // d'une clé fork) a ressuscité 84 messages et poussé le dashboard à 332 %.
  // L'union exclut ces ids ; fail-open quand PG n'a pas d'histoire (null).
  const archivedIds = await fetchArchivedDashboardMessageIds(key);
  let excludedAlreadyArchived = 0;
  const tombstonesUnavailable = archivedIds === null && sourceOnlyAdds > 0;
  if (archivedIds && archivedIds.size > 0) {
    const keptAfterTombstones: IntercomMessage[] = [];
    for (const m of mergedMessages) {
      if (m.id && archivedIds.has(m.id)) {
        excludedAlreadyArchived++;
      } else {
        keptAfterTombstones.push(m);
      }
    }
    if (excludedAlreadyArchived > 0) {
      logger.warn(
        `[MERGE] #3782 tombstones — ${excludedAlreadyArchived} message(s) déjà archivés sur '${key}' exclus de l'union (vues sources périmées)`,
        { sourceKey, targetKey: key, unionBefore: mergedMessages.length }
      );
      mergedMessages = keptAfterTombstones;
    }
  }

  // --- Statut : celui de la vue dont le STATUT est le plus récent, pas celle
  // dont le fichier l'est. `lastModified` est bumpé par TOUTE écriture, appends
  // compris : un fork vivant l'emportait alors qu'il porte une copie FIGÉE du
  // statut (#3782 §3 — mesuré le 23/09 : 11 964 caractères dans le fork contre
  // 14 993 sur la clé canonique ; le fork gagnait parce qu'il recevait des
  // appends, et le statut union aurait régressé de 3 Ko).
  // `intercom.lastCondensedAt` est le seul horodatage du statut lui-même : il
  // n'est posé que par les chemins de condensation, qui sont les seuls à
  // réécrire le statut automatiquement. Il tranche donc les vues qui en portent
  // un toutes les deux (le fork d'un incident DriveFS porte celui de la copie
  // qu'il a gelée, donc antérieur). Hors de ce cas — une vue jamais condensée,
  // ou deux horodatages égaux — le critère reste `lastModified` : une vue sans
  // horodatage ne porte aucune preuve de fraîcheur de statut, et son statut peut
  // avoir été écrit par `write`/`update`, qui n'en posent pas.
  // NB : js-yaml parse les timestamps frontmatter non quotés en Date — et
  // `Date > string ISO` rend TOUJOURS false en JS. Normaliser en ISO avant
  // toute comparaison.
  const lastModifiedIso = (v: string | Date | undefined): string =>
    v instanceof Date ? v.toISOString() : String(v ?? '');
  const statusStamp = (v: Dashboard): string | undefined =>
    v.intercom.lastCondensedAt === undefined ? undefined : lastModifiedIso(v.intercom.lastCondensedAt);
  const fresherBy = (v: Dashboard, best: Dashboard): 'stamp' | 'lastModified' | null => {
    const vStamp = statusStamp(v);
    const bestStamp = statusStamp(best);
    if (vStamp !== undefined && bestStamp !== undefined && vStamp !== bestStamp) {
      return vStamp > bestStamp ? 'stamp' : null;
    }
    return lastModifiedIso(v.lastModified) > lastModifiedIso(best.lastModified) ? 'lastModified' : null;
  };
  // Le critère rapporté est celui de la DERNIÈRE paire évaluée : le choix se
  // fait par paire (`fresherBy`), et avec des vues mixtes — certaines
  // horodatées, d'autres non — une reconstitution globale annoncerait
  // `lastModified` alors que la paire finale a pu être tranchée par
  // l'horodatage. Null = vue unique, aucun arbitrage n'a eu lieu.
  let statusBasis: 'stamp' | 'lastModified' | null = null;
  const pairBasis = (v: Dashboard, best: Dashboard): 'stamp' | 'lastModified' => {
    const vStamp = statusStamp(v);
    const bestStamp = statusStamp(best);
    return vStamp !== undefined && bestStamp !== undefined && vStamp !== bestStamp ? 'stamp' : 'lastModified';
  };
  const statusHolder = distinctViews.reduce<Dashboard>(
    (best, v) => {
      if (v === best) return best; // seed = distinctViews[0] : la 1re paire est une self-paire
      statusBasis = pairBasis(v, best);
      return fresherBy(v, best) === null ? best : v;
    },
    distinctViews[0]
  );
  const statusFromSource = sourceViews.has(statusHolder);
  const lastDiffCommit =
    targetPg?.status.lastDiffCommit ??
    targetFileView?.status.lastDiffCommit ??
    source.status.lastDiffCommit;
  const lastCondensedAt = distinctViews
    .map(v => v.intercom.lastCondensedAt)
    .filter((v): v is string => v !== undefined)
    .map(lastModifiedIso)
    .sort()
    .pop();

  let merged: Dashboard = {
    type: targetType,
    key,
    lastModified: new Date().toISOString(),
    lastModifiedBy: author,
    status: {
      markdown: statusHolder?.status.markdown ?? '',
      ...(lastDiffCommit !== undefined ? { lastDiffCommit } : {})
    },
    intercom: {
      messages: mergedMessages,
      // Compteur monotone flotte (#3482 verify guard) : ne jamais régresser.
      totalMessages: Math.max(
        ...distinctViews.map(v => v.intercom.totalMessages ?? 0),
        mergedMessages.length
      ),
      ...(lastCondensedAt !== undefined ? { lastCondensedAt } : {})
    }
  };

  const writeVerification = await writeDashboardFile(key, merged);

  // Rework #1134 (ask 2) — persistance PG VÉRIFIÉE : writeDashboardFile vient
  // de dual-écrire en mode avalé ; la variante checked rejoue le même upsert
  // (idempotent : upsert + ON CONFLICT) et rend l'issue. La suppression de la
  // source est GATING sur ce résultat : sous breaker OPEN, erreur déterministe
  // #3342 ou épuisement des retries, l'union n'est pas garanties en PG —
  // retirer la source détruirait alors des messages qui n'existent plus que
  // dans son journal PG.
  // #4596 (ii) — `retired-skip` est ok SANS écriture : sous race (une marque
  // de retraite posée sur la cible ENTRE la garde d'entrée et ce sync), la
  // moitié PG n'a rien persisté — ne pas disposer la source pour un union
  // qui ne vit que dans le fichier.
  const pgOutcome = await dualWriteDashboardSyncChecked(merged);
  const pgPersisted =
    (pgOutcome.ok && pgOutcome.reason !== 'retired-skip') || pgOutcome.reason === 'disabled';
  // #4596 (ii) — retired-skip n'a pas de detail ; l'accès direct ne compile
  // plus sur l'union narrowed (ok:true sans detail).
  const pgOutcomeDetail = 'detail' in pgOutcome ? pgOutcome.detail : undefined;
  if (!pgPersisted) {
    logger.error(
      `[MERGE] #3537 §6.2 — union écrite dans le FICHIER cible mais PG ne l'a PAS persistée : suppression de la source DIFFÉRÉE`,
      {
        sourceKey,
        targetKey: key,
        pgOutcome,
        mergedMessages: mergedMessages.length
      }
    );
    return {
      ...base,
      success: true,
      messageCount: mergedMessages.length,
      writeVerification: writeVerification.forkSuspected ? writeVerification : undefined,
      message:
        `Clé '${sourceKey}' fusionnée dans '${key}' côté FICHIER : ${mergedMessages.length} msg après union ` +
        `(${deduped} doublon(s) par id, ${newerSourceWins} résolu(s) vers la copie plus récente). ` +
        `⛔ MAIS la moitié PG n'a PAS persisté l'union (${pgOutcome.reason}${pgOutcomeDetail ? ` : ${pgOutcomeDetail}` : ''}) — ` +
        `SUPPRESSION DE LA SOURCE DIFFÉRÉE : son journal PG reste la seule trace des messages non encore dans la cible. ` +
        `Source INTACTE. Réessayer le merge une fois PG revenu (l'union est idempotente).`
    };
  }

  // --- #4439 Attendé 2 — garde de relecture canonique post-union --------------
  // 5e récidive de la famille fork (claudish/CoursIA/vllm, mesuré web1 30/10) :
  // le merge rendait « success » sans que RIEN ne relise le canonique. Les
  // gardes existantes vérifient chacune une MOITIÉ du monde :
  // verifyDashboardWriteLanded cherche l'id d'atterrissage au chemin demandé
  // (un SEUL id, et un writer qui réécrit un dashboard existant y retrouve ses
  // messages par construction — verdict nominal vacant, cf. #3774),
  // verifyWriteVisibleInStore relit le STORE PG. Aucune ne prouve « le
  // canonique existe ET porte l'union ». La réparation ne tenait pas parce que
  // sa preuve était la RÉPONSE de l'appel merge, jamais la relecture (Attendé
  // 3 du corps : exiger la relecture canonique). Ici on relit les DEUX vues du
  // canonique APRÈS l'écriture : échec loud si aucune vue n'existe, ou si un
  // message de l'union n'est visible dans AUCUNE vue — sauf fraîchement
  // archivé par une condensation détachée concurrente (#4527 : tombstones
  // REFÉTCHÉS à l'instant de la garde, jamais réutilisés du filtre d'union
  // ci-dessus, qui date d'avant l'écriture).
  const [guardPgSettled, guardFileSettled] = await Promise.allSettled([
    readDashboardFromPg(key),
    readDashboardFromGdrive(key)
  ]);
  const canonicalPgView = guardPgSettled.status === 'fulfilled' ? guardPgSettled.value : null;
  const canonicalFileView = guardFileSettled.status === 'fulfilled' ? guardFileSettled.value : null;
  const unionIds = mergedMessages.map(m => m.id).filter(id => id !== undefined && id !== '');
  if (!canonicalPgView && !canonicalFileView) {
    logger.error(
      `[MERGE] #4439 garde canonique — le canonique '${key}' est ABSENT (ou illisible) des DEUX vues à la relecture post-union : le merge n'a PAS tenu`,
      { sourceKey, targetKey: key, unionMessages: mergedMessages.length }
    );
    return {
      ...base,
      success: false,
      messageCount: mergedMessages.length,
      canonicalGuard: { ok: false, reason: 'canonical-absent', missingIds: unionIds },
      message:
        `⛔ Merge de '${sourceKey}' vers '${key}' : l'union a été écrite mais le canonique est ` +
        `ABSENT (ou illisible) des deux vues (PG et fichier) à la relecture — le remède n'a pas tenu ` +
        `(#4439, 5e récidive de la famille fork). Source INTACTE : réessayer le merge (l'union est ` +
        `idempotente) après relire du canonique ; siège probablement wedgé DriveFS (redémarrer DriveFS/VS Code).`
    };
  }
  const visibleIds = new Set<string>();
  for (const v of [canonicalPgView, canonicalFileView]) {
    if (v) for (const m of v.intercom.messages) if (m.id) visibleIds.add(m.id);
  }
  let missingFromCanonical = unionIds.filter(id => !visibleIds.has(id));
  if (missingFromCanonical.length > 0) {
    // Course #4527 : une condensation DÉTACHÉE a pu archiver des messages de
    // l'union entre l'écriture et cette relecture — un message fraîchement
    // tombstoné est condensé, pas perdu. Refetch : les tombstones du filtre
    // d'union datent d'avant l'écriture, ils ne peuvent pas témoigner.
    let freshlyArchived: Set<string> | null = null;
    try {
      freshlyArchived = await fetchArchivedDashboardMessageIds(key);
    } catch {
      freshlyArchived = null; // indisponible : la garde ne pardonne rien
    }
    if (freshlyArchived) {
      missingFromCanonical = missingFromCanonical.filter(id => !freshlyArchived!.has(id));
    }
  }
  if (missingFromCanonical.length > 0) {
    logger.error(
      `[MERGE] #4439 garde canonique — ${missingFromCanonical.length} message(s) de l'union INVISIBLES dans le canonique '${key}' à la relecture post-union`,
      { sourceKey, targetKey: key, missing: missingFromCanonical.slice(0, 10), unionMessages: mergedMessages.length }
    );
    return {
      ...base,
      success: false,
      messageCount: mergedMessages.length,
      canonicalGuard: { ok: false, reason: 'union-incomplete', missingIds: missingFromCanonical },
      message:
        `⛔ Merge de '${sourceKey}' vers '${key}' : le canonique existe mais ${missingFromCanonical.length} ` +
        `message(s) de l'union en sont ABSENTS à la relecture (${missingFromCanonical.slice(0, 5).join(', ')}) — ` +
        `l'union ne tient pas (#4439). Source INTACTE : réessayer le merge (idempotent) après relire du canonique.`
    };
  }

  // Revue #1134 — honore le drapeau #3482 : si l'écriture cible est SOUPÇONNÉE
  // d'avoir été déviée vers un fork DriveFS ÉTRANGER, la suppression de la
  // source est abandonnée (irréversible, et le canonique ne reflète peut-être
  // pas l'union). Exception voulue : si le fork soupçonné EST la source
  // elle-même, c'est la configuration attendue d'une réparation de fork
  // vivant — le fichier ` (1)` est frais dans le répertoire par construction.
  // #3774 review ai-01 (MAJEUR) — ce prédicat ne voit que le `forkPath` du
  // contrôle HÉRITÉ (regex `(N)` + fenêtre d'écriture). Le scan d'id ne remplit
  // JAMAIS `forkPath` : la source d'un merge porte l'id d'atterrissage PAR
  // CONSTRUCTION (union triée : le dernier message vient de la clé la plus
  // récente), la nommer ferait poursuivre la suppression — inversion du
  // fail-closed. Tout verdict d'id laisse donc `forkPath` undefined ⇒
  // `suspectedForeignFork` vrai ⇒ abandon.
  const sourcePath = getDashboardPath(sourceKey);
  const suspectedForeignFork =
    writeVerification.forkSuspected === true && writeVerification.forkPath !== sourcePath;
  if (deleteSource && suspectedForeignFork) {
    logger.error(
      `[MERGE] #3537 §6.2 — suppression de la source ABANDONNÉE : écriture cible soupçonnée d'avoir été déviée (#3482)`,
      {
        sourceKey,
        targetKey: key,
        forkDetail: writeVerification.forkDetail,
        forkPath: writeVerification.forkPath,
        remediation:
          'DriveFS local probablement wedgé — relire le canonique, redémarrer DriveFS/VS Code, puis re-merger (la source est intacte)'
      }
    );
    return {
      ...base,
      success: true,
      messageCount: mergedMessages.length,
      writeVerification,
      message:
        `Clé '${sourceKey}' fusionnée dans '${key}' : ${mergedMessages.length} msg après union — mais ` +
        `SUPPRESSION DE LA SOURCE ABANDONNÉE : l'écriture cible est soupçonnée d'avoir été déviée par ` +
        `DriveFS (#3482 : ${writeVerification.forkDetail ?? 'détection sans détail'}). La source est ` +
        `INTACTE — relire le canonique, redémarrer DriveFS/VS Code, puis re-merger.`
    };
  }

  let archiveFile: string | null = null;
  let sourceDisposition = '';

  if (!deleteSource) {
    // #3782 (arbitrage 5844675985) — `deleteSource` ne gouverne plus que le
    // FICHIER. Le journal retire la source dans les DEUX cas, par une MARQUE
    // (jamais un DELETE — gel des purges, geste réversible) : l'union PG est
    // déjà vérifiée ci-dessus (early return sinon), les lignes restent en
    // base, seule la visibilité change. Sans marque, un hôte qui lit le
    // fichier préservé continue de nourrir le fork (mesuré J+2 : 101,8 %).
    const retireOutcome = await retireDashboardKeyChecked(
      sourceKey,
      key,
      `${author.machineId}:${author.workspace}`
    );
    const journalRetired = retireOutcome.ok || retireOutcome.reason === 'disabled';
    sourceDisposition = journalRetired
      ? `Source préservée (deleteSource=false) — journal RETIRÉ par marque #3782 vers '${key}' (lignes conservées en base).`
      : `Source préservée (deleteSource=false) — ⚠️ marque de retraite #3782 NON POSÉE (${retireOutcome.reason}${retireOutcome.detail ? ` : ${retireOutcome.detail}` : ''}) : la clé reste visible, réessayer le merge une fois PG revenu (l'union est idempotente).`;
    logger.warn(
      `[MERGE] #3537 §6.2 — clé '${sourceKey}' fusionnée dans '${key}' ; source PRÉSERVÉE (deleteSource=false), journal retiré par marque #3782 (${journalRetired ? 'ok' : 'différé'})`,
      {
        sourceKey,
        targetKey: key,
        mergedMessages: mergedMessages.length,
        retireOutcome,
      }
    );
  } else {
    // Rework #1134 (ask 1) — retrait du fichier source par RENOMMAGE ATOMIQUE
    // vers l'archive : l'archive et le retrait sont UN SEUL geste (plus de
    // fenêtre read→write→unlink). Un append concurrent APRÈS le rename recrée
    // le fichier source — détecté par re-stat après la suppression PG.
    const archiveDir = getArchiveDir();
    ensureStoreSubdir(getSharedStatePath(), 'dashboards', 'archive');
    const now = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    // #4439 — le couple (nom assaini, seconde) ne distingue NI deux clés qui
    // s'assainissent vers le même nom (`a"b` / `a*b` → `a_b`), NI deux archives
    // posées dans la même seconde : `fs.rename` comme `fs.writeFile` écrasent
    // alors l'archive précédente SANS erreur — la preuve de préservation du
    // premier merge disparaît. Suffixe court sha256(clé BRUTE) : la forme
    // assainie ne porte pas l'identité, elle vient précisément d'en perdre.
    const keyHash = createHash('sha256').update(sourceKey, 'utf8').digest('hex').slice(0, 12);
    archiveFile = `${sanitizeKeyForFileName(sourceKey)}-pre-merge-${now}-${keyHash}.md`;
    const archivePath = path.join(archiveDir, archiveFile);

    const sourceHasContent =
      source.intercom.messages.length > 0 || (source.status.markdown ?? '').trim().length > 0;
    let renamedFromDisk = false;
    try {
      await fs.rename(sourcePath, archivePath);
      renamedFromDisk = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        // Échec de renommage ≠ ENOENT (verrou FS, permissions…) : ABANDON du
        // retrait — la source reste intacte, rapport honnête.
        logger.error(`[MERGE] #3537 §6.2 — archivage par renommage échoué, retrait ABANDONNÉ`, {
          sourceKey,
          archivePath,
          error: String(error)
        });
        return {
          ...base,
          success: true,
          messageCount: mergedMessages.length,
          writeVerification: writeVerification.forkSuspected ? writeVerification : undefined,
          message:
            `Clé '${sourceKey}' fusionnée dans '${key}' : ${mergedMessages.length} msg après union ` +
            `(${deduped} doublon(s) par id, ${newerSourceWins} résolu(s) vers la copie plus récente). ` +
            `⛔ Retrait de la source ABANDONNÉ : archivage par renommage échoué (${String(error)}). ` +
            `Source INTACTE — réessayer.`
        };
      }
      // ENOENT : la source n'existe pas en fichier (clé PG-only ou déjà
      // retirée) — sérialiser la vue PG pour que l'archive ne soit jamais
      // vide par construction.
      if (sourceHasContent) {
        // #3584 (rétention) — sérialisation de la vue PG hors writeDashboardFile : masquer.
        // #4439 — `sourceKey` échappé (JSON.stringify = scalaire double-quoté,
        // round-trip identique sous yaml.load de read_archive) : la garde ne
        // refuse que `\/:`, `..` — une clé porteuse d'un contrôle (retour
        // ligne…) s'interpolerait en LIGNES arbitraires du frontmatter.
        // #4643 : atomique (temp+rename) — jamais de coque de 0 octet.
        await writeArchiveAtomically(
          archivePath,
          maskSecretText(`---\ntype: ${source.type}\nlastModified: ${source.lastModified}\nsourceKey: ${JSON.stringify(sourceKey)}\nmergedInto: ${key}\n---\n\n## Status\n\n${source.status.markdown || '*Aucun contenu.*'}\n\n## Intercom (${source.intercom.messages.length} messages)\n\n${source.intercom.messages
            .map(m => `### [${m.timestamp}] ${m.author.machineId}|${m.author.workspace}\n[msg: ${m.id}]\n\n${m.content}`)
            .join('\n\n---\n\n')}\n`)
        );
      } else {
        archiveFile = null; // rien à préserver : ni fichier, ni contenu PG
      }
    }

    // Rework #1134 (ask 1) — re-union post-rename : les octets archivés sont
    // la vérité du MOMENT DU RENOMMAGE. S'ils contiennent des messages que la
    // lecture initiale n'avait pas vus (append concurrent dans la fenêtre
    // lecture→rename), ils sont réintégrés et la cible réécrite — le retrait
    // ne doit jamais être l'occasion de perdre une écriture vivante.
    let reUnionedCount = 0;
    let reUnionPersisted = true;
    let reUnionFailDetail: string | null = null;
    if (renamedFromDisk) {
      try {
        const archivedText = await fs.readFile(archivePath, 'utf8');
        const reparsed = parseDashboardMarkdown(archivedText, sourceKey);
        // #3782 tombstones — même filtre que l'union initiale : les octets
        // archivés peuvent porter des messages déjà condensés sur la cible.
        const unseen = reparsed.intercom.messages.filter(
          m => !byId.has(m.id) && !(archivedIds && m.id && archivedIds.has(m.id))
        );
        if (unseen.length > 0) {
          reUnionedCount = unseen.length;
          reUnionPersisted = false; // fail-closed : ne compte comme persistée qu'une fois confirmée en PG
          for (const m of unseen) byId.set(m.id, m);
          mergedMessages = [...byId.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
          merged = {
            ...merged,
            lastModified: new Date().toISOString(),
            intercom: {
              ...merged.intercom,
              messages: mergedMessages,
              totalMessages: Math.max(merged.intercom.totalMessages ?? 0, mergedMessages.length)
            }
          };
          await writeDashboardFile(key, merged);
          // Rework #1134 (review ai-01 11/09) — même geste que le chemin nominal :
          // l'outcome du re-sync PG décide. Sur une erreur déterministe (liée au
          // payload réintégré), le delete — qui ne porte pas ce payload — réussirait
          // quand même et détruirait la seule ligne PG détentrice de ces messages ;
          // les writes suivants rejoueraient la même erreur : pas de cicatrisation.
          const reSyncOutcome = await dualWriteDashboardSyncChecked(merged);
          // #4596 (ii) — retired-skip n'est pas une persistance (voir la gate
          // nominale ci-dessus) : sous race de marque, ne pas disposer la source.
          const reSyncPersisted =
            (reSyncOutcome.ok && reSyncOutcome.reason !== 'retired-skip') ||
            reSyncOutcome.reason === 'disabled';
          reUnionPersisted = reSyncPersisted;
          if (!reSyncPersisted) {
            const reSyncDetail = 'detail' in reSyncOutcome ? reSyncOutcome.detail : undefined;
            reUnionFailDetail = ` (${reSyncOutcome.reason}${reSyncDetail ? ` : ${reSyncDetail}` : ''})`;
            logger.error(
              `[MERGE] #3537 §6.2 — re-union post-rename écrite dans le FICHIER cible mais PG ne l'a PAS persistée : suppression de la ligne PG source DIFFÉRÉE`,
              {
                sourceKey,
                targetKey: key,
                reSyncOutcome,
                reUnionedCount
              }
            );
          }
        }
      } catch (error) {
        // La re-union est un filet : son échec n'invalide pas le merge (l'union
        // initiale est déjà écrite), mais il DOIT être visible. Si des messages
        // avaient été réclamés (reUnionedCount > 0) sans confirmation du sync,
        // reUnionPersisted reste false — le delete PG sera différé.
        logger.warn('[MERGE] re-union post-rename : re-parse ou réécriture de l\'archive échoué', {
          sourceKey,
          archivePath,
          error: String(error)
        });
      }
    }

    // Retrait journal en DERNIER, par MARQUE #3782 (jamais un DELETE — gel des
    // purges : les lignes dashboard + journal restent en base, seules les
    // lectures/listings/détecteur cessent de voir la clé et les écritures sont
    // redirigées vers la cible). Gate re-union (review ai-01) inchangée : si la
    // re-union n'est pas confirmée en PG, le journal de la source reste la
    // seule trace PG des messages réintégrés — marquer la clé la rendrait
    // invisible alors que son contenu n'est pas encore dans la cible ; la
    // marque ne se pose pas (retrait partiel, rapporté ci-dessous).
    const retireOutcome = reUnionPersisted
      ? await retireDashboardKeyChecked(sourceKey, key, `${author.machineId}:${author.workspace}`)
      : undefined;
    const journalRetired = retireOutcome !== undefined && (retireOutcome.ok || retireOutcome.reason === 'disabled');
    let pgDispositionNote = '';
    if (retireOutcome === undefined) {
      pgDispositionNote =
        `. ⚠️ Marque de retraite #3782 DIFFÉRÉE : la re-union post-rename ` +
        `(${reUnionedCount} msg réintégré(s)) n'est pas confirmée en PG` +
        `${reUnionFailDetail ?? ' (chaîne interrompue avant confirmation)'} — le journal de la source ` +
        `est la seule trace PG des messages réintégrés. Réessayer le merge une fois PG revenu (l'union est idempotente).`;
    } else if (!(retireOutcome.ok || retireOutcome.reason === 'disabled')) {
      pgDispositionNote =
        `. ⚠️ La marque de retraite #3782 n'a PAS été posée (${retireOutcome.reason}${retireOutcome.detail ? ` : ${retireOutcome.detail}` : ''}) — ` +
        `retrait partiel : moitié fichier faite, journal encore visible sous la clé source. Le contenu est préservé (union + archive + lignes en base).`;
    }

    // Re-stat : un append concurrent post-rename recrée le fichier source.
    // C'est une écriture VIVANTE (jamais écrasée) — mais l'opérateur doit
    // savoir que la clé fork respire encore. Avec la marque posée, un tel
    // append est redirigé vers la cible (#3782 anti-rebirth) — le fichier
    // recréé reste un cadavre froid que seul un opérateur verra.
    let sourceRecreated = false;
    try {
      await fs.stat(sourcePath);
      sourceRecreated = true;
    } catch {
      // absent — chemin nominal
    }

    logger.warn(
      journalRetired
        ? `[MERGE] #3537 §6.2 — clé '${sourceKey}' fusionnée dans '${key}' ; fichier retiré + journal retiré par marque #3782 (lignes conservées)`
        : `[MERGE] #3537 §6.2 — clé '${sourceKey}' fusionnée dans '${key}' ; marque #3782 ÉCHOUÉE/DIFFÉRÉE — journal encore visible`,
      {
        sourceKey,
        targetKey: key,
        sourceMessages: source.intercom.messages.length,
        targetMessages: target?.intercom.messages.length ?? 0,
        mergedMessages: mergedMessages.length,
        deduped,
        archiveFile,
        reUnionedCount,
        retireOutcome:
          retireOutcome ?? { ok: false, reason: 'deferred-reunion-sync', detail: 're-union post-rename non confirmée en PG' },
        sourceRecreated,
        by: author
      }
    );

    sourceDisposition =
      (archiveFile
        ? `Source archivée (${archiveFile}) par renommage atomique, fichier retiré et journal retiré par marque #3782 vers '${key}' (lignes conservées en base)`
        : `Source retirée des deux artefacts (aucun contenu à archiver) — journal retiré par marque #3782 (lignes conservées en base)`) +
      (reUnionedCount > 0 ? ` — re-union post-rename : ${reUnionedCount} msg(s) réintégré(s)` : '') +
      pgDispositionNote +
      (sourceRecreated
        ? `. ⚠️ Le fichier source a été RECREE après le merge (append concurrent pré-marque) — la marque #3782 redirige désormais les écritures vers '${key}' ; le fichier recréé est un cadavre froid, supprimable à la main.`
        : '');
  }

  // #5148 — pinned blocks are not part of the intercom union: they hang from
  // the source KEY and stay in base under it once retired. Say so, or their
  // lanes will believe their declaration followed the merge.
  const sourcePinned = await fetchPinnedView(sourceKey, pinnedCaps(MAX_DASHBOARD_SIZE_BYTES));
  const pinnedNote = sourcePinned.gap === null && sourcePinned.blocks.length > 0
    ? ` Blocs épinglés (#5148) : ${sourcePinned.blocks.length} bloc(s) (${sourcePinned.blocks.map(b => b.lane).join(', ')}) ` +
      `restent attachés à '${sourceKey}' (désormais retirée ; une écriture adressée à cette clé est redirigée vers '${key}' par la marque #3782) ` +
      `et ne sont PAS transportés — chaque lane doit réécrire son bloc sur '${key}' pour qu'il apparaisse.`
    : '';

  return {
    ...base,
    success: true,
    messageCount: mergedMessages.length,
    tombstonesUnavailable: tombstonesUnavailable || undefined,
    writeVerification: writeVerification.forkSuspected ? writeVerification : undefined,
    message:
      `Clé '${sourceKey}' fusionnée dans '${key}' : ${source.intercom.messages.length} msg(source) ∪ ` +
      `${target?.intercom.messages.length ?? 0} msg(cible) → ${mergedMessages.length} msg ` +
      `(${deduped} doublon(s) par id, ${newerSourceWins} résolu(s) vers la copie plus récente ; ` +
      `${target ? 'cible existante' : 'RENAME — cible créée depuis la source'}).` +
      (excludedAlreadyArchived > 0
        ? ` ${excludedAlreadyArchived} message(s) déjà archivé(s) sur la cible exclu(s) de l'union (tombstones #3782 — condensés, pas perdus).`
        : '') +
      (tombstonesUnavailable
        ? ` ⚠️ Tombstones d'archive INDISPONIBLES sur cet hôte (aucune histoire PG lisible) — ${sourceOnlyAdds} message(s) repris depuis les vues sources SANS vérification contre les archives : risque de résurrection (#3782). En cas de doute, refaire le merge depuis un hôte avec lecture PG.`
        : '') +
      ` Statut retenu : ${statusFromSource ? 'source' : 'cible'} ` +
      `(arbitré par ${statusBasis === 'stamp' ? "l'horodatage de condensation" : statusBasis === 'lastModified' ? 'lastModified' : 'aucune concurrence — vue unique'}). ` +
      sourceDisposition +
      pinnedNote
  };
}

async function handleDelete(key: string, args: DashboardArgs, requestEcho: DashboardRequestEcho): Promise<DashboardResult> {
  const filePath = getDashboardPath(key);

  // #4553 (a) — `messageId` is an APPEND parameter (idempotence key #3276) that
  // the schema exposes globally because the tool advertises one flat argument
  // object. Nothing in this handler ever read it: a caller asking to remove ONE
  // message got the whole dashboard destroyed, with no error to warn them the
  // parameter had been ignored. Refuse the gesture instead of interpreting it —
  // a silent scope widening on a destructive action is the defect (#4553).
  if (args.messageId !== undefined) {
    logger.warn('Delete refused: messageId is not a delete parameter', { key, messageId: args.messageId });
    return {
      success: false,
      action: 'delete',
      key,
      type: args.type ?? '',
      request: requestEcho,
      message:
        `⛔ REFUSÉ: l'action 'delete' ne retire pas un message — elle détruit le dashboard ENTIER. ` +
        `Le paramètre messageId ('${args.messageId}') est refusé plutôt qu'ignoré (#4553). ` +
        `Aucun geste n'a été effectué : le dashboard est intact. ` +
        `Pour retirer le dashboard entier en connaissance de cause, relancer 'delete' SANS messageId.`
    };
  }

  // Safety check: read the dashboard to verify it's not recently active (#1128).
  // #3782 — lecture GDrive DIRECTE (pas readDashboardFile) : le delete est un
  // geste opérateur explicite qui doit continuer de voir le fichier réel —
  // y compris celui d'une clé retirée (deleteSource=false a préservé le
  // fichier, la marque ne rend pas le geste aveugle : protection #1128 et
  // archive pré-suppression s'appliquent au fichier sur disque).
  try {
    const dashboard = await readDashboardFromGdrive(key);
    if (dashboard) {
      const lastModified = new Date(dashboard.lastModified);
      const ageMs = Date.now() - lastModified.getTime();
      const ageDays = ageMs / (1000 * 60 * 60 * 24);

      const messageCount = dashboard.intercom?.messages?.length ?? 0;
      if (ageDays < DASHBOARD_PROTECTION_DAYS && messageCount > 0) {
        logger.warn('Delete blocked: dashboard recently active with messages', { key, ageDays: ageDays.toFixed(1), messageCount });
        return {
          success: false,
          action: 'delete',
          key,
          type: args.type ?? '',
          request: requestEcho,
          message: `⛔ REFUSÉ: Dashboard '${key}' modifié il y a ${ageDays.toFixed(1)} jours (seuil: ${DASHBOARD_PROTECTION_DAYS}j). ${messageCount} messages seraient perdus. Attendez que le dashboard soit inactif depuis plus de ${DASHBOARD_PROTECTION_DAYS}j : l'archivage automatique se fera alors avant suppression (l'action 'condense' manuelle n'existe plus, remplacée par l'auto-condensation préemptive à 92%).`
        };
      }

      // Archive before deleting (safety net for dashboards older than threshold)
      if (dashboard.intercom?.messages?.length > 0) {
        const archiveDir = getArchiveDir();
        ensureStoreSubdir(getSharedStatePath(), 'dashboards', 'archive');
        const now = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const archivePath = path.join(archiveDir, `${key}-pre-delete-${now}.md`);
        const originalContent = await fs.readFile(filePath, 'utf8');
        // #3584 (rétention) — cette copie ne traverse PAS writeDashboardFile :
        // masquer ici, sinon un secret publié avant le garde #1144 repart en
        // copie intégrale au moment même où l'original est détruit.
        // #4643 : atomique (temp+rename) — jamais de coque de 0 octet.
        await writeArchiveAtomically(archivePath, maskSecretText(originalContent));
        logger.info('Dashboard archived before deletion', { key, archivePath, messageCount: dashboard.intercom.messages.length });
      }
    }
  } catch (readError) {
    // #4553 (c) — l'ancienne branche disait « the file may be corrupted » et
    // laissait passer la suppression. Elle désarmait donc la protection #1128
    // ET l'archive pré-suppression sur exactement le fichier où elles comptent
    // le plus : celui que le parse ne rend pas (les 44 Ko de NUL du 03/11).
    // Un dashboard illisible n'est pas supprimable SANS archive — mais il reste
    // supprimable : on sauve les OCTETS BRUTS avant de détruire. La lecture de
    // sauvetage ne parse pas et ne retente pas, elle cherche une seule chose :
    // la copie. Si elle échoue aussi (DriveFS muet, borne dépassée), on refuse.
    logger.warn('Dashboard illisible avant delete — sauvegarde brute de la copie', { key, error: String(readError) });
    let salvaged: string | null = null;
    let salvageError: unknown = null;
    try {
      salvaged = await fs.readFile(filePath, {
        encoding: 'utf8',
        signal: AbortSignal.timeout(gdriveWriteTimeoutMs())
      });
    } catch (err) {
      salvageError = err;
      // Le fichier a disparu entre les deux lectures : il n'y a plus rien à
      // détruire, ni à archiver. Même verdict que l'unlink plus bas.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return {
          success: false,
          action: 'delete',
          key,
          type: args.type ?? '',
          request: requestEcho,
          message: `Dashboard '${key}' introuvable`
        };
      }
    }
    if (salvaged === null) {
      logger.error('Suppression refusée : dashboard illisible et non archivable', salvageError, { key });
      return {
        success: false,
        action: 'delete',
        key,
        type: args.type ?? '',
        request: requestEcho,
        message:
          `⛔ REFUSÉ: Dashboard '${key}' est illisible (${readError instanceof Error ? readError.message : String(readError)}) ` +
          `et sa copie de sécurité n'a pas pu être écrite (${salvageError instanceof Error ? salvageError.message : String(salvageError)}). ` +
          `Aucune suppression sans archive (#4553) : réparer ou déplacer le fichier manuellement, puis relancer. Le dashboard est intact.`
      };
    }
    const archiveDir = getArchiveDir();
    ensureStoreSubdir(getSharedStatePath(), 'dashboards', 'archive');
    const now = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const archivePath = path.join(archiveDir, preDeleteUnreadableArchiveName(key, now));
    // Même raison qu'au #3584 ci-dessus : la copie ne traverse pas
    // writeDashboardFile, donc le masquage se fait ici.
    // #4643 : atomique (temp+rename) — jamais de coque de 0 octet.
    await writeArchiveAtomically(archivePath, maskSecretText(salvaged));
    logger.warn('Dashboard illisible archivé brut avant suppression', { key, archivePath, bytes: salvaged.length });
  }

  try {
    await fs.unlink(filePath);
    logger.info('Dashboard supprimé', { key });
    // #3151 Phase C — mirror the deletion to PG (row + journal cascade). The
    // pre-delete GDrive archive above keeps the legacy copy (Phase D keeps
    // GDrive as the read-only archive tier). Never throws.
    await dualWriteDashboardDelete(key);
    return {
      success: true,
      action: 'delete',
      key,
      type: args.type ?? '',
      request: requestEcho,
      message: `Dashboard '${key}' supprimé (archivé en sécurité avant suppression)`
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        success: false,
        action: 'delete',
        key,
        type: args.type ?? '',
        request: requestEcho,
        message: `Dashboard '${key}' introuvable`
      };
    }
    throw error;
  }
}

// ─── #4131 residual — PG fallback of read_archive ──────────────────────────
//
// `handleReadArchive` lists and reads this seat's G: mirror only. Condensation
// writes its `.md` on the seat that performs it (`writeArchiveAtomically`), and
// the PG-primary gate no longer maintains the G: dashboard copy (Phase D): the
// mirror is one seat's archive window, not the fleet's. Measured po-2024
// 26/11 on `workspace-roo-extensions`: 9 condensation batches in PG over 30 h,
// 2 files on disk. `check-degraded-escalations` reads that listing, so a
// `[REPAIRED]` or a `[DEGRADED]` archived by another seat was invisible here —
// a confident verdict over a blind window.
//
// The store of record is `roosync_dashboard_messages` (`archived_at IS NOT
// NULL`). The listing gains the batches PG holds and no local file names; a
// name this seat cannot read (file absent, or a DriveFS placeholder that reads
// as a frontmatter-less husk — the exit-1 class of #4796) is served from its
// PG batch in the SAME `archiveData` envelope a file read returns. A readable
// file keeps precedence; no PG story = today's behaviour, never less.

/** A listed archive whose content carries no frontmatter (husk / placeholder). */
class ArchiveHuskError extends Error {}

/**
 * The writer's two name families: the canonical
 * `<key>-YYYY-MM-DDTHH-MM-SS.md` (dashboard.ts:8029) and the truncation
 * fallback `<key>-YYYY-MM-DDTHH-MM-SS-fallback.md` (#7088). Both carry the
 * same stamp, so both must reach the PG fallback — a fallback husk is served
 * like any other, and a fallback file is its batch's twin (review ms#1934,
 * finding 1).
 */
const ARCHIVE_NAME_PATTERN = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})(?:-fallback)?$/;

/**
 * Name-stamp ↔ batch-stamp relation. The writer computes the file name BEFORE
 * it writes the archive, and `archived_at` is stamped by the dashboard write
 * that follows (merge, DriveFS lock, dual-write) — so the PG stamp lands AFTER
 * the name stamp: 0-1 s measured, up to the G: write path's lock waits (~68 s,
 * #3205). Six minutes one-sided covers it with margin. It is NOT below every
 * inter-batch interval: two batches of `workspace-roo-extensions` were stamped
 * 00:27:13 and 00:33:08 on 26/11 (5 min 55 s, #4947), so a name can sit in the
 * window of two batches. The window only serves a FILE name; a name the listing
 * derived from a batch (`archiveNameForBatch`) is matched exactly first, in
 * `readArchiveFromPg`. The other direction is clock skew only.
 */
const ARCHIVE_BATCH_AFTER_NAME_MS = 6 * 60_000;
const ARCHIVE_NAME_AFTER_BATCH_MS = 2_000;

/** Epoch ms of the stamp `<key>-YYYY-MM-DDTHH-MM-SS.md` carries, else null. */
function archiveNameStampMs(key: string, name: string): number | null {
  if (!name.startsWith(`${key}-`) || !name.endsWith('.md')) return null;
  const match = name.slice(key.length + 1, -3).match(ARCHIVE_NAME_PATTERN);
  if (!match) return null;
  const ms = Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4]}Z`);
  return Number.isNaN(ms) ? null : ms;
}

/** The archive name PG derives for a batch — the writer's own naming rule. */
function archiveNameForBatch(key: string, archivedAtIso: string): string | null {
  const ms = Date.parse(archivedAtIso);
  if (Number.isNaN(ms)) return null;
  return `${key}-${new Date(ms).toISOString().replace(/[:.]/g, '-').substring(0, 19)}.md`;
}

/** True when a PG batch and an archive name stamp tell the same condensation. */
function batchMatchesNameStamp(batchMs: number, nameStampMs: number): boolean {
  const delta = batchMs - nameStampMs;
  return delta >= -ARCHIVE_NAME_AFTER_BATCH_MS && delta <= ARCHIVE_BATCH_AFTER_NAME_MS;
}

/** A PG batch PG holds that a local file's stamp may or may not be about. */
type ArchiveListing = {
  archives: string[];
  /** Batches PG named that no local file names. */
  pgOnly: number;
  /** Batches whose identity with a local file is PROVEN by message ids — listed once. */
  mergedByIdentity: number;
  /**
   * Batches near a local file whose identity could NOT be proven. They are
   * listed IN ADDITION to the file, never dropped: a stamp inside the window is
   * a candidate, not a twin (coordinator pre-review 26/11 — « le listing écarte
   * un lot PG si un fichier est proche de ≤6 min, sans identité commune »).
   */
  unprovenTwins: number;
  /**
   * Batches near a local file that the identity budget never got to COMPARE
   * (or compared only in part). Said apart from `unprovenTwins`: a pair nobody
   * looked at is not a pair refused — counted with the first, 70 pairs whose
   * last 60 are true twins read as « 70 without proof » (review ms#1934, the
   * cap limit). Listed in addition exactly like an unproven one.
   */
  uncheckedTwins: number;
  /**
   * Unproven pairs whose synthetic name already exists locally, so the listing
   * cannot make the batch reachable (the read path serves the file for that
   * name). Counted and said — never silently doubled, never silently dropped.
   * Zero on `workspace-roo-extensions` at the 26/11 measurement: the 6 pairs
   * whose stamps fell in the same second were all PROVEN twins.
   */
  shadowedTwins: number;
  /** Why the PG half may be narrower than the key's history. */
  gap: ArchivePgGap;
  /**
   * Which identity budget ran out first — `null` when neither did. The
   * unchecked pairs do not all come from the same bound: 64 quick comparisons
   * exhaust the count, a few slow PG answers exhaust the clock.
   */
  identityBudgetStop: 'comparisons' | 'time' | null;
};

/**
 * A stamp inside the window makes a batch a CANDIDATE twin, not a twin:
 * `archived_at` is stamped by three writers (the condensation, the reconcile
 * archival pass #3151-D and the archive-scan heal) and no column records which
 * one wrote it. Measured po-2024 26/11 on `workspace-roo-extensions`: 40
 * candidate pairs, and one local file had TWO candidate batches — 11 rows and 21
 * rows for a file carrying 21 ids — i.e. proximity alone would have swallowed a
 * batch that is a different event. Identity is proven the only way it can be:
 * every message id of the local file is a row of the batch.
 *
 * Cost, measured on the same seat: one file read 7 ms p50 / 23 ms max, one batch
 * read 7 ms p50 / 12 ms max — 40 pairs cost 0.6 s. The cap only bounds a
 * pathological key; past it a pair stays UNCHECKED and both are listed, so the
 * budget never buys a lost batch. One counter for the whole listing, spent on
 * every pair it examines — proven or not — so a run of unprovable pairs eats
 * the budget of the true twins behind them; the listing says the unchecked
 * ones apart from the ones checked and found without proof.
 */
const ARCHIVE_IDENTITY_CHECK_MAX = 64;

/**
 * Wall-clock bound on the identity phase, beside the count. The count alone
 * bounds the NUMBER of comparisons, not the time they take: each one reads a
 * file and asks PG, and a cold or degraded store answers a batch in up to
 * 3 s (the client race in `fetchArchivedDashboardBatch`) — 64 of those is
 * 3+ minutes inside a listing the escalation organ calls every cycle. The
 * clock bounds when a comparison may START; one already started runs to the
 * race, so the phase ends at the deadline plus at most one batch read.
 * Past the deadline the pair stays UNCHECKED (counted with `uncheckedTwins`,
 * listed in addition) — the time budget never buys a lost batch either.
 */
const ARCHIVE_IDENTITY_CHECK_BUDGET_MS = 1500;

/** Says out loud that the PG half did not answer — a partial window, never a silent one. */
function archiveGapNote(gap: ArchivePgGap): string {
  switch (gap) {
    case 'timeout':
      return " [FENÊTRE PARTIELLE : le store PG n'a pas répondu à temps — seuls les fichiers locaux sont listés]";
    case 'error':
      return ' [FENÊTRE PARTIELLE : lecture PG en échec — seuls les fichiers locaux sont listés]';
    case 'no-url':
      return ' [FENÊTRE LOCALE : ce siège n\'a pas de capacité PG — seuls ses fichiers locaux sont listés]';
    default:
      return '';
  }
}

/**
 * #4981 — says the file IS on this seat but its content was not served (stat
 * passes, the read returns ENOENT). The organ keys its « illisible » diagnosis
 * on the phrase « illisible sur ce siège » — change both together.
 */
export const ARCHIVE_UNREADABLE_NOTE =
  ' [fichier listé mais illisible sur ce siège : stat ok, lecture ENOENT — contenu non servi par le client de synchronisation, pas une absence]';

/** Says out loud that the name's stamp lands on several batches — no identity to pick by. */
function archiveAmbiguousNote(ambiguous: number): string {
  return ambiguous > 0
    ? ` [${ambiguous} lots PG tombent dans la fenêtre de cet horodatage — aucun ne peut être identifié sans le contenu du fichier]`
    : '';
}

/**
 * Says the unchecked pairs apart from the refused ones — and which budget
 * stopped the check. Naming the bound matters: 64 comparisons is the plan
 * holding up, 1 500 ms is the store being slow, and an operator reading the
 * listing acts differently on each.
 */
function archiveUncheckedNote(count: number, stop: ArchiveListing['identityBudgetStop']): string {
  const budget = stop === 'time'
    ? `budget de temps d'identité épuisé (${ARCHIVE_IDENTITY_CHECK_BUDGET_MS} ms par listing)`
    : `budget d'identité épuisé (${ARCHIVE_IDENTITY_CHECK_MAX} comparaisons par listing)`;
  return ` [${count} lot(s) PG proche(s) d'un fichier local NON CONTRÔLÉS — ${budget} : identité ni prouvée ni réfutée, listés en plus]`;
}

/**
 * The message ids a LOCAL archive carries, or null when identity cannot be
 * proven from it: no id at all (a format older than the `[msg:]` emission), a
 * header-shaped block without one (a mix cannot be shown to be only the batch's
 * rows), or an unreadable file (a DriveFS husk, a file gone between readdir and
 * read). Same block split and `[msg:]` anchor as the archive reader below.
 */
async function localArchiveMessageIds(archiveDir: string, name: string): Promise<Set<string> | null> {
  let content: string;
  try {
    content = (await fs.readFile(path.join(archiveDir, name), 'utf8')).replace(/\r\n/g, '\n');
  } catch {
    return null;
  }
  const ids = new Set<string>();
  let idless = 0;
  const blocks = content.split(/(?=^### \[)/m).filter(b => b.trim());
  for (const raw of blocks) {
    const block = raw.replace(/\n---\s*$/, '').trim();
    if (!block.startsWith('### [')) continue;
    const header = block.match(/^### \[[^\]]+\]\s+[^|\n]+\|[^|\s\n]+(?: \[[^\]]+\])?\n([\s\S]+)/);
    const id = header?.[1].match(/^\[msg: ([^\]]+)\]/);
    if (id) ids.add(id[1]);
    else idless++;
  }
  return ids.size === 0 || idless > 0 ? null : ids;
}

/**
 * True when a PG batch and a local archive name are proven to tell the same
 * condensation: the file and the batch carry the SAME message ids — every id
 * of the file is a row of the batch, and the batch holds no row the file does
 * not cite. A subset was not enough: a batch that also archives OTHER
 * messages would have been taken for this file's twin and dropped from the
 * listing, losing the rows only it carries (review ms#1934, finding 2).
 * Equal counts are a NECESSARY part of that proof, not a proxy: a batch read
 * truncated by the store's own bound would otherwise pass by subset and lose
 * the tail it never handed over. Measured po-2024 26/11 with this rule in
 * place (real handler, real store, this seat's mirror — 2 454 names, 1 289 ms):
 * 41 candidate pairs, 40 PROVEN, 1 unproven, no budget spent — equality
 * refused none of the twins the subset rule proved. A stamp inside the window
 * is only what makes the pair worth checking; a file without ids, an
 * unreadable file or a batch PG does not hand over prove nothing — the caller
 * then lists both.
 */
async function batchIsProvenTwin(
  key: string,
  batch: { archivedAt: string },
  candidate: string,
  archiveDir: string
): Promise<boolean> {
  const fileIds = await localArchiveMessageIds(archiveDir, candidate);
  if (!fileIds) return false;
  const read = await fetchArchivedDashboardBatch(key, batch.archivedAt);
  if (read.gap !== null || !read.messages || read.messages.length === 0) return false;
  if (read.messages.length !== fileIds.size) return false;
  const batchIds = new Set(read.messages.map(m => m.id));
  return [...fileIds].every(id => batchIds.has(id));
}

/**
 * Listing = this seat's files + the PG batches no local file names. Fail-open:
 * no PG story returns the file listing unchanged — never a smaller window.
 * Synthetic names use the writer's naming rule, so a consumer that dates an
 * archive by its name (check-degraded-escalations) windows them like the rest.
 *
 * A batch is listed under its own name UNLESS a local file is proven to be its
 * twin (the file and the batch carry the same message ids). A batch merely
 * NEAR a file is listed in addition — `archived_at` is stamped by three passes
 * and no column says which, so near is not same (review ms#1934, finding 2, and
 * the coordinator's pre-review: a batch dropped on proximity is a completeness
 * defect). The count of unproven pairs is reported, never hidden, and the
 * pairs no budget ever compared are counted apart from them.
 */
async function listArchivesWithPgBatches(
  key: string,
  localArchives: string[],
  archiveDir: string
): Promise<ArchiveListing> {
  const stampedLocal = localArchives
    .map(name => ({ name, ms: archiveNameStampMs(key, name) }))
    .filter((f): f is { name: string; ms: number } => f.ms !== null);
  const { batches, gap } = await fetchArchivedDashboardBatches(key);
  if (batches.length === 0) {
    return { archives: localArchives, pgOnly: 0, mergedByIdentity: 0, unprovenTwins: 0, uncheckedTwins: 0, shadowedTwins: 0, gap, identityBudgetStop: null };
  }
  const extra: string[] = [];
  const localNames = new Set(localArchives);
  let mergedByIdentity = 0;
  let unprovenTwins = 0;
  let uncheckedTwins = 0;
  let shadowedTwins = 0;
  let checks = 0;
  // The clock bounds when a comparison may START; one already started runs to
  // the client race, so the phase ends at the deadline plus at most one read.
  const deadline = Date.now() + ARCHIVE_IDENTITY_CHECK_BUDGET_MS;
  // First budget that ran out wins: once the clock has passed, every pair
  // behind it is unchecked for the same reason, and the count never gets to
  // speak again. Reported so the listing says which bound held.
  let identityBudgetStop: ArchiveListing['identityBudgetStop'] = null;
  for (const batch of batches) {
    const batchMs = Date.parse(batch.archivedAt);
    if (Number.isNaN(batchMs)) continue;
    const candidates = stampedLocal.filter(f => batchMatchesNameStamp(batchMs, f.ms));
    let proven = false;
    let compared = true;
    for (const candidate of candidates) {
      // Past a budget the pair stays UNCHECKED: listed twice, not lost. Not the
      // same thing as checked-and-refused — a batch compared only in part has
      // an identity nobody settled, and is counted with the unchecked.
      if (identityBudgetStop === null) {
        if (Date.now() >= deadline) identityBudgetStop = 'time';
        else if (checks >= ARCHIVE_IDENTITY_CHECK_MAX) identityBudgetStop = 'comparisons';
      }
      if (identityBudgetStop !== null) {
        compared = false;
        break;
      }
      checks += 1;
      if (await batchIsProvenTwin(key, batch, candidate.name, archiveDir)) {
        proven = true;
        break;
      }
    }
    if (proven) {
      mergedByIdentity += 1;
      continue;
    }
    const name = archiveNameForBatch(key, batch.archivedAt);
    if (candidates.length > 0) {
      // Near but not proven: listed IN ADDITION — unless the name it would take
      // already exists locally. The read path serves a readable file for that
      // name, so the batch's rows would be unreachable under it; counted and
      // said, rather than a duplicate name pretending to be a second archive.
      if (name && localNames.has(name)) {
        shadowedTwins += 1;
        continue;
      }
      if (compared) unprovenTwins += 1;
      else uncheckedTwins += 1;
    }
    if (name) extra.push(name);
  }
  if (extra.length === 0) {
    return { archives: localArchives, pgOnly: 0, mergedByIdentity, unprovenTwins, uncheckedTwins, shadowedTwins, gap, identityBudgetStop };
  }
  // Same order rule as the file listing: the stamp sorts chronologically.
  return {
    archives: [...localArchives, ...extra].sort().reverse(),
    // The unchecked are near a file too, so they are not « without a local file ».
    pgOnly: extra.length - unprovenTwins - uncheckedTwins,
    mergedByIdentity,
    unprovenTwins,
    uncheckedTwins,
    shadowedTwins,
    gap,
    identityBudgetStop,
  };
}

/**
 * A name this seat cannot read, served from its PG batch. `data` null → the
 * caller keeps today's answer (the file-only behaviour); `gap` says whether PG
 * was even asked and answered; `ambiguous` counts the batches the name's stamp
 * cannot choose between.
 */
async function readArchiveFromPg(
  key: string,
  archiveFile: string
): Promise<{
  data: { key: string; archivedAt: string; messageCount: number; messages: IntercomMessage[] } | null;
  gap: ArchivePgGap;
  ambiguous: number;
}> {
  const nameStampMs = archiveNameStampMs(key, archiveFile);
  // Not a name the writer produces (fork copies, `-wt-cleanup-…`, `pre-merge`):
  // PG has nothing to say about it, and neither did the code before this grain.
  if (nameStampMs === null) return { data: null, gap: null, ambiguous: 0 };
  const { batches, gap } = await fetchArchivedDashboardBatches(key);
  if (gap !== null) return { data: null, gap, ambiguous: 0 };
  const stamped = batches
    .map(b => ({ batch: b, ms: Date.parse(b.archivedAt) }))
    .filter(({ ms }) => !Number.isNaN(ms));
  // #4947: the listing names a batch no local file names by the writer's rule
  // (`archiveNameForBatch`), so such a name must read back to THAT batch, however
  // many others its window holds — refusing it made a listed name unreadable and
  // held the escalation organ at exit 1 on every seat. Only a unique exact match
  // counts; two batches in the same second fall through to the window and refuse.
  const named = stamped.filter(({ batch }) => archiveNameForBatch(key, batch.archivedAt) === archiveFile);
  const candidates = named.length === 1
    ? named
    : stamped
      .filter(({ ms }) => batchMatchesNameStamp(ms, nameStampMs))
      .sort((a, b) => Math.abs(a.ms - nameStampMs) - Math.abs(b.ms - nameStampMs));
  // Measured po-2024 26/11: a name CAN sit inside the window of two batches — a
  // reconcile archival pass stamps `archived_at` minutes after the condensation
  // (11 rows beside a 21-id file). With no content here there is no id to choose
  // by, and serving the nearest would hand another event's messages under this
  // name: refuse, and say how many candidates there were.
  if (candidates.length === 0) return { data: null, gap: null, ambiguous: 0 };
  if (candidates.length > 1) return { data: null, gap: null, ambiguous: candidates.length };
  const batch = candidates[0].batch;
  const read = await fetchArchivedDashboardBatch(key, batch.archivedAt);
  if (read.gap !== null || !read.messages || read.messages.length === 0) {
    return { data: null, gap: read.gap, ambiguous: 0 };
  }
  return {
    data: { key, archivedAt: batch.archivedAt, messageCount: read.messages.length, messages: read.messages },
    gap: null,
    ambiguous: 0,
  };
}

/**
 * #5295 — `user_questions` : la vue transverse des questions posées au user.
 *
 * Une VUE, pas un état : l'entrée `ASK-USER` de chaque lane reste l'unique
 * état (doctrine #4821), cette action n'écrit rien. Elle appelle le collecteur
 * (`collect_open_user_questions.py --json`) et ne fait que reformater sa
 * sortie — un seul parseur (décision `myia-ai-01` du 12/12, chemin (a)).
 *
 * Fail-closed comme les autres lectures du store : python absent, collecteur
 * introuvable, délai dépassé, exit ≠ 0 ou sortie illisible rendent
 * `success:false` avec la cause nommée dans `userQuestionsDegraded` — jamais
 * une liste vide qui se lirait « zéro question ». La provenance servie (store
 * PG ou miroir G:) est celle que le collecteur rapporte ; un repli ne se lit
 * jamais comme une vue complète.
 */
async function handleUserQuestions(args: DashboardArgs, requestEcho: DashboardRequestEcho): Promise<DashboardResult> {
  const outcome = await collectUserQuestions();
  const base = {
    action: 'user_questions',
    key: 'global',
    type: 'global',
    request: requestEcho,
  };
  if (outcome.kind === 'degraded') {
    const degraded = outcome.degraded;
    logger.warn('[user_questions] vue NON servie', {
      cause: degraded.cause,
      elapsedMs: degraded.elapsedMs,
      exitCode: degraded.exitCode,
    });
    return {
      ...base,
      success: false,
      userQuestionsDegraded: degraded,
      message: `user_questions NON servi — ${degraded.detail}`,
    };
  }
  const view = outcome.view;
  // #5342 — la lecture est bornée (`maxChars`, 16 000 par défaut) et reprend par
  // `lanesFrom`. Le bloc de coupe précède la vue : une sortie coupée garde ses
  // premières clés (#5042). Il n'existe que quand la réponse porte moins que
  // toute la liste.
  const page = pageUserQuestionsView(view, args);
  const cut = page.truncation;
  return {
    ...base,
    success: true,
    ...(cut ? { truncation: cut } : {}),
    userQuestions: page.view,
    message: summarizeUserQuestionsView(page.view)
      + (cut ? ` Lecture bornée : ${describeUserQuestionsTruncation(cut, args.lanesFrom)}` : ''),
  };
}

/**
 * #5960 — the prose twin of `pgCensusStep` / `pgCensusPredicate`: which step
 * of the census read was running when its window closed. Empty when no step
 * is known (any reason other than a lost window).
 */
function censusLostStepNote(step: CensusStep | undefined, predicate: CensusPredicate | null | undefined): string {
  if (step === undefined) return '';
  const on = predicate === 'index'
    ? ", sur les index de la migration 014"
    : predicate === 'before' ? ", sur le prédicat d'avant la migration" : "";
  if (step === 'connection') {
    // A connection that dies under the statement leaves the predicate known.
    return predicate === null || predicate === undefined
      ? " Étape perdue : la connexion."
      : ` Étape perdue : la connexion, pendant l'énoncé du census${on}.`;
  }
  if (step === 'probe') return " Étape perdue : la sonde des index — l'énoncé n'a pas été envoyé.";
  return ` Étape perdue : l'énoncé du census${on}.`;
}

/**
 * #5002 — `census` : the archived journal rows carrying the asked tags.
 *
 * The escalation organ is stateless: it reads the live intercom plus the
 * condensation archives of the last 48 h. A `[DEGRADED]` whose last copy lives
 * in an older archive left that window unread — no longer counted, no longer
 * rung — and nothing said so (roo-extensions #5002). The journal is the
 * permanent record behind that sliding window: one query answers for rows of
 * ANY age, where the archive pass pays ~1 100 reads per run to see 48 h.
 *
 * Fail-closed like every store read here (#3459): a census PG could not answer
 * is `success:false` with the reason in `pgCensusWindow` — never a shorter
 * list that would read as « no other declaration ». What an unserved census
 * means for a verdict is the caller's decision, not this handler's.
 *
 * #5960 — a census that lost its window also says which step was running and
 * which predicate the statement was sent on (`pgCensusStep`,
 * `pgCensusPredicate`, and the same in `message`).
 */
async function handleCensus(args: DashboardArgs, requestEcho: DashboardRequestEcho): Promise<DashboardResult> {
  const tags = (args.tags ?? []).map(t => t.trim()).filter(Boolean);
  const type = args.type ?? '';
  const key = args.type
    ? buildDashboardKey(args.type, args.machineId ?? getLocalMachineId(), args.workspace ?? getLocalWorkspaceId())
    : '';
  const since = args.since?.trim() || null;
  if (since !== null && Number.isNaN(Date.parse(since))) {
    return {
      success: false,
      action: 'census',
      key,
      type,
      request: requestEcho,
      message: `census refusé : 'since' n'est pas une date ISO-8601 lisible ('${since}')`,
    };
  }
  const unserved = (
    gap: ArchivePgGap,
    step?: CensusStep,
    predicate?: CensusPredicate | null,
  ): DashboardResult => {
    // #5960 — where the read was when its window closed; absent on any other reason.
    const lost = gap === 'timeout' && step !== undefined ? step : undefined;
    return {
      success: false,
      action: 'census',
      key,
      type,
      request: requestEcho,
      pgCensusWindow: gap ?? 'error',
      ...(lost !== undefined ? { pgCensusStep: lost, pgCensusPredicate: predicate ?? null } : {}),
      message: `census NON servi (${gap ?? 'sans réponse'}) — le journal PG n'a pas répondu pour les tags `
        + `[${tags.join(', ')}] : aucune liste partielle n'est servie (#5002).`
        + censusLostStepNote(lost, predicate),
    };
  };
  const scope = `${since ? ` depuis ${since}` : ''}${key ? ` dans '${key}'` : ' (tous dashboards)'}`;
  // #5042 — counts only: the same rows, no body travels.
  if (args.aggregate === true) {
    const { counts, gap, step, predicate } = await fetchTaggedDashboardCounts(tags, since, key || null);
    if (gap !== null || counts === null) return unserved(gap, step, predicate);
    return {
      success: true,
      action: 'census',
      key,
      type,
      request: requestEcho,
      messageCount: counts.total,
      pgCensusWindow: 'complete',
      leadingTokens: true,
      message: `${counts.total} message(s) archivé(s) porte(nt) un des tags [${tags.join(', ')}]`
        + ` (en tag ou en jeton de tête du corps)${scope} — comptes seuls (aggregate), aucun corps servi`,
      censusCounts: counts,
    };
  }
  const { messages, gap, step, predicate } = await fetchTaggedDashboardMessages(tags, since, key || null);
  if (gap !== null || messages === null) return unserved(gap, step, predicate);
  const page = selectCensusPage(messages, args.maxChars);
  const cut = page.truncation;
  // #5042 — the summary fields BEFORE the rows: a 30-day census of `global` is
  // 4.86 MB, the tool output is cut at 300 000 characters, and a count placed
  // after the rows was cut with them.
  return {
    success: true,
    action: 'census',
    key,
    type,
    request: requestEcho,
    messageCount: messages.length,
    pgCensusWindow: 'complete',
    // #5342 — absent from a cut answer: a reader that does not know `truncation` (the
    // escalation organ of a seat that has not pulled yet) requires this field, and then
    // says « census not served » instead of counting a part as the whole.
    ...(cut ? { truncation: cut } : { leadingTokens: true }),
    message: `${messages.length} message(s) archivé(s) porte(nt) un des tags [${tags.join(', ')}]`
      + ` (en tag ou en jeton de tête du corps)${scope} — journal PG lu en une requête`
      + (cut
        ? `. Lecture bornée : les ${cut.servedMessages} plus ancien(s) servi(s) (${cut.servedChars} caractères,`
          + ` plafond ${cut.budgetChars}), ${cut.newerOmitted} plus récent(s) hors de cette réponse.`
          + ` Suite : même appel avec since: "${cut.resume.since}". Comptes seuls : aggregate: true. Tout servir : maxChars: 0.`
        : ''),
    messages: page.messages,
  };
}

async function handleReadArchive(key: string, args: DashboardArgs, requestEcho: DashboardRequestEcho): Promise<DashboardResult> {
  // #3459: fail-closed. Le mkdir récursif ci-dessous recréerait la racine du store
  // et rendrait `existsSync(sharedPath)` vrai pour toutes les autres gardes.
  try {
    assertSharedStoreAccessible();
  } catch (err) {
    return {
      success: false,
      action: 'read_archive',
      key,
      type: args.type ?? '',
      request: requestEcho,
      archives: [],
      message: (err as Error).message
    };
  }

  const archiveDir = getArchiveDir();
  ensureStoreSubdir(getSharedStatePath(), 'dashboards', 'archive');

  if (!args.archiveFile) {
    // Lister toutes les archives pour cette clé
    try {
      const files = await fs.readdir(archiveDir);
      const keyPrefix = key + '-';
      const localArchives = files
        .filter(f => f.startsWith(keyPrefix) && f.endsWith('.md'))
        .sort()
        .reverse(); // Plus récents en premier
      // #4131 residual : un lot archivé par un AUTRE siège n'a pas de .md ici
      // — le listing le nomme quand même (listArchivesWithPgBatches), et dit
      // quand PG n'a pas répondu au lieu de laisser croire à une fenêtre pleine.
      // Un lot n'est retiré que si un fichier local est PROUVÉ son jumeau (ids) ;
      // proche mais non prouvé, il est listé EN PLUS et compté.
      const { archives, pgOnly, mergedByIdentity, unprovenTwins, uncheckedTwins, shadowedTwins, gap, identityBudgetStop } =
        await listArchivesWithPgBatches(key, localArchives, archiveDir);
      const page = selectArchiveNames(archives, args.maxChars);
      const cut = page.truncation;
      return {
        success: true,
        action: 'read_archive',
        key,
        type: args.type ?? '',
        request: requestEcho,
        ...(cut ? { truncation: cut } : {}),
        archives: page.archives,
        pgArchiveWindow: gap ?? 'complete',
        // Which identity budget ran out (null = none did) — the witness that
        // the listing bounded itself, without reading 64 log lines to find out.
        identityBudgetStop,
        message: `${archives.length} archive(s) trouvée(s) pour '${key}'`
          + (pgOnly > 0 ? ` (dont ${pgOnly} sans fichier local, servies par PG)` : '')
          + (mergedByIdentity > 0
            ? ` [${mergedByIdentity} lot(s) PG jumeaux d'un fichier local (identité prouvée par les ids de message), listés une seule fois]`
            : '')
          + (unprovenTwins > 0
            ? ` [${unprovenTwins} lot(s) PG proche(s) d'un fichier local sans preuve d'identité — listés en plus, jamais écartés]`
            : '')
          + (uncheckedTwins > 0 ? archiveUncheckedNote(uncheckedTwins, identityBudgetStop) : '')
          + (shadowedTwins > 0
            ? ` [${shadowedTwins} lot(s) PG proche(s) d'un fichier local portent son nom sans preuve d'identité — non atteignables par ce nom]`
            : '')
          + archiveGapNote(gap)
          + (cut
            ? ` Lecture bornée : les ${cut.servedArchives} plus récente(s) listée(s), ${cut.olderOmitted} plus ancienne(s)`
              + ` hors de cette réponse. Toute la liste : maxChars: 0.`
            : '')
      };
    } catch (error) {
      // #4643 : un readdir en échec n'est PAS « aucune archive » — la liste
      // VIDE légitime passe déjà par le try (0 archive(s) trouvée(s)). Servir
      // success:true/[] ici rendait l'échec de listing indistinguable d'une
      // absence, et le consommateur fail-closed (check-degraded-escalations)
      // ne pouvait pas voir sa « fenêtre d'archives AVEUGLE ».
      return {
        success: false,
        action: 'read_archive',
        key,
        type: args.type ?? '',
        request: requestEcho,
        message: `Impossible de lister les archives de '${key}' (${(error as Error).message})`
      };
    }
  }

  // Lire une archive spécifique (format Markdown)
  const archivePath = path.join(archiveDir, args.archiveFile);
  try {
    const content = (await fs.readFile(archivePath, 'utf8')).replace(/\r\n/g, '\n');

    // Parser le frontmatter
    const frontmatterMatch = content.match(/^---\n([\s\S]+?)\n---/);
    if (!frontmatterMatch) {
      throw new ArchiveHuskError(`Format archive invalide: frontmatter manquant dans ${archivePath}`);
    }

    const archiveFrontmatter = yaml.load(frontmatterMatch[1]) as {
      type: string;
      originalKey: string;
      archivedAt: string;
      messageCount: number;
    };

    // Extraire les messages intercom (#5015 : parseur partagé avec le rejeu)
    const markdownContent = content.slice(frontmatterMatch[0].length);
    const messages = parseArchiveMessagesFromMarkdown(markdownContent);

    return {
      success: true,
      action: 'read_archive',
      key,
      type: args.type ?? '',
      request: requestEcho,
      archiveData: {
        key: archiveFrontmatter.originalKey,
        archivedAt: archiveFrontmatter.archivedAt,
        messageCount: archiveFrontmatter.messageCount,
        messages
      },
      message: `Archive '${args.archiveFile}' lue (${archiveFrontmatter.messageCount} messages)`
    };
  } catch (error) {
    const enoent = (error as NodeJS.ErrnoException).code === 'ENOENT';
    // #4131 residual : un nom que ce siège ne peut pas lire — fichier absent,
    // ou coque sans frontmatter (placeholder DriveFS non hydraté, la classe
    // exit 1 de #4796) — peut nommer un lot que PG tient. Même enveloppe
    // `archiveData` qu'une lecture fichier ; pas de lot → la réponse
    // d'aujourd'hui, plus la raison quand la fenêtre PG était partielle.
    let gap: ArchivePgGap = null;
    let ambiguous = 0;
    if (enoent || error instanceof ArchiveHuskError) {
      const fromPg = await readArchiveFromPg(key, args.archiveFile);
      gap = fromPg.gap;
      ambiguous = fromPg.ambiguous;
      if (fromPg.data) {
        return {
          success: true,
          action: 'read_archive',
          key,
          type: args.type ?? '',
          request: requestEcho,
          archiveData: fromPg.data,
          pgArchiveWindow: 'complete',
          message: `Archive '${args.archiveFile}' lue depuis PG (${fromPg.data.messageCount} messages)`
        };
      }
    }
    if (enoent) {
      // #4981 : ENOENT ne dit pas lequel des deux gestes a échoué. Sur G:
      // (DriveFS), un nom listé peut passer `stat` et l'ouverture puis rendre
      // ENOENT à la LECTURE — contenu non servi, pas fichier absent (ai-01
      // 28/11 : 1 215 archives, mêmes comptes 12:29Z et 12:56Z). La réponse le
      // dit : sinon l'organe d'escalade conclut « absente du miroir » et envoie
      // chercher une archive qui est là. « introuvable » reste en tête pour les
      // consommateurs qui ne connaissent que cette signature.
      const unreadable = await fs.stat(archivePath).then(st => st.isFile(), () => false);
      return {
        success: false,
        action: 'read_archive',
        key,
        type: args.type ?? '',
        request: requestEcho,
        // Absent de la poche PG : le motif de fenêtre partielle dit que
        // « introuvable » vaut pour ce que PG a pu montrer, pas pour la flotte.
        ...(gap !== null ? { pgArchiveWindow: gap } : {}),
        ...(unreadable ? { localFile: 'unreadable' as const } : {}),
        message: `Archive '${args.archiveFile}' introuvable${unreadable ? ARCHIVE_UNREADABLE_NOTE : ''}${archiveAmbiguousNote(ambiguous)}${archiveGapNote(gap)}`
      };
    }
    if (error instanceof ArchiveHuskError && (gap !== null || ambiguous > 0)) {
      // Illisible ET PG muet (ou plusieurs lots candidats) : la cause n'est pas
      // « archive vide » seule, et un consommateur qui ne voit que « frontmatter
      // manquant » conclurait à un transport sain (classe exit 1 de #4796).
      throw new ArchiveHuskError(`${(error as Error).message}${archiveAmbiguousNote(ambiguous)}${archiveGapNote(gap)}`);
    }
    throw error;
  }
}

// === #1935 Cluster B: refresh handler (update a rejoint le chemin v3 commun, #3549) ===

async function handleRefresh(
  args: DashboardArgs,
  requestEcho: DashboardRequestEcho
): Promise<DashboardResult> {
  const { roosyncRefreshDashboard } = await import('./refresh-dashboard.js');
  const result = await roosyncRefreshDashboard({
    baseline: args.baseline,
    outputDir: args.outputDir
  });
  return {
    success: result.success,
    action: 'refresh',
    key: 'mcp-inventory',
    type: 'inventory',
    request: requestEcho,
    data: result as unknown as Partial<Dashboard>,
    message: result.success
      ? `Dashboard MCP rafraîchi: ${result.metrics.totalMachines} machines`
      : `Erreur rafraîchissement: ${(result as any).message ?? 'unknown'}`
  };
}

/**
 * #3549 Option A — update v3 create-or-replace.
 *
 * Même contrat que write/append : clé dérivée par buildDashboardKey (le
 * routage principal l'a déjà calculée), verrou append cross-process pour le
 * read-modify-write, dual-write fichier + PostgreSQL via writeDashboardFile,
 * garde anti-fork #3482 et garde store #3459 héritées gratuitement.
 *
 * Sémantique create-or-replace : un dashboard absent est créé avec le contenu
 * fourni (mode ignoré — il n'y a rien à fusionner) ; un dashboard existant
 * voit sa section ciblée fusionnée selon mode. Les sections legacy
 * machine/global/decisions/metrics du DASHBOARD.md monolithique n'existent
 * pas dans le store v3 : elles sont rejetées avec guidage, sans fallback.
 */
async function handleUpdate(
  key: string,
  args: DashboardArgs,
  createIfNotExists: boolean,
  requestEcho: DashboardRequestEcho
): Promise<DashboardResult> {
  const section = args.section ?? 'status';
  if (section === 'pinned') {
    return handleUpdatePinned(key, args, createIfNotExists, requestEcho);
  }
  if (section !== 'status') {
    if (section === 'intercom') {
      throw new Error(
        "action=update ne cible pas la section intercom : l'intercom v3 est append-only (action=append crée les messages, la condensation est le seul retrait)."
      );
    }
    throw new Error(
      `action=update cible les sections v3 (section='status' par défaut). ` +
      `La section '${section}' n'existe pas dans le store v3 : machine/global/decisions/metrics ` +
      `étaient des titres du DASHBOARD.md monolithique legacy, retiré. ` +
      `Utiliser type=global|machine|workspace + section=status pour éditer le statut du dashboard correspondant.`
    );
  }
  if (!args.content) {
    throw new Error('content est requis pour action=update');
  }

  const mode = args.mode ?? 'replace';
  // #5236 — without `author`, the stamp is the seat that CALLS (machine and
  // workspace of this process), never the dashboard being written to: a lane
  // posting on another lane's dashboard must not sign as that lane.
  const author: Author = args.author ?? {
    machineId: getLocalMachineId(),
    workspace: getLocalWorkspaceId()
  };
  const content = args.content;

  // #3459 (parité write) : refuser de créer un dashboard fantôme quand le
  // magasin est absent — l'écriture atterrirait dans un store injoignable.
  try {
    assertSharedStoreAccessible();
  } catch (err) {
    return {
      success: false,
      action: 'update',
      key,
      type: args.type!,
      request: requestEcho,
      message: (err as Error).message
    };
  }

  // Read-modify-write sous le verrou append cross-process — sans lui, un
  // append concurrent entre le read et le write serait écrasé (même classe
  // de perte que #3205/#1033, parité write).
  let notFound = false;
  let dashboard: Dashboard | null = null;
  const holder: CondenseLockInfo = {
    machineId: author.machineId,
    workspace: author.workspace,
    pid: process.pid,
    acquiredAt: new Date().toISOString()
  };
  await withAppendLock(key, holder, async () => {
    let current = await readDashboardFile(key);
    let created = false;
    if (!current) {
      if (!createIfNotExists) {
        notFound = true;
        return;
      }
      current = createEmptyDashboard(args.type!, key, author);
      created = true;
    }
    const existing = current.status.markdown;
    // Create-or-replace : sur création, le contenu fourni EST la section —
    // fusionner avec le placeholder '*Aucun contenu.*' n'a pas de sens.
    let merged: string;
    if (created || mode === 'replace') {
      merged = content;
    } else if (mode === 'append') {
      merged = `${existing}\n\n${content}`;
    } else {
      merged = `${content}\n\n${existing}`;
    }
    const updated: Dashboard = {
      ...current,
      lastModified: new Date().toISOString(),
      lastModifiedBy: author,
      status: {
        markdown: merged,
        lastDiffCommit: current.status.lastDiffCommit
      }
    };
    await writeDashboardFile(key, updated);
    dashboard = updated;
  });

  if (notFound || !dashboard) {
    return {
      success: false,
      action: 'update',
      key,
      type: args.type!,
      request: requestEcho,
      message: `Dashboard '${key}' introuvable et createIfNotExists=false`
    };
  }

  // #1791 (parité write) : auto-register heartbeat, fire-and-forget
  recordRooSyncActivityAsync('dashboard-write', { key, type: args.type, action: 'update' });

  // #5143 — an `update` of the status that carries the total past the
  // condensation threshold arms the same detached pass as an append, with the
  // same locks (condense lock, dead-pass relaunch, #2464 hash skip). The
  // trigger used to live in handleAppend alone: a status growing by `update`
  // could reach the cap without any archive (machine-myia-po-2027, 97.7 % for
  // 72 h, 05/12 — its status had grown to 13 990 chars, 0 archive).
  let condensationArm: SweepArmResult | undefined;
  if (estimateDashboardSize(dashboard) >= PREEMPTIVE_CONDENSE_THRESHOLD_BYTES) {
    condensationArm = await sweepArmCondensePass(key, {
      machineId: author.machineId,
      workspace: author.workspace,
      pid: process.pid,
      acquiredAt: new Date().toISOString()
    });
  }
  const condensationStalled: 'lock-held' | 'unchanged-hash' | undefined =
    condensationArm && !condensationArm.armed
      && (condensationArm.reason === 'lock-held' || condensationArm.reason === 'unchanged-hash')
      ? condensationArm.reason
      : undefined;
  const condensationNote = condensationArm
    ? (condensationArm.armed
        ? ` — au-dessus du seuil de condensation (${Math.round(PREEMPTIVE_CONDENSE_THRESHOLD_BYTES / 1024)} Ko) : passe détachée planifiée (#5143), issue au journal de l'hôte`
        : ` — au-dessus du seuil de condensation : passe NON lancée — ${sweepArmRefusalText(condensationArm)}`)
    : '';

  return {
    success: true,
    action: 'update',
    key,
    type: args.type!,
    request: requestEcho,
    sizes: buildSizes(dashboard),
    ...(condensationArm?.armed ? { condensationDeferred: true as const } : {}),
    ...(condensationStalled ? { condensationStalled } : {}),
    message: `Section 'status' mise à jour (${mode}) pour dashboard '${key}'${condensationNote}`
  };
}

/**
 * #5148 — write (or remove) the caller lane's pinned block.
 *
 * A block always replaces as a whole (it is a declaration, not a log), so
 * `mode` other than 'replace' is refused rather than silently interpreted.
 * `content: ''` removes the block (a newer empty head row), leaving the trace.
 * Caps are the writer's business (transaction + advisory lock); this handler
 * only masks the content — a pinned block never traverses writeDashboardFile,
 * the usual redaction choke point (#3584), so masking happens here.
 */
async function handleUpdatePinned(
  key: string,
  args: DashboardArgs,
  createIfNotExists: boolean,
  requestEcho: DashboardRequestEcho
): Promise<DashboardResult> {
  const refuse = (message: string, extra?: Partial<DashboardResult>): DashboardResult => ({
    success: false,
    action: 'update',
    key,
    type: args.type!,
    request: requestEcho,
    ...extra,
    message
  });

  const mode = args.mode ?? 'replace';
  if (mode !== 'replace') {
    return refuse(
      `Un bloc épinglé se remplace EN ENTIER : mode='${mode}' est refusé (#5148). ` +
      `Envoyer le contenu complet en mode='replace' (défaut), ou content='' pour retirer le bloc.`
    );
  }
  // `content: ''` is the removal — undefined is a caller mistake, not a removal.
  if (args.content === undefined) {
    throw new Error('content est requis pour action=update (section="pinned") — une chaîne vide retire le bloc');
  }

  // #3459/#4293 — pinned state is PG-only: an absent G: mount does not block
  // the write when PG can serve it (same relaxation as the read path).
  const storeAccessible = isSharedPathAccessible();
  if (storeAccessible || !getDashboardPgReader()) {
    try {
      assertSharedStoreAccessible();
    } catch (err) {
      return refuse((err as Error).message);
    }
  }

  // #5236 — without `author`, the stamp is the seat that CALLS (machine and
  // workspace of this process), never the dashboard being written to: a lane
  // posting on another lane's dashboard must not sign as that lane.
  const author: Author = args.author ?? {
    machineId: getLocalMachineId(),
    workspace: getLocalWorkspaceId()
  };
  // The block belongs to the `author` lane (already gated by
  // assertStampsMachine for a non-local machine — update is a stamping action).
  const lane = `${author.machineId}:${author.workspace}`;
  const caps = pinnedCaps(MAX_DASHBOARD_SIZE_BYTES);
  const raw = args.content;
  const content = maskSecretText(raw);
  if (content !== raw) {
    logger.warn('[DASHBOARD-REDACTION] secret masqué à la publication (#3584, pinned)', { key, lane });
  }
  // #5704 — a block names its lane on its first line by convention. On 23/12,
  // nanoclaw's block landed in roo-extensions' slot and its four open questions
  // vanished without a word: a block replaces as a whole. A block that names
  // ANOTHER lane than the one whose slot it would replace (author, or the
  // calling seat) is refused before anything is written.
  const laneMachines = [getLocalMachineId(), author.machineId];
  const namedLane = pinnedBlockNamedLane(content, laneMachines, author.workspace);
  const targetMachine = normalizeAuthorMachineId(author.machineId, laneMachines);
  if (
    namedLane
    && (!targetMachine.ok
      || targetMachine.value !== namedLane.machineId
      || namedLane.workspace.toLowerCase() !== author.workspace.trim().toLowerCase())
  ) {
    return refuse(
      `Bloc REFUSÉ (#5704) : sa première ligne nomme la lane « ${namedLane.machineId}:${namedLane.workspace} », ` +
      `mais il aurait remplacé le bloc de « ${lane} » (author, ou le siège appelant). Rien n'a été écrit. ` +
      `Pour écrire le bloc de cette lane, passer author={"machineId":"${namedLane.machineId}","workspace":"${namedLane.workspace}"} ; ` +
      `si le bloc est bien celui de ${lane}, corriger sa première ligne.`
    );
  }
  // The actor is tagged only when it writes on behalf of a lane that is not
  // its own. #5236: without `author` the author IS this seat, so no tag — the
  // comparison used to read the TARGET dashboard and, now that the default
  // author is the caller, would have tagged a lane as its own actor.
  const actorTag = author.machineId !== getLocalMachineId() || author.workspace !== getLocalWorkspaceId()
    ? `actor:${getLocalMachineId()}:${getLocalWorkspaceId()}`
    : undefined;

  const write = () => writePinnedBlock({
    dashboardKey: key,
    machine: author.machineId,
    workspace: author.workspace,
    content,
    actorTag,
    caps
  });

  let outcome = await write();

  // The block hangs from the key: create the empty dashboard through the
  // normal path (row + PG sync + file), then retry the block once.
  if (!outcome.ok && outcome.reason === 'dashboard-absent') {
    if (!createIfNotExists) {
      return refuse(`Dashboard '${key}' introuvable et createIfNotExists=false`);
    }
    const holder: CondenseLockInfo = {
      machineId: author.machineId,
      workspace: author.workspace,
      pid: process.pid,
      acquiredAt: new Date().toISOString()
    };
    await withAppendLock(key, holder, async () => {
      const current = await readDashboardFile(key);
      if (current) return;
      await writeDashboardFile(key, createEmptyDashboard(args.type!, key, author));
    });
    outcome = await write();
  }

  const pinnedUpdate = {
    reason: outcome.reason,
    blockBytes: outcome.blockBytes,
    dashboardBytes: outcome.dashboardBytes,
    detail: outcome.detail
  };

  if (!outcome.ok) {
    const detail = outcome.detail ?? '';
    const message = outcome.reason === 'cap-block'
      ? `Bloc REFUSÉ (#5148) : ${detail}. Raccourcir le bloc (ou relever ROOSYNC_PINNED_BLOCK_MAX_BYTES) puis réessayer — rien n'a été écrit.`
      : outcome.reason === 'cap-dashboard'
        ? `Bloc REFUSÉ (#5148) : ${detail}. Les blocs épinglés de '${key}' saturent le budget — retirer ou raccourcir celui d'une autre lane (ou relever ROOSYNC_PINNED_DASHBOARD_MAX_BYTES) puis réessayer — rien n'a été écrit.`
        : outcome.reason === 'retired-skip'
          ? `Bloc REFUSÉ (#5148) : ${detail}. Un dashboard retiré par merge (#3782) n'accepte plus d'écriture — écrire sur la cible de la fusion.`
          : outcome.reason === 'disabled'
            ? `Bloc REFUSÉ (#5148) : les blocs épinglés vivent uniquement dans PostgreSQL et cet hôte n'a pas de moitié PG (UNIFIED_STORE_PG_URL absent, ou UNIFIED_STORE_DUAL_WRITE off). Aucune écriture.`
            // ms#2097 review (po-2027, minor): the retry above skips the creation
            // when the FILE exists, so a file without its PG row lands here twice.
            : outcome.reason === 'dashboard-absent'
              ? `Bloc NON écrit (#5148) : le fichier de '${key}' existe sur ce siège mais PostgreSQL n'en a pas la ligne (magasin restauré, partition). Remède : une écriture ordinaire du dashboard (update section:"status") republie la ligne depuis le fichier, puis réessayer le bloc — rien n'a été écrit.`
              : `Bloc NON écrit (#5148) : ${outcome.reason}${detail ? ` — ${detail}` : ''}.`;
    return refuse(message, { pinnedUpdate });
  }

  // #1791 (parité write) : auto-register heartbeat, fire-and-forget
  recordRooSyncActivityAsync('dashboard-write', { key, type: args.type, action: 'update', section: 'pinned' });

  const view = outcome.heads ? toPinnedView(outcome.heads, caps) : null;
  // #5057 — an update answers with the caller's OWN block plus the totals, never
  // the blocks of the other lanes (each write used to re-send ~12 KB of them).
  const ownBlocks = view
    ? view.blocks.filter(b => isCallerBlock(b, author.machineId, author.workspace))
    : [];
  const counts = view
    ? `${view.blocks.length} bloc(s), ${view.dashboardBytes}/${caps.maxDashboardBytes} o`
    : `${outcome.blockBytes ?? 0} o`;
  const verb = outcome.reason === 'unchanged'
    ? 'inchangé (aucune écriture)'
    : content === '' ? 'retiré' : 'écrit';

  return {
    success: true,
    action: 'update',
    key,
    type: args.type!,
    request: requestEcho,
    ...(view ? { pinned: ownBlocks, pinnedCount: view.blocks.length } : {}),
    pinnedUpdate,
    message: `Bloc épinglé ${verb} pour '${lane}' sur '${key}' (${counts}).`
  };
}
