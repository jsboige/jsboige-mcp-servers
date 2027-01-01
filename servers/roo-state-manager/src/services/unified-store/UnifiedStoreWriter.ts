/**
 * UnifiedStoreWriter — Postgres writer for the unified store
 *
 * @module services/unified-store/UnifiedStoreWriter
 * @issue #2426 (Epic #2191 unified store)
 * @phase A (interface + Null object only; concrete impl deferred to Phase B per #815 gate)
 *
 * Contract for Phase B/C:
 *   - upsertConversation: idempotent, ON CONFLICT DO UPDATE on (task_id)
 *   - upsertMessages: batched, ON CONFLICT DO NOTHING on (task_id, seq)
 *   - Called from SkeletonCacheService.addOrUpdate() in best-effort try/catch
 *     (Phase B activates the hook behind env var UNIFIED_STORE_DUAL_WRITE)
 *   - Failure NEVER blocks skeleton cache — writer must absorb its own errors
 *     and log + emit metric
 *
 * Phase A surface intentionally restricted to:
 *   - IUnifiedStoreWriter interface (contract for Phase B)
 *   - NullUnifiedStoreWriter (no-op, safe — used when dual-write is OFF)
 *
 * The concrete throwing skeleton was removed (gate #815 — anti-stub detection
 * scans all of src/ recursively). Phase B will reintroduce a real implementation
 * (pg.Pool + parameterized queries + retry + circuit-breaker) at the hook site.
 */

import type {
  ConversationBundle,
  ConversationRow,
  MessageRow,
  RooSyncAttachmentRow,
  RooSyncMessageRow,
  RooSyncMessageUpdate,
  RooSyncDashboardRow,
  RooSyncDashboardMessageRow,
  RooSyncPinnedBlockInput,
  RooSyncPinnedWriteOutcome,
  HarmonizationCampaignRow,
  HarmonizationConfirmationRow,
} from './types.js';

export interface UnifiedStoreWriterConfig {
  /** PG connection string, e.g. postgres://user:pass@host:5433/db?sslmode=require */
  connectionString: string;
  /** Pool max connections. Default 5. */
  poolMax?: number;
  /** Per-query timeout in ms. Default 15000 (#4131 B15). */
  statementTimeoutMs?: number;
  /**
   * Connection establishment timeout in ms. Default 15000 (#4131 B15).
   * Guards the PG-unreachable case: a dropped SYN must reject fast so callers
   * degrade to the file path instead of hanging (#2191 deep-queue, 2026-09-29).
   */
  connectionTimeoutMillis?: number;
  /**
   * Idle client recycling in ms. Default 30000 (#4731) — same rationale as
   * the reader: pg default 0 keeps stranded sockets in the pool overnight;
   * proactive recycling turns a dead-socket stall into a bounded reconnect.
   */
  idleTimeoutMillis?: number;
  /** Max retry attempts on transient failure. Default 2. */
  maxRetries?: number;
  /** Base backoff delay (ms) between retries; actual delay = baseDelayMs × 2^attempt. Default 500. */
  baseDelayMs?: number;
  /**
   * #5359 — max concurrent lock LIVENESS BEACONS (one session-level advisory
   * lock per held dashboard lock). Default 3: a beacon session is held for
   * minutes, so it cannot come from the writer pool without starving it.
   */
  lockBeaconPoolMax?: number;
}

/**
 * #5322 — what the CALLER knows about the rows it sends and the writer cannot
 * know: whether they sit at their absolute seqs.
 */
export interface UpsertMessagesOptions {
  /**
   * true ONLY from the heal of an inner hole (ms#2150), which has proven ONE
   * place of its rows against the stored rows around the hole. The writer
   * then writes them as they are, inside an inner hole too.
   *
   * Without it, on a task whose stored range is not contiguous, a row that
   * falls inside an INNER hole is NOT written. The writer cannot verify a
   * position there: a batch numbered from 0 can repeat the identity (role,
   * instant, content) of a stored row without holding its place, and the
   * store has no UPDATE or DELETE to undo the row it would take.
   */
  provenGapFill?: boolean;
}

