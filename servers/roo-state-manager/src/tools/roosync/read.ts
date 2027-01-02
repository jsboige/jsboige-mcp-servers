/**
 * Outil MCP : roosync_read
 *
 * Lecture des messages RooSync (inbox, message spécifique).
 *
 * @module roosync/read
 * @version 1.0.0
 */

import { MessageManager, getMessageManager, type MessageListItem } from '../../services/MessageManager.js';
import { getSharedStatePath, assertSharedStoreAccessible } from '../../utils/shared-state-path.js';
import { createLogger, Logger } from '@vibesync/core/utils/logger';
import { MessageManagerError, MessageManagerErrorCode } from '@vibesync/core/types/errors';
import { recordRooSyncActivityAsync } from './heartbeat-activity.js';
import {
  formatDate,
  formatDateFull,
  getPriorityIcon,
  getStatusIcon,
  getLocalMachineId,
  getLocalWorkspaceId,
  resolveCallerIdentity
} from '../../utils/message-helpers.js';
import { getRooSyncService } from '../../services/lazy-roosync.js';
import { AttachmentManager, type AttachmentListStats } from '../../services/roosync/AttachmentManager.js';
import { getChannelPgReader } from '../../services/unified-store/roosync-channel-read.js';
import { getAttachmentPgReader, scanAttachmentMetadataFromPg } from '../../services/unified-store/roosync-attachment-pg.js';
// #5859 — a seat with a PG URL whose backfill-marker lookup FAILED serves the
// file copy: say it in one line, with the newest item served. Not while the
// channel read gate is open: the read then goes to PostgreSQL.
import { formatBackfillFileCopyNoticeForRead } from '@vibesync/core/services/unified-store/pg-read-gates';

// Logger instance for read tool
const logger: Logger = createLogger('RooSyncReadTool');

/**
 * #4293 — accessibilité du store, sans nouvel export de shared-state-path :
 * la surface historique (getSharedStatePath / assertSharedStoreAccessible) est
 * celle que portent les mocks de tests existants.
 */
function isStoreAccessible(): boolean {
  try {
    assertSharedStoreAccessible();
    return true;
  } catch {
    return false;
  }
}

/** #4293 — les DEUX moitiés sont muettes : erreur explicite, jamais un vide. */
function storeAndPgUnavailableError(): Error {
  let storePath = 'variable non définie';
  try { storePath = getSharedStatePath(); } catch { /* unset */ }
  return new Error(
    `ROOSYNC_SHARED_PATH inaccessible (${storePath}) : le magasin partagé RooSync est absent du système de fichiers. ` +
    `La lecture PostgreSQL de secours n'a rien rendu non plus : aucune des deux moitiés du magasin ne peut servir cette lecture.`
  );
}

// Throttle fire-and-forget cleanup tasks: run at most once every 5 minutes
const CLEANUP_THROTTLE_MS = 5 * 60 * 1000;
let lastCleanupRunAt = 0;

/**
 * Arguments de l'outil roosync_read
 */
interface RooSyncReadArgs {
  /** Mode de lecture : 'inbox', 'message', ou 'attachments' */
  mode: 'inbox' | 'message' | 'attachments';

  // Pour mode 'inbox'
  /** Filtrer par status (défaut: all) */
  status?: 'unread' | 'read' | 'all';

  /** Nombre maximum de messages à retourner */
  limit?: number;

  /** Page number for pagination (1-based, requires per_page) */
  page?: number;

  /** Messages per page (alone: page 1) */
  per_page?: number;

  /** #5342: character budget of the inbox read (markdown default 8000, json no
   *  default, 0 = no limit). Rows are never cut; a cut read says what it left out
   *  (truncation block) and the page/per_page call that serves the next slice. */
  maxChars?: number;

  /** #3292: parse the ENTIRE inbox pool instead of the cold-start recent slice.
   *  Default (false): a cold start serves the ~100 most recent messages synchronously
   *  and hydrates the rest in the background — unread messages are recent in practice.
   *  Set deep:true when you genuinely need an old-pool listing right now. */
  deep?: boolean;

  /** #3351: filter inbox by sender — case-insensitive substring, same semantics as bulk */
  from?: string;

  /** #3351: filter inbox by subject — case-insensitive substring, same semantics as bulk */
  subject_contains?: string;

  /** #3351 suite 07/09: filter inbox by priority — exact equality, same semantics as bulk */
  priority?: 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT';

  // Pour mode 'message' et 'attachments'
  /** ID du message à récupérer (requis si mode='message' ou 'attachments') */
  message_id?: string;

  /** Marquer automatiquement comme lu (défaut: false, mode 'message' uniquement) */
  mark_as_read?: boolean;

  // #1498: multi-workspace inbox polling (dashboard-watcher Phase 2).
  // A single scheduler running in ai-01/roo-extensions needs to poll inboxes
  // for ai-01/nanoclaw, ai-01/foo, etc. The default filter (localWorkspaceId
  // from process cwd) makes that impossible without these overrides.
  /** Override workspace filter (défaut: workspace du process MCP). Permet à un scheduler tournant dans workspace X de lire l'inbox adressée à workspace Y sur la même machine. */
  workspace?: string;

  /** Override machine filter (défaut: machine locale). Usage avancé : lire inbox d'une autre machine. Normalement tu veux garder ta propre machine. */
  to_machine?: string;

  /** #3591: asserted caller identity (gateway seats) — gate-checked in resolveCallerIdentity (single choke point). Default machine/workspace become the asserted ones; explicit to_machine/workspace still override (same machine only, guard upstream). */
  as?: string;

  /** Output format for inbox mode: "json" returns structured data, "markdown" returns formatted table (défaut) */
  format?: 'json' | 'markdown';
}

/** #5342 — rows an inbox read serves when the caller gave neither page/per_page nor limit. */
export const DEFAULT_INBOX_READ_ROWS = 100;

