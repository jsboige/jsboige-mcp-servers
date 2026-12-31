/**
 * PgUnifiedStoreReader — Concrete Postgres reader for the unified store (2-step search)
 *
 * @module services/unified-store/PgUnifiedStoreReader
 * @issue #2426 Phase C (Epic #2191 unified store)
 *
 * 2-step read path (ADR 010 v2.0 Scenario B):
 *   1. Qdrant ANN over content embeddings -> top-K task_id + score
 *   2. JOIN Postgres conversations + messages for the filter set
 *
 * This restores roosync_search #636 filters (has_errors, tool_name, role, etc.)
 * via the GIN idx_msg_toolcalls + plain BTREE on conversations.
 *
 * Connection string: UNIFIED_STORE_PG_URL (same as writer)
 */

import pg from 'pg';
import type {
  ArchivedDashboardBatch,
  UnifiedStoreSearchFilters,
  UnifiedStoreSearchHit,
  ConversationRow,
  MessageRow,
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
import type {
  DashboardListFact,
  DashboardMachineLastSeenRow,
  IUnifiedStoreReader,
  MailboxQueryTiming,
  UnifiedStoreReaderConfig,
  RooSyncMailboxReadOptions,
  RooSyncMailboxPageOptions,
  ConversationListFilters,
  ConversationListRow,
} from './UnifiedStoreReader.js';
import {
  mailboxColumnsSql,
  mailboxEffectiveReadSql,
  mailboxEffectiveUnreadSql,
  mailboxRecipientVisibleSql,
  type MailboxSqlPlaceholders,
} from './roosync-mailbox-predicates.js';
import { canonicalMachineId, normalizeWorkspaceId, parseMachineWorkspace } from '../../utils/message-helpers.js';
import { pgApplicationName } from './pg-application-name.js';
import { guardCheckedOutClients } from './pg-loan-error-guard.js';

/**
 * Normalise a `pg` timestamp to ISO 8601 (strings in, strings out).
 *
 * #3544 — the campaign record is round-tripped as JSONB inside `payload`, and
 * the organ's record carries ISO strings. A `Date` leaking out of the typed
 * columns would make a PG read shape-different from a GDrive read, so every
 * timestamp is normalised here, once.
 */
function toIsoString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString();
}

/**
 * #5896 — a `timestamptz` comes back from the driver as a `Date`, but the
 * typed rows declare an ISO 8601 `string` (`MessageRow.ts`, `ConversationRow`).
 * A `Date` becomes its ISO string; a string is left ALONE — it may carry the
 * microseconds a `Date` cannot hold, and the value must not lose precision on
 * the way out (nor be used as an equality key: the driver has already cut
 * what a `Date` holds).
 *
 * The reader is the boundary where that normalisation belongs: a consumer that
 * treats `ts` as a string (`startsWith`, a comparison against an ISO literal)
 * threw a `TypeError`, and `JSON.stringify` hid it — a `Date` serializes as
 * its ISO string, so the JSON/MCP surfaces looked fine and only the in-process
 * consumers saw it.
 *
 * NOT `toIsoString` (#3544): that one re-parses a string through `Date`, which
 * cuts the microseconds the column can carry. Here a string is already the
 * declared type — it is passed through untouched.
 */
