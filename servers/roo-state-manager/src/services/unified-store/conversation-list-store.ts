/**
 * PG read path for `list_conversations` (unified store conversation tier).
 *
 * @module services/unified-store/conversation-list-store
 *
 * Same contract shape as the RooSync dashboard/channel read paths
 * (roosync-dashboard-store.ts): opt-in behind a dedicated env gate read at
 * CALL time, and additive — this tier only CONTRIBUTES rows the existing tiers
 * did not already produce. It never replaces or reorders them, so turning the
 * gate off restores the previous behavior exactly.
 *
 *   UNIFIED_STORE_CONVERSATION_READ_PG=1 + UNIFIED_STORE_PG_URL + reader non-Null
 *
 * WHY a PG tier at all — measured 2026-09-07, not assumed:
 *
 *   The premise this started from ("the machineId filter is blind") is FALSE
 *   and was discarded. With `includeArchives: true, waitForArchives: true` the
 *   existing Tier-3 path DOES answer cross-machine. The honest case is coverage
 *   and latency, on the same question (all conversations for myia-po-2025):
 *
 *     Tier 3 (GDrive archive cache) :   430 rows in 32.1 s
 *     PG (this tier)                : 1,114 rows in  14.0 ms server-side
 *
 *   PG is backfilled (ai-01 back to 2025-04-30, smooth monthly distribution),
 *   so the row-count comparison is like-for-like rather than an artefact of a
 *   store that only started recording recently.
 *
 * The label problem this module exists to solve: `title` is NULL on 79.8% of
 * `conversations` rows, so mapping it straight through would REGRESS the
 * displayed label. `resolveLabel` coalesces title -> metadata.title -> first
 * user message, measured at 99.9% labelled (1113/1114) on po-2025.
 *
 * `loadPgConversationBody` is the `view` counterpart (#2191): same gate,
 * it loads ONE conversation's body when no local source can.
 */

import type { ActionMetadata, SkeletonMetadata } from '../../types/conversation.js';
import type {
  IUnifiedStoreReader,
  ConversationListFilters,
  ConversationListRow,
} from './UnifiedStoreReader.js';
import type { MessageRow, StoredConversation } from './types.js';
import { getUnifiedStoreReader } from './reader-factory.js';
import { isPgFlagOn } from '@vibesync/core/services/unified-store/pg-flags';
import { createLogger } from '@vibesync/core/utils/logger';

/**
 * Lazy logger.
 *
 * `createLogger` touches the filesystem in its constructor (it ensures the log
 * directory exists), and this module is imported — transitively — by
 * list-conversations.tool.ts, whose unit test mocks `fs` with a partial double.
 * Building the logger at module scope crashed that test on IMPORT, before any
 * assertion ran. Constructing on first use keeps the cost off the import path.
 */
let cachedLogger: ReturnType<typeof createLogger> | null = null;
function getLogger(): ReturnType<typeof createLogger> {
  if (!cachedLogger) cachedLogger = createLogger('conversation-list-store');
  return cachedLogger;
}

/** Marks skeletons produced by this tier, mirroring Tier 3's `gdrive-archive`. */
export const PG_DATA_SOURCE = 'unified-store-pg';

/** Default row cap. Reached => the caller reports `truncated`, never silently. */
export const DEFAULT_PG_LIST_LIMIT = 5000;

/** Label length budget, matching what the tool already shows for cache-loaded Roo tasks. */
const LABEL_MAX = 200;

/**
 * Returns the reader when the conversation-list read gate is on, else null.
 *
 * Read at call time (not import time) so tests and config reloads can toggle it
 * without a process restart — same as getDashboardPgReader.
 */
export function getConversationListPgReader(): IUnifiedStoreReader | null {
  if (!isPgFlagOn('UNIFIED_STORE_CONVERSATION_READ_PG')) return null;
  if (!process.env.UNIFIED_STORE_PG_URL) return null;
  const reader = getUnifiedStoreReader();
  if (reader.isNull()) return null;
  return reader;
}

/** Health-facing state of the conversation PG tier (#4701). */
export interface PgConversationTierStatus {
  /** `disabled` when the gate is off or no store URL is configured. */
  status: 'ready' | 'failed' | 'disabled';
  /** Conversation rows in the store; null unless status === 'ready'. */
  conversations: number | null;
  /** Present only when status === 'failed'. */
  error?: string;
}

