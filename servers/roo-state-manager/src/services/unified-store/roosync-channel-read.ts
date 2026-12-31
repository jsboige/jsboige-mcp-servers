/**
 * PG-primary read path for the RooSync messaging channel (#3151 Phase B).
 *
 * @module services/unified-store/roosync-channel-read
 *
 * Reads the mailbox and single messages from `roosync_messages` instead of
 * scanning the GDrive tree (21.8 K files → one indexed query, D5). GDrive
 * remains the fallback: every helper here returns `null` on PG failure and
 * the caller (MessageManager) falls back to the file path — dégradation
 * gracieuse per the epic.
 *
 * Env-gate — deliberately SEPARATE from the dual-write flag:
 *   UNIFIED_STORE_CHANNEL_READ_PG=1 + UNIFIED_STORE_PG_URL + reader non-Null
 *
 * A machine must not read its mailbox from PG before the channel history has
 * been backfilled (`scripts/backfill-roosync-channel.mjs`) — an empty store
 * would present as an empty inbox, which is the one failure mode this channel
 * cannot tolerate (under-show). The write side (UNIFIED_STORE_DUAL_WRITE)
 * fills PG going forward; this flag turns the read side on once the store is
 * complete.
 *
 * #4131 + review ms#1540 — the gate is now resolved by `pg-read-gates.ts`:
 * the DEFAULT (flag unset) is gated on DATA — the backfill's completeness
 * marker in PG (`roosync_store_meta`, migrations/012) — so a seat that holds
 * a PG URL but never imported the history keeps reading GDrive. An explicit
 * `'1'` still forces PG on; an explicit `'0'` turns it off at call time.
 */

import type { Message, MessageListItem } from '../MessageManager.js';
import type { RooSyncMessageRow, RooSyncMessageUpdate } from './types.js';
import type { IUnifiedStoreReader, RooSyncMailboxReadOptions } from './UnifiedStoreReader.js';
import { getUnifiedStoreReader } from './reader-factory.js';
import { isChannelReadPgEnabled } from '@vibesync/core/services/unified-store/pg-read-gates';
import { ensureBackfillMarkersFresh } from '@vibesync/core/services/unified-store/pg-backfill-marker';
import { withColdPoolResume } from './pg-cold-pool-resume.js';
import { noteChannelPgReadError } from './channel-pg-breaker.js';
import { parseMachineWorkspace, matchesRecipient, perReaderStatus, canonicalMachineId, isMachineWideTarget } from '../../utils/message-helpers.js';
import { applyReadTracking } from '../../utils/read-tracking.js';
import { updateRooSyncMessagePrimary } from './roosync-channel-write.js';
import { mapMessageToRow } from './roosync-channel-dual-write.js';
import { startEventLoopLagMonitor, type EventLoopLagMonitor } from '../../utils/event-loop-lag.js';
import { createLogger } from '@vibesync/core/utils/logger';

const logger = createLogger('roosync-channel-read');

/**
 * Returns the channel reader when the Phase B read gate is on, else null.
 *
 * Phase D: the write-primary gate (`UNIFIED_STORE_CHANNEL_PG_PRIMARY=1`)
 * implies the read gate — a machine that stops writing GDrive must not keep
 * reading it as primary, or sends from PG-primary machines would be invisible
 * to it.
 *
 * The gate itself is resolved by `pg-read-gates.ts` (#4131, review ms#1540):
 * the DEFAULT is gated on DATA — the backfill must have written its
 * completeness marker in PG — so a seat that holds a PG URL but whose
 * channel history was never imported keeps reading GDrive instead of
 * serving an empty mailbox. An explicit `'1'` still forces PG on; an
 * explicit `'0'` (on the read flag, the primary flag or the shared
 * dual-write flag) turns PG reads off at CALL time.
 *
 * Read at call time (not import time) so tests and config reloads can toggle
 * it without a process restart.
 */
export function getChannelPgReader(): IUnifiedStoreReader | null {
  if (!isChannelReadPgEnabled()) return null;
  if (!process.env.UNIFIED_STORE_PG_URL) return null;
  const reader = getUnifiedStoreReader();
  if (reader.isNull()) return null;
  return reader;
}

/**
 * #4731 lever 4 — report the error a helper just caught, before returning the
 * `null` that sends the caller to its degraded path.
 *
 * The caller notes the failure as before (`noteChannelPgReadFailure`); the
 * breaker consumes the class reported HERE, so a PG host restart is told apart
 * from a seat's own fault without changing any helper's signature. On a host
 * cut the reader's pool is recycled at once: a pool that outlived a restart
 * hands its dead idle clients back out one per read, and each of them costs
 * another failed read.
 *
 * Never throws — the helpers' contract is "log, then null", and a recycling
 * problem must not replace the PG error the caller is about to handle.
 */
