/**
 * #5148 — pinned dashboard blocks, the part of a dashboard that condensation
 * never rewrites.
 *
 * A pinned block is one block per lane (`machine:workspace`) on a dashboard
 * key, written create-or-replace by its owner and presented first on a read.
 * It is stored as a journal row tagged exactly `['PINNED']`, BORN ARCHIVED
 * (`archived_at` set at INSERT, see PgUnifiedStoreWriter.writeRooSyncPinnedBlock):
 *
 *   - the live set (`archived_at IS NULL`) never contains it, so condensation —
 *     which reads the live set, regenerates the status from it and stamps only
 *     live rows — cannot rewrite, feed on, or archive a pinned block. Survival
 *     is byte for byte BY CONSTRUCTION, not by a special case in the condense
 *     path;
 *   - the census, which reads archived rows, still holds the whole trace
 *     (`census(tags:["PINNED"])`), so each write leaves one durable row and no
 *     intercom message;
 *   - the block of a lane is its NEWEST row (max id); a newer row with empty
 *     content is that lane's removal.
 *
 * Caps are enforced in the writer transaction under a per-key advisory lock
 * (two lanes cannot both pass "total + mine ≤ cap"): 4 KB per block and 64 KB
 * for the whole pinned table by default (#5057), env-tunable, refusals naming
 * the numbers. A lane whose block already exceeds the cap may rewrite it up to its
 * current size (it never grows through that clause). Age is read from the head
 * row's `created_at`; a block older than `ROOSYNC_PINNED_STALE_DAYS` is FLAGGED
 * on read, never deleted silently.
 *
 * #5057 — a plain read serves an INDEX of the blocks (lane, question count,
 * age, size) plus the caller's own block; only `section:'pinned'` returns every
 * block in full, and an update returns the caller's own block plus the totals.
 * The index counts question lines by the collector's rule: a line opening with
 * a bold `Q-…` id (`**Q-<name>** …`).
 *
 * A host with no PG half (Null writer / no UNIFIED_STORE_PG_URL) cannot serve
 * pinned blocks: reads come back with `gap` and writes as `disabled` — never a
 * silent empty success.
 *
 * @module services/unified-store/roosync-dashboard-pinned
 * @issue #5148
 */

import type {
  ArchivePgGap,
  RooSyncPinnedHeadRow,
  RooSyncPinnedWriteOutcome,
} from './types.js';
import { PINNED_TAG } from './types.js';
import { getUnifiedStoreWriter } from './writer-factory.js';
import { PgUnifiedStoreReader } from './PgUnifiedStoreReader.js';
import { isPgConnectionTimeout } from './pg-cold-pool-resume.js';
import { createLogger } from '@vibesync/core/utils/logger';

const logger = createLogger('roosync-dashboard-pinned');

/** Read bound — same 3 s race every dashboard decision input uses (#3782). */
const PINNED_READ_TIMEOUT_MS = 3000;
const PINNED_STATEMENT_TIMEOUT_MS = 2500;
const PINNED_CONNECT_TIMEOUT_MS = 2500;

let dedicatedPinnedReader: PgUnifiedStoreReader | null = null;

function getPinnedReader(pgUrl: string): PgUnifiedStoreReader {
  if (!dedicatedPinnedReader) {
    dedicatedPinnedReader = new PgUnifiedStoreReader({
      connectionString: pgUrl,
      poolMax: 1,
      statementTimeoutMs: PINNED_STATEMENT_TIMEOUT_MS,
      connectionTimeoutMillis: PINNED_CONNECT_TIMEOUT_MS,
    });
  }
  return dedicatedPinnedReader;
}