/** #5342 — inbox characters a markdown read serves unless `maxChars` says otherwise. */
export const DEFAULT_READ_INBOX_CHARS = 8000;

/**
 * #5342 — what an inbox read left out of the selection. Present only when
 * something was left out (whole rows omitted by page/limit/default window or by
 * the character budget), and placed BEFORE `messages`: a cut output keeps its
 * first keys (#5042). Names follow the JSON of this family (snake_case).
 */
export interface InboxReadTruncation {
  /** Rows served by this call. */
  served_rows: number;
  /** Rows of the whole selection (status + filters, before the window). */
  rows_in_selection: number;
  /** Characters served, whole rows only (see `inboxRowCost`). */
  served_chars: number;
  /** null = no character budget on this read (JSON without maxChars, or maxChars 0). */
  budget_chars: number | null;
  /** Unread rows of the selection that this call did not show. */
  unread_not_shown: number;
  /** Same call with this `page` / `per_page` serves the next slice; null = nothing left after this call.
   *  `page: 1` = the window came back empty over a non-empty selection (the selection shrank under
   *  the pointer): start of the selection, same window size. */
  resume: { page: number; per_page: number } | null;
  /** false = the selection shrinks under the pointer (`status:"unread"`: a row marked read
   *  leaves it), so `resume` may skip rows or land on an empty page: repeat the same call
   *  instead. The markdown notice says the same in words. */
  resume_stable: boolean;
}

/** #5342 — the JSON shape of one inbox row (keys and order frozen by the golden test). */
function inboxJsonItem(msg: MessageListItem) {
  return {
    id: msg.id,
    from: msg.from,
    subject: msg.subject,
    priority: msg.priority,
    status: msg.status,
    timestamp: msg.timestamp,
    preview: msg.preview,
    // #5819 : les deux marques sont portées par MessageListItem.
    destroyed_at: msg.destroyed_at || null,
    auto_destruct: msg.auto_destruct || null
  };
}

/** #5342 — one markdown table row. Subject capped at 120 here; JSON is never capped. */
function inboxMarkdownRow(msg: MessageListItem): string {
  // #3174: 25 chars gutted any subject behind a constant prefix ("Worker
  // Report - " alone eats 16). 120 keeps every real fleet subject intact
  // while bounding a pathological one.
  const maxSubjectLength = 120;
  let shortSubject = msg.subject.length > maxSubjectLength ? msg.subject.substring(0, maxSubjectLength) + '...' : msg.subject;
  // Auto-destruct indicator (#629, porté par la ligne de liste depuis #5819)
  // #6040 B — la même marque pour un message à durée de vie sans
  // `auto_destruct` (pièce de clé) : l'échéance se voit dès la liste.
  if (msg.destroyed_at) {
    shortSubject = `💀 ${shortSubject}`;
  } else if (msg.auto_destruct || msg.expires_at) {
    shortSubject = `⏳ ${shortSubject}`;
  }
  return `| ${msg.id} | ${msg.from} | ${msg.to} | ${shortSubject} | ${getPriorityIcon(msg.priority)} ${msg.priority} | ${getStatusIcon(msg.status)} ${msg.status} | ${formatDate(msg.timestamp)} |\n`;
}

/**
 * #5342 — characters one served row costs against the budget: the exact
 * markdown line, or the compact serialization of the JSON projection.
 */
function inboxRowCost(msg: MessageListItem, format: 'json' | 'markdown'): number {
  return format === 'json' ? JSON.stringify(inboxJsonItem(msg)).length : inboxMarkdownRow(msg).length;
}

/**
 * #5342 — notice of a cut read: what was served, what is missing, the next call.
 * `resume_stable: false` (the selection is `status:"unread"`, which shrinks every
 * time a row is marked read): the pointer computed on one call then skips rows
 * (or aims past the end), so the notice says to start over instead — the same
 * fact the JSON block carries in that field.
 */
function buildInboxTruncationNotice(t: InboxReadTruncation): string {
  let notice = `> **${t.served_rows} message(s) servi(s) sur ${t.rows_in_selection}** (${t.served_chars} caractères`;
  if (t.budget_chars !== null) notice += `, plafond ${t.budget_chars}`;
  notice += `). ${t.unread_not_shown} non-lu(s) non montré(s).\n`;
  if (t.resume) {
    notice += `> Suite : même appel avec \`page:${t.resume.page}, per_page:${t.resume.per_page}\``;
    if (t.budget_chars !== null) notice += ' (ou `maxChars:0` pour lever le plafond)';
    notice += '.\n';
  }
  if (!t.resume_stable) {
    notice += `> Avec \`status:"unread"\`, marquer des messages lus décale la liste : dans ce cas, refaire le même appel au lieu de suivre le pointeur.\n`;
  }
  return notice;
}

/**
 * Lit la boîte de réception de messages
 *
 * @param args Arguments validés pour le mode inbox
 * @param messageManager Instance du MessageManager
 * @returns Contenu formaté de l'inbox
 */
