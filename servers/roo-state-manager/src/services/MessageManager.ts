/**
 * Service de gestion de messagerie inter-agents RooSync
 * 
 * Gère l'envoi, la réception et l'archivage de messages structurés
 * au format JSON entre machines dans l'écosystème RooSync.
 * 
 * @module MessageManager
 * @version 1.0.0
 */

import { existsSync, promises as fs, readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync } from 'fs';
import { join, dirname, basename } from 'path';
import { tmpdir } from 'os';
import { createHash } from 'crypto';
import { createLogger } from '@vibesync/core/utils/logger';
import { ensureStoreSubdir, isSharedPathAccessible, tryGetSharedStatePath, SharedStoreInaccessibleError, type SharedStoreInaccessibleCause } from '../utils/shared-state-path.js';
import { withReadTimeout } from '../utils/with-read-timeout.js';
import { MessageManagerError, MessageManagerErrorCode } from '@vibesync/core/types/errors';
import { parseMachineWorkspace, matchesRecipient, matchesMachineTarget, getLocalMachineId, getLocalWorkspaceId, normalizeWorkspaceId, canonicalizeFullId, isMachineWideTarget, perReaderStatus } from '../utils/message-helpers.js';
import { applyReadTracking } from '../utils/read-tracking.js';
import { maskSecretTextForPublication } from '@vibesync/core/utils/secret-redaction';
// Safe as a static import: AttachmentManager pulls fs/path/crypto/logger plus the
// unified-store gate modules (#3151 §7.5.2), whose MessageManager references are
// type-only — it cannot re-enter the cycle documented below.
import { AttachmentManager } from './roosync/AttachmentManager.js';
// #3151 Phase A/A.2 — RooSync channel dual-write (env-gated, never throws).
// A: creation (send/reply/amend/attachments). A.2: state transitions and destruction.
import {
  dualWriteRooSyncMessageToStore,
  dualWriteRooSyncMessageAmendment,
  dualWriteRooSyncAttachmentRefs,
  dualWriteRooSyncMessageRead,
  dualWriteRooSyncMessageBroadcastRead,
  dualWriteRooSyncMessageWorkspaceRead,
  dualWriteRooSyncMessageArchived,
  dualWriteRooSyncMessageDestroyed,
  dualWriteRooSyncMessageReminderSent,
  mapMessageToRow,
} from './unified-store/roosync-channel-dual-write.js';
// #3151 Phase B — PG-primary channel reads (env-gated, GDrive fallback).
import {
  getChannelPgReader,
  readChannelInboxFromPg,
  readChannelInboxPageFromPg,
  planChannelInboxPage,
  readChannelMailboxFromPg,
  countChannelInboxFromPg,
  countChannelUnreadPrioritiesFromPg,
  getChannelMessageFromPg,
  lookupChannelMessageInPg,
  readWholeChannelFromPg,
  readChannelSweepRowsFromPg,
  mapRowToMessage,
  channelSweepBodyChars,
} from './unified-store/roosync-channel-read.js';
// #3151 Phase D — PG-primary channel writes (env-gated, GDrive fallback on
// PG failure). The dual-write above made GDrive primary and PG the mirror;
// these invert it, so GDrive becomes the read-only legacy archive.
import {
  isChannelPgPrimary,
  isChannelPgPrimaryConfigured,
  isChannelPgWritable,
  insertRooSyncMessagePrimary,
  updateRooSyncMessagePrimary,
  destroyRooSyncMessageInStore,
  purgeArchivedChannelMessages,
} from './unified-store/roosync-channel-write.js';
// #5884 — où le message a réellement atterri (PG vs Drive seul), lu par
// send/reply pour ne plus répondre un succès plat quand PG a refusé.
import { noteChannelMessageStorageOutcome } from './unified-store/channel-storage-outcome.js';
// #3292 — periodic GDrive→PG reconcile: heals the dual-write loss classes
// (hard kill, PG outage, machine state regression) that block #3151 Phase B.
import {
  reconcileChannelFromGDrive,
  type ChannelReconcileResult,
} from './unified-store/roosync-channel-reconcile.js';
// #4131 B16 — a PG timeout must not fan every caller out into G: reads (the
// 22-23/10 DriveFS saturation loop): sticky per-process breaker + host-local
// scan lock + degraded routing under PG_PRIMARY.
import {
  channelPgBreakerOpen,
  channelPgReminderProbeDue,
  channelPgSweepSlow,
  noteChannelPgBackgroundFailure,
  noteChannelPgReadFailure,
  noteChannelPgReadSuccess,
  noteChannelPgReminderProbe,
  noteChannelPgSweepDeferred,
  noteChannelPgSweepDuration,
} from './unified-store/channel-pg-breaker.js';
import { acquireGdriveScanLock } from './gdrive-scan-lock.js';
import type { RooSyncMessageUpdate } from './unified-store/types.js';
// #1110 FIX: Dynamic import to break ESM circular dependency.
// server-helpers → tools/index → roosync/* → MessageManager → server-helpers
import { GenericError, GenericErrorCode } from '@vibesync/core/types/errors';

const logger = createLogger('MessageManager');

/**
 * #4293 follow-up (po-2028 + po-2023, 30/10) — the cause of a fail-closed
 * raise is EVIDENCE-based, so the error never blames a store that is fine.
 *
 * The PG-primary routes below fail closed when PostgreSQL does not answer and
 * the GDrive fallback is forbidden (#4131 B16). They used to raise an error
 * stating the shared store was "absent du système de fichiers" WITHOUT ever
 * checking it — measured 30/10 on po-2027: the store was readable and
 * writable while the inbox read failed closed with that message, and two
 * lanes on two seats nearly "repaired" a healthy DriveFS directory.
 *
 * Here the store is probed once (existsSync, milliseconds) on the SAME path
 * the error will report — the caller passes it in, so the probed path and the
 * reported path can never disagree (review 30/10): root present → the PG half
 * is the cause; root absent → both halves are down, and the legacy wording
 * (which is accurate in that case) is kept.
 */
function storeAbsentOrPgUnavailable(storePath: string | null): SharedStoreInaccessibleCause {
    if (!storePath) return 'store-absent';
    try {
        return existsSync(storePath) ? 'pg-unavailable' : 'store-absent';
    } catch {
        return 'store-absent';
    }
}

// #3654 — un messageId explicite devient un nom de fichier (`${id}.json`) :
// jamais de séparateur de chemin ni de traversée, longueur bornée.
const EXPLICIT_MESSAGE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Names generated by `generateMessageId` embed the creation instant
 * (`msg-YYYYMMDDTHHMMSS-…` — the `T` survives `toISOString()`, see the
 * generator), so for THEM a descending lexical sort is a recency sort. An
 * explicit id (#3654) can be any `[A-Za-z0-9._:-]` string — its name says
 * NOTHING about when the message was written.
 *
 * #3292 follow-up: both budget-bounded reads (the rebuild pass and the
 * cold-start slice) order the pool by name to decide what a truncation
 * sacrifices. Ordering explicit-id files by their name placed them at
 * arbitrary positions — a fresh `ai01-…` message could be dropped while an
 * old one was kept, purely on string shape. A name that proves nothing cannot
 * order the file: explicit-id files sort as NOT PROVABLY OLD (first, stable
 * against readdir order), so no truncation drops one on a false ordering.
 */
const EMBEDDED_TIMESTAMP_RE = /^msg-\d{8}T\d{6}-/;

function compareByEmbeddedRecencyDesc(a: string, b: string): number {
  const ta = EMBEDDED_TIMESTAMP_RE.test(a);
  const tb = EMBEDDED_TIMESTAMP_RE.test(b);
  if (ta && tb) return b.localeCompare(a);
  // A name that proves nothing sorts FIRST (not provably old): a truncation
  // must not drop a file on an ordering its own name cannot support.
  if (tb) return -1;
  if (ta) return 1;
  return 0;
}

/**
 * Threads the inbox rebuild must leave free (#4131 B11(b)).
 *
 * The pool is shared: an fs read, a `getaddrinfo` and a TLS handshake each take
 * a libuv thread. The rebuild used to enqueue up to READ_CONCURRENCY=50 reads
 * at once against a default pool of 4, so a PG connect issued during a rebuild
 * waited behind the WHOLE queue. Two threads kept free is the reserve that
 * lets one DNS lookup and one TLS handshake (a PG connect, typically) proceed
 * while G: reads are in flight.
 */
export const THREADPOOL_RESERVE = 2;

/**
 * Max concurrent inbox reads, derived from the libuv threadpool (#4131 B11(b)).
 *
 * `UV_THREADPOOL_SIZE` is fixed at threadpool creation (its first use), so the
 * value read here is the one the process actually runs with — the MCP wrapper
 * sets it on the server child's env. Absent, libuv's default is 4.
 *
 * The cap is `pool - THREADPOOL_RESERVE`, floored at 2 (a two-lane pool must
 * not idle the rebuild entirely) and capped at the historical 50 (a host with
 * a large pool keeps the old throughput ceiling). The property this exists for:
 * in-flight G: reads NEVER occupy the pool entire.
 */
export function deriveReadConcurrency(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.UV_THREADPOOL_SIZE);
  const pool = Number.isInteger(raw) && raw > 0 ? raw : 4; // libuv default
  return Math.min(50, Math.max(2, pool - THREADPOOL_RESERVE));
}

/**
 * What the caller intends to do with the message it is looking up — the one
 * input that changes the access verdict in `messageAccessVerdict`.
 *
 * `'read'` (default): recipient-or-sender, workspace-scoped. Every reading
 * path. `'archive'`: the same, plus the caller's MACHINE when the address's
 * workspace half resolves to nothing (#4131 G-A, B8) — archiving is
 * housekeeping, not disclosure, and a message nobody can archive is immortal.
 */
export type MessageAccessScope = 'read' | 'archive';

/**
 * What the caller may see of a message it looked up — the gate's answer, richer
 * than a boolean because `'archive'` scope opens a grant that is NOT a read.
 *
 * - `'full'`     : recipient (workspace-aware) or sender. The message as stored.
 * - `'envelope'` : the caller's MACHINE carries this message, its address does
 *   not resolve to this workspace, AND the caller named `'archive'` scope.
 *   Subject/from/to/timestamp/status — never `body`. Archiving is housekeeping;
 *   reading is not implied by it. Returning the body here would move the
 *   cross-workspace read boundary (tested as intentional: same machine, another
 *   workspace → denied) from "denied" to "allowed by a flag".
 * - `'denied'`   : neither. Callers throw ACCESS_DENIED.
 */
export type MessageAccessVerdict = 'full' | 'envelope' | 'denied';

/**
 * Reduce a message to what its verdict allows. `'envelope'` strips the body and
 * nothing else — the fields the archive report needs (`subject`, `from`, `to`,
 * `timestamp`, `status`) all stay.
 */
function applyAccessVerdict(message: Message, verdict: MessageAccessVerdict): Message {
  return verdict === 'envelope' ? { ...message, body: '' } : message;
}

/**
 * Interface d'un message RooSync
 */
export interface Message {
  /** ID unique du message */
  id: string;
  
  /** ID de la machine émettrice */
  from: string;
  
  /** ID de la machine destinataire */
  to: string;
  
  /** Sujet du message */
  subject: string;
  
  /** Corps du message (markdown supporté) */
  body: string;
  
  /** Priorité du message */
  priority: 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT';
  
  /** Timestamp ISO-8601 de création */
  timestamp: string;
  
  /** Statut du message */
  status: 'unread' | 'read' | 'archived';

  /** Tags optionnels */
  tags?: string[];

  /** ID de thread pour regrouper les conversations */
  thread_id?: string;

  /** ID du message auquel on répond */
  reply_to?: string;

  /** Machines/workspaces ayant lu ce message (tracking multi-lecteurs #629) */
  read_by?: string[];
  /** Full reader ids ("machine:workspace") that have read a MACHINE-WIDE message.
   *  `read_by` is machine-granular and cannot separate two workspaces of the same
   *  machine, which is exactly what a machine-wide target needs. */
  read_by_workspace?: string[];

  /** Timestamps de lecture par machine (machineId → ISO timestamp) */
  acknowledged_at?: Record<string, string>;

  /** Auto-destruction activée (#629) */
  auto_destruct?: boolean;

  /** Lecteurs requis avant destruction (si auto_destruct=true) */
  destruct_after_read_by?: string[];

  /** Durée TTL avant destruction (ex: "30m", "2h", "1d") */
  destruct_after?: string;

  /** Timestamp d'expiration calculé (ISO-8601) */
  expires_at?: string;

  /** Timestamp de destruction effective (ISO-8601) */
  destroyed_at?: string;

  /** Raison de la destruction */
  destroyed_reason?: 'read_by_recipient' | 'read_by_all' | 'ttl_expired';

  /** Rappel d'expiration envoyé (#629) */
  reminder_sent?: boolean;

  /** Métadonnées optionnelles (amendements, etc.) */
  metadata?: {
    amended?: boolean;
    original_content?: string;
    amendment_reason?: string;
    amendment_timestamp?: string;
  };

  /** Pièces jointes (#674) */
  attachments?: Array<{
    uuid: string;
    filename: string;
    sizeBytes: number;
  }>;
}

/**
 * Interface d'un élément de liste de messages (vue condensée)
 */
export interface MessageListItem {
  /** ID unique du message */
  id: string;
  
  /** ID de la machine émettrice */
  from: string;
  
  /** ID de la machine destinataire */
  to: string;
  
  /** Sujet du message */
  subject: string;
  
  /** Priorité du message */
  priority: string;
  
  /** Timestamp ISO-8601 de création */
  timestamp: string;
  
  /** Statut du message */
  status: string;
  
  /** Aperçu des premiers caractères du corps */
  preview: string;

  /**
   * Message armé pour l'autodestruction (#5819). Absent quand le message ne
   * porte pas l'option — la liste de `read.ts` le rend alors `null`.
   */
  auto_destruct?: boolean;

  /** Horodatage ISO-8601 de destruction (#5819). Absent tant que le message vit. */
  destroyed_at?: string;

  /**
   * Échéance ISO-8601 d'un message à durée de vie (#6040 B). Absent quand le
   * message n'en porte pas. `read.ts` la montre au destinataire : sans elle,
   * un message à pièce de clé semblait ne jamais expirer.
   */
  expires_at?: string;
}

/**
 * Project a stored message onto its list row.
 *
 * Single source of truth for the `preview` clipping: the rebuild pass and the
 * partial-cache merge must produce rows a caller cannot tell apart, or a listing
 * would depend on which path happened to fill the cache.
 */
function toInboxListItem(message: Message): MessageListItem {
  const item: MessageListItem = {
    id: message.id,
    from: message.from,
    to: message.to,
    subject: message.subject,
    priority: message.priority,
    timestamp: message.timestamp,
    status: message.status,
    preview: message.body.substring(0, 100) + (message.body.length > 100 ? '...' : '')
  };
  // #5819 : les deux marques d'autodestruction voyagent avec la ligne de liste
  // (avant ce correctif, `read.ts` les lisait sur une ligne qui ne les portait pas).
  if (message.auto_destruct !== undefined) item.auto_destruct = message.auto_destruct;
  if (message.destroyed_at !== undefined) item.destroyed_at = message.destroyed_at;
  // #6040 B — l'échéance voyage avec la ligne de liste, même marque que la
  // projection PG (`mapRowToListItem`).
  if (message.expires_at !== undefined) item.expires_at = message.expires_at;
  return item;
}

/**
 * One negative-cache row: when the read last failed, and how many times in a row
 * it has failed since the last success (#4131). The count is what lets a
 * permanently-unreadable file stop being retried on every TTL cycle.
 */
interface NegativeCacheEntry {
  failedAt: number;
  failures: number;
}

/** On-disk shape of the persisted dead-file set (#4131). */
interface PersistedNegativeCache {
  entries: Record<string, NegativeCacheEntry>;
}

/** Filename-safe 8-hex digest of the shared-state path (persist key). */
function negativeCacheKey(sharedStatePath: string): string {
  return createHash('sha256').update(sharedStatePath).digest('hex').slice(0, 8);
}

/**
 * Inbox counters as published by `getInboxStats` (#4131 B16 review): the
 * stale-cache serve must return the SAME shape as the PG/file paths — a
 * three-field counter would silently drop `by_priority`, `by_priority_unread`,
 * `by_sender` and `oldest_unread`, which are exactly what `get-status` renders
 * (including the INBOX_URGENT verdict).
 */
export interface InboxStats {
  total: number;
  unread: number;
  read: number;
  by_priority: Record<string, number>;
  by_priority_unread: Record<string, number>;
  by_sender: Record<string, number>;
  oldest_unread: string | null;
}

/**
 * Gestionnaire de messagerie RooSync
 *
 * Responsabilités :
 * - Création et envoi de messages structurés
 * - Lecture de la boîte de réception
 * - Gestion du statut des messages (lu/non-lu)
 * - Archivage des messages
 */
export class MessageManager {
  private sharedStatePath: string;
  private messagesPath: string;
  private inboxPath: string;
  private sentPath: string;
  private archivePath: string;

  /**
   * Lazily built so the common paths (send/read/list) pay nothing for it — only
   * destruction touches attachments. Injectable for tests via `setAttachmentManager`.
   */
  private _attachmentManager?: AttachmentManager;

  private get attachmentManager(): AttachmentManager {
    if (!this._attachmentManager) {
      this._attachmentManager = new AttachmentManager(this.sharedStatePath);
    }
    return this._attachmentManager;
  }

  /** Test seam: inject a double so destruction can be exercised without a real store. */
  setAttachmentManager(manager: AttachmentManager): void {
    this._attachmentManager = manager;
  }

  /** In-memory metadata cache for inbox messages (#638 perf) */
  private inboxCache: MessageListItem[] | null = null;
  /** Full message cache keyed by id (for status/read_by checks) */
  private inboxFullCache: Map<string, Message> = new Map();
  /** Timestamp of last cache build */
  private cacheBuiltAt: number = 0;

  /**
   * When the cache CONTENT was last read from disk.
   *
   * Distinct from `cacheBuiltAt`, which the count fast-path RENEWS without
   * re-reading anything. That renewal is what made staleness unbounded: an
   * in-place mutation by another process (markAsRead, amend) leaves the file
   * COUNT unchanged, so the fast-path kept refreshing the TTL of a cache whose
   * content nothing had revalidated - for as long as no message was added or
   * removed. Never renewed by the fast-path, so it bounds that.
   */
  private contentBuiltAt: number = 0;
  /** Cache TTL in ms (5 minutes — file count check detects external changes) */
  private static readonly CACHE_TTL_MS = 300_000;

  /**
   * Hard bound on how long the count heuristic may keep serving content that
   * nothing has re-read from disk (#3205 follow-up).
   *
   * The count check detects files ADDED or REMOVED. It cannot detect an
   * in-place mutation, which is precisely what `markAsRead` does - so without
   * this bound a process could report "unread" for hours a message another
   * process had already handled. Past this bound the call falls through to the
   * stale-while-revalidate path: the warm cache is still served IMMEDIATELY,
   * and the re-read happens in the background. Callers never wait for it.
   */
  private static readonly CONTENT_REVALIDATE_MS = 900_000;
  /**
   * Max concurrent file reads during cache rebuild (GDrive-safe).
   *
   * #4131 B11(b): derived from the threadpool, not a flat 50 — 50 concurrent
   * reads against libuv's default pool of 4 took the pool entire and starved
   * a concurrent PG connect (DNS + TLS are threadpool work too). The wrapper
   * sets UV_THREADPOOL_SIZE=8 on the server child, so the derived 6 keeps the
   * rebuild's throughput while THREADPOOL_RESERVE threads stay free.
   */
  private static readonly READ_CONCURRENCY = deriveReadConcurrency();
  /**
   * Pause between rebuild chunks after a failed read (#4131 B18(b)).
   *
   * The concurrency cap bounds the number of SIMULTANEOUS G: reads; it does not
   * pace them. A cold DriveFS under pressure rejects a whole chunk, and the old
   * loop immediately enqueued the next one — the measured 230+ timeout storm.
   * A short pause after any failure lets the share drain, and the delay doubles
   * (capped) while failures persist. A clean chunk resets both the delay and
   * one step of concurrency, so a healthy pass pays nothing.
   */
  private static readonly REBUILD_BACKOFF_BASE_MS = 25;
  private static readonly REBUILD_BACKOFF_MAX_MS = 500;
  /** Floor for the adaptive chunk size — never serialize the whole pass. */
  private static readonly REBUILD_MIN_CONCURRENCY = 2;
  /**
   * Per-file read timeout during inbox cache build (ms).
   *
   * `Promise.allSettled` waits for every file in a chunk; a single cloud-only
   * GDrive file that hangs `fs.readFile` would otherwise wedge the whole chunk
   * until the 120s MCP tool timeout — wedging inbox listing + the 3 cleanup ops
   * (autoArchiveOld/cleanupExpiredMessages/sendExpiryReminders) that all
   * transit `ensureInboxCache`. Bounding each read lets the chunk skip a hung
   * file (rejected → existing allSettled handler) and return a partial result.
   * Cf. #818 (AttachmentManager) + #2267.
   */
  private static readonly INBOX_READ_TIMEOUT_MS = 10_000;
  /**
   * Grace added to the caller-bounding race so the abort lands first (#4131
   * lot 2).
   *
   * Each read carries an `AbortSignal` at `readTimeoutMs`; a read that can
   * observe it rejects on its own inside this grace, so what surfaces is the
   * cancellation (AbortError) and never the race's timeout. The grace exists
   * only for a read that CANNOT observe the signal (a wedged native call),
   * where `withReadTimeout` remains the backstop.
   */
  private static readonly READ_ABORT_GRACE_MS = 250;
  /** Per-file read timeout (overridable for tests; production = INBOX_READ_TIMEOUT_MS) */
  private readonly readTimeoutMs: number;
  /** Negative-cache TTL (overridable for tests; production = NEGATIVE_CACHE_TTL_MS) */
  private readonly negativeCacheTtlMs: number;
  /** Rebuild budget (overridable for tests; production = INBOX_REBUILD_BUDGET_MS) */
  private readonly rebuildBudgetMs: number;
  /** Base inter-chunk pause after a failed read (#4131 B18(b); tests use 0/fast). */
  private readonly rebuildBackoffMs: number;
  /** Last known file count in inbox dir (cheap invalidation check) */
  private lastInboxFileCount: number = -1;
  /** Files that failed to read during a cache build, mapped to their last failure
   *  instant and consecutive-failure count.
   *  Skipped on rebuild while unexpired so a cloud-only GDrive file that times out
   *  once isn't re-read (~10s each) every 5-min rebuild (#3205). */
  private negativeCache: Map<string, NegativeCacheEntry> = new Map();
  /** Negative-cache TTL in ms (15 min — long enough to skip repeated dead reads,
   *  short enough to retry once a file hydrates). */
  private static readonly NEGATIVE_CACHE_TTL_MS = 900_000;
  /**
   * Consecutive failures after which a file is treated as DEAD (#4131): its skip
   * window escalates from NEGATIVE_CACHE_TTL_MS to DEAD_FILE_TTL_MS.
   *
   * WHY — a plain TTL bounds the cost per unit of time but not forever: a file
   * that is cloud-only on THIS machine (hydration state is per-machine, measured
   * 08/10: `hermes-dm-condense-lock-20260927T1358Z.json` hangs on ai-01, reads in
   * 1s from po-2024) times out again on every expiry, indefinitely — ~96 x 10s/day
   * per file. Escalating after N consecutive failures bounds that to ~1 retry/day
   * while keeping the door open, since a single success resets the counter.
   */
  private static readonly NEGATIVE_CACHE_MAX_FAILURES = 3;
  /** Escalated skip window once a file is declared dead (#4131). Deliberately
   *  finite: a hydrated file must still be picked up without an operator. */
  private static readonly DEAD_FILE_TTL_MS = 86_400_000;
  /** Escalated skip window (overridable for tests; production = DEAD_FILE_TTL_MS) */
  private readonly deadFileTtlMs: number;
  /**
   * Dead files survive a process restart (#4131). The in-memory cache dies with
   * the host, and the stdio server restarts with every Claude Code session — so
   * on a machine whose DriveFS is degraded, every cold start re-pays the full
   * timeout again, which is the "a chaque rebuild de cache" cost the issue
   * measures. Only files that reached NEGATIVE_CACHE_MAX_FAILURES are persisted,
   * so a single transient failure never writes state.
   *
   * Machine-local by construction (os.tmpdir(), cf. background-services.ts:1334):
   * hydration is a per-machine property, so po-2024's healthy cache must never
   * suppress a read on ai-01. Disabled via ROOSYNC_INBOX_NEGCACHE_PERSIST=0.
   */
  private negativeCacheHydrated = false;
  /** Cached persist path (null = persistence disabled / unavailable). */
  private negativeCachePath: string | null | undefined;
  /**
   * Wall-clock budget for one full inbox rebuild (ms).
   *
   * `INBOX_READ_TIMEOUT_MS` bounds each FILE; nothing bounded the whole pass.
   * With ~3 160 inbox files at a concurrency of 50 that is 64 chunks, and
   * `allSettled` waits for the slowest file of each chunk — one cloud-only file
   * per chunk is enough to cost 64 x 10s. Past this budget the pass returns what
   * it has rather than blow through the caller's tool timeout (#3205).
   */
  private static readonly INBOX_REBUILD_BUDGET_MS = 60_000;
  /** In-flight rebuild, shared by concurrent callers (#3205). */
  private inboxRebuildInFlight: Promise<{ items: MessageListItem[]; full: Map<string, Message> }> | null = null;
  /**
   * Cold-start recent slice size (#3292). The stdio server restarts with every
   * Claude Code session, and the old cold start parsed the ENTIRE shared pool
   * (3 921 files, 99.7 % dead weight) before answering — 48-120 s. Ordering by
   * embedded instant (`compareByEmbeddedRecencyDesc`): parse only these N
   * newest files synchronously, hydrate the rest in the background.
   */
  private static readonly COLD_START_SLICE_SIZE = 100;
  /** True while `inboxCache`/`inboxFullCache` hold only the recent slice (#3292). */
  private inboxCachePartial = false;
  /**
   * #3292 follow-up (suites de #1360): explicit-id files sort FIRST (not
   * provably old), so budget truncations sacrifice generated — newest — files
   * to protect them. That protection inverts into starvation once the
   * explicit-id population itself fills the read window: every truncation
   * slot is then consumed by an explicit id and recent generated messages
   * are the ones dropped. Warn when that population reaches this fraction
   * of the window, once per instance until the pressure clears (hysteresis —
   * a rebuild runs every TTL expiry, an unconditional warn would spam).
   */
  private static readonly EXPLICIT_ID_STARVATION_RATIO = 0.8;
  private explicitStarvationWarned = false;

