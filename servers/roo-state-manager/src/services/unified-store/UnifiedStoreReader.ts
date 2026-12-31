/**
 * UnifiedStoreReader — Postgres reader for the unified store (2-step search)
 *
 * @module services/unified-store/UnifiedStoreReader
 * @issue #2426 (Epic #2191 unified store)
 * @phase A (interface + Null object only; concrete impl deferred to Phase C per #815 gate)
 *
 * 2-step read path (ADR 010 v2.0 Scenario B):
 *   1. Qdrant ANN over content embeddings -> top-K task_id + score
 *   2. JOIN Postgres conversations + messages for the filter set
 *
 * This restores roosync_search #636 filters (has_errors, tool_name, role, etc.)
 * via the GIN idx_msg_toolcalls + plain BTREE on conversations.
 *
 * Phase A surface intentionally restricted to:
 *   - IUnifiedStoreReader interface (contract for Phase C)
 *   - NullUnifiedStoreReader (no-op, safe — used when opt-in is OFF)
 *
 * The concrete throwing skeleton was removed (gate #815 — anti-stub detection
 * scans all of src/ recursively). Phase C will reintroduce a real implementation
 * and hook it into conversation_browser as an opt-in source.
 */

import type {
  ArchivedDashboardBatch,
  UnifiedStoreSearchFilters,
  UnifiedStoreSearchHit,
  ConversationRow,
  MessageRow,
  Harness,
  RooSyncAttachmentMetadataRow,
  RooSyncMessageRow,
  RooSyncDashboardRow,
  RooSyncDashboardMessageRow,
  DashboardTagCensusRow,
  RooSyncPinnedHeadRow,
  DashboardRetirementMark,
  DashboardEntryRead,
  HarmonizationCampaignRow,
  HarmonizationConfirmationRow,
} from './types.js';

/**
 * #4131 B15 — body projection for the mailbox read. The query projects
 * explicit columns (no `SELECT *`); `body` is the one column whose size is
 * unbounded, so the caller states how much of it it needs:
 *   - `undefined` → full body (bulk enumeration, whole-channel scans);
 *   - `101`       → `LEFT(body, 101)`: the inbox preview is
 *                   `substring(0, 100)` + `length > 100` ellipsis, exact parity
 *                   on the first 101 chars (`mapRowToListItem`);
 *   - `0`         → constant `''`: count/sweep consumers never read the body.
 */
export interface RooSyncMailboxReadOptions {
  bodyChars?: number;
  /**
   * Whole-channel reads only (#4731 lever 6). Narrows the live set to the
   * rows carrying `options.expires_at`, `options.auto_destruct` or
   * `options.destruct_after`: the two background sweeps (auto-destruct
   * cleanup, expiry reminders) cannot act on any other row. Off by default —
   * every other caller keeps the full live set.
   */
  autoDestructOnly?: boolean;
  /**
   * Whole-channel reads only, and only with `autoDestructOnly` (#6040 B).
   * Asks for the ARCHIVED rows too: the set becomes every non-destroyed row
   * carrying `options.expires_at`, whatever its `status`. The destroy sweep
   * asks for it — a read message is archived at 7 days (`autoArchiveOld`),
   * and the live set hid it: a message archived before its deadline was
   * never destroyed. The reminder sweep never asks for it: an archived
   * message sends no reminder.
   */
  includeArchived?: boolean;
}

/**
 * #4731 lever 3 (b) — the window of a PAGED mailbox read.
 *
 * The page is applied in SQL (LIMIT/OFFSET), so the whole live mailbox no
 * longer crosses the wire to render ten rows. `status` is the per-reader
 * verdict filter ('unread' / 'read'), reproduced from `perReaderStatus` in
 * SQL; `workspaceId` is the reader's workspace, whose half of
 * `read_by_workspace` is compared verbatim.
 */
export interface RooSyncMailboxPageOptions {
  /** The reader's workspace label, as given (undefined = workspace-less reader). */
  workspaceId?: string;
  /** The per-reader status filter. Omitted or 'all' = no status predicate. */
  status?: 'unread' | 'read' | 'all';
  /** Page size — the number of rows to return. */
  limit: number;
  /** Rows to skip — the page offset. */
  offset: number;
  /** Bounds the one unbounded column (`body`), as the mailbox read does. */
  bodyChars?: number;
}