export interface IUnifiedStoreWriter {
  /** Lifecycle: connect pool. Idempotent. */
  init(): Promise<void>;
  /** Lifecycle: drain pool. Idempotent. */
  close(): Promise<void>;
  /** Atomic upsert of conversation + messages. */
  upsertConversation(bundle: ConversationBundle): Promise<void>;
  /**
   * Conversation-only upsert (msg_count refresh, no message rows).
   * #5616: RETURNS the writer's terminal state instead of swallowing it. A
   * caller that gates a cursor or a follow-up on "written" reads `ok`; the call
   * still never rejects.
   */
  upsertConversationOnly(row: ConversationRow): Promise<UnifiedStoreWriteOutcome>;
  /**
   * Batched message upsert. #5616: returns the terminal state (see
   * upsertConversationOnly). A batch the server refused row by row (#5312
   * split) answers `ok:false, reason:'deterministic'` with the refused row's
   * error: its accepted rows are written, the refused ones are not.
   */
  upsertMessages(rows: MessageRow[], options?: UpsertMessagesOptions): Promise<UnifiedStoreWriteOutcome>;
  /**
   * rx#6061 — raise the header's announced message count to what the store
   * holds for the conversation, when it announces less. For the writers that
   * add rows after or without a header (the dual-write of a windowed skeleton,
   * the heal); `upsertConversationOnly` applies the rule to the rows stored
   * BEFORE it. Resolves with the count
   * once raised, null when there was nothing to raise or the store did not
   * answer. Never rejects.
   */
  raiseHeaderMessageCount(taskId: string): Promise<number | null>;
  /**
   * #5266 — what the store holds of these tasks: the message range (rows, max
   * seq, first/last ts) and the header's last_ts.
   *
   * Reader semantics: it THROWS on failure. A caller that is about to decide
   * "this session is frozen, let me heal it" must be able to tell "the store
   * says the range ends here" from "the store did not answer" — the second
   * means no healing, never "nothing to heal".
   */
  readMessageRanges(taskIds: string[]): Promise<UnifiedStoreMessageRange[]>;
  /**
   * #5266 — the LAST rows of a task by seq (ascending), at most `limit`. This is
   * the anchor the heal matches in a transcript: the last row the store holds.
   * Reader semantics: throws on failure.
   */
  readMessageTail(taskId: string, limit: number): Promise<MessageRow[]>;
  /**
   * #5266 — the stored rows of a task at these instants (ISO timestamps), at or
   * below `maxSeq`, whatever their distance from the top. A store written before
   * the fix numbers its rows by timestamp, so a row the transcript carries past
   * the anchor can be stored far below the tail; this is how the heal tells it
   * apart from a row the store never received. Reader semantics: throws on failure.
   */
  readMessagesAt(taskId: string, stamps: string[], maxSeq: number): Promise<MessageRow[]>;
  /**
   * #5266 — what the store holds of a task inside a closed seq range: how many
   * rows, and the first and the last of them. The heal reads back the range it
   * planned to write and compares those boundaries to its plan: the row count
   * of the whole task cannot tell the heal's rows from another writer's.
   * Reader semantics: throws on failure.
   */
  readMessageSeqRange(taskId: string, fromSeq: number, toSeq: number): Promise<UnifiedStoreSeqRange>;
  /**
   * #5303 — the INNER holes of a task's message rows: closed ranges of seqs
   * that no row holds, strictly between two stored rows, ordered by seq.
   *
   * A hole at the top is not one: it is the missing end the heal of #5266
   * writes. What this reader reports is a hole the end heal cannot reach — its
   * anchor (the stored top) is already past it, so a normal run of the writer
   * keeps numbering above the hole forever.
   *
   * Reader semantics: throws on failure. A caller about to write into a hole
   * must be able to tell "the store says there is a hole here" from "the store
   * did not answer" — the second means no filling, never "no hole".
   */
  readMessageSeqGaps(taskId: string): Promise<MessageSeqGap[]>;
  /**
   * RooSync channel (#3151 Phase A) — INSERT ON CONFLICT (id) DO NOTHING.
   * Idempotent by message id; a retry never duplicates or overwrites.
   */
  insertRooSyncMessage(row: RooSyncMessageRow): Promise<void>;
  /**
   * RooSync channel — the same INSERT, outcome RETURNED instead of swallowed
   * (#4596 option a). Same rationale as syncRooSyncDashboardChecked (rework
   * #1134): the PG-primary send SKIPS the GDrive files on the assumption
   * "PG holds this now", so it must be able to tell a committed row from a
   * silent skip. The legacy void method resolves on retry exhaustion and on
   * an open breaker — a caller reading its return as success loses the
   * message with no signal (measured 01/12: gate open, PG refused → "sent",
   * no row, no file).
   */
  insertRooSyncMessageChecked(row: RooSyncMessageRow): Promise<UnifiedStoreWriteOutcome>;
  /**
   * RooSync channel reconcile (#3292) — ids present in the store at or after
   * `sinceId` (lexicographic; ids embed their UTC timestamp, so the caller's
   * date cutoff can be compared as a string). Indexed range scan on the PK.
   *
   * Unlike the insert methods this is a READ with reader semantics: it throws
   * on failure — the reconcile must distinguish "PG says 0" from "PG
   * unreachable", and treating the latter as the former would re-import the
   * whole lookback window blind.
   */
  listRooSyncMessageIds(sinceId: string): Promise<string[]>;
  /**
   * RooSync channel — partial update: amend, attachment-ref refresh, and the
   * read / archived / destroyed state transitions (Phase A.2).
   *
   * Returns the number of rows actually updated (0 when the id does not exist).
   * Callers on the PG-primary path MUST treat 0 as a failure: an UPDATE that
   * matched no row leaves the mirror missing, which is indistinguishable from
   * a PG outage from the caller's side (#4131 B9).
   */
  updateRooSyncMessage(id: string, fields: RooSyncMessageUpdate): Promise<number>;
  /**
   * RooSync channel — attachment payload as bytea (+ metadata, migration 007),
   * ON CONFLICT (id) DO NOTHING. Metadata fields are optional: legacy
   * dual-write callers still ship payload-only rows.
   */
  insertRooSyncAttachment(row: RooSyncAttachmentRow): Promise<void>;
  /**
   * RooSync channel — purge an attachment payload when the message is destroyed
   * or the attachment is deleted. Returns the number of rows deleted (0 when
   * the row was already absent) — the delete path distinguishes "purged" from
   * "nothing existed anywhere" (#3151 §7.5.2).
   */
  deleteRooSyncAttachment(uuid: string): Promise<number>;
  /**
   * RooSync channel retention (#3151 Phase D) — delete archived rows older
   * than `retentionDays` together with their attachment payloads, in one
   * transaction. Returns the number of rows purged. 0 or negative → no-op.
   */
  purgeArchivedRooSyncMessages(retentionDays: number): Promise<number>;
  /**
   * RooSync dashboards (#3151 Phase C) — transactional sync of one dashboard
   * row + its active journal rows: upsert the row, upsert the message rows
   * (idempotent on (dashboard_key, message_id)).
   *
   * `archived_at` is stamped ONLY when `opts.condensed` is set: on GDrive,
   * condensation is the only operation that removes intercom messages, so a
   * plain sync or append (whose snapshot may lag concurrent appends from the
   * other machines) must never archive rows it simply hasn't seen.
   *
   * `opts.backfill` switches to the one-time-import semantics of
   * backfill-roosync-dashboards.mjs: INSERT-only everywhere (DO NOTHING),
   * no archive stamping — a file read at T0 racing a live sync at T1 must
   * never overwrite the fresher PG state or archive its messages.
   */
  syncRooSyncDashboard(
    row: RooSyncDashboardRow,
    messages: RooSyncDashboardMessageRow[],
    opts?: { backfill?: boolean; condensed?: boolean }
  ): Promise<void>;
  /**
   * RooSync dashboards — same transaction as syncRooSyncDashboard, but the
   * outcome is RETURNED instead of swallowed (rework #1134, review ask 2).
   *
   * The legacy void methods route through withRetry, which absorbs every
   * failure mode silently (breaker skip, deterministic #3342 fail-fast,
   * retry exhaustion) — correct for fire-and-forget dual-writes, but a caller
   * that is about to make an IRREVERSIBLE decision on the assumption "PG now
   * holds this" (e.g. removing the source key of a merge) must be able to
   * distinguish "written" from "silently skipped".
   */
  syncRooSyncDashboardChecked(
    row: RooSyncDashboardRow,
    messages: RooSyncDashboardMessageRow[],
    opts?: { backfill?: boolean; condensed?: boolean }
  ): Promise<UnifiedStoreWriteOutcome>;
  /**
   * #5148 — write (or remove) one lane's pinned block as a born-archived
   * journal row, under a per-key advisory lock so the caps hold across seats.
   *
   * The transaction reads the lane's head, refuses on caps (`cap-block`,
   * `cap-dashboard`) naming the numbers, treats identical bytes as
   * `unchanged` (no row: a cycle re-posting its block must not grow the
   * journal), and INSERTs with `archived_at = NOW()` — the block is never in
   * the live set, so condensation can neither rewrite nor feed on it. Content
   * arrives already masked (the tool layer owns redaction). Never throws for a
   * business refusal: the outcome carries the reason.
   */
  writeRooSyncPinnedBlock(input: RooSyncPinnedBlockInput): Promise<RooSyncPinnedWriteOutcome>;
  /**
   * RooSync dashboards — targeted archival of explicit journal rows
   * (#3151-D gate, reconcile archival pass). Unlike the condensed stamp
   * (which archives everything absent from ONE snapshot), this archives
   * exactly the ids the caller derived under per-key freshness guards.
   * Idempotent: rows already archived keep their first stamp (COALESCE)
   * and do not count. Returns the number of rows newly archived.
   */
  archiveRooSyncDashboardMessages(key: string, messageIds: string[]): Promise<number>;
  /** RooSync dashboards — drop dashboard + journal (cascade) when the GDrive file is deleted. */
  deleteRooSyncDashboard(key: string): Promise<void>;
  /** RooSync dashboards — same delete, outcome returned instead of swallowed (rework #1134). */
  deleteRooSyncDashboardChecked(key: string): Promise<UnifiedStoreWriteOutcome>;
  /**
   * #3782 — retire a source key at the journal level after a merge: a MARK in
   * `roosync_dashboard_retirements`, never a DELETE (the dashboard/journal rows
   * stay — gel des purges). Re-marking a lifted key refreshes it and lifts the
   * lift. Outcome returned (the merge gates its source disposition on it).
   */
  retireRooSyncDashboardKeyChecked(
    sourceKey: string,
    targetKey: string,
    retiredBy: string
  ): Promise<UnifiedStoreWriteOutcome>;
  /** #3782 — lift an active mark: the key becomes readable again with its original content. */
  unretireRooSyncDashboardKeyChecked(key: string): Promise<UnifiedStoreWriteOutcome>;
  /**
   * #3782 locks-off-Drive — atomically acquire the consultative lock row for
   * `lockKey`: INSERT wins, conflict + age >= ttlMs steals (single PG clock),
   * fresh conflict = 'held'. 'unavailable' = no PG half (Null) so the caller
   * falls back to its machine-local lock.
   */
  tryAcquireRooSyncDashboardLock(
    lockKey: string,
    holderJson: string,
    ttlMs: number
  ): Promise<RooSyncLockAcquireStatus>;
  /**
   * #3782 — release the lock row, only if still owned by this exact holder.
   * #5359 — `beaconTwin` also matches the row's beacon-declared form
   * (`holder || '{"beacon":true}'`): a condense holder does not know whether
   * its beacon was armed, so it releases both forms.
   */
  releaseRooSyncDashboardLock(
    lockKey: string,
    holderJson: string,
    opts?: { beaconTwin?: true }
  ): Promise<void>;
  /**
   * Stall diagnostics (web2 05/10) — read-only peek at the lock row: holder
   * payload + server-clock acquired_at, for the lock AGE surfaced at
   * condensationStalled='lock-held'. `ageMs` is the age measured on the PG
   * clock (no cross-machine skew). null = no row / no PG half.
   */
  readRooSyncDashboardLock(
    lockKey: string
  ): Promise<{ holder: unknown; acquiredAt: string; ageMs?: number } | null>;
  /**
   * #5359 — arm the LIVENESS BEACON of one lock acquisition: a dedicated PG
   * session takes a session-level advisory lock for it and keeps it until
   * release. PG drops a session-level lock the moment its session ends, so a
   * holder that dies mid-pass leaves NO orphan — its row would otherwise only
   * be reclaimable at the TTL (measured 12/12: a dashboard stayed above the
   * hard cap for ~3 h 30 behind a lock whose holder was gone).
   *
   * false = no beacon armed (no PG half / unreachable / the advisory lock is
   * someone else's): the row is still ours, the TTL bound stays the only
   * reclaim.
   */
  armRooSyncDashboardLockBeacon(lockKey: string, holderJson: string): Promise<boolean>;
  /**
   * #5359 — make the row SAY that its holder holds a beacon: sets `beacon`
   * on the very row still owned by `holderJson` (compare-and-set; false when
   * the row is no longer ours). Only then may another writer probe this row
   * for a dead holder — a row is never advertised as beacon-backed before the
   * beacon exists.
   */
  declareRooSyncDashboardLockBeacon(lockKey: string, holderJson: string): Promise<boolean>;
  /**
   * #5359 — drop the beacon of the acquisition described by `holderJson`
   * (no-op when this process never armed it).
   */
  releaseRooSyncDashboardLockBeacon(lockKey: string, holderJson: string): Promise<void>;
  /**
   * #5359 — is a live PG session holding the beacon of the row's holder?
   * 'gone' = the probe took the advisory lock (nobody holds it — the holder
   * died), 'alive' = someone does, 'unknown' = PG gave no opinion (the TTL
   * bound stays the only reclaim).
   */
  probeRooSyncDashboardLockHolder(
    lockKey: string,
    holderJson: string
  ): Promise<RooSyncLockHolderLiveness>;
  /**
   * #5359 — take the lock row from a holder proven gone: only the very row
   * that was probed (`expectedHolderJson`).
   */
  reclaimRooSyncDashboardLock(
    lockKey: string,
    holderJson: string,
    expectedHolderJson: string
  ): Promise<boolean>;
  /** Health probe (SELECT 1). */
  ping(): Promise<boolean>;

