/**
 * UnifiedStore — Postgres row types matching migrations/001_init_unified_store.sql
 *
 * @module services/unified-store/types
 * @issue #2426 (Epic #2191 unified store)
 * @phase A (scaffold — no runtime usage yet)
 *
 * These types model the SQL rows verbatim. They are intentionally separate from
 * UnifiedTask (#1391 in src/types/unified-task.ts) which is an in-memory view
 * with derived fields (status/outcome/storageTier). The writer maps in-memory
 * -> rows; the reader maps rows -> in-memory.
 */

import type { ActionMetadata, MessageSkeleton, SkeletonMetadata } from '../../types/conversation.js';

/** Origin harness for a conversation. */
export type Harness = 'roo' | 'zoo' | 'claude';

/** A row of the `conversations` table. */
export interface ConversationRow {
  task_id: string;
  machine_id: string;
  harness: Harness;
  workspace: string | null;
  parent_task_id: string | null;
  title: string | null;
  /** ISO 8601 from internal payload (NOT mtime). */
  first_ts: string | null;
  /** ISO 8601 from internal payload (NOT mtime). */
  last_ts: string | null;
  msg_count: number;
  metadata: Record<string, unknown> | null;
  /** Set by Postgres DEFAULT NOW() on insert. */
  ingested_at?: string;
}

/** A row of the `messages` table. */
export interface MessageRow {
  /** BIGSERIAL — set by Postgres on insert, present on read. */
  id?: number;
  task_id: string;
  /** Nullable per Q5 (progressive adoption). */
  message_id: string | null;
  seq: number;
  role: 'user' | 'assistant' | 'system' | 'tool';
  /** Q6 duplicated Postgres + Qdrant. */
  content: string | null;
  tool_calls: unknown[] | null;
  /** ISO 8601 from internal payload (NOT mtime). */
  ts: string;
}

/** Bundle for atomic upsert of one conversation + its messages. */
export interface ConversationBundle {
  conversation: ConversationRow;
  messages: MessageRow[];
}

/**
 * Channel-message payload fields with no dedicated column
 * (migrations/005_roosync_channel_read.sql, #3151 Phase B).
 *
 * Read back verbatim by the PG read path to restore full `Message`
 * fidelity; never filtered on in SQL.
 */
export interface RooSyncMessageOptions {
  auto_destruct?: boolean;
  destruct_after_read_by?: string[];
  destruct_after?: string;
  expires_at?: string;
  /** machineId → ISO timestamp of first read. */
  acknowledged_at?: Record<string, string>;
  metadata?: {
    amended?: boolean;
    original_content?: string;
    amendment_reason?: string;
    amendment_timestamp?: string;
  };
  /** Legacy boolean flag — the column `reminder_sent_at` is the source of truth. */
  reminder_sent?: boolean;
}

/** A row of `roosync_messages` (migrations/002 + 005, #3151 Phases A/B). */
export interface RooSyncMessageRow {
  id: string;
  thread_id: string | null;
  from_machine: string;
  from_workspace: string;
  to_machine: string;
  to_workspace: string;
  subject: string;
  body: string;
  priority: string;
  status: 'unread' | 'read' | 'archived';
  tags: string[];
  attachment_refs: Array<{ uuid: string; filename: string; sizeBytes: number }>;
  created_at: string;
  /** #3151 Phase B — full-fidelity read path (migrations/005). */
  reply_to: string | null;
  read_by: string[];
  /** Per-workspace read state of machine-wide targets (#3960, migrations/010). */
  read_by_workspace: string[];
  options: RooSyncMessageOptions;
  /**
   * Stamps written by the update path only (migrations/003/004) — absent on
   * freshly inserted rows, hence optional. Present when read back.
   */
  destroyed_at?: string | null;
  destroyed_reason?: string | null;
  reminder_sent_at?: string | null;
}