  /** Auto-archive daemon timer (#809 — prevents inbox unbounded growth) */
  private autoArchiveTimer: NodeJS.Timeout | null = null;
  private autoArchiveFirstRun: NodeJS.Timeout | null = null;
  /**
   * Daemon config + last run (#3292) — surfaced by getAutoArchiveStatus() so the
   * fleet can VERIFY the rotation is running. The "nothing schedules the
   * archiving" belief on #3292 persisted precisely because the daemon was
   * invisible: it ran (live pool showed 0 files past the 90-day lane) while
   * the issue diagnosed the pool as "never rotated".
   */
  private autoArchiveConfig: { maxAgeDays: number; intervalHours: number; unreadMaxAgeDays: number } | null = null;
  private autoArchiveLastRun: { at: string; archived: number; durationMs: number; error?: string } | null = null;

  /**
   * Channel reconcile daemon timer (#3292 — GDrive→PG, heals dual-write loss).
   * Own timer, not a passenger of the auto-archive runOnce: the two have
   * independent gates (MESSAGE_AUTO_ARCHIVE_ENABLED vs dual-write armed) and
   * conflating them would lose the reconcile on every machine that turns the
   * archive daemon off.
   */
  private channelReconcileTimer: NodeJS.Timeout | null = null;
  private channelReconcileFirstRun: NodeJS.Timeout | null = null;
  private channelReconcileConfig: { intervalHours: number; lookbackDays: number } | null = null;
  private channelReconcileLastRun: { at: string; result?: ChannelReconcileResult; error?: string } | null = null;

  /**
   * #3459: outcome of the constructor-time directory bootstrap. A literal
   * union on purpose — "skipped-store-absent" must stay unreadable as
   * success by the first `if` that consumes it.
   */
  readonly bootstrapStatus: 'ensured' | 'skipped-store-absent';

  /**
   * Constructeur du MessageManager
   *
   * @param sharedStatePath Chemin vers le répertoire .shared-state
   * @param readTimeoutMs Per-file read timeout for inbox cache build (tests).
   *   Defaults to INBOX_READ_TIMEOUT_MS (10s).
   */
  constructor(
    sharedStatePath: string,
    readTimeoutMs: number = MessageManager.INBOX_READ_TIMEOUT_MS,
    negativeCacheTtlMs: number = MessageManager.NEGATIVE_CACHE_TTL_MS,
    rebuildBudgetMs: number = MessageManager.INBOX_REBUILD_BUDGET_MS,
    deadFileTtlMs: number = MessageManager.DEAD_FILE_TTL_MS,
    rebuildBackoffMs: number = MessageManager.REBUILD_BACKOFF_BASE_MS,
  ) {
    this.sharedStatePath = sharedStatePath;
    this.readTimeoutMs = readTimeoutMs;
    this.negativeCacheTtlMs = negativeCacheTtlMs;
    this.rebuildBudgetMs = rebuildBudgetMs;
    this.deadFileTtlMs = deadFileTtlMs;
    this.rebuildBackoffMs = rebuildBackoffMs;
    this.messagesPath = join(sharedStatePath, 'messages');
    this.inboxPath = join(this.messagesPath, 'inbox');
    this.sentPath = join(this.messagesPath, 'sent');
    this.archivePath = join(this.messagesPath, 'archive');

    // Créer les répertoires si nécessaires
    this.bootstrapStatus = this.ensureDirectories();
  }

  /**
   * Crée les répertoires de messagerie s'ils n'existent pas
   * @private
   */
  private ensureDirectories(): 'ensured' | 'skipped-store-absent' {
    // #3459 (arbitrage b): all store-subdir creation routes through
    // ensureStoreSubdir — the single sanctioned writer. On an absent root it
    // skips + WARNs with the resolved path instead of recreating it. mkdir
    // errors on a PRESENT root (EPERM, GDrive write-lock) stay swallowed
    // here as before — the constructor must not kill the server boot.
    //
    // #4596 (option a, ai-01 decision 01/12): when this seat is CONFIGURED
    // for a PG-primary channel, the shared-tree subdirectories are a legacy
    // read surface, not the persistence path — and creating them at every
    // host boot is what leaves the empty `messages` shells behind. The boot
    // guard asks the CONFIG predicate, not the boolean call-time gate: the
    // singleton is constructed before the backfill markers initialize
    // (src/index.ts), so the marker-dependent gate reads FALSE at boot and
    // the old guard recreated the directories on every host start. Each
    // directory is then born at its first file write
    // (send → inbox+sent, archive → archive). The guard is default-on;
    // UNIFIED_STORE_ENSURE_DIRS_GUARD=0 restores the pre-#4596 always-create
    // behaviour. The outcome stays read off the store root, so an absent
    // root is still reported as `skipped-store-absent`.
    if (process.env.UNIFIED_STORE_ENSURE_DIRS_GUARD !== '0' && isChannelPgPrimaryConfigured()) {
      return existsSync(this.sharedStatePath) ? 'ensured' : 'skipped-store-absent';
    }
    const segments: string[][] = [
      ['messages'],
      ['messages', 'inbox'],
      ['messages', 'sent'],
      ['messages', 'archive'],
    ];
    let worst: 'ensured' | 'skipped-store-absent' = 'ensured';
    for (const segs of segments) {
      try {
        if (ensureStoreSubdir(this.sharedStatePath, ...segs) === 'skipped-store-absent') {
          worst = 'skipped-store-absent';
        }
      } catch (error) {
        logger.error(`Erreur création répertoire ${join(this.messagesPath, ...segs.slice(1))}`, error);
      }
    }
    return worst;
  }

  /**
   * Invalidate the in-memory inbox cache (nuclear option).
   * Prefer targeted updates (addToCache/updateInCache/removeFromCache) for single-message mutations.
   */
  invalidateCache(): void {
    this.inboxCache = null;
    this.inboxFullCache.clear();
    this.cacheBuiltAt = 0;
    this.contentBuiltAt = 0;
    this.lastInboxFileCount = -1;
    this.inboxCachePartial = false;
  }

  /** True while the inbox cache holds only the cold-start recent slice (#3292). */
  isInboxCachePartial(): boolean {
    return this.inboxCachePartial;
  }

  /** Effective skip window: escalated once the file is declared dead (#4131). */
  private negativeCacheTtlFor(entry: NegativeCacheEntry): number {
    return entry.failures >= MessageManager.NEGATIVE_CACHE_MAX_FAILURES
      ? this.deadFileTtlMs
      : this.negativeCacheTtlMs;
  }

  /** True once the skip window of `entry` has elapsed (a retry is due). */
  private negativeCacheExpired(entry: NegativeCacheEntry, now: number): boolean {
    return (now - entry.failedAt) >= this.negativeCacheTtlFor(entry);
  }

  /**
   * Housekeeping at build start, over the CURRENT inbox listing.
   *
   * Returns true when some entry's skip window has elapsed, which forces a
   * rebuild so hydrated files are retried — the count-only fast path alone
   * would never re-read them (#3205).
   *
   * An elapsed window does NOT drop the entry: the consecutive-failure count is
   * what drives the #4131 escalation, and discarding it here would reset the
   * count on every retry, so a file re-read once per window would never reach
   * the threshold — precisely the sparse-retry case the escalation exists for.
   * `isNegativelyCached` decides on the window, not on presence.
   * Entries for files that left the inbox are dropped (the map is bounded by
   * the pool size, but the pool churns).
   */
  private pruneNegativeCache(currentFiles: string[]): boolean {
    this.hydrateNegativeCache();
    const present = new Set(currentFiles);
    const now = Date.now();
    let expired = false;
    let removed = false;
    for (const [file, entry] of this.negativeCache) {
      if (!present.has(file)) {
        this.negativeCache.delete(file);
        removed = true;
      } else if (this.negativeCacheExpired(entry, now)) {
        expired = true;
      }
    }
    if (removed) this.persistNegativeCache();
    return expired;
  }

  /** True while the file is inside its skip window (see pruneNegativeCache). */
  private isNegativelyCached(file: string): boolean {
    this.hydrateNegativeCache();
    const entry = this.negativeCache.get(file);
    return entry !== undefined && !this.negativeCacheExpired(entry, Date.now());
  }

  /** Persist path for the dead-file set, or null when persistence is off. */
  private getNegativeCachePath(): string | null {
    if (this.negativeCachePath !== undefined) return this.negativeCachePath;
    if (process.env.ROOSYNC_INBOX_NEGCACHE_PERSIST === '0') {
      this.negativeCachePath = null;
      return null;
    }
    this.negativeCachePath = join(
      tmpdir(),
      'roo-state-manager',
      `inbox-read-failures-${negativeCacheKey(this.sharedStatePath)}.json`,
    );
    return this.negativeCachePath;
  }