  /**
   * #4131 (migrations/012) — write one key of the PG side table
   * `roosync_store_meta` (UPSERT).
   *
   * The table carries the BACKFILL COMPLETENESS MARKERS: the backfill
   * scripts write their marker here when they finish without errors, and the
   * default PG read resolves only when the marker is present (see
   * pg-backfill-marker.ts) — a default gated on DATA, not on a human flag.
   *
   * Throws on failure: a marker that was not written is a marker that does
   * not exist, and the caller MUST say so rather than pretend the backfill
   * is complete.
   */
  setStoreMeta(key: string, value: string): Promise<void>;

  // ─── RooSync harmonization campaigns (#3544, migrations/013) ─────

  /**
   * Upsert one campaign row (PK `campaign_id`) — the organ's write half of
   * the "PG is the authority, G: is the mirror" contract of #3544.
   *
   * The outcome is RETURNED rather than swallowed: the caller is the organ
   * that has just decided a campaign exists, dispatched or closed, and it has
   * to be able to tell "PG holds it" from "PG was silent" before it reports
   * success (same rationale as syncRooSyncDashboardChecked, rework #1134).
   * The GDrive write-through still happens on a failed outcome — the mirror
   * is what keeps a seat without a PG channel working.
   *
   * `opts.backfill` switches to INSERT ... DO NOTHING, so replaying the
   * historical campaign files can never overwrite a campaign the organ has
   * advanced since (same rule as the dashboard backfill).
   */
  syncHarmonizationCampaign(
    row: HarmonizationCampaignRow,
    opts?: { backfill?: boolean }
  ): Promise<UnifiedStoreWriteOutcome>;
  /**
   * Append one confirmation to `harmonization_confirmations`.
   *
   * Append-only and idempotent on `(campaign_id, event_id)`: a backfill
   * replay of the same journal files inserts nothing the second time. Only
   * the organ's `confirm` action calls this, and only after a LIVE re-read —
   * a claimed hash never reaches this method.
   */
  appendHarmonizationConfirmation(
    row: HarmonizationConfirmationRow
  ): Promise<UnifiedStoreWriteOutcome>;
}