/**
 * Mutable fields of `roosync_messages` after insert.
 *
 * Phase A covered amend (`body`) and attachment refs. Phase A.2 adds the state
 * transitions the 002 schema already had columns for but nothing wrote —
 * without them a PG row stays `unread` forever, so a Phase B mailbox read would
 * return every message ever sent — and the destruction stamps, without which a
 * destroyed message's body outlives its own purge in PG.
 */
export interface RooSyncMessageUpdate {
  body?: string;
  attachment_refs?: Array<{ uuid: string; filename: string; sizeBytes: number }>;
  status?: 'unread' | 'read' | 'archived';
  read_at?: string;
  archived_at?: string;
  destroyed_at?: string;
  destroyed_reason?: string;
  reminder_sent_at?: string;
  /** Phase B — per-machine broadcast read tracking (whole-array replace). */
  read_by?: string[];
  /** Phase B (migrations/010) — per-workspace read tracking of machine-wide
   *  targets, whole-array replace (same contract as `read_by`). */
  read_by_workspace?: string[];
  /**
   * Phase D — whole-object replace of the `options` JSONB payload
   * (acknowledged_at, metadata, TTL fields). Safe only from a caller that
   * loaded the row first (read-modify-write of the full object), which is
   * what the PG-primary mutation paths do.
   */
  options?: RooSyncMessageOptions;
}

/**
 * A row of `roosync_attachments` (payload stored as bytea, #3151 D2).
 *
 * The metadata fields (#3151 §7.5.2, migration 007) mirror the GDrive
 * `metadata.json` so PG rows can serve `AttachmentMetadata` reads verbatim.
 * Optional: legacy dual-write rows were inserted without them.
 */
export interface RooSyncAttachmentRow {
  id: string;
  filename: string;
  mime: string | null;
  size: number;
  sha256: string | null;
  payload: Buffer;
  uploaderMachine?: string;
  uploaderWorkspace?: string;
  messageId?: string;
  uploadedAt?: string;
}

/**
 * Read-side view of `roosync_attachments` (#3151 §7.5.2): metadata columns
 * without the payload. Nullable columns surface as null — the caller's
 * mapping decides what a legacy row can serve (parity rule: a row without
 * uploader metadata cannot reconstruct `AttachmentMetadata`).
 */
export interface RooSyncAttachmentMetadataRow {
  id: string;
  filename: string;
  mime: string | null;
  size: number;
  sha256: string | null;
  uploaderMachine: string | null;
  uploaderWorkspace: string | null;
  messageId: string | null;
  uploadedAt: string;
}

/**
 * Frontmatter metadata persisted as `roosync_dashboards.status_json`
 * (#3151 Phase C). Mirrors `DashboardFrontmatter` + `lastDiffCommit`, which
 * the GDrive markdown keeps in YAML frontmatter.
 */
export interface RooSyncDashboardStatus {
  lastModified: string;
  lastModifiedBy: {
    machineId: string;
    workspace: string;
    worktree?: string;
  };
  totalMessages?: number;
  lastCondensedAt?: string;
  lastDiffCommit?: string;
}

/**
 * A row of `roosync_dashboards` (migrations/002 + 006, #3151 Phase C).
 *
 * `content` holds the Status section markdown; the intercom journal lives in
 * `roosync_dashboard_messages` rows referencing this key.
 */
export interface RooSyncDashboardRow {
  key: string;
  type: 'global' | 'machine' | 'workspace';
  /** Machine id for type='machine' (prefix stripped), else null. */
  machine_id: string | null;
  /** Workspace name for type='workspace' (collapsed basename), else null. */
  workspace: string | null;
  /** Status section markdown ('' when never written). */
  content: string;
  status_json: RooSyncDashboardStatus;
  /** Set by Postgres on write; ISO 8601 on read. */
  updated_at?: string;
  /** Set by Postgres (DEFAULT 1, incremented by the sync writer). */
  version?: number;
}

/**
 * A row of `roosync_dashboard_messages` — the intercom journal
 * (migrations/002 + 006, #3151 Phase C).
 */