export interface UnifiedStoreReaderConfig {
  connectionString: string;
  poolMax?: number;
  statementTimeoutMs?: number;
  /**
   * Connection establishment timeout in ms. Default 15000 (#4131 B15).
   * Without it, pool.connect() to an unreachable host (dropped SYN) hangs until
   * the OS TCP timeout and the file fallback never triggers (#2191 deep-queue,
   * 2026-09-29: unreachable PG = hang, not degrade).
   */
  connectionTimeoutMillis?: number;
  /**
   * Idle client recycling in ms. Default 30000 (#4731). pg's default is 0
   * (never close an idle client): overnight-idle pooled sockets get silently
   * dropped between the seat and PG, and the pool keeps handing out dead
   * clients — the first query stalls to the TCP retransmit timeout, ×10
   * hosts at once = the nocturnal pg-unavailable waves (2026-11-17). A
   * finite timeout closes idle clients proactively; the next use opens a
   * fresh connection bounded by connectionTimeoutMillis.
   */
  idleTimeoutMillis?: number;
}

/**
 * Filters for the conversation LIST read path (list_conversations PG tier).
 *
 * Deliberately narrow: only what SQL can bound cheaply. Workspace matching is
 * NOT expressed here — the stored `workspace` values are heterogeneous in case
 * and drive letter (measured 2026-09-07: `d:/roo-extensions` 3579,
 * `d:/dev/roo-extensions` 922, `c:/dev/roo-extensions` 745, `D:/roo-extensions`
 * 273), so the caller applies its existing `workspacePathMatch: normalized`
 * semantics in JS. SQL narrows the candidate set; JS decides.
 */
export interface ConversationListFilters {
  /** Exact machine_id match, case-insensitive (mirrors the caller's own lowercase compare). */
  machineId?: string;
  /**
   * Hard cap, applied after `ORDER BY last_ts DESC NULLS LAST` — truncation
   * therefore drops the OLDEST rows, which is also the caller's default sort.
   * The caller reports whether the cap was reached rather than truncating silently.
   *
   * With `startDate`/`endDate` set the cap applies to the WINDOWED set: the date
   * predicates ride the same WHERE, so rows outside the window no longer consume
   * the budget (#2428 levier (a)).
   */
  limit?: number;
  /**
   * Lower bound on `last_ts`, inclusive (#2428). Before this filter, the query
   * read the 5 000 newest conversations and the caller filtered dates in JS —
   * any window older than the 5 000th newest row rendered 0 even though the
   * store held the rows (measured 23/10: 11 081 of 16 081 unreachable).
   */
  startDate?: Date;
  /**
   * Upper bound on `last_ts`, inclusive. Callers pass the END-OF-DAY WIDENED
   * bound (`resolveDateRangeBounds`) so SQL and the in-memory filter agree on
   * what `endDate: "2026-05-31"` means.
   */
  endDate?: Date;
  /**
   * Harness allow-list on the `harness` column (roo-extensions#5830). Absent or
   * empty → every row, whatever its harness. Rides the WHERE before the LIMIT
   * for the same reason as the dates: the tier reads at most `limit` rows, so a
   * filter applied afterwards can return nothing while the store holds matching
   * rows. A row whose harness is NULL or unknown is visible only unfiltered.
   */
  harness?: Harness[];
}

/**
 * A `conversations` row plus the label fallback the list path needs.
 *
 * `title` is NULL on 79.8% of rows (measured 2026-09-07 over 12,887 rows: zoo
 * 92.9%, roo 54.6%, claude 0%) because the dual-write maps
 * `skeleton.metadata?.title ?? null`. Serving those rows on `title` alone would
 * REGRESS the displayed label versus the existing tiers, so the reader carries
 * the first user message and the caller coalesces. Measured coverage of that
 * coalesce on po-2025: 1113/1114 rows labelled (99.9%) vs 20.2% on title alone.
 */
export interface ConversationListRow extends ConversationRow {
  /** Content of the lowest-seq `role = 'user'` message, or null when the task has none. */
  first_user_message: string | null;
}

/**
 * How long each half of one mailbox read took, and the state of the pool at
 * the moment the connection was handed out.
 */