/**
 * #5266 — the store's message range for one task, with the header's last_ts.
 *
 * `rows` / `max_seq` / `min_seq` describe the MESSAGE rows; `header_last_ts` is
 * the conversation header, which keeps moving when the rows stop (the frozen
 * end).
 */
export interface UnifiedStoreMessageRange {
  task_id: string;
  rows: number;
  max_seq: number;
  /**
   * #5355 — the lowest stored seq, 0 when no row is stored. `> 0` means the
   * head of the session (seqs `0..min_seq - 1`) is missing from the store.
   */
  min_seq: number;
  first_msg_ts: string | null;
  last_msg_ts: string | null;
  header_last_ts: string | null;
  header_msg_count: number | null;
}

/**
 * #5266 — a task's rows inside a seq range, as a bounded summary: the count
 * and the two boundary rows. Never the rows themselves: a planned end can be
 * 100 000 rows, and the heal only needs to know whether they are there.
 */
export interface UnifiedStoreSeqRange {
  /** Rows of the task whose seq is in the range. */
  rows: number;
  /** The lowest-seq row of the range; null when the range is empty. */
  first: MessageRow | null;
  /** The highest-seq row of the range; null when the range is empty. */
  last: MessageRow | null;
}

/**
 * #5303 — one inner hole of a task's message rows: every seq in `from..to`
 * (inclusive) is missing, and the seqs `from-1` and `to+1` are stored.
 */