export interface RooSyncDashboardMessageRow {
  /** BIGSERIAL — set by Postgres on insert, present on read. */
  id?: number;
  dashboard_key: string;
  /** IntercomMessage id (`machine:workspace:ic-…`). Null only for hand-inserted legacy rows. */
  message_id: string | null;
  author_machine: string;
  author_workspace: string;
  content: string;
  /** Message tags in normalized form (#4003) — canonical action tags + free-form audience tags. Empty for pre-#4003 rows. */
  tags: string[];
  team_stage: string | null;
  reply_to: string | null;
  /** machineId → ISO timestamp of acknowledgment (#1956). */
  acknowledged_at: Record<string, string> | null;
  /** Set when condensation archived this message out of the active set (006 D3). */
  archived_at: string | null;
  created_at: string;
}

/**
 * #5042 — one census row WITHOUT its body: what the aggregate census counts.
 * `leading_token` is the body's leading `[TAG]` token when it is one of the
 * asked tags (extracted by PG with the census pattern), else null.
 */
export interface DashboardTagCensusRow {
  dashboard_key: string;
  author_machine: string;
  author_workspace: string;
  tags: string[];
  leading_token: string | null;
  created_at: string;
}

/**
 * One condensation batch of a dashboard key (#4131 residual, follow-up of the
 * #4929 diagnosis).
 *
 * A batch is the set of journal rows sharing one `date_trunc('second',
 * archived_at)` — the second the archive file name carries
 * (`<key>-YYYY-MM-DDTHH-MM-SS.md`). It is the read-side unit `read_archive`
 * needs in order to NAME a batch whose `.md` exists only on another seat:
 * condensation writes that file on the seat that performs it, and the
 * PG-primary gate no longer maintains the G: dashboard copy (Phase D), so the
 * local mirror is one seat's archive window, not the fleet's (measured
 * po-2024 26/11: 9 batches in PG over 30 h, 2 files on disk).
 */
export interface ArchivedDashboardBatch {
  /** Batch stamp, ISO-8601 (the rows' `archived_at`, truncated to the second). */
  archivedAt: string;
  /** Journal rows the batch carries. */
  messageCount: number;
}

/**
 * Why the PG archive window can be narrower than the key's full history
 * (review ms#1934, finding « fenêtre partielle »). `null` = PG answered for
 * the whole key.
 *
 * The three causes used to collapse into one `null`, which read as "no PG
 * story" — a listing then answered with the seat's mirror alone without
 * saying so, i.e. a partial window indistinguishable from a complete one.
 */
export type ArchivePgGap = 'no-url' | 'timeout' | 'error' | null;

/** One call's view of the PG archive window for a key. */
export interface ArchivedDashboardBatchWindow {
  /** Batches of archived rows PG holds for the key, newest first (`[]` = history exists, empty). */
  batches: ArchivedDashboardBatch[];
  /** Why `batches` may not be the key's whole history. */
  gap: ArchivePgGap;
}

/**
 * #5295 volet 2 — what the `msg:` death probe reads for ONE dashboard entry.
 *
 * `found: false` = the journal of the asked key holds no row carrying that
 * `message_id` (unknown id, or a key the seat cannot read): the probe stays
 * INDÉTERMINÉE (`source-unreadable`), never VIVANTE. `found: true` carries
 * `replied` — whether a LATER row of the SAME lane answers the entry by its
 * `reply_to` (the `MessageRead` contract of the death probes,
 * `services/roosync/user-question-death-probe`; a body that only cites the
 * entry's id is not a reply). The read is decided in SQL: no body crosses
 * the wire.
 */
export type DashboardEntryRead =
  | { found: false }
  | { found: true; replied: boolean };

/**
 * #5148 — the reserved journal tag of pinned dashboard blocks. `append`
 * refuses it (a condensed intercom message must never become a phantom
 * block); only the pinned writer sets it, and it is always the row's ONLY
 * canonical tag (an optional `actor:machine:workspace` free tag may follow).
 */
export const PINNED_TAG = 'PINNED';