function reportChannelPgReadError(reader: IUnifiedStoreReader, error: unknown): void {
  if (noteChannelPgReadError(error) !== 'host-gone') return;
  try {
    reader.recyclePool?.();
  } catch (recycleError) {
    logger.warn('[channel-pg] pool recycle failed — the next read decides', { error: String(recycleError) });
  }
}

/**
 * Inverse of `mapMessageToRow`: reconstruct a full-fidelity Message from a
 * `roosync_messages` row (columns + `options` payload, migrations/002–005).
 */
export function mapRowToMessage(row: RooSyncMessageRow): Message {
  const message: Message = {
    id: row.id,
    from: row.from_workspace ? `${row.from_machine}:${row.from_workspace}` : row.from_machine,
    to: row.to_workspace ? `${row.to_machine}:${row.to_workspace}` : row.to_machine,
    subject: row.subject,
    body: row.body,
    priority: row.priority as Message['priority'],
    status: row.status,
    timestamp: row.created_at,
  };
  if (row.thread_id) message.thread_id = row.thread_id;
  if (row.reply_to) message.reply_to = row.reply_to;
  if (row.read_by.length > 0) message.read_by = row.read_by;
  if (row.read_by_workspace.length > 0) message.read_by_workspace = row.read_by_workspace;
  if (row.tags.length > 0) message.tags = row.tags;
  if (row.attachment_refs.length > 0) message.attachments = row.attachment_refs;

  const options = row.options ?? {};
  if (options.auto_destruct !== undefined) message.auto_destruct = options.auto_destruct;
  if (options.destruct_after_read_by !== undefined) message.destruct_after_read_by = options.destruct_after_read_by;
  if (options.destruct_after !== undefined) message.destruct_after = options.destruct_after;
  if (options.expires_at !== undefined) message.expires_at = options.expires_at;
  if (options.acknowledged_at !== undefined) message.acknowledged_at = options.acknowledged_at;
  if (options.metadata !== undefined) message.metadata = options.metadata;
  if (row.reminder_sent_at) {
    message.reminder_sent = true;
  } else if (options.reminder_sent !== undefined) {
    message.reminder_sent = options.reminder_sent;
  }
  if (row.destroyed_at) message.destroyed_at = row.destroyed_at;
  if (row.destroyed_reason) {
    message.destroyed_reason = row.destroyed_reason as Message['destroyed_reason'];
  }

  return message;
}

/** Condensed list-item view of a row (parity with the GDrive cache build). */
export function mapRowToListItem(row: RooSyncMessageRow): MessageListItem {
  const item: MessageListItem = {
    id: row.id,
    from: row.from_workspace ? `${row.from_machine}:${row.from_workspace}` : row.from_machine,
    to: row.to_workspace ? `${row.to_machine}:${row.to_workspace}` : row.to_machine,
    subject: row.subject,
    priority: row.priority,
    timestamp: row.created_at,
    status: row.status,
    preview: row.body.substring(0, 100) + (row.body.length > 100 ? '...' : ''),
  };
  // #5819 : mêmes marques que la projection GDrive (`toInboxListItem`) — le
  // list item PG porte `auto_destruct` (dans `options`) et `destroyed_at`.
  const autoDestruct = row.options?.auto_destruct;
  if (autoDestruct !== undefined) item.auto_destruct = autoDestruct;
  if (row.destroyed_at) item.destroyed_at = row.destroyed_at;
  // #6040 B — l'échéance d'un message à durée de vie (dans `options`).
  const expiresAt = row.options?.expires_at;
  if (expiresAt !== undefined) item.expires_at = expiresAt;
  return item;
}

/**
 * Apply the GDrive inbox semantics to PG rows: recipient matching
 * (`matchesRecipient`), status filter with per-machine broadcast state from
 * `read_by` (#629), and per-machine status adjustment on broadcast list
 * items (#2307 Phase 4). Rows arrive newest-first from the reader.
 */
function filterMailboxRows(
  rows: RooSyncMessageRow[],
  machineId: string,
  status: 'unread' | 'read' | 'all' | undefined,
  workspaceId: string | undefined
): MessageListItem[] {
  const filtered: MessageListItem[] = [];

  for (const row of rows) {
    const to = row.to_workspace ? `${row.to_machine}:${row.to_workspace}` : row.to_machine;
    if (!matchesRecipient(to, machineId, workspaceId)) continue;

    // Same verdict source as the GDrive path: perReaderStatus (#629 broadcasts
    // via read_by, #3960 machine-wide via read_by_workspace with the legacy
    // global-status fallback; null = raw status). Judging these rows by the
    // raw global status alone re-surfaced every machine-wide message as unread
    // on CHANNEL_READ_PG seats (read-state divergence, 02/10, #3151).
    const perReader = perReaderStatus(mapRowToMessage(row), machineId, workspaceId);

    if (status && status !== 'all') {
      const effective = perReader ?? row.status;
      if (effective !== status) continue;
    }

    const item = mapRowToListItem(row);
    filtered.push(perReader ? { ...item, status: perReader } : item);
  }

  return filtered;
}