export interface MailboxQueryTiming {
  /** Getting a connection from the pool: near zero on a warm connection. */
  connectMs: number;
  /** The query itself, from its submission to its result. */
  queryMs: number;
  /** False on the first read of a newly opened connection. */
  reused: boolean;
  /** Open connections, idle ones, and callers waiting for one. */
  totalCount: number;
  idleCount: number;
  waitingCount: number;
  /** True when the query rejected (the connect half may have succeeded). */
  failed: boolean;
}

/**
 * #2431 (jsboige-mcp-servers) — one machine's latest dashboard append, as the
 * PG journal holds it: the raw `author_machine` column and the newest
 * `created_at` of its rows (archived rows included — the journal is the
 * permanent record). The caller normalizes the machine key
 * (`normalizeDashboardMachineId`).
 */
export interface DashboardMachineLastSeenRow {
  author_machine: string;
  /** Newest `created_at` of the machine's journal rows, ISO 8601. */
  last_seen: string;
}

/**
 * #5960 — the LIST vitals of one dashboard, in the exact numbers buildSizes
 * consumes: `statusChars` / `intercomChars` are UTF-16 code units (JS
 * `String.length`) measured by the reader on the same row contents the
 * per-key read maps, active messages only (archived_at IS NULL — the same
 * set `getRooSyncDashboard` returns). Lets `list` be served from ONE batched
 * aggregate query instead of two queries per key, with identical summaries.
 */
export interface DashboardListFact {
  key: string;
  type: RooSyncDashboardRow['type'];
  /** The dashboard row's status_json (frontmatter: lastModified + author). */
  statusJson: RooSyncDashboardRow['status_json'];
  /** Status section markdown length, UTF-16 code units. */
  statusChars: number;
  /** Active journal rows of the key (archived_at IS NULL). */
  messageCount: number;
  /** Sum of the active messages' content lengths, UTF-16 code units. */
  intercomChars: number;
}

export interface IUnifiedStoreReader {
  init(): Promise<void>;
  close(): Promise<void>;
  /**
   * #4731 lever 4 — replace the connection pool after a PG host cut, dropping
   * the dead idle clients at once instead of one per failed read. Optional:
   * only the real PG reader has a pool to recycle; other implementations
   * (Null, tests, in-memory doubles) simply do not expose it.
   * @returns false when there was no pool to recycle.
   */
  recyclePool?(): boolean;
  /** Lookup a single conversation by task_id. */
  getConversation(taskId: string): Promise<ConversationRow | null>;
  /**
   * List conversations for the list_conversations PG tier, newest `last_ts`
   * first, each carrying its first user message as a label fallback.
   */
  listConversations(filters?: ConversationListFilters): Promise<ConversationListRow[]>;
  /**
   * Total conversation rows the store holds, for health surfaces (#4701).
   * One aggregate query — never materializes rows.
   */
  countConversations(): Promise<number>;
  /** Lookup messages for a conversation, ordered by seq ASC. */
  getMessages(taskId: string, opts?: { limit?: number; offset?: number }): Promise<MessageRow[]>;
  /**
   * 2-step semantic search:
   *   1. caller supplies top-K (task_id, score) from Qdrant
   *   2. this method JOINs Postgres applying SQL filters
   */
  joinFromQdrant(
    qdrantHits: Array<{ task_id: string; score: number }>,
    filters?: UnifiedStoreSearchFilters,
  ): Promise<UnifiedStoreSearchHit[]>;
  ping(): Promise<boolean>;
  /** Returns true if this is a NullUnifiedStoreReader (env-gate OFF). */
  isNull(): boolean;

  // ─── RooSync channel reads (#3151 Phase B) ──────────────────────