async function readInboxMode(
  args: RooSyncReadArgs,
  messageManager: MessageManager
): Promise<string> {
  // #1498: allow explicit override of machine + workspace filters so a single
  // dashboard-watcher process can poll inboxes for every workspace on a machine.
  // #3177: un workspace passé en forme "machine:workspace" désigne une identité
  // complète — la partie machine est extraite et SUBSTITUÉE, jamais concaténée
  // (l'ancien rendu affichait "myia-po-2025:myia-po-2023:roo-extensions",
  // une identité-valise inconnue de la flotte, avec une inbox vide à la clé).
  let machineOverride = args.to_machine;
  let workspaceOverride = args.workspace;
  if (workspaceOverride && workspaceOverride.includes(':')) {
    const [machinePart, ...workspaceParts] = workspaceOverride.split(':');
    // #3177 follow-up: deux identités de machine DIFFÉRENTES fournies = conflit
    // explicite, jamais to_machine-wins silencieux (la partie machine du workspace
    // serait un identifiant fourni puis ignoré — le pattern exact que #3177 combat).
    // Le cas redondant-consistant (même machine des deux côtés) reste accepté.
    if (machineOverride && machineOverride !== machinePart) {
      throw new MessageManagerError(
        `Conflit d'identité : to_machine="${machineOverride}" mais workspace="${workspaceOverride}" désigne la machine "${machinePart}". Fournissez UNE identité de machine — un identifiant fourni doit être honoré, jamais ignoré (#3177).`,
        MessageManagerErrorCode.INVALID_MESSAGE_FORMAT,
        { to_machine: machineOverride, workspace: workspaceOverride, machineFromWorkspace: machinePart }
      );
    }
    if (!machineOverride) machineOverride = machinePart;
    workspaceOverride = workspaceParts.join(':');
  }
  // #3591 : l'identité par défaut d'un siège gateway est son identité
  // assertée (`as`, gate dans resolveCallerIdentity) — pas celle du process RSM hébergé par
  // le proxy. Les overrides explicites (#1498) priment toujours.
  const callerIdentity = resolveCallerIdentity(args.as);
  const effectiveMachineId = machineOverride || callerIdentity.machineId;
  const effectiveWorkspaceId = workspaceOverride || callerIdentity.workspaceId || getLocalWorkspaceId();
  const status = args.status || 'all';
  const limit = args.limit;
  const perPage = args.per_page;
  // roo-extensions#5710: `per_page` alone means page 1. Set here, once, because
  // the three places that slice (the filtered list below, MessageManager and the
  // PG window) all want both values, and dropped a lone `per_page` in silence.
  const page = args.page ?? (perPage !== undefined && perPage > 0 ? 1 : undefined);

  // #5342 — the read is bounded, in rows and in characters. The window of rows is
  // an explicit page/per_page, an explicit limit, or DEFAULT_INBOX_READ_ROWS:
  // `deep` decides how much is SCANNED, never how much is PRINTED. The character
  // budget (`maxChars`, cut at whole rows) is applied to the window further down.
  const paged = page !== undefined && perPage !== undefined && perPage > 0;
  const windowStart = paged ? (page! - 1) * perPage! : 0;
  const windowSize = paged ? perPage! : (limit !== undefined && limit > 0 ? limit : DEFAULT_INBOX_READ_ROWS);

  logger.info('📬 Reading inbox', { machineId: effectiveMachineId, workspaceId: effectiveWorkspaceId, status, limit, page, perPage, maxChars: args.maxChars });

  // #2307 Phase 4: Run cleanup BEFORE listing to prevent phantom-message race.
  // Previously fire-and-forget AFTER listing — autoArchiveOld could move files
  // between cache build and a subsequent mark_read/archive call, causing
  // "Message introuvable" on messages that were just listed.
  const now = Date.now();
  if (now - lastCleanupRunAt > CLEANUP_THROTTLE_MS) {
    lastCleanupRunAt = now;
    try {
      const archived = await messageManager.autoArchiveOld(7, true);
      if (archived > 0) logger.info(`Auto-archived ${archived} old messages (pre-listing)`);
    } catch (err) {
      logger.debug('Auto-archive skipped (non-critical)', { error: String(err) });
    }
    try {
      const destroyed = await messageManager.cleanupExpiredMessages();
      if (destroyed > 0) logger.info(`Destroyed ${destroyed} expired auto-destruct messages`);
    } catch (err) {
      logger.debug('Auto-destruct cleanup skipped (non-critical)', { error: String(err) });
    }
    try {
      const reminders = await messageManager.sendExpiryReminders();
      if (reminders > 0) logger.info(`Sent ${reminders} expiry reminders`);
    } catch (err) {
      logger.debug('Expiry reminders skipped (non-critical)', { error: String(err) });
    }
  }

  // #3351: from/subject_contains are honored on inbox. With a filter active,
  // counts must describe the FILTERED set — a whole-inbox "total" printed next
  // to a filtered page reads exactly like the no-op filter #3351 reports —
  // and pagination slices the filtered set. Fetch the full filtered list once
  // and derive counts + page from it (filter result sets are small; the
  // unfiltered path keeps the #638 single-scan flow unchanged).
  const fromFilter = args.from;
  const subjectFilter = args.subject_contains;
  const priorityFilter = args.priority;
  const hasFilters = !!(fromFilter || subjectFilter || priorityFilter);

  let counts: { total: number; unread: number; read: number };
  let messages: MessageListItem[];
  // #5342 — rows of the whole selection (status + filters, before the window) and
  // how many of them are unread: what the truncation block reports against.
  let rowsInSelection: number;
  let unreadInSelection: number;
  if (hasFilters) {
    const fullSet = await messageManager.readInbox(
      effectiveMachineId, status, undefined, effectiveWorkspaceId,
      undefined, undefined, args.deep, fromFilter, subjectFilter, priorityFilter
    );
    const unread = fullSet.filter(m => m.status === 'unread').length;
    counts = { total: fullSet.length, unread, read: fullSet.length - unread };
    rowsInSelection = fullSet.length;
    unreadInSelection = unread;
    // #638 window semantics: page/per_page first, then limit, then the default
    // number of rows (the character budget cuts this window further down).
    messages = fullSet.slice(windowStart, windowStart + windowSize);
  } else {
    // Get counts from cache (single scan, no double-read — #638 perf fix).
    // deep propagates so counts and listing always derive from the same pool (#3292).
    counts = await messageManager.getFilteredCount(effectiveMachineId, 'all', effectiveWorkspaceId, args.deep);
    // The unfiltered counts cover every status, the list only the one asked for.
    rowsInSelection = status === 'all' ? counts.total : counts[status];
    unreadInSelection = status === 'read' ? 0 : counts.unread;

    // Read messages with pagination. #5342: without page/per_page the row cap is
    // passed as `limit`, so the SQL window and the cache slice stop at the same
    // number of rows on every path (deep included).
    messages = await messageManager.readInbox(
      effectiveMachineId, status, paged ? undefined : windowSize,
      effectiveWorkspaceId, paged ? page : undefined, paged ? perPage : undefined, args.deep
    );
  }

  // #3292: a cold start without deep serves the recent slice while the full
  // pool hydrates in the background — surface that so consumers don't read
  // "Total: N" as the whole mailbox.
  // NOT `!args.deep && ...`: deep opts out of the SLICE, it does not guarantee a
  // complete pool. A deep cold start whose rebuild busts INBOX_REBUILD_BUDGET_MS
  // (60s, against the 48-120s full-pool cost this PR exists to fix) installs a
  // truncated cache — the caller who asked for exhaustiveness is the last one who
  // should be told "complete" in silence. Ask the flag, not the intent.
  const partialView = messageManager.isInboxCachePartial();

  // Fire-and-forget heartbeat update. Truly non-blocking — don't await the
  // lazy service load. Uses .then() to chain without blocking the inbox response.
  getRooSyncService()
    .then(svc => svc.getHeartbeatService()
      .registerHeartbeat(getLocalMachineId(), { lastActivity: 'roosync_read_inbox', messageCount: messages.length }))
    .catch(err => logger.debug('Heartbeat update skipped (non-critical)', { error: String(err) }));

  // #3351: a filter that matches NOTHING is not an empty inbox — answer the
  // filter question explicitly, never "votre inbox est vide" (the false
  // negative that made agents conclude a message did not exist).
  if (hasFilters && counts.total === 0) {
    const fileCopyNotice = formatBackfillFileCopyNoticeForRead('channel', null);
    if (args.format === 'json') {
      return JSON.stringify({
        machine_id: effectiveMachineId,
        workspace_id: effectiveWorkspaceId,
        total: 0,
        unread: 0,
        read: 0,
        filters_applied: { from: fromFilter ?? null, subject_contains: subjectFilter ?? null, priority: priorityFilter ?? null },
        ...(fileCopyNotice ? { file_copy_notice: fileCopyNotice } : {}),
        ...(partialView ? { partial: true, note: 'Cold start: recent slice only — zero here is not evidence the message does not exist. Pass deep:true for the complete scan.' } : {}),
        messages: []
      }, null, 2);
    }
    let noMatch = `📭 **Aucun message ne correspond au filtre**\n\n`;
    if (fileCopyNotice) noMatch += `${fileCopyNotice}\n\n`;
    noMatch += `**Machine :** ${effectiveMachineId}:${effectiveWorkspaceId}\n`;
    noMatch += `**Filtre :** from: ${fromFilter ?? '—'} | subject_contains: ${subjectFilter ?? '—'} | priority: ${priorityFilter ?? '—'} | statut: ${status}\n`;
    if (partialView) {
      noMatch += `\n⏳ _Vue récente (cold start #3292) — zéro ici ne prouve pas l'absence du message. \`deep: true\` pour le scan complet._\n`;
    }
    return noMatch;
  }

  // Cas : aucun message. Zero hits on a PARTIAL cache is not evidence of an
  // empty inbox (#3292): the cold-start slice covers only the newest N files of
  // a pool shared by the whole fleet, so a machine whose messages all predate
  // that window scans zero of them. Reporting "empty" there is a false negative
  // on the one call agents use to learn they were sent something — say the scan
  // was partial and point at deep:true instead.
  if (messages.length === 0 && counts.total === 0 && !partialView) {
    const fileCopyNotice = formatBackfillFileCopyNoticeForRead('channel', null);
    if (args.format === 'json') {
      return JSON.stringify({
        machine_id: effectiveMachineId,
        workspace_id: effectiveWorkspaceId,
        total: 0,
        unread: 0,
        read: 0,
        ...(fileCopyNotice ? { file_copy_notice: fileCopyNotice } : {}),
        messages: []
      }, null, 2);
    }
    return `📭 **Aucun message dans votre boîte de réception (${status})**
${fileCopyNotice ? `\n${fileCopyNotice}` : ''}

Votre inbox est vide pour le moment.

**Machine :** ${effectiveMachineId}
**Workspace :** ${effectiveWorkspaceId}
**Filtre :** ${status}`;
  }

  // #5342 — the character budget, applied on WHOLE rows of the window: a row is
  // never cut, and the JSON stays parseable whatever the budget. The first row of
  // a non-empty window is always served, whatever its size, so a read always
  // advances. JSON keeps no default budget (programs read it); markdown gets
  // DEFAULT_READ_INBOX_CHARS; maxChars:0 = no limit on either format.
  const outputFormat: 'json' | 'markdown' = args.format === 'json' ? 'json' : 'markdown';
  const budget = args.maxChars ?? (outputFormat === 'json' ? 0 : DEFAULT_READ_INBOX_CHARS);
  const rowCosts = messages.map(msg => inboxRowCost(msg, outputFormat));
  let servedCount = messages.length;
  if (budget > 0) {
    let used = 0;
    servedCount = 0;
    for (let i = 0; i < messages.length; i++) {
      if (i > 0 && used + rowCosts[i] > budget) break;
      used += rowCosts[i];
      servedCount++;
    }
  }
  const served = messages.slice(0, servedCount);
  // #5859 — newest item actually served, for the file-copy warning line.
  const newestServedAt = served.reduce(
    (max, msg) => (msg.timestamp > max ? msg.timestamp : max),
    ''
  ) || null;
  const fileCopyNotice = formatBackfillFileCopyNoticeForRead('channel', newestServedAt);
  const servedChars = rowCosts.slice(0, servedCount).reduce((a, b) => a + b, 0);
  let truncation: InboxReadTruncation | undefined;
  if (messages.length === 0) {
    // #5342 — an empty window over a NON-empty selection is a cut read, never
    // "nothing left for me". How it is reached: `status:"unread"`, a first
    // slice served, then marked read, then the resume pointer followed — the
    // selection shrank under the pointer (60 unread, 40 served and marked:
    // `page:2, per_page:40` now aims past the 20 left, which start at row 1).
    // Say what remains and point back at page 1. A page past the end of a
    // stable selection gets the same block: just as true (those rows are in
    // the selection and were not served here), and the two cannot be told
    // apart from inside one call. An EMPTY selection leaves nothing out.
    if (rowsInSelection > 0) {
      truncation = {
        served_rows: 0,
        rows_in_selection: rowsInSelection,
        served_chars: 0,
        budget_chars: budget > 0 ? budget : null,
        unread_not_shown: unreadInSelection,
        resume: { page: 1, per_page: windowSize },
        resume_stable: status !== 'unread'
      };
    }
  } else if (servedCount < rowsInSelection) {
    const nextOffset = windowStart + servedCount;
    const servedUnread = served.filter(m => m.status === 'unread').length;
    truncation = {
      served_rows: servedCount,
      rows_in_selection: rowsInSelection,
      served_chars: servedChars,
      budget_chars: budget > 0 ? budget : null,
      unread_not_shown: Math.max(0, unreadInSelection - servedUnread),
      // `page: 2, per_page: nextOffset` is the window [nextOffset, 2·nextOffset):
      // it starts exactly at the row after the last one served, and the next
      // call's own resume moves it again — each row served once, no gap.
      resume: nextOffset > 0 && nextOffset < rowsInSelection
        ? { page: 2, per_page: nextOffset }
        : null,
      resume_stable: status !== 'unread'
    };
  }

  // JSON format: return structured data without markdown formatting
  if (args.format === 'json') {
    return JSON.stringify({
      machine_id: effectiveMachineId,
      workspace_id: effectiveWorkspaceId,
      total: counts.total,
      unread: counts.unread,
      read: counts.read,
      page: page ?? null,
      per_page: perPage ?? null,
      ...(hasFilters ? { filters_applied: { from: fromFilter ?? null, subject_contains: subjectFilter ?? null, priority: priorityFilter ?? null } } : {}),
      ...(fileCopyNotice ? { file_copy_notice: fileCopyNotice } : {}),
      ...(partialView ? { partial: true, note: 'Cold start: recent slice only — full pool hydrating in background. Pass deep:true for the complete scan.' } : {}),
      ...(truncation ? { truncation } : {}),
      messages: served.map(msg => inboxJsonItem(msg))
    }, null, 2);
  }

  // Formater la liste
  let result = `📬 **Boîte de Réception** - ${effectiveMachineId}:${effectiveWorkspaceId}\n\n`;
  // #5859 — say the file copy is being served, with the newest item served.
  if (fileCopyNotice) result += `${fileCopyNotice}\n\n`;
  // #3488: the numbers themselves carry their scope. A bare "Total: N" on a
  // partial cache reads as the whole mailbox — the incident measured a 0/0
  // output sitting next to 421 real unreads, with nothing in the line to say
  // the zero was slice-scoped, not a measurement.
  const scopeSuffix = partialView ? ' *(tranche récente — pool complet non scanné)*' : '';
  result += `**Total :** ${counts.total} message${counts.total > 1 ? 's' : ''} | `;
  result += `🆕 ${counts.unread} non-lu${counts.unread > 1 ? 's' : ''} | `;
  result += `✅ ${counts.read} lu${counts.read > 1 ? 's' : ''}${scopeSuffix}\n`;
  if (hasFilters) {
    // #3351: echo the ACTIVE filter — the response must prove the filter was
    // applied, not just claim a list.
    result += `🔎 **Filtre :** from: ${fromFilter ?? '—'} | subject_contains: ${subjectFilter ?? '—'}\n`;
  }
  if (partialView) {
    result += `⏳ _Vue récente (cold start #3292) — hydratation du pool complet en arrière-plan, \`deep: true\` pour forcer le scan complet._\n`;
  }

  // Pagination info
  if (page !== undefined && perPage !== undefined) {
    const totalPages = Math.ceil(rowsInSelection / perPage);
    // #5342: a page past the end of the selection has no "n/total" to print — "2/1"
    // right above "20 message(s) restent dans la sélection" contradicts it.
    result += page > totalPages
      ? `**Page :** ${page} — au-delà de la sélection (${totalPages} page(s), ${perPage}/page)\n`
      : `**Page :** ${page}/${totalPages} (${perPage}/page)\n`;
  }
  // #5342 — a cut read says what it left out BEFORE the rows it served.
  if (truncation) {
    result += buildInboxTruncationNotice(truncation);
  }
  result += '\n';

  if (messages.length === 0) {
    // #3488: a zero on a partial cache is not a measurement. Without this, the
    // output is indistinguishable from a genuinely empty inbox — the exact
    // false negative measured 2026-09-06 (0/0 served next to 421 unreads).
    if (partialView && counts.total === 0) {
      result += `_Zéro dans la tranche récente pour le filtre "${status}" — le pool complet n'a pas été scanné : \`deep: true\` pour mesurer réellement._\n`;
    } else if (truncation) {
      // #5342: the selection is NOT empty — the notice above says what remains.
      result += `_Cette page est vide, mais ${truncation.rows_in_selection} message(s) restent dans la sélection._\n`;
    } else {
      result += `_Aucun message pour le filtre "${status}" sur cette page._\n`;
    }
    return result;
  }

  // Tableau des messages
  // #3174: la colonne À distingue ce qui m'est adressé de ce qui ne fait que
  // passer — sans elle, le tri coûte un appel action:"message" par ligne.
  result += `| ID | De | À | Sujet | Priorité | Status | Date |\n`;
  result += `|----|----|----|----|----------|--------|------|\n`;

  for (const msg of served) {
    result += inboxMarkdownRow(msg);
  }

  result += `\n---\n\n`;

  // Aperçu du message le plus récent
  if (served.length > 0) {
    const latest = served[0];
    result += `**📋 Aperçu du message le plus récent :**\n\n`;
    result += `**De :** ${latest.from}\n`;
    result += `**Sujet :** ${latest.subject}\n`;
    result += `**Priorité :** ${getPriorityIcon(latest.priority)} ${latest.priority}\n`;
    result += `**Aperçu :** ${latest.preview}\n\n`;
  }

  result += `---\n\n`;
  result += `**💡 Actions disponibles :**\n`;
  result += `- \`roosync_messages\` avec \`action: "message"\` et \`message_id\` pour lire un message complet\n`;
  result += `- \`roosync_messages\` avec \`action: "inbox", status: "unread"\` pour voir uniquement les non-lus\n`;
  result += `- \`roosync_messages\` avec \`action: "inbox", page: 1, per_page: 20\` pour paginer les résultats`;

  return result;
}