/**
 * One line per mailbox read, read apart: the pool connect, the query, the
 * whole read (a cold-pool retry included), the JS filter, the pool state at
 * connect and the longest event-loop stall over the read.
 */
function logMailboxReadDetail(
  kind: 'list' | 'page',
  reader: IUnifiedStoreReader,
  readStartedAt: number,
  filterStartedAt: number,
  rowCount: number,
  lagMonitor: EventLoopLagMonitor,
): void {
  const timing = reader.takeLastMailboxQueryTiming?.() ?? null;
  const connection = timing
    ? `${timing.reused ? 'warm' : 'new'} pool(total=${timing.totalCount} idle=${timing.idleCount} waiting=${timing.waitingCount})`
    : '?';
  logger.info(
    `[channel-pg] inbox ${kind} read detail: connect=${timing?.connectMs ?? '?'}ms query=${timing?.queryMs ?? '?'}ms conn=${connection}`
    + ` read=${Math.round(filterStartedAt - readStartedAt)}ms filter=${Math.round(performance.now() - filterStartedAt)}ms`
    + ` rows=${rowCount} loopLagMax=${lagMonitor.read()}ms`,
  );
}

/**
 * Read the mailbox from PG.
 *
 * @returns The filtered list items (newest first), or **null** when PG is
 *   unavailable — the caller must then fall back to the GDrive path. An empty
 *   array is a valid, authoritative answer (empty inbox).
 */
export async function readChannelInboxFromPg(
  reader: IUnifiedStoreReader,
  machineId: string,
  status?: 'unread' | 'read' | 'all',
  workspaceId?: string
): Promise<MessageListItem[] | null> {
  const readStartedAt = performance.now();
  const lagMonitor = startEventLoopLagMonitor();
  try {
    // #4131 B15 — 101 body chars: filterMailboxRows builds the list preview
    // from substring(0,100) + length>100 ellipsis, exact parity on the first
    // 101 chars (perReaderStatus never reads the body).
    const rows = await withColdPoolResume(
      () => reader.getRooSyncMailbox(parseMachineWorkspace(machineId).machineId, { bodyChars: 101 }),
      'channel:mailbox'
    );
    const filterStartedAt = performance.now();
    const items = filterMailboxRows(rows, machineId, status, workspaceId);
    logMailboxReadDetail('list', reader, readStartedAt, filterStartedAt, rows.length, lagMonitor);
    return items;
  } catch (error) {
    reportChannelPgReadError(reader, error);
    logger.warn('[channel-pg] mailbox read failed — caller should fall back to GDrive', {
      error: String(error),
      readMs: Math.round(performance.now() - readStartedAt),
      timing: reader.takeLastMailboxQueryTiming?.() ?? null,
      loopLagMax: `${lagMonitor.read()}ms`,
    });
    return null;
  }
}

/**
 * The window of a PAGED inbox read — the SQL LIMIT/OFFSET, or null when the
 * call must keep the historic full-mailbox read.
 */
export interface ChannelInboxPagePlan {
  /** Rows to return. */
  limit: number;
  /** Rows to skip. */
  offset: number;
}

/**
 * #4731 lever 3 (b) — the page window, or null when the call cannot be
 * paged in SQL.
 *
 * Eligibility, and why each rule exists:
 *   - no filter (from / subject / priority): those apply BEFORE the
 *     pagination (#3351), so a SQL window would slice the RAW set — a page of
 *     the wrong rows. The caller keeps the JS path for them.
 *   - a BARE machine id: the SQL binds the PARSED machine, so a composite id
 *     ("machine:workspace") or the broadcast word would let the SQL accept
 *     rows the raw comparison rejects. Same rule as the count aggregate:
 *     parity with the list wins over the server-side window.
 *   - an explicit window: `page`/`perPage` first, then `limit`, then the whole
 *     mailbox — the #638 semantics `paginateItems` applies, in that order.
 */