/**
 * #5148 — the newest pinned trace row of one lane (`machine:workspace`) on a
 * dashboard key.
 *
 * Pinned blocks are journal rows tagged exactly `['PINNED']`, born ARCHIVED
 * (`archived_at` set at INSERT). That single choice buys the whole property:
 * the live set (`archived_at IS NULL`) never sees them, so condensation — which
 * reads the live set, regenerates the status and stamps only live rows — cannot
 * rewrite, feed or archive a pinned block; and the census, which reads archived
 * rows, still holds their whole history. The block of a lane is its newest row
 * (max BIGSERIAL id); a newer row with empty content is a removal.
 */
export interface RooSyncPinnedHeadRow {
  /** BIGSERIAL of the trace row — the order the newest row is picked by. */
  id: number;
  message_id: string;
  author_machine: string;
  author_workspace: string;
  /** Block markdown; `''` on the head row means the lane removed its block. */
  content: string;
  tags: string[];
  created_at: string;
}

/**
 * #5148 — one pinned-block write, already masked by the caller (the tool layer
 * owns secret redaction; the writer persists what it is given).
 */
export interface RooSyncPinnedBlockInput {
  dashboardKey: string;
  /** The lane whose block this is — the `author` of the call. */
  machine: string;
  workspace: string;
  /** Masked block markdown; `''` removes the lane's block (head row with empty content). */
  content: string;
  /** Actor lanes differ from the block owner only when acting through `as` (tag `actor:m:w`). */
  actorTag?: string;
  /** Trace-row id key: `<machine>:<workspace>:pinned-<ts>-<rand>`. */
  messageId: string;
  /** Caps, computed by the caller from its configured block/pct limits. */
  maxBlockBytes: number;
  maxDashboardBytes: number;
  /**
   * Stale threshold (days) the reader flags a head with. An identical re-post on a
   * head already that old writes a fresh head (ms#2097 review A): confirming a block
   * must lift the "stale" flag, or a live lane reads like a dead one. Omitted = never.
   */
  staleDays?: number;
}

/**
 * #5148 — why a pinned write did or did not land. `unchanged` is a success: the
 * lane's head already carries these exact bytes, no trace row is written
 * (re-posting a pinned block every cycle must not grow the journal).
 */
export type RooSyncPinnedWriteReason =
  | 'written'
  | 'unchanged'
  | 'cap-block'
  | 'cap-dashboard'
  | 'dashboard-absent'
  | 'retired-skip'
  | 'disabled'
  | 'error';

export interface RooSyncPinnedWriteOutcome {
  ok: boolean;
  reason: RooSyncPinnedWriteReason;
  detail?: string;
  /** Bytes of the written block (or of the head that made the write `unchanged`). */
  blockBytes?: number;
  /** Sum of the live pinned blocks' bytes after the write (or at refusal). */
  dashboardBytes?: number;
  /** The heads the writer read inside its transaction (`null` = never read). */
  heads?: RooSyncPinnedHeadRow[] | null;
}

/**
 * A row of `harmonization_campaigns` (migrations/013, #3544).
 *
 * The queryable columns duplicate the cheap filters (status, target, canon
 * identity) so `list` and the coordinator's drift sweep do not have to parse
 * JSONB; `payload` carries the FULL `HarmonizationCampaignRecord` exactly as
 * the organ wrote it. Reading the payload back is what keeps PG and the GDrive
 * mirror interchangeable — the record's bookkeeping (dispatches, reminders)
 * grows without a schema bump.
 *
 * Write authority: the `roosync_harmonization` organ only (ai-01 decision of
 * 07/11 — PG is the authority, G: the fallback mirror).
 */
export interface HarmonizationCampaignRow {
  campaign_id: string;
  target_file: string;
  canon_version: string;
  canon_hash: string;
  canon_mode: string;
  status: 'active' | 'closed';
  /** Optimistic concurrency token mirrored from the record (CAS single-writer). */
  rev: number;
  created_by: string;
  /** ISO 8601. */
  created_at: string;
  /** Set by Postgres on write; ISO 8601 on read. */
  updated_at?: string;
  closed_at: string | null;
  close_reason: string | null;
  /** Entries 'machine' or 'machine:workspace'. */
  fleet: string[];
  /** machineId => exempted key paths for that machine. */
  exceptions: Record<string, string[]>;
  /** The full campaign record (HarmonizationCampaignRecord). */
  payload: Record<string, unknown>;
}