/**
 * Obtient les détails complets d'un message spécifique
 *
 * @param args Arguments validés pour le mode message
 * @param messageManager Instance du MessageManager
 * @returns Contenu formaté du message
 */
async function readMessage(
  args: RooSyncReadArgs,
  messageManager: MessageManager
): Promise<string> {
  const messageId = args.message_id!;
  const markAsRead = args.mark_as_read || false;
  // #3591 : callerId de la garde d'accès = identité assertée pour un siège
  // gateway (gate dans resolveCallerIdentity, single choke point), sinon résolution locale du process.
  const callerFullId = resolveCallerIdentity(args.as).fullId;

  logger.info('🔍 Reading message', { messageId, markAsRead });

  // Récupérer le message
  const message = await messageManager.getMessage(messageId, callerFullId);

  // Cas : message introuvable
  if (!message) {
    return `❌ **Message introuvable**

**ID recherché :** ${messageId}

Le message n'a pas été trouvé dans :
- ❌ messages/inbox/
- ❌ messages/sent/
- ❌ messages/archive/

**Suggestions :**
- Vérifiez que l'ID du message est correct
- Le message a peut-être été supprimé
- Utilisez \`roosync_messages\` avec \`action: "inbox"\` pour lister les messages disponibles`;
  }

  // Marquer comme lu si demandé (avec tracking per-machine #629)
  // #1017-bis : capturer le retour de markAsRead. Si `false` strict
  // (workspace guard #2287, message phantom, PG update raté sans fallback
  // GDrive), le write n'a pas persisté : on NE MUTUALISE PAS le statut
  // local (le message resterait `unread` côté store) et on embarque un
  // avertissement inline dans la réponse. Test strict `=== false` pour
  // rester compatible avec les implémentations/mocks qui retournent
  // `undefined` (legacy).
  let markReadWarning = '';
  if (markAsRead && message.status === 'unread') {
    const marked = await messageManager.markAsRead(messageId, callerFullId);
    if (marked === false) {
      logger.warn('❌ markAsRead returned false — write non persistant', {
        messageId,
        reader: callerFullId,
      });
      markReadWarning = '\n> ⚠️ **Marquage "lu" non persisté** : le write a échoué (workspace guard #2287, message phantom, ou PG update raté sans fallback GDrive). Le message reste dans votre inbox.\n';
    } else {
      message.status = 'read';
    }
  }

  // Formater le message complet
  let result = `# 📨 Message : ${message.subject}\n\n`;
  result += `---\n\n`;
  result += `**Status :** ${getStatusIcon(message.status)} ${message.status.toUpperCase()}\n`;
  result += `**Priorité :** ${getPriorityIcon(message.priority)} ${message.priority}\n`;
  result += `**De :** ${message.from}\n`;
  result += `**À :** ${message.to}\n`;
  result += `**Date :** ${formatDateFull(message.timestamp)}\n`;
  result += `**ID :** \`${message.id}\`\n`;

  // Tags
  if (message.tags && message.tags.length > 0) {
    result += `**Tags :** ${message.tags.join(', ')}\n`;
  }

  // Thread
  if (message.thread_id) {
    result += `**Thread :** ${message.thread_id}\n`;
  }

  // En réponse à
  if (message.reply_to) {
    result += `**En réponse à :** ${message.reply_to}\n`;
  }

  // #1017-bis : avertissement inline si le mark_read auto a échoué
  if (markReadWarning) {
    result += markReadWarning;
  }

  // Auto-destruct info (#629) — et échéance d'un message à durée de vie
  // (#6040 B). Avant : le bloc ne s'affichait qu'avec `auto_destruct` ; un
  // message à pièce de clé porte une échéance et PAS `auto_destruct` (la
  // destruction à la lecture y est désactivée), le destinataire ne voyait
  // donc jamais la date à laquelle la pièce disparaît.
  const lifetime = message as {
    auto_destruct?: boolean;
    destruct_after_read_by?: string[];
    expires_at?: string;
    destroyed_at?: string;
    destroyed_reason?: string;
  };
  if (lifetime.auto_destruct || lifetime.expires_at) {
    if (lifetime.auto_destruct) {
      result += `\n**🔥 Auto-destruct :** OUI`;
      if (lifetime.destruct_after_read_by?.length) {
        result += ` (après lecture par: ${lifetime.destruct_after_read_by.join(', ')})`;
      }
    }
    if (lifetime.expires_at) {
      const expiresAt = new Date(lifetime.expires_at);
      const isExpired = expiresAt.getTime() < Date.now();
      // `⏰ Expiration` reste la ligne d'un message `auto_destruct` (tests
      // existants) ; la ligne propre à une durée de vie dit ce qu'elle est :
      // détruit à la date, lu ou non.
      result += lifetime.auto_destruct
        ? `\n**⏰ Expiration :** ${formatDateFull(lifetime.expires_at)}${isExpired ? ' ⚠️ EXPIRÉ' : ''}`
        : `\n**⏳ Durée de vie :** détruit le ${formatDateFull(lifetime.expires_at)}${isExpired ? ' ⚠️ EXPIRÉ' : ''} — lu ou non, pièce jointe comprise`;
    }
    if (lifetime.destroyed_at) {
      result += `\n**💀 Détruit :** ${formatDateFull(lifetime.destroyed_at)} (raison: ${lifetime.destroyed_reason || 'inconnue'})`;
    }
    result += `\n`;
  }

  // Machine-wide targets track readers per WORKSPACE: every workspace of the
  // machine receives them, so a machine-granular list cannot say who has read.
  if ((message as any).read_by_workspace?.length) {
    const readers = (message as any).read_by_workspace as string[];
    result += `\n**👁️ Lu par (workspaces) :** ${readers.join(', ')}\n`;
  }

  // Multi-reader tracking (#629)
  if ((message as any).read_by?.length) {
    const readBy = (message as any).read_by as string[];
    const ackAt = (message as any).acknowledged_at as Record<string, string> | undefined;
    result += `\n**👁️ Lu par :** ${readBy.map(m => {
      const ts = ackAt?.[m];
      return ts ? `${m} (${formatDate(ts)})` : m;
    }).join(', ')}\n`;
  }

  result += `\n---\n\n`;
  result += `## 📄 Contenu\n\n`;
  // Show destroyed placeholder or actual body (#629)
  if ((message as any).destroyed_at) {
    result += `_💀 Ce message a été détruit le ${formatDateFull((message as any).destroyed_at)}. Le contenu n'est plus disponible._`;
  } else {
    result += message.body;
  }
  result += `\n\n---\n\n`;
  result += `## 💡 Actions disponibles\n\n`;

  if (message.status === 'unread') {
    result += `- ✉️ **Marquer comme lu** : Utilisez \`roosync_messages\` avec \`action: "mark_read"\`\n`;
  }

  result += `- 📦 **Archiver** : Utilisez \`roosync_messages\` avec \`action: "archive"\`\n`;
  result += `- 💬 **Répondre** : Utilisez \`roosync_messages\` avec \`action: "reply"\` et \`message_id: "${message.id}"\`\n`;

  if (message.thread_id) {
    result += `- 🔗 **Voir le thread** : Utilisez \`roosync_messages\` avec \`action: "inbox"\` puis filtrez par thread_id\n`;
  }

  return result;
}