export function planChannelInboxPage(opts: {
  machineId: string;
  page?: number;
  perPage?: number;
  limit?: number;
  hasFilters: boolean;
}): ChannelInboxPagePlan | null {
  if (opts.hasFilters) return null;

  const parsedMachineId = parseMachineWorkspace(opts.machineId).machineId;
  if (canonicalMachineId(opts.machineId) !== parsedMachineId) return null;
  if (parsedMachineId === 'all' || parsedMachineId === 'All') return null;

  const page = opts.page;
  const perPage = opts.perPage;
  if (page !== undefined && perPage !== undefined && perPage > 0) {
    // Safe integers, not merely integers: `Number.isInteger(1e20)` is true,
    // and a window beyond 2^53 fails in PostgreSQL's bigint bind — which
    // takes the "PG outage" path (closes the read, opens the breaker) on a
    // caller input the historic `slice()` accepted. MAX_SAFE_INTEGER (9.0e15)
    // sits below the bigint bound (9.2e18), so no constant is invented here.
    if (!Number.isSafeInteger(page) || page < 1) return null;
    if (!Number.isSafeInteger(perPage)) return null;
    const offset = (page - 1) * perPage;
    if (!Number.isSafeInteger(offset)) return null;
    return { limit: perPage, offset };
  }
  const limit = opts.limit;
  if (limit !== undefined && Number.isSafeInteger(limit) && limit > 0) {
    return { limit, offset: 0 };
  }
  return null;
}

/**
 * #4731 lever 3 (b) — read ONE page of the inbox from PG.
 *
 * @returns The page (newest first), or **null** when PG is unavailable — the
 *   caller must then fall back to the GDrive path. An empty array is a valid,
 *   authoritative answer (a page past the end).
 */
export async function readChannelInboxPageFromPg(
  reader: IUnifiedStoreReader,
  machineId: string,
  status: 'unread' | 'read' | 'all' | undefined,
  workspaceId: string | undefined,
  plan: ChannelInboxPagePlan
): Promise<MessageListItem[] | null> {
  const pageMethod = reader.getRooSyncMailboxPage;
  if (typeof pageMethod !== 'function') return null;
  const readStartedAt = performance.now();
  const lagMonitor = startEventLoopLagMonitor();
  try {
    // 101 body chars, exactly as the full read: the preview is
    // substring(0,100) + length>100 ellipsis — parity on the first 101 chars
    // (perReaderStatus never reads the body).
    const rows = await withColdPoolResume(
      () => pageMethod.call(reader, parseMachineWorkspace(machineId).machineId, {
        workspaceId,
        status,
        limit: plan.limit,
        offset: plan.offset,
        bodyChars: 101,
      }),
      'channel:mailbox'
    );
    const filterStartedAt = performance.now();
    // The verdict stays the JS one: the rows go through the SAME
    // `filterMailboxRows` the full read uses, so the item status is
    // `perReaderStatus` — the single source of truth. The SQL already
    // applied the recipient and status predicates; this pass is idempotent,
    // and a row dropped here is a PARITY signal, not a silent loss.
    const items = filterMailboxRows(rows, machineId, status, workspaceId);
    if (items.length !== rows.length) {
      logger.warn('[channel-pg] paged mailbox read dropped rows the SQL kept — verdict drift', {
        rows: rows.length,
        kept: items.length,
      });
    }
    logMailboxReadDetail('page', reader, readStartedAt, filterStartedAt, rows.length, lagMonitor);
    return items;
  } catch (error) {
    reportChannelPgReadError(reader, error);
    logger.warn('[channel-pg] paged mailbox read failed — caller should fall back to GDrive', {
      error: String(error),
      readMs: Math.round(performance.now() - readStartedAt),
      timing: reader.takeLastMailboxQueryTiming?.() ?? null,
      loopLagMax: `${lagMonitor.read()}ms`,
    });
    return null;
  }
}

/**
 * #4285 — full-message mailbox enumeration for the bulk operations and stats.
 *
 * `readChannelInboxFromPg` returns condensed list items (no `tags`, no
 * per-message read state), which cannot serve `bulkOperation`'s tag filter
 * nor its #3702 per-reader status lens. This returns the recipient's FULL
 * Messages, so the bulk predicates run over the same rows the inbox serves.
 * Recipient matching is applied here (same `matchesRecipient` call the
 * inbox path uses); rows arrive newest-first from the reader.
 *
 * @returns The recipient's messages, or **null** when PG is unavailable —
 *   the caller must then fall back to the GDrive enumeration.
 */
export async function readChannelMailboxFromPg(
  reader: IUnifiedStoreReader,
  machineId: string,
  workspaceId?: string
): Promise<Message[] | null> {
  try {
    // Same bounded cold-pool resume as the count sibling above (#4303): the
    // callers that hit this at process boot (the B14 CLI) land on the pool at
    // its coldest — one retry on the connection-timeout signature, then the
    // null → GDrive fallback contract stands for durable failures.
    const rows = await withColdPoolResume(
      () => reader.getRooSyncMailbox(parseMachineWorkspace(machineId).machineId),
      'channel:mailbox'
    );
    const messages: Message[] = [];
    for (const row of rows) {
      const to = row.to_workspace ? `${row.to_machine}:${row.to_workspace}` : row.to_machine;
      if (!matchesRecipient(to, machineId, workspaceId)) continue;
      messages.push(mapRowToMessage(row));
    }
    return messages;
  } catch (error) {
    reportChannelPgReadError(reader, error);
    logger.warn('[channel-pg] mailbox enumeration failed — caller should fall back to GDrive', { error: String(error) });
    return null;
  }
}