/**
 * Probe the conversation PG tier for `roosync_diagnose(action:"health")` (#4701).
 *
 * `health` reads only the in-memory skeleton cache, while `list` serves this
 * tier — so a never-refreshed cache reported "Total: 0" next to a `list`
 * answer of 4,753 conversations. A COUNT(*) is used rather than replaying the
 * last `list` measurement: a fresh process holds no such measurement, and the
 * health probe must not depend on a prior call. Never throws; an unreachable
 * store degrades to `failed` within the reader's connection/statement timeouts
 * (15 s each), never a silent 0.
 */
export async function getPgConversationTierStatus(): Promise<PgConversationTierStatus> {
  const reader = getConversationListPgReader();
  if (!reader) return { status: 'disabled', conversations: null };
  try {
    return { status: 'ready', conversations: await reader.countConversations() };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: 'failed', conversations: null, error: message };
  }
}

/** Collapse whitespace and cap, so a label never carries newlines into the list output. */
function toLabel(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > LABEL_MAX ? flat.slice(0, LABEL_MAX) + '...' : flat;
}

/**
 * The label a PG row should display, in falling order of fidelity.
 *
 * `title` is authoritative when present but NULL on 79.8% of rows (the
 * dual-write maps `skeleton.metadata?.title ?? null`). `metadata->>'title'`
 * catches rows whose JSON payload kept a title the column did not. The first
 * user message is the last resort and covers 8,289 of the 10,278 title-less
 * rows.
 */
export function resolveLabel(row: ConversationListRow): string | undefined {
  if (row.title && row.title.trim()) return toLabel(row.title);
  const metaTitle = row.metadata?.title;
  if (typeof metaTitle === 'string' && metaTitle.trim()) return toLabel(metaTitle);
  if (row.first_user_message && row.first_user_message.trim()) return toLabel(row.first_user_message);
  return undefined;
}