/**
 * Lit les pièces jointes d'un message
 *
 * @param args Arguments validés pour le mode attachments
 * @returns Contenu formaté des pièces jointes
 */
async function readAttachmentsMode(args: RooSyncReadArgs, messageManager: MessageManager): Promise<string> {
  const messageId = args.message_id!;

  logger.info('📎 Reading attachments for message', { messageId });

  // Initialiser l'AttachmentManager
  const sharedStatePath = getSharedStatePath();
  const attachmentManager = new AttachmentManager(sharedStatePath);

  // #3997 — chemin ciblé #3256 : un message connu répond depuis SES refs en
  // O(k) (getMessage O(1) + metadata par uuid), au lieu du scan `listAttachments`
  // dont le coût croît avec la taille du pool. Seul un message introuvable
  // retombe sur le scan historique filtré par messageId (dernier recours pour
  // un id inconnu des index). Miroir exact de roosync_list_attachments.
  const stats: AttachmentListStats = { missingMetadata: 0, readTimeout: 0, parseError: 0 };
  // #4293 : callerId requis pour que getMessage puisse servir depuis PG quand
  // G: est absent — sans identité, il reste borné aux fichiers.
  const message = await messageManager.getMessage(messageId, resolveCallerIdentity(args.as).fullId);
  const storeAccessible = isStoreAccessible();
  // #4293 — store absent : le scan est lu directement dans PG pour savoir s'il a
  // RÉPONDU ; `listAttachments` retombe en silence sur un disque absent quand PG
  // échoue, et son vide serait indiscernable d'un vrai vide.
  let pgScanAnswered = false;
  let attachments;
  if (message) {
    attachments = await attachmentManager.listAttachmentsByRefs(
      (message.attachments ?? []).map((r) => r.uuid),
      stats,
    );
  } else if (!storeAccessible) {
    const scanned = await scanAttachmentMetadataFromPg(messageId);
    pgScanAnswered = scanned !== null;
    attachments = scanned ?? [];
  } else {
    attachments = await attachmentManager.listAttachments(messageId, stats);
  }

  // Cas : aucun attachment
  if (attachments.length === 0) {
    // #4293 — store absent : [] n'est probant que si le message a été LU (via
    // PG) et ne porte aucune ref, ou si le scan PG a effectivement répondu.
    // Un drapeau PG-primary à 1 ne prouve rien : PG peut être tombé. Sinon le
    // vide vient d'un store injoignable : erreur explicite, jamais « aucune
    // pièce jointe » (#3459).
    const definitiveEmpty = (message != null && (message.attachments?.length ?? 0) === 0)
      || pgScanAnswered;
    if (!storeAccessible && !definitiveEmpty) {
      throw storeAndPgUnavailableError();
    }
    return `📎 **Pièces Jointes** - Message ${messageId}

Aucune pièce jointe pour ce message.

**💡 Actions disponibles :**
- Utilisez \`roosync_messages\` avec \`action: "send"\` et le paramètre \`attachments\` pour ajouter des fichiers à vos messages
- Utilisez \`roosync_list_attachments\` pour lister toutes les pièces jointes disponibles`;
  }

  // Formatter la liste des attachments
  let result = `📎 **Pièces Jointes** - Message ${messageId}\n\n`;
  result += `**Total :** ${attachments.length} pièce${attachments.length > 1 ? 's' : ''} jointe${attachments.length > 1 ? 's' : ''}\n\n`;

  result += `| UUID | Nom | Taille | Type | Uploadé par | Date |\n`;
  result += `|------|-----|--------|------|-------------|------|\n`;

  for (const att of attachments) {
    const sizeKB = att.sizeBytes < 1024
      ? `${att.sizeBytes} B`
      : att.sizeBytes < 1024 * 1024
      ? `${(att.sizeBytes / 1024).toFixed(1)} KB`
      : `${(att.sizeBytes / (1024 * 1024)).toFixed(1)} MB`;
    result += `| \`${att.uuid}\` | ${att.originalName} | ${sizeKB} | ${att.mimeType} | ${att.uploaderMachineId} | ${formatDate(att.uploadedAt)} |\n`;
  }

  // #3013 — une liste partielle doit se déclarer comme telle, jamais se faire
  // passer pour complète (les entrées omises nourrissent `stats` par cause).
  const totalSkipped = stats.readTimeout + stats.missingMetadata + stats.parseError;
  if (totalSkipped > 0) {
    result += `\n⚠️ **${totalSkipped} entrée(s) omise(s)** — timeout ${stats.readTimeout} · metadata absente ${stats.missingMetadata} · parse ${stats.parseError}\n`;
  }

  result += `\n---\n\n`;
  result += `**💡 Actions disponibles :**\n`;
  result += `- 📥 **Télécharger** : Utilisez \`roosync_messages\` avec \`action: "attachments_get"\`, l'UUID et un \`targetPath\`\n`;
  result += `- 🗑️ **Supprimer** : Utilisez \`roosync_messages\` avec \`action: "attachments_delete"\` et l'UUID\n`;
  result += `- 📋 **Voir détails message** : Utilisez \`roosync_messages\` avec \`action: "message"\` et l'ID du message`;

  return result;
}