/**
 * #4731 — the body projection the two background sweeps ask for. Bodyless is
 * the DEFAULT, never an opt-in: neither consumer reads `body` (cleanup decides
 * on `options.expires_at`/`auto_destruct`, reminders on `options` + subject),
 * and the bodies were 79 % of the full-pool payload (8.66 MB of 10.90 MB,
 * measured on po-204, 23/11 — 1 134 ms vs 329 ms per scan).
 *
 * Kill-switch: `ROOSYNC_CHANNEL_SWEEP_BODYLESS=0` restores the full body on
 * both sweeps (diagnosis only — the fix is the default).
 */
export function channelSweepBodyChars(): number | undefined {
  return process.env.ROOSYNC_CHANNEL_SWEEP_BODYLESS === '0' ? undefined : 0;
}

/**
 * #4302 — the WHOLE channel pool from PG (cleanupExpiredMessages,
 * sendExpiryReminders), parity with the GDrive pool those scans iterate
 * today: every non-archived, non-destroyed message regardless of recipient.
 * #6040 B — one exception: with `autoDestructOnly` AND `includeArchived`, the
 * destroy sweep receives every non-destroyed row carrying `options.expires_at`,
 * archived or not (a read message is archived at 7 days, before a long
 * lifetime ends). The reminder sweep never asks for it.
 *
 * @param opts Body projection (#4731). The sweeps pass
 *   `{ bodyChars: channelSweepBodyChars() }`; omitted, the read keeps its
 *   historic full-body contract.
 * @returns Full messages (newest first), or **null** when PG is unavailable
 *   — the caller must then fall back to the GDrive path.
 */
export async function readWholeChannelFromPg(
  reader: IUnifiedStoreReader,
  opts?: RooSyncMailboxReadOptions
): Promise<Message[] | null> {
  try {
    const rows = await reader.getRooSyncChannelMessages(opts);
    return rows.map(mapRowToMessage);
  } catch (error) {
    reportChannelPgReadError(reader, error);
    logger.warn('[channel-pg] channel pool read failed — caller should fall back to GDrive', { error: String(error) });
    return null;
  }
}

/**
 * Count mailbox items from PG (parity with `getFilteredCount`).
 *
 * @returns Counts, or null when PG is unavailable (fallback expected).
 */
export async function countChannelInboxFromPg(
  reader: IUnifiedStoreReader,
  machineId: string,
  workspaceId?: string
): Promise<{ total: number; unread: number; read: number } | null> {
  try {
    // #4731 lever 3 (a) — one aggregate instead of the whole mailbox. The
    // SQL reproduces perReaderStatus branch for branch (broadcast, machine-
    // wide, targeted); the row-counting path below stays as the fallback for
    // an untyped reader double that predates the method (the method is on
    // IUnifiedStoreReader, but several test doubles are cast, not typed), and
    // as the reference the aggregate was checked against.
    //
    // Eligibility — a BARE machine id. The aggregate binds the PARSED machine,
    // which is what the row-counting path compares only when the id it got IS
    // that machine: matchesRecipient canonicalizes the raw id by alias and
    // never splits it. A composite id ("machine:workspace") or a broadcast
    // word would let the parsed form accept rows the raw comparison rejects,
    // so those readers keep the row-counting path — a count must agree with
    // the list the same reader gets. A legacy short form ("po-2024") is bare
    // and stays on the aggregate: both paths canonicalize it to one machine.
    const parsedMachineId = parseMachineWorkspace(machineId).machineId;
    const aggregateEligible = canonicalMachineId(machineId) === parsedMachineId
      && parsedMachineId !== 'all' && parsedMachineId !== 'All';
    if (typeof reader.countRooSyncMailbox === 'function' && aggregateEligible) {
      return await withColdPoolResume(
        () => reader.countRooSyncMailbox(parsedMachineId, workspaceId),
        'channel:count'
      );
    }
    const rows = await withColdPoolResume(
      () => reader.getRooSyncMailbox(parseMachineWorkspace(machineId).machineId, { bodyChars: 0 }),
      'channel:count'
    );
    let total = 0;
    let unread = 0;
    let read = 0;

    for (const row of rows) {
      const to = row.to_workspace ? `${row.to_machine}:${row.to_workspace}` : row.to_machine;
      if (!matchesRecipient(to, machineId, workspaceId)) continue;

      total++;
      // Same verdict source as filterMailboxRows (perReaderStatus — #629
      // broadcasts, #3960 machine-wide via read_by_workspace, migrations/010):
      // counting machine-wide rows by the raw global status inflated `unread`
      // on CHANNEL_READ_PG seats (#3151).
      const effectiveStatus =
        perReaderStatus(mapRowToMessage(row), machineId, workspaceId) ?? row.status;
      const isUnreadForMachine = effectiveStatus === 'unread';

      if (isUnreadForMachine) unread++;
      else read++;
    }

    return { total, unread, read };
  } catch (error) {
    reportChannelPgReadError(reader, error);
    logger.warn('[channel-pg] mailbox count failed — caller should fall back to GDrive', { error: String(error) });
    return null;
  }
}