export function resetPinnedReaderForTests(): void {
  dedicatedPinnedReader = null;
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export interface PinnedCaps {
  /**
   * Max bytes of one block (default 4 KB, ROOSYNC_PINNED_BLOCK_MAX_BYTES).
   * 4 KB, not 2 KB: measured 06/12, the real `ASK-USER` entries weigh 2.6–4.5 KB;
   * measured again 23/12 (#5057), 6 of the 39 lanes with an open question carry 6 to
   * 10 of them, about 360 B each in the compact form — a default that refuses the
   * normal case refuses the feature. The dashboard cap below bounds the total.
   * A lane whose block already exceeds the limit may rewrite it up to its
   * current size: the cap never forces an existing block to shrink, it just
   * stops a new or already-small block from growing past it.
   */
  maxBlockBytes: number;
  /**
   * Max bytes of all live blocks on one dashboard (default 128 KB,
   * ROOSYNC_PINNED_DASHBOARD_MAX_BYTES — #5057). ROOSYNC_PINNED_DASHBOARD_PCT
   * still overrides it as a share of the dashboard budget when set.
   * 128 KB, not 64: measured 25/12, the `global` dashboard held 31 blocks for
   * 65 265 B and refused the next `ASK-USER` update of a lane (#5148), with a
   * block cap unchanged — the table was sized for the 39 lanes of 23/12 and the
   * fleet counts about 50. A read serves the index and the caller's own block,
   * so the table size is not what a reader pays.
   */
  maxDashboardBytes: number;
  /** Age at which a block is flagged on read (default 7 days, ROOSYNC_PINNED_STALE_DAYS). */
  staleDays: number;
}

/** Caps for the dashboard family `dashboardBudgetBytes` wide (MAX_DASHBOARD_SIZE_BYTES). */
export function pinnedCaps(dashboardBudgetBytes: number): PinnedCaps {
  const maxRaw = Number(process.env.ROOSYNC_PINNED_DASHBOARD_MAX_BYTES);
  const pctRaw = Number(process.env.ROOSYNC_PINNED_DASHBOARD_PCT);
  const maxDashboardBytes = Number.isFinite(maxRaw) && maxRaw > 0
    ? Math.floor(maxRaw)
    : Number.isFinite(pctRaw) && pctRaw > 0 && pctRaw <= 100
      ? Math.floor((dashboardBudgetBytes * pctRaw) / 100)
      : 131072;
  return {
    maxBlockBytes: positiveInt(process.env.ROOSYNC_PINNED_BLOCK_MAX_BYTES, 4096),
    maxDashboardBytes,
    staleDays: positiveInt(process.env.ROOSYNC_PINNED_STALE_DAYS, 7),
  };
}

/**
 * #5057 — question lines, by the collector's rule: a line opens with a bold
 * `Q-…` id (`**Q-<name>** (date) …`). The collector counts a question only on
 * that form; a heading or list marker before the bold id is tolerated like the
 * collector's own QID_HEAD_RE does.
 */
const PINNED_QUESTION_LINE_RE =
  /^\s*(?:[-*]\s+|#{1,6}\s+)?(?:\d{1,3}[.)]\s+)?\*\*\s*(?:Q[A-Za-z0-9_-]*\d[A-Za-z0-9_-]*|Q(?:-[A-Za-z][A-Za-z0-9_-]*)+|C-\d+)/gm;

export function countPinnedQuestions(content: string): number {
  const matches = content.match(PINNED_QUESTION_LINE_RE);
  return matches ? matches.length : 0;
}

/** #5057 — one lane's entry in the pinned index, never its block content. */
export interface PinnedIndexEntry {
  lane: string;
  machine: string;
  workspace: string;
  questions: number;
  ageDays: number;
  stale: boolean;
  bytes: number;
  updatedAt: string;
}

export function buildPinnedIndex(blocks: PinnedBlock[]): PinnedIndexEntry[] {
  return blocks.map(block => ({
    lane: block.lane,
    machine: block.machine,
    workspace: block.workspace,
    questions: countPinnedQuestions(block.content),
    ageDays: block.ageDays,
    stale: block.stale,
    bytes: block.bytes,
    updatedAt: block.updatedAt,
  }));
}

/** #5057 — is this block the caller's own? Machine compared case-insensitively (ms#2097 N3). */
export function isCallerBlock(block: PinnedBlock, machine: string, workspace: string): boolean {
  return block.machine.toLowerCase() === machine.toLowerCase() && block.workspace === workspace;
}

/** One lane's live block, as a read presents it. */
export interface PinnedBlock {
  /** `machine:workspace` — the key the block is addressed by. */
  lane: string;
  machine: string;
  workspace: string;
  content: string;
  /** ISO — the head row's creation time (the last write of this block). */
  updatedAt: string;
  bytes: number;
  /** `updatedAt` older than caps.staleDays — flagged, never removed. */
  stale: boolean;
  /** Age in whole days, for the read line. */
  ageDays: number;
}

/** What a pinned read knows: the blocks, the totals, and why it may be partial. */
export interface PinnedView {
  /** Live blocks, alphabetical by lane. Empty content heads (removals) are dropped. */
  blocks: PinnedBlock[];
  /** Sum of the live blocks' bytes. */
  dashboardBytes: number;
  /** Caps in force when the view was taken. */
  caps: PinnedCaps;
  /** `null` = PG answered for the whole key; anything else = this view is not complete. */
  gap: ArchivePgGap;
}

/** Trace-row id — distinct prefix from intercom ids (`:ic-`), same shape. */
export function pinnedMessageId(machine: string, workspace: string): string {
  const ts = new Date().toISOString().replace(/[:.]/g, '').substring(0, 16);
  const rand = Math.random().toString(36).substring(2, 6);
  return `${machine}:${workspace}:pinned-${ts}-${rand}`;
}

/** Pure head → view mapping. Exported for the tests' in-memory doubles. */
export function toPinnedView(
  heads: RooSyncPinnedHeadRow[],
  caps: PinnedCaps,
  nowMs: number = Date.now(),
): PinnedView {
  const blocks: PinnedBlock[] = [];
  let dashboardBytes = 0;
  for (const head of heads) {
    if (head.content === '') continue; // lane removed its block
    const bytes = Buffer.byteLength(head.content, 'utf8');
    const ageMs = Math.max(0, nowMs - new Date(head.created_at).getTime());
    const ageDays = Math.floor(ageMs / 86_400_000);
    dashboardBytes += bytes;
    blocks.push({
      lane: `${head.author_machine}:${head.author_workspace}`,
      machine: head.author_machine,
      workspace: head.author_workspace,
      content: head.content,
      updatedAt: head.created_at,
      bytes,
      stale: ageDays >= caps.staleDays,
      ageDays,
    });
  }
  blocks.sort((a, b) => a.lane.localeCompare(b.lane));
  return { blocks, dashboardBytes, caps, gap: null };
}

/**
 * The key's pinned view. Never partial without saying so: no PG URL → `gap`
 * 'no-url', timeout → 'timeout', failure → 'error' (blocks empty in all three).
 */
export async function fetchPinnedView(
  key: string,
  caps: PinnedCaps,
): Promise<PinnedView> {
  const empty = (gap: ArchivePgGap): PinnedView => ({ blocks: [], dashboardBytes: 0, caps, gap });
  const pgUrl = process.env.UNIFIED_STORE_PG_URL;
  if (!pgUrl) return empty('no-url');

  const reader = getPinnedReader(pgUrl);
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => { timedOut = true; resolve(null); }, PINNED_READ_TIMEOUT_MS);
  });
  try {
    const heads = await Promise.race([reader.getRooSyncPinnedHeads(key), timeout]);
    if (heads === null && timedOut) {
      logger.warn('[pinned-pg] read timed out — pinned view not served', { key });
      return empty('timeout');
    }
    return toPinnedView(heads ?? [], caps);
  } catch (error) {
    if (isPgConnectionTimeout(error)) {
      logger.warn('[pinned-pg] read timed out (connection) — pinned view not served', { key });
      return empty('timeout');
    }
    logger.warn('[pinned-pg] read failed — pinned view not served', { key, error: String(error) });
    return empty('error');
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Write or remove one lane's block. `content === ''` removes it (a newer empty
 * head row). Content MUST already be masked by the caller — the writer
 * persists what it is given, and pinned blocks bypass writeDashboardFile (the
 * usual redaction choke point).
 */
export async function writePinnedBlock(args: {
  dashboardKey: string;
  machine: string;
  workspace: string;
  content: string;
  actorTag?: string;
  caps: PinnedCaps;
}): Promise<RooSyncPinnedWriteOutcome> {
  // ms#2097 review (N3): the identity gate is case-insensitive on the machine, so
  // the lane key must be too — `Test-Machine` must not open a second lane.
  const machine = args.machine.toLowerCase();
  try {
    return await getUnifiedStoreWriter().writeRooSyncPinnedBlock({
      dashboardKey: args.dashboardKey,
      machine,
      workspace: args.workspace,
      content: args.content,
      actorTag: args.actorTag,
      messageId: pinnedMessageId(machine, args.workspace),
      maxBlockBytes: args.caps.maxBlockBytes,
      maxDashboardBytes: args.caps.maxDashboardBytes,
      staleDays: args.caps.staleDays,
    });
  } catch (error) {
    logger.warn('[pinned-pg] write failed', { key: args.dashboardKey, error: String(error) });
    return { ok: false, reason: 'error', detail: String(error), heads: null };
  }
}

export { PINNED_TAG };