export interface MessageSeqGap {
  from: number;
  to: number;
}

/**
 * Discriminated outcome of a checked write (rework #1134, review ask 2).
 *
 * - `written` — the transaction committed.
 *   #5616 review: `held` counts message rows a #5312 split left to the next batch
 *   because its statement budget ran out (nothing was refused about them). The
 *   batch is a success with `held` rows still missing — never a refusal. Absent
 *   when zero. `deterministic` carries the same count when rows were held besides
 *   the refused ones.
 * - `retired-skip` — #4596 (ii): an ACTIVE retirement mark (#3782) was found
 *   for the dashboard key inside the transaction; the sync was a designed
 *   no-op (empty transaction committed, nothing written). Gate semantics:
 *   `ok: true` WITHOUT a write — callers gating a destructive follow-up on
 *   "PG now holds this" must NOT treat it as persisted (handleMerge refuses
 *   a retired target up front for exactly that reason).
 * - `disabled` — no PG half configured on this host (Null writer): nothing was
 *   expected, nothing was lost. Callers gate destructive follow-ups on
 *   `ok || reason === 'disabled'`.
 * - `breaker-skip` — circuit breaker OPEN, the write was never attempted.
 * - `deterministic` — SQLSTATE class 22 (#3342): same payload fails forever.
 * - `exhausted` — retries spent, last error in `detail`.
 */