/**
 * #5431 volet 2 (a) — the UNREAD priority breakdown of the mailbox, in ONE
 * aggregate row.
 *
 * The notification footer needs three numbers every minute: how many messages
 * are unread, how many of those are URGENT, how many are HIGH. Reading a page
 * of 1,000 unread rows to count them made the tick's cost proportional to the
 * backlog, and above 1,000 unread the counts were a LOWER bound rather than
 * the truth. The aggregate answers all three from the same candidate clause
 * and the same verdict as the count above, so the footer and the list agree.
 *
 * @returns `{ unread, urgent, high }`, or null when PG is unavailable (the
 *   caller falls back to the cache, then to the page's own numbers).
 */
export async function countChannelUnreadPrioritiesFromPg(
  reader: IUnifiedStoreReader,
  machineId: string,
  workspaceId?: string
): Promise<{ unread: number; urgent: number; high: number } | null> {
  try {
    // Same eligibility rule as countChannelInboxFromPg: a BARE machine id for
    // the aggregate, the raw id for the row comparison — a count must agree
    // with the list the same reader gets.
    const parsedMachineId = parseMachineWorkspace(machineId).machineId;
    const aggregateEligible = canonicalMachineId(machineId) === parsedMachineId
      && parsedMachineId !== 'all' && parsedMachineId !== 'All';
    if (typeof reader.countRooSyncMailbox === 'function' && aggregateEligible) {
      const counts = await withColdPoolResume(
        () => reader.countRooSyncMailbox(parsedMachineId, workspaceId, { withPriority: true }),
        'channel:count'
      );
      // A double that predates the breakdown (the method is on the interface,
      // but several doubles are cast, not typed) answers the legacy shape:
      // an undefined priority count means "unknown", never "zero" — the
      // row-counting path below says it instead.
      if (counts && counts.urgent !== undefined && counts.high !== undefined) {
        return { unread: counts.unread, urgent: counts.urgent, high: counts.high };
      }
    }

    const rows = await withColdPoolResume(
      () => reader.getRooSyncMailbox(parsedMachineId, { bodyChars: 0 }),
      'channel:count'
    );
    let unread = 0;
    let urgent = 0;
    let high = 0;

    for (const row of rows) {
      const to = row.to_workspace ? `${row.to_machine}:${row.to_workspace}` : row.to_machine;
      if (!matchesRecipient(to, machineId, workspaceId)) continue;

      // Same verdict source as the count above (perReaderStatus): a row is
      // unread for THIS reader or it is not counted at all.
      const effectiveStatus =
        perReaderStatus(mapRowToMessage(row), machineId, workspaceId) ?? row.status;
      if (effectiveStatus !== 'unread') continue;

      unread++;
      if (row.priority === 'URGENT') urgent++;
      else if (row.priority === 'HIGH') high++;
    }

    return { unread, urgent, high };
  } catch (error) {
    reportChannelPgReadError(reader, error);
    logger.warn('[channel-pg] mailbox priority count failed — caller should fall back to GDrive', { error: String(error) });
    return null;
  }
}

/**
 * Rows for the pre-listing maintenance sweeps (#4301): auto-archive, expired
 * auto-destruct cleanup, expiry reminders.
 *
 * On a CHANNEL_READ_PG host the mailbox is served from PG, so rebuilding the
 * GDrive inbox cache just to decide what to sweep is pure waste — measured on
 * ai-01 (20/10, build `ca2da038`): 39 passes, 38 cache rebuilds (~4 400 files
 * each) and 511 read errors over 11 h 45, while PG served all 799 inbox reads.
 *
 * Scope: the local machine's mailbox (rows addressed to the machine or
 * broadcast). The historical GDrive scan was fleet-wide only because `inbox/`
 * is a shared directory with no recipient index — PG rows carry their
 * recipient, so each host sweeps what it owns.
 *
 * @returns Rows (newest first), or **null** when PG is unavailable — the
 *   caller must then fall back to the GDrive cache scan.
 */