/**
 * A row of `harmonization_confirmations` (migrations/013, #3544) — the
 * append-only journal of confirmations, one row per LIVE re-read.
 *
 * A confirmation is never derived from a claimed hash: only the organ's
 * `confirm` action writes here, after re-reading the seat's own settings
 * file. `event_id` is the organ's immutable event id, unique per campaign so
 * a backfill replay is a no-op.
 */
export interface HarmonizationConfirmationRow {
  /** BIGSERIAL — set by Postgres on insert, present on read. */
  id?: number;
  campaign_id: string;
  machine_id: string;
  workspace: string | null;
  /** ISO 8601. */
  confirmed_at: string;
  canon_hash: string;
  observed_hash: string;
  /** Provenance — 'live-read' is the only source the organ writes. */
  source: 'live-read';
  event_id: string;
}

/**
 * A row of `roosync_dashboard_retirements` (migrations/008, #3782).
 *
 * A mark, never a DELETE: after a merge the source key keeps its
 * `roosync_dashboards` / `roosync_dashboard_messages` rows (gel des purges)
 * and becomes invisible to reads/listings/fork detection; writes addressed to
 * it are redirected to `target_key`. Setting `lifted_at` restores the key
 * readable with its original content.
 */
export interface RooSyncDashboardRetirementRow {
  source_key: string;
  target_key: string;
  /** 'machine:workspace' of the merge author. */
  retired_by: string;
  retired_at: string;
  /** NULL = active mark. A lifted mark is history only — never returned by lookups. */
  lifted_at: string | null;
}

/** The ACTIVE mark of a retired key, as consumed by the tool layer (#3782). */
export interface DashboardRetirementMark {
  sourceKey: string;
  targetKey: string;
  retiredBy: string;
  retiredAt: string;
}

/** Search filters for the reader (Phase C). */
export interface UnifiedStoreSearchFilters {
  workspace?: string;
  machine_id?: string;
  harness?: Harness;
  /** ISO 8601 lower bound on last_ts. */
  since?: string;
  /** ISO 8601 upper bound on last_ts. */
  until?: string;
  /** Match on tool_calls JSONB (uses idx_msg_toolcalls GIN). */
  tool_name?: string;
}

/** Result row from a 2-step search (Qdrant ANN -> Postgres JOIN). */
export interface UnifiedStoreSearchHit {
  task_id: string;
  /** From Qdrant ANN, lower = closer. */
  score: number;
  conversation: ConversationRow;
  /** Optional: matched messages if the filter targets messages. */
  matched_messages?: MessageRow[];
}

/**
 * The unified store's own exchange shape for a conversation body — what
 * backfill iterates, what dual-write maps to rows, what the PG tiers hand
 * back to list/view (#1395 P2, roo-extensions).
 *
 * Structurally identical to the deprecated skeleton pivot it replaces here
 * (src/types/conversation.ts, migration guide
 * docs/MIGRATION-UNIFIED-TASK-EXTRACTION.md), so every existing caller
 * (background workers, build-skeleton-cache, the list/view tools) keeps
 * compiling unchanged — the store now OWNS its contract instead of importing
 * the legacy type. `UnifiedTask` cannot serve this role: it does not model
 * `sequence` (src/types/unified-task.ts, unifiedTaskToSkeletonHeader JSDoc).
 * Never delete this mirror's fields without checking assignability at the
 * store boundaries.
 */
export interface StoredConversation {
  taskId: string;
  parentTaskId?: string;
  metadata: SkeletonMetadata;
  childTaskInstructionPrefixes?: string[];
  isCompleted?: boolean;
  truncatedInstruction?: string;
  sequence: (MessageSkeleton | ActionMetadata)[];
}