  /**
   * Mailbox candidates for a machine: non-archived rows addressed to the
   * machine or broadcast ('all'), newest first. Workspace matching and
   * per-machine broadcast status are applied by the caller (JS) for exact
   * parity with the GDrive `matchesRecipient` semantics — the query's job is
   * to bound the candidate set via the mailbox index (D5).
   *
   * #4131 B15: the recipient clause is array-shaped (`to_machine = ANY($1)`
   * over `[machineId, 'all', 'All']`) so the partial index
   * `idx_roosync_messages_mailbox_live` (migrations/011) serves the live set —
   * the OR form fetched the machine's full history including archived rows
   * (5 139 dead rows per read for 486 live ones, measured 23/10). Columns are
   * explicit; `opts.bodyChars` bounds the body (see
   * `RooSyncMailboxReadOptions`).
   */
  getRooSyncMailbox(machineId: string, opts?: RooSyncMailboxReadOptions): Promise<RooSyncMessageRow[]>;
  /**
   * #4731 lever 3 (a) — inbox counts as a server-side aggregate.
   *
   * `getFilteredCount` needs three numbers; counting them in JS fetched the
   * whole live mailbox for every call. The aggregate keeps the SAME candidate
   * clause as the mailbox read (mailbox index, D5) and reproduces
   * `perReaderStatus` (broadcast / machine-wide / targeted) in a CASE, so the
   * counts are identical to the row-counting path without a single row
   * crossing the wire. It counts the UNREAD verdict and takes read as its
   * complement, as that path does.
   *
   * Precondition: `machineId` is a BARE machine id. The caller
   * (`countChannelInboxFromPg`) keeps a composite id and a broadcast word on
   * the row-counting path, where the raw id is what gets compared.
   *
   * #5431 volet 2 (a) — `opts.withPriority` asks for the UNREAD-scoped
   * URGENT/HIGH breakdown in the SAME aggregate row (the notification footer
   * needs those numbers, and it must not read 1,000 rows to get them). The
   * legacy call (no flag) keeps its exact SQL and its exact return shape.
   */
  countRooSyncMailbox(
    machineId: string,
    workspaceId?: string,
    opts?: { withPriority?: boolean }
  ): Promise<{ total: number; unread: number; read: number; urgent?: number; high?: number }>;
  /**
   * #4731 lever 3 (b) — ONE page of the inbox, the window applied in SQL.
   *
   * Selects the same rows `countRooSyncMailbox` counts (shared predicates) and
   * returns only the requested window, so a ten-row page no longer drags the
   * whole live mailbox across the wire.
   *
   * OPTIONAL on the interface: several test doubles are cast, not typed, and
   * the caller falls back to the historic full-mailbox read when the method is
   * absent — the same guard the count path uses.
   *
   * Precondition: `machineId` is a BARE machine id (the caller keeps a
   * composite id and the broadcast word on the row-counting path).
   */
  getRooSyncMailboxPage?(
    machineId: string,
    opts: RooSyncMailboxPageOptions
  ): Promise<RooSyncMessageRow[]>;
  /**
   * The last mailbox read (list, page or count), timed in its two halves:
   * getting a connection from the pool, then the query itself. Consumed by
   * the call that reads it — a second call answers null. With two mailbox
   * reads in flight in one process the two readings can be swapped.
   *
   * OPTIONAL on the interface, like the paged read: only the real PG reader
   * has a pool to observe.
   */
  takeLastMailboxQueryTiming?(): MailboxQueryTiming | null;
  /** Full-fidelity lookup of one channel message by id (any status). */
  getRooSyncMessageById(id: string): Promise<RooSyncMessageRow | null>;
  /**
   * #4302 — the whole non-archived, non-destroyed channel pool (every
   * recipient), newest first. Bounds the global scans (cleanupExpiredMessages,
   * sendExpiryReminders) that iterate the entire GDrive pool today: the
   * mailbox read is recipient-scoped and cannot express them.
   *
   * #4731 — `opts.bodyChars` bounds the body exactly as the mailbox read
   * does; the sweeps pass `{ bodyChars: 0, autoDestructOnly: true }`
   * (neither consumer reads it, and neither can act on a row without an
   * auto-destruct key).
   *
   * #6040 B — the destroy sweep adds `includeArchived`: it also receives
   * the archived rows that carry a deadline. The reminder sweep does not.
   */
  getRooSyncChannelMessages(opts?: RooSyncMailboxReadOptions): Promise<RooSyncMessageRow[]>;

  // ─── RooSync dashboard reads (#3151 Phase C) ─────────────────────

  /**
   * Dashboard row + ACTIVE journal rows (archived_at IS NULL, oldest first)
   * for a key. Null when the key has no row — the caller falls back to the
   * GDrive file (same under-show protection as the message channel).
   */
  getRooSyncDashboard(key: string): Promise<{
    dashboard: RooSyncDashboardRow;
    messages: RooSyncDashboardMessageRow[];
  } | null>;