export async function readChannelSweepRowsFromPg(
  reader: IUnifiedStoreReader,
  machineId: string
): Promise<RooSyncMessageRow[] | null> {
  try {
    // #4131 B15 — the sweep consumer (auto-archive, MessageManager) reads
    // created_at/read_by/status only; the body never crosses the wire.
    return await reader.getRooSyncMailbox(parseMachineWorkspace(machineId).machineId, { bodyChars: 0 });
  } catch (error) {
    reportChannelPgReadError(reader, error);
    logger.warn('[channel-pg] sweep read failed — caller should fall back to GDrive', { error: String(error) });
    return null;
  }
}

/**
 * Fetch one full message from PG.
 *
 * @returns The message, or null when PG is unavailable OR the id is unknown —
 *   the caller falls back to the GDrive paths in both cases (a PG miss and a
 *   GDrive miss produce the same "not found" outcome).
 */
export async function getChannelMessageFromPg(
  reader: IUnifiedStoreReader,
  messageId: string
): Promise<Message | null> {
  const lookup = await lookupChannelMessageInPg(reader, messageId);
  return lookup.status === 'found' ? lookup.message : null;
}

/**
 * Same lookup, keeping apart the two cases `null` merges: PG answered and does
 * not hold the id (`absent`), or PG did not answer (`unavailable`)
 * (roo-extensions#5782).
 */
export async function lookupChannelMessageInPg(
  reader: IUnifiedStoreReader,
  messageId: string
): Promise<{ status: 'found'; message: Message } | { status: 'absent' } | { status: 'unavailable' }> {
  try {
    const row = await withColdPoolResume(
      () => reader.getRooSyncMessageById(messageId),
      `channel:message:${messageId}`
    );
    return row ? { status: 'found', message: mapRowToMessage(row) } : { status: 'absent' };
  } catch (error) {
    reportChannelPgReadError(reader, error);
    logger.warn('[channel-pg] message fetch failed — caller should fall back to GDrive', { error: String(error) });
    return { status: 'unavailable' };
  }
}

/**
 * #4131 B14 — one-shot inbox read for the scheduled workers (CLI contract).
 *
 * `scripts/scheduling/start-claude-worker.ps1` reads `messages\inbox` as files
 * in two places (`Get-RooSyncTask`, `Test-RooSyncResponse`). Under
 * `CHANNEL_PG_PRIMARY` messages no longer have files, so those functions go
 * blind. The worker cannot host an MCP client, but it CAN shell out to
 * `scripts/read-roosync-inbox.mjs` — which calls this helper.
 *
 * Unlike the helpers above, this one is self-contained: it resolves the gated
 * reader itself and CLOSES it before returning (a CLI must not leave a live PG
 * pool holding the event loop open at exit). The `status` of each message is
 * adjusted through `perReaderStatus` — same verdict source as the inbox path —
 * so a broadcast already read by another seat of the machine does not re-fire
 * the worker under PG.
 *
 * @returns `{source: 'pg', messages}` — the recipient's full messages (newest
 *   first, read and unread alike; the PowerShell callers filter `status`
 *   themselves, mirroring the file pool). `{source: 'file'}` tells the caller
 *   to keep the legacy file path: gate off, or PG unreachable.
 */
export async function readCliInboxFromPg(
  machineId: string,
  workspaceId?: string
): Promise<
  | { source: 'pg'; messages: Message[] }
  | { source: 'file'; reason: 'gate-off' | 'pg-unavailable' }
> {
  // The CLI documents the combined "machine:workspace" form (--help parity
  // with the MCP inbox): parse it here like read.ts does for its workspace
  // argument (#3177) — the machine half is SUBSTITUTED, never concatenated.
  // canonicalMachineId alone would leave the colon in and matchesRecipient
  // would reject everything but 'all' (review head cad920f5, F1). An
  // explicit workspace qualifier still wins over the combined suffix.
  const parsedCaller = parseMachineWorkspace(machineId);
  const machine = parsedCaller.machineId;
  const workspace = workspaceId ?? parsedCaller.workspaceId;

  // #4131 + review ms#1540 — the default read is gated on the backfill
  // marker; a CLI process starts with an UNRESOLVED marker ('unknown' ⇒
  // GDrive), which on a PG-primary seat would answer an empty inbox. This
  // helper CAN await: resolve the marker before deciding (one bounded query).
  await ensureBackfillMarkersFresh();

  const reader = getChannelPgReader();
  if (!reader) return { source: 'file', reason: 'gate-off' };

  try {
    const messages = await readChannelMailboxFromPg(reader, machine, workspace);
    if (messages === null) return { source: 'file', reason: 'pg-unavailable' };

    return {
      source: 'pg',
      messages: messages.map((message) => {
        const perReader = perReaderStatus(message, machine, workspace);
        return perReader ? { ...message, status: perReader } : message;
      }),
    };
  } finally {
    await reader.close();
  }
}