/**
 * Outil principal roosync_read
 *
 * @param args Arguments de l'outil
 * @returns Résultat formaté
 */
export async function roosyncRead(
  args: RooSyncReadArgs
): Promise<{ content: Array<{ type: string; text: string }> }> {
  logger.info('🔄 Starting roosync_read operation', { mode: args.mode });

  try {
    // #3459: fail-closed at the single entry point for all three modes
    // (inbox / message / attachments). An unreachable store is an explicit
    // error, never the silent "your inbox is empty".
    // #4293: the guard only fires when no PG reader can carry this read. A seat
    // whose PG half is live keeps its mail while G: is down — the PG readers
    // then own the read, and MessageManager turns "PG failed too" into an
    // explicit SharedStoreInaccessibleError instead of a phony empty result.
    const pgReaderForMode = args.mode === 'attachments' ? getAttachmentPgReader() : getChannelPgReader();
    const storeAccessible = isStoreAccessible();
    if (!storeAccessible && !pgReaderForMode) {
      // No PG half to carry the read: raise the #3459 error verbatim.
      assertSharedStoreAccessible();
    } else if (!storeAccessible) {
      logger.warn(`[#4293] magasin partagé absent — lecture servie par PG (mode=${args.mode})`);
    }

    // Validation du mode
    if (!args.mode) {
      throw new MessageManagerError(
        'Paramètre "mode" requis : "inbox" ou "message"',
        MessageManagerErrorCode.INVALID_MESSAGE_FORMAT,
        { missingParam: 'mode', providedArgs: Object.keys(args) }
      );
    }

    if (args.mode !== 'inbox' && args.mode !== 'message' && args.mode !== 'attachments') {
      throw new MessageManagerError(
        `Mode invalide : "${args.mode}". Attendu : "inbox", "message" ou "attachments"`,
        MessageManagerErrorCode.INVALID_MESSAGE_FORMAT,
        { invalidMode: args.mode }
      );
    }

    // Validation spécifique au mode 'message' et 'attachments'
    if ((args.mode === 'message' || args.mode === 'attachments') && !args.message_id) {
      throw new MessageManagerError(
        `Paramètre "message_id" requis pour le mode "${args.mode}"`,
        MessageManagerErrorCode.INVALID_MESSAGE_FORMAT,
        { missingParam: 'message_id', mode: args.mode }
      );
    }

    // Initialiser le MessageManager (singleton)
    const messageManager = getMessageManager();

    // Router selon le mode
    let result: string;
    if (args.mode === 'inbox') {
      result = await readInboxMode(args, messageManager);
    } else if (args.mode === 'message') {
      result = await readMessage(args, messageManager);
    } else {
      result = await readAttachmentsMode(args, messageManager);
    }

    logger.info('✅ roosync_read operation completed', { mode: args.mode });

    // Enregistrer l'activité comme preuve de vie heartbeat (#501)
    recordRooSyncActivityAsync('read', { mode: args.mode });

    return {
      content: [{ type: 'text', text: result }]
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logger.error('❌ roosync_read error', error instanceof Error ? error : new Error(errorMessage));

    return {
      content: [{
        type: 'text',
        text: `❌ **Erreur lors de la lecture**

**Mode :** ${args.mode}
**Message d'erreur :** ${errorMessage}

**Vérifications :**
- Le répertoire .shared-state est-il accessible ?
- Le mode est-il correct ("inbox", "message" ou "attachments") ?
- Si mode="message" ou mode="attachments", l'ID du message est-il fourni ?`
      }]
    };
  }
}