export type UnifiedStoreWriteOutcome =
  | { ok: true; reason: 'written'; held?: number }
  | { ok: true; reason: 'retired-skip' }
  | { ok: false; reason: 'disabled' }
  | { ok: false; reason: 'breaker-skip'; detail: string }
  | { ok: false; reason: 'deterministic'; detail: string; held?: number }
  | { ok: false; reason: 'exhausted'; detail: string };

/**
 * #3782 locks-off-Drive — outcome of a consultative lock acquisition.
 *
 * - `acquired` — we hold the row (fresh INSERT or TTL steal).
 * - `held` — a fresh holder owns it; caller must skip/wait.
 * - `unavailable` — no PG half on this host, or the table/store is not
 *   reachable: the caller falls back to its machine-local lock layer.
 */
export type RooSyncLockAcquireStatus = 'acquired' | 'held' | 'unavailable';

/**
 * #5359 — liveness of the holder of a lock row, as seen by the beacon probe.
 *
 * - `alive` — a live PG session holds the row's beacon: a pass is really in
 *   flight and the row must be respected.
 * - `gone` — nobody holds the beacon: the holder's session ended (its host
 *   died mid-pass), so the row can be reclaimed.
 * - `unknown` — PG gave no opinion (unreachable, error, or a holder that never
 *   declared the beacon protocol): the TTL bound stays the only reclaim.
 */