/**
 * #4131 B17 — one-shot mark-read for the scheduled workers (CLI contract).
 *
 * The worker reads its inbox as `myia-ai-01` (bare machine, no workspace),
 * while the lane's interactive session marks read as `myia-ai-01:roo-extensions`
 * — two DIFFERENT per-reader states. A PG [TASK] the worker served therefore
 * stayed unread for the worker and re-fired every cycle (6 servings in 30 h
 * measured on ai-01, 25/10). This helper is the worker-side write: it marks
 * the message read for the reader identity THE CALLER PASSES (same parsing
 * rules as readCliInboxFromPg), through the same per-reader semantics the MCP
 * mark_read applies (applyReadTracking) and the same PG write
 * (updateRooSyncMessagePrimary).
 *
 * Divergence from MessageManager.markAsRead, on purpose: no auto-destruct
 * trigger (destruction stays the lane's call, the worker only clears its own
 * red dot), no GDrive fallback (a CLI mark-read on the file path would need
 * the files the PG-primary fleet no longer writes — the caller WARNs and the
 * message re-serves, which is the pre-B17 status quo, strictly better than a
 * silent loss).
 *
 * Self-contained like readCliInboxFromPg: resolves the gated reader, closes it
 * before returning.
 *
 * @returns `{source:'pg', written:true}` persisted (a re-mark of an
 *   already-read message is `written:true, alreadyRead:true`, no write);
 *   `{source:'pg', written:false, reason}` when the row is unknown, a guard
 *   denied the reader (#2287), or the UPDATE did not persist — the caller
 *   WARNs and moves on, never treats it as "the file path";
 *   `{source:'file'}` when the gate is off or PG is unreachable.
 */
export async function markCliMessageReadInPg(
  machineId: string,
  workspaceId: string | undefined,
  messageId: string
): Promise<
  | { source: 'pg'; written: true; alreadyRead?: boolean }
  | { source: 'pg'; written: false; reason: 'not-found' | 'denied' | 'update-not-persisted' }
  | { source: 'file'; reason: 'gate-off' | 'pg-unavailable' }
> {
  // Same reader-identity parsing as readCliInboxFromPg: a combined
  // "machine:workspace" --machine is SUBSTITUTED, an explicit workspace still
  // wins. The worker passes a bare machine id (no workspace).
  const parsedCaller = parseMachineWorkspace(machineId);
  const machine = parsedCaller.machineId;
  const workspace = workspaceId ?? parsedCaller.workspaceId;
  const readerId = workspace ? `${machine}:${workspace}` : machine;

  // Same marker resolution as readCliInboxFromPg — a CLI process starts with
  // an unresolved marker, which would answer 'gate-off' on a PG-primary seat.
  await ensureBackfillMarkersFresh();

  const reader = getChannelPgReader();
  if (!reader) return { source: 'file', reason: 'gate-off' };

  try {
    const message = await getChannelMessageFromPg(reader, messageId);
    if (!message) return { source: 'pg', written: false, reason: 'not-found' };

    // Idempotency: nothing to write when THIS reader already SEES the message
    // as read. perReaderStatus is the single read-verdict source, but it
    // returns null wherever the per-reader arrays cannot represent the reader
    // (bare machine on a machine-wide target, targeted messages) — there the
    // verdict falls back to the raw global status, exactly the adjustment
    // readCliInboxFromPg presents to the worker. Same composition here.
    const verdict = perReaderStatus(message, machine, workspace);
    if ((verdict ?? message.status) === 'read') {
      return { source: 'pg', written: true, alreadyRead: true };
    }

    if (!applyReadTracking(message, readerId)) {
      return { source: 'pg', written: false, reason: 'denied' };
    }

    // Field selection mirrors the PG branch of MessageManager.markAsRead
    // exactly (read_by / read_by_workspace / global flip + read_at), options
    // carried so the UPDATE does not clobber them.
    const isBroadcast = message.to === 'all' || message.to === 'All';
    const machineWide = isMachineWideTarget(message.to);
    const trackedPerWorkspace = machineWide && !!workspace;
    const fields: RooSyncMessageUpdate = isBroadcast
      ? { read_by: message.read_by ?? [] }
      : machineWide
        ? trackedPerWorkspace
          ? { read_by_workspace: message.read_by_workspace ?? [] }
          : { status: 'read', read_at: new Date().toISOString() }
        : { status: 'read', read_at: new Date().toISOString() };
    fields.options = mapMessageToRow(message).options;

    if (!(await updateRooSyncMessagePrimary(messageId, fields))) {
      return { source: 'pg', written: false, reason: 'update-not-persisted' };
    }
    return { source: 'pg', written: true };
  } finally {
    await reader.close();
  }
}