/** `harness` column -> the `metadata.source` vocabulary used by the list tool. */
function harnessToSource(harness: string): SkeletonMetadata['source'] | undefined {
  switch (harness) {
    case 'roo': return 'roo';
    case 'zoo': return 'zoo-code';
    case 'claude': return 'claude-code';
    default: return undefined;
  }
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * #4151 risque 2 — epoch-1970 timestamps are junk, not dates.
 *
 * The store carries at least one `first_ts` at the epoch (backfill artefact),
 * which would both anchor the date-coverage at 1970 and win no sort it should
 * win. The value is FILTERED AT READ (never used as lastActivity/createdAt)
 * and the row COUNTED, so the response can say how many were masked. Absent
 * values (null/undefined/'') are not junk — the caller's coalescing owns them.
 */
const EPOCH_JUNK_CUTOFF_MS = Date.UTC(1971, 0, 1);

export function isEpochJunkTimestamp(value: unknown): boolean {
  if (value instanceof Date) return value.getTime() < EPOCH_JUNK_CUTOFF_MS;
  if (typeof value !== 'string' || value.length === 0) return false;
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return false;
  return parsed < EPOCH_JUNK_CUTOFF_MS;
}

/** `value` unless it is an epoch-junk timestamp, else undefined (falls through the coalescing). */
function notEpochJunk<T>(value: T | null | undefined): T | undefined {
  if (value === null || value === undefined) return undefined;
  return isEpochJunkTimestamp(value) ? undefined : (value as T);
}

/**
 * Map a PG row to the skeleton shape the list tool consumes.
 *
 * `sequence` is intentionally EMPTY: this tier lists conversations, it does not
 * load their 2.7M messages. The tool already handles that case — its node
 * builder falls back to `metadata.title` for `firstUserMessage` when the
 * sequence is empty (the path Roo tasks loaded via quickAnalyze take), which is
 * why the label resolution above is what makes these rows readable.
 *
 * Fields that would have to be INVENTED are left absent rather than defaulted
 * to a plausible number: `actionCount`/`totalSize` fall back to 0 only when the
 * stored metadata carries no real value, and no per-role message counts are
 * fabricated for a conversation whose messages were never read.
 */
export function mapRowToSkeleton(row: ConversationListRow): StoredConversation {
  const meta = row.metadata ?? {};
  // #4151 risque 2 — epoch-junk timestamps never feed lastActivity/createdAt:
  // the coalescing skips them exactly like an absent value.
  const lastActivity =
    notEpochJunk(row.last_ts) ?? stringOrUndefined(meta.lastActivity)
    ?? notEpochJunk(row.first_ts) ?? notEpochJunk(row.ingested_at) ?? '';
  const createdAt = notEpochJunk(row.first_ts) ?? stringOrUndefined(meta.createdAt) ?? lastActivity;
  const label = resolveLabel(row);
  const source = harnessToSource(row.harness);
  const mode = stringOrUndefined(meta.mode);

  const metadata: SkeletonMetadata = {
    ...(label ? { title: label } : {}),
    lastActivity,
    createdAt,
    messageCount: numberOr(row.msg_count, 0),
    actionCount: numberOr(meta.actionCount, 0),
    totalSize: numberOr(meta.totalSize, 0),
    ...(row.workspace ? { workspace: row.workspace } : {}),
    machineId: row.machine_id,
    dataSource: PG_DATA_SOURCE,
    ...(source ? { source } : {}),
    ...(row.parent_task_id ? { parentTaskId: row.parent_task_id } : {}),
    ...(mode ? { mode } : {}),
  };

  return {
    taskId: row.task_id,
    ...(row.parent_task_id ? { parentTaskId: row.parent_task_id } : {}),
    metadata,
    ...(label ? { truncatedInstruction: label } : {}),
    sequence: [],
  };
}

/** rx#6061 — the count the store announces for a task (`conversations.msg_count`). */
export interface PgConversationHeaderCount {
  taskId: string;
  msgCount: number;
}

/** Outcome of a PG tier read, reported to the caller verbatim. */
export interface PgConversationTierResult {
  status: 'ready' | 'failed';
  /** Rows the query returned, BEFORE dedup against the tiers already loaded. */
  rows_read: number;
  /** True when the row cap was reached — results may omit older conversations. */
  truncated: boolean;
  /** Skeletons contributed, i.e. rows whose taskId no earlier tier had produced. */
  skeletons: StoredConversation[];
  /** #4151 risque 2 — rows whose first_ts/last_ts was epoch-junk (masked at read, data intact). */
  epoch1970_filtered: number;
  /** Present only when status === 'failed'. */
  error?: string;
  /**
   * rx#6061 — present when rows were dropped as already produced: the store's
   * announced count for each, for a winner that only announces a floor.
   */
  headerCounts?: PgConversationHeaderCount[];
}

/**
 * rx#6061 — the count the store announces for a task (`conversations.msg_count`),
 * or null when the gate is off, the row is absent or PG fails. One
 * primary-key read; never throws.
 */
export async function loadPgConversationMessageCount(taskId: string): Promise<number | null> {
  const reader = getConversationListPgReader();
  if (!reader) return null;
  try {
    // getConversation answers null on a cold pool instead of self-initialising (#2816).
    await reader.init();
    const row = await reader.getConversation(taskId);
    return row ? numberOr(row.msg_count, 0) : null;
  } catch (error) {
    getLogger().warn('[conversation-pg] header read failed — the skeleton count stands', {
      taskId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * rx#6061 — a skeleton whose read was partial (`partialRead`: the head and the
 * last window of a long Claude transcript, #4352 g9) counts the entries it
 * read. The store holds the whole session; its count replaces the floor when
 * it is larger. The same object comes back when there is nothing to correct:
 * a complete read keeps its exact count, and a floor with no store row keeps
 * the floor — nothing better is known.
 *
 * `messageCountEstimated` (the scan of the local transcripts, which samples the
 * head and the tail of a file) is not a floor but a guess, too high as often as
 * too low: the store's count replaces it in both directions.
 */
export function withStoredMessageCount(task: StoredConversation, stored: number | null): StoredConversation {
  if (task.metadata?.messageCountEstimated === true) {
    if (stored === null || stored <= 0) return task;
    const { messageCountEstimated: _guess, ...metadata } = task.metadata;
    return { ...task, metadata: { ...metadata, messageCount: stored, messageCountFromStore: true } };
  }
  if (task.metadata?.partialRead !== true) return task;
  if (stored === null || stored <= task.metadata.messageCount) return task;
  // The count now comes from the store: the flag says so, so the view can say
  // where the total comes from instead of guessing.
  return { ...task, metadata: { ...task.metadata, messageCount: stored, messageCountFromStore: true } };
}

/** rx#6061 — `withStoredMessageCount` for one task, reading the store here. */
export async function announceStoredMessageCount(task: StoredConversation): Promise<StoredConversation> {
  if (task.metadata?.partialRead !== true) return task;
  return withStoredMessageCount(task, await loadPgConversationMessageCount(task.taskId));
}

/**
 * Read the PG conversation tier.
 *
 * Never throws: a PG failure degrades to `status: 'failed'` carrying the
 * message, so the response still renders its local tiers — the same
 * degradation contract the archive tier already has.
 *
 * @param alreadyPresent taskIds produced by the earlier tiers; rows in this set
 *   are dropped, so PG never duplicates nor overrides a locally-loaded task.
 */
export async function loadPgConversationTier(
  filters: ConversationListFilters,
  alreadyPresent: ReadonlySet<string>,
): Promise<PgConversationTierResult> {
  const reader = getConversationListPgReader();
  if (!reader) {
    // Unreachable via the tool, which checks the gate first. Kept so the
    // function is safe to call directly.
    return { status: 'ready', rows_read: 0, truncated: false, skeletons: [], epoch1970_filtered: 0 };
  }

  const limit = filters.limit ?? DEFAULT_PG_LIST_LIMIT;
  try {
    const rows = await reader.listConversations({ ...filters, limit });
    const skeletons: StoredConversation[] = [];
    // rx#6061 — what the store announces for the rows an earlier tier won:
    // a local skeleton read through a window announces a floor, the store the
    // session's size. Handed back so the winner can take the number.
    const headerCounts: PgConversationHeaderCount[] = [];
    let epoch1970Filtered = 0;
    for (const row of rows) {
      if (isEpochJunkTimestamp(row.first_ts) || isEpochJunkTimestamp(row.last_ts)) epoch1970Filtered++;
      if (alreadyPresent.has(row.task_id)) {
        headerCounts.push({ taskId: row.task_id, msgCount: numberOr(row.msg_count, 0) });
        continue;
      }
      skeletons.push(mapRowToSkeleton(row));
    }
    return {
      status: 'ready',
      rows_read: rows.length,
      truncated: rows.length >= limit,
      skeletons,
      epoch1970_filtered: epoch1970Filtered,
      ...(headerCounts.length > 0 ? { headerCounts } : {}),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    getLogger().warn('[conversation-pg] read failed — rendering local tiers only', { error: message });
    return { status: 'failed', rows_read: 0, truncated: false, skeletons: [], epoch1970_filtered: 0, error: message };
  }
}

/** Message rows read per round-trip when `view` loads one conversation's body. */
export const PG_VIEW_PAGE_SIZE = 1000;

/** node-pg hands TIMESTAMPTZ columns back as Date objects; skeletons carry ISO strings. */
function toIso(value: unknown): string | undefined {
  if (value instanceof Date) return value.toISOString();
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * `messages.tool_calls` is `unknown[] | null` at the type level. Entries the
 * dual-write folded are full ActionMetadata objects; anything else a foreign
 * writer may have put in the column is skipped rather than rendered.
 */
function isActionMetadata(value: unknown): value is ActionMetadata {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (v.type === 'tool' || v.type === 'command')
    && typeof v.name === 'string' && v.name.length > 0
    && (v.status === 'success' || v.status === 'failure' || v.status === 'in_progress');
}

/**
 * #5233 review (ai-01 c0374) — bound every string leaf of a tool_calls input
 * with the same head...tail cut as ClaudeStorageDetector.boundToolInput,
 * keeping keys and structure: a Write/Edit input is a whole file, and the
 * local Claude path bounds it the same way.
 */
function boundToolParameters(value: unknown, maxLength: number): unknown {
  if (typeof value === 'string') {
    if (value.length <= maxLength) return value;
    const half = Math.floor(maxLength / 2);
    return `${value.substring(0, half)}...${value.substring(value.length - half)}`;
  }
  if (Array.isArray(value)) {
    return value.map(v => boundToolParameters(v, maxLength));
  }
  if (value && typeof value === 'object') {
    const bounded: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      bounded[k] = boundToolParameters(v, maxLength);
    }
    return bounded;
  }
  return value;
}

/** Options for `loadPgConversationBody` (#5233). */
export interface LoadPgConversationBodyOptions {
  /**
   * Cap each message's content at this many characters, and bound the string
   * leaves of unfolded `tool_calls.parameters` with the same budget (`view`
   * passes no option; its rendering never clipped content here). `summarize`
   * passes the same budget ClaudeStorageDetector.analyzeConversation applies
   * for the claude source (trace/cluster 2000, synthesis 5000). The budget
   * bounds the RETURNED skeleton, not the PG read: every page is read so
   * counts and the timeline stay exact.
   */
  maxContentLength?: number;
}

/**
 * Load one conversation's body from the unified store, for `view` (#2191) and
 * `summarize` (#5233).
 *
 * `view` and `summarize` resolve a task from local files only, so a
 * conversation listed by the PG tier — or one whose local source is gone —
 * rendered "skeleton only" or "not found" while the store held its messages.
 * Same gate as the list tier: with it off this returns null before any query,
 * and the callers behave as before.
 *
 * Returns null — never throws — when the gate is off, the row is absent, the
 * store holds no message rows for it (a header-only row adds nothing over the
 * skeleton-only degradation), or PG fails; the caller keeps its local path.
 *
 * Fidelity: `messages` stores user/assistant turns, and since ms#1396 each
 * action lives in the `tool_calls` of the row it follows. Those are unfolded
 * back into the sequence here, so a PG-served body renders its actions the
 * same way a local load does. Rows written before ms#1396 carry null
 * tool_calls and keep rendering messages-only, unchanged.
 */
export async function loadPgConversationBody(
  taskId: string,
  options?: LoadPgConversationBodyOptions
): Promise<StoredConversation | null> {
  const reader = getConversationListPgReader();
  if (!reader) return null;

  try {
    // getConversation/getMessages answer null/[] on a cold pool instead of
    // self-initialising (#2816): without this init a live row reads as absent.
    await reader.init();
    const row = await reader.getConversation(taskId);
    if (!row) return null;

    const messages: MessageRow[] = [];
    for (let offset = 0; ; offset += PG_VIEW_PAGE_SIZE) {
      const page = await reader.getMessages(taskId, { limit: PG_VIEW_PAGE_SIZE, offset });
      messages.push(...page);
      if (page.length < PG_VIEW_PAGE_SIZE) break;
    }

    const firstUserMessage = messages.find(m => m.role === 'user')?.content ?? null;

    const cap = typeof options?.maxContentLength === 'number' && options.maxContentLength > 0
      ? options.maxContentLength
      : undefined;
    const sequence: StoredConversation['sequence'] = [];
    let actionsUnfolded = 0;
    for (const m of messages) {
      if (m.role !== 'user' && m.role !== 'assistant') continue;
      const content = m.content ?? '';
      const clipped = cap !== undefined && content.length > cap;
      sequence.push({
        role: m.role,
        content: clipped ? content.slice(0, cap) : content,
        timestamp: toIso(m.ts) ?? '',
        isTruncated: clipped,
      });
      // ms#1396 folds each action into the tool_calls of the row it follows —
      // unfold them back after their message, mirroring mapSequenceToMessageRows.
      for (const call of m.tool_calls ?? []) {
        if (!isActionMetadata(call)) continue;
        sequence.push(cap !== undefined
          ? { ...call, parameters: boundToolParameters(call.parameters, cap) as Record<string, any> }
          : call);
        actionsUnfolded++;
      }
    }
    if (sequence.length === 0) return null;

    const skeleton = mapRowToSkeleton({
      ...row,
      first_ts: toIso(row.first_ts) ?? null,
      last_ts: toIso(row.last_ts) ?? null,
      ingested_at: toIso(row.ingested_at),
      first_user_message: firstUserMessage,
    });
    // The measured count of actions in THIS body replaces the write-time
    // metadata count, which is 0 for every row written before ms#1396.
    return { ...skeleton, sequence, metadata: { ...skeleton.metadata, actionCount: actionsUnfolded } };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    getLogger().warn('[conversation-pg] view read failed — keeping the local path', { taskId, error: message });
    return null;
  }
}