  /**
   * #3782 — the ACTIVE retirement mark of a key, or null when the key is not
   * retired (a lifted mark is history: null). Mirrors the guard-a probe
   * contract: this is a decision input for the dashboard tool path, NOT gated
   * behind UNIFIED_STORE_DASHBOARD_READ_PG — a dual-write host must see the
   * marks it writes even when its read gate is off.
   */
  getRooSyncDashboardRetirement(key: string): Promise<DashboardRetirementMark | null>;
  /** #3782 — every key carrying an ACTIVE mark (list filtering, fork detector). */
  listRetiredRooSyncDashboardKeys(): Promise<string[]>;
  /**
   * #4131 G-B lot 2 (B4) — every key carrying a row in roosync_dashboards.
   * Feeds handleList and the health presence view on hosts whose read gate is
   * on: dashboards whose only home is PG must stay listable. Empty array is a
   * valid answer (store reachable, no rows) — an unreachable store must THROW
   * so the caller falls back to the GDrive listing instead of reporting
   * "0 dashboards" (#3459).
   */
  listRooSyncDashboardKeys(): Promise<string[]>;
  /**
   * #5960 — every dashboard's LIST vitals in ONE aggregate query (one fact
   * per roosync_dashboards row). Feeds handleList so the PG branch costs one
   * query instead of two per key (190 sequential round trips measured at
   * 10-12 s on a high-latency link). Same contract as
   * listRooSyncDashboardKeys: empty array = no dashboards, an unreachable
   * store THROWS.
   */
  listRooSyncDashboardFacts(): Promise<DashboardListFact[]>;
  /**
   * #3782 (résurrection CoursIA 26/09) — message_ids ARCHIVED on a key
   * (archived_at IS NOT NULL). Decision input for the merge tombstones, same
   * ungated contract as the retirement reads; null = no PG story (fail-open).
   * With `messageId`, the read is restricted to that one id (0 or 1 row, served
   * by the unique (dashboard_key, message_id) index) — the append dedupe asks
   * about one id and must not pull the whole archived history of the key.
   */
  getArchivedRooSyncDashboardMessageIds(key: string, messageId?: string): Promise<string[] | null>;
  /**
   * #4131 residual — every condensation batch PG holds for a key, newest
   * first. Same ungated contract as the archived ids above: this is a
   * decision input for `read_archive` (which names a listing must carry), NOT
   * a dashboard-content read — a seat whose content read gate is off still
   * needs to know the fleet's archive window, or it answers with its own and
   * calls it the truth. Empty array = the key archived nothing; an
   * unreachable store THROWS (the caller reads that as "no PG story" and
   * keeps the file-only behaviour, never as "no archive").
   */
  getArchivedRooSyncDashboardBatches(key: string): Promise<ArchivedDashboardBatch[]>;
  /**
   * #4131 residual — the journal rows of ONE condensation batch (the second
   * an archive name carries), oldest first: the order the file archive
   * preserves. Empty array = that second matches no row.
   */
  getArchivedRooSyncDashboardBatch(key: string, batchSecondIso: string): Promise<RooSyncDashboardMessageRow[]>;
  /**
   * #5002 — the ARCHIVED journal rows carrying at least one of `tags` (case
   * folded), oldest first; `sinceIso` bounds `created_at` from below and `key`
   * restricts to one dashboard (either may be null = unbounded). The journal
   * is the store's permanent record, where an archive window is a sliding
   * read: this is how a reader finds a declaration of ANY age. Empty array =
   * no archived row carries those tags; an unreachable store THROWS (the
   * caller reads that as "census not served", never as "no declaration").
   */
  getRooSyncDashboardMessagesByTags(tags: string[], sinceIso: string | null, key: string | null): Promise<RooSyncDashboardMessageRow[]>;

  /**
   * #5042 — the same rows as getRooSyncDashboardMessagesByTags, WITHOUT their
   * bodies: author, dashboard, tags, creation time and the leading token. What
   * the aggregate census counts; an unreachable store THROWS, like the census.
   */
  getRooSyncDashboardTagCensusRows(tags: string[], sinceIso: string | null, key: string | null): Promise<DashboardTagCensusRow[]>;