export type RooSyncLockHolderLiveness = 'alive' | 'gone' | 'unknown';

/**
 * Null object — used when the env var UNIFIED_STORE_DUAL_WRITE is unset/false.
 * All methods resolve to no-op so the hook call site is safe at all times.
 */
export class NullUnifiedStoreWriter implements IUnifiedStoreWriter {
  async init(): Promise<void> {}
  async close(): Promise<void> {}
  async upsertConversation(_bundle: ConversationBundle): Promise<void> {}
  async upsertConversationOnly(_row: ConversationRow): Promise<UnifiedStoreWriteOutcome> {
    return { ok: false, reason: 'disabled' };
  }
  async upsertMessages(_rows: MessageRow[]): Promise<UnifiedStoreWriteOutcome> {
    return { ok: false, reason: 'disabled' };
  }
  async raiseHeaderMessageCount(_taskId: string): Promise<number | null> { return null; }
  async readMessageRanges(_taskIds: string[]): Promise<UnifiedStoreMessageRange[]> { return []; }
  async readMessageTail(_taskId: string, _limit: number): Promise<MessageRow[]> { return []; }
  async readMessagesAt(_taskId: string, _stamps: string[], _maxSeq: number): Promise<MessageRow[]> { return []; }
  async readMessageSeqRange(_taskId: string, _fromSeq: number, _toSeq: number): Promise<UnifiedStoreSeqRange> {
    return { rows: 0, first: null, last: null };
  }
  async readMessageSeqGaps(_taskId: string): Promise<MessageSeqGap[]> { return []; }
  async insertRooSyncMessage(_row: RooSyncMessageRow): Promise<void> {}
  async insertRooSyncMessageChecked(_row: RooSyncMessageRow): Promise<UnifiedStoreWriteOutcome> {
    return { ok: false, reason: 'disabled' };
  }
  async listRooSyncMessageIds(_sinceId: string): Promise<string[]> { return []; }
  async updateRooSyncMessage(_id: string, _fields: RooSyncMessageUpdate): Promise<number> { return 0; }
  async insertRooSyncAttachment(_row: RooSyncAttachmentRow): Promise<void> {}
  async deleteRooSyncAttachment(_uuid: string): Promise<number> { return 0; }
  async purgeArchivedRooSyncMessages(_retentionDays: number): Promise<number> { return 0; }
  async syncRooSyncDashboard(
    _row: RooSyncDashboardRow,
    _messages: RooSyncDashboardMessageRow[],
    _opts?: { backfill?: boolean; condensed?: boolean }
  ): Promise<void> {}
  async syncRooSyncDashboardChecked(
    _row: RooSyncDashboardRow,
    _messages: RooSyncDashboardMessageRow[],
    _opts?: { backfill?: boolean; condensed?: boolean }
  ): Promise<UnifiedStoreWriteOutcome> {
    return { ok: false, reason: 'disabled' };
  }
  async writeRooSyncPinnedBlock(_input: RooSyncPinnedBlockInput): Promise<RooSyncPinnedWriteOutcome> {
    return { ok: false, reason: 'disabled', detail: 'no PG half', heads: null };
  }
  async archiveRooSyncDashboardMessages(_key: string, _messageIds: string[]): Promise<number> { return 0; }
  async deleteRooSyncDashboard(_key: string): Promise<void> {}
  async deleteRooSyncDashboardChecked(_key: string): Promise<UnifiedStoreWriteOutcome> {
    return { ok: false, reason: 'disabled' };
  }
  async retireRooSyncDashboardKeyChecked(
    _sourceKey: string,
    _targetKey: string,
    _retiredBy: string
  ): Promise<UnifiedStoreWriteOutcome> {
    return { ok: false, reason: 'disabled' };
  }
  async unretireRooSyncDashboardKeyChecked(_key: string): Promise<UnifiedStoreWriteOutcome> {
    return { ok: false, reason: 'disabled' };
  }
  async syncHarmonizationCampaign(
    _row: HarmonizationCampaignRow,
    _opts?: { backfill?: boolean }
  ): Promise<UnifiedStoreWriteOutcome> {
    return { ok: false, reason: 'disabled' };
  }
  async appendHarmonizationConfirmation(
    _row: HarmonizationConfirmationRow
  ): Promise<UnifiedStoreWriteOutcome> {
    return { ok: false, reason: 'disabled' };
  }