  /**
   * Load the persisted dead-file set, once per instance. Best-effort: a corrupt
   * or unreadable file degrades to the pre-#4131 in-memory behavior, never to a
   * failed inbox read.
   */
  private hydrateNegativeCache(): void {
    if (this.negativeCacheHydrated) return;
    this.negativeCacheHydrated = true;
    const path = this.getNegativeCachePath();
    if (!path) return;
    try {
      if (!existsSync(path)) return;
      const parsed = JSON.parse(readFileSync(path, 'utf-8')) as Partial<PersistedNegativeCache>;
      const now = Date.now();
      for (const [file, entry] of Object.entries(parsed.entries ?? {})) {
        if (
          typeof entry?.failedAt === 'number' &&
          typeof entry?.failures === 'number' &&
          entry.failures >= MessageManager.NEGATIVE_CACHE_MAX_FAILURES &&
          (now - entry.failedAt) < this.negativeCacheTtlFor(entry)
        ) {
          this.negativeCache.set(file, entry);
        }
      }
    } catch (error) {
      logger.warn('Inbox negative-cache hydrate failed (ignored)', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Write the dead-file set. Only entries past MAX_FAILURES are persisted, so a
   *  single transient failure never leaves state on disk. Best-effort. */
  private persistNegativeCache(): void {
    const path = this.getNegativeCachePath();
    if (!path) return;
    try {
      const now = Date.now();
      const entries: Record<string, NegativeCacheEntry> = {};
      for (const [file, entry] of this.negativeCache) {
        if (
          entry.failures >= MessageManager.NEGATIVE_CACHE_MAX_FAILURES &&
          (now - entry.failedAt) < this.negativeCacheTtlFor(entry)
        ) {
          entries[file] = entry;
        }
      }
      mkdirSync(dirname(path), { recursive: true });
      // Atomic publish (#4131 review): several stdio hosts of the same machine
      // persist this file concurrently, and a host killed mid-write would
      // otherwise leave a truncated JSON that the next cold start can only
      // discard (hydrate is best-effort, so the whole dead set is re-paid).
      // Write the pid-suffixed temp then rename over the target — rename is
      // atomic, so a reader sees either the previous set or the new one.
      const tmpPath = `${path}.${process.pid}.tmp`;
      try {
        writeFileSync(tmpPath, JSON.stringify({ entries }), 'utf-8');
        renameSync(tmpPath, path);
      } catch (error) {
        // Never leave the temp behind: a stale .tmp is noise the next run
        // would have to reason about, and the previous set is still valid.
        try { unlinkSync(tmpPath); } catch { /* nothing to clean */ }
        throw error;
      }
    } catch (error) {
      logger.warn('Inbox negative-cache persist failed (ignored)', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Record one failed read: bump the consecutive count, escalate + persist a dead file. */
  private noteReadFailure(file: string): void {
    const failures = (this.negativeCache.get(file)?.failures ?? 0) + 1;
    this.negativeCache.set(file, { failedAt: Date.now(), failures });
    if (failures === MessageManager.NEGATIVE_CACHE_MAX_FAILURES) {
      logger.warn(
        `Inbox file failed ${failures} consecutive reads — escalating its skip window to ` +
          `${Math.round(this.deadFileTtlMs / 3_600_000)}h (#4131): ${file}`,
      );
    }
    if (failures >= MessageManager.NEGATIVE_CACHE_MAX_FAILURES) {
      this.persistNegativeCache();
    }
  }

  /** Clear the failure record after a successful read (#3205); a recovering dead
   *  file is also dropped from the persisted set (#4131). */
  private clearReadFailure(file: string): void {
    const entry = this.negativeCache.get(file);
    if (!entry) return;
    this.negativeCache.delete(file);
    if (entry.failures >= MessageManager.NEGATIVE_CACHE_MAX_FAILURES) {
      this.persistNegativeCache();
    }
  }

  /**
   * Add a message to the in-memory cache without full rebuild (#809 perf).
   * Called after sendMessage writes to inbox.
   */
  private addToCache(message: Message): void {
    this.inboxFullCache.set(message.id, message);
    if (this.inboxCache) {
      // Même projection que le rebuild complet (toInboxListItem, #5819).
      const listItem: MessageListItem = toInboxListItem(message);
      // Insert in sorted position (most recent first)
      const insertIdx = this.inboxCache.findIndex(
        item => new Date(message.timestamp).getTime() >= new Date(item.timestamp).getTime()
      );
      if (insertIdx === -1) {
        this.inboxCache.push(listItem);
      } else {
        this.inboxCache.splice(insertIdx, 0, listItem);
      }
    }
    if (this.lastInboxFileCount >= 0) this.lastInboxFileCount++;
  }

  /**
   * Update a message in the in-memory cache without full rebuild (#809 perf).
   * Called after markAsRead, amend, destroy, updateAttachments.
   */
  private updateInCache(messageId: string, message: Message): void {
    this.inboxFullCache.set(messageId, message);
    if (this.inboxCache) {
      const idx = this.inboxCache.findIndex(item => item.id === messageId);
      if (idx !== -1) {
        // Même projection que le rebuild complet : destroyMessage (#5819) doit
        // faire apparaître `destroyed_at` dans la liste servie depuis le cache.
        this.inboxCache[idx] = toInboxListItem(message);
      }
    }
  }

  /**
   * Remove a message from the in-memory cache without full rebuild (#809 perf).
   * Called after archiveMessage removes the file from inbox.
   */
  private removeFromCache(messageId: string): void {
    this.inboxFullCache.delete(messageId);
    if (this.inboxCache) {
      this.inboxCache = this.inboxCache.filter(item => item.id !== messageId);
    }
    if (this.lastInboxFileCount > 0) this.lastInboxFileCount--;
  }

  /**
   * Full messages of the GDrive inbox pool (#4302) — the fallback source for
   * the bulk/stats scans when PG is off or failed. Same semantics as the
   * previous in-line `items`/`full` walk (absent directory → empty pool).
   * @private
   */
  private async gdriveInboxMessages(): Promise<Message[]> {
    if (!existsSync(this.inboxPath)) return [];
    // #4285: deep — the stats scans (oldest_unread) read the whole history by
    // construction; matching over the #3292 recent slice would under-report
    // exactly the messages the caller is trying to measure.
    const { items, full } = await this.ensureInboxCache({ deep: true });
    const messages: Message[] = [];
    for (const item of items) {
      const message = full.get(item.id);
      if (message) messages.push(message);
    }
    return messages;
  }

  /**
   * Build or return the cached inbox metadata.
   * Reads all inbox JSON files once, caches results for CACHE_TTL_MS.
   * Uses file count as a cheap invalidation heuristic for external changes.
   * #3292: a COLD start parses only the COLD_START_SLICE_SIZE most recent files
   * synchronously (ordered by embedded instant, `compareByEmbeddedRecencyDesc`)
   * and hydrates the rest in the background — the stdio server restarts
   * with every session and the old full-pool cold start cost 48-120 s.
   * `deep: true` opts out of the slice and waits for the full pool.
   * @private
   */
  private async ensureInboxCache(opts?: { deep?: boolean }): Promise<{ items: MessageListItem[]; full: Map<string, Message> }> {
    if (!existsSync(this.inboxPath)) {
      return { items: [], full: new Map() };
    }

    // Fast path: return cached data if still within TTL (skip readdir entirely).
    // #3292: deep never takes this path while the cache holds only the recent
    // slice — it must fall through and join the full-pool hydration below.
    const now = Date.now();
    if (
      this.inboxCache !== null &&
      (now - this.cacheBuiltAt) < MessageManager.CACHE_TTL_MS &&
      !(opts?.deep && this.inboxCachePartial)
    ) {
      return { items: this.inboxCache, full: this.inboxFullCache };
    }

    // TTL expired — check file count for external changes
    const files = (await fs.readdir(this.inboxPath)).filter(f => f.endsWith('.json'));

    // Prune expired negative-cache entries; a prune forces a rebuild so hydrated
    // files are retried (count alone would never trigger one, #3205).
    const negativePruned = this.pruneNegativeCache(files);

    // If count unchanged and cache exists, refresh TTL without re-reading files.
    // Bounded (#3205 follow-up): the count is blind to IN-PLACE mutations, and
    // this branch renews `cacheBuiltAt`, so on its own it renews indefinitely a
    // cache nothing has revalidated. Past CONTENT_REVALIDATE_MS we fall through
    // to the stale-while-revalidate path below, which serves this same warm
    // cache immediately and re-reads in the background - no caller waits.
    if (
      this.inboxCache !== null &&
      files.length === this.lastInboxFileCount &&
      !negativePruned &&
      (now - this.contentBuiltAt) < MessageManager.CONTENT_REVALIDATE_MS
    ) {
      this.cacheBuiltAt = now;
      return { items: this.inboxCache, full: this.inboxFullCache };
    }

    // #3292 cold start on a big pool: serve a recent slice synchronously, then
    // hydrate the rest in the background. Slice FIRST so its ~2 chunks don't
    // compete with 50 concurrent background reads on a contended DriveFS.
    if (
      this.inboxCache === null &&
      !opts?.deep &&
      files.length > MessageManager.COLD_START_SLICE_SIZE
    ) {
      const sliced = await this.buildRecentSlice(files, now);
      this.startInboxRebuild(files);
      return sliced;
    }

    // Past this point the per-file read phase is required, and it is the only
    // expensive one — the readdir and the count check above stay in the foreground
    // so external-change detection keeps its exact semantics. Two changes (#3205):
    //   - the rebuild is DEDUPLICATED: N concurrent callers trigger one pass, not N;
    //   - a warm cache is served IMMEDIATELY and refreshed in the background.
    // Only a cold cache is awaited, because there is nothing else to hand back.
    // Before this, whichever caller happened to land on an expired TTL paid the
    // whole rebuild and hit its tool timeout, while the retry right behind it got
    // the fast path in ~30ms — the "times out, then instantly fine" signature.
    const rebuild = this.startInboxRebuild(files);
    // deep: never hand back the slice — a partial warm cache is completed by the
    // awaited rebuild (deduped: joins the in-flight pass if there is one).
    if (this.inboxCache !== null && !(opts?.deep && this.inboxCachePartial)) {
      return { items: this.inboxCache, full: this.inboxFullCache };
    }
    if (!opts?.deep) return rebuild;
    const first = await rebuild;
    if (!this.inboxCachePartial) return first;
    // #5897 — the awaited pass left the slice in place: it DEFERRED on the host
    // G: scan lock (a neighbour scan holds it) or merged a truncated read. The
    // deep caller asked for the whole pool, not the slice: wait for the lock
    // and scan again. ONE rebuild budget for the whole read, counted from its
    // start: a second full budget after a truncated pass would reach the 120 s
    // tool timeout, and the caller would get an error instead of the slice.
    return this.completeDeepInboxPool(files, first, now + this.rebuildBudgetMs);
  }

  /**
   * #5897 — finish a deep read whose awaited pass left the cold-start slice in
   * place (the host G: scan lock was held by a neighbour scan, so the pass
   * DEFERRED and returned the slice; or it merged a truncated read). Retries
   * the rebuild while it waits for the lock, until `deadline`: a deep caller
   * waits for the full pool instead of being handed the slice.
   *
   * @param deadline End of the rebuild budget of the WHOLE deep read, first
   *   pass included (epoch ms).
   * @private
   */
  private async completeDeepInboxPool(
    files: string[],
    first: { items: MessageListItem[]; full: Map<string, Message> },
    deadline: number
  ): Promise<{ items: MessageListItem[]; full: Map<string, Message> }> {
    let result = first;
    while (this.inboxCachePartial && Date.now() < deadline) {
      // Let any in-flight pass settle first: its cleanup clears the slot before
      // this await resumes (the settle chain is attached at creation), so the
      // new pass is never deduped into the deferred one.
      if (this.inboxRebuildInFlight) await this.inboxRebuildInFlight.catch(() => undefined);
      if (Date.now() >= deadline) break;
      result = await this.startInboxRebuild(files, { waitForLockMs: deadline - Date.now(), deadlineAt: deadline });
      // The lock answers "busy" at once, without waiting, when its file cannot be
      // created at all: pause, so that this loop never spins until the deadline.
      if (this.inboxCachePartial) await new Promise(resolve => setTimeout(resolve, 250));
    }
    return result;
  }

  /**
   * Parse only the N most recent inbox files and install them as a PARTIAL
   * cache (#3292). `lastInboxFileCount = -1` defeats the count fast-path so the
   * next expired-TTL call rejoins the background hydration instead of trusting
   * the slice as complete.
   *
   * @private
   */
  private async buildRecentSlice(allFiles: string[], now: number): Promise<{ items: MessageListItem[]; full: Map<string, Message> }> {
    const recent = [...allFiles]
      .sort(compareByEmbeddedRecencyDesc)
      .slice(0, MessageManager.COLD_START_SLICE_SIZE);
    this.warnOnExplicitIdStarvation(recent, 'cold-start slice');
    const readable = recent.filter(f => !this.isNegativelyCached(f));
    const { items, full } = await this.parseInboxFiles(readable, now + this.rebuildBudgetMs);

    this.inboxCache = items;
    this.inboxFullCache = full;
    this.cacheBuiltAt = now;
    this.contentBuiltAt = now;
    this.lastInboxFileCount = -1;
    this.inboxCachePartial = true;
    logger.info(`Inbox cold start: recent slice served (${items.length} msgs from ${readable.length}/${allFiles.length} files) — full pool hydrating in background (#3292)`);

    return { items, full };
  }

  /**
   * #3292 follow-up (suites de #1360): fire ONE warn while the explicit-id
   * population fills the budget window. Both bounded reads sort explicit-id
   * files FIRST (not provably old), so past the window every truncation slot
   * goes to an explicit id and the NEWEST GENERATED messages starve instead —
   * the protection inverting into its own failure mode. `sortedFiles` must be
   * in `compareByEmbeddedRecencyDesc` order: the first COLD_START_SLICE_SIZE
   * entries are exactly what a truncation keeps.
   *
   * @private
   */
  private warnOnExplicitIdStarvation(sortedFiles: string[], context: string): void {
    const window = MessageManager.COLD_START_SLICE_SIZE;
    const explicit = sortedFiles
      .slice(0, window)
      .filter(f => !EMBEDDED_TIMESTAMP_RE.test(f)).length;
    if (explicit >= Math.floor(window * MessageManager.EXPLICIT_ID_STARVATION_RATIO)) {
      if (!this.explicitStarvationWarned) {
        this.explicitStarvationWarned = true;
        logger.warn(
          `[#3292] Explicit-id population approaching starvation threshold: ${explicit}/${window} of the ${context} read window are explicit ids — generated (recent) messages are now the ones a truncation sacrifices. Consider archiving old explicit-id messages or raising COLD_START_SLICE_SIZE.`,
        );
      }
    } else {
      this.explicitStarvationWarned = false;
    }
  }

  /**
   * Start a rebuild, or join the one already running (#3205).
   *
   * @private
   */
  private startInboxRebuild(
    files: string[],
    opts?: { waitForLockMs?: number; deadlineAt?: number }
  ): Promise<{ items: MessageListItem[]; full: Map<string, Message> }> {
    if (this.inboxRebuildInFlight) {
      return this.inboxRebuildInFlight;
    }
    const pass = this.rebuildInboxCache(files, opts);
    this.inboxRebuildInFlight = pass;
    // Settle a DERIVED chain, never `pass` itself: a background refresh that
    // rejects with nobody awaiting it is an unhandled rejection, which takes the
    // process down. Callers awaiting `pass` still observe the original rejection.
    // `finally` (a reaction on `pass`, registered here, before any caller's
    // await) clears the slot BEFORE the waiting caller resumes (#5897).
    void pass
      .finally(() => { if (this.inboxRebuildInFlight === pass) this.inboxRebuildInFlight = null; })
      .catch(err => { logger.error('Inbox cache rebuild failed', err); });
    return pass;
  }

  /**
   * Read the inbox files and rebuild the cache. Bounded by
   * INBOX_REBUILD_BUDGET_MS; a truncated pass never replaces a more complete cache.
   *
   * @private
   */
  private async rebuildInboxCache(
    files: string[],
    opts?: { waitForLockMs?: number; deadlineAt?: number }
  ): Promise<{ items: MessageListItem[]; full: Map<string, Message> }> {
    // #4131 B16 — at most ONE RSM process per host scans the G: pool. Without
    // this, every process on the host rebuilds at once and the concurrent
    // reads stall on the same DriveFS (74 live processes on ai-01, 22-23/10).
    // Host-LOCAL lock (os.tmpdir), never the PG dashboard lock: these scans
    // run precisely when PG is not answering.
    const releaseScanLock = await acquireGdriveScanLock('inbox-pool', opts?.waitForLockMs ? { waitMs: opts.waitForLockMs } : undefined);
    if (!releaseScanLock) {
      // Another process on this host is scanning. The lock is a THROTTLE on
      // concurrent G: scans, never a gate on correctness: handing back an empty
      // inbox because a neighbour happens to be scanning would be a worse defect
      // than the contention it prevents (measured 23/10: parallel processes
      // starved each other into empty reads).
      if (this.inboxCache !== null) {
        // Warm cache → defer this pass. Not an error: serve what we have, and
        // lastInboxFileCount = -1 defeats the count fast-path so the next TTL
        // expiry retries.
        logger.info('Inbox rebuild deferred — another RSM process on this host holds the G: scan lock (#4131 B16)');
        this.lastInboxFileCount = -1;
        this.cacheBuiltAt = Date.now(); // TTL renewed: a deferred pass must not spin
        return { items: this.inboxCache, full: this.inboxFullCache };
      }
      if (isChannelPgPrimary() && getChannelPgReader() !== null) {
        // No cache AND PG can actually serve: the caller-facing path fails
        // closed / serves stale (routeChannelPgUnavailable); scanning G: here
        // would be exactly the fan-out B16 forbids. The reader check matters:
        // a seat flagged primary with no usable reader has G: as its only
        // source again, and deferring there would hand back an empty inbox.
        //
        // #4131 B16 review (ai-01, Hermes) — this branch used to return
        // `{ items: [], full: new Map() }`: an all-zero pool, indistinguishable
        // from a genuinely empty inbox, handed to whoever called. That is the
        // exactly the phony empty #3459 forbids and the contract this PR states
        // ("a contended lock may not turn into an empty inbox") — so it is now
        // the same fail-closed error the routed surfaces raise. Measured on the
        // PR head: two messages present, lock held by a neighbour → total=0,
        // unread=0, oldest_unread=null served in silence.
        logger.error('Inbox rebuild deferred by the host G: scan lock under CHANNEL_PG_PRIMARY with no warm cache — failing closed, no phony empty (#4131 B16)');
        throw new SharedStoreInaccessibleError(tryGetSharedStatePath(), true, 'scan-lock-contended');
      }
      // No cache and G: IS this seat's store (file backend / READ_PG fallback):
      // there is nothing else to serve. One foreground caller cannot storm
      // DriveFS, and the background/reconcile passes stay serialized by the lock.
      logger.warn('Inbox rebuild proceeding WITHOUT the host scan lock — no cache to serve (#4131 B16)');
      return await this.rebuildInboxCacheLocked(files, opts?.deadlineAt);
    }
    try {
      return await this.rebuildInboxCacheLocked(files, opts?.deadlineAt);
    } finally {
      await releaseScanLock().catch(() => { /* release is best-effort; staleness covers a failure */ });
    }
  }

  /**
   * Body of {@link rebuildInboxCache}, run while the host G: scan lock is
   * held (#4131 B16 extraction — one entry point, one lock, one release).
   *
   * @private
   */
  private async rebuildInboxCacheLocked(
    files: string[],
    deadlineAt?: number
  ): Promise<{ items: MessageListItem[]; full: Map<string, Message> }> {
    const now = Date.now();

    // Skip files that failed a recent read (negative cache): a cloud-only GDrive
    // file that timed out once will usually time out again for a while, and
    // re-reading it every 5-min rebuild burns ~10s on a read that can't succeed.
    // #3292 follow-up: read MOST RECENT FIRST. The pass is budget-bounded, so
    // its read ORDER decides WHAT a truncation sacrifices: ascending (readdir)
    // order dropped an arbitrary subset, while recency order keeps the newest
    // files, which are the ones a caller is most likely to act on. Ordering is
    // by EMBEDDED instant only (`compareByEmbeddedRecencyDesc`) — a name that
    // proves nothing cannot order a file.
    const readableFiles = files
      .filter(f => !this.isNegativelyCached(f))
      .sort(compareByEmbeddedRecencyDesc);
    this.warnOnExplicitIdStarvation(readableFiles, 'rebuild pass');
    const skippedCount = files.length - readableFiles.length;

    logger.info(`Building inbox cache (${readableFiles.length} files${skippedCount ? `, ${skippedCount} skipped (negative cache)` : ''}, concurrency=${MessageManager.READ_CONCURRENCY})`);

    // #5897 — a waiting deep caller passes the deadline it is already bounded
    // by, so lock wait + parse together stay within one rebuild budget.
    const deadline = deadlineAt ?? now + this.rebuildBudgetMs;
    const { items, full, truncated } = await this.parseInboxFiles(readableFiles, deadline);

    if (truncated && this.inboxCache !== null) {
      if (this.inboxCachePartial) {
        // #3292 follow-up. The guard below assumes the cache we hold is COMPLETE,
        // so a truncated pass is a strict subset of it and discarding the pass
        // loses nothing. Since #3292 that premise is false: the cache may be the
        // 100-file COLD-START SLICE, flagged partial. A truncated pass is then
        // NOT a subset — it is the only fresh reading of the pool anyone has
        // done — and discarding it throws away every file it read while the
        // slice stays in place, so the next attempt restarts from zero. On a
        // pool slow enough to truncate on every pass, the slice becomes the
        // terminal state and `deep: true` — an explicit request for the full
        // pool — keeps handing back the slice, silently.
        // Merge instead, union by id, so the reads survive.
        const mergedFull = new Map(this.inboxFullCache);
        for (const [id, message] of full) {
          mergedFull.set(id, message);
        }
        const mergedItems = [...mergedFull.values()].map(toInboxListItem);
        mergedItems.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

        this.inboxCache = mergedItems;
        this.inboxFullCache = mergedFull;
        this.contentBuiltAt = now;
        // Still incomplete, and it must SAY so: `false` would label a partial
        // pool complete, and `-1` keeps the next call rebuilding. Merging makes
        // progress possible; it does not make the pass exhaustive.
        this.inboxCachePartial = true;
        this.lastInboxFileCount = -1;
        this.cacheBuiltAt = now;
        return { items: mergedItems, full: mergedFull };
      }

      // A truncated pass is a SUBSET. Installing it would turn a complete cache
      // into a partial one — a regression no caller can see. Keep what we have;
      // -1 defeats the count check so the next call rebuilds, while the TTL still
      // throttles how often that happens.
      this.lastInboxFileCount = -1;
      this.cacheBuiltAt = now;
      return { items: this.inboxCache, full: this.inboxFullCache };
    }

    this.inboxCache = items;
    this.inboxFullCache = full;
    this.cacheBuiltAt = now;
    this.contentBuiltAt = now;
    // On a cold-start truncation there is nothing better to serve, so the partial
    // result IS installed — and it must be FLAGGED as such. `false` here would
    // hand a truncated pool to the caller labelled complete, which is exactly the
    // reading this flag exists to prevent. -1 forces the next call to finish the job.
    this.inboxCachePartial = truncated;
    this.lastInboxFileCount = truncated ? -1 : files.length;

    return { items, full };
  }

  /**
   * Parallel chunked read+parse of inbox files (#3292: extracted so the cold-start
   * recent slice and the full rebuild share the exact same per-file semantics —
   * read timeout, negative cache, phantom guard, sort).
   *
   * @private
   */
  private async parseInboxFiles(
    readableFiles: string[],
    deadline: number
  ): Promise<{ items: MessageListItem[]; full: Map<string, Message>; truncated: boolean }> {
    const items: MessageListItem[] = [];
    const full = new Map<string, Message>();
    let truncated = false;

    // Parallel chunked reads — the cap is derived from the threadpool
    // (#4131 B11(b)), then ADAPTED here: a chunk that fails at least half its
    // reads halves the batch and doubles the pause until the share recovers
    // (#4131 B18(b)). Without this, a rejected chunk was followed immediately
    // by another full-width one — the measured 230+ timeout storm.
    let index = 0;
    const initialConcurrency = MessageManager.READ_CONCURRENCY;
    let concurrency = initialConcurrency;
    // Starts at ZERO: a healthy pass must never pause. The base pause is
    // armed by the first failing chunk, not by the configuration.
    let backoffMs = 0;
    let downgradeLogged = false;

    while (index < readableFiles.length) {
      if (Date.now() >= deadline) {
        truncated = true;
        logger.warn(`Inbox cache rebuild hit its budget after ${index}/${readableFiles.length} files - returning early (#3205/#4131 B18)`);
        break;
      }
      const chunk = readableFiles.slice(index, index + concurrency);
      index += chunk.length;
      const results = await Promise.allSettled(
        chunk.map(async file => {
          // Bound each read against GDrive cloud-only hangs: allSettled waits
          // for every file in the chunk, so one hung read would wedge the whole
          // chunk (and thus inbox listing + the 3 cleanup ops) until the 120s
          // MCP tool timeout. On timeout, throw → this becomes a rejected
          // settled result → the existing rejected-handler below logs + skips
          // the file, so the inbox returns a partial result (#818 / #2267).
          //
          // #4131 lot 2: the deadline now CANCELS the read instead of only
          // abandoning it. `withReadTimeout` alone stopped waiting — a
          // cloud-only fetch kept churning the threadpool after its result was
          // discarded, and a slow-but-alive file was recorded as a failure.
          // `fs.readFile` honours the signal: queued work is dropped, an
          // in-flight read rejects and the chain stops. `withReadTimeout` stays
          // as the caller-bounding backstop behind READ_ABORT_GRACE_MS.
          //
          // Still reachable after the PG cut-over: this is the graceful
          // degradation path when the PG mailbox read returns null
          // (`readInbox`, "[channel-pg] PG mailbox read failed"), and the
          // primary path on every seat that has not flipped the flag.
          const content = await withReadTimeout(
            fs.readFile(join(this.inboxPath, file), {
              encoding: 'utf-8',
              signal: AbortSignal.timeout(this.readTimeoutMs),
            }),
            this.readTimeoutMs + MessageManager.READ_ABORT_GRACE_MS,
          );
          if (content === null) {
            throw new Error(`Inbox file read timed out (cloud-only?): ${file}`);
          }
          const message: Message = JSON.parse(content);
          return message;
        })
      );
      let chunkFailures = 0;
      for (let r = 0; r < results.length; r++) {
        const result = results[r];
        if (result.status === 'fulfilled') {
          const message = result.value;
          // Read succeeded — clear any negative-cache entry so a recovered file is
          // not skipped on the next build (#3205).
          this.clearReadFailure(chunk[r]);
          // Phantom-message guard: the inbox is LISTED by each file's internal `id`,
          // but every mutation (getMessage/markAsRead/archiveMessage/destroyMessage)
          // locates the file by reconstructing `inbox/${id}.json`. A file whose name
          // does not match its `id` is therefore listed forever yet can never be
          // opened, marked read, or archived — a silent un-actionable phantom.
          // Skip such files from the listing and warn so the operator can archive/rename.
          const fileName = chunk[r];
          if (fileName !== `${message.id}.json`) {
            logger.warn(`Inbox file name/id mismatch — skipping to avoid phantom listing: file="${fileName}", id="${message.id}" (expected "${message.id}.json"). Archive or rename this file.`);
            continue;
          }
          full.set(message.id, message);
          items.push(toInboxListItem(message));
        } else {
          chunkFailures++;
          const failedFile = chunk[r] ? join(this.inboxPath, chunk[r]) : 'unknown';
          // Record the read failure so the file is skipped on subsequent rebuilds
          // until the window elapses (or it reads successfully), #3205.
          if (chunk[r]) {
            this.noteReadFailure(chunk[r]);
          }
          logger.error(`Error reading message file during parallel cache build: ${failedFile}`, result.reason);
        }
      }

      // Adapt the batch width and pace to what the share actually returned.
      // Half-or-more failures = the share is refusing the current pressure:
      // shrink the batch and pause before the next one. A clean chunk resets
      // the pause and recovers one step of width, so a healthy pass pays nothing
      // and a recovered share returns to full speed quickly.
      if (chunkFailures > 0) {
        const majorityFailed = chunkFailures * 2 >= chunk.length;
        if (majorityFailed && concurrency > MessageManager.REBUILD_MIN_CONCURRENCY) {
          const next = Math.max(
            MessageManager.REBUILD_MIN_CONCURRENCY,
            Math.floor(concurrency / 2),
          );
          if (next < concurrency) {
            concurrency = next;
            if (!downgradeLogged) {
              downgradeLogged = true;
              logger.warn(`Inbox cache rebuild backing off: ${chunkFailures}/${chunk.length} reads failed, batch width now ${concurrency} (#4131 B18)`);
            }
          }
        }
        backoffMs = Math.min(
          MessageManager.REBUILD_BACKOFF_MAX_MS,
          Math.max(this.rebuildBackoffMs, backoffMs * 2),
        );
      } else {
        backoffMs = 0;
        if (concurrency < initialConcurrency) concurrency++;
      }

      if (index < readableFiles.length) {
        if (Date.now() + backoffMs >= deadline) {
          truncated = true;
          logger.warn(`Inbox cache rebuild hit its budget after ${index}/${readableFiles.length} files (no time left for the next batch) - returning early (#3205/#4131 B18)`);
          break;
        }
        if (backoffMs > 0) {
          await new Promise(resolve => setTimeout(resolve, backoffMs));
        }
      }
    }

    // Sort by timestamp descending (most recent first) once
    items.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

    return { items, full, truncated };
  }

  /**
   * Génère un ID unique pour un message
   * Format: msg-YYYYMMDDTHHMMSS-{random}
   *
   * #3292: le `T` est STRUCTUREL, pas décoratif — `toISOString()` le conserve
   * en position 9 et c'est lui que `EMBEDDED_TIMESTAMP_RE` (`^msg-\d{8}T\d{6}-`)
   * ancre : le tri par récence embarquée des lectures bornées ne reconnaît
   * QUE cette forme exacte. Une docstring sans le `T` (l'ancienne) décrit un
   * format que le générateur ne produit pas.
   *
   * @returns ID unique du message
   * @private
   */
  private generateMessageId(): string {
    const timestamp = new Date()
      .toISOString()
      .replace(/[-:.]/g, '')
      .slice(0, 15); // YYYYMMDDHHmmssS
    const random = Math.random().toString(36).substring(2, 8);
    return `msg-${timestamp}-${random}`;
  }

  /**
   * Envoie un message à une autre machine
   * 
   * Crée le message dans l'inbox du destinataire et dans
   * le répertoire sent de l'expéditeur.
   * 
   * @param from ID de la machine émettrice
   * @param to ID de la machine destinataire
   * @param subject Sujet du message
   * @param body Corps du message (markdown supporté)
   * @param priority Priorité du message (défaut: MEDIUM)
   * @param tags Tags optionnels
   * @param threadId ID du thread de conversation
   * @param replyTo ID du message auquel on répond
   * @returns Le message créé
   */
  /**
   * Parse a duration string (e.g. "30m", "2h", "1d") to milliseconds.
   * Supported units: m (minutes), h (hours), d (days).
   * @returns Duration in ms, or null if invalid
   */
  static parseDuration(duration: string): number | null {
    const match = duration.match(/^(\d+)(m|h|d)$/);
    if (!match) return null;
    const value = parseInt(match[1], 10);
    switch (match[2]) {
      case 'm': return value * 60 * 1000;
      case 'h': return value * 60 * 60 * 1000;
      case 'd': return value * 24 * 60 * 60 * 1000;
      default: return null;
    }
  }

  async sendMessage(
    from: string,
    to: string,
    subject: string,
    body: string,
    priority: 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT' = 'MEDIUM',
    tags?: string[],
    threadId?: string,
    replyTo?: string,
    options?: {
      auto_destruct?: boolean;
      destruct_after_read_by?: string[];
      destruct_after?: string;
      /** #3654 — clé d'idempotence explicite : persistée telle quelle. */
      messageId?: string;
    }
  ): Promise<Message> {
    logger.info(`Sending message from ${from} to ${to}`);

    // #3584 — même frontière de publication que `writeDashboardFile` : un DM est
    // persisté vers le store partagé PUIS le miroir PG, exactement comme un
    // dashboard, et la demande 1 de l'issue couvre `roosync_messages send`
    // explicitement. Masquer à l'ENTRÉE : tous les chemins de persistance
    // ci-dessous (PG-primaire, fichiers inbox+sent, dual-write PG) partent de
    // ces valeurs — un masquage posé plus bas en laisserait un en clair.
    const maskedSubject = maskSecretTextForPublication(subject);
    const maskedBody = maskSecretTextForPublication(body);
    if (maskedSubject !== subject || maskedBody !== body) {
      // Jamais la valeur, ni sa longueur, ni son empreinte (cf. dashboard).
      logger.warn('[MESSAGES-REDACTION] secret masqué à l\'envoi (#3584)', {
        to,
        subjectMasked: maskedSubject !== subject,
        bodyMasked: maskedBody !== body
      });
    }
    subject = maskedSubject;
    body = maskedBody;

    // #3292 canonicalization: rewrite legacy short forms ("po-2024", "ai-01")
    // and capitalization variants to their canonical machineId before any
    // validation. Without this, every new message would re-pollute the inbox
    // with non-canonical `to` values, defeating both the sharding layout and
    // the matchesRecipient fix on the read side.
    from = canonicalizeFullId(from);
    to = canonicalizeFullId(to);

    // Validation anti-auto-messages (workspace-aware)
    // Same machine + same workspace = blocked
    // Same machine + different workspace = allowed
    const fromParsed = parseMachineWorkspace(from);
    const toParsed = parseMachineWorkspace(to);
    if (fromParsed.machineId === toParsed.machineId &&
        fromParsed.workspaceId === toParsed.workspaceId) {
      throw new MessageManagerError(
        `Auto-message interdit : ${from} ne peut pas envoyer de message à ${to}`,
        MessageManagerErrorCode.INVALID_RECIPIENT,
        { from, to, type: 'self-message' }
      );
    }

    // Dashed Claude-projects keys (e.g. "c--dev-roo-extensions") never match the
    // receiver's auto-detected workspace (a basename like "roo-extensions"), so
    // the recipient's inbox would list the message while getMessage/mark_read
    // deny it — the phantom "listed but introuvable" (friction po-2024). Reject
    // at the source: the convention is machine[:workspace-basename].
    if (toParsed.workspaceId && /^[a-zA-Z]--/.test(toParsed.workspaceId)) {
      throw new MessageManagerError(
        `Destinataire invalide : « ${to} » cible la clé dashée « ${toParsed.workspaceId} », que le destinataire ne pourra jamais faire correspondre à son workspace auto-détecté. ` +
        `Convention : « machine » (toute la machine) ou « machine:basename-du-workspace » (ex. « myia-po-2024:roo-extensions »).`,
        MessageManagerErrorCode.INVALID_RECIPIENT,
        { from, to, type: 'dashed-workspace-key' }
      );
    }

    // #4131 G-A — the same phantom class has two more shapes, and both are
    // DECIDABLE here, so they are refused here:
    //   - a second colon (`myia-po-2024:a:b`) — the workspace half can never
    //     equal a receiver basename, so no workspace matches it;
    //   - an empty machine (`:roo-extensions`) — matches no machine at all.
    // The REST of "unresolvable" is not decidable at send time: nothing holds a
    // fleet workspace registry (the roster depends on indexing partitioning,
    // #2591/#4131-G-M), so a sender cannot know whether `X:<ws>` exists. That
    // undecidable remainder is why the receiver-side archive grant exists — a
    // message we cannot promise will resolve must at least remain archivable.
    if (to.startsWith(':') || to.indexOf(':') !== to.lastIndexOf(':')) {
      throw new MessageManagerError(
        `Destinataire invalide : « ${to} » n'est pas une adresse résoluble. ` +
        `Convention : « machine » (toute la machine) ou « machine:basename-du-workspace » — un seul deux-points, machine non vide. ` +
        `Une machine vide ou un second deux-points ne peut correspondre à aucun destinataire : le message apparaîtrait dans l'inbox sans être lisible (classe phantom, #4131 G-A).`,
        MessageManagerErrorCode.INVALID_RECIPIENT,
        { from, to, type: 'malformed-address' }
      );
    }

    // Compute expires_at from destruct_after TTL
    let expiresAt: string | undefined;
    if (options?.destruct_after) {
      const ms = MessageManager.parseDuration(options.destruct_after);
      if (ms === null) {
        throw new MessageManagerError(
          `Invalid destruct_after format: "${options.destruct_after}". Use "30m", "2h", or "1d".`,
          MessageManagerErrorCode.INVALID_MESSAGE_FORMAT,
          { destruct_after: options.destruct_after }
        );
      }
      expiresAt = new Date(Date.now() + ms).toISOString();
    }

    // #3654 — clé d'idempotence explicite : elle est PERSISTÉE, pas seulement
    // consultée (review #1157 : une clé jamais stockée ne peut jamais absorber
    // un retry). Garde de course : si l'id existe déjà au moment de persister,
    // c'est un doublon concurrent de NOTRE propre envoi (le lookup tool-layer
    // a déjà tourné) → absorption manager-level ; une entrée d'un AUTRE
    // expéditeur = collision → repli sur id auto (jamais d'écrasement de
    // données étrangères : `${id}.json` serait écrasé par writeFile).
    let explicitId: string | undefined;
    if (options?.messageId) {
      const candidate = options.messageId.trim();
      if (!EXPLICIT_MESSAGE_ID_RE.test(candidate)) {
        throw new MessageManagerError(
          `messageId invalide : « ${candidate} » — caractères autorisés [A-Za-z0-9._:-], 1-128 caractères (l'id devient un nom de fichier, jamais un séparateur de chemin)`,
          MessageManagerErrorCode.INVALID_MESSAGE_FORMAT,
          { messageId: candidate }
        );
      }
      const existing = await this.getMessage(candidate, undefined, 'read', { outgoingKey: true });
      if (existing) {
        if (existing.from === from) {
          logger.info('[#3654] sendMessage absorbé — messageId explicite déjà persisté', {
            messageId: candidate,
            existingTimestamp: existing.timestamp
          });
          return existing;
        }
        logger.warn('[#3654] collision messageId — entrée existante d\'un autre expéditeur, repli sur id auto', {
          messageId: candidate,
          existingFrom: existing.from,
          callerFrom: from
        });
      } else {
        explicitId = candidate;
      }
    }

    const message: Message = {
      id: explicitId ?? this.generateMessageId(),
      from,
      to,
      subject,
      body,
      priority,
      timestamp: new Date().toISOString(),
      status: 'unread',
      tags,
      thread_id: threadId,
      reply_to: replyTo,
      ...(options?.auto_destruct ? {
        auto_destruct: true,
        ...(options.destruct_after_read_by ? { destruct_after_read_by: options.destruct_after_read_by } : {}),
        ...(options.destruct_after ? { destruct_after: options.destruct_after } : {}),
        ...(expiresAt ? { expires_at: expiresAt } : {})
      } : {}),
      // #6040 B — TTL SEUL (sans `auto_destruct`) : le message expire à
      // l'échéance mais n'est PAS détruit à la lecture. Une livraison de pièce
      // de clé a besoin de cette forme : le destinataire marque le message lu
      // AVANT de récupérer la pièce — une destruction à la lecture perdrait la
      // clé. `destruct_after` seul ne faisait RIEN avant ce changement (la
      // durée de vie était ignorée sans `auto_destruct`) : il la porte enfin.
      ...(!options?.auto_destruct && options?.destruct_after ? {
        destruct_after: options.destruct_after,
        ...(expiresAt ? { expires_at: expiresAt } : {})
      } : {})
    };

    try {
      // #3151 Phase D — PG-primary write: persist to roosync_messages and
      // skip the GDrive files entirely (GDrive = read-only legacy archive).
      // insertRooSyncMessagePrimary returns false on PG failure, falling
      // through to the file path below — the send is never lost as long as
      // the file path can still be written: see the lazy mkdir just below.
      if (isChannelPgPrimary()) {
        if (await insertRooSyncMessagePrimary(message)) {
          noteChannelMessageStorageOutcome(message, 'pg');
          this.addToCache(message);
          logger.info(`Message sent (PG primary): ${message.id}`);
          return message;
        }
        // #5884 — PG-primaire armé et l'insert a été REFUSÉ : le message ne
        // vivra que dans les fichiers GDrive. La trace voyage avec l'objet
        // rendu pour que send/reply cessent de répondre un succès plat.
        noteChannelMessageStorageOutcome(message, 'drive-only');
      }

      // #4596 (review follow-up): on a PG-primary seat the constructor no
      // longer creates these directories, so the fallback guarantees them
      // itself — here and only here, i.e. reached only once PG has failed. A
      // refused mkdir on a present root is NOT swallowed: the write would
      // fail anyway, and the failure must stay the caller's to see.
      ensureStoreSubdir(this.sharedStatePath, 'messages', 'inbox');
      ensureStoreSubdir(this.sharedStatePath, 'messages', 'sent');

      // Sauvegarder dans inbox du destinataire
      const inboxFile = join(this.inboxPath, `${message.id}.json`);
      await fs.writeFile(inboxFile, JSON.stringify(message, null, 2), 'utf-8');
      logger.info(`Message saved to inbox: ${inboxFile}`);

      // Sauvegarder dans sent de l'expéditeur
      const sentFile = join(this.sentPath, `${message.id}.json`);
      await fs.writeFile(sentFile, JSON.stringify(message, null, 2), 'utf-8');
      logger.info(`Message saved to sent: ${sentFile}`);

      this.addToCache(message);
      // #3151 Phase A: dual-write to PG (fire-and-forget, env-gated, never blocks GDrive)
      dualWriteRooSyncMessageToStore(message).catch(() => {});
      logger.info(`Message sent successfully: ${message.id}`);
      return message;
    } catch (error) {
      logger.error('Error sending message', error);
      throw error;
    }
  }

  /**
   * Met à jour les pièces jointes d'un message existant (#674)
   *
   * Met à jour les fichiers dans inbox/ et sent/ pour ajouter les refs d'attachments.
   *
   * @param messageId ID du message à mettre à jour
   * @param attachments Liste des références d'attachments à ajouter
   * @returns true quand les refs sont persistées dans au moins un store que la
   *   lecture consulte (fichiers GDrive ou row PG-primary). false = refs
   *   perdues : update PG-primary échoué ET aucun fichier écrit (#3270) —
   *   les blobs existent dans le store mais ne sont référencés nulle part.
   */
  async updateMessageAttachments(
    messageId: string,
    attachments: Array<{ uuid: string; filename: string; sizeBytes: number }>
  ): Promise<boolean> {
    const locations = [
      join(this.inboxPath, `${messageId}.json`),
      join(this.sentPath, `${messageId}.json`),
    ];

    let filesPersisted = false;
    for (const filePath of locations) {
      if (!existsSync(filePath)) continue;
      try {
        const raw = await fs.readFile(filePath, 'utf-8');
        const msg: Message = JSON.parse(raw);
        msg.attachments = attachments;
        await fs.writeFile(filePath, JSON.stringify(msg, null, 2), 'utf-8');
        filesPersisted = true;
      } catch (err) {
        logger.warn(`Failed to update attachments in ${filePath}`, err as Record<string, any>);
      }
    }
    // Targeted update: refresh cached message from the file we just wrote
    for (const filePath of locations) {
      if (existsSync(filePath) && filePath.startsWith(this.inboxPath)) {
        try {
          const raw = await fs.readFile(filePath, 'utf-8');
          const msg: Message = JSON.parse(raw);
          this.updateInCache(messageId, msg);
        } catch { /* non-critical */ }
      }
    }
    // #3151 Phase A: refresh attachment_refs on the PG copy (fire-and-forget).
    // Phase D: when PG is primary the files above are usually absent — the
    // PG row is then the ONLY copy of the refs, so the update is awaited AND
    // its result is read (#3270): false = refs persisted nowhere. When the
    // send fell back to the GDrive files (PG insert failed), those files
    // carry the refs — PG failure is then a degradation, not a loss.
    if (isChannelPgPrimary()) {
      const pgPersisted = await updateRooSyncMessagePrimary(
        messageId,
        { attachment_refs: attachments ?? [] }
      );
      return pgPersisted || filesPersisted;
    }
    dualWriteRooSyncAttachmentRefs(messageId, attachments).catch(() => {});
    return true;
  }

  /**
   * #4131 B16 — route a channel read whose PG half is unavailable (fresh
   * failure, or the breaker is open so PG was not even probed).
   *
   * UNDER `CHANNEL_PG_PRIMARY` the historical GDrive fan-out is FORBIDDEN: it
   * is the self-feeding loop of the 22-23/10 incident (PG connect timeout →
   * libuv threadpool stall → G: reads stall → more timeouts, mechanism
   * c.6353386994), and G: is not authoritative there anyway — PG-only sends
   * never file (po-2028 « original introuvable », 23/10). Serve the warm
   * in-memory inbox cache STALE when there is one; otherwise fail CLOSED:
   * an explicit error, never the phony empty inbox #3459 forbids. Routing
   * BEFORE the #4293 store-down check is deliberate — a warm cache is served
   * even when G: is down, which is strictly better than throwing, and the
   * no-cache branch throws the same error #4293 would.
   *
   * Non-PG_PRIMARY seats keep the graceful GDrive fallback unchanged — there
   * G: IS the primary store and its fallback is the designed degradation.
   *
   * @returns 'cache-stale' (serve `this.inboxCache`, zero GDrive IO) or
   *   'gdrive-fallback' (legacy path, unchanged).
   * @throws SharedStoreInaccessibleError when PG_PRIMARY and no warm cache.
   */
  private routeChannelPgUnavailable(context: string, cause: 'pg-failed' | 'breaker-open'): 'cache-stale' | 'gdrive-fallback' {
    if (!isChannelPgPrimary()) return 'gdrive-fallback';
    if (this.inboxCache !== null) {
      const ageS = Math.max(0, Math.round((Date.now() - this.contentBuiltAt) / 1000));
      logger.warn(
        `[channel-pg] B16: ${context} (${cause}) — PG unavailable, serving in-memory inbox cache STALE ` +
        `(${this.inboxCache.length} items, built ${ageS}s ago${this.inboxCachePartial ? ', partial' : ''}) (#4131)`
      );
      return 'cache-stale';
    }
    logger.warn(`[channel-pg] B16: ${context} (${cause}) — PG unavailable and no warm cache: failing closed, no GDrive fan-out under PG_PRIMARY (#4131)`);
    const storePath = tryGetSharedStatePath();
    throw new SharedStoreInaccessibleError(storePath, true, storeAbsentOrPgUnavailable(storePath));
  }

  /**
   * #4131 B16 — filter + paginate cache entries for a mailbox read. Body of
   * the GDrive path extracted verbatim so the stale-cache serve filters
   * identically WITHOUT re-entering `ensureInboxCache` (whose rebuilds are
   * exactly the GDrive scan B16 forbids under PG_PRIMARY).
   */
  private filterInboxItemsFor(
    items: MessageListItem[],
    full: Map<string, Message>,
    machineId: string,
    status: 'unread' | 'read' | 'all' | undefined,
    workspaceId: string | undefined,
    fromFilter?: string,
    subjectFilter?: string,
    priorityFilter?: string,
    limit?: number,
    page?: number,
    perPage?: number
  ): MessageListItem[] {
    if (items.length === 0) return [];

    // Filter from cache (items are already sorted by timestamp desc)
    const filtered: MessageListItem[] = [];

    for (const item of items) {
      // Filter by recipient (workspace-aware) — need full message for broadcast read_by
      const fullMsg = full.get(item.id);
      if (!fullMsg) continue;

      if (!matchesRecipient(fullMsg.to, machineId, workspaceId)) {
        continue;
      }

      // Filter by status — per-machine for broadcasts (#629)
      if (status && status !== 'all') {
        const perReader = perReaderStatus(fullMsg, machineId, workspaceId);
        if (perReader !== null) {
          if (perReader !== status) continue;
        } else {
          if (fullMsg.status !== status) continue;
        }
      }

      // #2307 Phase 4: For broadcast messages, adjust status per-machine so
      // callers (read.ts inbox display) see the correct read/unread state.
      // Without this, broadcast messages always show "unread" even after being read.
      const perReader = perReaderStatus(fullMsg, machineId, workspaceId);
      if (perReader !== null) {
        filtered.push({ ...item, status: perReader });
      } else {
        filtered.push(item);
      }
    }

    // #3351: sender/subject filters — applied BEFORE pagination (#638) so
    // limit/page slice the FILTERED set. Semantics mirror bulkOperation
    // (case-insensitive substring, AND logic; priority = exact equality)
    // so both surfaces read the pool the same way.
    const matching = this.applyInboxFilters(filtered, fromFilter, subjectFilter, priorityFilter);

    // Apply pagination (#638)
    const result = this.paginateItems(matching, limit, page, perPage);

    logger.info(`Returning ${result.length}/${matching.length} messages (cached)`);
    return result;
  }

  /**
   * Lit la boîte de réception d'une machine
   *
   * Filtre les messages par destinataire et statut, puis les trie
   * par ordre chronologique décroissant (plus récents en premier).
   *
   * Supporte le format workspace: "machineId:workspaceId"
   * - Messages à "machineId" (sans workspace) → visibles par tous les workspaces
   * - Messages à "machineId:workspaceId" → visibles uniquement par ce workspace
   * - Messages à "all" → visibles par tous
   *
   * @param machineId ID de la machine destinataire
   * @param status Filtrer par statut (unread, read, all)
   * @param limit Nombre maximum de messages à retourner
   * @param workspaceId ID optionnel du workspace pour filtrage
   * @returns Liste des messages correspondants
   */
  async readInbox(
    machineId: string,
    status?: 'unread' | 'read' | 'all',
    limit?: number,
    workspaceId?: string,
    page?: number,
    perPage?: number,
    deep?: boolean,
    fromFilter?: string,
    subjectFilter?: string,
    priorityFilter?: string
  ): Promise<MessageListItem[]> {
    const effectiveWorkspaceId = workspaceId;
    logger.info(`Reading inbox for: ${machineId}${effectiveWorkspaceId ? ':' + effectiveWorkspaceId : ''}`, { fromFilter, subjectFilter, priorityFilter });

    // #3151 Phase B — PG-primary read (env-gated). null = PG unavailable →
    // dégradation gracieuse vers GDrive ci-dessous.
    // #4131 B11(b): readInbox has ONE ensureInboxCache call, shared by the
    // nominal GDrive path and the PG-failure fallback. Only the FALLBACK
    // downgrades `deep` (see below); this flag is what tells them apart.
    // #4131 B16: a PG failure no longer falls to GDrive on a PG_PRIMARY seat
    // (breaker + stale-cache/fail-closed routing — routeChannelPgUnavailable).
    let pgFailed = false;
    const pgReader = getChannelPgReader();
    if (pgReader) {
      // #4131 B16 — the breaker is a PG_PRIMARY mechanism: on a non-primary
      // READ_PG seat the per-call GDrive fallback IS the design, so neither
      // the trip nor the probe-skip applies there (pre-B16 behaviour kept).
      if (isChannelPgPrimary() && channelPgBreakerOpen()) {
        if (this.routeChannelPgUnavailable('inbox read', 'breaker-open') === 'cache-stale') {
          return this.filterInboxItemsFor(this.inboxCache!, this.inboxFullCache, machineId, status, effectiveWorkspaceId, fromFilter, subjectFilter, priorityFilter, limit, page, perPage);
        }
      } else {
        const startedAt = Date.now();
        // #4731 lever 3 (b) — the page window in SQL when the call allows it
        // (bare machine id, no filter, an explicit window). Null otherwise:
        // the historic full-mailbox read applies, unchanged.
        const pagePlan = typeof pgReader.getRooSyncMailboxPage === 'function'
          ? planChannelInboxPage({
              machineId,
              page,
              perPage,
              limit,
              hasFilters: !!(fromFilter || subjectFilter || priorityFilter),
            })
          : null;
        const pgItems = pagePlan
          ? await readChannelInboxPageFromPg(pgReader, machineId, status, effectiveWorkspaceId, pagePlan)
          : await readChannelInboxFromPg(pgReader, machineId, status, effectiveWorkspaceId);
        if (pgItems !== null) {
          noteChannelPgReadSuccess();
          // #3351: filters apply BEFORE pagination so limit/page slice the
          // filtered set on the PG path too, never the raw one.
          const matching = this.applyInboxFilters(pgItems, fromFilter, subjectFilter, priorityFilter);
          logger.info(
            `[channel-pg] inbox ${pagePlan ? 'page' : 'list'} served from PG in ${Date.now() - startedAt}ms (${matching.length}/${pgItems.length} items)`
          );
          // A page is ALREADY the window — re-slicing it in JS would cut it
          // twice, and the second cut lands past its end.
          return pagePlan ? matching : this.paginateItems(matching, limit, page, perPage);
        }
        noteChannelPgReadFailure();
        // #4131 B16 — under PG_PRIMARY: stale cache or fail-closed, BEFORE the
        // #4293 store-down check (see routeChannelPgUnavailable for why).
        if (this.routeChannelPgUnavailable('inbox read', 'pg-failed') === 'cache-stale') {
          return this.filterInboxItemsFor(this.inboxCache!, this.inboxFullCache, machineId, status, effectiveWorkspaceId, fromFilter, subjectFilter, priorityFilter, limit, page, perPage);
        }
        if (!isSharedPathAccessible()) {
          // #4293: the store is down AND PG did not serve the mailbox. Falling
          // through would scan absent directories and return [] — the phony
          // "empty inbox" #3459 exists to forbid.
          throw new SharedStoreInaccessibleError(tryGetSharedStatePath(), true);
        }
        logger.warn('[channel-pg] PG mailbox read failed — falling back to GDrive');
        pgFailed = true;
      }
    }

    try {
      // Use cached data (#638 perf optimization). deep: skip the #3292 cold-start
      // recent slice and wait for the full pool instead.
      //
      // #4131 B11(b): on a PG failure — and ONLY there — the caller's `deep` is
      // not forwarded. That path is already degraded, and awaiting a full G:
      // rebuild (`deep` + a #3292 partial cache → the awaited rebuild) is what
      // turned a PG hiccup into a 60s inbox call. A warm cache — the partial
      // slice included — is then served immediately and refreshed in the
      // background; only a cache with nothing to hand back makes the caller
      // wait, which is the cold-start case and unavoidable. The nominal GDrive
      // path (PG gated off, or PG serving) keeps honouring `deep` exactly as
      // before: there, "wait for the full pool" is the caller's explicit ask.
      const { items, full } = await this.ensureInboxCache({ deep: pgFailed ? false : deep });
      return this.filterInboxItemsFor(items, full, machineId, status, effectiveWorkspaceId, fromFilter, subjectFilter, priorityFilter, limit, page, perPage);
    } catch (error) {
      // #4131 B16 review — a fail-closed verdict must REACH the caller. Turning
      // SharedStoreInaccessibleError into `[]` here would re-create, one frame
      // above, the phony empty the rebuild guard just refused to return.
      if (error instanceof SharedStoreInaccessibleError) throw error;
      logger.error('Error reading inbox', error);
      return [];
    }
  }

  /**
   * #3351: inbox sender/subject predicates, shared by the PG and cache read
   * paths. Case-insensitive substring match, AND logic when both provided —
   * the exact semantics of bulkOperation's filters. #3351 suite 07/09:
   * priority joins as exact equality (enum, mirroring bulkOperation L~2129),
   * honored instead of rejected after the 06-07/09 retry loops.
   */
  private applyInboxFilters(
    items: MessageListItem[],
    fromFilter?: string,
    subjectFilter?: string,
    priorityFilter?: string
  ): MessageListItem[] {
    if (!fromFilter && !subjectFilter && !priorityFilter) return items;
    const from = fromFilter?.toLowerCase();
    const subject = subjectFilter?.toLowerCase();
    return items.filter(m =>
      (!from || m.from.toLowerCase().includes(from)) &&
      (!subject || m.subject.toLowerCase().includes(subject)) &&
      (!priorityFilter || m.priority === priorityFilter)
    );
  }

  /**
   * Shared pagination for the inbox read paths (#638 semantics, unchanged):
   * explicit page/perPage first, then limit, then everything.
   */
  private paginateItems(
    items: MessageListItem[],
    limit?: number,
    page?: number,
    perPage?: number
  ): MessageListItem[] {
    if (page !== undefined && perPage !== undefined && perPage > 0) {
      const startIdx = (page - 1) * perPage;
      return items.slice(startIdx, startIdx + perPage);
    }
    if (limit) {
      return items.slice(0, limit);
    }
    return items;
  }

  /**
   * Returns the total count of filtered messages (for pagination metadata).
   * Uses the same cache as readInbox for consistency.
   */
  async getFilteredCount(
    machineId: string,
    status?: 'unread' | 'read' | 'all',
    workspaceId?: string,
    deep?: boolean
  ): Promise<{ total: number; unread: number; read: number }> {
    const effectiveWorkspaceId = workspaceId;

    // #3151 Phase B — PG-primary count, GDrive fallback.
    // #4131 B16 — under PG_PRIMARY a failed count serves the warm cache stale
    // or fails closed; it never rebuilds the GDrive cache to count.
    const pgReader = getChannelPgReader();
    if (pgReader) {
      // #4131 B16 — primary-only, like readInbox (non-primary seats keep the
      // per-call GDrive fallback design).
      if (isChannelPgPrimary() && channelPgBreakerOpen()) {
        if (this.routeChannelPgUnavailable('inbox count', 'breaker-open') === 'cache-stale') {
          return this.countInboxCacheFor(this.inboxCache!, this.inboxFullCache, machineId, effectiveWorkspaceId);
        }
      } else {
        const pgCounts = await countChannelInboxFromPg(pgReader, machineId, effectiveWorkspaceId);
        if (pgCounts !== null) {
          noteChannelPgReadSuccess();
          return pgCounts;
        }
        noteChannelPgReadFailure();
        if (this.routeChannelPgUnavailable('inbox count', 'pg-failed') === 'cache-stale') {
          return this.countInboxCacheFor(this.inboxCache!, this.inboxFullCache, machineId, effectiveWorkspaceId);
        }
        logger.warn('[channel-pg] PG mailbox count failed — falling back to GDrive');
      }
    }

    const { items, full } = await this.ensureInboxCache({ deep });
    return this.countInboxCacheFor(items, full, machineId, effectiveWorkspaceId);
  }

  /**
   * Count from a cache snapshot (#4131 B16: extracted from getFilteredCount's
   * fallback body so the stale-cache serve counts identically without
   * re-entering ensureInboxCache).
   */
  private countInboxCacheFor(
    items: MessageListItem[],
    full: Map<string, Message>,
    machineId: string,
    workspaceId: string | undefined
  ): { total: number; unread: number; read: number } {
    let total = 0;
    let unread = 0;
    let read = 0;

    for (const item of items) {
      const fullMsg = full.get(item.id);
      if (!fullMsg) continue;
      if (!matchesRecipient(fullMsg.to, machineId, workspaceId)) continue;

      total++;
      const perReader = perReaderStatus(fullMsg, machineId, workspaceId);
      const isUnreadForMachine =
        perReader !== null ? perReader === 'unread' : fullMsg.status === 'unread';

      if (isUnreadForMachine) unread++;
      else read++;
    }

    return { total, unread, read };
  }

  /**
   * #5431 volet 2 (a) — the UNREAD priority breakdown of the local mailbox.
   *
   * The background tick asks for it every minute: the notification footer
   * needs the unread count and the URGENT/HIGH counts. It used to read 1,000
   * unread rows per tick to derive them — a cost proportional to the backlog,
   * and above 1,000 unread a LOWER bound rather than the truth. One aggregate
   * row answers all three, next to the 50-row page the tick reads for the
   * notification diff.
   *
   * @returns `{ unread, urgent, high }`, or null when neither PG nor the cache
   *   can answer — the caller then falls back to the page's own numbers.
   * @throws `SharedStoreInaccessibleError` on a PG-primary host whose in-memory
   *   inbox cache is not warm and whose PG cannot answer (#4131 B16: failing
   *   closed, no GDrive fan-out). The caller catches it and keeps the page's
   *   own numbers.
   */
  async getUnreadPriorityCounts(
    machineId: string,
    workspaceId?: string,
    deep?: boolean
  ): Promise<{ unread: number; urgent: number; high: number } | null> {
    const pgReader = getChannelPgReader();
    if (pgReader) {
      if (isChannelPgPrimary() && channelPgBreakerOpen()) {
        if (this.routeChannelPgUnavailable('inbox priority count', 'breaker-open') === 'cache-stale') {
          return this.countUnreadPrioritiesInCache(this.inboxCache!, this.inboxFullCache, machineId, workspaceId);
        }
      } else {
        const startedAt = Date.now();
        const pgCounts = await countChannelUnreadPrioritiesFromPg(pgReader, machineId, workspaceId);
        if (pgCounts !== null) {
          noteChannelPgReadSuccess();
          // The line the 24 h reading of the background tick counts (#5431
          // closure): one per tick, with its duration — the page read logs
          // its own.
          logger.info(
            `[channel-pg] unread priority counts served from PG in ${Date.now() - startedAt}ms ` +
            `(${pgCounts.unread} unread, ${pgCounts.urgent} URGENT, ${pgCounts.high} HIGH)`
          );
          return pgCounts;
        }
        noteChannelPgReadFailure();
        if (this.routeChannelPgUnavailable('inbox priority count', 'pg-failed') === 'cache-stale') {
          return this.countUnreadPrioritiesInCache(this.inboxCache!, this.inboxFullCache, machineId, workspaceId);
        }
        logger.warn('[channel-pg] PG mailbox priority count failed — falling back to GDrive');
      }
    }

    const { items, full } = await this.ensureInboxCache({ deep });
    return this.countUnreadPrioritiesInCache(items, full, machineId, workspaceId);
  }

  /**
   * The UNREAD priority breakdown from a cache snapshot (#5431 volet 2 (a)).
   *
   * Same snapshot, same recipient and status rules as `countInboxCacheFor`:
   * a partial cache yields a partial count, and the footer says so (the
   * "tranche récente du cache" scope note).
   */
  private countUnreadPrioritiesInCache(
    items: MessageListItem[],
    full: Map<string, Message>,
    machineId: string,
    workspaceId: string | undefined
  ): { unread: number; urgent: number; high: number } {
    let unread = 0;
    let urgent = 0;
    let high = 0;

    for (const item of items) {
      const fullMsg = full.get(item.id);
      if (!fullMsg) continue;
      if (!matchesRecipient(fullMsg.to, machineId, workspaceId)) continue;

      const perReader = perReaderStatus(fullMsg, machineId, workspaceId);
      const isUnreadForMachine =
        perReader !== null ? perReader === 'unread' : fullMsg.status === 'unread';
      if (!isUnreadForMachine) continue;

      unread++;
      if (fullMsg.priority === 'URGENT') urgent++;
      else if (fullMsg.priority === 'HIGH') high++;
    }

    return { unread, urgent, high };
  }

  /**
   * #2287 access verdict shared by the PG and GDrive paths of `getMessage`:
   * `'full'` if the caller is the recipient (workspace-aware) or the sender.
   * No callerId → `'full'` (backward compat, matches the original behavior).
   *
   * `scope` widens the rule for the ONE non-reading caller (#4131 G-A, B8):
   * `'archive'` also allows the caller's MACHINE when the workspace half of the
   * address resolves to nothing — see `matchesMachineTarget`. Without it, a
   * message addressed to `X:<unresolvable>` is readable by nobody AND
   * archivable by nobody, so it can never leave the store. Reading is
   * untouched: the default is `'read'`.
   */
  private messageAccessVerdict(
    message: Message,
    callerId?: string,
    scope: MessageAccessScope = 'read'
  ): MessageAccessVerdict {
    if (!callerId) return 'full';
    const caller = parseMachineWorkspace(callerId);
    const isRecipient = matchesRecipient(message.to, caller.machineId, caller.workspaceId);
    const isSender = parseMachineWorkspace(message.from).machineId === caller.machineId;
    if (isRecipient || isSender) return 'full';
    // The relaxation is an ENVELOPE grant, not a read: see MessageAccessVerdict.
    if (scope === 'archive' && matchesMachineTarget(message.to, caller.machineId)) {
      return 'envelope';
    }
    return 'denied';
  }

  /**
   * #2287 denied path — throw instead of returning null. A null from getMessage
   * renders as "Message introuvable / peut-être supprimé" in every tool, which
   * lied about messages that exist and are simply addressed elsewhere (po-2024:
   * dashed Claude-projects keys like "c--dev-roo-extensions" never match the
   * receiver's auto-detected workspace basename, so the inbox lists the message
   * while getMessage/mark_read report it missing).
   * #3591 second class: the caller itself can be wrong — seats going through the
   * mcp-remote/myia-mcp-proxy chain get their caller resolved server-side from
   * the fleet-shared token (always the proxy host), not from the seat's
   * ROOSYNC_MACHINE_ID. The message below hints at both classes.
   */
  private accessDeniedError(messageId: string, message: Message, callerId: string): MessageManagerError {
    return new MessageManagerError(
      `Accès refusé : le message ${messageId} existe mais est adressé à « ${message.to} » (expéditeur « ${message.from} ») ; l'appelant est « ${callerId} ». ` +
      `Convention d'adressage : « machine » (toute la machine) ou « machine:basename-du-workspace » (ex. « myia-po-2024:roo-extensions »). ` +
      `Une clé dashée de projet Claude (ex. « c--dev-roo-extensions ») ne correspond jamais au workspace auto-détecté du destinataire — le message apparaît alors dans son inbox mais reste illisible. ` +
      `Autre classe connue (#3230, #3591) : un siège passant par la chaîne mcp-remote/myia-mcp-proxy (jeton fleet-shared) a son appelant résolu côté serveur — « l'appelant » ci-dessus est alors l'identité du process RSM, sans rapport avec le ROOSYNC_MACHINE_ID du client. Remède #3591 : assertez votre identité réelle via le paramètre « as » (machine ou machine:workspace), honoré si la machine est listée dans ROOSYNC_TRUSTED_CALLER_IDS sur le process serveur.`,
      MessageManagerErrorCode.ACCESS_DENIED,
      { messageId, to: message.to, from: message.from, caller: callerId }
    );
  }

  /**
   * Obtient un message spécifique par son ID
   *
   * Cherche dans PG (Phase B, env-gated) puis inbox, sent, puis archive.
   * Vérifie que le message est destiné au caller (machine + workspace) (#2287).
   *
   * @param messageId ID du message à récupérer
   * @param callerId ID complet du caller (machine:workspace) pour vérification d'accès
   * @param accessScope `'read'` (défaut) = destinataire ou expéditeur, portée
   *   workspace. `'archive'` = idem, plus la MACHINE du caller quand la moitié
   *   workspace de l'adresse ne se résout à rien (#4131 G-A, B8) — un message
   *   que personne ne peut archiver ne quitte jamais le store.
   * @param options.outgoingKey L'id est la clé d'idempotence d'un message qui
   *   PART, pas un message à lire (roo-extensions#5782). Sous PG primaire,
   *   « absent de PG » est alors une réponse complète : aucun chemin G: n'est
   *   lu, et un id déjà pris par un autre expéditeur est rendu tel quel,
   *   puisque l'appelant compare `from`. PG muet → chemin habituel.
   * @returns Le message complet ou null si introuvable
   * @throws MessageManagerError ACCESS_DENIED si le message existe mais est adressé
   *   à un autre machine:workspace que celui du caller (po-2024)
   */
  async getMessage(
    messageId: string,
    callerId?: string,
    accessScope: MessageAccessScope = 'read',
    options: { outgoingKey?: boolean } = {}
  ): Promise<Message | null> {
    logger.info(`Getting message: ${messageId}`);

    if (options.outgoingKey && isChannelPgPrimary()) {
      const keyReader = getChannelPgReader();
      if (keyReader) {
        const lookup = await lookupChannelMessageInPg(keyReader, messageId);
        if (lookup.status === 'found') {
          // #5884 pt1 — absorbé DEPUIS PostgreSQL : le message est dans le magasin.
          noteChannelMessageStorageOutcome(lookup.message, 'pg');
          return lookup.message;
        }
        if (lookup.status === 'absent') return null;
      }
    }

    // #3151 Phase B — PG-primary lookup. null = PG unavailable OR unknown id;
    // both fall through to the GDrive paths (a miss is a miss on either side).
    //
    // Requires a callerId. On GDrive the filesystem itself was the access
    // boundary — a message addressed elsewhere is simply not in this machine's
    // inbox/sent/archive — which is why `messageAccessVerdict` can allow a
    // caller that provides no id. `roosync_messages` holds the whole fleet's
    // mail in one table, so that same allowance would hand a foreign message to
    // the five entry points that omit callerId (archive_message,
    // mark_message_read, reply_message, send threading, ToolUsageInterceptor) —
    // all of which read "found" as "it is in my mailbox". Those keep the
    // file-bounded path; only callers that identify themselves get the fast one.
    const pgReader = callerId ? getChannelPgReader() : null;
    if (pgReader) {
      const pgMessage = await getChannelMessageFromPg(pgReader, messageId);
      if (pgMessage) {
        const verdict = this.messageAccessVerdict(pgMessage, callerId, accessScope);
        if (verdict === 'denied') {
          logger.warn(`Access denied: message ${messageId} targets ${pgMessage.to}, caller is ${callerId}`);
          throw this.accessDeniedError(messageId, pgMessage, callerId!);
        }
        logger.info(`Message served from PG: ${messageId}`);
        return applyAccessVerdict(pgMessage, verdict);
      }
      if (!isSharedPathAccessible()) {
        // #4293: a PG miss with the store down is not a "message not found".
        // The file half could not be consulted at all — say so (fail-closed).
        throw new SharedStoreInaccessibleError(tryGetSharedStatePath(), true);
      }
      logger.info(`[channel-pg] message not in PG (or PG down) — trying GDrive paths: ${messageId}`);
    }

    const searchPaths = [
      join(this.inboxPath, `${messageId}.json`),
      join(this.sentPath, `${messageId}.json`),
      join(this.archivePath, `${messageId}.json`)
    ];

    // #3230 — the G: probe on a PG miss is BOUNDED (r2, review 5680631607).
    //
    // #4131 B16 forbade the GDrive fan-out under `CHANNEL_PG_PRIMARY` and the
    // inbox surfaces honour it; this lookup did not: a miss fell through to
    // three `existsSync` + `readFile` on G: with NO deadline, so a wedged
    // DriveFS held the tool call — and one libuv thread — indefinitely. The
    // bulk-scan path already bounds its per-file read
    // (`AbortSignal.timeout(this.readTimeoutMs)` inside `withReadTimeout`,
    // cache rebuild :1263); this applies the SAME convention, both halves of
    // it: one signal for the whole probe (budget `readTimeoutMs`, not 3×) AND
    // the `withReadTimeout(…, readTimeoutMs + READ_ABORT_GRACE_MS)` backstop —
    // the grace exists precisely for a wedged native read that never observes
    // the abort (:455-463), which is the case this probe names.
    //
    // Scope — PG-PRIMARY read path only (r2): classic G: seats and the five
    // no-callerId entry points keep the pre-#3230 unbounded read there; on a
    // classic seat G: is the primary surface, and a slow volume must not turn
    // a readable message into an error.
    //
    // The probe itself is kept: a message PG never received (sent by a
    // non-PG seat, or before this seat's cutover) is still legitimately
    // readable from the legacy archive. Only its COST is bounded.
    //
    // An abandoned probe is NOT a "message not found" (r2): the file half
    // could not be consulted at all, which is exactly what #4293 decided
    // twelve lines above must fail closed — `SharedStoreInaccessibleError`,
    // never a `null` an agent reads as "this message never existed".
    //
    // Kill-switch — `UNIFIED_STORE_CHANNEL_MISS_PROBE_ABORT=0` restores the
    // pre-#3230 unbounded read, for a seat that must never abandon a slow
    // DriveFS fetch. Read at CALL time, like every other gate in this codebase.
    const missProbeSignal = (): AbortSignal | undefined => {
      const raw = (process.env.UNIFIED_STORE_CHANNEL_MISS_PROBE_ABORT ?? '').trim().toLowerCase();
      if (['0', 'false', 'off', 'no', 'n', 'disable', 'disabled'].includes(raw)) return undefined;
      return AbortSignal.timeout(this.readTimeoutMs);
    };
    const probeSignal = isChannelPgPrimary() ? missProbeSignal() : undefined;
    let probeAbandoned = false;

    for (const filePath of searchPaths) {
      try {
        // No `existsSync` first: that stat is itself unbounded on a stalled
        // DriveFS and it doubles the probe's filesystem calls. A missing file
        // answers ENOENT, handled below exactly like the old `false`.
        const read = fs.readFile(
          filePath,
          probeSignal ? { encoding: 'utf-8', signal: probeSignal } : 'utf-8'
        );
        // Backstop: a wedged native read ignores the abort — bound the wait
        // itself, exactly like the bulk path (:1263). `null` = neither the
        // read nor the signal answered within the grace.
        const content = probeSignal
          ? await withReadTimeout(read, this.readTimeoutMs + MessageManager.READ_ABORT_GRACE_MS)
          : await read;
        if (content === null) {
          probeAbandoned = true;
          break;
        }
        const message: Message = JSON.parse(content);
        logger.info(`Message found in: ${filePath}`);

        // #2287: Verify workspace access — allow if caller is recipient OR sender
        const verdict = this.messageAccessVerdict(message, callerId, accessScope);
        if (verdict === 'denied') {
          logger.warn(`Access denied: message ${messageId} targets ${message.to}, caller is ${callerId}`);
          throw this.accessDeniedError(messageId, message, callerId!);
        }

        // #5884 pt1 — lookup d'idempotence sous PG primaire : ce message vient
        // du FICHIER (PG n'a pas répondu, sinon `lookup` aurait tranché plus
        // haut). Le rejeu d'un envoi drive-only porte le même avertissement
        // que la première tentative.
        const granted = applyAccessVerdict(message, verdict);
        if (options.outgoingKey && isChannelPgPrimary()) {
          noteChannelMessageStorageOutcome(granted, 'drive-only');
        }
        return granted;
      } catch (error) {
        // po-2024: the access-denied throw above is a protocol error, not a
        // filesystem error — never swallow it into "try the next path".
        if (error instanceof MessageManagerError) throw error;
        // Miss at this location — the same silent skip `existsSync` gave.
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'ENOENT' || code === 'ENOTDIR') continue;
        if (probeSignal?.aborted) {
          // Deadline spent: the volume is not answering. Probing the two
          // remaining paths on the SAME volume would only multiply the wait.
          probeAbandoned = true;
          break;
        }
        logger.error(`Error reading message from ${filePath}`, error);
      }
    }

    if (probeAbandoned) {
      logger.warn(
        `[channel-pg] G: miss probe abandoned after ${this.readTimeoutMs}ms (+grace) — ` +
        `DriveFS not answering (${messageId}) (#3230)`
      );
      // #4293 kin: the file half could not be consulted — fail closed, never
      // report "not found" for a volume that simply did not answer.
      throw new SharedStoreInaccessibleError(tryGetSharedStatePath(), true, 'store-unresponsive');
    }

    logger.warn(`Message not found: ${messageId}`);

    // #2307 Phase 4: If message was in cache but not on disk, it was likely
    // auto-archived between cache build and this call. Return the cached copy
    // (marked as archived) so callers can handle it as "already processed"
    // instead of returning "Message introuvable" to the agent.
    if (this.inboxFullCache.has(messageId)) {
      logger.info(`Stale cache entry for ${messageId} — returning cached copy as archived`);
      const cached = this.inboxFullCache.get(messageId)!;
      // Force cache rebuild so next call is fresh
      this.inboxCache = null;
      this.inboxFullCache = new Map();
      this.cacheBuiltAt = 0;
      this.contentBuiltAt = 0;
      this.lastInboxFileCount = -1;
      // po-2024: the inbox cache can hold messages the caller cannot access
      // (e.g. addressed to a dashed workspace key) — same denial as the disk path.
      const verdict = this.messageAccessVerdict(cached, callerId, accessScope);
      if (verdict === 'denied') {
        throw this.accessDeniedError(messageId, cached, callerId!);
      }
      // Return cached message with archived status so callers treat it as processed
      const cachedCopy = { ...applyAccessVerdict(cached, verdict), status: 'archived' as const };
      // #5884 pt1 — même règle que le retour fichier ci-dessus : copie hors PG.
      if (options.outgoingKey && isChannelPgPrimary()) {
        noteChannelMessageStorageOutcome(cachedCopy, 'drive-only');
      }
      return cachedCopy;
    }

    return null;
  }

  /**
   * Marque un message comme lu par une machine spécifique.
   *
   * Pour les messages broadcast (to: "all"), utilise le tracking per-machine
   * via read_by[]. Le status global ne passe à 'read' que quand la machine
   * spécifiée a lu (pour les messages ciblés) ou reste 'unread' pour les
   * broadcasts tant que d'autres machines ne l'ont pas lu.
   *
   * @param messageId ID du message à marquer comme lu
   * @param readerId ID de la machine qui lit (optionnel, défaut: machine locale)
   * @returns true si succès, false sinon
   */
  async markAsRead(messageId: string, readerId?: string): Promise<boolean> {
    logger.info(`Marking message as read: ${messageId}${readerId ? ` by ${readerId}` : ''}`);

    // #3151 Phase D — PG-primary mutation: the message lives in
    // roosync_messages (sends skip the files), so load and persist there.
    // Falls back to the file path when the row is unknown (legacy message,
    // GDrive-only) or when the PG update fails — for a PG-only message the
    // fallback then surfaces "not found" and the caller retries.
    // B13 (#4131) — a DUAL_WRITE seat without PG_PRIMARY (READ_PG host) must
    // still mutate PG-only rows: their GDrive file was never written, so the
    // PG_PRIMARY-only gate fell through to "not found". The file path below
    // stays authoritative whenever the file exists.
    const filePath = join(this.inboxPath, `${messageId}.json`);
    if (isChannelPgPrimary() || (isChannelPgWritable() && !existsSync(filePath))) {
      const reader = getChannelPgReader();
      if (reader) {
        const pgMessage = await getChannelMessageFromPg(reader, messageId);
        if (pgMessage) {
          if (!MessageManager.applyReadTracking(pgMessage, readerId)) {
            return false;
          }
          const isBroadcast = pgMessage.to === 'all' || pgMessage.to === 'All';
          // Machine-wide targets track per-workspace state (migrations/010,
          // #3960): a global `status='read'` flip here would hide the row from
          // the sibling workspaces of the machine on every PG read. A
          // workspace-less reader cannot be tracked per workspace — it falls
          // back to the global flip so the message can still clear at all
          // (same rule as applyReadTracking).
          const machineWide = isMachineWideTarget(pgMessage.to);
          const trackedPerWorkspace =
            machineWide && !!parseMachineWorkspace(readerId ?? '').workspaceId;
          const fields: RooSyncMessageUpdate = isBroadcast
            ? { read_by: pgMessage.read_by ?? [] }
            : machineWide
              ? trackedPerWorkspace
                ? { read_by_workspace: pgMessage.read_by_workspace ?? [] }
                : { status: 'read', read_at: new Date().toISOString() }
              : { status: 'read', read_at: new Date().toISOString() };
          fields.options = mapMessageToRow(pgMessage).options;
          if (await updateRooSyncMessagePrimary(messageId, fields)) {
            this.updateInCache(messageId, pgMessage);
            // Check auto-destruct conditions after read (#629)
            if (pgMessage.auto_destruct) {
              const shouldDestroy = this.checkAutoDestructCondition(pgMessage);
              if (shouldDestroy) {
                await this.destroyMessage(messageId, shouldDestroy);
              }
            }
            logger.info('Message marked as read (PG primary)');
            return true;
          }
          logger.warn(`[channel-pg] markAsRead: PG update failed for ${messageId} — trying GDrive path`);
        }
      }
    }

    if (!existsSync(filePath)) {
      // Phantom message fix (#2307 Phase 4): message may have been auto-archived
      // between cache build and this mutation. Check archive for idempotency.
      const archiveFile = join(this.archivePath, `${messageId}.json`);
      if (existsSync(archiveFile)) {
        logger.info(`Message found in archive (already processed): ${messageId}`);
        return true;
      }
      logger.warn(`Message not found in inbox or archive: ${messageId}`);
      return false;
    }

    try {
      const content = await fs.readFile(filePath, 'utf-8');
      const message: Message = JSON.parse(content);

      // #2287 guards + #629 per-machine tracking + targeted status flip —
      // shared with the PG-primary branch via applyReadTracking.
      if (!MessageManager.applyReadTracking(message, readerId)) {
        return false;
      }
      const isBroadcast = message.to === 'all' || message.to === 'All';

      await fs.writeFile(filePath, JSON.stringify(message, null, 2), 'utf-8');

      // #3151 Phase A.2/B — mirror the read transition. Targeted messages flip
      // status=read; broadcasts mirror `read_by` instead (migrations/005), since
      // a global 'read' would hide them from machines that have not read them.
      if (isBroadcast) {
        dualWriteRooSyncMessageBroadcastRead(messageId, message.read_by ?? []).catch(() => {});
      } else if (isMachineWideTarget(message.to)) {
        // Per-workspace read state now has its PG column (migrations/010):
        // mirror the array, never the global status — a global flip would hide
        // the message from the sibling workspaces of the machine (#3960).
        dualWriteRooSyncMessageWorkspaceRead(messageId, message.read_by_workspace ?? []).catch(() => {});
      } else {
        dualWriteRooSyncMessageRead(messageId).catch(() => {});
      }

      // Also update sent/ directory if message was sent from this machine
      const sentPath = join(this.sentPath, `${messageId}.json`);
      if (existsSync(sentPath)) {
        await fs.writeFile(sentPath, JSON.stringify(message, null, 2), 'utf-8');
        logger.info('Message also updated in sent/');
      }

      this.updateInCache(messageId, message);

      // Check auto-destruct conditions after read (#629)
      if (message.auto_destruct) {
        const shouldDestroy = this.checkAutoDestructCondition(message);
        if (shouldDestroy) {
          await this.destroyMessage(messageId, shouldDestroy);
        }
      }

      logger.info('Message marked as read');
      return true;
    } catch (error) {
      logger.error('Error marking message as read', error);
      return false;
    }
  }

  /**
   * Shared read-tracking mutation for markAsRead — #2287 workspace guard,
   * #2287/#629 access check + per-machine read_by/acknowledged_at tracking,
   * and the targeted (non-broadcast) status flip. Applied identically
   * whichever store the message was loaded from (GDrive file or PG row,
   * #3151 Phase D).
   *
   * @returns false when the reader is denied; true with `message` mutated.
   */
  private static applyReadTracking(message: Message, readerId?: string): boolean {
    // #4131 B17 — the logic moved to utils/read-tracking.ts so the worker CLI
    // (read-roosync-inbox.mjs --mark-read) applies the EXACT same per-reader
    // semantics as the MCP mark_read, without importing this class (cycle).
    // Delegation only; the private-static signature is kept for the callers
    // and tests that reference it through the class.
    return applyReadTracking(message, readerId);
  }

  /**
   * Check if auto-destruct conditions are met for a message.
   * @returns The destruction reason, or null if not yet ready
   */
  private checkAutoDestructCondition(message: Message): 'read_by_recipient' | 'read_by_all' | null {
    if (!message.auto_destruct) return null;

    // Mode: destruct after specific readers
    if (message.destruct_after_read_by && message.destruct_after_read_by.length > 0) {
      const readBy = message.read_by || [];
      const allRead = message.destruct_after_read_by.every(m => readBy.includes(m));
      return allRead ? 'read_by_all' : null;
    }

    // Mode: destruct after recipient reads (default auto-destruct)
    const isBroadcast = message.to === 'all' || message.to === 'All';
    if (isBroadcast) {
      // For broadcasts, no auto-destruct on single read (need destruct_after_read_by)
      return null;
    }

    // For targeted messages: destruct when the recipient has read
    const recipientMachine = parseMachineWorkspace(message.to).machineId;
    const readBy = message.read_by || [];
    return readBy.includes(recipientMachine) ? 'read_by_recipient' : null;
  }

  /**
   * Destroy a message: wipe body content but keep metadata for traceability.
   * The message file remains but with body replaced by "[DESTROYED]".
   *
   * @param messageId ID of the message to destroy
   * @param reason Reason for destruction
   * @returns true if success
   */
  async destroyMessage(
    messageId: string,
    reason: 'read_by_recipient' | 'read_by_all' | 'ttl_expired'
  ): Promise<boolean> {
    logger.info(`Destroying message ${messageId} (reason: ${reason})`);

    // #3151 Phase D — PG-primary mutation: destroy the PG row (payload purge
    // first, stamp second). Legacy GDrive attachment blobs are purged too —
    // attachments still land on GDrive until their own follow-up phase, and a
    // secret that survives one layer down is the exact defect the survivors
    // guard exists for. Falls back to the file path when the row is unknown
    // or the PG write fails.
    // B13 (#4131) — a DUAL_WRITE seat without PG_PRIMARY (READ_PG host) must
    // still destroy PG-only rows: their GDrive file was never written, so the
    // PG_PRIMARY-only gate fell through to "not found". The file path stays
    // authoritative whenever the file exists.
    const filePath = join(this.inboxPath, `${messageId}.json`);
    if (isChannelPgPrimary() || (isChannelPgWritable() && !existsSync(filePath))) {
      const reader = getChannelPgReader();
      if (reader) {
        const pgMessage = await getChannelMessageFromPg(reader, messageId);
        if (pgMessage) {
          if (pgMessage.destroyed_at) {
            logger.info(`Message ${messageId} already destroyed (PG)`);
            return true;
          }
          const attachmentRefs = pgMessage.attachments ?? [];
          const survivors: string[] = [];
          for (const ref of attachmentRefs) {
            try {
              // GDrive blob (legacy copies; absent = success, destruction is
              // idempotent — same contract as the file path below)
              const meta = await this.attachmentManager.getAttachmentMetadata(ref.uuid);
              if (meta !== null) {
                await this.attachmentManager.deleteAttachment(ref.uuid);
              }
            } catch (error) {
              survivors.push(ref.uuid);
              logger.error(`Failed to purge GDrive attachment ${ref.uuid} of ${messageId}`, error);
            }
          }
          if (survivors.length > 0) {
            logger.error(
              `Message ${messageId} NOT destroyed (PG primary): ${survivors.length}/${attachmentRefs.length} ` +
                `GDrive attachment(s) survived (${survivors.join(', ')}). Left un-stamped for retry.`
            );
            return false;
          }
          if (await destroyRooSyncMessageInStore(
            messageId,
            reason,
            attachmentRefs.map((ref) => ref.uuid)
          )) {
            this.updateInCache(messageId, {
              ...pgMessage,
              body: '[DESTROYED]',
              destroyed_at: new Date().toISOString(),
              destroyed_reason: reason,
            });
            logger.info(`Message ${messageId} destroyed (PG primary, ${reason})`);
            return true;
          }
          logger.warn(`[channel-pg] destroy: PG failed for ${messageId} — trying GDrive path`);
        }
      }
    }

    if (!existsSync(filePath)) {
      logger.warn(`Message not found for destruction: ${messageId}`);
      return false;
    }

    try {
      const content = await fs.readFile(filePath, 'utf-8');
      const message: Message = JSON.parse(content);

      // Already destroyed
      if (message.destroyed_at) {
        logger.info(`Message ${messageId} already destroyed`);
        return true;
      }

      // Purge attachment blobs BEFORE stamping `destroyed_at`.
      //
      // Until this was wired, destruction wiped only `body` and left every attached
      // file in clear on the shared store — while the attachment is precisely the
      // channel mandated for secrets (value in the attachment, never in the indexed
      // body). The one payload that had to be purged was the only one that never was,
      // and `destroy_after` therefore bounded nothing.
      //
      // Ordering is deliberate: purge first, stamp second. A failure here leaves the
      // message un-stamped so the next `cleanupExpiredMessages` retries it. Stamping
      // first and purging best-effort would let us report a destroyed message whose
      // secret is still on disk — the exact defect this fixes, rebuilt one layer up.
      const attachmentRefs = message.attachments ?? [];
      const survivors: string[] = [];
      for (const ref of attachmentRefs) {
        try {
          // A missing attachment is a success, not an error: destruction is idempotent
          // and another machine may have removed it. Without this check the
          // `Attachment introuvable` throw would make cleanup retry the same message
          // on every pass, forever.
          //
          // Known narrow gap, stated rather than papered over: a directory whose
          // `metadata.json` is unreadable also reads as absent here, so a corrupt-metadata
          // blob would be skipped. Deleting on that signal alone would be worse (it would
          // delete on a read failure), so we accept the gap and surface it in the log below.
          const meta = await this.attachmentManager.getAttachmentMetadata(ref.uuid);
          if (meta === null) {
            logger.info(`Attachment ${ref.uuid} already absent for ${messageId}`);
            continue;
          }
          await this.attachmentManager.deleteAttachment(ref.uuid);
        } catch (error) {
          survivors.push(ref.uuid);
          logger.error(`Failed to purge attachment ${ref.uuid} of ${messageId}`, error);
        }
      }

      if (survivors.length > 0) {
        logger.error(
          `Message ${messageId} NOT destroyed: ${survivors.length}/${attachmentRefs.length} ` +
            `attachment(s) survived (${survivors.join(', ')}). Left un-stamped for retry.`
        );
        return false;
      }

      // Wipe sensitive content
      message.body = '[DESTROYED]';
      message.destroyed_at = new Date().toISOString();
      message.destroyed_reason = reason;

      await fs.writeFile(filePath, JSON.stringify(message, null, 2), 'utf-8');

      // Also update sent/ if exists
      const sentPath = join(this.sentPath, `${messageId}.json`);
      if (existsSync(sentPath)) {
        await fs.writeFile(sentPath, JSON.stringify(message, null, 2), 'utf-8');
      }

      // Also update archive/ if exists
      const archivePath = join(this.archivePath, `${messageId}.json`);
      if (existsSync(archivePath)) {
        await fs.writeFile(archivePath, JSON.stringify(message, null, 2), 'utf-8');
      }

      // #3151 Phase A.2 — propagate destruction to PG: wipe the body there too and
      // purge the bytea payloads. Reached only after every GDrive blob was purged
      // (the `survivors` guard above returns early otherwise), so PG is never wiped
      // for a message whose secret is still readable on the share.
      dualWriteRooSyncMessageDestroyed(
        messageId,
        reason,
        attachmentRefs.map((ref) => ref.uuid)
      ).catch(() => {});

      this.updateInCache(messageId, message);
      logger.info(`Message ${messageId} destroyed (${reason})`);
      return true;
    } catch (error) {
      logger.error(`Error destroying message ${messageId}`, error);
      return false;
    }
  }

  /**
   * Clean up expired auto-destruct messages (TTL-based).
   * Scans inbox for messages with expires_at in the past and destroys them.
   *
   * @returns Number of messages destroyed
   */
  async cleanupExpiredMessages(): Promise<number> {
    const now = new Date();
    let destroyed = 0;

// #4302/#4301 — PG scan (env-gated): the pool read is recipient-blind by
    // design here, so the mailbox read cannot express it. Selection stays
    // ungated (the merged #4302 contract); the transition it drives stays
    // gated inside destroyMessage — a Null writer must not report a destroy.
    // null = PG unavailable → GDrive pool below.
    const pgReader = getChannelPgReader();
    if (pgReader) {
      // #4731 lever (a) — housekeeping defers while the process serves
      // degraded: an open breaker (interactive PG failures) or a
      // measured-slow previous sweep means a full-pool scan would pile load
      // on the seat exactly when it cannot afford it. Deferral is not a
      // failure — nothing is counted. PG_PRIMARY-only, per B16 doctrine: on
      // a non-primary READ_PG seat the per-call GDrive fallback IS the
      // design (l.1841), so the sweeps keep their #4302 contract there.
      if (isChannelPgPrimary() && (channelPgBreakerOpen() || channelPgSweepSlow())) {
        noteChannelPgSweepDeferred('cleanup');
        logger.warn(
          `[channel-pg] #4731: cleanup scan deferred — ${channelPgBreakerOpen() ? 'breaker open' : 'previous sweep slow'} (background sweeps back off)`
        );
        return 0;
      }
      const startedAt = Date.now();
      // #4731 — bodyless sweep read: neither consumer below reads `body`
      // (cleanup: options.expires_at/auto_destruct; reminders: options +
      // subject/id/from/to). Default bodyless, kill-switch
      // ROOSYNC_CHANNEL_SWEEP_BODYLESS=0 restores the full body.
      // #4731 lever 6 — the rows without any auto-destruct key are left out
      // of the query: this sweep cannot act on them. Not a projection, so
      // the kill-switch above does not turn it off.
      // #6040 B — `includeArchived` : ce balayage reçoit aussi les rangées
      // ARCHIVÉES portant une échéance. Un message lu est archivé à 7 jours
      // (`autoArchiveOld`, lancé juste avant ce balayage sur une lecture
      // d'inbox) ; le jeu « vivant » le lui cachait, et un message archivé
      // avant son échéance — par cette passe ou à la main — n'était jamais
      // détruit. Revue ms#2581 (myia-ai-01, 31/12) : 97 messages archivés à
      // échéance passée, jamais détruits. Le balayage tranche sur
      // `options.expires_at` seul. Les RAPPELS gardent le jeu vivant : un
      // message archivé ne rappelle rien.
      const pgPool = await readWholeChannelFromPg(pgReader, {
        bodyChars: channelSweepBodyChars(),
        autoDestructOnly: true,
        includeArchived: true,
      });
      noteChannelPgSweepDuration(Date.now() - startedAt);
      if (pgPool !== null) {
        noteChannelPgReadSuccess();
        logger.info(`[channel-pg] cleanup scan served from PG in ${Date.now() - startedAt}ms (${pgPool.length} messages)`);
        return this.cleanupExpiredIn(pgPool, now);
      }
      // #4731 lever (a) — a background sweep failure no longer opens the
      // shared breaker: this scan runs inline before the inbox listing
      // (read.ts), and a slow scan failing the interactive inbox closed was
      // the 209-opens/24h regression. Separate accounting; B16 deferral
      // below unchanged.
      noteChannelPgBackgroundFailure();
      if (isChannelPgPrimary()) {
        // #4131 B16 — under PG_PRIMARY this sweep's transitions ARE PG writes;
        // with PG down there is nothing to commit, and rebuilding the GDrive
        // cache just to decide the pass is the fan-out B16 forbids. Defer.
        logger.warn('[channel-pg] B16: cleanup scan deferred — PG unavailable under PG_PRIMARY (#4131)');
        return 0;
      }
      logger.warn('[channel-pg] PG channel pool read failed — falling back to GDrive');
    }

    // Use cached inbox data instead of re-scanning GDrive directory
    const { full } = await this.ensureInboxCache();
    return this.cleanupExpiredIn(full.values(), now);
  }

  /**
   * TTL-expired destruction pass over a message iterable (#4302). PG and
   * GDrive scans converge here.
   * @private
   */
  private async cleanupExpiredIn(messages: Iterable<Message>, now: Date): Promise<number> {
    let destroyed = 0;
    for (const message of messages) {
      // #6040 B — la destruction à l'échéance ne dépend plus de
      // `auto_destruct` : un message qui porte une DUREE DE VIE (expires_at)
      // est détruit à l'échéance, lu ou non. `auto_destruct` reste le seul
      // déclencheur de la destruction À LA LECTURE — une pièce de clé ne doit
      // jamais disparaître parce que le destinataire a lu le message.
      if (message.expires_at && !message.destroyed_at) {
        if (new Date(message.expires_at) <= now) {
          await this.destroyMessage(message.id, 'ttl_expired');
          destroyed++;
        }
      }
    }

    if (destroyed > 0) {
      logger.info(`Cleaned up ${destroyed} expired messages`);
    }
    return destroyed;
  }

  /**
   * Send expiry reminder messages for auto-destruct messages approaching TTL.
   * Reminder threshold: max(5 minutes, TTL × 10%).
   * Each message only gets one reminder (reminder_sent flag).
   *
   * @returns Number of reminders sent
   */
  async sendExpiryReminders(): Promise<number> {
    const now = Date.now();
    let remindersSent = 0;

    // #4302/#4301 — PG scan (env-gated): selection is the whole pool, the
    // contract #4302 merged for the cleanup sweep. The PG path writes NO
    // inbox/sent files — `reminder_sent_at` on the row is the state every later
    // pass reads, and a Null writer must never be mistaken for a persisted flag.
    const pgReader = getChannelPgReader();
    if (pgReader) {
      // #4731 lever (a) + W1 — same deferral as cleanupExpiredMessages, with
      // one carve-out: the reminder sweep has its OWN budget and forces one
      // PG probe per budget window (default 2× the breaker trip) even under
      // backoff, so a chronically degraded seat cannot starve expiry
      // reminders forever. PG_PRIMARY-only, same B16 doctrine.
      const backoffHeld = channelPgBreakerOpen() || channelPgSweepSlow();
      if (isChannelPgPrimary() && backoffHeld && !channelPgReminderProbeDue()) {
        noteChannelPgSweepDeferred('reminder');
        logger.warn(
          `[channel-pg] #4731: reminder scan deferred — ${channelPgBreakerOpen() ? 'breaker open' : 'previous sweep slow'} (own budget not yet due)`
        );
        return 0;
      }
      if (isChannelPgPrimary() && backoffHeld) {
        logger.warn('[channel-pg] #4731 W1: reminder own budget due — forcing one PG probe despite backoff');
      }
      noteChannelPgReminderProbe();
      const startedAt = Date.now();
      // #4731 — same bodyless projection and same row filter as the cleanup
      // sweep (see above). `destruct_after` is one of the filtered keys, so
      // every row expiryReminderMinutesLeft can act on is kept.
      // #6040 B — PAS `includeArchived` : un message archivé (lu, 7 jours)
      // ne reçoit pas de rappel. Le jeu vivant suffit ici.
      const pgPool = await readWholeChannelFromPg(pgReader, {
        bodyChars: channelSweepBodyChars(),
        autoDestructOnly: true,
      });
      noteChannelPgSweepDuration(Date.now() - startedAt);
      if (pgPool !== null) {
        logger.info(`[channel-pg] reminder scan served from PG in ${Date.now() - startedAt}ms (${pgPool.length} messages)`);
        return this.sendExpiryRemindersFromPg(pgPool);
      }
      // #4731 lever (a) — separate accounting, same rationale as the cleanup
      // sweep: never fail the interactive inbox closed.
      noteChannelPgBackgroundFailure();
      if (isChannelPgPrimary()) {
        // #4131 B16 — same deferral as cleanupExpiredMessages: the reminder
        // flag is a PG column on a PG_PRIMARY seat, and the GDrive pass below
        // would rebuild the cache for a pass that cannot persist anything.
        logger.warn('[channel-pg] B16: reminder scan deferred — PG unavailable under PG_PRIMARY (#4131)');
        return 0;
      }
      logger.warn('[channel-pg] PG channel pool read failed — falling back to GDrive');
    }

    // Use cached inbox data instead of re-scanning GDrive directory
    const { full } = await this.ensureInboxCache();

    for (const message of full.values()) {
      const minutesLeft = this.expiryReminderMinutesLeft(message, now);
      if (minutesLeft === null) continue;

      await this.sendExpiryReminderMessage(message, minutesLeft);

      // Mark reminder as sent on the original message file
      message.reminder_sent = true;
      const msgFileName = `${message.id}.json`;
      const filePath = join(this.inboxPath, msgFileName);
      try {
        await fs.writeFile(filePath, JSON.stringify(message, null, 2));
      } catch {
        // Non-critical: cache is updated, file write may fail
      }

      // #3151 Phase A.2 — mirror the flag so a PG-side sweep does not remind twice.
      dualWriteRooSyncMessageReminderSent(message.id).catch(() => {});

      // Also update sent copy if exists
      const sentFile = join(this.sentPath, msgFileName);
      if (existsSync(sentFile)) {
        try {
          const sentContent = await fs.readFile(sentFile, 'utf-8');
          const sentMessage: Message = JSON.parse(sentContent);
          sentMessage.reminder_sent = true;
          await fs.writeFile(sentFile, JSON.stringify(sentMessage, null, 2));
        } catch {
          // Non-critical
        }
      }

      remindersSent++;
      logger.info(`Sent expiry reminder for message ${message.id} (${minutesLeft}min left)`);
    }

    if (remindersSent > 0) {
      logger.info(`Sent ${remindersSent} expiry reminders`);
    }
    return remindersSent;
  }

  /**
   * Reminder decision shared by both sweeps (#4301): minutes left when a
   * reminder is due, else null. Threshold: max(5 minutes, TTL × 10%).
   */
  private expiryReminderMinutesLeft(message: Message, now: number): number | null {
    // Only for messages with a TTL that haven't been destroyed or reminded
    // (#6040 B — la durée de vie ne dépend plus de `auto_destruct` : une pièce
    // de clé expire à l'échéance, et son porteur doit être prévenu).
    if (!message.expires_at || !message.destruct_after ||
        message.destroyed_at || message.reminder_sent) {
      return null;
    }

    const expiresAt = new Date(message.expires_at).getTime();
    if (expiresAt <= now) return null; // Already expired, cleanup will handle it

    // Calculate reminder threshold: max(5min, TTL × 10%)
    const ttlMs = MessageManager.parseDuration(message.destruct_after);
    if (!ttlMs) return null;

    const reminderThreshold = Math.max(5 * 60 * 1000, ttlMs * 0.1);
    const timeUntilExpiry = expiresAt - now;
    if (timeUntilExpiry > reminderThreshold) return null;

    return Math.ceil(timeUntilExpiry / 60000);
  }

  /** Reminder message itself, shared by both sweeps (#4301). */
  private async sendExpiryReminderMessage(message: Message, minutesLeft: number): Promise<void> {
    const reminderSubject = `[REMINDER] Message "${message.subject}" expires in ${minutesLeft}min`;
    const reminderBody = `⏰ **Rappel d'expiration**\n\nLe message auto-destructeur suivant va expirer :\n\n` +
      `- **ID:** \`${message.id}\`\n` +
      `- **Sujet:** ${message.subject}\n` +
      `- **De:** ${message.from}\n` +
      `- **Expire dans:** ~${minutesLeft} minute${minutesLeft > 1 ? 's' : ''}\n\n` +
      `Lisez-le avant qu'il ne soit détruit automatiquement.`;

    await this.sendMessage(
      'system', message.to, reminderSubject, reminderBody,
      'HIGH', ['auto-destruct-reminder', 'system']
    );
  }

  /**
   * Reminder pass over a PG pool (#4301): no inbox/sent file writes — the row
   * flag is the served state. The mirror is fire-and-forget and stays a no-op
   * on a host whose writer is the Null writer.
   */
  private async sendExpiryRemindersFromPg(messages: Iterable<Message>): Promise<number> {
    const now = Date.now();
    let remindersSent = 0;

    for (const message of messages) {
      const minutesLeft = this.expiryReminderMinutesLeft(message, now);
      if (minutesLeft === null) continue;

      await this.sendExpiryReminderMessage(message, minutesLeft);
      dualWriteRooSyncMessageReminderSent(message.id).catch(() => {});

      remindersSent++;
      logger.info(`Sent expiry reminder for message ${message.id} (${minutesLeft}min left, PG pool)`);
    }

    if (remindersSent > 0) {
      logger.info(`Sent ${remindersSent} expiry reminders`);
    }
    return remindersSent;
  }

  /**
   * Archive un message
   *
   * Déplace le message de l'inbox vers le répertoire archive
   * et met à jour son statut.
   *
   * @param messageId ID du message à archiver
   * @returns true si succès, false sinon
   */
  async archiveMessage(messageId: string): Promise<boolean> {
    logger.info(`Archiving message: ${messageId}`);

    // #3151 Phase D — PG-primary mutation: the archive transition is a row
    // update (status + archived_at), no file move. Idempotent on an already
    // archived row. Falls back to the file path when the row is unknown
    // (legacy message) or the PG write fails.
    // B13 (#4131) — a DUAL_WRITE seat without PG_PRIMARY (READ_PG host) must
    // still archive PG-only rows: their GDrive file was never written, so the
    // PG_PRIMARY-only gate fell through to "not found". The file path stays
    // authoritative whenever the file exists.
    const inboxFile = join(this.inboxPath, `${messageId}.json`);
    if (isChannelPgPrimary() || (isChannelPgWritable() && !existsSync(inboxFile))) {
      const reader = getChannelPgReader();
      if (reader) {
        const pgMessage = await getChannelMessageFromPg(reader, messageId);
        if (pgMessage) {
          if (pgMessage.status === 'archived') {
            logger.info(`Message already archived (PG): ${messageId}`);
            return true;
          }
          if (await updateRooSyncMessagePrimary(messageId, {
            status: 'archived',
            archived_at: new Date().toISOString(),
          })) {
            this.removeFromCache(messageId);
            logger.info('Message archived (PG primary)');
            return true;
          }
          logger.warn(`[channel-pg] archive: PG failed for ${messageId} — trying GDrive path`);
        }
      }
    }

    if (!existsSync(inboxFile)) {
      // Phantom message fix (#2307 Phase 4): already archived = success (idempotent)
      const archiveFile = join(this.archivePath, `${messageId}.json`);
      if (existsSync(archiveFile)) {
        logger.info(`Message already archived: ${messageId}`);
        return true;
      }
      logger.warn(`Message not found in inbox or archive: ${messageId}`);
      return false;
    }

    try {
      const content = await fs.readFile(inboxFile, 'utf-8');
      const message: Message = JSON.parse(content);
      message.status = 'archived';

      // Déplacer vers archive
      const archiveFile = join(this.archivePath, `${messageId}.json`);
      // #4596 option a — the boot guard no longer creates `archive/` on a
      // PG-configured seat, so the first archive write creates it here: the
      // send path only ensures inbox/ and sent/. Same sanctioned writer as
      // every store subdir (#3459); on an absent root it skips + WARNs and
      // the writeFile below then fails into the catch, as before.
      ensureStoreSubdir(this.sharedStatePath, 'messages', 'archive');
      const payload = JSON.stringify(message, null, 2);
      // #3482 — ré-archivage d'une inbox résuscitée par la sync : le canonique
      // existe déjà. Réécrire un nom occupé est le geste qui produit une
      // jumelle ` (N).json` sous DriveFS wedgé (1560 mesurées flotte, 07/09,
      // byte-identiques) — donc on ne saute QUE sur contenu identique. Une
      // divergence signifie que la copie inbox porte un état que l'archive
      // n'a pas (read_by_workspace accumulé par markAsRead après résurrection,
      // amend) : la sauter la perdrait en silence, l'inbox étant unlink juste
      // après. On écrit alors, et la garde jumelle signale si DriveFS dévie.
      const existing = existsSync(archiveFile)
        ? await fs.readFile(archiveFile, 'utf-8').catch(() => null)
        : null;
      if (existing === payload) {
        logger.info(`Archive canonical identical, skipping rewrite (anti-twin #3482): ${messageId}`);
      } else {
        const writeStartedAtMs = Date.now();
        await fs.writeFile(archiveFile, payload, 'utf-8');
        await this.warnIfTwinAppeared(archiveFile, writeStartedAtMs);
      }

      // Supprimer de inbox
      await fs.unlink(inboxFile);

      // #3151 Phase A.2 — PG equivalent of leaving inbox/. Without it a Phase B
      // mailbox read would keep returning messages the GDrive inbox has already drained.
      dualWriteRooSyncMessageArchived(messageId).catch(() => {});

      // Also update sent/ directory if message was sent from this machine
      const sentPath = join(this.sentPath, `${messageId}.json`);
      if (existsSync(sentPath)) {
        const sentWriteStartedAtMs = Date.now();
        await fs.writeFile(sentPath, JSON.stringify(message, null, 2), 'utf-8');
        await this.warnIfTwinAppeared(sentPath, sentWriteStartedAtMs);
        logger.info('Message also archived in sent/');
      }

      this.removeFromCache(messageId);
      logger.info('Message archived');
      return true;
    } catch (error) {
      logger.error('Error archiving message', error);
      return false;
    }
  }

  /**
   * #3482 — garde post-écriture anti-jumelle DriveFS : une écriture vers un nom
   * déjà occupé peut produire `<stem> (N).json` au lieu de remplacer. Un
   * read-back ne discrimine pas une jumelle byte-identique (le cas mesuré) :
   * seul un sibling frais dans la fenêtre d'écriture signale la déviation.
   * Bruyant (logger.error), jamais bloquant.
   */
  private async warnIfTwinAppeared(targetFile: string, writeStartedAtMs: number): Promise<void> {
    try {
      const dir = dirname(targetFile);
      const stem = basename(targetFile).replace(/\.json$/, '');
      const twinRe = new RegExp(
        '^' + stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ' \\(\\d+\\)\\.json$'
      );
      const entries = await fs.readdir(dir);
      for (const entry of entries) {
        if (!twinRe.test(entry)) continue;
        const st = await fs.stat(join(dir, entry));
        if (st.mtimeMs >= writeStartedAtMs - 1000) {
          logger.error(
            `[MESSAGE-TWIN] écriture possiblement déviée (#3482): '${entry}' frais dans la fenêtre d'écriture — DriveFS n'a pas remplacé '${basename(targetFile)}'`,
            {
              dir,
              twin: entry,
              remediation: 'DriveFS local probablement wedgé — redémarrer DriveFS/VS Code, puis vérifier le canonique'
            }
          );
          return;
        }
      }
    } catch {
      // La garde ne doit jamais casser l'archivage.
    }
  }

  /**
   * Modifie le contenu d'un message envoyé (avant lecture)
   *
   * Permet de corriger un message non lu en préservant le contenu original
   * dans les métadonnées pour traçabilité. Restreint à l'émetteur uniquement.
   *
   * @param messageId ID du message à modifier
   * @param senderId ID de la machine émettrice (pour validation permissions)
   * @param newContent Nouveau contenu du message
   * @param reason Raison de l'amendement (optionnel)
   * @returns Résultat de l'amendement avec métadonnées
   */
  async amendMessage(
    messageId: string,
    senderId: string,
    newContent: string,
    reason?: string
  ): Promise<{
    success: boolean;
    message_id: string;
    amended_at: string;
    reason: string;
    original_content_preserved: boolean;
  }> {
    logger.info(`Amending message: ${messageId}`);

    // #3151 Phase D — PG-primary mutation: amend against the PG row when it
    // exists (validations identical — applyAmendment throws the same errors).
    // Falls back to the file path when the row is unknown or PG fails.
    if (isChannelPgPrimary()) {
      const reader = getChannelPgReader();
      if (reader) {
        const pgMessage = await getChannelMessageFromPg(reader, messageId);
        if (pgMessage) {
          MessageManager.applyAmendment(pgMessage, senderId, newContent, reason);
          if (await updateRooSyncMessagePrimary(messageId, {
            body: pgMessage.body,
            options: mapMessageToRow(pgMessage).options,
          })) {
            this.updateInCache(messageId, pgMessage);
            logger.info('Message amended successfully (PG primary)');
            return {
              success: true,
              message_id: pgMessage.id,
              amended_at: pgMessage.metadata!.amendment_timestamp!,
              reason: pgMessage.metadata!.amendment_reason!,
              original_content_preserved: !!pgMessage.metadata!.original_content
            };
          }
          logger.warn(`[channel-pg] amend: PG failed for ${messageId} — trying GDrive path`);
        }
      }
    }

    // Rechercher le message dans sent/
    const sentFile = join(this.sentPath, `${messageId}.json`);
    
    if (!existsSync(sentFile)) {
      throw new MessageManagerError(
        `Message non trouvé dans sent/ : ${messageId}. Seuls les messages envoyés peuvent être amendés.`,
        MessageManagerErrorCode.MESSAGE_NOT_FOUND,
        { messageId, location: 'sent', action: 'amend' }
      );
    }

    try {
      // Lire le message actuel
      const content = await fs.readFile(sentFile, 'utf-8');
      const message: Message = JSON.parse(content);

      // Validations + mutation — partagées avec la branche PG-primaire
      MessageManager.applyAmendment(message, senderId, newContent, reason);

      // Sauvegarder le message modifié dans sent/
      await fs.writeFile(sentFile, JSON.stringify(message, null, 2), 'utf-8');

      // Également mettre à jour dans inbox/ si le message y est présent
      const inboxFile = join(this.inboxPath, `${messageId}.json`);
      if (existsSync(inboxFile)) {
        await fs.writeFile(inboxFile, JSON.stringify(message, null, 2), 'utf-8');
        logger.info('Message updated in inbox as well');
      }

      this.updateInCache(messageId, message);
      // #3151 Phase A: propagate the amended body to PG (same id, fire-and-forget)
      dualWriteRooSyncMessageAmendment(message).catch(() => {});
      logger.info('Message amended successfully');

      // applyAmendment always assigns metadata — TS can't see it across the call
      const meta = message.metadata!;
      return {
        success: true,
        message_id: message.id,
        amended_at: meta.amendment_timestamp!,
        reason: meta.amendment_reason!,
        original_content_preserved: !!meta.original_content
      };
    } catch (error) {
      logger.error('Error amending message', error);
      throw error;
    }
  }

  /**
   * Shared amend validation + mutation — status must be unread, sender must
   * match at machine level, original content preserved on first amendment.
   * Throws the same MessageManagerErrors from whichever store the message
   * was loaded from (GDrive file or PG row, #3151 Phase D).
   */
  private static applyAmendment(
    message: Message,
    senderId: string,
    newContent: string,
    reason?: string
  ): void {
    // #3584 — même frontière que `sendMessage` : cet amendement réécrit le corps
    // publié du message, et c'est l'unique point de mutation traversé par les
    // DEUX branches (PG-primaire et fichier). Masquer ici couvre les deux d'un coup.
    const maskedContent = maskSecretTextForPublication(newContent);
    const maskedReason = reason === undefined ? undefined : maskSecretTextForPublication(reason);
    if (maskedContent !== newContent || maskedReason !== reason) {
      logger.warn('[MESSAGES-REDACTION] secret masqué à l\'amendement (#3584)', {
        messageId: message.id,
        contentMasked: maskedContent !== newContent,
        reasonMasked: maskedReason !== reason
      });
    }
    newContent = maskedContent;
    reason = maskedReason;

    if (message.status !== 'unread') {
      throw new MessageManagerError(
        `Impossible d'amender un message déjà lu ou archivé (status: ${message.status}).`,
        MessageManagerErrorCode.INVALID_MESSAGE_FORMAT,
        { messageId: message.id, status: message.status, expectedStatus: 'unread', action: 'amend' }
      );
    }

    // Validation : Vérifier que l'émetteur correspond (comparaison par machineId uniquement)
    // The sender may use a different workspace suffix (e.g., worktree vs main workspace)
    // so we compare at the machine level, not the full "machine:workspace" string
    const messageSender = parseMachineWorkspace(message.from);
    const currentSender = parseMachineWorkspace(senderId);
    if (messageSender.machineId !== currentSender.machineId) {
      throw new MessageManagerError(
        `Permission refusée : seul l'émetteur (${message.from}) peut amender ce message.`,
        MessageManagerErrorCode.MESSAGE_SEND_FAILED,
        { messageId: message.id, expectedSender: message.from, actualSender: currentSender.machineId, action: 'amend' }
      );
    }

    // Préserver le contenu original si c'est le premier amendement
    if (!message.metadata?.amended) {
      message.metadata = {
        ...message.metadata,
        amended: true,
        original_content: message.body
      };
    }

    message.body = newContent;
    message.metadata = {
      ...message.metadata,
      amendment_reason: reason || 'Aucune raison fournie',
      amendment_timestamp: new Date().toISOString()
    };
  }

  /**
   * Vérifie et retourne les nouveaux messages non lus
   *
   * Wrapper de convenance pour obtenir rapidement les messages
   * non lus pour une machine donnée. Utilisé par le système
   * de notifications push.
   *
   * @param machineId ID de la machine destinataire
   * @param workspaceId ID optionnel du workspace pour filtrage
   * @returns Liste des messages non lus
   */
  async checkNewMessages(machineId: string, workspaceId?: string): Promise<MessageListItem[]> {
    logger.info(`Checking for new messages for: ${machineId}${workspaceId ? ':' + workspaceId : ''}`);
    return await this.readInbox(machineId, 'unread', undefined, workspaceId);
  }

  /**
   * Performs a bulk operation (mark_read or archive) on messages matching filter criteria.
   *
   * All filter criteria are ANDed together. Only messages matching ALL criteria are affected.
   *
   * @param machineId ID of the receiving machine
   * @param operation Operation to perform: 'mark_read' or 'archive'
   * @param filters Filter criteria
   * @param workspaceId Optional workspace ID for recipient filtering
   * @returns Summary of the operation
   */
  async bulkOperation(
    machineId: string,
    operation: 'mark_read' | 'archive',
    filters: {
      /** Filter by sender machine ID (substring match) */
      from?: string;
      /** Filter by priority level */
      priority?: 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT';
      /** Filter by messages older than this ISO date */
      before_date?: string;
      /** Filter by subject substring (case-insensitive) */
      subject_contains?: string;
      /** Filter by tag */
      tag?: string;
      /** Only affect messages with this status */
      status?: 'unread' | 'read';
    },
    workspaceId?: string
  ): Promise<{
    operation: string;
    matched: number;
    processed: number;
    errors: number;
    message_ids: string[];
    failed_ids: string[];
    failed_reasons: Record<string, string>;
  }> {
    const effectiveWorkspaceId = workspaceId || getLocalWorkspaceId();
    logger.info(`Bulk ${operation} for ${machineId}:${effectiveWorkspaceId}`, { filters });

    // #2307 Phase 2: Defense-in-depth — reject archive without filters
    if (operation === 'archive') {
      const hasAnyFilter = !!(filters.from || filters.priority || filters.before_date || filters.subject_contains || filters.tag);
      if (!hasAnyFilter) {
        logger.warn(`Bulk archive rejected: no filters provided (would archive entire inbox)`);
        return { operation, matched: 0, processed: 0, errors: 0, message_ids: [], failed_ids: [], failed_reasons: { _guard: 'Bulk archive requires at least one filter to prevent inbox-wide deletion' } };
      }
    }

    // #3996 — TZ-déterminisme du filtre before_date : sans offset explicite,
    // new Date() parsait selon la TZ LOCALE du serveur — la fenêtre glissait
    // de quelques heures selon le siège qui exécute (timestamps stockés ISO-Z).
    // Normalisation : pas d'offset = UTC. Parse une seule fois hors boucle
    // (était re-parsé à chaque message). NaN (absent/valeur ininterprétable)
    // désactive le filtre, comme avant.
    const beforeDateMs = filters.before_date
      ? Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(filters.before_date) ? filters.before_date : `${filters.before_date}Z`)
      : NaN;

    // #4285 — bulk must enumerate the SAME pool the inbox serves. bulk_*
    // matched over the GDrive cache only; on CHANNEL_READ_PG seats the inbox
    // serves PG, where the whole history lives — rows that messages/inbox/
    // no longer holds (rotated out, or PG-primary sends that never filed).
    // Measured on ai-01 (20/10): 15 unread ghosts the badge counted forever
    // while bulk_mark_read(before_date) answered « Messages trouvés : 0 ».
    // PG-primary here mirrors readInbox: enumerate PG when the reader is up,
    // fall back to the GDrive enumeration when it is not. The operations
    // themselves (markAsRead/archiveMessage) already pick their own store
    // (isChannelPgPrimary).
    const pgReader = getChannelPgReader();
    if (pgReader) {
      // #4131 B16 — bulk is a MUTATION surface: under PG_PRIMARY its writes
      // land in PG (isChannelPgPrimary), so with PG unavailable there is
      // nothing a stale-cache match could honestly apply. Fail closed instead
      // of the historical GDrive fan-out; non-primary seats keep the fallback.
      if (isChannelPgPrimary() && channelPgBreakerOpen()) {
        logger.warn(`[channel-pg] B16: bulk ${operation} (breaker-open) — PG unavailable under PG_PRIMARY, failing closed (#4131)`);
        const storePath = tryGetSharedStatePath();
        throw new SharedStoreInaccessibleError(storePath, true, storeAbsentOrPgUnavailable(storePath));
      } else {
        const pgMessages = await readChannelMailboxFromPg(pgReader, machineId, effectiveWorkspaceId);
        if (pgMessages !== null) {
          noteChannelPgReadSuccess();
          const matchedIds = pgMessages
            .filter((m) => MessageManager.matchesBulkFilters(m, machineId, effectiveWorkspaceId, filters, beforeDateMs))
            .map((m) => m.id);
          logger.info(`[channel-pg] bulk ${operation} matched ${matchedIds.length} message(s) over the PG pool`);
          return this.applyBulkOperation(matchedIds, operation, `${machineId}:${effectiveWorkspaceId}`);
        }
        noteChannelPgReadFailure();
        if (isChannelPgPrimary()) {
          logger.warn(`[channel-pg] B16: bulk ${operation} — PG enumeration failed under PG_PRIMARY, failing closed, no GDrive fan-out (#4131)`);
          const storePath = tryGetSharedStatePath();
          throw new SharedStoreInaccessibleError(storePath, true, storeAbsentOrPgUnavailable(storePath));
        }
        logger.warn('[channel-pg] PG mailbox enumeration failed — bulk falling back to GDrive');
      }
    }

    if (!existsSync(this.inboxPath)) {
      return { operation, matched: 0, processed: 0, errors: 0, message_ids: [], failed_ids: [], failed_reasons: {} };
    }

    // Use cached data for filtering (#638 perf optimization). #4285: deep —
    // a bulk filter with before_date targets the old pool by construction;
    // matching over the #3292 recent slice would under-report exactly the
    // messages the caller is trying to reach.
    const { items, full } = await this.ensureInboxCache({ deep: true });
    const matchedIds: string[] = [];

    for (const item of items) {
      const message = full.get(item.id);
      if (!message) continue;

      if (MessageManager.matchesBulkFilters(message, machineId, effectiveWorkspaceId, filters, beforeDateMs)) {
        matchedIds.push(message.id);
      }
    }

    // Apply the operation over the GDrive-matched set (#4285: same helper the
    // PG enumeration path uses — one apply loop, two pools).
    return this.applyBulkOperation(matchedIds, operation, `${machineId}:${effectiveWorkspaceId}`);
  }

  /**
   * #4285 — single source for the bulk predicates, shared by the PG pool and
   * the GDrive cache enumeration so both paths filter the same way: recipient
   * (workspace-aware), from/priority/before_date/subject_contains/tag (AND
   * logic), and the #3702 per-reader status lens.
   */
  private static matchesBulkFilters(
    message: Message,
    machineId: string,
    workspaceId: string,
    filters: {
      from?: string;
      priority?: 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT';
      before_date?: string;
      subject_contains?: string;
      tag?: string;
      status?: 'unread' | 'read';
    },
    beforeDateMs: number
  ): boolean {
    // Check recipient match
    if (!matchesRecipient(message.to, machineId, workspaceId)) {
      return false;
    }

    // Apply filters (AND logic)
    if (filters.from && !message.from.toLowerCase().includes(filters.from.toLowerCase())) {
      return false;
    }
    if (filters.priority && message.priority !== filters.priority) {
      return false;
    }
    if (filters.before_date && !Number.isNaN(beforeDateMs) && new Date(message.timestamp).getTime() >= beforeDateMs) {
      return false;
    }
    if (filters.subject_contains && !message.subject.toLowerCase().includes(filters.subject_contains.toLowerCase())) {
      return false;
    }
    if (filters.tag && (!message.tags || !message.tags.includes(filters.tag))) {
      return false;
    }
    if (filters.status) {
      // #3702: same per-reader lens as the inbox view. Broadcasts are tracked
      // per machine and machine-wide targets per workspace (applyReadTracking
      // never flips their global status by design) — filtering on the global
      // status re-matched machine-wide messages this workspace had already
      // read. perReaderStatus is the single source; null = class not tracked
      // per-reader (direct targets, legacy already-flipped) -> global status.
      const perReader = perReaderStatus(message, machineId, workspaceId);
      const effective = perReader ?? message.status;
      if (effective !== filters.status) return false;
    }

    return true;
  }

  /**
   * Apply a bulk operation to a matched id set (#4285: extracted so the PG
   * pool and the GDrive cache paths share one apply loop — the pool may
   * differ, the mutation semantics must not).
   */
  private async applyBulkOperation(
    matchedIds: string[],
    operation: 'mark_read' | 'archive',
    readerId: string
  ): Promise<{
    operation: string;
    matched: number;
    processed: number;
    errors: number;
    message_ids: string[];
    failed_ids: string[];
    failed_reasons: Record<string, string>;
  }> {
    let processed = 0;
    let errors = 0;
    const failedIds: string[] = [];
    const failedReasons: Record<string, string> = {};
    // #2730: pass the full readerId (machine:workspace) to markAsRead so the #2287
    // access-control guard (matchesRecipient) sees the workspace. bulkOperationHandler
    // forwards getLocalMachineId() (machine only), so without this, markAsRead received
    // a readerId with workspaceId=undefined → matchesRecipient rejected every message
    // targeting a specific workspace → "mark_read returned false" (unitary mark_read,
    // which passes getLocalFullId(), succeeded on the same messages).
    for (const id of matchedIds) {
      try {
        if (operation === 'mark_read') {
          const success = await this.markAsRead(id, readerId);
          if (success) processed++;
          else { errors++; failedIds.push(id); failedReasons[id] = 'mark_read returned false'; }
        } else if (operation === 'archive') {
          const success = await this.archiveMessage(id);
          if (success) processed++;
          else { errors++; failedIds.push(id); failedReasons[id] = 'archive returned false'; }
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        logger.error(`Error processing message ${id}`, error);
        errors++;
        failedIds.push(id);
        failedReasons[id] = msg;
      }
    }

    logger.info(`Bulk ${operation} complete: ${processed}/${matchedIds.length} processed`);
    return {
      operation,
      matched: matchedIds.length,
      processed,
      errors,
      message_ids: matchedIds,
      failed_ids: failedIds,
      failed_reasons: failedReasons
    };
  }

  /**
   * Returns inbox statistics for a machine
   *
   * @param machineId ID of the receiving machine
   * @param workspaceId Optional workspace ID
   * @returns Inbox statistics
   */
  /**
   * Auto-archive messages older than the given age threshold.
   * Moves old read messages from inbox/ to archive/ to keep inbox small.
   * Called opportunistically during inbox reads (#638 Phase 3).
   *
   * #3150: `onlyRead` alone never fires on a shared inbox. `inbox/` is a single
   * folder shared by the whole fleet, so a message addressed to another machine
   * stays `unread` forever — no machine can mark someone else's mail read. Those
   * messages accumulated (1059 of them older than 15 days, May-July 2026) and were
   * re-read in full on every cold cache rebuild. The `unreadMaxAgeDays` lane
   * archives them past a much longer horizon: a message nobody opened in 90 days
   * will not be opened. Nothing is deleted — `archiveMessage` moves inbox/ ->
   * archive/, keeps the sent/ copy, and `getMessage` still resolves archived ids.
   *
   * @param maxAgeDays Maximum age in days before auto-archiving read messages (default: 30)
   * @param onlyRead If true, unread messages are spared until `unreadMaxAgeDays` (default: true)
   * @param unreadMaxAgeDays Age past which unread messages are archived too. 0 disables
   *                         the lane, restoring the pre-#3150 behaviour (default: 90)
   * @returns Number of messages archived
   */
  async autoArchiveOld(
    maxAgeDays: number = 30,
    onlyRead: boolean = true,
    unreadMaxAgeDays: number = 90
  ): Promise<number> {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const cutoff = Date.now() - maxAgeDays * DAY_MS;
    const unreadCutoff = Date.now() - unreadMaxAgeDays * DAY_MS;
    logger.info(
      `Auto-archiving messages older than ${maxAgeDays} days ` +
      `(onlyRead=${onlyRead}, unreadMaxAgeDays=${unreadMaxAgeDays})`
    );

    // #4301 — on a CHANNEL_READ_PG host the mailbox is served from PG, so the
    // candidates come from PG rows: rebuilding the GDrive inbox cache just to
    // decide what to archive was the largest remaining GDrive traffic on such
    // a seat (39 scans / 38 rebuilds on ai-01 in 11 h 45, 511 read errors).
    // The transition is a row update — no file move; the GDrive file sweep
    // stays for hosts without PG until dual-write ends (03/11).
    const pgReader = getChannelPgReader();
    if (pgReader && isChannelPgWritable()) {
      const machineId = getLocalMachineId();
      const rows = await readChannelSweepRowsFromPg(pgReader, machineId);
      if (rows !== null) {
        const toArchive: string[] = [];

        for (const row of rows) {
          const msgTime = new Date(row.created_at).getTime();
          if (!Number.isFinite(msgTime) || msgTime >= cutoff) continue;

          if (onlyRead) {
            // Same verdict source as the PG read path (#629 broadcasts,
            // #3960 read_by_workspace): the raw status is the fallback, not
            // the rule — a broadcast unread for this machine must stay on the
            // abandoned horizon below.
            const effective = perReaderStatus(mapRowToMessage(row), machineId) ?? row.status;
            // Unread messages are spared until the much longer abandoned horizon (#3150).
            if (effective === 'unread' && (unreadMaxAgeDays <= 0 || msgTime >= unreadCutoff)) continue;
          }

          toArchive.push(row.id);
        }

        if (toArchive.length === 0) {
          logger.info('No messages to auto-archive (PG rows)');
          return 0;
        }

        let archived = 0;
        for (const id of toArchive) {
          // The row IS the served state on this seat: archive it in place
          // (`status` + `archived_at`), the exact transition the dual-write
          // mirror applies to a file-path archive.
          if (await updateRooSyncMessagePrimary(id, {
            status: 'archived',
            archived_at: new Date().toISOString(),
          })) {
            this.removeFromCache(id);
            archived++;
          } else {
            logger.warn(`[channel-pg] auto-archive: PG update failed for ${id}`);
          }
        }

        logger.info(`Auto-archived ${archived}/${toArchive.length} messages (PG rows)`);
        return archived;
      }
      // #4131 B16 — under PG_PRIMARY the transitions are PG row updates; with
      // PG down there is nothing to commit and the GDrive pass below would be
      // a scan for nothing. Defer. A non-primary READ_PG seat keeps its
      // designed GDrive fallback.
      if (isChannelPgPrimary()) {
        logger.warn('[channel-pg] B16: auto-archive deferred — PG sweep read failed under PG_PRIMARY (#4131)');
        return 0;
      }
      logger.warn('[channel-pg] auto-archive: PG sweep read failed — falling back to GDrive cache');
    }

    const { items, full } = await this.ensureInboxCache();
    const toArchive: string[] = [];

    for (const item of items) {
      const msgTime = new Date(item.timestamp).getTime();
      if (msgTime >= cutoff) continue;

      if (onlyRead) {
        const message = full.get(item.id);
        const isUnread = !message || message.status === 'unread';
        // Unread messages are spared until the much longer abandoned horizon (#3150).
        if (isUnread && (unreadMaxAgeDays <= 0 || msgTime >= unreadCutoff)) continue;
      }

      toArchive.push(item.id);
    }

    if (toArchive.length === 0) {
      logger.info('No messages to auto-archive');
      return 0;
    }

    let archived = 0;
    for (const id of toArchive) {
      const success = await this.archiveMessage(id);
      if (success) archived++;
    }

    logger.info(`Auto-archived ${archived}/${toArchive.length} messages`);
    return archived;
  }

  /**
   * Rétention PG du canal (#3151 Phase D) : purge des rows archivés plus
   * vieux que `retentionDays` jours, avec leurs payloads d'attachment bytea,
   * en une transaction. Le GDrive n'est JAMAIS touché (archive legacy en
   * lecture seule — « pas de suppression avant preuve »).
   *
   * No-op silencieux tant que la fenêtre n'est pas positive ; piloté par
   * UNIFIED_STORE_CHANNEL_RETENTION_DAYS (voir le runbook ops, §Phase D).
   *
   * @returns nombre de rows purgées (0 = rien à purger ou PG indisponible)
   */
  async purgeArchivedFromStore(retentionDays: number): Promise<number> {
    return purgeArchivedChannelMessages(retentionDays);
  }

  /**
   * Start a background daemon that periodically archives old read messages.
   *
   * #809: prevents inbox/ from growing unbounded. Volume grew x100 between
   * Jan 2026 (~30 msgs/month) and May 2026 (~140 msgs/day), causing
   * `roosync_messages` cold reads to take 2m+ on 4000-file inboxes.
   *
   * Strategy:
   * - Initial run 30s after boot (let server complete handshake first)
   * - Periodic re-run every `intervalHours` (default 6h)
   * - Fire-and-forget: errors log but don't crash the server
   * - Idempotent: noop if daemon already running
   *
   * Concurrency: every machine in the fleet runs this daemon against the same
   * shared inbox/. That is safe — `archiveMessage` treats an already-archived id
   * as success, so a race between two machines converges instead of failing.
   *
   * @param maxAgeDays Archive read messages older than N days (default 30)
   * @param intervalHours Re-run interval in hours (default 6)
   * @param unreadMaxAgeDays Archive unread messages older than N days (#3150, default 90)
   */
  startAutoArchiveDaemon(
    maxAgeDays: number = 30,
    intervalHours: number = 6,
    unreadMaxAgeDays: number = 90
  ): void {
    if (this.autoArchiveTimer !== null) {
      logger.warn('AutoArchive daemon already running, ignoring duplicate start');
      return;
    }
    this.autoArchiveConfig = { maxAgeDays, intervalHours, unreadMaxAgeDays };

    const runOnce = async () => {
      const startedAt = Date.now();
      try {
        const archived = await this.autoArchiveOld(maxAgeDays, true, unreadMaxAgeDays);
        this.autoArchiveLastRun = { at: new Date().toISOString(), archived, durationMs: Date.now() - startedAt };
        if (archived > 0) {
          logger.info(
            `[AutoArchive] Archived ${archived} messages ` +
            `(read >${maxAgeDays}d, unread >${unreadMaxAgeDays}d)`
          );
        }
      } catch (err) {
        this.autoArchiveLastRun = {
          at: new Date().toISOString(),
          archived: 0,
          durationMs: Date.now() - startedAt,
          error: err instanceof Error ? err.message : String(err)
        };
        logger.error('[AutoArchive] Run failed', err as Record<string, any>);
      }
    };

    // Initial run after 30s — let server boot handshake complete first
    this.autoArchiveFirstRun = setTimeout(() => { void runOnce(); }, 30_000);

    // Then every intervalHours
    this.autoArchiveTimer = setInterval(() => { void runOnce(); }, intervalHours * 3600 * 1000);
    logger.info(`[AutoArchive] Daemon started (maxAge=${maxAgeDays}d, interval=${intervalHours}h)`);
  }

  /**
   * Stop the auto-archive daemon. Used in tests and graceful shutdown.
   */
  stopAutoArchiveDaemon(): void {
    if (this.autoArchiveTimer !== null) {
      // The first pass too: a stopped daemon must not run once more.
      if (this.autoArchiveFirstRun !== null) clearTimeout(this.autoArchiveFirstRun);
      this.autoArchiveFirstRun = null;
      clearInterval(this.autoArchiveTimer);
      this.autoArchiveTimer = null;
      logger.info('[AutoArchive] Daemon stopped');
    }
  }

  /**
   * Rotation observability (#3292).
   *
   * Running state, horizons and last run of the #809/#3150 daemon. `lastRun`
   * survives a stop (config too): a `running: false` WITH a last run says "the
   * daemon was started and someone stopped it", not "it never ran".
   */
  getAutoArchiveStatus(): {
    running: boolean;
    config: { maxAgeDays: number; intervalHours: number; unreadMaxAgeDays: number } | null;
    lastRun: { at: string; archived: number; durationMs: number; error?: string } | null;
  } {
    return {
      running: this.autoArchiveTimer !== null,
      config: this.autoArchiveConfig,
      lastRun: this.autoArchiveLastRun
    };
  }

  /**
   * Start the GDrive→PG channel reconcile daemon (#3292).
   *
   * Closes the three measured dual-write loss classes continuously — hard
   * kills (the fire-and-forget INSERT never fails, the process just vanishes),
   * PG outages (INSERT fails while PG is down), and machine state regressions
   * (dual-write silently stops) — by id-diffing the lookback window of
   * `messages/{inbox,archive,sent}` against `roosync_messages` and inserting
   * what is missing (ON CONFLICT DO NOTHING). Any armed machine heals the
   * whole fleet's pool: the pool is shared.
   *
   * Strategy mirrors the auto-archive daemon: initial run 60 s after boot
   * (staggered +30 s vs the archive daemon's own first pass, so the two
   * never collide on DriveFS), periodic every `intervalHours`, fire-and-forget
   * errors, idempotent start.
   *
   * Concurrency: safe across machines — the insert is ON CONFLICT DO NOTHING,
   * so two reconciles racing on the same id converge.
   *
   * @param intervalHours Re-run interval (default 6, matches the archive daemon)
   * @param lookbackDays Re-scan window (default 7 — covers outages and the
   *   boot-gap of short-lived worker sessions, bounded so a run never degrades
   *   into the O(pool) scan #3292 was opened for)
   */
  startChannelReconcileDaemon(
    intervalHours: number = 6,
    lookbackDays: number = 7
  ): void {
    if (this.channelReconcileTimer !== null) {
      logger.warn('ChannelReconcile daemon already running, ignoring duplicate start');
      return;
    }
    this.channelReconcileConfig = { intervalHours, lookbackDays };

    const runOnce = async () => {
      const at = new Date().toISOString();
      try {
        const result = await reconcileChannelFromGDrive({
          messagesRoot: this.messagesPath,
          lookbackDays,
          // #4131 B16 — do not open the undated pool while this process's
          // inbox cache is still hydrating: the opens would compete with that
          // rebuild. Under PG_PRIMARY (the default) the G: cache is not built,
          // so there is nothing to wait for: waiting anyway left every message
          // sent during a PG outage with an undated id as a file its recipient
          // never saw (roo-extensions#5639).
          inboxHydrated: isChannelPgPrimary() || (this.inboxCache !== null && !this.inboxCachePartial),
        });
        this.channelReconcileLastRun = { at, result };
        if (result.status === 'ok' && result.reconciled > 0) {
          logger.info(
            `[ChannelReconcile] Reconciled ${result.reconciled} message(s) into PG ` +
            `(window ${result.candidateIds} ids / ${result.sinceId}, ${result.errors} error(s))`
          );
        }
      } catch (err) {
        this.channelReconcileLastRun = {
          at,
          error: err instanceof Error ? err.message : String(err),
        };
        logger.error('[ChannelReconcile] Run failed', err as Record<string, any>);
      }
    };

    // Initial run after 60s — staggered vs the archive daemon's 30s first pass
    this.channelReconcileFirstRun = setTimeout(() => { void runOnce(); }, 60_000);

    this.channelReconcileTimer = setInterval(() => { void runOnce(); }, intervalHours * 3600 * 1000);
    logger.info(`[ChannelReconcile] Daemon started (interval=${intervalHours}h, lookback=${lookbackDays}d)`);
  }

  /**
   * Stop the channel reconcile daemon. Used in tests and graceful shutdown.
   */
  stopChannelReconcileDaemon(): void {
    if (this.channelReconcileTimer !== null) {
      if (this.channelReconcileFirstRun !== null) clearTimeout(this.channelReconcileFirstRun);
      this.channelReconcileFirstRun = null;
      clearInterval(this.channelReconcileTimer);
      this.channelReconcileTimer = null;
      logger.info('[ChannelReconcile] Daemon stopped');
    }
  }

  /**
   * Reconcile observability (#3292) — same contract as getAutoArchiveStatus():
   * lastRun survives a stop so `running: false` + a last run reads as "was
   * started, then stopped", not "never ran".
   */
  getChannelReconcileStatus(): {
    running: boolean;
    config: { intervalHours: number; lookbackDays: number } | null;
    lastRun: { at: string; result?: ChannelReconcileResult; error?: string } | null;
  } {
    return {
      running: this.channelReconcileTimer !== null,
      config: this.channelReconcileConfig,
      lastRun: this.channelReconcileLastRun,
    };
  }

  /**
   * Age histogram of the SHARED inbox pool (#3292), from filenames only.
   *
   * Ids embed `msg-YYYYMMDDTHHMMSS`, so a single readdir — no per-file open,
   * no cache dependency — yields the distribution. Bucket edges mirror the
   * rotation knobs: 7d = read-mail grace (opportunistic archive on reads),
   * 30d = read-mail daemon horizon, 90d = dead-letter (unread) horizon.
   * The 7-90d band is dead-addressed mail by construction (read mail leaves
   * at the 7d/30d lanes); its size is the cost of the chosen horizon.
   */
  async getInboxPoolAges(): Promise<{
    total: number;
    d0_7: number;
    d7_30: number;
    d30_90: number;
    d90_plus: number;
    undated: number;
  }> {
    const buckets = { total: 0, d0_7: 0, d7_30: 0, d30_90: 0, d90_plus: 0, undated: 0 };
    if (!existsSync(this.inboxPath)) return buckets;
    const DAY_MS = 24 * 60 * 60 * 1000;
    const dateInName = /^msg-(\d{4})(\d{2})(\d{2})T\d{6}/;
    for (const f of await fs.readdir(this.inboxPath)) {
      if (!f.endsWith('.json')) continue;
      buckets.total++;
      const m = dateInName.exec(f);
      if (!m) {
        buckets.undated++;
        continue;
      }
      const ageDays = (Date.now() - Date.UTC(+m[1], +m[2] - 1, +m[3])) / DAY_MS;
      if (ageDays < 7) buckets.d0_7++;
      else if (ageDays < 30) buckets.d7_30++;
      else if (ageDays < 90) buckets.d30_90++;
      else buckets.d90_plus++;
    }
    return buckets;
  }

  async getInboxStats(
    machineId: string,
    workspaceId?: string
  ): Promise<InboxStats> {
    const effectiveWorkspaceId = workspaceId || getLocalWorkspaceId();
    logger.info(`Getting inbox stats for ${machineId}:${effectiveWorkspaceId}`);

    // #4302 — PG-primary stats (env-gated): full PG messages carry every
    // field the stats read (priority, sender, timestamps, read_by for the
    // per-reader verdict). null = PG unavailable → GDrive pool below.
    //
    // #4131 B16 review (ai-01, Hermes, web1) — this surface had escaped the
    // routing. Under PG_PRIMARY a PG failure fell straight into
    // `gdriveInboxMessages()` — `deep: true`, the heaviest G: read there is —
    // and never called `noteChannelPgReadFailure`, so the brake the rest of
    // B16 relies on was never armed from the one tool an operator runs while
    // diagnosing the outage. It now routes exactly like `readInbox`.
    const pgReader = getChannelPgReader();
    let candidates: Message[];
    if (pgReader) {
      if (isChannelPgPrimary() && channelPgBreakerOpen()) {
        // 'cache-stale' returns, no warm cache throws — same contract as
        // readInbox. 'gdrive-fallback' cannot happen here (primary branch).
        this.routeChannelPgUnavailable('inbox stats', 'breaker-open');
        return this.statsInboxCacheFor(this.inboxCache!, this.inboxFullCache, machineId, effectiveWorkspaceId);
      }
      const startedAt = Date.now();
      const pgMessages = await readChannelMailboxFromPg(pgReader, machineId, effectiveWorkspaceId);
      if (pgMessages !== null) {
        noteChannelPgReadSuccess();
        logger.info(`[channel-pg] inbox stats served from PG in ${Date.now() - startedAt}ms (${pgMessages.length} messages)`);
        candidates = pgMessages;
      } else {
        noteChannelPgReadFailure();
        // #4131 B16 — under PG_PRIMARY: stale stats or fail-closed, never the
        // deep G: pool scan this surface used to do.
        if (this.routeChannelPgUnavailable('inbox stats', 'pg-failed') === 'cache-stale') {
          return this.statsInboxCacheFor(this.inboxCache!, this.inboxFullCache, machineId, effectiveWorkspaceId);
        }
        logger.warn('[channel-pg] PG scoped message read failed — falling back to GDrive');
        candidates = await this.gdriveInboxMessages();
      }
    } else {
      // Use cached data (#638 perf optimization)
      candidates = await this.gdriveInboxMessages();
    }

    return this.computeInboxStats(candidates, machineId, effectiveWorkspaceId);
  }

  /**
   * Stats over the in-memory inbox cache (#4131 B16 review) — the stale serve
   * for `getInboxStats`. Same iteration as `countInboxCacheFor` (items, looked
   * up in `full`) so a cache with a partially built list counts what the read
   * path would have returned.
   */
  private statsInboxCacheFor(
    items: MessageListItem[],
    full: Map<string, Message>,
    machineId: string,
    workspaceId: string | undefined
  ): InboxStats {
    const messages: Message[] = [];
    for (const item of items) {
      const message = full.get(item.id);
      if (message) messages.push(message);
    }
    return this.computeInboxStats(messages, machineId, workspaceId);
  }

  /**
   * Count an inbox pool (#4131 B16 review: extracted from `getInboxStats` so
   * the PG path, the GDrive path and the stale cache produce identical
   * counters — the three used to be one loop, and the stale serve would have
   * been a second copy of it).
   */
  private computeInboxStats(
    candidates: Iterable<Message>,
    machineId: string,
    workspaceId: string | undefined
  ): InboxStats {
    const stats: InboxStats = {
      total: 0,
      unread: 0,
      read: 0,
      by_priority: {},
      by_priority_unread: {},
      by_sender: {},
      oldest_unread: null
    };
    const effectiveWorkspaceId = workspaceId;

    let oldestUnreadDate: Date | null = null;

    for (const message of candidates) {
      if (!matchesRecipient(message.to, machineId, effectiveWorkspaceId)) {
        continue;
      }

      stats.total++;

      // Per-reader read status: broadcasts (#629) AND machine-wide targets (#1073).
      // This site used to open-code only the broadcast half and fall through to the
      // GLOBAL `status` for everything else. But a machine-wide target's global
      // status stays 'unread' BY DESIGN — flipping it would hide the message from
      // the workspaces that never saw it — so every such message THIS workspace had
      // already read was counted unread here, while `readInbox` and
      // `getFilteredCount` (both on `perReaderStatus`) reported it read.
      // Measured on ai-01 2026-09-07: 117 of 244, the entire stats/inbox delta.
      const perReader = perReaderStatus(message, machineId, effectiveWorkspaceId);
      const isUnreadForThisMachine =
        perReader !== null ? perReader === 'unread' : message.status === 'unread';

      const prio = message.priority || 'MEDIUM';

      if (isUnreadForThisMachine) {
        stats.unread++;
        // #1159: unread-only priority counter. The status verdict reads THIS one —
        // `by_priority` below counts read messages too, and deriving INBOX_URGENT
        // from it made every machine that ever received an URGENT message CRITICAL forever.
        stats.by_priority_unread[prio] = (stats.by_priority_unread[prio] || 0) + 1;
        const msgDate = new Date(message.timestamp);
        if (!oldestUnreadDate || msgDate < oldestUnreadDate) {
          oldestUnreadDate = msgDate;
          stats.oldest_unread = message.timestamp;
        }
      } else {
        stats.read++;
      }

      // Count by priority — ALL read statuses, on purpose: manage.ts renders a
      // whole-inbox breakdown from it. Never use for unread-sensitive verdicts (#1159).
      stats.by_priority[prio] = (stats.by_priority[prio] || 0) + 1;

      // Count by sender (machine ID only)
      const sender = parseMachineWorkspace(message.from).machineId;
      stats.by_sender[sender] = (stats.by_sender[sender] || 0) + 1;
    }

    return stats;
  }
}

/**
 * Singleton MessageManager instance (#809 perf fix).
 * Ensures the in-memory inbox cache (TTL 30s) survives across tool calls.
 * Without this, each tool invocation created a new MessageManager, making the cache useless.
 */
let _singletonInstance: MessageManager | null = null;

/**
 * Returns the singleton MessageManager instance.
 * Creates it on first call using getSharedStatePath().
 *
 * @returns The shared MessageManager instance
 */
export function getMessageManager(): MessageManager {
  if (!_singletonInstance) {
    // #1110 FIX: Inline getSharedStatePath() to avoid importing server-helpers.js
    // at module load time, breaking the ESM circular dependency deadlock.
    const sharedStatePath = process.env.ROOSYNC_SHARED_PATH;
    if (!sharedStatePath) {
      throw new Error('ROOSYNC_SHARED_PATH environment variable is required for MessageManager');
    }
    _singletonInstance = new MessageManager(sharedStatePath);
  }
  return _singletonInstance;
}

/**
 * Reset the singleton instance (for tests only).
 * @internal
 */
export function _resetMessageManagerSingleton(): void {
  _singletonInstance = null;
}