  /**
   * #5295 volet 2 — the `msg:` death probe's entry read: does the journal of
   * `key` hold a row with `message_id = entryId`, and does a later row of the
   * same lane reply to it (`reply_to` names the entry — a body that only
   * cites the id is not a reply)?
   * Light read — the reply is decided in SQL, no body crosses the wire. An
   * unreachable store THROWS (the probe then stays INDÉTERMINÉE — the caller
   * decides, never VIVANTE); an unknown entry answers `{ found: false }`.
   */
  getRooSyncDashboardEntryRead(key: string, entryId: string): Promise<DashboardEntryRead>;

  /**
   * #5148 — the newest pinned trace row of EVERY lane on a key, one row per
   * `(author_machine, author_workspace)`, ordered by lane. Pinned rows are
   * born archived, so they only ever live on this archived predicate; the
   * caller treats an empty `content` head as "the lane removed its block".
   * Empty array = no lane pinned anything on that key; an unreachable store
   * THROWS (the caller reads that as "pinned state not served", never as
   * "nothing pinned").
   */
  getRooSyncPinnedHeads(key: string): Promise<RooSyncPinnedHeadRow[]>;

  /**
   * #2431 (jsboige-mcp-servers) — the latest dashboard append per author
   * machine across the WHOLE journal (every dashboard key, archived rows
   * included): one aggregate query, never a per-dashboard read. A seat whose
   * GDrive mirror is disabled (kill-switch ROOSYNC_DASHBOARD_MIRROR_REPAIR=0,
   * roo-extensions#4596) posts to PG only — the mirror classified it UNKNOWN
   * while it was alive. An unreachable store THROWS (the caller reads that as
   * "PG unreachable" and falls back to the mirror, naming the source).
   */
  getRooSyncDashboardMachineLastSeen(): Promise<DashboardMachineLastSeenRow[]>;

  // ─── RooSync attachment reads (#3151 §7.5.2) ─────────────────────

  /**
   * Single attachment with payload by uuid, or null when absent. The caller
   * applies the parity rule (rows with NULL uploader metadata cannot
   * reconstruct AttachmentMetadata → GDrive fallback).
   */
  getRooSyncAttachmentById(id: string): Promise<(RooSyncAttachmentMetadataRow & { payload: Buffer }) | null>;
  /** Metadata of the given uuids, order unspecified; absent uuids omitted. */
  listRooSyncAttachmentMetadata(uuids: string[]): Promise<RooSyncAttachmentMetadataRow[]>;
  /**
   * Metadata of every attachment, or of one message's when `messageId` is set
   * (bounds via idx_roosync_attachments_message instead of a GDrive tree
   * scan), newest first.
   */
  scanRooSyncAttachments(messageId?: string): Promise<RooSyncAttachmentMetadataRow[]>;

  // ─── Store meta (#4131, migrations/012) ──────────────────────────

  /**
   * One key of the PG side table `roosync_store_meta`, or null when the key
   * is absent.
   *
   * The table carries the BACKFILL COMPLETENESS MARKERS: the default PG
   * read resolves only when the backfill wrote its marker (see
   * pg-backfill-marker.ts) — a default gated on DATA, not on a human flag.
   *
   * Throws when the store is unreachable or the table does not exist yet
   * (migrations/012 not applied): the caller treats a failure as "no proof
   * of completeness" and keeps the GDrive path.
   */
  getStoreMeta(key: string): Promise<string | null>;

  // ─── RooSync harmonization campaigns (#3544, migrations/013) ─────

  /**
   * One campaign by id with its confirmation journal (newest last), or null
   * when the campaign has no row.
   *
   * The row's `payload` is the full campaign record exactly as the organ
   * wrote it, so a reader reconstructs `HarmonizationCampaignRecord` without
   * a schema bump when the bookkeeping grows. `null` MUST be read as "PG has
   * no story for this campaign" (never backfilled / killed switch) and not as
   * "empty campaign": the caller falls back to the GDrive file — the
   * under-show protection of pg-read-gates.ts.
   */
  getHarmonizationCampaign(campaignId: string): Promise<{
    campaign: HarmonizationCampaignRow;
    confirmations: HarmonizationConfirmationRow[];
  } | null>;
  /**
   * Every campaign, newest first. `includeClosed=false` restricts to
   * `status = 'active'` (the `list` action's default), served by the
   * (status, updated_at DESC) index of migrations/013.
   */
  listHarmonizationCampaigns(includeClosed: boolean): Promise<HarmonizationCampaignRow[]>;
}