function isoTimestamp(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

/**
 * #5002 — the PostgreSQL (ARE, matched with `~*`) pattern of a body that
 * OPENS with one of `tokens` written `[TOKEN]`: optional whitespace and
 * `[msg:/reply-to:/ack:/tags:]` meta lines first, then the token. Anchored, so
 * a token quoted in prose never matches. Tokens are escaped: a free-form tag
 * cannot turn into a pattern. No token → a pattern that matches nothing.
 */
export function leadingTokenPattern(tokens: string[]): string {
  const escaped = tokens
    .map(t => String(t).trim())
    .filter(Boolean)
    .map(t => t.replace(/[\\^$.|?*+()[\]{}]/g, '\\$&'));
  if (escaped.length === 0) return 'a^';
  return `^(\\s*\\[(msg|reply-to|ack|tags):[^]]*\\])*\\s*\\[(${escaped.join('|')})\\]`;
}

/**
 * #5382 — the pattern above with the asked tokens replaced by `[^]]+`: it
 * captures WHATEVER token opens the body. It is the expression of the
 * `idx_roosync_dash_msgs_leading_token` index (migration 014, which carries
 * the same literal — `roosync-dashboard-census.test.ts` pins both), so the
 * asked tags stay a bind parameter and one index serves every census.
 */
export const LEADING_TOKEN_CAPTURE = String.raw`^(\s*\[(msg|reply-to|ack|tags):[^]]*\])*\s*\[([^\]]+)\]`;

/**
 * #5382 — the two index names of migration 014. The reader emits the
 * index-served predicate only when PG reports both of them VALID: without the
 * indexes that predicate reads the same rows but costs more than the former
 * one (measured 15/12 on a 32 712-row key, indexes dropped and the function
 * still present: 173-210 ms against 100-149 ms for the predicate of before).
 * So a store without the indexes keeps the predicate of before, word for word.
 */
const TAGS_LOWER_INDEX = 'idx_roosync_dash_msgs_tags_lower';
const LEADING_TOKEN_INDEX = 'idx_roosync_dash_msgs_leading_token';

/** A negative answer is asked again after this delay; a positive one stands. */
const CENSUS_INDEX_PROBE_TTL_MS = 10 * 60 * 1000;

/**
 * #5960 — a probe that FAILS is asked again at the next call after this delay.
 * The failure is not a negative answer: the store was not heard. Until 31/12 it
 * was kept like one, so one failed probe kept the host ten minutes on the
 * predicate of before — every body of the key. That is the suspected cause of
 * the three lost windows of 29/12; the trace of that day could not tell, which
 * is what `CensusTrace` is for.
 */
const CENSUS_INDEX_PROBE_RETRY_MS = 30 * 1000;

/**
 * #5960 — what an index probe got. `yes` stands for the reader's life; `no` is
 * the store's answer (absent, or not VALID), asked again after
 * CENSUS_INDEX_PROBE_TTL_MS; `failed` is no answer at all (the question itself
 * broke: dead connection, deadline, no pool), asked again at the next call
 * after CENSUS_INDEX_PROBE_RETRY_MS.
 */
type IndexProbeAnswer = 'yes' | 'no' | 'failed';

/**
 * The memory of one index probe: its last answer, and when it was asked.
 * `asked` counts the questions still out: a caller that gave up on one (its
 * window closed first) leaves no other trace of the failure.
 */
interface IndexProbeState {
  answer: IndexProbeAnswer | null;
  at: number | null;
  asked: number;
}

/** #5960 — the three steps a census read goes through, one after the other on its single connection. */
export type CensusStep = 'connection' | 'probe' | 'statement';

/** #5960 — the predicate the census statement was sent on: the indexes of migration 014, or the one of before. */
export type CensusPredicate = 'index' | 'before';

/**
 * #5960 — where a census read is. The reader writes it as the read advances;
 * the caller that gives up on the read reads it back. One object per read, never
 * a field of the reader: two censuses can run on the same reader.
 */
export interface CensusTrace {
  step: CensusStep;
  /** `null` until the statement is sent. */
  predicate: CensusPredicate | null;
}

/**
 * #5969 — the pinned tag predicate, in its two spellings. With the tags GIN
 * index of migration 014 VALID the predicate is written on the indexed
 * expression (`@> '{pinned}'::text[]` is the operator leg the GIN index
 * serves); the predicate of before is the exact-case JSONB containment that
 * needs nothing from the migration.
 */
const PINNED_TAG_INDEXED = `roosync_dashboard_tags_lower(tags) @> '{pinned}'::text[]`;
const PINNED_TAG_BEFORE = `tags @> '["PINNED"]'::jsonb`;

/** The head of a `[msg:/reply-to:/ack:/tags:]` meta line. */
const META_LINE_HEAD = /^(msg|reply-to|ack|tags):/i;

/**
 * #5382 — can the leading-token index stand in for `content ~* $2`? The
 * capture is the same regex up to group 3, where `[^]]+` replaces the asked
 * tokens; the two read the same token on every row the pattern accepts, and
 * a later path can only hand the capture a META LINE HEAD as token. So a
 * token that could itself be that head, a token carrying `]` (the capture
 * stops at the first one), or a blank one keeps the regex leg verbatim. So
 * does one edged with whitespace: the pattern folds it (`trim`), `$1` keeps
 * it as written.
 */
function tokensServableByCapture(lowered: string[]): boolean {
  return lowered.length > 0 && lowered.every(
    t => t.trim() !== '' && t === t.trim() && !t.includes(']') && !META_LINE_HEAD.test(t),
  );
}

/**
 * #5002/#5042 — the census WHERE clause, shared by the full and the aggregate
 * census so both select exactly the same rows. `$1` = the folded tags; the
 * leading-token pattern is the next parameter whenever the statement reads it
 * (the regex leg, or the aggregate read's SELECT list); the optional bounds
 * follow, as plain predicates, never `OR $n IS NULL`.
 *
 * #5382 — `indexed` selects between two predicates that read the same rows:
 *   * `false` (migration 014 not applied): the original one, unchanged (SQL
 *     and parameters);
 *   * `true`: each leg written on the expression of its index — the lowercased
 *     tags (`&&` is the same test as `lower(t.tag) = ANY($1)`), and the
 *     captured token compared folded to the same `$1`.
 *
 * A parameter nothing reads is not sent: PostgreSQL cannot type a bind
 * parameter that appears nowhere in the statement (`could not determine data
 * type of parameter $2`, measured 14/12 on the e2e). When the capture serves
 * the body leg, the full census therefore drops the pattern and the aggregate
 * keeps it — `readsPattern` says which.
 */
function tagCensusWhere(
  tags: string[],
  sinceIso: string | null,
  key: string | null,
  indexed: boolean,
  readsPattern: boolean,
): { where: string; params: unknown[] } {
  const lowered = tags.map(t => String(t).toLowerCase());
  const tagsLeg = indexed
    ? 'roosync_dashboard_tags_lower(tags) && $1::text[]'
    : `EXISTS (SELECT 1 FROM jsonb_array_elements_text(tags) AS t(tag)
                WHERE lower(t.tag) = ANY($1::text[]))`;
  const params: unknown[] = [lowered];
  let bodyLeg: string;
  if (indexed && tokensServableByCapture(lowered)) {
    bodyLeg = `lower((regexp_match(content, '${LEADING_TOKEN_CAPTURE}', 'i'))[3]) = ANY($1::text[])`;
    if (readsPattern) params.push(leadingTokenPattern(lowered));
  } else {
    params.push(leadingTokenPattern(lowered));
    bodyLeg = `content ~* $${params.length}::text`;
  }
  const clauses = [
    'archived_at IS NOT NULL',
    `(${tagsLeg}
        OR ${bodyLeg})`,
  ];
  if (sinceIso !== null) {
    params.push(sinceIso);
    clauses.push(`created_at >= $${params.length}::timestamptz`);
  }
  if (key !== null) {
    params.push(key);
    clauses.push(`dashboard_key = $${params.length}::text`);
  }
  return { where: clauses.join(' AND '), params };
}

export class PgUnifiedStoreReader implements IUnifiedStoreReader {
  private pool: pg.Pool | null = null;
  private readonly config: UnifiedStoreReaderConfig;
  private initialized = false;
  /** #5382 — the last answer of the census index probe, and when it was asked. */
  private readonly tagCensusProbe: IndexProbeState = { answer: null, at: null, asked: 0 };
  /** #5969 — the last answer of the pinned tag index probe, and when it was asked. */
  private readonly tagsLowerProbe: IndexProbeState = { answer: null, at: null, asked: 0 };
  /** Clients the pool opened and no read has taken yet: the first taker did not reuse a connection. */
  private readonly unusedClients = new WeakSet<pg.PoolClient>();
  private lastMailboxQueryTiming: MailboxQueryTiming | null = null;

  constructor(config: UnifiedStoreReaderConfig) {
    this.config = config;
  }

  // ─── Lifecycle ─────────────────────────────────────────────────

  /**
   * #4731 lever 4 — the pool options live in ONE place: the first pool and
   * every replacement `recyclePool()` builds come from this same call, so a
   * recycled pool has the same limits, timeouts and error guard.
   */
  private createPool(): pg.Pool {
    const pool = new pg.Pool({
      connectionString: this.config.connectionString,
      max: this.config.poolMax ?? 5,
      // #4131 B15: 5 s statement timeout fired 189× on 22/10 under mailbox
      // load — default headroom 15 s (same as ai-01's stopgap); still bounded.
      statement_timeout: this.config.statementTimeoutMs ?? 15000,
      // #2191 deep-queue: without this, a dropped-SYN host hangs pool.connect()
      // until the OS TCP timeout — the GDrive fallback catch never fires.
      connectionTimeoutMillis: this.config.connectionTimeoutMillis ?? 15000,
      // #4731: pg default 0 keeps idle clients forever — overnight-idle sockets
      // get dropped mid-path and handed back out dead. Recycle proactively; the
      // replacement connect is bounded by connectionTimeoutMillis above.
      idleTimeoutMillis: this.config.idleTimeoutMillis ?? 30000,
      // #5330: tell the server who opens these connections —
      // `roo-state-manager:reader:<seat>[:<vintage>]` — so its error log can
      // name the seat of a refused statement (the writer's pool does the same).
      application_name: pgApplicationName('reader'),
    });

    // Idle-client errors are emitted on the POOL with no awaited query to
    // reject — unhandled, they crash the process (see the writer's identical
    // handler for the #3292 incident note). In-flight reads reject normally.
    pool.on('error', err => {
      console.warn('[PgUnifiedStoreReader] Idle pool client error — pool stays usable', err?.message ?? err);
    });
    pool.on('connect', client => this.unusedClients.add(client));
    // #5611: the checked-out half of the same protection. Placed HERE, in
    // createPool(), so a pool rebuilt by recyclePool() gets it too — covering
    // init()'s verification connect, ping() and timedMailboxQuery(), which
    // left the protected pool.query() path with ms#2219.
    guardCheckedOutClients(pool, 'PgUnifiedStoreReader');
    return pool;
  }

  async init(): Promise<void> {
    if (this.initialized && this.pool) return;

    this.pool = this.createPool();

    // Verify connectivity
    const client = await this.pool.connect();
    try {
      await client.query('SELECT 1');
    } finally {
      client.release();
    }

    this.initialized = true;
    console.error('[PgUnifiedStoreReader] Pool initialized and connected');
  }

  /**
   * #4731 lever 4 — replace the pool after a PG host cut.
   *
   * A pool that outlived a restart holds idle clients that are dead until
   * proven otherwise, and pg-pool hands them back out ONE per read: each would
   * cost a failed read and a breaker trip. The swap drops them all at once.
   * It is synchronous and never leaves the reader pool-less: `this.pool` goes
   * straight from the old pool to the new one, reads in flight finish on the
   * connection they hold, the old pool drains behind (a dead socket can hold
   * that drain open until its TCP timeout — it is not awaited, and it holds
   * no client).
   *
   * @returns false when there was no pool yet (nothing to recycle).
   */
  recyclePool(): boolean {
    const previous = this.pool;
    if (!previous) return false;
    this.pool = this.createPool();
    this.initialized = true; // the next read connects lazily, no `SELECT 1` gate
    void previous.end().catch((error: unknown) => {
      console.warn(
        '[PgUnifiedStoreReader] Previous pool did not drain cleanly — it is left behind, the recycled pool serves',
        error instanceof Error ? error.message : String(error)
      );
    });
    return true;
  }

  async close(): Promise<void> {
    if (this.pool) {
      await this.pool.end();
      this.pool = null;
      this.initialized = false;
      console.error('[PgUnifiedStoreReader] Pool drained');
    }
  }

  async ping(): Promise<boolean> {
    if (!this.pool) return false;
    try {
      const client = await this.pool.connect();
      try {
        await client.query('SELECT 1');
      } finally {
        client.release();
      }
      return true;
    } catch {
      return false;
    }
  }

  /**
   * #4131 (migrations/012) — read one key of `roosync_store_meta`.
   *
   * Carries the backfill completeness markers. Throws when the table does
   * not exist yet (the migration was never applied on this store) or the
   * store is unreachable — the caller treats both as "no proof of
   * completeness" and keeps the GDrive path.
   */
  async getStoreMeta(key: string): Promise<string | null> {
    if (!this.pool) await this.init();
    if (!this.pool) throw new Error('Pool not initialized');
    const result = await this.pool.query(
      'SELECT value FROM roosync_store_meta WHERE key = $1',
      [key]
    );
    if (result.rows.length === 0) return null;
    const value = result.rows[0].value;
    return typeof value === 'string' ? value : String(value ?? '');
  }

  // ─── RooSync harmonization campaigns (#3544, migrations/013) ─────

  async getHarmonizationCampaign(campaignId: string): Promise<{
    campaign: HarmonizationCampaignRow;
    confirmations: HarmonizationConfirmationRow[];
  } | null> {
    if (!this.pool) await this.init();
    if (!this.pool) throw new Error('Pool not initialized');

    const campaignResult = await this.pool.query(
      'SELECT * FROM harmonization_campaigns WHERE campaign_id = $1',
      [campaignId],
    );
    if (campaignResult.rows.length === 0) return null;

    const confirmations = await this.pool.query(
      `SELECT id, campaign_id, machine_id, workspace, confirmed_at,
              canon_hash, observed_hash, source, event_id
       FROM harmonization_confirmations
       WHERE campaign_id = $1
       ORDER BY confirmed_at ASC, id ASC`,
      [campaignId],
    );

    return {
      campaign: this.mapHarmonizationCampaignRow(campaignResult.rows[0]),
      confirmations: confirmations.rows.map(r => this.mapHarmonizationConfirmationRow(r)),
    };
  }

  async listHarmonizationCampaigns(includeClosed: boolean): Promise<HarmonizationCampaignRow[]> {
    if (!this.pool) await this.init();
    if (!this.pool) throw new Error('Pool not initialized');

    const result = await this.pool.query(
      includeClosed
        ? `SELECT * FROM harmonization_campaigns ORDER BY created_at DESC`
        : `SELECT * FROM harmonization_campaigns
           WHERE status = 'active'
           ORDER BY created_at DESC`,
    );
    return result.rows.map(r => this.mapHarmonizationCampaignRow(r));
  }

  /**
   * Map a `harmonization_campaigns` row.
   *
   * JSONB columns come back already parsed from `pg`, EXCEPT timestamps, which
   * arrive as `Date` — normalised to ISO 8601 because the campaign record the
   * organ round-trips carries strings, and a `Date` leaking into it would
   * change the shape between a GDrive read and a PG read.
   */
  private mapHarmonizationCampaignRow(raw: any): HarmonizationCampaignRow {
    return {
      campaign_id: String(raw.campaign_id),
      target_file: String(raw.target_file),
      canon_version: String(raw.canon_version),
      canon_hash: String(raw.canon_hash),
      canon_mode: String(raw.canon_mode),
      status: raw.status === 'closed' ? 'closed' : 'active',
      rev: Number(raw.rev ?? 0),
      created_by: String(raw.created_by ?? ''),
      created_at: toIsoString(raw.created_at) ?? '',
      updated_at: toIsoString(raw.updated_at) ?? undefined,
      closed_at: toIsoString(raw.closed_at),
      close_reason: raw.close_reason ?? null,
      fleet: Array.isArray(raw.fleet) ? raw.fleet.map(String) : [],
      exceptions: (raw.exceptions && typeof raw.exceptions === 'object') ? raw.exceptions : {},
      payload: (raw.payload && typeof raw.payload === 'object') ? raw.payload : {},
    };
  }

  private mapHarmonizationConfirmationRow(raw: any): HarmonizationConfirmationRow {
    return {
      id: raw.id === undefined ? undefined : Number(raw.id),
      campaign_id: String(raw.campaign_id),
      machine_id: String(raw.machine_id),
      workspace: raw.workspace ?? null,
      confirmed_at: toIsoString(raw.confirmed_at) ?? '',
      canon_hash: String(raw.canon_hash),
      observed_hash: String(raw.observed_hash ?? ''),
      source: 'live-read',
      event_id: String(raw.event_id),
    };
  }

  isNull(): boolean { return false; }

  // ─── RooSync channel reads (#3151 Phase B) ─────────────────────

  takeLastMailboxQueryTiming(): MailboxQueryTiming | null {
    const timing = this.lastMailboxQueryTiming;
    this.lastMailboxQueryTiming = null;
    return timing;
  }

  /**
   * One mailbox query, timed in its two halves. Same sequence as `pool.query`
   * — connect, query, release, the client dropped on a failed query — with the
   * timing and the pool state kept for `takeLastMailboxQueryTiming`.
   */
  private async timedMailboxQuery(pool: pg.Pool, text: string, values: unknown[]): Promise<pg.QueryResult> {
    const connectStartedAt = performance.now();
    let client: pg.PoolClient;
    try {
      client = await pool.connect();
    } catch (error) {
      this.lastMailboxQueryTiming = {
        connectMs: Math.round(performance.now() - connectStartedAt),
        queryMs: 0,
        reused: false,
        totalCount: pool.totalCount,
        idleCount: pool.idleCount,
        waitingCount: pool.waitingCount,
        failed: true,
      };
      throw error;
    }
    const timing: MailboxQueryTiming = {
      connectMs: Math.round(performance.now() - connectStartedAt),
      queryMs: 0,
      reused: !this.unusedClients.has(client),
      totalCount: pool.totalCount,
      idleCount: pool.idleCount,
      waitingCount: pool.waitingCount,
      failed: false,
    };
    this.unusedClients.delete(client);
    const queryStartedAt = performance.now();
    try {
      const result = await client.query(text, values);
      timing.queryMs = Math.round(performance.now() - queryStartedAt);
      this.lastMailboxQueryTiming = timing;
      client.release();
      return result;
    } catch (error) {
      timing.queryMs = Math.round(performance.now() - queryStartedAt);
      timing.failed = true;
      this.lastMailboxQueryTiming = timing;
      client.release(error instanceof Error ? error : true);
      throw error;
    }
  }

  async getRooSyncMailbox(machineId: string, opts?: RooSyncMailboxReadOptions): Promise<RooSyncMessageRow[]> {
    if (!this.pool) await this.init();
    if (!this.pool) throw new Error('Pool not initialized');
    const pool = this.pool;

    // #4131 B15 — array-shaped recipient clause + explicit columns so the
    // partial index idx_roosync_messages_mailbox_live (to_machine,
    // created_at DESC, WHERE the live-set predicate, migrations/011) serves
    // the read. The OR form fetched the machine's full history including
    // archived/destroyed rows: 5 139 dead rows per read for 486 live ones,
    // 4 212 vs 575 shared buffers (EXPLAIN ANALYZE, 23/10). `body` is the
    // one unbounded column — `bodyChars` bounds it (RooSyncMailboxReadOptions).
    const bodyChars = opts?.bodyChars;
    const bodyExpr = bodyChars === undefined
      ? 'body'
      : bodyChars > 0 ? 'LEFT(body, $2) AS body' : "'' AS body";
    const params: Array<string | number | string[]> = [[machineId, 'all', 'All']];
    if (bodyChars !== undefined && bodyChars > 0) params.push(bodyChars);

    const result = await this.timedMailboxQuery(
      pool,
      `SELECT ${mailboxColumnsSql(bodyExpr)}
       FROM roosync_messages
       WHERE status <> 'archived'
         AND destroyed_at IS NULL
         AND to_machine = ANY($1::text[])
       ORDER BY created_at DESC`,
      params,
    );

    return result.rows.map(row => this.mapRooSyncMessageRow(row));
  }

  /**
   * #4731 lever 3 (a) — inbox counts as ONE aggregate, no row transfer.
   *
   * `countChannelInboxFromPg` counts a row as UNREAD when
   * `perReaderStatus(...) ?? row.status` is 'unread', and files everything
   * else under read. The aggregate mirrors that verdict branch by branch —
   * and mirrors it on the UNREAD side: a live row whose status is neither
   * 'read' nor 'unread' counts as READ there. The column is TEXT without a
   * CHECK (migrations/002), so the type union is not what keeps that row out;
   * counting "not read" as unread would file it the other way.
   *
   *   - broadcast ('all'/'All'): read_by holds the machine => read; a
   *     non-empty read_by without it => unread; NULL OR EMPTY read_by =>
   *     legacy global status (#629);
   *   - machine-wide (to_workspace NULL/''), workspace reader: this
   *     workspace in read_by_workspace => read; another workspace tracked =>
   *     unread (#3960); nothing tracked and status 'read' => legacy global;
   *     anything else => unread;
   *   - machine-wide, workspace-less reader: global status (perReaderStatus
   *     returns null — it cannot discriminate);
   *   - targeted row: global status (perReaderStatus returns null).
   *
   * "Empty = legacy" is not a detail: `mapRowToMessage` only sets `read_by` /
   * `read_by_workspace` when the array is non-empty, so the JS verdict path
   * sees `undefined` for `'[]'`. A broadcast read under the global status
   * before #629 per-machine tracking lands in exactly that shape.
   *
   * read_by/read_by_workspace are JSONB NOT NULL DEFAULT '[]' (migrations
   * 005/010), so `jsonb_typeof(...) = 'null'` covers a JSON null and the
   * length guards cover "nothing tracked". Each branch is a CASE, so
   * `jsonb_array_elements_text` never runs on a scalar (PostgreSQL does not
   * define the evaluation order of AND/OR for expressions that can raise).
   * The candidate clause is the mailbox read's (index parity, D5). The
   * recipient predicate is `matchesRecipient`: a row addressed to another
   * workspace is excluded; a machine-wide row, and a broadcast WITHOUT a
   * workspace half, are visible to every workspace. A broadcast carrying a
   * workspace half ("all:<ws>") is rejected there (parseMachineWorkspace
   * ("all:<ws>").machineId !== the local machine), so it is excluded here too.
   *
   * Precondition — a BARE machine id: `countChannelInboxFromPg` keeps a
   * composite id and the broadcast word on the row-counting path.
   */
  async countRooSyncMailbox(
    machineId: string,
    workspaceId?: string,
    opts?: { withPriority?: boolean }
  ): Promise<{ total: number; unread: number; read: number; urgent?: number; high?: number }> {
    if (!this.pool) await this.init();
    if (!this.pool) throw new Error('Pool not initialized');
    const pool = this.pool;

    const params: Array<string | string[]> = [[machineId, 'all', 'All']];
    // $1 = [machineId, 'all', 'All'] (the mailbox candidate clause, index
    // parity); $2 = the reader workspace label as given, $3 = its
    // normalizeWorkspaceId form (basename + lowercase), $4 = the canonical
    // machine id (canonicalMachineId). $2/$3 are NULL for a workspace-less
    // reader.
    // An empty label is "no workspace" for matchesRecipient / perReaderStatus
    // (both test the raw truthiness), so it binds as NULL here as well.
    const readerWorkspace = workspaceId ? workspaceId : null;
    const normalizedWorkspace = workspaceId ? normalizeWorkspaceId(workspaceId) : null;
    const canonicalMachine = canonicalMachineId(parseMachineWorkspace(machineId).machineId);
    params.push(
      readerWorkspace as unknown as string,
      normalizedWorkspace as unknown as string,
      canonicalMachine,
    );

    // The predicates live in roosync-mailbox-predicates.ts — SHARED with the
    // paged read (lever 3 (b)), which must select EXACTLY the rows this
    // aggregate counts: a count that disagrees with the list it counts is
    // worse than no count at all. The three branches (broadcast / machine-wide
    // / targeted), their `perReaderStatus` counterparts and the recipient
    // predicate are documented there.
    const effectiveUnread = mailboxEffectiveUnreadSql();
    const recipientVisible = mailboxRecipientVisibleSql();

    // #5431 volet 2 (a) — the UNREAD-scoped URGENT/HIGH breakdown, in ONE
    // aggregate row. The notification footer needs those two numbers every
    // minute; it used to read 1,000 rows per tick to count them, and above
    // 1,000 unread the counts it derived were a LOWER bound, not the truth.
    //
    // The verdict is written ONCE, in a MATERIALIZED CTE. A CTE referenced
    // once is merged into the parent query by default (PostgreSQL >= 12), and
    // a merged expression is evaluated once per reference — five here.
    // MATERIALIZED forces the separate calculation: one evaluation of the
    // verdict per candidate row. (Documented behaviour, not a measurement:
    // read the plan with EXPLAIN on a seat that carries the traffic.)
    //
    // The candidate clause, the recipient predicate and the verdict are the
    // SAME text as the legacy count below — the numbers must agree with the
    // list the same reader gets, or the footer contradicts the inbox.
    if (opts?.withPriority) {
      const priorityResult = await this.timedMailboxQuery(
        pool,
        `WITH mailbox AS MATERIALIZED (
           SELECT priority, (${effectiveUnread}) AS unread
           FROM roosync_messages
           WHERE status <> 'archived'
             AND destroyed_at IS NULL
             AND to_machine = ANY($1::text[])
             AND ${recipientVisible}
         )
         SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE unread)::int AS unread,
                COUNT(*) FILTER (WHERE NOT unread)::int AS read,
                COUNT(*) FILTER (WHERE unread AND priority = 'URGENT')::int AS urgent,
                COUNT(*) FILTER (WHERE unread AND priority = 'HIGH')::int AS high
         FROM mailbox`,
        params,
      );

      const priorityRow = priorityResult.rows[0] ?? { total: 0, unread: 0, read: 0, urgent: 0, high: 0 };
      return {
        total: Number(priorityRow.total) || 0,
        unread: Number(priorityRow.unread) || 0,
        read: Number(priorityRow.read) || 0,
        urgent: Number(priorityRow.urgent) || 0,
        high: Number(priorityRow.high) || 0,
      };
    }

    const result = await this.timedMailboxQuery(
      pool,
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE ${effectiveUnread})::int AS unread,
              COUNT(*) FILTER (WHERE NOT (${effectiveUnread}))::int AS read
       FROM roosync_messages
       WHERE status <> 'archived'
         AND destroyed_at IS NULL
         AND to_machine = ANY($1::text[])
         AND ${recipientVisible}`,
      params,
    );

    const row = result.rows[0] ?? { total: 0, unread: 0, read: 0 };
    return {
      total: Number(row.total) || 0,
      unread: Number(row.unread) || 0,
      read: Number(row.read) || 0,
    };
  }

  /**
   * #4731 lever 3 (b) — ONE page of the inbox, the window applied in SQL.
   *
   * `readInbox` fetched the recipient's whole live mailbox and sliced the page
   * in JS: a caller asking for ONE window (`page`/`per_page`, or a `limit`)
   * still had the whole mailbox cross the wire. This selects the same rows
   * `countRooSyncMailbox` counts — same candidate clause, same recipient
   * predicate, same `perReaderStatus` branches (shared in
   * roosync-mailbox-predicates.ts) — and applies LIMIT/OFFSET server-side.
   *
   * `ORDER BY created_at DESC, id DESC`: the mailbox read orders by created_at
   * alone, which is enough when the whole set comes back; an OFFSET page needs
   * a TOTAL order, or two rows sharing a timestamp may repeat on one page and
   * vanish from the next.
   *
   * `status: 'read'` binds `mailboxEffectiveReadSql()`, NOT the complement of
   * the unread verdict: a live row whose status is neither 'read' nor
   * 'unread' is filed under read by the count, and EXCLUDED from both pages
   * by the list (the JS filter compares the EFFECTIVE status with the asked
   * one). A page is a slice of the list, not of the count.
   *
   * Precondition — a BARE machine id, exactly as for the count.
   */
  async getRooSyncMailboxPage(
    machineId: string,
    opts: RooSyncMailboxPageOptions
  ): Promise<RooSyncMessageRow[]> {
    if (!this.pool) await this.init();
    if (!this.pool) throw new Error('Pool not initialized');
    const pool = this.pool;

    const limit = opts.limit;
    const offset = opts.offset;
    if (!Number.isInteger(limit) || limit < 0) {
      throw new RangeError(`getRooSyncMailboxPage: invalid limit ${limit}`);
    }
    if (!Number.isInteger(offset) || offset < 0) {
      throw new RangeError(`getRooSyncMailboxPage: invalid offset ${offset}`);
    }

    // PostgreSQL numbers the placeholders by position and infers each one's
    // type from where it is REFERENCED. A value that is bound but never
    // referenced has no inferable type: the server then refuses the WHOLE
    // query ("could not determine data type of parameter $4", measured live
    // on 04/12 for the canonical machine under status 'all'). The SQL and its
    // parameters are therefore built TOGETHER, in ONE pass: each value is
    // bound at the moment the fragment that uses it is written, and the
    // numbering is contiguous by construction.
    const params: Array<string | number | string[] | null> = [];
    const bind = (value: string | number | string[] | null): string => {
      params.push(value);
      return `$${params.length}`;
    };

    // $1 = the candidate array (mailbox index). $2/$3 = the reader workspace
    // (raw / normalized) — an empty label is "no workspace" for
    // matchesRecipient / perReaderStatus (both test the raw truthiness), so it
    // binds as NULL here as well.
    const candidates = bind([machineId, 'all', 'All']);
    const ph: MailboxSqlPlaceholders = {
      readerWorkspace: bind(opts.workspaceId ? opts.workspaceId : null),
      normalizedWorkspace: bind(opts.workspaceId ? normalizeWorkspaceId(opts.workspaceId) : null),
    };
    // The canonical machine is needed ONLY by the verdict predicates. Binding
    // it unconditionally would leave an unreferenced placeholder — and a hole
    // in the numbering — when no verdict is asked for (status 'all').
    if (opts.status === 'unread' || opts.status === 'read') {
      ph.canonicalMachine = bind(canonicalMachineId(parseMachineWorkspace(machineId).machineId));
    }

    const statusPredicate = opts.status === 'unread'
      ? `\n         AND ${mailboxEffectiveUnreadSql(ph)}`
      : opts.status === 'read'
        ? `\n         AND ${mailboxEffectiveReadSql(ph)}`
        : '';

    // The body bound, when there is one, is bound BEFORE the window so that
    // the placeholders stay in the order they are written.
    const bodyChars = opts.bodyChars;
    const bodyExpr = bodyChars === undefined
      ? 'body'
      : bodyChars > 0 ? `LEFT(body, ${bind(bodyChars)}) AS body` : "'' AS body";

    const limitPh = bind(limit);
    const offsetPh = bind(offset);

    const result = await this.timedMailboxQuery(
      pool,
      `SELECT ${mailboxColumnsSql(bodyExpr)}
       FROM roosync_messages
       WHERE status <> 'archived'
         AND destroyed_at IS NULL
         AND to_machine = ANY(${candidates}::text[])
         AND ${mailboxRecipientVisibleSql(ph)}${statusPredicate}
       ORDER BY created_at DESC, id DESC
       LIMIT ${limitPh} OFFSET ${offsetPh}`,
      params,
    );

    return result.rows.map(row => this.mapRooSyncMessageRow(row));
  }

  async getRooSyncMessageById(id: string): Promise<RooSyncMessageRow | null> {
    if (!this.pool) await this.init();
    if (!this.pool) throw new Error('Pool not initialized');

    const result = await this.pool.query(
      'SELECT * FROM roosync_messages WHERE id = $1',
      [id],
    );

    if (result.rows.length === 0) return null;
    return this.mapRooSyncMessageRow(result.rows[0]);
  }

  async getRooSyncChannelMessages(opts?: RooSyncMailboxReadOptions): Promise<RooSyncMessageRow[]> {
    if (!this.pool) await this.init();
    if (!this.pool) throw new Error('Pool not initialized');

    // Same live set as getRooSyncMailbox minus the recipient clause — the
    // global scans (#4302) are recipient-blind by design. Explicit columns
    // (#4131 B15); the partial index idx_roosync_messages_channel_live
    // (created_at DESC, migrations/011) serves the ordered scan.
    // #4731 — `bodyChars` bounds the one unbounded column exactly as the
    // mailbox read does. Neither consumer reads `body` (cleanup decides on
    // options.expires_at/auto_destruct, reminders on options + subject), so
    // the sweeps pass `{ bodyChars: 0 }` and the payload stays server-side
    // (8.66 MB of 10.90 MB per scan measured on po-204, 23/11).
    const bodyChars = opts?.bodyChars;
    const bodyExpr = bodyChars === undefined
      ? 'body'
      : bodyChars > 0 ? 'LEFT(body, $1) AS body' : "'' AS body";
    const params: number[] = [];
    if (bodyChars !== undefined && bodyChars > 0) params.push(bodyChars);
    // #4731 lever 6 — row filter, asked for by the two sweeps only. The
    // consumers decide on `options` alone (cleanupExpiredIn:
    // expires_at + auto_destruct; expiryReminderMinutesLeft: the same plus
    // destruct_after), so a live row without any of these keys is fetched
    // for nothing. `options` is JSONB NOT NULL DEFAULT '{}' (migrations/005).
    // #6040 B — the destroy sweep also reads the ARCHIVED rows: a read message
    // is archived at 7 days (`autoArchiveOld`, run just before this sweep on
    // an inbox read), and a message archived before its deadline — by that
    // pass or by hand — was kept forever. No condition on `status`; the sweep
    // decides on `options.expires_at` alone. The reminder sweep keeps the
    // live set: an archived message sends no reminder. This set cannot be
    // served by the partial index idx_roosync_messages_channel_live, whose
    // predicate carries `status <> 'archived'` (migrations/011): 82 ms
    // against 26 ms for the live set, measured on the 114,254-row store by
    // the review of ms#2581 (myia-ai-01, 31/12). The sweep runs on an inbox
    // read at most every 5 minutes (`read.ts`), or on demand (`manage`).
    const liveSetFilter = opts?.autoDestructOnly === true
      ? (opts?.includeArchived === true
        ? `destroyed_at IS NULL
         AND options ? 'expires_at'`
        : `status <> 'archived'
         AND destroyed_at IS NULL
         AND (options ? 'expires_at' OR options ? 'auto_destruct' OR options ? 'destruct_after')`)
      : `status <> 'archived'
         AND destroyed_at IS NULL`;

    const result = await this.pool.query(
      `SELECT id, thread_id, from_machine, from_workspace, to_machine, to_workspace,
              subject, ${bodyExpr}, priority, status, tags, attachment_refs, created_at,
              reply_to, read_by, read_by_workspace, options, destroyed_at, destroyed_reason,
              reminder_sent_at
       FROM roosync_messages
       WHERE ${liveSetFilter}
       ORDER BY created_at DESC`,
      params,
    );

    return result.rows.map(row => this.mapRooSyncMessageRow(row));
  }

  // ─── RooSync attachment reads (#3151 §7.5.2) ─────────────────────

  async getRooSyncAttachmentById(id: string): Promise<(RooSyncAttachmentMetadataRow & { payload: Buffer }) | null> {
    if (!this.pool) await this.init();
    if (!this.pool) throw new Error('Pool not initialized');

    const result = await this.pool.query(
      'SELECT * FROM roosync_attachments WHERE id = $1',
      [id],
    );

    if (result.rows.length === 0) return null;
    return this.mapRooSyncAttachmentRow(result.rows[0], true) as RooSyncAttachmentMetadataRow & { payload: Buffer };
  }

  async listRooSyncAttachmentMetadata(uuids: string[]): Promise<RooSyncAttachmentMetadataRow[]> {
    if (uuids.length === 0) return [];
    if (!this.pool) await this.init();
    if (!this.pool) throw new Error('Pool not initialized');

    const result = await this.pool.query(
      'SELECT * FROM roosync_attachments WHERE id = ANY($1::text[])',
      [uuids],
    );

    return result.rows.map((row: pg.QueryResult['rows'][0]) =>
      this.mapRooSyncAttachmentRow(row, false));
  }

  async scanRooSyncAttachments(messageId?: string): Promise<RooSyncAttachmentMetadataRow[]> {
    if (!this.pool) await this.init();
    if (!this.pool) throw new Error('Pool not initialized');

    const result = messageId
      ? await this.pool.query(
        'SELECT * FROM roosync_attachments WHERE message_id = $1 ORDER BY uploaded_at DESC',
        [messageId],
      )
      : await this.pool.query('SELECT * FROM roosync_attachments ORDER BY uploaded_at DESC');

    return result.rows.map((row: pg.QueryResult['rows'][0]) =>
      this.mapRooSyncAttachmentRow(row, false));
  }

  private mapRooSyncAttachmentRow(
    row: pg.QueryResult['rows'][0],
    withPayload: boolean,
  ): RooSyncAttachmentMetadataRow | (RooSyncAttachmentMetadataRow & { payload: Buffer }) {
    const mapped: RooSyncAttachmentMetadataRow = {
      id: row.id,
      filename: row.filename,
      mime: row.mime,
      size: Number(row.size),
      sha256: row.sha256,
      uploaderMachine: row.uploader_machine,
      uploaderWorkspace: row.uploader_workspace,
      messageId: row.message_id,
      uploadedAt: new Date(row.uploaded_at).toISOString(),
    };
    if (withPayload) return { ...mapped, payload: Buffer.from(row.payload) };
    return mapped;
  }

  // ─── RooSync dashboard reads (#3151 Phase C) ─────────────────────

  async getRooSyncDashboard(key: string): Promise<{
    dashboard: RooSyncDashboardRow;
    messages: RooSyncDashboardMessageRow[];
  } | null> {
    if (!this.pool) await this.init();
    if (!this.pool) throw new Error('Pool not initialized');

    const dashResult = await this.pool.query(
      'SELECT * FROM roosync_dashboards WHERE key = $1',
      [key],
    );
    if (dashResult.rows.length === 0) return null;

    const msgResult = await this.pool.query(
      `SELECT * FROM roosync_dashboard_messages
       WHERE dashboard_key = $1 AND archived_at IS NULL
       ORDER BY created_at ASC, id ASC`,
      [key],
    );

    return {
      dashboard: this.mapRooSyncDashboardRow(dashResult.rows[0]),
      messages: msgResult.rows.map(r => this.mapRooSyncDashboardMessageRow(r)),
    };
  }

  // ─── RooSync dashboard retirements (#3782) ───────────────────────

  async getArchivedRooSyncDashboardMessageIds(key: string, messageId?: string): Promise<string[] | null> {
    if (!this.pool) await this.init();
    if (!this.pool) throw new Error('Pool not initialized');

    const result = messageId === undefined
      ? await this.pool.query(
        `SELECT message_id FROM roosync_dashboard_messages
         WHERE dashboard_key = $1 AND archived_at IS NOT NULL AND message_id IS NOT NULL`,
        [key],
      )
      : await this.pool.query(
        `SELECT message_id FROM roosync_dashboard_messages
         WHERE dashboard_key = $1 AND message_id = $2 AND archived_at IS NOT NULL
         LIMIT 1`,
        [key, messageId],
      );
    return result.rows.map(r => r.message_id as string);
  }

  // ─── Archive surface reads (#4131 residual) ──────────────────────
  //
  // `read_archive` reads this seat's G: mirror only. Condensation writes its
  // `.md` on the seat that performs it, and since Phase D the PG-primary gate
  // no longer maintains the G: dashboard copy — so the mirror is one seat's
  // archive window, not the fleet's. These two reads let the listing name the
  // batches PG holds and let a read serve the one whose file is elsewhere.

  /**
   * Every batch of archived rows PG holds for a key, newest first.
   *
   * A batch is the rows sharing one `date_trunc('second', archived_at)`: the
   * second is the resolution of the archive file name, and grouping by it
   * stays correct whether the writer stamped the batch with one `NOW()` (the
   * condense path does) or per-row.
   *
   * NOT necessarily a condensation (review ms#1934, finding 2): two other
   * passes also stamp `archived_at` — the reconcile archival pass (#3151-D)
   * and the archive-scan heal — and no column records which setter wrote a
   * stamp. Only the condensation path writes an archive file, so a batch has
   * a file twin when it happens to; consumers must not read "batch" as
   * "condensation".
   */
  async getArchivedRooSyncDashboardBatches(key: string): Promise<ArchivedDashboardBatch[]> {
    if (!this.pool) await this.init();
    if (!this.pool) throw new Error('Pool not initialized');

    // Pinned trace rows are born archived and are not archive content. They are
    // recognised by the SAME identity as the head queries (tag AND `:pinned-`
    // id): before #5148 `PINNED` was a free-form tag any lane could put on an
    // ordinary message, and that archived message must stay readable here.
    // #5969: the exclusion is served by the tags GIN index when it is VALID.
    const exclusion = await this.pinnedTagExclusion();
    const result = await this.pool.query(
      `SELECT date_trunc('second', archived_at) AS batch_at,
              COUNT(*)::int AS message_count
       FROM roosync_dashboard_messages
       WHERE dashboard_key = $1 AND archived_at IS NOT NULL
         ${exclusion}
       GROUP BY 1
       ORDER BY 1 DESC`,
      [key],
    );
    return result.rows.map((row: Record<string, unknown>) => ({
      archivedAt: toIsoString(row.batch_at) ?? String(row.batch_at),
      messageCount: Number(row.message_count),
    }));
  }

  /**
   * The journal rows of ONE batch of archived rows (the second an archive
   * name carries), oldest first — the order the file archive preserves.
   */
  async getArchivedRooSyncDashboardBatch(
    key: string,
    batchSecondIso: string,
  ): Promise<RooSyncDashboardMessageRow[]> {
    if (!this.pool) await this.init();
    if (!this.pool) throw new Error('Pool not initialized');

    const exclusion = await this.pinnedTagExclusion();
    const result = await this.pool.query(
      `SELECT * FROM roosync_dashboard_messages
       WHERE dashboard_key = $1 AND archived_at IS NOT NULL
         AND date_trunc('second', archived_at) = $2::timestamptz
         ${exclusion}
       ORDER BY created_at ASC, id ASC`,
      [key, batchSecondIso],
    );
    return result.rows.map(r => this.mapRooSyncDashboardMessageRow(r));
  }

  /**
   * #5148 — the newest pinned trace row of every lane on a key. Pinned rows are
   * born archived (`archived_at` set at INSERT), so this predicate is the only
   * place they live: the live set never sees them (condensation cannot rewrite
   * or feed on a block) and the census can still read the whole history.
   * `DISTINCT ON` + `id DESC` picks each lane's head; an empty `content` head
   * is the lane's removal of its block.
   *
   * #5969 — the tag leg is written on the expression of the tags GIN index
   * when that index is VALID (migration 014): the indexed expression folds
   * the case (the function lowercases every tag), so a row tagged `pinned` in
   * another spelling is served where the exact containment of before ignored
   * it. The server writes `PINNED` only — the pinned writer inserts the
   * literal and `append` refuses every case spelling of the reserved tag — so
   * the row set for the tag as written today is unchanged; a store without
   * the index keeps the predicate of before.
   */
  async getRooSyncPinnedHeads(key: string): Promise<RooSyncPinnedHeadRow[]> {
    if (!this.pool) await this.init();
    if (!this.pool) throw new Error('Pool not initialized');

    const pinnedTag = (await this.isTagsLowerIndexed()) ? PINNED_TAG_INDEXED : PINNED_TAG_BEFORE;
    const result = await this.pool.query(
      `SELECT DISTINCT ON (author_machine, author_workspace)
              id, message_id, author_machine, author_workspace, content, tags, created_at
       FROM roosync_dashboard_messages
       WHERE dashboard_key = $1
         AND archived_at IS NOT NULL
         AND ${pinnedTag}
         AND message_id LIKE '%:pinned-%'
       ORDER BY author_machine ASC, author_workspace ASC, id DESC`,
      [key],
    );
    return result.rows.map((row: Record<string, unknown>) => ({
      id: Number(row.id),
      message_id: String(row.message_id ?? ''),
      author_machine: String(row.author_machine),
      author_workspace: String(row.author_workspace),
      content: String(row.content ?? ''),
      tags: Array.isArray(row.tags) ? (row.tags as string[]) : [],
      created_at: toIsoString(row.created_at) ?? String(row.created_at),
    }));
  }

  /**
   * #2431 (jsboige-mcp-servers) — the latest dashboard append of every author
   * machine, in ONE aggregate over the whole journal (every key, archived rows
   * included: the journal is the permanent record). No per-dashboard read, no
   * body column — `author_machine` and `created_at` only. The key is returned
   * RAW; the caller applies the shared normalization
   * (`normalizeDashboardMachineId`), the same rule the mirror parser uses.
   */
  async getRooSyncDashboardMachineLastSeen(): Promise<DashboardMachineLastSeenRow[]> {
    if (!this.pool) await this.init();
    if (!this.pool) throw new Error('Pool not initialized');

    const result = await this.pool.query(
      `SELECT author_machine, MAX(created_at) AS last_seen
       FROM roosync_dashboard_messages
       GROUP BY author_machine`,
    );
    return result.rows.map((row: Record<string, unknown>) => ({
      author_machine: String(row.author_machine),
      last_seen: toIsoString(row.last_seen) ?? String(row.last_seen),
    }));
  }

  /**
   * #5382 — are both census indexes of migration 014 VALID on this store?
   *
   * Asked on the pool, once per reader: a positive answer stands for the life
   * of the reader, a negative one is asked again after
   * CENSUS_INDEX_PROBE_TTL_MS (the migration may land under a running host).
   * `to_regclass` answers NULL for an index that does not exist, so the same
   * question serves a store before and after the migration; a probe that
   * fails is not a negative answer — it is asked again after
   * CENSUS_INDEX_PROBE_RETRY_MS (#5960), and meanwhile the census runs on the
   * predicate of before, which needs nothing from migration 014.
   *
   * The lifetime of a positive answer is what makes rolling the migration BACK
   * a two-step operation: the hosts must be restarted before the objects go,
   * otherwise this reader keeps sending the index-served predicate to a store
   * that no longer holds the function. See the rollback note in migration 014.
   */
  private async isTagCensusIndexed(): Promise<boolean> {
    return this.askIndexProbe(this.tagCensusProbe, async pool => {
      const result = await pool.query(
        `SELECT count(*) = 2 AND bool_and(indisvalid) AS indexed
         FROM pg_index
         WHERE indexrelid IN (to_regclass('${TAGS_LOWER_INDEX}'), to_regclass('${LEADING_TOKEN_INDEX}'))`,
      );
      return result.rows[0]?.indexed === true;
    });
  }

  /**
   * #5960 — one index probe and its memory, shared by the two probes below.
   *
   * A positive answer stands for the reader's life. A negative one is asked
   * again after CENSUS_INDEX_PROBE_TTL_MS: the migration may land under a
   * running host. A probe that FAILS — dead connection, deadline exceeded, no
   * pool — is no answer: nothing was heard from the store. It used to be kept
   * ten minutes like a real « no », and the call that met it — then every call
   * for ten minutes — read every body of the key on the predicate of before.
   * Three censuses of `global` lost their window on 29/12 (14:33Z, 14:34Z,
   * 15:17Z); nothing in the trace of that day says whether this was the cause
   * (roo-extensions #5960). It is now asked again at the next call after
   * CENSUS_INDEX_PROBE_RETRY_MS. The call that met the failure reads the
   * predicate of before.
   *
   * A question still out counts as failed: its caller may have given up on it
   * (the census window closes at 3 s). So the moment a question is sent is
   * noted before it is awaited, and a read arriving during the next
   * CENSUS_INDEX_PROBE_RETRY_MS does not ask it again — it reads the predicate
   * of before; one that arrives later asks again. A late answer is still
   * recorded: a real one beats a failure. Two questions may then be out at
   * once, so the older one can settle last: it never takes a `yes` back.
   */
  private async askIndexProbe(
    state: IndexProbeState,
    question: (pool: pg.Pool) => Promise<boolean>,
  ): Promise<boolean> {
    if (state.answer === 'yes') return true;
    const now = Date.now();
    const unread = state.answer === 'failed' || state.asked > 0;
    const delay = unread ? CENSUS_INDEX_PROBE_RETRY_MS : CENSUS_INDEX_PROBE_TTL_MS;
    if (state.at !== null && now - state.at < delay) return false;
    state.at = now;
    const pool = this.pool;
    if (!pool) {
      state.answer = 'failed';
      return false;
    }
    state.asked += 1;
    let answer: IndexProbeAnswer;
    try {
      answer = (await question(pool)) ? 'yes' : 'no';
    } catch {
      answer = 'failed';
    } finally {
      state.asked -= 1;
    }
    // read again: a newer question may have been answered during the await
    const recorded = state.answer as IndexProbeAnswer | null;
    if (recorded === 'yes') return true;
    state.answer = answer;
    return answer === 'yes';
  }

  /**
   * #5969 — is the tags GIN index of migration 014 VALID? The pinned reads
   * ask that index alone. Measured 29/12 by myia-ai-01:postgres on the
   * production `global`: the pinned heads query read 10 325 blocks with the
   * predicate of before; written on the indexed expression it takes the GIN
   * index and reads 427 blocks. Without the index — or before the migration
   * — the SQL function would be evaluated on every archived row of the key
   * (and may not exist at all: the statement would error), so the reader
   * keeps the predicate of before, word for word, like the census. A VALID
   * index implies the function exists: the index expression depends on it.
   * Same lifecycle as the census probe: a positive answer stands for the
   * reader's life, a negative one is asked again after the census delay, a
   * failure after CENSUS_INDEX_PROBE_RETRY_MS (#5960 — the pinned read of
   * `global` timed out on two seats the same morning).
   */
  private async isTagsLowerIndexed(): Promise<boolean> {
    return this.askIndexProbe(this.tagsLowerProbe, async pool => {
      const result = await pool.query(
        `SELECT count(*) = 1 AND bool_and(indisvalid) AS indexed
         FROM pg_index
         WHERE indexrelid = to_regclass('${TAGS_LOWER_INDEX}')`,
      );
      return result.rows[0]?.indexed === true;
    });
  }

  /**
   * #5969 — the WHERE fragment excluding the pinned trace rows from the two
   * archive listings. With the tags GIN index VALID it is an anti-list on the
   * indexed expression: `NOT (expr AND id LIKE …)` is negated, so the planner
   * cannot take the GIN index and evaluates the SQL function on every
   * archived row of the key (measured on a synthetic 60 000-row key: 116 ms
   * against 22 ms before, and 198 ms without parallelism); `id NOT IN
   * (SELECT id … WHERE <indexed expression>)` reads the pinned rows through
   * the GIN index (23 blocks, 469 rows) and the outer scan keeps its old cost
   * (25 ms). `$1` is the dashboard key in both statements. Without the index
   * the predicate of before, word for word.
   */
  private async pinnedTagExclusion(): Promise<string> {
    if (await this.isTagsLowerIndexed()) {
      return `AND id NOT IN (
          SELECT id FROM roosync_dashboard_messages
          WHERE dashboard_key = $1 AND archived_at IS NOT NULL
            AND ${PINNED_TAG_INDEXED}
            AND COALESCE(message_id, '') LIKE '%:pinned-%')`;
    }
    return `AND NOT (COALESCE(${PINNED_TAG_BEFORE}, false)
                AND COALESCE(message_id, '') LIKE '%:pinned-%')`;
  }

  /**
   * #5002 — the archived journal rows carrying at least one of `tags`, case
   * folded (the live 25/11 declaration is stored `['DEGRADED', 'WARN']`), oldest
   * first — in the JSONB array OR as the leading `[TAG]` token of the body.
   *
   * The body leg is not optional: the escalation organ accepts a declaration
   * or a repair by its tag or by its leading token, and measured 29/11 on the
   * 48 h window it reads (95 keys, 5 851 entries) 97 of 215 repairs carry no
   * tag at all. A tags-only census handed back the tagged declaration of ten
   * days ago without the untagged repair that closed it (107 overdue against
   * 18 on the window alone). The body leg is anchored at the start (optional
   * whitespace and `[msg:/reply-to:/ack:/tags:]` meta lines, then the token),
   * so a token quoted in prose does not match; the caller still classifies
   * every row with its own rule. The optional bounds are appended as plain
   * predicates (no `OR $n IS NULL` form) so each shape keeps an obvious plan.
   *
   * #5960 — `trace` says where the read is: the connection, the index probe,
   * then the statement, and which predicate that statement was sent on. The
   * caller that gives up on the read answers with it.
   */
  async getRooSyncDashboardMessagesByTags(
    tags: string[],
    sinceIso: string | null,
    key: string | null,
    trace: CensusTrace = { step: 'connection', predicate: null },
  ): Promise<RooSyncDashboardMessageRow[]> {
    if (!this.pool) await this.init();
    if (!this.pool) throw new Error('Pool not initialized');

    trace.step = 'probe';
    const indexed = await this.isTagCensusIndexed();
    trace.predicate = indexed ? 'index' : 'before';
    trace.step = 'statement';
    const { where, params } = tagCensusWhere(tags, sinceIso, key, indexed, false);
    const result = await this.pool.query(
      `SELECT * FROM roosync_dashboard_messages
       WHERE ${where}
       ORDER BY created_at ASC, id ASC`,
      params,
    );
    return result.rows.map(r => this.mapRooSyncDashboardMessageRow(r));
  }

  /**
   * #5042 — the census rows WITHOUT their bodies, for the aggregate census.
   *
   * Measured 30/11 on the real journal: a 30-day census of `global` on the six
   * tags the meta-analyst reads is 2 139 rows and 4.86 MB of bodies — cut at
   * 300 000 characters by the tool output, so the caller read the OLDEST ~130
   * rows and lost the trailing `messageCount`. Counting needs nothing of the
   * body but its leading token: PG extracts it (capture 3 of the census
   * pattern, the same ARE that `~*` matched) and only the light columns travel.
   */
  async getRooSyncDashboardTagCensusRows(
    tags: string[],
    sinceIso: string | null,
    key: string | null,
    /** #5960 — where the read is, for the caller that gives up on it (same trace as the full census). */
    trace: CensusTrace = { step: 'connection', predicate: null },
  ): Promise<DashboardTagCensusRow[]> {
    if (!this.pool) await this.init();
    if (!this.pool) throw new Error('Pool not initialized');

    trace.step = 'probe';
    const indexed = await this.isTagCensusIndexed();
    trace.predicate = indexed ? 'index' : 'before';
    trace.step = 'statement';
    // the SELECT list reads the pattern (the token of every served row)
    const { where, params } = tagCensusWhere(tags, sinceIso, key, indexed, true);
    const result = await this.pool.query(
      `SELECT dashboard_key, author_machine, author_workspace, tags, created_at,
              (regexp_match(content, $2::text, 'i'))[3] AS leading_token
       FROM roosync_dashboard_messages
       WHERE ${where}
       ORDER BY created_at ASC, id ASC`,
      params,
    );
    return result.rows.map(row => ({
      dashboard_key: row.dashboard_key,
      author_machine: row.author_machine,
      author_workspace: row.author_workspace,
      tags: Array.isArray(row.tags) ? row.tags : [],
      leading_token: row.leading_token ?? null,
      created_at: row.created_at instanceof Date
        ? row.created_at.toISOString()
        : String(row.created_at),
    }));
  }

  /**
   * #5295 volet 2 — the `msg:` death probe's entry read on the journal of ONE
   * key, archived rows included (the journal is the permanent record: a reply
   * since condensed still answers).
   *
   * Two statements. The entry row is served by the unique
   * `(dashboard_key, message_id)` index. The reply is an `EXISTS` over the
   * key's LATER rows of the same lane whose `reply_to` names the entry — the
   * column the dashboard `append` sets when its `mentions` carry a
   * `messageId`. A row that only NAMES the id in its body does not count
   * (structural review of ms#2268): a re-post of the entry names the id it
   * replaces without answering any of its questions, and a false `CADUQUE` is
   * the unsafe direction. The caller bounds both statements (the dedicated
   * archive reader's statement timeout); nothing is decided in JS, and no
   * body crosses the wire.
   */
  async getRooSyncDashboardEntryRead(key: string, entryId: string): Promise<DashboardEntryRead> {
    if (!this.pool) await this.init();
    if (!this.pool) throw new Error('Pool not initialized');

    const entry = await this.pool.query(
      `SELECT id, author_machine, author_workspace, created_at
       FROM roosync_dashboard_messages
       WHERE dashboard_key = $1 AND message_id = $2
       LIMIT 1`,
      [key, entryId],
    );
    const row = entry.rows[0];
    if (!row) return { found: false };
    const reply = await this.pool.query(
      `SELECT EXISTS (
         SELECT 1
         FROM roosync_dashboard_messages
         WHERE dashboard_key = $1
           AND author_machine = $2
           AND author_workspace = $3
           AND (created_at, id) > ($4::timestamptz, $5::bigint)
           AND reply_to = $6
       ) AS replied`,
      [key, row.author_machine, row.author_workspace, row.created_at, row.id, entryId],
    );
    return { found: true, replied: reply.rows[0]?.replied === true };
  }

  async getRooSyncDashboardRetirement(key: string): Promise<DashboardRetirementMark | null> {
    if (!this.pool) await this.init();
    if (!this.pool) throw new Error('Pool not initialized');

    const result = await this.pool.query(
      `SELECT source_key, target_key, retired_by, retired_at
       FROM roosync_dashboard_retirements
       WHERE source_key = $1 AND lifted_at IS NULL`,
      [key],
    );
    if (result.rows.length === 0) return null;
    const row = result.rows[0];
    return {
      sourceKey: row.source_key,
      targetKey: row.target_key,
      retiredBy: row.retired_by,
      retiredAt: row.retired_at instanceof Date
        ? row.retired_at.toISOString()
        : String(row.retired_at),
    };
  }

  async listRetiredRooSyncDashboardKeys(): Promise<string[]> {
    if (!this.pool) await this.init();
    if (!this.pool) throw new Error('Pool not initialized');

    const result = await this.pool.query(
      'SELECT source_key FROM roosync_dashboard_retirements WHERE lifted_at IS NULL',
    );
    return result.rows.map(r => String(r.source_key));
  }

  async listRooSyncDashboardKeys(): Promise<string[]> {
    if (!this.pool) await this.init();
    if (!this.pool) throw new Error('Pool not initialized');

    const result = await this.pool.query('SELECT key FROM roosync_dashboards');
    return result.rows.map(r => String(r.key));
  }

  /**
   * #5960 — the LIST vitals of EVERY dashboard in ONE aggregate query,
   * instead of getRooSyncDashboard's two queries PER key. Measured on po-2026
   * 29/12: the naive batch (ship every active content string) took 14.8 s to
   * transfer 14.5 M chars — 12.6 M of them retired keys the list never
   * serves; this aggregate returns 114 rows in 0.22-0.30 s (server execution
   * ~0.14 s).
   *
   * Lengths are JS UTF-16 code units (`String.length`, what buildSizes
   * measures), not PG code points: UTF-16 length = code points + supplementary
   * code points (U+10000..U+10FFFF are two units), which is what the SQL
   * expression computes. Verified identical to JS on production rows holding
   * emoji (workspace-CoursIA (1): 7,418,333 = 7,418,333).
   */
  async listRooSyncDashboardFacts(): Promise<DashboardListFact[]> {
    if (!this.pool) await this.init();
    if (!this.pool) throw new Error('Pool not initialized');

    const utf16 = (col: string): string =>
      `(length(${col}) + (length(${col}) - length(regexp_replace(${col}, '[\\U00010000-\\U0010FFFF]', '', 'g'))))`;
    const result = await this.pool.query(
      `SELECT d.key, d.type, d.status_json,
              ${utf16("COALESCE(d.content, '')")} AS status_chars,
              COALESCE(m.message_count, 0) AS message_count,
              COALESCE(m.intercom_chars, 0) AS intercom_chars
         FROM roosync_dashboards d
         LEFT JOIN (
           SELECT dashboard_key,
                  count(*) AS message_count,
                  sum(${utf16("COALESCE(content, '')")}) AS intercom_chars
             FROM roosync_dashboard_messages
            WHERE archived_at IS NULL
            GROUP BY dashboard_key
         ) m ON m.dashboard_key = d.key`,
    );
    // count(*)/sum() arrive as bigint strings from node-postgres — Number().
    return result.rows.map((row) => ({
      key: String(row.key),
      type: row.type,
      statusJson: row.status_json ?? { lastModified: '', lastModifiedBy: { machineId: '', workspace: '' } },
      statusChars: Number(row.status_chars ?? 0),
      messageCount: Number(row.message_count ?? 0),
      intercomChars: Number(row.intercom_chars ?? 0),
    }));
  }

  private mapRooSyncDashboardRow(row: pg.QueryResult['rows'][0]): RooSyncDashboardRow {
    return {
      key: row.key,
      type: row.type,
      machine_id: row.machine_id ?? null,
      workspace: row.workspace ?? null,
      content: row.content ?? '',
      status_json: row.status_json ?? { lastModified: '', lastModifiedBy: { machineId: '', workspace: '' } },
      updated_at: row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : (row.updated_at ? String(row.updated_at) : undefined),
      version: row.version,
    };
  }

  private mapRooSyncDashboardMessageRow(row: pg.QueryResult['rows'][0]): RooSyncDashboardMessageRow {
    return {
      id: row.id,
      dashboard_key: row.dashboard_key,
      message_id: row.message_id ?? null,
      author_machine: row.author_machine,
      author_workspace: row.author_workspace,
      content: row.content ?? '',
      tags: row.tags ?? [],
      team_stage: row.team_stage ?? null,
      reply_to: row.reply_to ?? null,
      acknowledged_at: row.acknowledged_at ?? null,
      archived_at: row.archived_at instanceof Date
        ? row.archived_at.toISOString()
        : (row.archived_at ? String(row.archived_at) : null),
      created_at: row.created_at instanceof Date
        ? row.created_at.toISOString()
        : String(row.created_at),
    };
  }

  private mapRooSyncMessageRow(row: pg.QueryResult['rows'][0]): RooSyncMessageRow {
    return {
      id: row.id,
      thread_id: row.thread_id ?? null,
      from_machine: row.from_machine,
      from_workspace: row.from_workspace ?? '',
      to_machine: row.to_machine,
      to_workspace: row.to_workspace ?? '',
      subject: row.subject ?? '',
      body: row.body ?? '',
      priority: row.priority ?? 'MEDIUM',
      status: row.status ?? 'unread',
      tags: row.tags ?? [],
      attachment_refs: row.attachment_refs ?? [],
      created_at: row.created_at instanceof Date
        ? row.created_at.toISOString()
        : String(row.created_at),
      reply_to: row.reply_to ?? null,
      read_by: row.read_by ?? [],
      read_by_workspace: row.read_by_workspace ?? [],
      options: row.options ?? {},
      destroyed_at: row.destroyed_at ?? null,
      destroyed_reason: row.destroyed_reason ?? null,
      reminder_sent_at: row.reminder_sent_at ?? null,
    };
  }

  // ─── Single lookups ────────────────────────────────────────────

  async getConversation(taskId: string): Promise<ConversationRow | null> {
    if (!this.pool) return null;

    const result = await this.pool.query(
      'SELECT * FROM conversations WHERE task_id = $1',
      [taskId],
    );

    if (result.rows.length === 0) return null;
    return this.mapConversationRow(result.rows[0]);
  }

  /**
   * List conversations for the list_conversations PG tier.
   *
   * The LEFT JOIN LATERAL rides `messages_task_seq_unique (task_id, seq)` —
   * the UNIQUE constraint declared in migrations/001, so no index is added
   * here. Measured on the live store 2026-09-07 (12,887 conversations /
   * 2,773,371 messages): machine-filtered, 1,114 rows returned, all buffers
   * cached, `Execution Time: 14.0 ms` (the LATERAL itself: 1,114 index
   * searches, 0.006 ms each). The `conversations` scan is sequential and stays
   * so deliberately — at this row count an index would be speculative code.
   */
  async listConversations(filters?: ConversationListFilters): Promise<ConversationListRow[]> {
    // Self-init + THROW, like the RooSync reads above — not the `return []` of
    // getConversation/getMessages. No path calls init() explicitly (#2816), so
    // `return []` on a null pool would render a silently EMPTY tier that is
    // indistinguishable from "PG holds nothing for this filter". A throw is
    // caught by the caller and surfaced as pg_tier.status=failed with the error.
    if (!this.pool) await this.init();
    if (!this.pool) throw new Error('Pool not initialized');

    const machineId = filters?.machineId?.trim() || null;
    const limit = filters?.limit ?? 5000;
    // #2428 levier (a) — window bounds ride the WHERE, parameterized. Applied
    // before the LIMIT on purpose: with the dates only filtered in JS
    // (unified-header-pipeline.ts), the cap was spent on the newest 5 000 rows
    // overall and any older window rendered 0 (11 081 of 16 081 unreachable,
    // measured 23/10). The bounds filter on COALESCE(last_ts, first_ts,
    // ingested_at) — the same chain `mapRowToSkeleton` dates a row with
    // (`conversation-list-store.ts`, `last_ts ?? meta.lastActivity ?? first_ts
    // ?? ingested_at`), minus `meta.lastActivity`, which 0 of the 84 NULL-
    // `last_ts` rows carry (measured 24/10). A NULL-`last_ts` row is therefore
    // judged on the date the list displays it with, not dropped from every
    // window.
    const startDate = filters?.startDate ?? null;
    const endDate = filters?.endDate ?? null;
    // roo-extensions#5830 — the harness allow-list rides the WHERE for the same
    // reason as the window: the list tool's `source` argument was never handed
    // to this tier, so a `source: 'roo'` list rendered Claude rows on a PG seat.
    // node-pg serializes a JS array as a PG array literal; null (absent or
    // empty) means "no harness filter", so unknown-harness rows stay visible.
    const harness = filters?.harness?.length ? filters.harness : null;

    const result = await this.pool.query(
      `WITH c AS (
         SELECT * FROM conversations
         WHERE ($1::text IS NULL OR LOWER(machine_id) = LOWER($1))
           AND ($3::timestamptz IS NULL OR COALESCE(last_ts, first_ts, ingested_at) >= $3::timestamptz)
           AND ($4::timestamptz IS NULL OR COALESCE(last_ts, first_ts, ingested_at) <= $4::timestamptz)
           AND ($5::text[] IS NULL OR harness = ANY($5::text[]))
         ORDER BY last_ts DESC NULLS LAST
         LIMIT $2
       )
       SELECT c.*, m.content AS first_user_message
       FROM c
       LEFT JOIN LATERAL (
         SELECT content FROM messages
         WHERE messages.task_id = c.task_id
           AND messages.role = 'user'
           AND messages.content IS NOT NULL
         ORDER BY messages.seq ASC
         LIMIT 1
       ) m ON TRUE`,
      [machineId, limit, startDate, endDate, harness],
    );

    return result.rows.map(row => ({
      ...this.mapConversationRow(row),
      first_user_message: row.first_user_message ?? null,
    }));
  }

  /**
   * Count conversations for health surfaces (#4701). One aggregate query —
   * node-pg returns BIGINT as a string, hence the Number() coercion. Self-init
   * and throw like `listConversations`: a failed probe must read `failed`,
   * not a silent 0.
   */
  async countConversations(): Promise<number> {
    if (!this.pool) await this.init();
    if (!this.pool) throw new Error('Pool not initialized');

    const result = await this.pool.query('SELECT COUNT(*) AS count FROM conversations');
    return Number(result.rows[0]?.count ?? 0);
  }

  async getMessages(
    taskId: string,
    opts?: { limit?: number; offset?: number },
  ): Promise<MessageRow[]> {
    if (!this.pool) return [];

    const limit = opts?.limit ?? 1000;
    const offset = opts?.offset ?? 0;

    const result = await this.pool.query(
      'SELECT * FROM messages WHERE task_id = $1 ORDER BY seq ASC LIMIT $2 OFFSET $3',
      [taskId, limit, offset],
    );

    return result.rows.map(row => this.mapMessageRow(row));
  }

  // ─── 2-step search: Qdrant ANN → Postgres JOIN ────────────────

  async joinFromQdrant(
    qdrantHits: Array<{ task_id: string; score: number }>,
    filters?: UnifiedStoreSearchFilters,
  ): Promise<UnifiedStoreSearchHit[]> {
    if (!this.pool || qdrantHits.length === 0) return [];

    const taskIds = qdrantHits.map(h => h.task_id);
    const scoreMap = new Map(qdrantHits.map(h => [h.task_id, h.score]));

    // Build WHERE clause from filters
    const conditions: string[] = ['c.task_id = ANY($1)'];
    const params: unknown[] = [taskIds];
    let paramIdx = 2;

    if (filters?.machine_id) {
      conditions.push(`c.machine_id = $${paramIdx++}`);
      params.push(filters.machine_id);
    }
    if (filters?.workspace) {
      conditions.push(`c.workspace = $${paramIdx++}`);
      params.push(filters.workspace);
    }
    if (filters?.harness) {
      conditions.push(`c.harness = $${paramIdx++}`);
      params.push(filters.harness);
    }
    if (filters?.since) {
      conditions.push(`c.last_ts >= $${paramIdx++}`);
      params.push(filters.since);
    }
    if (filters?.until) {
      conditions.push(`c.last_ts <= $${paramIdx++}`);
      params.push(filters.until);
    }

    // Join messages if tool_name filter is specified
    let joinClause = '';
    if (filters?.tool_name) {
      joinClause = ` JOIN messages m ON m.task_id = c.task_id`;
      // GIN index on tool_calls JSONB — use @> containment operator
      conditions.push(`m.tool_calls @> $${paramIdx++}`);
      params.push(JSON.stringify([{ name: filters.tool_name }]));
    }

    const whereClause = conditions.join(' AND ');
    // #2426 Phase C+: No ORDER BY — preserve Qdrant ANN relevance ranking
    // (re-sorted by score after constructing hits)
    const sql = `
      SELECT DISTINCT c.*
      FROM conversations c${joinClause}
      WHERE ${whereClause}
    `;

    const result = await this.pool.query(sql, params);

    // Construct hits with Qdrant scores, then sort by score DESC to preserve ANN ranking
    const hits: UnifiedStoreSearchHit[] = [];
    for (const row of result.rows) {
      const conv = this.mapConversationRow(row);
      const hit: UnifiedStoreSearchHit = {
        task_id: conv.task_id,
        score: scoreMap.get(conv.task_id) ?? 0,
        conversation: conv,
      };

      // Fetch matched messages if tool_name filter was applied
      if (filters?.tool_name) {
        hit.matched_messages = await this.getMessagesByToolCall(conv.task_id, filters.tool_name);
      }

      hits.push(hit);
    }

    // Sort by Qdrant ANN score descending (highest relevance first)
    hits.sort((a, b) => b.score - a.score);
    return hits;
  }

  // ─── Helpers ───────────────────────────────────────────────────

  private async getMessagesByToolCall(taskId: string, toolName: string): Promise<MessageRow[]> {
    if (!this.pool) return [];

    const result = await this.pool.query(
      `SELECT * FROM messages
       WHERE task_id = $1 AND tool_calls @> $2
       ORDER BY seq ASC`,
      [taskId, JSON.stringify([{ name: toolName }])],
    );

    return result.rows.map(row => this.mapMessageRow(row));
  }

  private mapConversationRow(row: pg.QueryResult['rows'][0]): ConversationRow {
    return {
      task_id: row.task_id,
      machine_id: row.machine_id,
      harness: row.harness,
      workspace: row.workspace ?? null,
      parent_task_id: row.parent_task_id ?? null,
      title: row.title ?? null,
      // #5896 — the driver hands the `timestamptz` columns back as `Date`s;
      // the type declares ISO strings.
      first_ts: isoTimestamp(row.first_ts),
      last_ts: isoTimestamp(row.last_ts),
      msg_count: row.msg_count ?? 0,
      metadata: row.metadata ?? null,
      ingested_at: isoTimestamp(row.ingested_at) ?? undefined,
    };
  }

  private mapMessageRow(row: pg.QueryResult['rows'][0]): MessageRow {
    return {
      id: row.id,
      task_id: row.task_id,
      message_id: row.message_id ?? null,
      seq: row.seq,
      role: row.role,
      content: row.content ?? null,
      tool_calls: row.tool_calls ?? null,
      // `messages.ts` is NOT NULL: the column always carries an instant, so the
      // cast is the type's, not the value's.
      ts: isoTimestamp(row.ts) as string,
    };
  }
}