  async tryAcquireRooSyncDashboardLock(
    _lockKey: string,
    _holderJson: string,
    _ttlMs: number
  ): Promise<RooSyncLockAcquireStatus> {
    return 'unavailable';
  }

  async releaseRooSyncDashboardLock(_lockKey: string, _holderJson: string): Promise<void> {}

  async readRooSyncDashboardLock(
    _lockKey: string
  ): Promise<{ holder: unknown; acquiredAt: string; ageMs?: number } | null> {
    return null;
  }

  /** #5359 — no PG half: no beacon to arm, nothing to declare. */
  async armRooSyncDashboardLockBeacon(_lockKey: string, _holderJson: string): Promise<boolean> {
    return false;
  }

  async declareRooSyncDashboardLockBeacon(_lockKey: string, _holderJson: string): Promise<boolean> {
    return false;
  }

  /** #5359 — no PG half: nothing to drop. */
  async releaseRooSyncDashboardLockBeacon(_lockKey: string, _holderJson: string): Promise<void> {}

  /** #5359 — no PG half: no opinion. */
  async probeRooSyncDashboardLockHolder(
    _lockKey: string,
    _holderJson: string
  ): Promise<RooSyncLockHolderLiveness> {
    return 'unknown';
  }

  /** #5359 — no PG half: nothing to reclaim. */
  async reclaimRooSyncDashboardLock(
    _lockKey: string,
    _holderJson: string,
    _expectedHolderJson: string
  ): Promise<boolean> {
    return false;
  }

  async ping(): Promise<boolean> { return false; }
  async setStoreMeta(_key: string, _value: string): Promise<void> {}
}