/** Null object for opt-out read path. */
export class NullUnifiedStoreReader implements IUnifiedStoreReader {
  async init(): Promise<void> {}
  async close(): Promise<void> {}
  async getConversation(_taskId: string): Promise<ConversationRow | null> { return null; }
  async listConversations(_filters?: ConversationListFilters): Promise<ConversationListRow[]> { return []; }
  async countConversations(): Promise<number> { return 0; }
  async getMessages(_taskId: string, _opts?: { limit?: number; offset?: number }): Promise<MessageRow[]> { return []; }
  async joinFromQdrant(
    _qdrantHits: Array<{ task_id: string; score: number }>,
    _filters?: UnifiedStoreSearchFilters,
  ): Promise<UnifiedStoreSearchHit[]> {
    return [];
  }
  async ping(): Promise<boolean> { return false; }
  isNull(): boolean { return true; }
  async getRooSyncMailbox(_machineId: string, _opts?: RooSyncMailboxReadOptions): Promise<RooSyncMessageRow[]> { return []; }
  async countRooSyncMailbox(
    _machineId: string,
    _workspaceId?: string,
    _opts?: { withPriority?: boolean }
  ): Promise<{ total: number; unread: number; read: number }> {
    return { total: 0, unread: 0, read: 0 };
  }
  async getRooSyncMessageById(_id: string): Promise<RooSyncMessageRow | null> { return null; }
  async getRooSyncChannelMessages(): Promise<RooSyncMessageRow[]> { return []; }
  async getRooSyncDashboard(_key: string): Promise<{
    dashboard: RooSyncDashboardRow;
    messages: RooSyncDashboardMessageRow[];
  } | null> { return null; }
  async getRooSyncDashboardRetirement(_key: string): Promise<DashboardRetirementMark | null> { return null; }
  async listRetiredRooSyncDashboardKeys(): Promise<string[]> { return []; }
  async listRooSyncDashboardKeys(): Promise<string[]> { return []; }
  async listRooSyncDashboardFacts(): Promise<DashboardListFact[]> { return []; }
  async getArchivedRooSyncDashboardMessageIds(_key: string, _messageId?: string): Promise<string[] | null> { return null; }
  async getArchivedRooSyncDashboardBatches(_key: string): Promise<ArchivedDashboardBatch[]> { return []; }
  async getArchivedRooSyncDashboardBatch(_key: string, _batchSecondIso: string): Promise<RooSyncDashboardMessageRow[]> { return []; }
  async getRooSyncDashboardMessagesByTags(_tags: string[], _sinceIso: string | null, _key: string | null): Promise<RooSyncDashboardMessageRow[]> { return []; }
  async getRooSyncDashboardTagCensusRows(_tags: string[], _sinceIso: string | null, _key: string | null): Promise<DashboardTagCensusRow[]> { return []; }
  async getRooSyncDashboardEntryRead(_key: string, _entryId: string): Promise<DashboardEntryRead> { return { found: false }; }
  async getRooSyncPinnedHeads(_key: string): Promise<RooSyncPinnedHeadRow[]> { return []; }
  async getRooSyncDashboardMachineLastSeen(): Promise<DashboardMachineLastSeenRow[]> { return []; }
  async getRooSyncAttachmentById(_id: string): Promise<(RooSyncAttachmentMetadataRow & { payload: Buffer }) | null> { return null; }
  async listRooSyncAttachmentMetadata(_uuids: string[]): Promise<RooSyncAttachmentMetadataRow[]> { return []; }
  async scanRooSyncAttachments(_messageId?: string): Promise<RooSyncAttachmentMetadataRow[]> { return []; }
  async getStoreMeta(_key: string): Promise<string | null> { return null; }
  async getHarmonizationCampaign(_campaignId: string): Promise<{
    campaign: HarmonizationCampaignRow;
    confirmations: HarmonizationConfirmationRow[];
  } | null> { return null; }
  async listHarmonizationCampaigns(_includeClosed: boolean): Promise<HarmonizationCampaignRow[]> { return []; }
}
